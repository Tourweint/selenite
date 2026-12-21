import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { getRequestListener } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { RELAY_PROTOCOL_VERSION, RelayJoinRequestSchema } from "@lifediary/shared";
import { WebSocketServer, type WebSocket } from "ws";
import { RelayHub } from "./hub.ts";
import { RelayPairing } from "./pairing.ts";
import { MAX_DEVICES, MAX_DESCRIPTION_LENGTH, RelayStore, hardwareHashForRequest, type RedeemError } from "./store.ts";

/**
 * 中继服务装配（2026-11-05 多端同步方案块0）：HTTP(S) 同端口承载
 * REST 管理面 + WS `/ws` 信封隧道。REST 与 WS 共用一套 Bearer 凭证
 * （owner 令牌 / 设备令牌），鉴权失败一律 403 空体，业务拒绝才 400 带说明。
 *
 * 2026-11-11 批R 加两块手机面：`/api/v1/*` 反向 HTTP 代理（R1）与
 * 扫码加入 `join-code` / `join`（R2）。整段受 `RELAY_MOBILE_PROXY_ENABLED`
 * 控制（默认开；`off/false/0` = 两段一律 404，回到只有 WS 与名册的中继）。
 */

const REDEEM_RATE_LIMIT_PER_MIN = 30;

/**
 * 反代等首个回包帧的默认上限（2026-11-11 批R R1；2026-12-11 改为流式后仍只管首帧）：
 * 超过按 504 回手机。实际值由 `RELAY_STREAM_FIRST_FRAME_TIMEOUT_MS` 覆盖（见 hub.ts）。
 */

/**
 * 反代转发的端到端业务头（2026-12-11 修）：手机经中继访问 harness 时，
 * `X-Conversation-Id` / `X-Mode` / `X-Task` 必须原样到达主机——丢会话 id 会让
 * harness 兼容层按首条用户消息 sha256 新建无伙伴绑定的 `oa-*` 会话（消息进总管）。
 * 白名单只列业务头，不转发 hop-by-hop（`host` / `connection` / `content-length` /
 * `transfer-encoding` 等）。HTTP 头名大小写不敏感（`c.req.header` 负责），
 * payload 里统一写小写键；空值等同未带。
 */
const PROXY_FORWARDED_HEADERS = [
	"authorization",
	"content-type",
	"accept",
	"x-conversation-id",
	"x-mode",
	"x-task",
] as const;

function forwardedProxyHeaders(c: Context): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const name of PROXY_FORWARDED_HEADERS) {
		const value = c.req.header(name);
		if (value) headers[name] = value;
	}
	return headers;
}

export interface RelayServer {
	app: Hono;
	hub: RelayHub;
	store: RelayStore;
	server: Server;
	wss: WebSocketServer;
}

export interface RelayServerOptions {
	store?: RelayStore;
	hub?: RelayHub;
}

/**
 * 手机代理面开关（每次读 env，便于联调中途切换）：
 * 只有显式 off/false/0 才关——默认开，部署侧再定。
 */
function mobileProxyEnabled(): boolean {
	const raw = (process.env.RELAY_MOBILE_PROXY_ENABLED ?? "").trim().toLowerCase();
	return raw !== "off" && raw !== "false" && raw !== "0";
}

export function createRelayApp(store: RelayStore, hub: RelayHub): Hono {
	const app = new Hono();
	const pairing = new RelayPairing(store);

	const isLoopback = (info: { address?: string; remote?: string }): boolean => {
		const raw = info.address ?? info.remote ?? "";
		return raw === "127.0.0.1" || raw === "::1" || raw === "::ffff:127.0.0.1";
	};

	const bearerOf = (header: string | undefined): string =>
		header?.startsWith("Bearer ") ? header.slice(7).trim() : "";

	/**
	 * 请求是否来自部署机本机（2026-11-14 修）：
	 * 旧实现读 `x-forwarded-for` 并在缺头时**兜底成 127.0.0.1**——不带这个头的公网请求
	 * 会被判成 loopback，`RELAY_OWNER_TOKEN` 没配的中继（默认就是不配）等于对全网开放
	 * 签发加入码/撤销设备。实测 2026-11-14：本机从公网 `POST /api/relay/join-code` 直接出码。
	 * 现在只认**真实对端地址**；拿不到（非 Node 请求上下文，如 `app.request` 自测）按
	 * "非本机"处理，fail-closed。
	 */
	/**
	 * 走反代（带代理头）的请求不算本机（2026-12-22 HTTPS 反代）：
	 * 反代与 relay 同机时对端地址恒为 127.0.0.1，若仍按真实地址判 loopback，
	 * 未配 `RELAY_OWNER_TOKEN` 的中继会把管理面（签发加入码 / 撤销设备）暴露给全网。
	 * 严禁只信 `x-forwarded-for` 的反面——带这类头就按「非本机」fail-closed。
	 */
	const PROXY_HEADERS = ["x-forwarded-for", "x-real-ip", "forwarded"] as const;
	const requestIsLoopback = (c: Context): boolean => {
		for (const name of PROXY_HEADERS) {
			if (c.req.header(name)) return false;
		}
		try {
			const info = getConnInfo(c);
			return isLoopback({ address: info.remote.address });
		} catch {
			return false;
		}
	};

	/**
	 * 定长比较（2026-11-14 VPS 加固）：owner 令牌原来用 `===` 比，理论上能按"前缀对了就慢一点"
	 * 一个字节一个字节地试出来。长度先比再用 timingSafeEqual，和 harness 的 `auth.ts` 同口径。
	 */
	const safeEqual = (a: string, b: string): boolean => {
		const bufferA = Buffer.from(a);
		const bufferB = Buffer.from(b);
		if (bufferA.length !== bufferB.length) return false;
		return timingSafeEqual(bufferA, bufferB);
	};

	/** owner：显式 RELAY_OWNER_TOKEN 匹配；未配令牌时只有本机直通（同 AGENT_TOKEN 口径）。 */
	const isOwner = (c: Context): boolean => {
		const ownerToken = store.ownerToken;
		if (!ownerToken) return requestIsLoopback(c);
		return safeEqual(bearerOf(c.req.header("authorization")), ownerToken);
	};

	/** 设备凭证：deviceToken（verify 命中即刷新 lastSeenAt）。 */
	const deviceIdOf = (header: string | undefined): string | null => {
		const token = bearerOf(header);
		if (!token) return null;
		return store.verifyDeviceToken(token);
	};

	// 免鉴权探活（不含任何密钥）
	app.get("/api/relay/info", (c) =>
		c.json({
			name: "lifediary-relay",
			protocolVersion: RELAY_PROTOCOL_VERSION,
			pairing: true,
			onlineDevices: hub.onlineCount,
		}),
	);

	/**
	 * 极简健康检查（2026-11-14 VPS 加固）：`/api/relay/info` 带着协议版本和名册规模，
	 * 给监控/探针用的应该是一条"活着就行"的响应。不含版本、不含令牌、不含设备信息。
	 */
	app.get("/healthz", (c) => c.json({ ok: true, onlineDevices: hub.onlineCount }));

	// 镜像控制台（2026-11-05 阶段一）：纯静态两件套，token 存 localStorage，
	// 通道与手机/CLI 控制端同一套白名单语义——这里是"控制端"的活样例。
	/** 文件不在（没部署 www）就返回 null：路由回 404，别把 ENOENT 的栈打进 journal。 */
	const wwwFile = (name: string): string | null => {
		try {
			return readFileSync(new URL(`../www/${name}`, import.meta.url), "utf8");
		} catch {
			return null;
		}
	};
	const wwwType: Record<string, string> = {
		"index.html": "text/html; charset=utf-8",
		"app.js": "text/javascript; charset=utf-8",
	};
	for (const name of Object.keys(wwwType)) {
		app.get(name === "index.html" ? "/" : `/${name}`, (c) => {
			const body = wwwFile(name);
			if (body === null) return c.body(null, 404);
			return c.body(body, 200, { "content-type": wwwType[name] });
		});
	}

	// ── 手机经中继（2026-11-11 批R）──────────────────────────────
	//
	// R1 反向 HTTP 代理：手机把 base 指到 `http://<relay>/api/v1` 后，REST 原样落到这里，
	// 中继以 WS invoke 投给名册里的任务主机（`isHome=true`），主机回 invoke_result，
	// status/body 原样回给手机。**只默认路由到主机**——目标设备不可指定，避免手机凭
	// token 把请求打到任意设备（越权面收敛）。
	//
	// 鉴权：走既有 deviceIdOf（手机令牌是 join/配对签发的设备令牌）。中继不存 harness
	// 令牌、也不替换 Authorization；harness 侧（批H `mobile/proxy`）在内部调用时映射成
	// 自己的 AGENT_TOKEN——"扫码加入 = 授权这台手机用这台电脑"。
	app.all("/api/v1/*", async (c) => {
		if (!mobileProxyEnabled()) return c.body(null, 404);
		if (!deviceIdOf(c.req.header("authorization"))) return c.body(null, 403);

		const homeId = store.homeDeviceId();
		if (!homeId || !hub.isOnline(homeId)) {
			return c.json({ error: "device_offline" }, 502);
		}

		const url = new URL(c.req.url);
		const method = c.req.method.toUpperCase();
		const rawBody = method === "GET" || method === "HEAD" ? "" : await c.req.text();
		const outcome = await hub.invokeSmart(homeId, {
			method,
			path: `/api/v1${url.pathname.slice("/api/v1".length)}`,
			query: url.search,
			headers: forwardedProxyHeaders(c),
			body: rawBody ? rawBody : null,
		});
		if (!outcome.ok) {
			if (outcome.reason === "timeout") return c.json({ error: "device_timeout" }, 504);
			if (outcome.reason === "payload_too_large") return c.json({ error: "payload_too_large" }, 413);
			return c.json({ error: "device_offline" }, 502);
		}
		if (outcome.mode === "full") {
			return c.body(outcome.body, outcome.status as ContentfulStatusCode, {
				"content-type": "application/json",
			});
		}
		// 流式回包：不强制 JSON，Content-Type 用 harness 给的（SSE）。
		const headers: Record<string, string> = { ...outcome.headers };
		if (!headers["content-type"]) headers["content-type"] = "application/octet-stream";
		return new Response(outcome.stream, { status: outcome.status, headers });
	});

	// R2 加入码：owner 签发（部署机上从本机调；RELAY_OWNER_TOKEN 空 = loopback 直通）。
	app.post("/api/relay/join-code", (c) => {
		if (!mobileProxyEnabled()) return c.body(null, 404);
		if (!isOwner(c)) return c.body(null, 403);
		return c.json(pairing.issue());
	});

	// R2 用码换设备凭据：码本身即凭证（免 Bearer）。
	// 验码失败一律 403 空体——不区分"不存在 / 过期 / 已用 / 超额"，不给可枚举的 oracle。
	app.post("/api/relay/join", async (c) => {
		if (!mobileProxyEnabled()) return c.body(null, 404);
		const parsed = RelayJoinRequestSchema.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) {
			return c.json({ error: "bad_request", message: "需要 joinCode / deviceName / platform" }, 400);
		}
		const issued = pairing.redeem(
			parsed.data.joinCode,
			parsed.data.deviceName,
			parsed.data.platform ?? "unknown",
			Date.now(),
			// 2026-11-24 C-10：可选 hardwareId → 只存二次 hash 做归并键；缺字段/形状不对/开关关 = 旧行为。
			hardwareHashForRequest(parsed.data.hardwareId),
		);
		if (!issued) return c.body(null, 403);
		return c.json({ ...issued, protocolVersion: RELAY_PROTOCOL_VERSION });
	});

	// 加入码签发：owner only
	app.post("/api/relay/pair/code", (c) => {
		if (!isOwner(c)) return c.body(null, 403);
		const { code, expiresAt } = store.issueCode();
		return c.json({ code, expiresAt, ttlSecondsHint: expiresAt - Date.now() });
	});

	// 加入码兑换：免（码本身即凭证）
	const redeemAttempts = new Map<string, { count: number; resetAt: number }>();
	app.post("/api/relay/pair/redeem", async (c) => {
		const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
		const now = Date.now();
		const entry = redeemAttempts.get(ip);
		if (!entry || entry.resetAt <= now) {
			redeemAttempts.set(ip, { count: 1, resetAt: now + 60_000 });
		} else if (entry.count >= REDEEM_RATE_LIMIT_PER_MIN) {
			return c.json({ error: "too_many_attempts" }, 429);
		} else {
			entry.count += 1;
		}

		let body: {
			code?: unknown;
			deviceName?: unknown;
			platform?: unknown;
			capabilities?: unknown;
			hardwareId?: unknown;
		};
		try {
			body = (await c.req.json()) as typeof body;
		} catch {
			return c.json({ error: "bad_request" }, 400);
		}
		const code = typeof body.code === "string" ? body.code : "";
		if (!code) return c.json({ error: "bad_request" }, 400);
		const deviceName = typeof body.deviceName === "string" ? body.deviceName : "";
		const platform = typeof body.platform === "string" ? body.platform : "unknown";
		const capabilities = Array.isArray(body.capabilities)
			? body.capabilities.filter((item): item is string => typeof item === "string").slice(0, 16)
			: [];

		const outcome = store.redeem(
			code,
			deviceName,
			platform,
			capabilities,
			Date.now(),
			// 2026-11-24 C-10：与 /api/relay/join 同一口径（可选 hardwareId → 二次 hash）。
			hardwareHashForRequest(body.hardwareId),
		);
		if (typeof outcome === "string") {
			const status: Record<RedeemError, 404 | 409 | 410 | 429> = {
				unknown_code: 404,
				code_used: 409,
				code_expired: 410,
				too_many_attempts: 429,
			};
			return c.json({ error: outcome }, status[outcome]);
		}
		return c.json({
			deviceId: outcome.deviceId,
			deviceToken: outcome.deviceToken,
			protocolVersion: RELAY_PROTOCOL_VERSION,
		});
	});

	// 名册：owner 或已配设备可看（不含任何令牌哈希）
	app.get("/api/relay/devices", (c) => {
		const asOwner = isOwner(c);
		const deviceId = asOwner ? null : deviceIdOf(c.req.header("authorization"));
		if (!asOwner && !deviceId) return c.body(null, 403);
		return c.json({ devices: store.listDevices(Date.now(), hub.onlineIds) });
	});

	// 改名：owner 或该设备自己（改名自己的名字）。UTF-8 由 JSON 解析保证，GBA 终端直发中文会坏是客户端的坑
	app.post("/api/relay/devices/:id/name", async (c) => {
		const asOwner = isOwner(c);
		const selfId = asOwner ? null : deviceIdOf(c.req.header("authorization"));
		const id = c.req.param("id");
		if (!asOwner && selfId !== id) return c.body(null, 403);
		const body = (await c.req.json().catch(() => null)) as { name?: unknown } | null;
		const name = typeof body?.name === "string" ? body.name : "";
		if (!name.trim()) return c.json({ error: "bad_request", message: "需要 name" }, 400);
		return c.json({ ok: store.renameDevice(id, name) });
	});

	// 撤销：owner only；撤销后该设备令牌立即失效且在线连接被踢
	app.post("/api/relay/devices/:id/revoke", (c) => {
		if (!isOwner(c)) return c.body(null, 403);
		const id = c.req.param("id");
		const ok = store.revokeDevice(id);
		hub.disconnectDevice(id);
		return c.json({ ok });
	});

	// ── 任务主机位 / 设备描述（2026-11-05 主机优先制）──────────────
	// 鉴权口径与名册一致：owner 或任一已配对设备令牌（管理面 / 手机设置页都能设）。
	// 非法 id 是业务拒绝（400 带说明），不混进 403（403 只给鉴权失败）。
	const allowOwnerOrDevice = (c: Parameters<typeof isOwner>[0]): boolean => {
		if (isOwner(c)) return true;
		return deviceIdOf(c.req.header("authorization")) !== null;
	};

	app.post("/api/relay/home-device", async (c) => {
		if (!allowOwnerOrDevice(c)) return c.body(null, 403);
		const body = (await c.req.json().catch(() => null)) as { deviceId?: unknown } | null;
		const raw = body?.deviceId;
		// null = 清除；字符串 = 设成这台。缺字段/类型不对按坏请求拒。
		if (raw !== null && typeof raw !== "string") {
			return c.json({ error: "bad_request", message: "deviceId 需要字符串或 null" }, 400);
		}
		if (!store.setHomeDevice(raw)) {
			return c.json({ error: "unknown_device", message: "deviceId 不在名册里" }, 400);
		}
		return c.json({ ok: true, homeDeviceId: store.homeDeviceId() });
	});

	app.post("/api/relay/devices/:id/description", async (c) => {
		if (!allowOwnerOrDevice(c)) return c.body(null, 403);
		const body = (await c.req.json().catch(() => null)) as { description?: unknown } | null;
		if (typeof body?.description !== "string") {
			return c.json({ error: "bad_request", message: "需要 description 字符串" }, 400);
		}
		const text = body.description.trim();
		if (text.length > MAX_DESCRIPTION_LENGTH) {
			return c.json({ error: "bad_request", message: `描述最多 ${MAX_DESCRIPTION_LENGTH} 字` }, 400);
		}
		const id = c.req.param("id");
		if (!store.setDescription(id, text)) {
			return c.json({ error: "unknown_device", message: "deviceId 不在名册里" }, 400);
		}
		return c.json({ ok: true, deviceId: id, description: text });
	});

	return app;
}

/** HTTP + WS 同端口装配。不 listen——由 index.ts / 测试各自决定端口。 */
export function createRelayServer(options: RelayServerOptions = {}): RelayServer {
	const store = options.store ?? new RelayStore();
	const hub = options.hub ?? new RelayHub(store);
	const app = createRelayApp(store, hub);
	const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
	const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

	server.on("upgrade", (req, socket, head) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (url.pathname !== "/ws") {
			socket.destroy();
			return;
		}
		wss.handleUpgrade(req, socket as never, head, (ws: WebSocket) => hub.attach(ws));
	});

	hub.start();
	return { app, hub, store, server, wss };
}

export { MAX_DEVICES };
