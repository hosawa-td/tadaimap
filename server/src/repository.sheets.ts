import { google, sheets_v4 } from "googleapis";
import { AppError } from "./errors";
import {
  isEffectiveAdmin,
  Repository,
  generateInviteCode,
  inviteCodeExpiryFrom,
} from "./repository";
import { Group, LogEntry, Member, PresenceStatus } from "./types";
import { archiveTabName, archiveTabsToDelete, isArchiveTabName, isWithinKeepDays, RotateLogsResult, sortLogRows } from "./logRotation";
import { NEARBY_LABEL_DEFAULT } from "./validation";

const GROUPS_SHEET = "Groups";
const MEMBERS_SHEET = "Members";
const LOGS_SHEET = "Logs";
const LOGS_COLUMNS = ["at", "received_at", "member_id", "device_id", "origin", "event", "detail"] as const;

const GROUPS_COLUMNS = [
  "group_id",
  "invite_code",
  "invite_code_expires_at",
  "created_at",
  // 呼び方のグループ共通化で追加(既存の行との互換性のため末尾に追加)
  "nearby_label",
] as const;
const MEMBERS_COLUMNS = [
  "member_id",
  "group_id",
  "device_id",
  "name",
  "show_name",
  "status",
  "status_updated_at",
  "home_lat",
  "home_lng",
  "home_radius_m",
  "notify_enabled",
  "push_token",
  "created_at",
  // 施設内判定機能で追加(既存の行との互換性のため末尾に追加)
  "building_radius_m",
  // 呼び方をグループ共通(Groupsシート側)に変更したため使用しない。
  // 既存の行の列番号がずれないよう、列自体は残す。
  "nearby_label_unused",
  // 管理者機能で追加(既存の行との互換性のため末尾に追加)
  "is_admin",
  // Web版のプッシュ通知(Web Push)対応で追加(既存の行との互換性のため末尾に追加)
  "web_push_subscription",
  // 在宅中の詳細な状態(トイレ中など)機能で追加(既存の行との互換性のため末尾に追加)
  "home_detail",
  // 管理者による状態の強制変更を区別する機能で追加(既存の行との互換性のため末尾に追加)
  "status_set_by_admin",
  // 管理者がテスト用メンバーの表示・通知をやめる設定で追加(既存の行との互換性のため末尾に追加)
  "hide_test_members",
] as const;

/**
 * 環境変数として貼り付けられた秘密鍵の、よくある入力ミスを吸収する。
 * - 前後に引用符(" や ')がそのまま含まれている場合は取り除く
 * - 改行が "\n" という文字列のまま渡された場合は、実際の改行に変換する
 */
export function normalizePrivateKey(rawKey: string): string {
  let key = rawKey.trim();
  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    key = key.slice(1, -1);
  }
  return key.replace(/\\n/g, "\n");
}

function toBool(v: unknown): boolean {
  return v === true || v === "TRUE" || v === "true" || v === 1;
}

function toNumberOrNull(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Googleスプレッドシートを簡易DBとして使う本番用実装。
 * サービスアカウント経由で、共有ドライブ上のスプレッドシートを読み書きする。
 * (外部インターフェース設計書・スプレッドシート設計書を参照)
 */
export class SheetsRepository implements Repository {
  private sheetsApi: sheets_v4.Sheets;
  private spreadsheetId: string;

  constructor(spreadsheetId: string, serviceAccountEmail: string, privateKey: string) {
    const auth = new google.auth.JWT({
      email: serviceAccountEmail,
      key: normalizePrivateKey(privateKey),
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
    this.sheetsApi = google.sheets({ version: "v4", auth });
    this.spreadsheetId = spreadsheetId;
  }

  private async readSheet(sheetName: string): Promise<string[][]> {
    const res = await this.sheetsApi.spreadsheets.values.get({
      spreadsheetId: this.spreadsheetId,
      range: `${sheetName}!A:Z`,
    });
    return (res.data.values as string[][]) ?? [];
  }

  private async appendRow(sheetName: string, row: (string | number | boolean | null)[]) {
    await this.sheetsApi.spreadsheets.values.append({
      spreadsheetId: this.spreadsheetId,
      range: `${sheetName}!A:A`,
      valueInputOption: "RAW",
      requestBody: { values: [row.map((v) => (v === null ? "" : v))] },
    });
  }

  private async updateRow(sheetName: string, rowNumber1Based: number, row: (string | number | boolean | null)[]) {
    await this.sheetsApi.spreadsheets.values.update({
      spreadsheetId: this.spreadsheetId,
      range: `${sheetName}!A${rowNumber1Based}:${columnLetter(row.length)}${rowNumber1Based}`,
      valueInputOption: "RAW",
      requestBody: { values: [row.map((v) => (v === null ? "" : v))] },
    });
  }

  private async deleteRow(sheetName: string, sheetId: number, rowNumber1Based: number) {
    await this.deleteRows(sheetName, sheetId, [rowNumber1Based]);
  }

  /**
   * 複数行をまとめて削除する。行番号が大きい順に削除リクエストを並べることで、
   * 1件削除するたびに以降の行番号がずれる問題を避ける。
   */
  private async deleteRows(sheetName: string, sheetId: number, rowNumbers1Based: number[]) {
    if (rowNumbers1Based.length === 0) return;
    const sorted = [...rowNumbers1Based].sort((a, b) => b - a);
    await this.sheetsApi.spreadsheets.batchUpdate({
      spreadsheetId: this.spreadsheetId,
      requestBody: {
        requests: sorted.map((rowNumber1Based) => ({
          deleteDimension: {
            range: {
              sheetId,
              dimension: "ROWS",
              startIndex: rowNumber1Based - 1,
              endIndex: rowNumber1Based,
            },
          },
        })),
      },
    });
  }

  private async getSheetId(sheetName: string): Promise<number> {
    const meta = await this.sheetsApi.spreadsheets.get({ spreadsheetId: this.spreadsheetId });
    const sheet = meta.data.sheets?.find((s) => s.properties?.title === sheetName);
    if (sheet?.properties?.sheetId == null) {
      throw new Error(`シート ${sheetName} が見つかりません`);
    }
    return sheet.properties.sheetId;
  }

  /** Logsシートが無ければ、見出し行つきで作成する(初回のログ保存時に自動で行う)。 */
  private async ensureLogsSheet(): Promise<void> {
    const meta = await this.sheetsApi.spreadsheets.get({ spreadsheetId: this.spreadsheetId });
    if (meta.data.sheets?.some((s) => s.properties?.title === LOGS_SHEET)) return;
    await this.sheetsApi.spreadsheets.batchUpdate({
      spreadsheetId: this.spreadsheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: LOGS_SHEET } } }] },
    });
    await this.appendRow(LOGS_SHEET, [...LOGS_COLUMNS]);
  }

  async addLogs(entries: LogEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const values = entries.map((e) => [e.at, e.receivedAt, e.memberId, e.deviceId, e.origin, e.event, e.detail]);
    const append = () =>
      this.sheetsApi.spreadsheets.values.append({
        spreadsheetId: this.spreadsheetId,
        range: `${LOGS_SHEET}!A:A`,
        valueInputOption: "RAW",
        requestBody: { values },
      });
    try {
      await append();
    } catch (err) {
      await this.ensureLogsSheet();
      await append();
    }
  }

  async getLogs(options: { memberId?: string; limit: number }): Promise<LogEntry[]> {
    let rows: string[][];
    try {
      rows = await this.readSheet(LOGS_SHEET);
    } catch (err) {
      return [];
    }
    const entries: LogEntry[] = rows
      .slice(1)
      .filter((r) => r[0])
      .map((r) => ({
        at: r[0],
        receivedAt: r[1] ?? "",
        memberId: r[2] ?? "",
        deviceId: r[3] ?? "",
        origin: (r[4] === "server" ? "server" : "client") as "client" | "server",
        event: r[5] ?? "",
        detail: r[6] ?? "",
      }))
      .filter((e) => !options.memberId || e.memberId === options.memberId);
    return entries.reverse().slice(0, options.limit);
  }

  async getMemberHistory(memberId: string, limit: number, now: Date = new Date()): Promise<LogEntry[]> {
    // 「Logs」と、保存済みの「log_YYYYMMDD」をまとめて1回で読む
    let titles: string[];
    try {
      const meta = await this.sheetsApi.spreadsheets.get({
        spreadsheetId: this.spreadsheetId,
        fields: "sheets.properties(title)",
      });
      titles = (meta.data.sheets ?? []).map((s) => s.properties?.title ?? "");
    } catch (err) {
      return [];
    }
    const targets = titles.filter((t) => t === LOGS_SHEET || isArchiveTabName(t));
    if (targets.length === 0) return [];
    const res = await this.sheetsApi.spreadsheets.values.batchGet({
      spreadsheetId: this.spreadsheetId,
      ranges: targets.map((t) => `${t}!A:G`),
    });
    const entries: LogEntry[] = [];
    for (const range of res.data.valueRanges ?? []) {
      for (const r of ((range.values as string[][]) ?? []).slice(1)) {
        // 各シートの1行目は見出し
        if (!r[0] || r[2] !== memberId) continue;
        // 端末があとからまとめて送った古いログが、新しい日のシートに混ざるため、記録時刻でも7日を判定する
        if (!isWithinKeepDays(r[0], now)) continue;
        entries.push({
          at: r[0],
          receivedAt: r[1] ?? "",
          memberId: r[2] ?? "",
          deviceId: r[3] ?? "",
          origin: (r[4] === "server" ? "server" : "client") as "client" | "server",
          event: r[5] ?? "",
          detail: r[6] ?? "",
        });
      }
    }
    return entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit);
  }

  async rotateLogs(now: Date, dryRun: boolean): Promise<RotateLogsResult> {
    const tab = archiveTabName(now);
    let rows: string[][];
    try {
      rows = await this.readSheet(LOGS_SHEET);
    } catch (err) {
      return { tab, saved: 0, clearedRows: 0, deletedTabs: [], dryRun };
    }
    const body = rows.slice(1); // 1行目は見出し
    const allSorted = sortLogRows(body);
    // 記録時刻が7日より前のログ(端末があとからまとめて送ったもの)は、保存せずに捨てる
    const sorted = allSorted.filter((r) => isWithinKeepDays(r[0], now));
    const droppedOld = allSorted.length - sorted.length;

    const meta = await this.sheetsApi.spreadsheets.get({
      spreadsheetId: this.spreadsheetId,
      fields: "sheets.properties(sheetId,title)",
    });
    const sheetList = (meta.data.sheets ?? []).map((s) => s.properties).filter((p) => !!p);
    const deletedTabs = archiveTabsToDelete(
      sheetList.map((p) => p?.title ?? ""),
      now
    );
    if (dryRun) return { tab, saved: sorted.length, clearedRows: 0, deletedTabs, droppedOld, dryRun };

    // 1. 保存先のシートが無ければ、見出しつきで作る(同じ日の再実行では、既存のシートに追記する)
    if (!sheetList.some((p) => p?.title === tab)) {
      await this.sheetsApi.spreadsheets.batchUpdate({
        spreadsheetId: this.spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title: tab } } }] },
      });
      await this.appendRow(tab, [...LOGS_COLUMNS]);
    }

    // 2. ログを保存先へ移す。書き込んだ行数を確認できてから、元のログを消す
    if (sorted.length > 0) {
      const before = (await this.readSheet(tab)).length;
      await this.sheetsApi.spreadsheets.values.append({
        spreadsheetId: this.spreadsheetId,
        range: `${tab}!A:A`,
        valueInputOption: "RAW",
        requestBody: { values: sorted },
      });
      const after = (await this.readSheet(tab)).length;
      if (after - before !== sorted.length) {
        throw new Error(`${tab} への保存を確認できませんでした(期待 ${sorted.length} 行、実際 ${after - before} 行)。Logsは消していません`);
      }
    }

    // 3. 読み取った行だけを消す(その後に追加されたログは、下に残る)
    if (body.length > 0) {
      const logsSheetId = sheetList.find((p) => p?.title === LOGS_SHEET)?.sheetId;
      if (logsSheetId === undefined || logsSheetId === null) throw new Error(`${LOGS_SHEET} シートが見つかりません`);
      await this.sheetsApi.spreadsheets.batchUpdate({
        spreadsheetId: this.spreadsheetId,
        requestBody: {
          requests: [
            {
              deleteDimension: {
                range: { sheetId: logsSheetId, dimension: "ROWS", startIndex: 1, endIndex: 1 + body.length },
              },
            },
          ],
        },
      });
    }

    // 4. 7日より前の保存シートを削除する
    const deleteRequests = sheetList
      .filter((p) => p?.title && deletedTabs.includes(p.title) && p.sheetId !== undefined && p.sheetId !== null)
      .map((p) => ({ deleteSheet: { sheetId: p?.sheetId as number } }));
    if (deleteRequests.length > 0) {
      await this.sheetsApi.spreadsheets.batchUpdate({
        spreadsheetId: this.spreadsheetId,
        requestBody: { requests: deleteRequests },
      });
    }
    return { tab, saved: sorted.length, clearedRows: body.length, deletedTabs, droppedOld, dryRun };
  }

  private rowToGroup(row: string[]): Group {
    return {
      groupId: row[0],
      inviteCode: row[1],
      inviteCodeExpiresAt: row[2],
      createdAt: row[3],
      nearbyLabel: row[4] || NEARBY_LABEL_DEFAULT,
    };
  }

  private groupToRow(g: Group): string[] {
    return [g.groupId, g.inviteCode, g.inviteCodeExpiresAt, g.createdAt, g.nearbyLabel];
  }

  private rowToMember(row: string[]): Member {
    return {
      memberId: row[0],
      groupId: row[1],
      deviceId: row[2],
      name: row[3],
      showName: toBool(row[4]),
      status: (row[5] as PresenceStatus) || "away",
      statusUpdatedAt: row[6],
      homeLat: toNumberOrNull(row[7]),
      homeLng: toNumberOrNull(row[8]),
      homeRadiusM: toNumberOrNull(row[9]),
      notifyEnabled: row[10] === undefined ? true : toBool(row[10]),
      pushToken: row[11] || null,
      createdAt: row[12],
      buildingRadiusM: toNumberOrNull(row[13]),
      // row[14] (nearby_label_unused) は過去の名残の列。呼び方はGroups側で管理する。
      isAdmin: toBool(row[15]),
      webPushSubscription: row[16] || null,
      homeDetail: row[17] || "",
      statusSetByAdmin: toBool(row[18]),
      hideTestMembers: toBool(row[19]),
      avatar: row[20] || "",
    };
  }

  private memberToRow(m: Member): (string | number | boolean)[] {
    return [
      m.memberId,
      m.groupId,
      m.deviceId,
      m.name,
      m.showName,
      m.status,
      m.statusUpdatedAt,
      m.homeLat ?? "",
      m.homeLng ?? "",
      m.homeRadiusM ?? "",
      m.notifyEnabled,
      m.pushToken ?? "",
      m.createdAt,
      m.buildingRadiusM ?? "",
      "",
      m.isAdmin,
      m.webPushSubscription ?? "",
      m.homeDetail,
      m.statusSetByAdmin,
      m.hideTestMembers,
      m.avatar,
    ];
  }

  private async findGroupRow(groupId: string): Promise<{ rowNumber: number; group: Group } | null> {
    const rows = await this.readSheet(GROUPS_SHEET);
    for (let i = 1; i < rows.length; i++) {
      if (rows[i][0] === groupId) {
        return { rowNumber: i + 1, group: this.rowToGroup(rows[i]) };
      }
    }
    return null;
  }

  private async findGroupByInviteCode(inviteCode: string): Promise<{ rowNumber: number; group: Group } | null> {
    const rows = await this.readSheet(GROUPS_SHEET);
    for (let i = 1; i < rows.length; i++) {
      if (rows[i][1] === inviteCode) {
        return { rowNumber: i + 1, group: this.rowToGroup(rows[i]) };
      }
    }
    return null;
  }

  private async findMemberRow(memberId: string): Promise<{ rowNumber: number; member: Member } | null> {
    const rows = await this.readSheet(MEMBERS_SHEET);
    for (let i = 1; i < rows.length; i++) {
      if (rows[i][0] === memberId) {
        return { rowNumber: i + 1, member: this.rowToMember(rows[i]) };
      }
    }
    return null;
  }

  async createGroup(deviceId: string, name: string) {
    const now = new Date();
    const group: Group = {
      groupId: cryptoRandomId(),
      inviteCode: await this.issueUniqueInviteCode(),
      inviteCodeExpiresAt: inviteCodeExpiryFrom(now),
      createdAt: now.toISOString(),
      nearbyLabel: NEARBY_LABEL_DEFAULT,
    };
    const member: Member = {
      memberId: cryptoRandomId(),
      groupId: group.groupId,
      deviceId,
      name: name.trim(),
      showName: true,
      status: "away",
      statusUpdatedAt: now.toISOString(),
      statusSetByAdmin: false,
      hideTestMembers: false,
      avatar: "",
      homeDetail: "",
      homeLat: null,
      homeLng: null,
      homeRadiusM: null,
      buildingRadiusM: null,
      notifyEnabled: true,
      pushToken: null,
      webPushSubscription: null,
      createdAt: now.toISOString(),
      isAdmin: true,
    };
    await this.appendRow(GROUPS_SHEET, this.groupToRow(group));
    await this.appendRow(MEMBERS_SHEET, this.memberToRow(member));
    return { group, member };
  }

  async joinGroup(deviceId: string, inviteCode: string, name: string) {
    const found = await this.findGroupByInviteCode(inviteCode);
    if (!found) throw new AppError("CODE_NOT_FOUND", "招待コードが見つかりません");
    if (new Date(found.group.inviteCodeExpiresAt).getTime() < Date.now()) {
      throw new AppError("CODE_EXPIRED", "招待コードの有効期限が切れています");
    }
    // 同じグループへの重複登録だけを防ぐ(1台の端末が複数のグループに参加できるようにするため)
    const existing = await this.getMemberByGroupAndDevice(found.group.groupId, deviceId);
    if (existing) {
      throw new AppError("ALREADY_JOINED", "この端末は既にこのグループに参加しています");
    }
    const trimmedName = name.trim();
    // 端末の再インストール等でdevice_idが変わってしまった場合でも、同じ名前で参加し直せば
    // 元のメンバー(状態の履歴・管理者権限・自宅設定など)を引き継げるようにする
    const memberRows = await this.readSheet(MEMBERS_SHEET);
    const previousRowIndex = memberRows.findIndex(
      (r, i) => i > 0 && r[1] === found.group.groupId && r[3] === trimmedName
    );
    if (previousRowIndex !== -1) {
      const previousMember = this.rowToMember(memberRows[previousRowIndex]);
      previousMember.deviceId = deviceId;
      await this.updateRow(MEMBERS_SHEET, previousRowIndex + 1, this.memberToRow(previousMember));
      return { group: found.group, member: previousMember };
    }
    const now = new Date();
    const member: Member = {
      memberId: cryptoRandomId(),
      groupId: found.group.groupId,
      deviceId,
      name: trimmedName,
      showName: true,
      status: "away",
      statusUpdatedAt: now.toISOString(),
      statusSetByAdmin: false,
      hideTestMembers: false,
      avatar: "",
      homeDetail: "",
      homeLat: null,
      homeLng: null,
      homeRadiusM: null,
      buildingRadiusM: null,
      notifyEnabled: true,
      pushToken: null,
      webPushSubscription: null,
      createdAt: now.toISOString(),
      isAdmin: false,
    };
    await this.appendRow(MEMBERS_SHEET, this.memberToRow(member));
    return { group: found.group, member };
  }

  async getGroup(groupId: string): Promise<Group | null> {
    const found = await this.findGroupRow(groupId);
    return found?.group ?? null;
  }

  async getMembersByGroup(groupId: string): Promise<Member[]> {
    const rows = await this.readSheet(MEMBERS_SHEET);
    return rows.slice(1).filter((r) => r[1] === groupId).map((r) => this.rowToMember(r));
  }

  async getMemberById(memberId: string): Promise<Member | null> {
    const found = await this.findMemberRow(memberId);
    return found?.member ?? null;
  }

  async getMemberByGroupAndDevice(groupId: string, deviceId: string): Promise<Member | null> {
    const rows = await this.readSheet(MEMBERS_SHEET);
    const row = rows.slice(1).find((r) => r[1] === groupId && r[2] === deviceId);
    return row ? this.rowToMember(row) : null;
  }

  async getMembersByDeviceId(deviceId: string): Promise<Member[]> {
    const rows = await this.readSheet(MEMBERS_SHEET);
    return rows.slice(1).filter((r) => r[2] === deviceId).map((r) => this.rowToMember(r));
  }

  private async requireOwnedMemberRow(memberId: string, deviceId: string) {
    const found = await this.findMemberRow(memberId);
    if (!found) throw new AppError("NOT_FOUND", "メンバーが見つかりません");
    if (found.member.deviceId !== deviceId) {
      throw new AppError("FORBIDDEN", "このメンバー情報を操作する権限がありません");
    }
    return found;
  }

  async updateHome(
    memberId: string,
    deviceId: string,
    homeLat: number,
    homeLng: number,
    homeRadiusM: number,
    buildingRadiusM: number
  ) {
    const { rowNumber, member } = await this.requireOwnedMemberRow(memberId, deviceId);
    member.homeLat = homeLat;
    member.homeLng = homeLng;
    member.homeRadiusM = homeRadiusM;
    member.buildingRadiusM = buildingRadiusM;
    await this.updateRow(MEMBERS_SHEET, rowNumber, this.memberToRow(member));
    return member;
  }

  async updateStatus(memberId: string, deviceId: string, status: PresenceStatus) {
    const { rowNumber, member, isAdminChange } = await this.requireStatusPermissionRow(memberId, deviceId);
    member.status = status;
    member.statusSetByAdmin = isAdminChange;
    // 管理者による強制変更は、本人が実際に帰宅・外出したタイミングではないため、時刻は更新しない
    if (!isAdminChange) {
      member.statusUpdatedAt = new Date().toISOString();
    }
    member.homeDetail = "";
    await this.updateRow(MEMBERS_SHEET, rowNumber, this.memberToRow(member));
    return member;
  }

  async updateHomeDetail(memberId: string, deviceId: string, homeDetail: string) {
    const { rowNumber, member } = await this.requireOwnedMemberRow(memberId, deviceId);
    member.homeDetail = homeDetail.trim();
    await this.updateRow(MEMBERS_SHEET, rowNumber, this.memberToRow(member));
    return member;
  }

  /**
   * 状態(status)は本人に加えて、同じグループの管理者からも変更できる
   * (「管理者は参加者の状態設定を手動で変更もできる」という要件のため)。
   */
  private async requireStatusPermissionRow(
    memberId: string,
    requesterDeviceId: string,
    forbiddenMessage = "このメンバーの状態を変更する権限がありません"
  ) {
    const found = await this.findMemberRow(memberId);
    if (!found) throw new AppError("NOT_FOUND", "メンバーが見つかりません");
    if (found.member.deviceId === requesterDeviceId) {
      return { ...found, isAdminChange: false };
    }
    const requester = await this.getMemberByGroupAndDevice(found.member.groupId, requesterDeviceId);
    const groupMembers = await this.getMembersByGroup(found.member.groupId);
    if (!requester || !isEffectiveAdmin(requester, groupMembers)) {
      throw new AppError("FORBIDDEN", forbiddenMessage);
    }
    return { ...found, isAdminChange: true };
  }

  /** プロフィール画像を変更する。本人、または同じグループの管理者が実行できる。 */
  async updateAvatar(memberId: string, deviceId: string, avatar: string) {
    const { rowNumber, member } = await this.requireStatusPermissionRow(
      memberId,
      deviceId,
      "このメンバーのプロフィール画像を変更する権限がありません"
    );
    member.avatar = avatar;
    await this.updateRow(MEMBERS_SHEET, rowNumber, this.memberToRow(member));
    return member;
  }

  async updateProfile(
    memberId: string,
    deviceId: string,
    fields: { name?: string; showName?: boolean; avatar?: string }
  ) {
    const { rowNumber, member } = await this.requireOwnedMemberRow(memberId, deviceId);
    if (fields.name !== undefined) member.name = fields.name.trim();
    if (fields.showName !== undefined) member.showName = fields.showName;
    if (fields.avatar !== undefined) member.avatar = fields.avatar;
    await this.updateRow(MEMBERS_SHEET, rowNumber, this.memberToRow(member));
    return member;
  }

  async updateGroupNearbyLabel(groupId: string, deviceId: string, nearbyLabel: string): Promise<Group> {
    const found = await this.findGroupRow(groupId);
    if (!found) throw new AppError("NOT_FOUND", "グループが見つかりません");
    const requester = await this.getMemberByGroupAndDevice(groupId, deviceId);
    const groupMembers = await this.getMembersByGroup(groupId);
    if (!requester || !isEffectiveAdmin(requester, groupMembers)) {
      throw new AppError("FORBIDDEN", "呼び方を変更する権限がありません");
    }
    found.group.nearbyLabel = nearbyLabel.trim();
    await this.updateRow(GROUPS_SHEET, found.rowNumber, this.groupToRow(found.group));
    return found.group;
  }

  async updateShowTestMembers(memberId: string, deviceId: string, showTestMembers: boolean) {
    const { rowNumber, member } = await this.requireOwnedMemberRow(memberId, deviceId);
    member.hideTestMembers = !showTestMembers;
    await this.updateRow(MEMBERS_SHEET, rowNumber, this.memberToRow(member));
    return member;
  }

  async updateNotify(memberId: string, deviceId: string, notifyEnabled: boolean) {
    const { rowNumber, member } = await this.requireOwnedMemberRow(memberId, deviceId);
    member.notifyEnabled = notifyEnabled;
    await this.updateRow(MEMBERS_SHEET, rowNumber, this.memberToRow(member));
    return member;
  }

  async updatePushToken(memberId: string, deviceId: string, pushToken: string) {
    const { rowNumber, member } = await this.requireOwnedMemberRow(memberId, deviceId);
    member.pushToken = pushToken;
    await this.updateRow(MEMBERS_SHEET, rowNumber, this.memberToRow(member));
    return member;
  }

  async updateWebPushSubscription(memberId: string, deviceId: string, subscription: string | null) {
    const { rowNumber, member } = await this.requireOwnedMemberRow(memberId, deviceId);
    member.webPushSubscription = subscription;
    await this.updateRow(MEMBERS_SHEET, rowNumber, this.memberToRow(member));
    return member;
  }

  async refreshInviteCode(groupId: string, deviceId: string): Promise<Group> {
    const member = await this.getMemberByGroupAndDevice(groupId, deviceId);
    if (!member) {
      throw new AppError("FORBIDDEN", "このグループの招待コードを再発行する権限がありません");
    }
    const found = await this.findGroupRow(groupId);
    if (!found) throw new AppError("NOT_FOUND", "グループが見つかりません");
    const now = new Date();
    found.group.inviteCode = await this.issueUniqueInviteCode();
    found.group.inviteCodeExpiresAt = inviteCodeExpiryFrom(now);
    await this.updateRow(GROUPS_SHEET, found.rowNumber, this.groupToRow(found.group));
    return found.group;
  }

  async leaveGroup(memberId: string, deviceId: string): Promise<void> {
    const { rowNumber, member } = await this.requireOwnedMemberRow(memberId, deviceId);
    const membersSheetId = await this.getSheetId(MEMBERS_SHEET);
    await this.deleteRow(MEMBERS_SHEET, membersSheetId, rowNumber);
    const remaining = await this.getMembersByGroup(member.groupId);
    if (remaining.length === 0) {
      const found = await this.findGroupRow(member.groupId);
      if (found) {
        const groupsSheetId = await this.getSheetId(GROUPS_SHEET);
        await this.deleteRow(GROUPS_SHEET, groupsSheetId, found.rowNumber);
      }
    }
  }

  async removeMember(memberId: string, requesterDeviceId: string): Promise<void> {
    const found = await this.findMemberRow(memberId);
    if (!found) {
      throw new AppError("NOT_FOUND", "メンバーが見つかりません");
    }
    const requester = await this.getMemberByGroupAndDevice(found.member.groupId, requesterDeviceId);
    const groupMembers = await this.getMembersByGroup(found.member.groupId);
    if (!requester || !isEffectiveAdmin(requester, groupMembers)) {
      throw new AppError("FORBIDDEN", "このメンバーを削除する権限がありません");
    }
    if (requester.memberId === found.member.memberId) {
      throw new AppError("VALIDATION_ERROR", "自分自身の削除はグループの退出から行ってください");
    }
    const membersSheetId = await this.getSheetId(MEMBERS_SHEET);
    await this.deleteRow(MEMBERS_SHEET, membersSheetId, found.rowNumber);
  }

  async deleteGroup(groupId: string, requesterDeviceId: string): Promise<void> {
    const foundGroup = await this.findGroupRow(groupId);
    if (!foundGroup) {
      throw new AppError("NOT_FOUND", "グループが見つかりません");
    }
    const requester = await this.getMemberByGroupAndDevice(groupId, requesterDeviceId);
    const groupMembers = await this.getMembersByGroup(groupId);
    if (!requester || !isEffectiveAdmin(requester, groupMembers)) {
      throw new AppError("FORBIDDEN", "このグループを削除する権限がありません");
    }
    const memberRows = await this.readSheet(MEMBERS_SHEET);
    const rowNumbers = memberRows
      .map((r, i) => ({ row: r, rowNumber: i + 1 }))
      .filter(({ row, rowNumber }) => rowNumber > 1 && row[1] === groupId)
      .map(({ rowNumber }) => rowNumber);
    const membersSheetId = await this.getSheetId(MEMBERS_SHEET);
    await this.deleteRows(MEMBERS_SHEET, membersSheetId, rowNumbers);
    const groupsSheetId = await this.getSheetId(GROUPS_SHEET);
    await this.deleteRow(GROUPS_SHEET, groupsSheetId, foundGroup.rowNumber);
  }

  private async issueUniqueInviteCode(): Promise<string> {
    const rows = await this.readSheet(GROUPS_SHEET);
    const existing = new Set(rows.slice(1).map((r) => r[1]));
    let code = generateInviteCode();
    while (existing.has(code)) {
      code = generateInviteCode();
    }
    return code;
  }
}

function cryptoRandomId(): string {
  // Node 18+ globalThis.crypto.randomUUID を利用
  return globalThis.crypto?.randomUUID?.() ?? require("crypto").randomUUID();
}

function columnLetter(count: number): string {
  let n = count;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

export { GROUPS_COLUMNS, MEMBERS_COLUMNS };
