/**
 * The agent's HTTP surface. It satisfies Maritime's BYO contract (/health, /chat,
 * /schedules) and takes Inkbox webhooks directly when self-hosted. Every handler
 * catches its own errors; a bad request must never take the process down.
 *
 * Trust model. /health is open. /chat, /status and /schedules are the owner's
 * surface: when a chat token is configured (INSTINCT_CHAT_TOKEN) every call must
 * carry it, otherwise they answer 401. Without a token the server relies on the
 * network: main.ts binds loopback unless a container env says otherwise, and a
 * Maritime VM only exposes /chat through Maritime's own authenticated API. The
 * Inkbox tunnel never reaches this surface: it forwards to a second listener
 * built with `tunnelOnly: true`, which serves /health and /webhooks/inkbox only.
 */
import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { decodeEvent, resolveModel, saveConfig, systemTaskOf } from "@open-instinct/core";
import type { AgentRuntime, HandleResult, InboundMessage, InstinctConfig, OutboundMessage, ScheduleEntry, Scheduler, StateDir } from "@open-instinct/core";
import { DurableInbox, parseCallEnded, parseInkboxEvent, verifyInkboxSignature } from "@open-instinct/inkbox";
import type { CallEndedEvent } from "@open-instinct/inkbox";
import { apiKeyFor } from "./boot.js";
import { readModelSettings, saveModelSettings } from "./model-settings.js";
import { UpdateDedupe, ownerTextOf, secretMatches, sendTelegram, telegramConfigFromEnv, type FetchLike } from "./telegram.js";

/** Replies the console outbox is holding for a chat conversation. */
export interface ChatBuffer {
  /** Remove and return what is waiting for one conversation. */
  take(conversationKey: string): OutboundMessage[];
  /** Conversations with waiting replies and how many each. */
  pendingCounts(): Record<string, number>;
}

/** The slice of a Link wallet the HTTP layer needs for the OAuth callback. */
export interface WalletCallback {
  handleCallback(code: string, state: string): Promise<void>;
  isConnected(): boolean;
  /** Starts a PKCE flow; the server keeps the verifier. Optional so older stubs still fit. */
  authorizeUrl?(): { url: string; state: string };
}

/** The slice of a boot() result the HTTP layer needs. Tests pass stubs. */
export interface HttpApp {
  state?: StateDir;
  hydrateInbound?(msg: InboundMessage): Promise<InboundMessage>;
  runtime: Pick<AgentRuntime, "handleInbound" | "stats"> & Partial<Pick<AgentRuntime, "runScheduled" | "runSystemTask" | "setModel">>;
  scheduler: Pick<Scheduler, "toMaritimeSchedules"> & Partial<Pick<Scheduler, "list" | "markRan">>;
  config: InstinctConfig;
  computerKind?: string;
  appsConnected?: string[];
  startedAt?: number;
  modelSpec?: string;
  /** Set when the outbox buffers chat replies (ConsoleOutbox or the chat-aware Inkbox wrapper). */
  chatBuffer?: ChatBuffer;
  /** Set when payments are configured. */
  wallet?: WalletCallback;
  /** Report a finished phone call to the owner. Unset: call.ended events are acknowledged and dropped. */
  onCallEnded?(event: CallEndedEvent): Promise<void>;
}

export interface HttpServerOptions {
  /** Inkbox webhook signing key. Falls back to signingKeyProvider, then env INKBOX_SIGNING_KEY. */
  signingKey?: string;
  /** Resolved on every webhook, so a key learned after startup (tunnel + subscribe) is picked up. */
  signingKeyProvider?: () => string | undefined;
  logger?: (m: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Max request body. Default 1 MiB. */
  bodyLimitBytes?: number;
  /**
   * Shared secret for /chat, /status and /schedules. Falls back to env INSTINCT_CHAT_TOKEN.
   * When neither is set those routes are open and the bind address is the only guard.
   */
  chatToken?: string;
  /**
   * Serve only what the public tunnel may see: GET /health and POST /webhooks/inkbox.
   * Everything else is 404. main.ts runs one of these on loopback for the Inkbox tunnel.
   */
  tunnelOnly?: boolean;
  now?: () => Date;
  /** Test seam for the Telegram Bot API call. */
  telegramFetch?: FetchLike;
}

export const BODY_LIMIT_BYTES = 1024 * 1024;
export const CHAT_TOKEN_HEADER = "x-instinct-token";
export const TUNNEL_ROUTES: ReadonlySet<string> = new Set(["GET /health", "POST /webhooks/inkbox", "POST /webhooks/telegram"]);
/** A Maritime schedule wake may arrive a little before the minute boundary we computed. */
export const SCHEDULE_WAKE_GRACE_MS = 90_000;
/** Envelope event type the gateway relays when Link redirects to its callback URL. */
export const LINK_CALLBACK_EVENT = "link.oauth_callback";

const inboxes = new WeakMap<HttpApp, { queue: DurableInbox<InboundMessage>; listeners: number; closing?: Promise<void> }>();

/** Wait for admitted work before closing the agent's tool clients. */
export async function closeInkboxInbox(app: HttpApp): Promise<void> {
  const inbox = inboxes.get(app);
  if (!inbox) return;
  inbox.closing ??= inbox.queue.close().finally(() => {
    if (inboxes.get(app) === inbox) inboxes.delete(app);
  });
  await inbox.closing;
}

/** Recently reported call events, so a redelivered call.ended never texts the owner twice. */
const reportedCalls = new WeakMap<HttpApp, Set<string>>();
const REPORTED_CALLS_MAX = 500;

/**
 * A call.ended event is not a message for the model: the owner gets one text built from
 * the transcript. True when the payload was such an event, whether or not a reporter is set.
 */
async function acceptCallEnded(app: HttpApp, payload: unknown, log: (m: string) => void): Promise<boolean> {
  const event = parseCallEnded(payload);
  if (!event) return false;
  if (!app.onCallEnded) return true;
  let seen = reportedCalls.get(app);
  if (!seen) {
    seen = new Set();
    reportedCalls.set(app, seen);
  }
  if (seen.has(event.id)) return true;
  seen.add(event.id);
  if (seen.size > REPORTED_CALLS_MAX) seen.delete(seen.values().next().value as string);
  try {
    await app.onCallEnded(event);
  } catch (err) {
    log(`call ${event.callId}: report failed: ${(err as Error).message}`);
  }
  return true;
}

async function processInbound(app: HttpApp, msg: InboundMessage): Promise<HandleResult> {
  const hydrated = app.hydrateInbound ? await app.hydrateInbound(msg) : msg;
  return app.runtime.handleInbound(hydrated, { waitForCompletion: true });
}

async function acceptInbound(app: HttpApp, msg: InboundMessage): Promise<ChatResponse> {
  const inbox = inboxes.get(app);
  if (inbox) {
    const fresh = inbox.queue.enqueue(msg.id, msg);
    return { response: "", acked: true, conversationKey: msg.conversationKey, ...(fresh ? {} : { blocked: "duplicate" }) };
  }
  // Embedders without persistent state must finish handling before acknowledging.
  return summarize(await processInbound(app, msg), true);
}

export interface ChatRequest {
  message: string;
  source?: string;
  conversation_id?: string;
}

export interface ChatResponse {
  response: string;
  acked?: boolean;
  conversationKey?: string;
  blocked?: string;
  /** Replies the agent finished after an earlier /chat on this conversation acked. */
  pending?: string[];
}

export const ACK_TEXT = "On it. I will send the result when it is done.";

/** Build the owner's InboundMessage for a plain /chat call (dashboard, CLI, maritime chat). */
export function ownerChatMessage(body: ChatRequest, now: Date = new Date()): InboundMessage {
  return {
    id: `chat:${randomUUID()}`,
    channel: "chat",
    conversationKey: `chat:${body.conversation_id ?? "default"}`,
    from: "owner",
    text: body.message,
    replyRef: {},
    receivedAt: now.toISOString(),
    ...(body.source ? { source: body.source } : {}),
  };
}

/** Does this token match the configured one? Constant time, never throws. */
export function tokenMatches(expected: string | undefined, presented: string | undefined): boolean {
  if (!expected) return true;
  if (!presented) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(presented, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The token a request presents: `Authorization: Bearer <t>` or `X-Instinct-Token: <t>`. */
export function presentedToken(headers: http.IncomingHttpHeaders): string | undefined {
  const auth = headers.authorization;
  if (typeof auth === "string") {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m?.[1]) return m[1].trim();
  }
  const raw = headers[CHAT_TOKEN_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The /chat body is one of: an Inkbox event the gateway wrapped in an envelope, a
 * Link OAuth callback the gateway relayed, a system task from the operator's front
 * door, a Maritime schedule wake, or the owner typing. Envelope replies go out
 * through the outbox, so the HTTP response carries only an acknowledgement.
 */
export async function handleChat(app: HttpApp, body: ChatRequest, now: Date = new Date(), log: (m: string) => void = () => {}): Promise<ChatResponse> {
  const event = decodeEvent(body.message);
  if (event !== undefined) {
    if (await acceptCallEnded(app, event, log)) return { response: "", acked: true };
    const link = linkCallbackOf(event);
    if (link) {
      if (!app.wallet) return { response: "", acked: true, blocked: "payments not configured" };
      await app.wallet.handleCallback(link.code, link.state);
      return { response: "", acked: true };
    }
    const task = systemTaskOf(event);
    if (task) {
      if (!app.runtime.runSystemTask) return { response: "", acked: true, blocked: "system tasks are not supported by this runtime" };
      // Like a schedule wake: the task runs past the HTTP budget and reports (or not) through the outbox.
      void app.runtime.runSystemTask(task).catch(() => undefined);
      return { response: "", acked: true, conversationKey: `system:${task.id}` };
    }
    const inbound = parseInkboxEvent(event);
    if (!inbound) return { response: "", acked: true };
    if (body.source) {
      // The parser knows the channel ("webhook"); Maritime knows how it reached us (front_door, cli, ...).
      inbound.source ??= body.source;
      inbound.meta = { ...inbound.meta, relaySource: body.source };
    }
    return acceptInbound(app, inbound);
  }
  if (body.source === "scheduled") return handleScheduledWake(app, body, now);
  const msg = ownerChatMessage(body, now);
  const result = await app.runtime.handleInbound(msg);
  const out = summarize(result, false);
  const pending = app.chatBuffer?.take(msg.conversationKey).map((m) => m.text).filter((t) => t.length > 0);
  if (pending && pending.length > 0) out.pending = pending;
  return out;
}

/**
 * Maritime wakes the VM for a pushed schedule by posting its prompt with
 * source="scheduled". The entry must run as the scheduled job (owner principal on
 * `scheduled:<id>`, result texted to the owner), not as the owner typing in chat,
 * and it must run once even though the in-process timer is also awake. The timer
 * marks an entry as run before firing it, so an entry that is no longer due was
 * already handled and the wake is just acknowledged.
 */
export async function handleScheduledWake(app: HttpApp, body: ChatRequest, now: Date = new Date()): Promise<ChatResponse> {
  const { scheduler, runtime } = app;
  if (!scheduler.list || !scheduler.markRan || !runtime.runScheduled) {
    return { response: "", acked: true, blocked: "scheduled wakes are not supported by this runtime" };
  }
  const entry = matchScheduleEntry(scheduler.list(), body.message);
  if (!entry) return { response: "", acked: true, blocked: "unknown schedule" };
  const key = `scheduled:${entry.id}`;
  if (!entry.enabled || entry.nextRunAt === undefined || Date.parse(entry.nextRunAt) > now.getTime() + SCHEDULE_WAKE_GRACE_MS) {
    return { response: "", acked: true, conversationKey: key, blocked: "already ran" };
  }
  scheduler.markRan(entry.id, now);
  // The job texts the owner itself; nothing useful can go back to Maritime within the budget.
  void runtime.runScheduled(entry).catch(() => undefined);
  return { response: "", acked: true, conversationKey: key };
}

/** The entry a wake refers to: its id anywhere in the message, else an exact prompt match. */
export function matchScheduleEntry(entries: ScheduleEntry[], message: string): ScheduleEntry | undefined {
  const text = message.trim();
  const byId = entries.find((e) => e.id.length > 0 && text.includes(e.id));
  if (byId) return byId;
  return entries.find((e) => e.prompt.trim() === text);
}

function linkCallbackOf(event: unknown): { code: string; state: string } | undefined {
  if (!event || typeof event !== "object") return undefined;
  const e = event as Record<string, unknown>;
  if (e.type !== LINK_CALLBACK_EVENT && e.event_type !== LINK_CALLBACK_EVENT) return undefined;
  if (typeof e.code !== "string" || typeof e.state !== "string" || !e.code || !e.state) return undefined;
  return { code: e.code, state: e.state };
}

function summarize(result: HandleResult, envelope: boolean): ChatResponse {
  const base: ChatResponse = { response: "", acked: result.acked, conversationKey: result.conversationKey };
  if (result.blocked) base.blocked = result.blocked;
  if (envelope) return base;
  base.response = result.reply ?? (result.acked ? ACK_TEXT : "");
  return base;
}

export function statusJson(app: HttpApp, now: number = Date.now()): Record<string, unknown> {
  const stats = app.runtime.stats();
  const out: Record<string, unknown> = {
    ok: true,
    agent: app.config.agent.name,
    handle: app.config.agent.handle ?? null,
    owner: app.config.owner.name,
    model: app.modelSpec ?? app.config.model.primary,
    conversations: stats.conversations,
    busy: stats.busy,
    computer: app.computerKind ?? "none",
    apps: app.appsConnected ?? [],
    uptimeSeconds: app.startedAt ? Math.round((now - app.startedAt) / 1000) : 0,
  };
  if (app.chatBuffer) out.pendingReplies = app.chatBuffer.pendingCounts();
  if (app.wallet) out.payments = { connected: app.wallet.isConnected() };
  return out;
}

export function createHttpServer(app: HttpApp, opts: HttpServerOptions = {}): http.Server {
  const log = opts.logger ?? (() => {});
  const env = opts.env ?? process.env;
  const limit = opts.bodyLimitBytes ?? BODY_LIMIT_BYTES;
  const now = opts.now ?? (() => new Date());
  const signingKey = (): string | undefined => opts.signingKey ?? opts.signingKeyProvider?.() ?? env.INKBOX_SIGNING_KEY;
  const chatToken = opts.chatToken ?? env.INSTINCT_CHAT_TOKEN?.trim() ?? undefined;
  const tunnelOnly = opts.tunnelOnly === true;
  if (inboxes.get(app)?.closing) throw new Error("The agent's webhook inbox is still closing");
  if (app.state && !inboxes.has(app)) {
    inboxes.set(app, {
      listeners: 0,
      queue: new DurableInbox<InboundMessage>({
        file: app.state.path("inkbox-inbox.json"),
        handle: async (msg) => { await processInbound(app, msg); },
        onError: (id, status) => log(`Inkbox event ${id}: ${status}`),
      }),
    });
  }
  const inbox = inboxes.get(app);
  if (inbox) inbox.listeners++;

  const server = http.createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      log(`unhandled route error: ${(err as Error).message}`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
      else res.end();
    });
  });

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (tunnelOnly && !TUNNEL_ROUTES.has(`${method} ${path}`)) return sendJson(res, 404, { error: "not found" });

    if (method === "GET" && path === "/health") return sendJson(res, 200, { ok: true });

    if (method === "POST" && path === "/webhooks/inkbox") {
      const key = signingKey();
      if (!key) return sendJson(res, 503, { error: "webhook signing key not configured" });
      const raw = await readBody(req, limit);
      if (raw === undefined) return sendJson(res, 413, { error: "body too large" });
      if (!verifyInkboxSignature(raw, req.headers, key)) return sendJson(res, 401, { error: "invalid signature" });
      const payload = parseJson(raw);
      if (payload === undefined) return sendJson(res, 400, { error: "invalid JSON" });
      if (!(await acceptCallEnded(app, payload, log))) {
        const inbound = parseInkboxEvent(payload);
        if (inbound) await acceptInbound(app, inbound);
      }
      res.statusCode = 204;
      res.end();
      return;
    }

    if (method === "POST" && path === "/webhooks/telegram") return telegramWebhook(req, res);

    if (method === "GET" && path === "/oauth/link/callback") return linkCallback(url, res);

    // Everything below is the owner's surface.
    if (!tokenMatches(chatToken, presentedToken(req.headers))) {
      return sendJson(res, 401, { error: "missing or invalid token" });
    }

    if (method === "GET" && path === "/" && acceptsHtml(req.headers.accept)) return sendHtml(res, 200, chatPage());
    if (method === "GET" && path === "/settings") return sendJson(res, 200, modelSettingsView(app, env));
    if (method === "PUT" && path === "/settings") {
      const raw = await readBody(req, limit);
      if (raw === undefined) return sendJson(res, 413, { error: "body too large" });
      const body = parseJson(raw);
      if (!body || typeof body !== "object" || typeof (body as Record<string, unknown>).model !== "string") {
        return sendJson(res, 400, { error: "expected JSON { model, baseUrl?, apiKey?, clearApiKey? }" });
      }
      try {
        return updateModelSettings(app, env, body as Record<string, unknown>, res);
      } catch (err) {
        return sendJson(res, 400, { error: (err as Error).message });
      }
    }
    if (method === "GET" && (path === "/" || path === "/status")) return sendJson(res, 200, { ...statusJson(app), ...(inbox ? { inkboxInbox: inbox.queue.summary() } : {}) });
    if (method === "GET" && path === "/schedules") return sendJson(res, 200, app.scheduler.toMaritimeSchedules());
    // `instinct payments connect | status`. Owner surface: the authorize URL starts a flow this server completes.
    if (method === "GET" && path === "/oauth/link/start") {
      if (!app.wallet?.authorizeUrl) return sendJson(res, 404, { error: "payments not configured" });
      return sendJson(res, 200, { url: app.wallet.authorizeUrl().url });
    }
    if (method === "GET" && path === "/payments/status") {
      if (!app.wallet) return sendJson(res, 404, { error: "payments not configured" });
      return sendJson(res, 200, { connected: app.wallet.isConnected() });
    }

    if (method === "POST" && path === "/chat") {
      const raw = await readBody(req, limit);
      if (raw === undefined) return sendJson(res, 413, { error: "body too large" });
      const body = parseJson(raw);
      if (!body || typeof (body as ChatRequest).message !== "string") {
        return sendJson(res, 400, { error: "expected JSON { message: string, source?, conversation_id? }" });
      }
      try {
        const out = await handleChat(app, body as ChatRequest, now(), log);
        return sendJson(res, 200, out);
      } catch (err) {
        log(`chat failed: ${(err as Error).message}`);
        return sendJson(res, 500, { error: "agent error", response: "" });
      }
    }

    sendJson(res, 404, { error: "not found" });
  }

  const telegramSeen = new UpdateDedupe();

  /** Off unless fully configured (404). Secret first, then owner-only, dedupe, ack, then run the agent. */
  async function telegramWebhook(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const cfg = telegramConfigFromEnv(env);
    if (!cfg) return sendJson(res, 404, { error: "not found" });
    if (!secretMatches(cfg.secret, req.headers)) return sendJson(res, 401, { error: "invalid secret" });
    const raw = await readBody(req, limit);
    if (raw === undefined) return sendJson(res, 413, { error: "body too large" });
    const update = parseJson(raw);
    if (update === undefined) return sendJson(res, 400, { error: "invalid JSON" });
    const msg = ownerTextOf(update, cfg.ownerChatId);
    // Anything that is not the owner's own text is acknowledged and dropped, so Telegram stops retrying.
    if (!msg || !telegramSeen.first(msg.updateId)) return sendJson(res, 200, { ok: true });
    sendJson(res, 200, { ok: true });
    void (async () => {
      try {
        const inbound = ownerChatMessage({ message: msg.text, source: "telegram", conversation_id: "telegram" }, now());
        const result = await app.runtime.handleInbound(inbound);
        const pending = app.chatBuffer?.take(inbound.conversationKey).map((m) => m.text).filter((t) => t.length > 0) ?? [];
        const first = summarize(result, false).response;
        for (const text of [first, ...pending]) if (text) await sendTelegram(cfg, text, opts.telegramFetch);
      } catch (err) {
        log(`telegram update failed: ${(err as Error).message}`);
      }
    })();
  }

  async function linkCallback(url: URL, res: http.ServerResponse): Promise<void> {
    if (!app.wallet) return sendHtml(res, 404, linkPage("Payments are not configured on this agent."));
    const code = url.searchParams.get("code") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const error = url.searchParams.get("error");
    if (error) return sendHtml(res, 400, linkPage(`Link reported an error: ${error}. You can close this page and try again from chat.`));
    if (!code || !state) return sendHtml(res, 400, linkPage("The callback is missing its code or state. Start again from chat."));
    try {
      await app.wallet.handleCallback(code, state);
    } catch (err) {
      log(`link callback failed: ${(err as Error).message}`);
      return sendHtml(res, 400, linkPage("Link could not be connected. Start again from chat."));
    }
    return sendHtml(res, 200, linkPage("Connected. Your agent can now pay with Link. You can close this page."));
  }

  server.on("clientError", (_err, socket) => {
    try {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } catch {
      /* socket already gone */
    }
  });
  server.on("listening", () => inbox?.queue.start());
  server.on("close", () => {
    if (inbox && --inbox.listeners === 0) {
      void closeInkboxInbox(app);
    }
  });

  return server;
}

/**
 * The listener the Inkbox tunnel forwards to: loopback only, webhook routes only.
 * Returns the server once it listens; `address().port` is what the tunnel targets.
 */
export async function listenTunnelServer(app: HttpApp, opts: HttpServerOptions = {}): Promise<http.Server> {
  const server = createHttpServer(app, { ...opts, tunnelOnly: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return server;
}

/** Read the body up to `limit` bytes; undefined when it is too large. */
export function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(tooLarge ? undefined : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseJson(raw: Buffer): unknown | undefined {
  try {
    return JSON.parse(raw.toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function modelSettingsView(app: HttpApp, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const saved = app.state ? readModelSettings(app.state) : undefined;
  const model = app.modelSpec ?? app.config.model.primary;
  const provider = model.slice(0, model.indexOf("/"));
  const keyDisabled = saved?.model === model && saved.apiKeyDisabled === true;
  return {
    model,
    modelId: model.slice(model.indexOf("/") + 1),
    providerId: provider === "openai-compatible" ? saved?.providerId ?? "openai" : provider,
    displayName: provider === "openai-compatible" ? saved?.displayName ?? "OpenAI-compatible" : provider,
    baseUrl: provider === "openai-compatible" ? saved?.baseUrl ?? env.OPENAI_BASE_URL ?? "" : "",
    apiKeyConfigured: !keyDisabled && Boolean(
      (saved?.model === model && saved.apiKey) ||
      (provider === env.INSTINCT_MODEL_PROVIDER && env.INSTINCT_MODEL_API_KEY) ||
      apiKeyFor(provider, env),
    ),
  };
}

function updateModelSettings(app: HttpApp, env: NodeJS.ProcessEnv, body: Record<string, unknown>, res: http.ServerResponse): void {
  if (!app.state) return sendJson(res, 503, { error: "model settings storage is unavailable" });
  if (!app.runtime.setModel) return sendJson(res, 501, { error: "changing models at runtime is not supported" });

  const modelSpec = (body.model as string).trim();
  const slash = modelSpec.indexOf("/");
  if (!modelSpec || modelSpec.length > 300 || slash < 1 || slash === modelSpec.length - 1) {
    return sendJson(res, 400, { error: "model must be provider/model-id" });
  }
  const provider = modelSpec.slice(0, slash);
  const previous = readModelSettings(app.state);
  const activeModel = app.modelSpec ?? app.config.model.primary;
  const providerId = typeof body.providerId === "string" ? body.providerId.trim() : (previous?.providerId ?? (provider === "openai-compatible" ? "openai" : provider));
  const displayName = typeof body.displayName === "string" ? body.displayName.trim() : (previous?.displayName ?? providerId);
  if (!/^[a-z0-9_-]{1,64}$/.test(providerId)) return sendJson(res, 400, { error: "provider ID must contain only lowercase letters, numbers, hyphens, or underscores" });
  if (!displayName || displayName.length > 80) return sendJson(res, 400, { error: "display name must be 1 to 80 characters" });
  const baseUrlValue = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  const baseUrl = provider === "openai-compatible" ? baseUrlValue || (previous?.model === modelSpec ? previous.baseUrl : undefined) || env.OPENAI_BASE_URL : undefined;
  const activeBaseUrl = activeModel.startsWith("openai-compatible/")
    ? (previous?.model === activeModel ? previous.baseUrl : undefined) || env.OPENAI_BASE_URL
    : undefined;
  const modelChanged = modelSpec !== activeModel;
  const endpointChanged = baseUrl !== activeBaseUrl;
  if (app.runtime.stats().busy > 0 && (modelChanged || endpointChanged)) {
    return sendJson(res, 409, { error: "wait for the current agent response to finish before changing the model or endpoint; API keys can be updated while it is busy" });
  }
  if (provider === "openai-compatible") {
    if (!baseUrl) return sendJson(res, 400, { error: "an endpoint URL is required for OpenAI-compatible models (Ollama: http://localhost:11434/v1)" });
    try {
      const parsed = new URL(baseUrl);
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
    } catch {
      return sendJson(res, 400, { error: "endpoint URL must be a valid http or https URL without embedded credentials" });
    }
  }
  if (body.apiKey !== undefined && (typeof body.apiKey !== "string" || body.apiKey.length > 8192)) {
    return sendJson(res, 400, { error: "API key must be a string no longer than 8192 characters" });
  }
  if (body.clearApiKey !== undefined && typeof body.clearApiKey !== "boolean") {
    return sendJson(res, 400, { error: "clearApiKey must be a boolean" });
  }
  const suppliedKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  const apiKey = body.clearApiKey === true
    ? undefined
    : suppliedKey || (previous?.model === modelSpec ? previous.apiKey : undefined);
  const modelEnv = { ...env, ...(baseUrl ? { OPENAI_BASE_URL: baseUrl } : {}) };
  let model;
  try {
    model = resolveModel(modelSpec, modelEnv);
  } catch (err) {
    if (provider !== "openai-compatible" && baseUrlValue) {
      return sendJson(res, 400, {
        error: `"${modelSpec}" is not a catalog model. For a custom OpenAI-compatible endpoint, enter openai-compatible/<model-id>; a provider ID or display name (such as FreeLLMAPI) is not a model ID.`,
      });
    }
    return sendJson(res, 400, { error: (err as Error).message });
  }

  saveModelSettings(app.state, {
    model: modelSpec,
    providerId,
    displayName,
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(body.clearApiKey === true && !apiKey ? { apiKeyDisabled: true } : {}),
  });
  app.config.model.primary = modelSpec;
  saveConfig(app.state, app.config);
  env.INSTINCT_MODEL = modelSpec;
  env.INSTINCT_MODEL_PROVIDER = provider;
  if (apiKey) {
    env.INSTINCT_MODEL_API_KEY = apiKey;
    delete env.INSTINCT_MODEL_API_KEY_DISABLED;
  } else {
    delete env.INSTINCT_MODEL_API_KEY;
    if (body.clearApiKey === true) env.INSTINCT_MODEL_API_KEY_DISABLED = "1";
    else delete env.INSTINCT_MODEL_API_KEY_DISABLED;
  }
  if (baseUrl) env.OPENAI_BASE_URL = baseUrl;
  if (modelChanged || endpointChanged) {
    app.runtime.setModel(model);
    app.modelSpec = modelSpec;
  }
  return sendJson(res, 200, modelSettingsView(app, env));
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function sendHtml(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html), "cache-control": "no-store" });
  res.end(html);
}

function acceptsHtml(accept: string | string[] | undefined): boolean {
  const value = Array.isArray(accept) ? accept.join(",") : accept ?? "";
  return value.includes("text/html");
}

/** The browser chat surface served by the owner's root URL. */
export function chatPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Open Instinct</title>
  <style>
    :root { color-scheme: dark; --bg:#0b0d12; --panel:#141821; --panel2:#1b202b; --text:#f4f6fb; --muted:#9ba3b4; --accent:#7c9cff; --border:#293042; }
    * { box-sizing:border-box }
    body { margin:0; height:100vh; overflow:hidden; background:radial-gradient(circle at top,#171c29 0,#0b0d12 55%); color:var(--text); font:15px/1.45 Inter,Segoe UI,system-ui,sans-serif }
    .app { height:100%; display:grid; grid-template-rows:auto 1fr auto; max-width:960px; margin:auto }
    header { display:flex; align-items:center; gap:12px; padding:16px 20px; border-bottom:1px solid var(--border) }
    .mark { width:36px;height:36px;border-radius:12px;background:linear-gradient(135deg,#8aa2ff,#b68cff);display:grid;place-items:center;color:#0b0d12;font-weight:800 }
    h1 { font-size:16px;margin:0 }
    #status { margin-left:auto;color:var(--muted);font-size:13px }
    #messages { overflow-y:auto;padding:24px 20px;display:flex;flex-direction:column;gap:14px;scroll-behavior:smooth }
    .message { max-width:min(760px,82%);padding:11px 14px;border-radius:16px;white-space:pre-wrap;overflow-wrap:anywhere }
    .user { align-self:flex-end;background:var(--accent);color:#0b0d12;border-bottom-right-radius:5px }
    .agent { align-self:flex-start;background:var(--panel2);border:1px solid var(--border);border-bottom-left-radius:5px }
    .empty { margin:auto;text-align:center;color:var(--muted);max-width:380px }
    .empty strong { display:block;color:var(--text);font-size:22px;margin-bottom:8px }
    form { display:flex;gap:10px;padding:14px 20px 20px;border-top:1px solid var(--border);background:rgba(11,13,18,.85) }
    input { flex:1;min-width:0;border:1px solid var(--border);border-radius:14px;background:var(--panel);color:var(--text);padding:12px 14px;font:inherit;outline:none }
    input:focus { border-color:#7c9cff;box-shadow:0 0 0 3px rgba(124,156,255,.12) }
    button { border:0;border-radius:14px;background:var(--accent);color:#0b0d12;padding:0 18px;font-weight:750;cursor:pointer }
    button:disabled { opacity:.55;cursor:not-allowed }
    .working { color:var(--muted);font-size:13px;padding:0 20px 8px }
    .settings-button { margin-left:8px;padding:9px 12px;background:var(--panel2);color:var(--text);border:1px solid var(--border) }
    dialog { width:min(520px,calc(100vw - 28px));border:1px solid var(--border);border-radius:18px;background:var(--panel);color:var(--text);padding:22px;box-shadow:0 24px 80px #0009 }
    dialog::backdrop { background:#05070bcc;backdrop-filter:blur(4px) }
    dialog h2 { margin:0 0 6px;font-size:19px }
    dialog p,.hint { color:var(--muted);font-size:13px }
    #settings-form { display:grid;gap:14px;padding:14px 0 0;border:0;background:none }
    #settings-form label { display:grid;gap:6px;font-size:13px;color:var(--muted) }
    #settings-form input { width:100% }
    .dialog-actions { display:flex;justify-content:flex-end;gap:8px }
    .secondary { background:var(--panel2);color:var(--text);border:1px solid var(--border);padding:10px 14px }
    #settings-error { color:#ff9a9a;min-height:1em }
    @media(max-width:600px){ .app{max-width:none} form{padding:10px} #messages{padding:18px 12px} header{padding:12px} .message{max-width:88%} }
  </style>
</head>
<body>
  <main class="app">
    <header><div class="mark">OI</div><div><h1 id="agent-name">Open Instinct</h1></div><span id="status">Connecting...</span><button id="open-settings" class="settings-button" type="button" aria-label="Model settings">Settings</button></header>
    <section id="messages" aria-live="polite">
      <div class="empty"><strong>What can I help with?</strong>Ask me to remember something, plan a task, or work with the tools you have enabled.</div>
    </section>
    <div id="working" class="working" hidden>Thinking...</div>
    <form id="chat-form"><input id="chat-input" autocomplete="off" placeholder="Message your instinct..." aria-label="Message"><button id="send" type="submit">Send</button></form>
    <dialog id="settings-dialog">
      <h2>Model settings</h2>
      <p>Provider ID and display name are labels; the model ID must be served by the endpoint. For FreeLLMAPI or Ollama, this app uses its OpenAI-compatible driver (not OpenCode’s runtime). Enter the exact model ID returned by the endpoint’s <code>/v1/models</code>. API keys are stored locally and never shown again.</p>
      <form id="settings-form">
        <label>Connection type
          <select id="connection-type">
            <option value="catalog">Cloud provider</option>
            <option value="compatible">OpenAI-compatible endpoint</option>
          </select>
        </label>
        <label>Provider ID
          <input id="provider-id" required placeholder="openai" autocomplete="off">
        </label>
        <label>Display name
          <input id="display-name" required placeholder="FreeLLMAPI" autocomplete="off">
        </label>
        <label>Model ID
          <input id="model-id" required placeholder="model ID from /v1/models" autocomplete="off">
        </label>
        <label>Endpoint URL <span class="hint">Only needed for OpenAI-compatible services. Ollama: http://localhost:11434/v1</span>
          <input id="model-base-url" placeholder="http://localhost:11434/v1" autocomplete="url">
        </label>
        <label>API key <span id="key-state" class="hint">Optional for local Ollama; required by most cloud providers.</span>
          <input id="model-api-key" type="password" placeholder="Leave blank to keep the saved key" autocomplete="new-password">
        </label>
        <label><span><input id="clear-api-key" type="checkbox" style="width:auto"> Remove saved API key</span></label>
        <div id="settings-error" role="status"></div>
        <div class="dialog-actions"><button id="close-settings" class="secondary" type="button">Cancel</button><button id="save-settings" type="submit">Save model</button></div>
      </form>
    </dialog>
  </main>
  <script>
    const messages = document.querySelector("#messages");
    const form = document.querySelector("#chat-form");
    const input = document.querySelector("#chat-input");
    const send = document.querySelector("#send");
    const status = document.querySelector("#status");
    const working = document.querySelector("#working");
    const settingsDialog = document.querySelector("#settings-dialog");
    const settingsForm = document.querySelector("#settings-form");
    const connectionField = document.querySelector("#connection-type");
    const providerField = document.querySelector("#provider-id");
    const displayNameField = document.querySelector("#display-name");
    const modelField = document.querySelector("#model-id");
    const baseUrlField = document.querySelector("#model-base-url");
    const apiKeyField = document.querySelector("#model-api-key");
    const clearKeyField = document.querySelector("#clear-api-key");
    const keyState = document.querySelector("#key-state");
    const settingsError = document.querySelector("#settings-error");
    let conversation = sessionStorage.getItem("instinct-conversation") || crypto.randomUUID();
    sessionStorage.setItem("instinct-conversation", conversation);

    function headers(extra={}) {
      const token = sessionStorage.getItem("instinct-token");
      return token ? {...extra, "Authorization": "Bearer " + token} : extra;
    }
    async function getStatus() {
      try {
        const response = await fetch("/status", {headers: headers()});
        if (response.status === 401) {
          const token = prompt("Enter your INSTINCT_CHAT_TOKEN:");
          if (token) { sessionStorage.setItem("instinct-token", token.trim()); return getStatus(); }
          status.textContent = "Authentication required";
          return;
        }
        if (!response.ok) throw new Error("Status unavailable");
        const data = await response.json();
        document.querySelector("#agent-name").textContent = data.agent || "Open Instinct";
        status.textContent = data.model ? "Ready · " + data.model : "Ready";
      } catch (error) {
        status.textContent = "Server unavailable";
      }
    }
    async function loadModelSettings() {
      settingsError.textContent = "";
      try {
        const response = await fetch("/settings", {headers: headers()});
        if (!response.ok) throw new Error((await response.json()).error || "Could not load model settings");
        const data = await response.json();
        connectionField.value = data.model.startsWith("openai-compatible/") ? "compatible" : "catalog";
        providerField.value = data.providerId || "openai";
        displayNameField.value = data.displayName || "";
        modelField.value = data.modelId || "";
        baseUrlField.value = data.baseUrl || "";
        baseUrlField.closest("label").hidden = connectionField.value !== "compatible";
        keyState.textContent = data.apiKeyConfigured ? "An API key is saved or provided by the environment. Leave blank to keep it." : "No API key is configured. Optional for local Ollama; required by most cloud providers.";
        settingsDialog.showModal();
      } catch (error) {
        settingsError.textContent = error.message || "Could not load model settings";
        settingsDialog.showModal();
      }
    }
    function addMessage(text, role) {
      const empty = messages.querySelector(".empty");
      if (empty) empty.remove();
      const node = document.createElement("div");
      node.className = "message " + (role === "user" ? "user" : "agent");
      node.textContent = text;
      messages.appendChild(node);
      messages.scrollTop = messages.scrollHeight;
    }
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text || send.disabled) return;
      input.value = "";
      addMessage(text, "user");
      send.disabled = true;
      input.disabled = true;
      working.hidden = false;
      try {
        const response = await fetch("/chat", {
          method:"POST",
          headers: headers({"Content-Type":"application/json"}),
          body: JSON.stringify({message:text, conversation_id:conversation, source:"dashboard"})
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Request failed");
        for (const pending of data.pending || []) addMessage(pending, "agent");
        if (data.response && data.response !== "On it. I will send the result when it is done.") addMessage(data.response, "agent");
      } catch (error) {
        addMessage(error.message || "Unable to reach the agent.", "agent");
      } finally {
        send.disabled = false;
        input.disabled = false;
        working.hidden = true;
        input.focus();
      }
    });
    document.querySelector("#open-settings").addEventListener("click", loadModelSettings);
    document.querySelector("#close-settings").addEventListener("click", () => settingsDialog.close());
    connectionField.addEventListener("change", () => { baseUrlField.closest("label").hidden = connectionField.value !== "compatible"; });
    clearKeyField.addEventListener("change", () => { apiKeyField.disabled = clearKeyField.checked; });
    settingsForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const save = document.querySelector("#save-settings");
      settingsError.textContent = "";
      save.disabled = true;
      try {
        const response = await fetch("/settings", {
          method:"PUT",
          headers: headers({"Content-Type":"application/json"}),
          body: JSON.stringify({
            model:(connectionField.value === "compatible" ? "openai-compatible/" : providerField.value.trim() + "/") + modelField.value.trim(),
            providerId:providerField.value.trim(),
            displayName:displayNameField.value.trim(),
            baseUrl:baseUrlField.value.trim(),
            apiKey:apiKeyField.value,
            clearApiKey:clearKeyField.checked
          })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not save model settings");
        apiKeyField.value = "";
        clearKeyField.checked = false;
        apiKeyField.disabled = false;
        keyState.textContent = data.apiKeyConfigured ? "API key saved securely on this machine." : "No API key saved. Optional for local Ollama; required by most cloud providers.";
        status.textContent = "Ready · " + data.model;
        settingsDialog.close();
      } catch (error) {
        settingsError.textContent = error.message || "Could not save model settings";
      } finally {
        save.disabled = false;
      }
    });
    getStatus();
  </script>
</body>
</html>`;
}

/** A small page for the Link redirect. No scripts, no external assets, text escaped. */
export function linkPage(message: string): string {
  const safe = message.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
  return (
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>Open Instinct</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:48px 16px;color:#111;background:#fff}" +
    "main{max-width:420px;margin:0 auto}h1{font-size:20px;margin:0 0 12px}</style></head>" +
    `<body><main><h1>Link</h1><p>${safe}</p></main></body></html>`
  );
}
