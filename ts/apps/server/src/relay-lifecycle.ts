import type { Hono } from "hono";
import { RELAY_STREAM_CAPABILITY } from "@lifediary/shared";
import { runRelayInternal } from "@lifediary/core/auth";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { RelayClient, RelayInvokeError, type RelayHttpStreamSink } from "./relay-client.ts";
import { RelayChannelHub, type RelayChannelDeps, type RelayHttpRequest } from "./relay-channels.ts";
import {
  relayEnabled,
  relaySettings,
  deviceMatrixEnabled,
  deviceAutoDispatchEnabled,
  companionHomeEnabled,
  relayMobileProxyEnabled,
  relayStreamingEnabled,
  relayConfigPushEnabled,
  relayLinkUiEnabled,
  normalizeRelayHttpBase,
  type RelaySettings,
} from "./relay-config.ts";
import {
  clearRelayLink,
  issueRelayJoinCode,
  joinRelay,
  readRelayLink,
  relaySettingsFromLink,
  writeRelayLink,
  RelayLinkError,
} from "./relay-link.ts";
import { companionHomeController, type CompanionHomeController } from "./relay-home.ts";
import { createMatrixChannels, dispatchRemoteDelegation, listRemoteDelegations } from "./relay-matrix.ts";
import { approvalStore } from "./approvals.ts";
import { listChats, externalChatIds } from "@lifediary/agent/agent/session.ts";
import { sayInConversation } from "@lifediary/agent/agent/lifecycle.ts";
import { chatEventStoreOf } from "./chat-event-store.ts";
import { SERVER_VERSION } from "./server-version.ts";

// harness 主体：启动早期由 index.ts 注入，dispatchRelayHttp 直接用 `app.request` 走内部 Hono。
let app: Hono;
export function bindRelayApp(next: Hono): void {
  app = next;
}

// ── 中继（2026-11-05 多端同步方案块1，阶段一）──────────────────────
// RELAY_ENABLED=off（默认）→ 完全不装，回局域网直连形态。
// harness 以设备身份出站长连中继；通道白名单在 relay-channels.ts（默认拒绝）。
let relayClient: RelayClient | null = null;
let relayChannels: RelayChannelHub | null = null;
let homeController: CompanionHomeController | null = null;

/**
 * mobile/proxy 的内部执行体（2026-11-11 批H H1）：直接在进程内把请求喂给 Hono，
 * 不经过网络（免端口自环、免再走一遍 Node HTTP 栈），status 与正文原样回给中继。
 *
 * 鉴权映射：手机带的是中继签发的 deviceToken，与本进程 AGENT_TOKEN 不是同一套
 * （批R 已知简化 + join 流程的固有冲突）。中继在投 invoke 前已经验过 deviceToken，
 * 所以这里**一律用本进程 AGENT_TOKEN** 作为内部凭据；没配令牌时不注入（fail-closed，
 * 内部鉴权会按非本机拒掉）。
 */
function relayAppRequest(request: RelayHttpRequest): Promise<Response> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.headers)) {
    const name = key.toLowerCase();
    // 逐跳头不带进内部调用（app.request 自己会算 body 长度）
    if (name === "host" || name === "connection" || name === "content-length" || name === "transfer-encoding") {
      continue;
    }
    headers[name] = value;
  }
  const agentToken = process.env.AGENT_TOKEN?.trim();
  if (agentToken) headers.authorization = `Bearer ${agentToken}`;
  const method = request.method.toUpperCase();
  // 进程内标记"这是中继反代请求"（2026-12-13）：没有真实 socket，鉴权中间件会把它
  // 当外部直连记一笔外部活口；ALS 只在这次调用栈里可见，外部 HTTP 伪造不了。
  return runRelayInternal(() =>
    Promise.resolve(
      app.request(`${request.path}${request.query}`, {
        method,
        headers,
        ...(request.body !== null && method !== "GET" && method !== "HEAD" ? { body: request.body } : {}),
      }),
    ),
  );
}

async function dispatchRelayHttp(request: RelayHttpRequest): Promise<{ status: number; body: string }> {
  const response = await relayAppRequest(request);
  return { status: response.status, body: await response.text() };
}

/**
 * 流式反代（2026-12-11，504 修复）：SSE 响应边读边交给 sink（中继逐帧转给手机），
 * 非 SSE 仍读完整正文返回整包。读到一半失败时已发 headers 则 abort 流；
 * 未发 headers 时把异常抛回通道层（折成 500 整包）。
 */
export async function dispatchRelayHttpStream(
  request: RelayHttpRequest,
  sink: RelayHttpStreamSink,
): Promise<{ status: number; body: string } | void> {
  const response = await relayAppRequest(request);
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream") || !response.body) {
    return { status: response.status, body: await response.text() };
  }
  const headers: Record<string, string> = { "content-type": contentType };
  const cacheControl = response.headers.get("cache-control");
  if (cacheControl) headers["cache-control"] = cacheControl;
  sink.headers(response.status, headers);
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (text) sink.chunk(text);
    }
    const tail = decoder.decode();
    if (tail) sink.chunk(tail);
    sink.end();
  } catch {
    // 日志/正文纪律：不把异常细节带进帧，只给通用原因。
    sink.abort("stream_error");
  }
}

/** 接入来源：`.env`（部署环境说了算）或 `.data/relay-link.json`（页面里接的）。 */
let relaySource: "env" | "file" | null = null;
/** 状态页用的对外 http 地址与设备名（都是可示人的，不含令牌）。 */
let relayHttpShown = "";
let relayDeviceShown = "";

/**
 * 装配并起客户端（2026-11-14 连接页三步方案：从"启动时一次性装配"抽成可重入）。
 * 页面里「接入中继」换地址时要能停掉旧连接、用新令牌重起——同一进程内完成，不要求重启。
 *
 * 注意：`companionHomeController` 没有 stop，周期校准的定时器会留在旧控制器上（unref、
 * 对已停客户端的调用全在 catch 里）。换地址是低频动作，这里如实不装作清干净了。
 */
function startRelayClient(settings: RelaySettings, source: "env" | "file"): void {
  relayClient?.stop();
  homeController = null;
  const deps: RelayChannelDeps = {
    version: SERVER_VERSION,
    listChats,
    resolveInternalId: async (conversationId) => {
      for (const [internal, external] of await externalChatIds()) {
        if (external === conversationId) return internal;
      }
      return null;
    },
    externalOf: async (internalId) => (await externalChatIds()).get(internalId) ?? null,
    sayInConversation,
    eventStore: chatEventStoreOf() ?? null,
    approvals: () => approvalStore(),
    // 阶段三：降级执事的专线会话拒绝经这台设备代发（fail-closed）
    chatSendGuard: async (conversationId) => (await homeController?.chatSendGuard(conversationId)) ?? null,
    // 批H H1：反代通道。开关关着 = 不传执行体 = 通道未注册（invoke 一律 404）。
    dispatchHttp: relayMobileProxyEnabled() ? dispatchRelayHttp : undefined,
    // 2026-12-11 流式转发：同一通道的 SSE 变体；开关同 relayMobileProxyEnabled。
    dispatchHttpStream: relayMobileProxyEnabled() ? dispatchRelayHttpStream : undefined,
  };
  relayChannels = new RelayChannelHub(
    deps,
    (dst, channel, payload) => {
      relayClient?.pushTo(dst, channel, payload);
    },
    deviceMatrixEnabled() ? createMatrixChannels() : undefined,
  );
  relayClient = new RelayClient({
    url: settings.url,
    token: settings.token,
    deviceName: settings.deviceName,
    platform: process.platform,
    version: SERVER_VERSION,
    capabilities: (() => {
      const caps = [...settings.capabilities];
      // 信息位：让中继名册看到这台 harness 支持流式回包（是否启用仍看 welcome 能力）。
      // hello.capabilities 契约上限 16，满了就不挤掉原有能力（流式只看 welcome）。
      if (relayStreamingEnabled() && !caps.includes(RELAY_STREAM_CAPABILITY) && caps.length < 16) {
        caps.push(RELAY_STREAM_CAPABILITY);
      }
      return caps;
    })(),
    streamingEnabled: relayStreamingEnabled(),
    onInvoke: (src, channel, payload) => {
      if (!relayChannels) throw new Error("中继通道未装配");
      return relayChannels.handle(src, channel, payload);
    },
    // 批H H1：中继反代帧（与 routed 通道并行的另一条入站路）
    onInvokeHttp: (payload) => {
      if (!relayChannels) return Promise.resolve({ status: 404, body: JSON.stringify({ error: "not_found" }) });
      return relayChannels.handleHttpInvoke(payload);
    },
    // 2026-12-11 流式转发：welcome 宣告能力时才由 relay-client 调到这里。
    onInvokeHttpStream: (payload, sink) => {
      if (!relayChannels) {
        return Promise.resolve({ status: 404, body: JSON.stringify({ error: "not_found" }) });
      }
      return relayChannels.handleHttpInvokeStream(payload, sink);
    },
    onReconnected: () => {
      void homeController?.ensureDemotion().catch(() => {});
    },
    // RELAY_HEARTBEAT_MS=0 → 不挂心跳（回滚用；默认 20s，见 relay-client.ts 头注）
    ...(() => {
      const raw = (process.env.RELAY_HEARTBEAT_MS ?? "").trim();
      if (!raw) return {};
      const ms = Number.parseInt(raw, 10);
      if (!Number.isFinite(ms) || ms <= 0) return { heartbeatMs: 0, livenessMs: 0 };
      return { heartbeatMs: Math.max(5_000, ms), livenessMs: Math.max(15_000, ms * 2.5) };
    })(),
    log: (line) => console.log(line),
  });
  relayClient.start();
  if (companionHomeEnabled()) {
    homeController = companionHomeController(relayClient);
    homeController.startPeriodicCheck();
  }
  relaySource = source;
  relayHttpShown = normalizeRelayHttpBase(settings.url);
  relayDeviceShown = settings.deviceName;
}

/** 等握手完成（页面点完「接入并连接」要一个确定答复，别让它猜）。 */
async function waitForRelayConnection(timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (relayClient?.connected) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return relayClient?.connected ?? false;
}

/**
 * 中继身份独占（2026-11-14 稳定性补丁，NS-02）。
 *
 * 一台电脑在中继名册上只有**一个**设备令牌 = 一个 `deviceId`。两个 harness 进程
 * 同时拿这枚令牌连中继时，中继按"同设备顶替"（4409）把旧连接关掉，于是两边互相
 * 顶替、每秒断一次、永远握不上手——线上表现就是"电脑时而连上时而连不上"。
 * 2026-11-14 实测：这台机器上有两个 harness（39847 与 39899 各一个）同时挂着，
 * `relay/status` 的 `reconnects` 三分钟涨到 85、`lastCloseCode` 全是 4409。
 *
 * 这里用一个 pid 文件把"谁来代表这台电脑连中继"钉死：后起的进程发现别人还活着
 * 就不连中继（服务照常起，只是不当这台设备），并把自己的 pid 报给状态页。
 * 进程死了（重启、崩溃）pid 失效，下一个进程自动接管——不会永久卡死。
 */
const RELAY_IDENTITY_LOCK = ".data/relay-identity.pid";
let relayBlockedByPid: number | null = null;

function relayIdentityOwner(): number | null {
  let raw = "";
  try {
    raw = readFileSync(RELAY_IDENTITY_LOCK, "utf8").trim();
  } catch {
    return null;
  }
  const pid = Number.parseInt(raw, 10);
  if (!Number.isFinite(pid) || pid <= 0) return null;
  if (pid === process.pid) return null;
  try {
    process.kill(pid, 0);
    return pid; // 活着：身份被别人占着
  } catch {
    return null; // 不存在 / 权限不足：视为已失效，允许接管
  }
}

/** 拿到身份返回 true；被别人占着返回 false（并记下对方 pid 供状态页显示）。 */
function claimRelayIdentity(): boolean {
  // 回滚开关：RELAY_IDENTITY_LOCK=off → 不做互斥（回到"谁先连谁占位、双连互相顶替"的旧形态）
  if ((process.env.RELAY_IDENTITY_LOCK ?? "").trim().toLowerCase() === "off") {
    relayBlockedByPid = null;
    return true;
  }
  const owner = relayIdentityOwner();
  if (owner !== null) {
    relayBlockedByPid = owner;
    return false;
  }
  relayBlockedByPid = null;
  try {
    mkdirSync(".data", { recursive: true });
    writeFileSync(RELAY_IDENTITY_LOCK, `${process.pid}\n`, { mode: 0o600 });
  } catch {
    /* 写不了锁就当没锁：宁可双连也不要因为锁文件起不来 */
  }
  return true;
}

function releaseRelayIdentity(): void {
  try {
    const raw = readFileSync(RELAY_IDENTITY_LOCK, "utf8").trim();
    if (raw === String(process.pid)) rmSync(RELAY_IDENTITY_LOCK, { force: true });
  } catch {
    /* 没有锁文件 / 已被别人接管：都不动 */
  }
}

/**
 * 启动选择：`.env` 配齐优先；否则用页面里接过的；都没有 = 未接入（正常态，不报错）。
 */
export function initRelay(): void {
  const envRelaySettings = relayEnabled() ? relaySettings() : null;
  if (envRelaySettings || readRelayLink()) {
    if (!claimRelayIdentity()) {
      console.error(
        `[relay] 本机已有一个 harness（pid ${relayBlockedByPid}）在代表这台电脑连中继，本进程不再连——双连会互相顶替（4409）`,
      );
    } else {
      process.once("exit", releaseRelayIdentity);
      if (envRelaySettings) {
        startRelayClient(envRelaySettings, "env");
      } else {
        if (relayEnabled()) {
          console.error("[relay] RELAY_ENABLED 已开但 RELAY_URL / RELAY_TOKEN 未配齐，中继不启动");
        }
        const saved = readRelayLink();
        if (saved) {
          startRelayClient(relaySettingsFromLink(saved), "file");
          console.log(`[relay] 按本机保存的接入信息连接 ${saved.base}（设备名 ${saved.deviceName || "默认"}）`);
        }
      }
    }
  }
}

/** 供 mountRelayMobileProxy 读取当前客户端 / 执事控制器。 */
export const relayClientOf = (): RelayClient | null => relayClient;
export const homeControllerOf = (): CompanionHomeController | null => homeController;

/**
 * 电脑「已加入中继」判定（2026-11-28 P2）：与启动选择同一来源——
 * `.env` 配齐的 `relaySettings()`（RELAY_ENABLED + RELAY_URL + RELAY_TOKEN）优先，
 * 没有就用页面里接过的 `.data/relay-link.json`；都没有 / 归一失败 → null（不下发）。
 * 只回对外 http(s) 地址与电脑名，两边的令牌都不出这个函数。
 */
function relayPushTarget(): { base: string; name: string } | null {
  const envSettings = relaySettings();
  if (envSettings) {
    // RELAY_ENABLED / RELAY_URL / RELAY_TOKEN 配齐（relaySettings 已判）；归一失败 = 没加入
    const base = normalizeRelayHttpBase(envSettings.url);
    return base ? { base, name: hostname() } : null;
  }
  const saved = readRelayLink();
  return saved ? { base: saved.base, name: hostname() } : null;
}

let relayConfigCalls = 0;

export function mountRelayApi(app: Hono): void {
  // 中继状态（只暴露连接面，不暴露令牌与地址里的凭据）
  app.get("/api/v1/relay/status", (c) => {
    return c.json({
      enabled: relayClient !== null || relayEnabled(),
      connected: relayClient?.connected ?? false,
      deviceId: relayClient?.selfDeviceId ?? null,
      // 2026-11-14 连接页三步：页面要能区分「没接入 / 接入了但没连上 / 连上了」，
      // 并且知道该拿哪个地址、哪台设备名示人（都不含令牌）。
      configured: relayClient !== null,
      relayUrl: relayHttpShown,
      deviceName: relayDeviceShown,
      source: relaySource,
      subscriptionCount: relayChannels?.subscriptionCount ?? 0,
      onlineDevices: relayClient?.devices.length ?? 0,
      // 2026-11-14 稳定性补丁（NS-02）：本进程没拿到中继身份时，说明同机已有另一个
      // harness 在代表这台电脑连中继——页面据此提示，而不是让人以为"中继坏了"。
      blockedByPid: relayBlockedByPid,
      // 2026-11-14 稳定性补丁：断线原因对页面可见（reconnects/上一个关闭码/最近一次成功连接时间）。
      // 页面据此把"掉一下又回来"显示成「重连中」，而不是红一下绿一下地闪。
      ...(relayClient?.stats ?? {}),
    });
  });

  /**
   * 中继配置自动下发（2026-11-28 P2 全路径无感配对；契约见 `接口-存储工具与配对.md` §5）：
   * 已配对手机按这里跟随电脑的中继加入状态——电脑加入了就带地址与一次性加入码，
   * 手机走既有 join 流程自动加入/切换；电脑退出了就 `{enabled:false}`，手机退出跟随。
   *
   * 加入码**每次现签**（不缓存不幂等）：TTL 与一次性语义在中继侧，多端各拿各的。
   * 唯一闸门是 `/api/v1/*` 鉴权（配对凭证）；`LIFEDIARY_RELAY_CONFIG_PUSH=false` → 400。
   * 日志只记调用次数与 enabled 枚举，joinCode 不进日志（密钥纪律）。
   */
  app.get("/api/v1/relay/config", async (c) => {
    const calls = ++relayConfigCalls;
    if (!relayConfigPushEnabled()) {
      console.log(`[relay] config #${calls} enabled=off`);
      return c.json({ error: "中继配置下发已关闭" }, 400);
    }
    // 出码通路就是「添加设备」那条：RELAY_MOBILE_PROXY_ENABLED=off 时这面整体 404，
    // 配置下发同样给不了码——如实说"没有这个能力"，不谎报 enabled:false（电脑其实还连着）。
    if (!relayMobileProxyEnabled()) {
      console.log(`[relay] config #${calls} enabled=false`);
      return c.json({ error: "not_available" }, 404);
    }
    const target = relayPushTarget();
    if (!target) {
      console.log(`[relay] config #${calls} enabled=false`);
      return c.json({ enabled: false });
    }
    try {
      const issued = await issueRelayJoinCode({ relayUrl: target.base });
      console.log(`[relay] config #${calls} enabled=true`);
      // 加入码一次性：同样别让中间层缓存这条响应
      c.header("Cache-Control", "no-store");
      return c.json({
        enabled: true,
        relayBase: issued.relayBase,
        joinCode: issued.joinCode,
        name: target.name,
      });
    } catch (error) {
      console.log(`[relay] config #${calls} enabled=true`);
      if (error instanceof RelayLinkError) {
        return c.json({ error: error.code, message: error.message }, error.status);
      }
      return c.json({ error: "internal", message: "签发加入码失败" }, 502);
    }
  });

  /**
   * 连接页「接入中继」（2026-11-14 连接页三步方案）：
   * 地址 + 主令牌 → 换本机设备令牌 → 落 `.data/relay-link.json`（0600）→ 热起客户端。
   *
   * 为什么让令牌落本机：连接页第一步必须有个能填的地方（之前只认 `.env`，页面上
   * 就只有一段教程和一个灰按钮）。密钥纪律靠"0600 + 不回显 + 不进日志"守，
   * 和 `provider-keys.json` 同一套口径。`.env` 里配齐的那份仍然优先，页面不覆盖部署。
   */
  app.post("/api/v1/relay/link", async (c) => {
    if (!relayLinkUiEnabled()) return c.json({ error: "not_available" }, 404);
    const body = (await c.req.json().catch(() => null)) as {
      address?: unknown;
      ownerToken?: unknown;
      deviceName?: unknown;
    } | null;
    try {
      const link = await joinRelay({
        address: typeof body?.address === "string" ? body.address : "",
        ownerToken: typeof body?.ownerToken === "string" ? body.ownerToken : "",
        deviceName: typeof body?.deviceName === "string" ? body.deviceName : "",
      });
      writeRelayLink(link);
      // 身份被别人占着时不能连：双连只会互相顶替（NS-02）
      if (!claimRelayIdentity()) {
        return c.json(
          {
            error: "relay_busy",
            message: `本机已有另一个 harness（pid ${relayBlockedByPid}）在连中继；先关掉它，否则两边会互相顶断`,
          },
          409,
        );
      }
      startRelayClient(relaySettingsFromLink(link), "file");
      const connected = await waitForRelayConnection(7_000);
      return c.json({
        ok: true,
        connected,
        deviceId: relayClient?.selfDeviceId ?? null,
        relayUrl: link.base,
        deviceName: link.deviceName,
      });
    } catch (error) {
      if (error instanceof RelayLinkError) {
        return c.json({ error: error.code, message: error.message }, error.status);
      }
      return c.json({ error: "internal", message: error instanceof Error ? error.message : "接入失败" }, 502);
    }
  });

  /** 断开并清掉本机保存的接入信息；`.env` 来源的拒绝（改 `.env` 才是那条路）。 */
  app.post("/api/v1/relay/unlink", (c) => {
    if (!relayLinkUiEnabled()) return c.json({ error: "not_available" }, 404);
    if (relaySource === "env") {
      return c.json(
        { error: "from_env", message: "中继配置来自 .env；要断开就改 .env 里的 RELAY_ENABLED / RELAY_URL / RELAY_TOKEN" },
        400,
      );
    }
    relayClient?.stop();
    relayClient = null;
    relayChannels = null;
    homeController = null;
    relaySource = null;
    relayHttpShown = "";
    relayDeviceShown = "";
    clearRelayLink();
    return c.json({ ok: true });
  });

  // ── 设备矩阵派活（2026-11-05 阶段二）────────────────────────────
  // HTTP 入口给探针/界面用，与 delegate 工具的 targetDevice 分支同一条
  // dispatchRemoteDelegation。DEVICE_MATRIX_ENABLED=off 时端点 404。
  app.post("/api/v1/relay/matrix/delegate", async (c) => {
    if (!deviceMatrixEnabled() || !relayClient) return c.json({ error: "not_available" }, 404);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const targetDeviceId = typeof body?.targetDeviceId === "string" ? body.targetDeviceId : "";
    const requirement = typeof body?.requirement === "string" ? body.requirement : "";
    const conversationId = typeof body?.conversationId === "string" ? body.conversationId : "";
    const project = typeof body?.project === "string" ? body.project : undefined;
    const domain = typeof body?.domain === "string" ? body.domain : undefined;
    if (!targetDeviceId || !requirement.trim() || !conversationId) {
      return c.json({ error: "bad_request", message: "需要 targetDeviceId / requirement / conversationId" }, 400);
    }
    // "auto" 第三态（2026-11-05 自动分发）：开关关着按非法参数拒绝，不悄悄降级。
    if (targetDeviceId === "auto" && !deviceAutoDispatchEnabled()) {
      return c.json({ error: "auto_disabled", message: "自动挑机未开启（DEVICE_AUTO_DISPATCH）" }, 400);
    }
    let originInternalId: number | null = null;
    for (const [internal, external] of await externalChatIds()) {
      if (external === conversationId) originInternalId = internal;
    }
    if (originInternalId === null) return c.json({ error: "unknown_conversation" }, 404);
    try {
      const result = await dispatchRemoteDelegation(relayClient, {
        targetDeviceId,
        requirement,
        project,
        domain,
        originInternalId,
      });
      // 挑不出不是失败：202 + 决策结果，由调用方决定是否本机执行（不返回 502）。
      if ("fallbackToLocal" in result) {
        return c.json({ ok: true, fallbackToLocal: true, reason: result.reason }, 202);
      }
      return c.json({ ok: true, requestId: result.requestId, deviceName: result.deviceName }, 202);
    } catch (error) {
      const code = error instanceof RelayInvokeError ? error.code : "internal";
      const message = error instanceof Error ? error.message : "派发失败";
      return c.json({ error: code, message }, 502);
    }
  });

  app.get("/api/v1/relay/matrix/status", (c) => {
    if (!deviceMatrixEnabled()) return c.json({ error: "not_available" }, 404);
    const requestId = c.req.query("requestId");
    const rows = listRemoteDelegations();
    const filtered = requestId ? rows.filter((row) => row.requestId === requestId) : rows;
    return c.json({ delegations: filtered });
  });

  // ── 执事认主机（2026-11-05 阶段三底座；档案/记忆归批次B）──────────
  app.get("/api/v1/relay/home/status", (c) => {
    if (!companionHomeEnabled() || !homeController) return c.json({ error: "not_available" }, 404);
    return c.json(homeController.status());
  });

  app.post("/api/v1/relay/home/actors", async (c) => {
    if (!companionHomeEnabled() || !homeController) return c.json({ error: "not_available" }, 404);
    const body = (await c.req.json().catch(() => null)) as { name?: unknown } | null;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name) return c.json({ error: "bad_request", message: "需要 name" }, 400);
    try {
      return c.json(await homeController.create(name), 201);
    } catch (error) {
      const code = error instanceof RelayInvokeError ? error.code : "internal";
      return c.json({ error: code, message: error instanceof Error ? error.message : "创建失败" }, 502);
    }
  });

  app.post("/api/v1/relay/home/actors/:id/takeover", async (c) => {
    if (!companionHomeEnabled() || !homeController) return c.json({ error: "not_available" }, 404);
    try {
      return c.json(await homeController.takeover(c.req.param("id")));
    } catch (error) {
      const code = error instanceof RelayInvokeError ? error.code : "internal";
      return c.json({ error: code, message: error instanceof Error ? error.message : "换家失败" }, 409);
    }
  });

  // 立即与中继路由表对齐降级位（平时周期 60s；界面/探针用）
  app.post("/api/v1/relay/home/check", async (c) => {
    if (!companionHomeEnabled() || !homeController) return c.json({ error: "not_available" }, 404);
    await homeController.ensureDemotion();
    return c.json(await homeController.status());
  });

  app.post("/api/v1/relay/home/actors/:id/messages", async (c) => {
    if (!companionHomeEnabled() || !homeController) return c.json({ error: "not_available" }, 404);
    const body = (await c.req.json().catch(() => null)) as { text?: unknown } | null;
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!text) return c.json({ error: "bad_request", message: "需要 text" }, 400);
    try {
      return c.json(await homeController.sendMessage(c.req.param("id"), text));
    } catch (error) {
      const code = error instanceof RelayInvokeError ? error.code : "internal";
      return c.json({ error: code, message: error instanceof Error ? error.message : "发送失败" }, 502);
    }
  });
}
