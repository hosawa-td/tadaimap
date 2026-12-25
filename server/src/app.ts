import dotenv from "dotenv";
dotenv.config();

import path from "path";
import cors from "cors";
import express, { NextFunction, Request, Response } from "express";
import { AppError } from "./errors";
import { isEffectiveAdmin, Repository } from "./repository";
import { isTestMemberName } from "./testMember";
import { MemoryRepository } from "./repository.memory";
import { SheetsRepository, normalizePrivateKey } from "./repository.sheets";
import { PushSender, ExpoPushSender } from "./push";
import { isFcmToken, FcmPushSender, RoutingPushSender, googleAccessTokenProvider } from "./fcm";
import { WebPushSender, NoopWebPushSender, VapidWebPushSender, WebPushSubscription } from "./webpush";
import { LogEntry, Member, MemberView, PresenceStatus } from "./types";
import {
  isValidBuildingRadius,
  isValidDeviceId,
  isValidHomeDetail,
  isValidInviteCode,
  isValidLatLng,
  isValidName,
  isValidAvatar,
  isValidNearbyLabel,
  isValidRadius,
  isValidStatus,
  isValidWebPushSubscription,
  NEARBY_LABEL_DEFAULT,
} from "./validation";

const MAX_LOG_ENTRIES_PER_REQUEST = 200;

/** 直前の自動更新と同じ状態が、この秒数以内に再送されたら重複として無視する(端末側の二重送信対策) */
const AUTO_DUPLICATE_WINDOW_MS = 5_000;

/** メンバーごとの、直近に受け付けた自動更新(サーバー再起動で消えてよい、重複排除用の一時記憶) */
const recentAutoStatus = new Map<string, { status: PresenceStatus; atMs: number }>();

/**
 * 自動(source=auto)の状態更新を無視すべきなら、その理由を返す。反映してよければnull。
 * - same_status: すでに同じ状態。変更ではないので通知・時刻更新をしない
 * - duplicate: 直前に同じ自動更新を受け付けたばかり(同時二重送信)
 * - nearby_recheck: 施設内(別の部屋のWi-Fi)の間に届いた、Wi-Fiの再確認(wifi_recheck_…)による「外出」
 * ※以前あった flip_flop(直前の変更から90秒以内の「外出」を無視)は、iPhoneの外出判断をWi-Fi切断から
 *   位置の「出発」に変えてチャタリングがなくなったため、廃止した(過去のログには残っている)
 */
function decideIgnoreAutoStatus(
  memberId: string,
  next: PresenceStatus,
  before: Member,
  nowMs: number,
  trigger?: string
): "same_status" | "duplicate" | "nearby_recheck" | null {
  const recent = recentAutoStatus.get(memberId);
  if (recent && recent.status === next && nowMs - recent.atMs < AUTO_DUPLICATE_WINDOW_MS) {
    return "duplicate";
  }
  // 管理者による強制変更中の状態は、本人の自動更新で上書きされる(従来どおり)ため、ここでは判定しない
  if (before.status === next && !before.statusSetByAdmin) {
    return "same_status";
  }
  // 別の部屋・別の階のWi-Fi(施設内=nearby)につながっている間は、自宅Wi-Fiの切断をきっかけにした
  // 再確認(trigger=wifi_recheck_…)の「外出」で、施設内を上書きしない。
  // (家の外へ出たのではなく、別の部屋へ移っただけの可能性が高いため。自宅Wi-Fiなら「帰宅」は通す)
  if (
    next === "away" &&
    before.status === "nearby" &&
    !before.statusSetByAdmin &&
    typeof trigger === "string" &&
    trigger.startsWith("wifi_recheck")
  ) {
    return "nearby_recheck";
  }
  return null;
}

function getDeviceId(req: Request): string | undefined {
  const fromBody = req.body?.deviceId;
  const fromHeader = req.header("x-device-id");
  return fromBody ?? fromHeader ?? undefined;
}

/** 自宅位置・判定範囲がすべて登録済みの場合のみ、その内容を返す。 */
function memberHomeInfo(
  member: Member
): { lat: number; lng: number; homeRadiusM: number; buildingRadiusM: number } | null {
  if (
    member.homeLat === null ||
    member.homeLng === null ||
    member.homeRadiusM === null ||
    member.buildingRadiusM === null
  ) {
    return null;
  }
  return {
    lat: member.homeLat,
    lng: member.homeLng,
    homeRadiusM: member.homeRadiusM,
    buildingRadiusM: member.buildingRadiusM,
  };
}

function toMemberView(
  member: Member,
  requesterDeviceId: string | undefined,
  groupMembers: Member[],
  groupNearbyLabel: string
): MemberView {
  const isMe = member.deviceId === requesterDeviceId;
  const nameOrAnonymous = isMe || member.showName ? member.name : "メンバー";
  return {
    memberId: member.memberId,
    nameOrAnonymous,
    isMe,
    status: member.status,
    statusUpdatedAt: member.statusUpdatedAt,
    statusSetByAdmin: member.statusSetByAdmin,
    showTestMembers: !(isMe && member.hideTestMembers),
    nearbyLabel: groupNearbyLabel,
    homeDetail: member.homeDetail,
    // 名前を隠している他のメンバーの画像は、本人と分からないよう、出さない
    avatar: isMe || member.showName ? member.avatar : "",
    isAdmin: isEffectiveAdmin(member, groupMembers),
    home: isMe ? memberHomeInfo(member) : null,
  };
}

function asyncHandler(
  fn: (req: Request, res: Response) => Promise<void>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}

export function createApp(
  repository: Repository,
  pushSender: PushSender,
  webPushSender: WebPushSender = new NoopWebPushSender()
) {
  const app = express();
  app.use(cors());
  app.use(express.json());
  // ネイティブアプリを入れられない端末向けの簡易Web版(招待コード参加・一覧・手動更新のみ)
  app.use(express.static(path.join(__dirname, "..", "public")));

  // F1: 家族グループの作成
  app.post(
    "/groups",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { name } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (!isValidName(name)) {
        throw new AppError("VALIDATION_ERROR", "名前は1〜12文字で入力してください");
      }
      const { group, member } = await repository.createGroup(deviceId, name);
      res.status(200).json({
        groupId: group.groupId,
        memberId: member.memberId,
        inviteCode: group.inviteCode,
        inviteCodeExpiresAt: group.inviteCodeExpiresAt,
      });
    })
  );

  // F2: 招待コードでのグループ参加
  app.post(
    "/groups/join",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { inviteCode, name } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (!isValidInviteCode(inviteCode)) {
        throw new AppError("VALIDATION_ERROR", "招待コードは6桁の数字で入力してください");
      }
      if (!isValidName(name)) {
        throw new AppError("VALIDATION_ERROR", "名前は1〜12文字で入力してください");
      }
      const { group, member } = await repository.joinGroup(deviceId, inviteCode, name);
      // 同じ名前での復帰(F2)の場合、既に自宅位置が登録済みのことがある。
      // アプリ側が「自宅の登録画面」を再度案内せずホーム画面へ直行できるように、その内容を返す。
      res.status(200).json({
        groupId: group.groupId,
        memberId: member.memberId,
        home: memberHomeInfo(member),
      });
    })
  );

  // F5: メンバー一覧取得
  app.get(
    "/groups/:groupId/members",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { groupId } = req.params;
      const group = await repository.getGroup(groupId);
      if (!group) {
        throw new AppError("NOT_FOUND", "グループが見つかりません");
      }
      const members = await repository.getMembersByGroup(groupId);
      // テスト用のメンバー(名前が「Test」「テスト_…」)は、テスト用のメンバー本人と管理者以外には見せない
      const viewer = deviceId ? members.find((m) => m.deviceId === deviceId) : undefined;
      // 管理者は、設定でテスト用メンバーを非表示にできる(その場合は、通知も受け取らない)
      const canSeeTestMembers = viewer
        ? isTestMemberName(viewer.name) || (isEffectiveAdmin(viewer, members) && !viewer.hideTestMembers)
        : false;
      const visible = canSeeTestMembers ? members : members.filter((m) => !isTestMemberName(m.name));
      res.status(200).json({
        inviteCode: group.inviteCode,
        nearbyLabel: group.nearbyLabel,
        members: visible.map((m) => toMemberView(m, deviceId, members, group.nearbyLabel)),
      });
    })
  );

  // F18: この端末が参加しているグループの一覧を、端末内の保存内容に頼らずDBから取得する
  // (端末の保存領域が失われた場合でも、グループの切り替え・復元ができるようにするため)
  app.get(
    "/memberships",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      const members = await repository.getMembersByDeviceId(deviceId);
      const memberships = await Promise.all(
        members.map(async (m) => {
          const group = await repository.getGroup(m.groupId);
          return {
            groupId: m.groupId,
            memberId: m.memberId,
            myName: m.name,
            inviteCode: group?.inviteCode ?? null,
          };
        })
      );
      res.status(200).json({ memberships });
    })
  );

  // F3/F8: 自宅位置・判定範囲の登録/変更
  app.patch(
    "/members/:memberId/home",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { memberId } = req.params;
      const { homeLat, homeLng, homeRadiusM, buildingRadiusM } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (!isValidLatLng(homeLat, homeLng)) {
        throw new AppError("VALIDATION_ERROR", "緯度・経度が不正です");
      }
      if (!isValidRadius(homeRadiusM)) {
        throw new AppError("VALIDATION_ERROR", "判定範囲は50m〜300mで指定してください");
      }
      if (!isValidBuildingRadius(buildingRadiusM, homeRadiusM)) {
        throw new AppError(
          "VALIDATION_ERROR",
          "施設内と判定する範囲は100m〜2000m、かつ自宅の範囲以上で指定してください"
        );
      }
      await repository.updateHome(memberId, deviceId, homeLat, homeLng, homeRadiusM, buildingRadiusM);
      res.status(200).json({ ok: true });
    })
  );

  // F4/F6: 在宅・不在ステータスの更新
  app.patch(
    "/members/:memberId/status",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { memberId } = req.params;
      const { status } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (!isValidStatus(status)) {
        throw new AppError(
          "VALIDATION_ERROR",
          'statusは"home"・"nearby"・"away"のいずれかを指定してください'
        );
      }
      const source = typeof req.body?.source === "string" ? req.body.source.slice(0, 20) : "unknown";
      // どの自動化(例: wifi_connect / wifi_disconnect)が送ったかの目印。任意項目。
      const trigger = typeof req.body?.trigger === "string" ? req.body.trigger.slice(0, 30) : undefined;
      const ua = (req.header("user-agent") ?? "").slice(0, 120);
      const before = await repository.getMemberById(memberId).catch(() => null);
      const fromStatus = before?.status ?? null;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const writeLog = (event: string, detail: Record<string, unknown>) => {
        // 記録に失敗しても状態更新自体は成功として扱う。
        repository
          .addLogs([{ at: nowIso, receivedAt: nowIso, memberId, deviceId, origin: "server", event, detail: JSON.stringify(detail) }])
          .catch((err) => {
            // eslint-disable-next-line no-console
            console.error("[log] 状態変更ログの保存に失敗しました", err);
          });
      };

      // 自動(ショートカット等)からの要求だけ、重複・誤判定のガードを通す。手動操作は常に反映する。
      if (source === "auto" && before) {
        const ignoreReason = decideIgnoreAutoStatus(memberId, status as PresenceStatus, before, nowMs, trigger);
        if (ignoreReason) {
          writeLog("status_ignored", { from: fromStatus, to: status, reason: ignoreReason, source, trigger, ua });
          res.status(200).json({ ok: true, ignored: ignoreReason });
          return;
        }
      }

      const member = await repository.updateStatus(memberId, deviceId, status as PresenceStatus);
      if (source === "auto") {
        recentAutoStatus.set(memberId, { status: status as PresenceStatus, atMs: nowMs });
      }
      // 「Wi-Fi切断で外出のまま」等の原因調査のため、状態変更の要求を毎回サーバー側でも記録する。
      writeLog("status_change", {
        from: fromStatus,
        to: status,
        source,
        trigger,
        byAdmin: member.statusSetByAdmin,
        sinceLastChangeSec: before?.statusUpdatedAt
          ? Math.round((nowMs - Date.parse(before.statusUpdatedAt)) / 1000)
          : undefined,
        ua,
      });
      // 管理者による強制変更の場合は、本人の意思による変化ではないため通知しない
      if (!member.statusSetByAdmin) {
        // 通知の送信に失敗しても、既に保存済みの状態更新自体は成功として返す
        try {
          await notifyGroupOfStatusChange(repository, pushSender, webPushSender, member);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error("[notify] 状態変更の通知送信に失敗しました", err);
        }
      }
      res.status(200).json({ ok: true });
    })
  );

  // 接続状況ログのアップロード(Web版の端末側ログ。本人の端末のみ送信できる)
  app.post(
    "/members/:memberId/logs",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { memberId } = req.params;
      const { entries } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_LOG_ENTRIES_PER_REQUEST) {
        throw new AppError("VALIDATION_ERROR", `entriesは1〜${MAX_LOG_ENTRIES_PER_REQUEST}件の配列で指定してください`);
      }
      const member = await repository.getMemberById(memberId);
      if (!member) {
        throw new AppError("NOT_FOUND", "メンバーが見つかりません");
      }
      if (member.deviceId !== deviceId) {
        throw new AppError("FORBIDDEN", "このメンバーのログを送信する権限がありません");
      }
      const receivedAt = new Date().toISOString();
      const valid: LogEntry[] = [];
      for (const e of entries) {
        if (!e || typeof e.event !== "string" || e.event.length === 0) continue;
        const atMs = typeof e.at === "string" ? Date.parse(e.at) : NaN;
        valid.push({
          at: Number.isFinite(atMs) ? new Date(atMs).toISOString() : receivedAt,
          receivedAt,
          memberId,
          deviceId,
          origin: "client",
          event: e.event.slice(0, 40),
          detail: (typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail ?? "")).slice(0, 500),
        });
      }
      await repository.addLogs(valid);
      res.status(200).json({ ok: true, saved: valid.length });
    })
  );

  // 解析用: 保存されたログを新しい順に取得する。環境変数DIAG_TOKENを設定し、
  // ?token=... または x-diag-token ヘッダーで一致した場合のみ返す(未設定なら無効)。
  app.get(
    "/diag/logs",
    asyncHandler(async (req, res) => {
      const expected = process.env.DIAG_TOKEN;
      const given = (req.query.token as string | undefined) ?? req.header("x-diag-token");
      if (!expected || given !== expected) {
        throw new AppError("FORBIDDEN", "ログを閲覧する権限がありません");
      }
      const memberId = typeof req.query.memberId === "string" ? req.query.memberId : undefined;
      const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 5000);
      const logs = await repository.getLogs({ memberId, limit });
      res.status(200).json({ count: logs.length, logs });
    })
  );

  // F28: メンバーのログ(状態の履歴＋技術的なログ)の閲覧。そのメンバーと同じグループの管理者だけが見られる。
  // 現在の「Logs」と、ローテート保存済み(直近7日分)の両方から、新しい順に返す。
  // 端末ID(device_id)は本人確認に使う値なので、他人には返さない。
  app.get(
    "/members/:memberId/logs",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { memberId } = req.params;
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      const target = await repository.getMemberById(memberId);
      if (!target) {
        throw new AppError("NOT_FOUND", "メンバーが見つかりません");
      }
      const requester = await repository.getMemberByGroupAndDevice(target.groupId, deviceId as string);
      const groupMembers = await repository.getMembersByGroup(target.groupId);
      if (!requester || !isEffectiveAdmin(requester, groupMembers)) {
        throw new AppError("FORBIDDEN", "ログを閲覧する権限がありません");
      }
      const limit = Math.min(Math.max(Number(req.query.limit) || 1000, 1), 3000);
      const history = await repository.getMemberHistory(memberId, limit, new Date());
      res.status(200).json({
        logs: history.map((l) => ({ at: l.at, origin: l.origin, event: l.event, detail: l.detail })),
      });
    })
  );

  // ログのローテート保存(F26): 毎日0:00(日本時間)にVercelの定期実行(Cron)が呼び出す。
  // 「Logs」のログを「log_YYYYMMDD」シートへ移して「Logs」を空にし、7日より前の「log_YYYYMMDD」を削除する。
  // 認証: Vercel Cronが付ける「Authorization: Bearer <環境変数CRON_SECRET>」、または手動実行用の
  // DIAG_TOKEN(?token=… または x-diag-token ヘッダー)。どちらも未設定なら無効。
  // ?dryRun=1 を付けると、何も変えずに結果の見込みだけを返す。
  app.get(
    "/cron/rotate-logs",
    asyncHandler(async (req, res) => {
      const cronSecret = process.env.CRON_SECRET;
      const diagToken = process.env.DIAG_TOKEN;
      const bearer = req.header("authorization")?.replace(/^Bearer\s+/i, "");
      const token = (req.query.token as string | undefined) ?? req.header("x-diag-token");
      const authorized =
        (!!cronSecret && bearer === cronSecret) || (!!diagToken && token === diagToken);
      if (!authorized) {
        throw new AppError("FORBIDDEN", "ログのローテートを実行する権限がありません");
      }
      const dryRun = req.query.dryRun === "1" || req.query.dryRun === "true";
      const result = await repository.rotateLogs(new Date(), dryRun);
      res.status(200).json({ ok: true, ...result });
    })
  );

  // F7: 名前・表示設定の変更
  app.patch(
    "/members/:memberId/profile",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { memberId } = req.params;
      const { name, showName, avatar } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (name !== undefined && !isValidName(name)) {
        throw new AppError("VALIDATION_ERROR", "名前は1〜12文字で入力してください");
      }
      if (showName !== undefined && typeof showName !== "boolean") {
        throw new AppError("VALIDATION_ERROR", "show_nameはtrue/falseで指定してください");
      }
      if (avatar !== undefined && !isValidAvatar(avatar)) {
        throw new AppError("VALIDATION_ERROR", "プロフィール画像の形式が正しくないか、大きすぎます");
      }
      await repository.updateProfile(memberId, deviceId, { name, showName, avatar });
      res.status(200).json({ ok: true });
    })
  );

  // プロフィール画像の変更。本人、または同じグループの管理者(家族の代わりに設定する)が実行できる。
  app.patch(
    "/members/:memberId/avatar",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { memberId } = req.params;
      const { avatar } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (!isValidAvatar(avatar)) {
        throw new AppError("VALIDATION_ERROR", "プロフィール画像の形式が正しくないか、大きすぎます");
      }
      await repository.updateAvatar(memberId, deviceId, avatar);
      res.status(200).json({ ok: true });
    })
  );

  // 在宅中の詳細な状態(トイレ中など)の変更。本人のみ実行できる。
  app.patch(
    "/members/:memberId/home-detail",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { memberId } = req.params;
      const { homeDetail } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (!isValidHomeDetail(homeDetail)) {
        throw new AppError("VALIDATION_ERROR", "詳細な状態は12文字以内で入力してください");
      }
      const member = await repository.updateHomeDetail(memberId, deviceId, homeDetail);
      res.status(200).json({ ok: true, homeDetail: member.homeDetail });
    })
  );

  // "nearby"ステータスの呼び方(グループ共通)の変更。管理者のみ実行できる。
  app.patch(
    "/groups/:groupId/nearby-label",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { groupId } = req.params;
      const { nearbyLabel } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (!isValidNearbyLabel(nearbyLabel)) {
        throw new AppError("VALIDATION_ERROR", "呼び方は1〜12文字で入力してください");
      }
      const group = await repository.updateGroupNearbyLabel(groupId, deviceId, nearbyLabel);
      res.status(200).json({ ok: true, nearbyLabel: group.nearbyLabel });
    })
  );

  // F9: 通知設定の変更
  app.patch(
    "/members/:memberId/notify",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { memberId } = req.params;
      const { notifyEnabled } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (typeof notifyEnabled !== "boolean") {
        throw new AppError("VALIDATION_ERROR", "notify_enabledはtrue/falseで指定してください");
      }
      await repository.updateNotify(memberId, deviceId, notifyEnabled);
      res.status(200).json({ ok: true });
    })
  );

  // 管理者の設定: テスト用メンバーを一覧に表示し、その状態変更の通知を受け取るか
  app.patch(
    "/members/:memberId/show-test-members",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { memberId } = req.params;
      const { showTestMembers } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (typeof showTestMembers !== "boolean") {
        throw new AppError("VALIDATION_ERROR", "showTestMembersはtrue/falseで指定してください");
      }
      await repository.updateShowTestMembers(memberId, deviceId, showTestMembers);
      res.status(200).json({ ok: true });
    })
  );

  // プッシュ通知トークンの登録(ネイティブアプリ向け)
  app.patch(
    "/members/:memberId/push-token",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { memberId } = req.params;
      const { pushToken } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (typeof pushToken !== "string" || pushToken.trim().length === 0) {
        throw new AppError("VALIDATION_ERROR", "push_tokenは必須です");
      }
      await repository.updatePushToken(memberId, deviceId, pushToken);
      res.status(200).json({ ok: true });
    })
  );

  // Web版のプッシュ通知(Web Push)を送るための公開鍵を返す
  app.get(
    "/push/vapid-public-key",
    (req, res) => {
      res.status(200).json({ publicKey: process.env.VAPID_PUBLIC_KEY ?? null });
    }
  );

  // Web版のプッシュ通知(Web Push)の購読情報の登録・解除
  app.patch(
    "/members/:memberId/web-push-subscription",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { memberId } = req.params;
      const { subscription } = req.body ?? {};
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      if (subscription !== null && !isValidWebPushSubscription(subscription)) {
        throw new AppError("VALIDATION_ERROR", "subscriptionの形式が不正です");
      }
      await repository.updateWebPushSubscription(
        memberId,
        deviceId,
        subscription === null ? null : JSON.stringify(subscription)
      );
      res.status(200).json({ ok: true });
    })
  );

  // F10: 招待コードの再発行
  app.post(
    "/groups/:groupId/invite-code/refresh",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { groupId } = req.params;
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      const group = await repository.refreshInviteCode(groupId, deviceId);
      res.status(200).json({
        inviteCode: group.inviteCode,
        inviteCodeExpiresAt: group.inviteCodeExpiresAt,
      });
    })
  );

  // F11: グループからの退出。管理者が自分以外のメンバーを削除する場合もこのエンドポイントを使う。
  app.delete(
    "/members/:memberId",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { memberId } = req.params;
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      const target = await repository.getMemberById(memberId);
      if (!target) {
        throw new AppError("NOT_FOUND", "メンバーが見つかりません");
      }
      if (target.deviceId === deviceId) {
        await repository.leaveGroup(memberId, deviceId);
      } else {
        await repository.removeMember(memberId, deviceId);
      }
      res.status(200).json({ ok: true });
    })
  );

  // 管理者によるグループ自体の削除(所属メンバー全員も削除される)
  app.delete(
    "/groups/:groupId",
    asyncHandler(async (req, res) => {
      const deviceId = getDeviceId(req);
      const { groupId } = req.params;
      if (!isValidDeviceId(deviceId)) {
        throw new AppError("VALIDATION_ERROR", "device_idは必須です");
      }
      await repository.deleteGroup(groupId, deviceId);
      res.status(200).json({ ok: true });
    })
  );

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
      return;
    }
    // eslint-disable-next-line no-console
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "サーバーエラーが発生しました" } });
  });

  return app;
}

/** 通知文に入れる日時(日本時間の「12/25(金) 18:05」の形。アプリの画面の表示に合わせる)。サーバーの時計はUTCのため、地域を指定する */
const notifyDateTimeFormat = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  month: "numeric",
  day: "numeric",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

async function notifyGroupOfStatusChange(
  repository: Repository,
  pushSender: PushSender,
  webPushSender: WebPushSender,
  member: Member
): Promise<void> {
  // 読み込みを同時に行い、通知を出すまでの待ち時間を短くする
  const [group, groupMembers] = await Promise.all([
    repository.getGroup(member.groupId),
    repository.getMembersByGroup(member.groupId),
  ]);
  const nearbyLabel = group?.nearbyLabel ?? NEARBY_LABEL_DEFAULT;
  const label = member.showName ? member.name : "家族の誰か";
  const action =
    member.status === "home"
      ? "帰宅しました"
      : member.status === "nearby"
      ? `${nearbyLabel}に移動しました`
      : "外出しました";
  const time = notifyDateTimeFormat.format(new Date(member.statusUpdatedAt));
  const body = `${label}が${action}(${time})`;
  // テスト用のメンバーの状態変更は、一覧にも出さないため、管理者にだけ通知する(管理者はテスト用メンバーを一覧で見られる)
  const isTest = isTestMemberName(member.name);
  const targets = groupMembers.filter(
    (m) =>
      m.memberId !== member.memberId &&
      m.notifyEnabled &&
      (!isTest || (isEffectiveAdmin(m, groupMembers) && !m.hideTestMembers))
  );
  const nativeTargets = targets.filter((m) => m.pushToken);
  // アプリ(ネイティブ)の通知を受け取れる人にはWeb通知を送らない。
  // 両方送ると、Web通知をタップしたときにアプリではなくWeb版が開いてしまうため。
  const webTargets = targets.filter((m) => m.webPushSubscription && !m.pushToken);
  // 通知の送り先の内訳を記録する(個人情報・通知先の値は出さない)
  // eslint-disable-next-line no-console
  console.log(
    `[notify] 状態変更の通知${isTest ? "(テスト用メンバー: 管理者のみ)" : ""}: 同じグループ${groupMembers.length}人 / 通知オン${targets.length}人 / アプリ宛て${nativeTargets.length}人(FCM ${nativeTargets.filter((m) => isFcmToken(m.pushToken as string)).length}・Expo ${nativeTargets.filter((m) => !isFcmToken(m.pushToken as string)).length}) / Web宛て${webTargets.length}人`
  );
  await Promise.all([
    pushSender.send(
      nativeTargets.map((m) => ({ to: m.pushToken as string, title: "ただいマップ", body }))
    ),
    webPushSender.send(
      webTargets.map((m) => ({
        subscription: JSON.parse(m.webPushSubscription as string) as WebPushSubscription,
        title: "ただいマップ",
        body,
      }))
    ),
  ]);
}

function buildProductionRepository(): Repository {
  const { GOOGLE_SHEET_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY } = process.env;
  if (GOOGLE_SHEET_ID && GOOGLE_SERVICE_ACCOUNT_EMAIL && GOOGLE_PRIVATE_KEY) {
    return new SheetsRepository(GOOGLE_SHEET_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY);
  }
  // eslint-disable-next-line no-console
  console.warn(
    "[起動] Googleスプレッドシートの設定(.env)が見つからないため、インメモリの簡易データで起動します。"
  );
  return new MemoryRepository();
}

/**
 * ネイティブアプリ向けの通知の送り先。旧アプリ(Expo Push)は常に有効。
 * タダイマップ2(FCM)は、Firebaseの鍵(.env)が設定されているときだけ有効にする。
 */
function buildProductionPushSender(): PushSender {
  const expo = new ExpoPushSender();
  const { FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY } = process.env;
  if (FIREBASE_PROJECT_ID && FIREBASE_CLIENT_EMAIL && FIREBASE_PRIVATE_KEY) {
    const privateKey = normalizePrivateKey(FIREBASE_PRIVATE_KEY);
    const fcm = new FcmPushSender(FIREBASE_PROJECT_ID, {
      getAccessToken: googleAccessTokenProvider({ projectId: FIREBASE_PROJECT_ID, clientEmail: FIREBASE_CLIENT_EMAIL, privateKey }),
    });
    return new RoutingPushSender(expo, fcm);
  }
  // eslint-disable-next-line no-console
  console.warn("[起動] Firebaseの鍵(.env)が見つからないため、タダイマップ2(FCM)へのプッシュ通知は送信されません。");
  return expo;
}

function buildProductionWebPushSender(): WebPushSender {
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = process.env;
  if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && VAPID_SUBJECT) {
    return new VapidWebPushSender(VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT);
  }
  // eslint-disable-next-line no-console
  console.warn(
    "[起動] Web Push用の鍵(.env)が見つからないため、Web版へのプッシュ通知は送信されません。"
  );
  return new NoopWebPushSender();
}

/**
 * Vercel(Express向けのゼロコンフィグ実行)向けのデフォルトエクスポート。
 * ローカル開発でサーバーを起動する場合は index.ts (app.listen) を使う。
 * テストは名前付きエクスポートの createApp() を使い、依存関係を差し替える。
 */
export default createApp(buildProductionRepository(), buildProductionPushSender(), buildProductionWebPushSender());
