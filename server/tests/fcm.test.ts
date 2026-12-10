import { FcmPushSender, RoutingPushSender, isFcmToken } from "../src/fcm";
import { FakePushSender } from "../src/push";

const FCM_TOKEN = "dGVzdC1mY20tdG9rZW4tMDEyMzQ1Njc4OTpBUEE5MWJFXy1hYmM";
const EXPO_TOKEN = "ExponentPushToken[abcdefg]";

function fakeFetch(status = 200) {
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  const fn = async (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: status < 400, status, text: async () => "error body" };
  };
  return { fn, calls };
}

describe("isFcmToken", () => {
  it("Expoのトークンは別物、空・短い・空白入りは対象外", () => {
    expect(isFcmToken(FCM_TOKEN)).toBe(true);
    expect(isFcmToken(EXPO_TOKEN)).toBe(false);
    expect(isFcmToken("ExpoPushToken[xxxxxxxxxxxxxxxxxxxxxxxx]")).toBe(false);
    expect(isFcmToken("")).toBe(false);
    expect(isFcmToken("short")).toBe(false);
    expect(isFcmToken("a b c d e f g h i j k l m n o p")).toBe(false);
  });
});

describe("FcmPushSender", () => {
  it("宛先ごとに FCM HTTP v1 へ、高優先度・通知チャンネル付きで送る", async () => {
    const { fn, calls } = fakeFetch();
    const sender = new FcmPushSender("my-project", { getAccessToken: async () => "ACCESS", fetchFn: fn });
    await sender.send([
      { to: FCM_TOKEN, title: "タダイマップ", body: "お母さんが帰宅しました" },
      { to: FCM_TOKEN + "2", title: "タダイマップ", body: "お母さんが帰宅しました" },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://fcm.googleapis.com/v1/projects/my-project/messages:send");
    expect(calls[0].headers.Authorization).toBe("Bearer ACCESS");
    expect(calls[0].body).toEqual({
      message: {
        token: FCM_TOKEN,
        notification: { title: "タダイマップ", body: "お母さんが帰宅しました" },
        android: { priority: "HIGH", notification: { channel_id: "tadaimap_status" } },
      },
    });
  });

  it("Expoのトークン宛ては送らない。宛先が無ければ認証もしない", async () => {
    const { fn, calls } = fakeFetch();
    const getAccessToken = jest.fn(async () => "ACCESS");
    const sender = new FcmPushSender("p", { getAccessToken, fetchFn: fn });
    await sender.send([{ to: EXPO_TOKEN, title: "t", body: "b" }]);
    await sender.send([]);
    expect(calls).toHaveLength(0);
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it("送信が失敗(HTTPエラー・通信エラー・認証エラー)しても、例外を投げない", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const bad = fakeFetch(404);
    await expect(new FcmPushSender("p", { getAccessToken: async () => "A", fetchFn: bad.fn }).send([{ to: FCM_TOKEN, title: "t", body: "b" }])).resolves.toBeUndefined();
    const throwing = async () => {
      throw new Error("network");
    };
    await expect(new FcmPushSender("p", { getAccessToken: async () => "A", fetchFn: throwing }).send([{ to: FCM_TOKEN, title: "t", body: "b" }])).resolves.toBeUndefined();
    await expect(
      new FcmPushSender("p", {
        getAccessToken: async () => {
          throw new Error("auth");
        },
      }).send([{ to: FCM_TOKEN, title: "t", body: "b" }])
    ).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(3);
    spy.mockRestore();
  });

  it("1件の失敗が、他の宛先の送信を止めない", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const seen: string[] = [];
    const fn = async (_u: string, init: { method: string; headers: Record<string, string>; body: string }) => {
      const token = JSON.parse(init.body).message.token;
      seen.push(token);
      if (token === FCM_TOKEN) throw new Error("x");
      return { ok: true, status: 200, text: async () => "" };
    };
    await new FcmPushSender("p", { getAccessToken: async () => "A", fetchFn: fn }).send([
      { to: FCM_TOKEN, title: "t", body: "b" },
      { to: FCM_TOKEN + "2", title: "t", body: "b" },
    ]);
    expect(seen).toHaveLength(2);
    spy.mockRestore();
  });
});

describe("RoutingPushSender", () => {
  it("トークンの形式で、Expo(旧アプリ)とFCM(タダイマップ2)に振り分ける", async () => {
    const expo = new FakePushSender();
    const fcm = new FakePushSender();
    await new RoutingPushSender(expo, fcm).send([
      { to: EXPO_TOKEN, title: "t", body: "1" },
      { to: FCM_TOKEN, title: "t", body: "2" },
    ]);
    expect(expo.sent.map((m) => m.body)).toEqual(["1"]);
    expect(fcm.sent.map((m) => m.body)).toEqual(["2"]);
  });
});
