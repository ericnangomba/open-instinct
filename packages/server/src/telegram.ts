/**
 * Telegram webhook receiver. Off by default. Telegram posts each update to
 * POST /webhooks/telegram; we check the secret-token header, accept only a private
 * message from the owner's own chat, drop repeats, answer 200 at once and then run
 * the agent and send the reply with the Bot API.
 *
 * Env (all required to turn it on):
 *   TELEGRAM_WEBHOOK_ENABLED=1        explicit switch
 *   TELEGRAM_WEBHOOK_SECRET           the secret_token given to setWebhook
 *   TELEGRAM_BOT_TOKEN                used only to call sendMessage
 *   TELEGRAM_OWNER_CHAT_ID            the owner's numeric Telegram chat id
 * Nothing here calls setWebhook. That is a manual step.
 */
import { timingSafeEqual } from "node:crypto";
import type http from "node:http";

export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";
export const TELEGRAM_MAX_TEXT = 4096;
const SEEN_MAX = 1000;

export interface TelegramConfig {
  secret: string;
  botToken: string;
  ownerChatId: string;
}

/** The config when fully set and explicitly enabled, otherwise undefined (route answers 404). */
export function telegramConfigFromEnv(env: NodeJS.ProcessEnv): TelegramConfig | undefined {
  const on = /^(1|true|yes)$/i.test(env.TELEGRAM_WEBHOOK_ENABLED?.trim() ?? "");
  const secret = env.TELEGRAM_WEBHOOK_SECRET?.trim();
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const ownerChatId = env.TELEGRAM_OWNER_CHAT_ID?.trim();
  if (!on || !secret || !botToken || !ownerChatId || !/^-?\d+$/.test(ownerChatId)) return undefined;
  return { secret, botToken, ownerChatId };
}

export function secretMatches(expected: string, headers: http.IncomingHttpHeaders): boolean {
  const raw = headers[TELEGRAM_SECRET_HEADER];
  const presented = Array.isArray(raw) ? raw[0] : raw;
  if (typeof presented !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(presented, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface OwnerText {
  updateId: number;
  chatId: string;
  text: string;
}

/** The owner's text message in an update, or undefined for anything else (other chats, groups, media, edits). */
export function ownerTextOf(update: unknown, ownerChatId: string): OwnerText | undefined {
  if (!update || typeof update !== "object") return undefined;
  const u = update as { update_id?: unknown; message?: { text?: unknown; chat?: { id?: unknown; type?: unknown }; from?: { id?: unknown; is_bot?: unknown } } };
  const m = u.message;
  if (typeof u.update_id !== "number" || !m || typeof m.text !== "string" || !m.text.trim()) return undefined;
  if (m.chat?.type !== "private" || String(m.chat.id) !== ownerChatId) return undefined;
  if (m.from?.is_bot === true || String(m.from?.id) !== ownerChatId) return undefined;
  return { updateId: u.update_id, chatId: ownerChatId, text: m.text };
}

/** Remembers recent update ids so Telegram's retries never run the agent twice. */
export class UpdateDedupe {
  private seen = new Set<number>();
  /** True the first time an id is offered. */
  first(id: number): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value as number);
    return true;
  }
}

export function splitForTelegram(text: string, max = TELEGRAM_MAX_TEXT): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number }>;

/** Send text to the owner chat through the Bot API. Never logs the token. */
export async function sendTelegram(cfg: TelegramConfig, text: string, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<void> {
  for (const part of splitForTelegram(text)) {
    const res = await fetchImpl(`https://api.telegram.org/bot${cfg.botToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: cfg.ownerChatId, text: part }),
    });
    if (!res.ok) throw new Error(`telegram sendMessage failed: HTTP ${res.status}`);
  }
}
