import { Group, LogEntry, Member, PresenceStatus } from "./types";
import { RotateLogsResult } from "./logRotation";

export interface Repository {
  createGroup(deviceId: string, name: string): Promise<{ group: Group; member: Member }>;

  joinGroup(
    deviceId: string,
    inviteCode: string,
    name: string
  ): Promise<{ group: Group; member: Member }>;

  getGroup(groupId: string): Promise<Group | null>;

  getMembersByGroup(groupId: string): Promise<Member[]>;

  getMemberById(memberId: string): Promise<Member | null>;

  /** 指定したグループの中で、この端末が持っているメンバー行を返す(1台の端末が複数グループに参加できるため)。 */
  getMemberByGroupAndDevice(groupId: string, deviceId: string): Promise<Member | null>;

  /** この端末が参加しているすべてのグループのメンバー行を、DB(スプレッドシート)から取得する。 */
  getMembersByDeviceId(deviceId: string): Promise<Member[]>;

  updateHome(
    memberId: string,
    deviceId: string,
    homeLat: number,
    homeLng: number,
    homeRadiusM: number,
    buildingRadiusM: number
  ): Promise<Member>;

  /** 状態(status)を変更する。あわせて homeDetail は自動的に空へ戻す。 */
  updateStatus(
    memberId: string,
    deviceId: string,
    status: PresenceStatus
  ): Promise<Member>;

  /** 在宅中の詳細な状態(例:「トイレ中」)を変更する。本人のみ実行できる。 */
  updateHomeDetail(memberId: string, deviceId: string, homeDetail: string): Promise<Member>;

  /** プロフィール画像を変更する。本人、または同じグループの管理者が実行できる(空文字で削除)。 */
  updateAvatar(memberId: string, deviceId: string, avatar: string): Promise<Member>;

  updateProfile(
    memberId: string,
    deviceId: string,
    fields: { name?: string; showName?: boolean; avatar?: string }
  ): Promise<Member>;

  /** "nearby"ステータスの呼び方(グループ共通)を変更する。管理者のみ実行できる。 */
  updateGroupNearbyLabel(groupId: string, deviceId: string, nearbyLabel: string): Promise<Group>;

  updateNotify(
    memberId: string,
    deviceId: string,
    notifyEnabled: boolean
  ): Promise<Member>;

  /** 管理者の設定: テスト用メンバーを一覧に表示し、その状態変更の通知を受け取るか。 */
  updateShowTestMembers(memberId: string, deviceId: string, showTestMembers: boolean): Promise<Member>;

  updatePushToken(
    memberId: string,
    deviceId: string,
    pushToken: string
  ): Promise<Member>;

  /** Web版のプッシュ通知(Web Push)の購読情報を登録・解除する。nullで解除。 */
  updateWebPushSubscription(
    memberId: string,
    deviceId: string,
    subscription: string | null
  ): Promise<Member>;

  refreshInviteCode(groupId: string, deviceId: string): Promise<Group>;

  /** 本人がグループから抜ける。 */
  leaveGroup(memberId: string, deviceId: string): Promise<void>;

  /** 管理者が、自分以外のメンバーをグループから削除する。 */
  removeMember(memberId: string, requesterDeviceId: string): Promise<void>;

  /** 管理者がグループそのものを削除する(所属メンバー全員も削除される)。 */
  deleteGroup(groupId: string, requesterDeviceId: string): Promise<void>;

  /** 接続状況の解析用ログを追記する。 */
  addLogs(entries: LogEntry[]): Promise<void>;

  /** 解析用ログを新しい順に取得する。memberIdを指定するとそのメンバー分だけに絞る。 */
  getLogs(options: { memberId?: string; limit: number }): Promise<LogEntry[]>;

  /**
   * 指定メンバーのログを、現在の「Logs」と、ローテートで保存した「log_YYYYMMDD」(直近7日分)の両方から集め、
   * 新しい順に返す(F28)。記録時刻が7日より前(日本時間で、今日を含む7日の外)のログは返さない。
   */
  getMemberHistory(memberId: string, limit: number, now?: Date): Promise<LogEntry[]>;

  /**
   * ログのローテート保存。「Logs」のログを、実行日(日本時間)の保存先「log_YYYYMMDD」へ移して「Logs」を空にし、
   * 7日より前の「log_YYYYMMDD」を削除する。dryRunがtrueなら、何も変えずに結果の見込みだけを返す。
   */
  rotateLogs(now: Date, dryRun: boolean): Promise<RotateLogsResult>;
}

/**
 * 指定したメンバーが、そのグループの管理者として扱えるかを判定する。
 * 通常は member.isAdmin を見るだけでよいが、この機能を追加する前に
 * 作られたグループには is_admin の記録が無いため、その場合は
 * 作成日時が最も古いメンバーを管理者とみなす(後方互換のため)。
 */
export function isEffectiveAdmin(candidate: Member, groupMembers: Member[]): boolean {
  if (candidate.isAdmin) return true;
  const anyExplicitAdmin = groupMembers.some((m) => m.isAdmin);
  if (anyExplicitAdmin) return false;
  const earliest = groupMembers.reduce((a, b) =>
    new Date(a.createdAt).getTime() <= new Date(b.createdAt).getTime() ? a : b
  );
  return candidate.memberId === earliest.memberId;
}

export const INVITE_CODE_VALID_DAYS = 7;

export function generateInviteCode(): string {
  const n = Math.floor(Math.random() * 1_000_000);
  return n.toString().padStart(6, "0");
}

export function inviteCodeExpiryFrom(now: Date): string {
  const expires = new Date(now.getTime());
  expires.setDate(expires.getDate() + INVITE_CODE_VALID_DAYS);
  return expires.toISOString();
}
