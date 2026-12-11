import { PushMessage, PushSender } from "./push";

/** FCM(Firebase Cloud Messaging)の登録トークンの形式か。Expoのトークン("ExponentPushToken[…]")とは区別する。 */
export function isFcmToken(token: string): boolean {
  return token.length >= 20 && !/^Expo(nent)?PushToken\[/.test(token) && !/\s/.test(token);
}

export interface FcmCredentials {
  projectId: string;
  clientEmail: string;
  /** 秘密鍵。改行は実際の改行に直したもの(normalizePrivateKey済み) */
  privateKey: string;
}

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface FcmSenderOptions {
  /** OAuthのアクセストークンを返す(テストで差し替える) */
  getAccessToken: () => Promise<string>;
  fetchFn?: FetchFn;
  /** 通知チャンネル(Androidアプリ側で作るもの)。重要度を高くして、省電力中でもすぐ知らせる */
  channelId?: string;
}

/**
 * FCM HTTP v1 で、ネイティブアプリ(タダイマップ2のAndroid版)へ直接プッシュ通知を送る。
 * 送信失敗はログに記録するのみとし、呼び出し元の処理を失敗させない(外部インターフェース設計書 1. の方針)。
 */
export class FcmPushSender implements PushSender {
  private readonly fetchFn: FetchFn;
  private readonly channelId: string;

  constructor(private readonly projectId: string, private readonly options: FcmSenderOptions) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.channelId = options.channelId ?? "tadaimap_status";
  }

  async send(messages: PushMessage[]): Promise<void> {
    const targets = messages.filter((m) => isFcmToken(m.to));
    if (targets.length === 0) return;
    try {
      const accessToken = await this.options.getAccessToken();
      // 1件の失敗が他の宛先に影響しないよう、宛先ごとに送る
      await Promise.all(targets.map((m) => this.sendOne(accessToken, m)));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[fcm] 通知の送信に失敗しました", err);
    }
  }

  private async sendOne(accessToken: string, m: PushMessage): Promise<void> {
    try {
      const res = await this.fetchFn(`https://fcm.googleapis.com/v1/projects/${this.projectId}/messages:send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: {
            token: m.to,
            // 「データのみ」で送る。アプリ側(TadaimapMessagingService)が、色つきのアプリアイコンを付けて通知を組み立てる
            data: { title: m.title, body: m.body, channel_id: this.channelId },
            android: { priority: "HIGH" },
          },
        }),
      });
      if (res.ok) {
        // eslint-disable-next-line no-console
        console.log("[fcm] 通知を送りました");
      } else {
        // eslint-disable-next-line no-console
        console.error(`[fcm] 通知を送れませんでした(HTTP ${res.status})`, (await res.text()).slice(0, 200));
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[fcm] 通知の送信に失敗しました", err);
    }
  }
}

/** 宛先のトークンの形式で、Expo Push(旧アプリ)とFCM(タダイマップ2)に振り分ける。 */
export class RoutingPushSender implements PushSender {
  constructor(private readonly expo: PushSender, private readonly fcm: PushSender) {}

  async send(messages: PushMessage[]): Promise<void> {
    const fcmMessages = messages.filter((m) => isFcmToken(m.to));
    const expoMessages = messages.filter((m) => !isFcmToken(m.to));
    // 片方の失敗がもう一方に影響しないよう、それぞれが自分で例外を握りつぶす(各送信クラスの方針)
    await Promise.all([this.expo.send(expoMessages), this.fcm.send(fcmMessages)]);
  }
}

/** Googleのサービスアカウントで、FCM用のアクセストークンを取る。 */
export function googleAccessTokenProvider(creds: FcmCredentials): () => Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { google } = require("googleapis");
  const jwt = new google.auth.JWT({
    email: creds.clientEmail,
    key: creds.privateKey,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  return async () => {
    const { access_token } = await jwt.authorize();
    if (!access_token) throw new Error("FCMのアクセストークンを取得できませんでした");
    return access_token as string;
  };
}
