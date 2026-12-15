import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createAuthStore } from "../auth.mjs";
import { createInviteStore } from "../invites.mjs";
import { ChatError, createMessageStore } from "../messages.mjs";

function setup() {
  const db = new DatabaseSync(":memory:");
  const auth = createAuthStore(db);
  const invites = createInviteStore(db);
  const messages = createMessageStore(db);
  const a = auth.register({
    username: "chat-a",
    password: "password123",
    displayName: "发起者"
  }).user;
  const b = auth.register({
    username: "chat-b",
    password: "password123",
    displayName: "接收者"
  }).user;
  const c = auth.register({
    username: "chat-c",
    password: "password123",
    displayName: "旁观者"
  }).user;
  const invite = invites.create({
    fromUserId: a.id,
    toUserId: b.id,
    place: "城市书房",
    time: "周六 15:00",
    message: "一起读书吗？"
  });
  return { invites, messages, a, b, c, invite };
}

test("双方同意见面后可以互发私聊消息", () => {
  const { invites, messages, a, b, invite } = setup();
  invites.respond(b.id, invite.id, "accepted", "可以，靠窗的位置吧。");

  const sent = messages.send(a.id, invite.id, "我会提前五分钟到。");
  assert.equal(sent.message.fromUserId, a.id);
  assert.equal(sent.message.mine, true);
  assert.deepEqual(sent.participants.sort(), [a.id, b.id].sort());

  messages.send(b.id, invite.id, "好呀，门口见。");

  const receiverView = messages.list(b.id, invite.id);
  assert.equal(receiverView.messages.length, 2);
  assert.deepEqual(
    receiverView.messages.map((item) => item.body),
    ["我会提前五分钟到。", "好呀，门口见。"]
  );
  assert.deepEqual(
    receiverView.messages.map((item) => item.mine),
    [false, true]
  );
  assert.equal(receiverView.messages[0].fromName, "发起者");
});

test("未同意的邀请不能私聊", () => {
  const { invites, messages, a, b, invite } = setup();

  assert.throws(
    () => messages.send(a.id, invite.id, "在吗？"),
    (error) => error instanceof ChatError && error.status === 403
  );
  assert.throws(
    () => messages.list(b.id, invite.id),
    (error) => error instanceof ChatError && error.status === 403
  );

  invites.respond(b.id, invite.id, "declined", "这次不太方便。");
  assert.throws(
    () => messages.list(a.id, invite.id),
    (error) => error instanceof ChatError && error.status === 403
  );
});

test("只有邀请双方能查看和发送私聊消息", () => {
  const { invites, messages, b, c, invite } = setup();
  invites.respond(b.id, invite.id, "accepted", "");

  assert.throws(
    () => messages.list(c.id, invite.id),
    (error) => error instanceof ChatError && error.status === 404
  );
  assert.throws(
    () => messages.send(c.id, invite.id, "我也想去。"),
    (error) => error instanceof ChatError && error.status === 404
  );
  assert.throws(
    () => messages.list(c.id, 999),
    (error) => error instanceof ChatError && error.status === 404
  );
});

test("私聊消息会校验长度并保留换行", () => {
  const { invites, messages, a, b, invite } = setup();
  invites.respond(b.id, invite.id, "accepted", "");

  assert.throws(
    () => messages.send(a.id, invite.id, "   "),
    (error) => error instanceof ChatError && error.status === 400
  );
  assert.throws(
    () => messages.send(a.id, invite.id, "字".repeat(501)),
    (error) => error instanceof ChatError && error.status === 400
  );

  const saved = messages.send(a.id, invite.id, "第一行\n第二行");
  assert.equal(saved.message.body, "第一行\n第二行");
  assert.equal(messages.list(a.id, invite.id).messages.length, 1);
});

test("私聊列表只返回最近 100 条并按时间正序", () => {
  const { invites, messages, a, b, invite } = setup();
  invites.respond(b.id, invite.id, "accepted", "");

  for (let index = 1; index <= 102; index += 1) {
    messages.send(a.id, invite.id, `消息 ${index}`);
  }

  const view = messages.list(b.id, invite.id);
  assert.equal(view.messages.length, 100);
  assert.equal(view.messages[0].body, "消息 3");
  assert.equal(view.messages[99].body, "消息 102");
});
