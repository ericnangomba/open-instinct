import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import type { HandleResult, InboundMessage, InstinctConfig } from "@open-instinct/core";
import { createHttpServer, type HttpApp } from "../src/http.js";
import { UpdateDedupe, ownerTextOf, splitForTelegram, telegramConfigFromEnv } from "../src/telegram.js";

const config: InstinctConfig = {
  version: 1,
  owner: { name: "Eric", phones: ["+27000000000"], emails: [], timezone: "Africa/Johannesburg" },
  agent: { name: "T", handle: "t-instinct" },
  model: { primary: "faux/faux-1" },
  computer: { mode: "none" },
  apps: { enabled: false, toolkits: [] },
  features: { typingIndicators: true, tapbacks: true, journal: true },
};
const OWNER = "111222";
const SECRET = "test_secret-123";
const ENV = { TELEGRAM_WEBHOOK_ENABLED: "1", TELEGRAM_WEBHOOK_SECRET: SECRET, TELEGRAM_BOT_TOKEN: "123:FAKE", TELEGRAM_OWNER_CHAT_ID: OWNER };

function update(id: number, text = "hello", chat = OWNER, from = OWNER, type = "private") {
  return { update_id: id, message: { message_id: id, text, chat: { id: Number(chat), type }, from: { id: Number(from), is_bot: false } } };
}

describe("telegram config and helpers", () => {
  it("is off unless enabled and fully set", () => {
    expect(telegramConfigFromEnv({})).toBeUndefined();
    expect(telegramConfigFromEnv({ ...ENV, TELEGRAM_WEBHOOK_ENABLED: "" })).toBeUndefined();
    expect(telegramConfigFromEnv({ ...ENV, TELEGRAM_WEBHOOK_SECRET: "" })).toBeUndefined();
    expect(telegramConfigFromEnv({ ...ENV, TELEGRAM_BOT_TOKEN: undefined })).toBeUndefined();
    expect(telegramConfigFromEnv({ ...ENV, TELEGRAM_OWNER_CHAT_ID: "abc" })).toBeUndefined();
    expect(telegramConfigFromEnv(ENV)).toEqual({ secret: SECRET, botToken: "123:FAKE", ownerChatId: OWNER });
  });
  it("accepts only the owner's private text", () => {
    expect(ownerTextOf(update(1), OWNER)?.text).toBe("hello");
    expect(ownerTextOf(update(2, "x", "999", "999"), OWNER)).toBeUndefined();
    expect(ownerTextOf(update(3, "x", OWNER, "999"), OWNER)).toBeUndefined();
    expect(ownerTextOf(update(4, "x", OWNER, OWNER, "group"), OWNER)).toBeUndefined();
    expect(ownerTextOf({ update_id: 5, edited_message: {} }, OWNER)).toBeUndefined();
    expect(ownerTextOf(null, OWNER)).toBeUndefined();
  });
  it("dedupes and splits long text", () => {
    const d = new UpdateDedupe();
    expect(d.first(7)).toBe(true);
    expect(d.first(7)).toBe(false);
    const parts = splitForTelegram("a".repeat(9000));
    expect(parts.length).toBe(3);
    expect(parts.every((p) => p.length <= 4096)).toBe(true);
  });
});

describe("POST /webhooks/telegram", () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  });

  async function setup(env: NodeJS.ProcessEnv, reply = "pong") {
    const inbound: InboundMessage[] = [];
    const sent: { url: string; body: any }[] = [];
    const app: HttpApp = {
      state: new StateDir(mkdtempSync(join(tmpdir(), "tg-"))),
      runtime: {
        handleInbound: async (m): Promise<HandleResult> => {
          inbound.push(m);
          return { acked: false, reply, conversationKey: m.conversationKey } as HandleResult;
        },
        stats: () => ({ conversations: 0, busy: 0 }),
      },
      scheduler: { toMaritimeSchedules: () => [] },
      config,
    };
    const server = createHttpServer(app, {
      env,
      chatToken: "chat-token",
      telegramFetch: async (url, init) => {
        sent.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200 };
      },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}/webhooks/telegram`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const settle = () => new Promise((r) => setTimeout(r, 50));
    return { post, inbound, sent, settle };
  }
  const good = { "x-telegram-bot-api-secret-token": SECRET };

  it("returns 404 when disabled or not fully configured", async () => {
    const t = await setup({});
    expect((await t.post(update(1), good)).status).toBe(404);
    const t2 = await setup({ ...ENV, TELEGRAM_WEBHOOK_ENABLED: "0" });
    expect((await t2.post(update(1), good)).status).toBe(404);
  });
  it("rejects a missing or wrong secret and runs nothing", async () => {
    const t = await setup(ENV);
    expect((await t.post(update(1))).status).toBe(401);
    expect((await t.post(update(1), { "x-telegram-bot-api-secret-token": "nope" })).status).toBe(401);
    await t.settle();
    expect(t.inbound).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
  });
  it("runs the agent for the owner and sends the reply to the owner chat", async () => {
    const t = await setup(ENV);
    expect((await t.post(update(10, "hi agent"), good)).status).toBe(200);
    await t.settle();
    expect(t.inbound).toHaveLength(1);
    expect(t.inbound[0]?.text).toBe("hi agent");
    expect(t.inbound[0]?.from).toBe("owner");
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]?.url).toBe("https://api.telegram.org/bot123:FAKE/sendMessage");
    expect(t.sent[0]?.body).toEqual({ chat_id: OWNER, text: "pong" });
  });
  it("acks but ignores other chats, and ignores a retried update", async () => {
    const t = await setup(ENV);
    expect((await t.post(update(20, "stranger", "999", "999"), good)).status).toBe(200);
    await t.post(update(21, "once"), good);
    await t.post(update(21, "once"), good);
    await t.settle();
    expect(t.inbound.map((m) => m.text)).toEqual(["once"]);
    expect(t.sent).toHaveLength(1);
  });
  it("does not need the chat token (Telegram cannot send it) but the secret is mandatory", async () => {
    const t = await setup(ENV);
    expect((await t.post(update(30), good)).status).toBe(200);
  });
});
