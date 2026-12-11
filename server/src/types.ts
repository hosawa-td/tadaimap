export type PresenceStatus = "home" | "nearby" | "away";

export interface Group {
  groupId: string;
  inviteCode: string;
  inviteCodeExpiresAt: string; // ISO8601
  createdAt: string; // ISO8601
  /** "nearby"ステータスの表示名。グループ共通で、管理者だけが変更できる(初期値「施設内」)。 */
  nearbyLabel: string;
}

export interface Member {
  memberId: string;
  groupId: string;
  deviceId: string;
  name: string;
  showName: boolean;
  status: PresenceStatus;
  statusUpdatedAt: string; // ISO8601
  /** 管理者が、テスト用メンバー(Test・テスト_…)を、一覧に表示し、その状態変更の通知を受け取るのをやめているか。初期値はfalse(表示・通知する)。 */
  hideTestMembers: boolean;
  /** 直近のstatus変更が、本人ではなく管理者による強制変更だったか。trueの場合、通知を送らず、statusUpdatedAtも更新しない(見た目上は時刻を表示しない扱いとする)。 */
  statusSetByAdmin: boolean;
  /** 在宅中の詳細な状態(例:「トイレ中」「入浴中」)。本人が自由に設定できる。状態が変わるたびに空に戻る。 */
  homeDetail: string;
  /** プロフィール画像(JPEGのdata URL。例: "data:image/jpeg;base64,…")。未設定は空文字。 */
  avatar: string;
  homeLat: number | null;
  homeLng: number | null;
  homeRadiusM: number | null;
  /** 自宅より一回り大きい「施設内」判定用の範囲(メートル)。homeRadiusM以上の値。 */
  buildingRadiusM: number | null;
  notifyEnabled: boolean;
  /** ネイティブアプリ(Expo)のプッシュ通知トークン。 */
  pushToken: string | null;
  /** Web版のプッシュ通知(Web Push)の購読情報。JSON文字列({endpoint, keys})で保持する。 */
  webPushSubscription: string | null;
  createdAt: string; // ISO8601
  /** グループを作成した人が管理者。管理者は他のメンバーの状態も手動で変更できる。 */
  isAdmin: boolean;
}

export interface MemberView {
  memberId: string;
  nameOrAnonymous: string;
  isMe: boolean;
  status: PresenceStatus;
  statusUpdatedAt: string;
  /** 直近のstatus変更が管理者による強制変更だったか。trueの場合、画面は時刻("18:32に帰宅"等)を表示しない。 */
  statusSetByAdmin: boolean;
  /** 本人の画面用: テスト用メンバーの表示・通知を受け取る設定(管理者のみ意味を持つ)。他のメンバーの行では常にtrue。 */
  showTestMembers: boolean;
  /** status が "nearby" の場合に表示すべきラベル(グループ共通・管理者が設定した呼び方)。 */
  nearbyLabel: string;
  /** status が "home" の場合に、本人が任意で設定した詳細な状態(例:「トイレ中」)。 */
  homeDetail: string;
  /** プロフィール画像(JPEGのdata URL)。未設定、または名前を隠している他のメンバーの場合は空文字。 */
  avatar: string;
  /** このメンバーが管理者かどうか(管理者は家族一覧で分かるようにする)。 */
  isAdmin: boolean;
  /**
   * 自宅位置・判定範囲(登録済みの場合のみ)。他メンバーの位置情報を見せないよう、
   * isMeがtrueの行にだけ含める(Web版が、画面を開いた瞬間の自動判定に使う)。
   */
  home: { lat: number; lng: number; homeRadiusM: number; buildingRadiusM: number } | null;
}

/** 接続状況の解析用ログ1件。Web版の端末側ログと、サーバーが状態変更時に自動で残すログの両方を表す。 */
export interface LogEntry {
  /** 記録された日時(ISO8601)。端末ログは端末の時計、サーバーログはサーバーの時計。 */
  at: string;
  /** サーバーがログを受け取った日時(ISO8601)。 */
  receivedAt: string;
  memberId: string;
  deviceId: string;
  /** "client"(端末から送信)または "server"(サーバーが自動記録)。 */
  origin: "client" | "server";
  /** 例: "offline" / "online" / "hidden" / "visible" / "status_change" */
  event: string;
  /** 補足情報(JSON文字列等)。 */
  detail: string;
}
