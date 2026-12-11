import { randomUUID } from "crypto";
import { AppError } from "./errors";
import {
  isEffectiveAdmin,
  Repository,
  generateInviteCode,
  inviteCodeExpiryFrom,
} from "./repository";
import { Group, LogEntry, Member, PresenceStatus } from "./types";
import { archiveTabName, archiveTabsToDelete, isWithinKeepDays, RotateLogsResult } from "./logRotation";
import { NEARBY_LABEL_DEFAULT } from "./validation";

/**
 * インメモリ実装。テスト用、および開発初期のローカル動作確認用。
 * 本番運用では repository.sheets.ts (Googleスプレッドシート実装) を使用する。
 */
export class MemoryRepository implements Repository {
  private groups = new Map<string, Group>();
  private members = new Map<string, Member>();
  private logs: LogEntry[] = [];

  async createGroup(deviceId: string, name: string) {
    const now = new Date();
    const group: Group = {
      groupId: randomUUID(),
      inviteCode: this.issueUniqueInviteCode(),
      inviteCodeExpiresAt: inviteCodeExpiryFrom(now),
      createdAt: now.toISOString(),
      nearbyLabel: NEARBY_LABEL_DEFAULT,
    };
    const member: Member = {
      memberId: randomUUID(),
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
    this.groups.set(group.groupId, group);
    this.members.set(member.memberId, member);
    return { group, member };
  }

  async joinGroup(deviceId: string, inviteCode: string, name: string) {
    const group = [...this.groups.values()].find(
      (g) => g.inviteCode === inviteCode
    );
    if (!group) {
      throw new AppError("CODE_NOT_FOUND", "招待コードが見つかりません");
    }
    if (new Date(group.inviteCodeExpiresAt).getTime() < Date.now()) {
      throw new AppError("CODE_EXPIRED", "招待コードの有効期限が切れています");
    }
    // 同じグループへの重複登録だけを防ぐ(1台の端末が複数のグループに参加できるようにするため)
    const existing = await this.getMemberByGroupAndDevice(group.groupId, deviceId);
    if (existing) {
      throw new AppError(
        "ALREADY_JOINED",
        "この端末は既にこのグループに参加しています"
      );
    }
    const trimmedName = name.trim();
    // 端末の再インストール等でdevice_idが変わってしまった場合でも、同じ名前で参加し直せば
    // 元のメンバー(状態の履歴・管理者権限・自宅設定など)を引き継げるようにする
    const groupMembers = await this.getMembersByGroup(group.groupId);
    const previousMember = groupMembers.find((m) => m.name === trimmedName);
    if (previousMember) {
      previousMember.deviceId = deviceId;
      return { group, member: previousMember };
    }
    const now = new Date();
    const member: Member = {
      memberId: randomUUID(),
      groupId: group.groupId,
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
    this.members.set(member.memberId, member);
    return { group, member };
  }

  async getGroup(groupId: string): Promise<Group | null> {
    return this.groups.get(groupId) ?? null;
  }

  async getMembersByGroup(groupId: string): Promise<Member[]> {
    return [...this.members.values()].filter((m) => m.groupId === groupId);
  }

  async getMemberById(memberId: string): Promise<Member | null> {
    return this.members.get(memberId) ?? null;
  }

  async getMemberByGroupAndDevice(groupId: string, deviceId: string): Promise<Member | null> {
    return (
      [...this.members.values()].find(
        (m) => m.groupId === groupId && m.deviceId === deviceId
      ) ?? null
    );
  }

  async getMembersByDeviceId(deviceId: string): Promise<Member[]> {
    return [...this.members.values()].filter((m) => m.deviceId === deviceId);
  }

  async updateHome(
    memberId: string,
    deviceId: string,
    homeLat: number,
    homeLng: number,
    homeRadiusM: number,
    buildingRadiusM: number
  ): Promise<Member> {
    const member = this.requireOwnedMember(memberId, deviceId);
    member.homeLat = homeLat;
    member.homeLng = homeLng;
    member.homeRadiusM = homeRadiusM;
    member.buildingRadiusM = buildingRadiusM;
    return member;
  }

  async updateStatus(
    memberId: string,
    deviceId: string,
    status: PresenceStatus
  ): Promise<Member> {
    const { member, isAdminChange } = await this.requireStatusPermission(memberId, deviceId);
    member.status = status;
    member.statusSetByAdmin = isAdminChange;
    // 管理者による強制変更は、本人が実際に帰宅・外出したタイミングではないため、時刻は更新しない
    if (!isAdminChange) {
      member.statusUpdatedAt = new Date().toISOString();
    }
    member.homeDetail = "";
    return member;
  }

  /** プロフィール画像を変更する。本人、または同じグループの管理者が実行できる。 */
  async updateAvatar(memberId: string, deviceId: string, avatar: string): Promise<Member> {
    const { member } = await this.requireStatusPermission(memberId, deviceId, "このメンバーのプロフィール画像を変更する権限がありません");
    member.avatar = avatar;
    return member;
  }

  async updateHomeDetail(memberId: string, deviceId: string, homeDetail: string): Promise<Member> {
    const member = this.requireOwnedMember(memberId, deviceId);
    member.homeDetail = homeDetail.trim();
    return member;
  }

  async updateProfile(
    memberId: string,
    deviceId: string,
    fields: { name?: string; showName?: boolean; avatar?: string }
  ): Promise<Member> {
    const member = this.requireOwnedMember(memberId, deviceId);
    if (fields.name !== undefined) member.name = fields.name.trim();
    if (fields.showName !== undefined) member.showName = fields.showName;
    if (fields.avatar !== undefined) member.avatar = fields.avatar;
    return member;
  }

  async updateGroupNearbyLabel(groupId: string, deviceId: string, nearbyLabel: string): Promise<Group> {
    const group = this.groups.get(groupId);
    if (!group) {
      throw new AppError("NOT_FOUND", "グループが見つかりません");
    }
    const requester = await this.getMemberByGroupAndDevice(groupId, deviceId);
    const groupMembers = await this.getMembersByGroup(groupId);
    if (!requester || !isEffectiveAdmin(requester, groupMembers)) {
      throw new AppError("FORBIDDEN", "呼び方を変更する権限がありません");
    }
    group.nearbyLabel = nearbyLabel.trim();
    return group;
  }

  async updateShowTestMembers(memberId: string, deviceId: string, showTestMembers: boolean): Promise<Member> {
    const member = this.requireOwnedMember(memberId, deviceId);
    member.hideTestMembers = !showTestMembers;
    return member;
  }

  async updateNotify(
    memberId: string,
    deviceId: string,
    notifyEnabled: boolean
  ): Promise<Member> {
    const member = this.requireOwnedMember(memberId, deviceId);
    member.notifyEnabled = notifyEnabled;
    return member;
  }

  async updatePushToken(
    memberId: string,
    deviceId: string,
    pushToken: string
  ): Promise<Member> {
    const member = this.requireOwnedMember(memberId, deviceId);
    member.pushToken = pushToken;
    return member;
  }

  async updateWebPushSubscription(
    memberId: string,
    deviceId: string,
    subscription: string | null
  ): Promise<Member> {
    const member = this.requireOwnedMember(memberId, deviceId);
    member.webPushSubscription = subscription;
    return member;
  }

  async refreshInviteCode(groupId: string, deviceId: string): Promise<Group> {
    const member = await this.getMemberByGroupAndDevice(groupId, deviceId);
    if (!member) {
      throw new AppError(
        "FORBIDDEN",
        "このグループの招待コードを再発行する権限がありません"
      );
    }
    const group = this.groups.get(groupId);
    if (!group) {
      throw new AppError("NOT_FOUND", "グループが見つかりません");
    }
    const now = new Date();
    group.inviteCode = this.issueUniqueInviteCode();
    group.inviteCodeExpiresAt = inviteCodeExpiryFrom(now);
    return group;
  }

  async leaveGroup(memberId: string, deviceId: string): Promise<void> {
    const member = this.requireOwnedMember(memberId, deviceId);
    this.members.delete(member.memberId);
    const remaining = await this.getMembersByGroup(member.groupId);
    if (remaining.length === 0) {
      this.groups.delete(member.groupId);
    }
  }

  async removeMember(memberId: string, requesterDeviceId: string): Promise<void> {
    const target = this.members.get(memberId);
    if (!target) {
      throw new AppError("NOT_FOUND", "メンバーが見つかりません");
    }
    const requester = await this.getMemberByGroupAndDevice(target.groupId, requesterDeviceId);
    const groupMembers = await this.getMembersByGroup(target.groupId);
    if (!requester || !isEffectiveAdmin(requester, groupMembers)) {
      throw new AppError("FORBIDDEN", "このメンバーを削除する権限がありません");
    }
    if (requester.memberId === target.memberId) {
      throw new AppError("VALIDATION_ERROR", "自分自身の削除はグループの退出から行ってください");
    }
    this.members.delete(target.memberId);
  }

  async deleteGroup(groupId: string, requesterDeviceId: string): Promise<void> {
    const group = this.groups.get(groupId);
    if (!group) {
      throw new AppError("NOT_FOUND", "グループが見つかりません");
    }
    const requester = await this.getMemberByGroupAndDevice(groupId, requesterDeviceId);
    const groupMembers = await this.getMembersByGroup(groupId);
    if (!requester || !isEffectiveAdmin(requester, groupMembers)) {
      throw new AppError("FORBIDDEN", "このグループを削除する権限がありません");
    }
    groupMembers.forEach((m) => this.members.delete(m.memberId));
    this.groups.delete(groupId);
  }

  private requireOwnedMember(memberId: string, deviceId: string): Member {
    const member = this.members.get(memberId);
    if (!member) {
      throw new AppError("NOT_FOUND", "メンバーが見つかりません");
    }
    if (member.deviceId !== deviceId) {
      throw new AppError("FORBIDDEN", "このメンバー情報を操作する権限がありません");
    }
    return member;
  }

  /**
   * 状態(status)は本人に加えて、同じグループの管理者からも変更できる
   * (「管理者は参加者の状態設定を手動で変更もできる」という要件のため)。
   */
  private async requireStatusPermission(
    memberId: string,
    requesterDeviceId: string,
    forbiddenMessage = "このメンバーの状態を変更する権限がありません"
  ): Promise<{ member: Member; isAdminChange: boolean }> {
    const member = this.members.get(memberId);
    if (!member) {
      throw new AppError("NOT_FOUND", "メンバーが見つかりません");
    }
    if (member.deviceId === requesterDeviceId) {
      return { member, isAdminChange: false };
    }
    const requester = await this.getMemberByGroupAndDevice(member.groupId, requesterDeviceId);
    const groupMembers = await this.getMembersByGroup(member.groupId);
    if (!requester || !isEffectiveAdmin(requester, groupMembers)) {
      throw new AppError("FORBIDDEN", forbiddenMessage);
    }
    return { member, isAdminChange: true };
  }

  async addLogs(entries: LogEntry[]): Promise<void> {
    this.logs.push(...entries);
  }

  async getLogs(options: { memberId?: string; limit: number }): Promise<LogEntry[]> {
    const filtered = options.memberId
      ? this.logs.filter((l) => l.memberId === options.memberId)
      : this.logs;
    return [...filtered].reverse().slice(0, options.limit);
  }

  async getMemberHistory(memberId: string, limit: number, now: Date = new Date()): Promise<LogEntry[]> {
    const all = [...this.logArchives.values()].flat().concat(this.logs);
    return all
      .filter((l) => l.memberId === memberId && isWithinKeepDays(l.at, now))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, limit);
  }

  /** ローテート保存先(log_YYYYMMDD)の中身。テストで確認するために公開している。 */
  readonly logArchives = new Map<string, LogEntry[]>();

  async rotateLogs(now: Date, dryRun: boolean): Promise<RotateLogsResult> {
    const tab = archiveTabName(now);
    const all = [...this.logs].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    // 記録時刻が7日より前のログ(端末があとからまとめて送ったもの)は、保存せずに捨てる
    const sorted = all.filter((l) => isWithinKeepDays(l.at, now));
    const droppedOld = all.length - sorted.length;
    const deletedTabs = archiveTabsToDelete([...this.logArchives.keys()], now);
    if (dryRun) return { tab, saved: sorted.length, clearedRows: 0, deletedTabs, droppedOld, dryRun };
    this.logArchives.set(tab, [...(this.logArchives.get(tab) ?? []), ...sorted]);
    this.logs = [];
    for (const name of deletedTabs) this.logArchives.delete(name);
    return { tab, saved: sorted.length, clearedRows: all.length, deletedTabs, droppedOld, dryRun };
  }

  private issueUniqueInviteCode(): string {
    let code = generateInviteCode();
    const existingCodes = new Set([...this.groups.values()].map((g) => g.inviteCode));
    while (existingCodes.has(code)) {
      code = generateInviteCode();
    }
    return code;
  }
}
