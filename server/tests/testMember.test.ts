import request from "supertest";
import { createApp } from "../src/app";
import { MemoryRepository } from "../src/repository.memory";
import { FakePushSender } from "../src/push";
import { isTestMemberName } from "../src/testMember";

describe("isTestMemberName", () => {
  it("Test(大文字小文字を問わない)・Test_・テスト_で始まる名前はテスト用", () => {
    for (const n of ["Test", "test", "TEST", " Test ", "Test_A", "test_b", "テスト_管理者", "テスト_家族A"]) {
      expect(isTestMemberName(n)).toBe(true);
    }
  });
  it("普通の名前はテスト用ではない", () => {
    for (const n of ["パパ", "ママ", "Testa", "テスト", "Tester", "かい"]) {
      expect(isTestMemberName(n)).toBe(false);
    }
  });
});

async function setup() {
  const repository = new MemoryRepository();
  const push = new FakePushSender();
  const app = createApp(repository, push);
  const created = await request(app).post("/groups").send({ deviceId: "dev-papa", name: "パパ" });
  const groupId = created.body.groupId as string;
  const papaId = created.body.memberId as string;
  const code = created.body.inviteCode as string;
  const kai = await request(app).post("/groups/join").send({ deviceId: "dev-kai", inviteCode: code, name: "かい" });
  const test = await request(app).post("/groups/join").send({ deviceId: "dev-test", inviteCode: code, name: "Test" });
  await repository.updatePushToken(papaId, "dev-papa", "ExponentPushToken[papa]");
  await repository.updatePushToken(kai.body.memberId, "dev-kai", "ExponentPushToken[kai]");
  await repository.updatePushToken(test.body.memberId, "dev-test", "ExponentPushToken[test]");
  return { app, push, groupId, kaiId: kai.body.memberId as string, testId: test.body.memberId as string, papaId };
}

describe("テスト用メンバーの非表示(管理者とテスト用メンバー本人には見える)", () => {
  it("管理者以外の一覧には、テスト用メンバーが出ない", async () => {
    const { app, groupId } = await setup();
    const res = await request(app).get(`/groups/${groupId}/members`).set("x-device-id", "dev-kai");
    expect(res.status).toBe(200);
    const names = res.body.members.map((m: { nameOrAnonymous: string }) => m.nameOrAnonymous);
    expect(names).toEqual(expect.arrayContaining(["パパ", "かい"]));
    expect(names).not.toContain("Test");
    expect(res.body.members).toHaveLength(2);
  });

  it("管理者には、テスト用メンバーも見える", async () => {
    const { app, groupId } = await setup();
    const res = await request(app).get(`/groups/${groupId}/members`).set("x-device-id", "dev-papa");
    expect(res.status).toBe(200);
    const names = res.body.members.map((m: { nameOrAnonymous: string }) => m.nameOrAnonymous);
    expect(names).toEqual(expect.arrayContaining(["パパ", "かい", "Test"]));
    expect(res.body.members).toHaveLength(3);
  });

  it("テスト用メンバー本人には、全員が見える", async () => {
    const { app, groupId } = await setup();
    const res = await request(app).get(`/groups/${groupId}/members`).set("x-device-id", "dev-test");
    expect(res.body.members).toHaveLength(3);
  });

  it("テスト用メンバーの状態変更は、管理者にだけ通知される(他のメンバーには通知されない)", async () => {
    const { app, push, testId } = await setup();
    const res = await request(app)
      .patch(`/members/${testId}/status`)
      .set("x-device-id", "dev-test")
      .send({ status: "away", source: "manual" });
    expect(res.status).toBe(200);
    // 最初にグループを作った「パパ」が管理者。「かい」(普通のメンバー)には届かない
    expect(push.sent.map((m) => m.to)).toEqual(["ExponentPushToken[papa]"]);
  });

  it("管理者の通知がオフなら、テスト用メンバーの状態変更は、誰にも通知されない", async () => {
    const { app, push, testId, papaId } = await setup();
    await request(app).patch(`/members/${papaId}/notify`).set("x-device-id", "dev-papa").send({ notifyEnabled: false });
    await request(app)
      .patch(`/members/${testId}/status`)
      .set("x-device-id", "dev-test")
      .send({ status: "away", source: "manual" });
    expect(push.sent).toHaveLength(0);
  });

  it("管理者がテスト用メンバー自身のときは、他のメンバーには通知されない", async () => {
    const repository = new MemoryRepository();
    const push = new FakePushSender();
    const app = createApp(repository, push);
    const created = await request(app).post("/groups").send({ deviceId: "dev-t", name: "Test" });
    const code = created.body.inviteCode as string;
    const kai = await request(app).post("/groups/join").send({ deviceId: "dev-kai", inviteCode: code, name: "かい" });
    await repository.updatePushToken(kai.body.memberId, "dev-kai", "ExponentPushToken[kai]");
    await request(app)
      .patch(`/members/${created.body.memberId}/status`)
      .set("x-device-id", "dev-t")
      .send({ status: "away", source: "manual" });
    expect(push.sent).toHaveLength(0);
  });

  it("普通のメンバーの状態変更は、これまでどおり通知される(テスト用メンバーにも届く)", async () => {
    const { app, push, kaiId } = await setup();
    await request(app)
      .patch(`/members/${kaiId}/status`)
      .set("x-device-id", "dev-kai")
      .send({ status: "away", source: "manual" });
    expect(push.sent.map((m) => m.to).sort()).toEqual(["ExponentPushToken[papa]", "ExponentPushToken[test]"]);
    // 通知の見出しは、アプリ名と同じ「ただいマップ」
    expect(push.sent.every((m) => m.title === "ただいマップ")).toBe(true);
  });
});

describe("管理者の「テスト用メンバーを表示」設定(オフなら、一覧にも通知にも出さない)", () => {
  const setShow = (app: ReturnType<typeof createApp>, memberId: string, deviceId: string, showTestMembers: boolean) =>
    request(app).patch(`/members/${memberId}/show-test-members`).set("x-device-id", deviceId).send({ showTestMembers });

  it("初期値はオン。本人の行の showTestMembers で、設定値を返す", async () => {
    const { app, groupId, papaId } = await setup();
    const res = await request(app).get(`/groups/${groupId}/members`).set("x-device-id", "dev-papa");
    const me = res.body.members.find((m: { memberId: string }) => m.memberId === papaId);
    expect(me.showTestMembers).toBe(true);
  });

  it("オフにすると、管理者の一覧からテスト用メンバーが消え、設定値はfalseで返る(他の行はtrue)", async () => {
    const { app, groupId, papaId } = await setup();
    expect((await setShow(app, papaId, "dev-papa", false)).status).toBe(200);
    const res = await request(app).get(`/groups/${groupId}/members`).set("x-device-id", "dev-papa");
    const names = res.body.members.map((m: { nameOrAnonymous: string }) => m.nameOrAnonymous);
    expect(names).not.toContain("Test");
    expect(res.body.members).toHaveLength(2);
    expect(res.body.members.find((m: { memberId: string }) => m.memberId === papaId).showTestMembers).toBe(false);
    expect(res.body.members.filter((m: { memberId: string }) => m.memberId !== papaId).every((m: { showTestMembers: boolean }) => m.showTestMembers)).toBe(true);
  });

  it("オフのとき、テスト用メンバーの状態変更の通知も、管理者には送らない", async () => {
    const { app, push, papaId, testId } = await setup();
    await setShow(app, papaId, "dev-papa", false);
    await request(app).patch(`/members/${testId}/status`).set("x-device-id", "dev-test").send({ status: "away", source: "manual" });
    expect(push.sent).toHaveLength(0);
  });

  it("オフでも、普通のメンバーの状態変更の通知は、これまでどおり届く", async () => {
    const { app, push, papaId, kaiId } = await setup();
    await setShow(app, papaId, "dev-papa", false);
    await request(app).patch(`/members/${kaiId}/status`).set("x-device-id", "dev-kai").send({ status: "away", source: "manual" });
    expect(push.sent.map((m) => m.to).sort()).toEqual(["ExponentPushToken[papa]", "ExponentPushToken[test]"]);
  });

  it("オンに戻すと、表示も通知も元に戻る", async () => {
    const { app, push, groupId, papaId, testId } = await setup();
    await setShow(app, papaId, "dev-papa", false);
    await setShow(app, papaId, "dev-papa", true);
    const res = await request(app).get(`/groups/${groupId}/members`).set("x-device-id", "dev-papa");
    expect(res.body.members).toHaveLength(3);
    await request(app).patch(`/members/${testId}/status`).set("x-device-id", "dev-test").send({ status: "away", source: "manual" });
    expect(push.sent.map((m) => m.to)).toEqual(["ExponentPushToken[papa]"]);
  });

  it("テスト用メンバー本人には、この設定は影響しない(全員が見える)", async () => {
    const { app, groupId, testId } = await setup();
    await setShow(app, testId, "dev-test", false);
    const res = await request(app).get(`/groups/${groupId}/members`).set("x-device-id", "dev-test");
    expect(res.body.members).toHaveLength(3);
  });

  it("他人の端末からは変更できない。値がboolean以外なら400", async () => {
    const { app, papaId } = await setup();
    expect((await setShow(app, papaId, "dev-kai", false)).status).toBeGreaterThanOrEqual(400);
    const bad = await request(app).patch(`/members/${papaId}/show-test-members`).set("x-device-id", "dev-papa").send({ showTestMembers: "no" });
    expect(bad.status).toBe(400);
  });
});
