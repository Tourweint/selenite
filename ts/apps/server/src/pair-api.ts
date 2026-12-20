import type { Hono } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { hostname } from "node:os";
import QRCode from "qrcode";
import type { PairingStore, PendingClaimStore } from "@lifediary/core/pairing";
import { buildPairUrl, hardwareHashForRequest, issuePairCode, normalizeClaimField, pairAdoptEnabled, pairTwoStepEnabled, provisionUsbDevices, resolvePairBase, usbAutoPairingEnabled, wifiTapPairEnabled } from "@lifediary/core/pairing";
import { isLoopback } from "@lifediary/core/auth";
import { pairPage } from "./pair-page.ts";
import { SERVER_VERSION } from "./server-version.ts";

interface ForeignPeer {
  address: string;
  transport: "local" | "usb" | "direct";
  firstAt: number;
  lastAt: number;
  path: string;
}
interface LivePeer {
  key: string;
  id: string | null;
  name: string | null;
  kind: "device" | "main" | "unknown";
  revoked: boolean;
  transport: "local" | "usb" | "direct";
  path: string;
  tokenHash: string | null;
  firstAt: number;
  lastAt: number;
}

export interface PairApiDeps {
  pairing: PairingStore;
  pairingClaims: PendingClaimStore;
  foreignPeers: Map<string, ForeignPeer>;
  livePeers: Map<string, LivePeer>;
  LIVE_PEER_TTL_MS: number;
  redeemRateLimited: (ip: string, now?: number) => boolean;
}

function currentPort(): number {
  return Number(process.env.PORT ?? 39847);
}

export function mountPairApi(app: Hono, deps: PairApiDeps): void {
  const { pairing, pairingClaims, foreignPeers, livePeers, LIVE_PEER_TTL_MS, redeemRateLimited } = deps;

  /**
   * 配对码的 JSON 版（2026-11-03）：桌面端要在自己的设置页里显示二维码，
   * 而 `/pair` 返回的是一整张 HTML。同一个码、同一个来源，只是换个格式。
   */
  app.get("/api/v1/pair/qr", async (c) => {
    const { code, expiresAt } = pairing.issueCode();
    const url = buildPairUrl(resolvePairBase(currentPort()), code);
    const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320 });
    c.header("Cache-Control", "no-store");
    return c.json({
      url,
      dataUrl,
      machineName: hostname(),
      expiresInSeconds: Math.max(1, Math.round((expiresAt - Date.now()) / 1000)),
    });
  });

  /** 已配对的设备（桌面设置页要看「有哪些手机连着」）。凭据哈希不外泄。 */
  app.get("/api/v1/pair/devices", (c) => {
    const now = Date.now();
    const deviceRecords = pairing.listDevices();
    const devices = deviceRecords.map((device) => ({
      id: device.id,
      name: device.name,
      createdAt: device.createdAt,
      lastSeenAt: device.lastSeenAt ?? null,
      // 连接方式（2026-11-14 连接页两分）：`online` 是"最近活跃"的近似——本机没有真在线表。
      // 窗口从 2 分钟放宽到 10 分钟（2026-11-14 二次打磨）：平板明明连着、只是暂时没请求，
      // 2 分钟就翻成离线，用户看到的是"在线状态乱跳"。前提没变：它只回答"刚还在用、走的哪条路"。
      online: Boolean(device.lastSeenAt && now - device.lastSeenAt <= 600_000),
      lastTransport: device.lastTransport ?? null,
      lastTransportAt: device.lastTransportAt ?? null,
      transportAt: device.transportAt ?? null,
      revoked: Boolean(device.revokedAt),
      // 人眼可核的指纹 + 键变更位（2026-11-10 批 26 §四）；开关关着时两者都不出现。
      ...(device.fingerprint !== undefined ? { fingerprint: device.fingerprint } : {}),
      ...(device.keyChangedAt !== undefined
        ? { keyChanged: true, keyChangedAt: device.keyChangedAt }
        : {}),
    }));
    // 用主令牌直连、没走配对的外部设备（2026-11-14）：不落盘，只报"刚刚有人这样连着"。
    const unpaired = [...foreignPeers.values()]
      .sort((a, b) => b.lastAt - a.lastAt)
      .map((peer) => ({ transport: peer.transport, firstAt: peer.firstAt, lastAt: peer.lastAt, path: peer.path }));
    // 「此刻谁在说话」（2026-11-14 三次打磨）：名册回答"配过谁"，这里回答"现在谁在用"——
    // 凭据已撤销也照样列出来（revoked=true），页面才有东西可显示。
    // 读的时候再剪一次过期（五次打磨）：表只在"有新请求进来"时才顺手清，一台设备停了之后
    // 最后那条记录会一直躺着，页面就会把它写成"现在在线"——那是假的。
    const live = [...livePeers.values()]
      // 名册里已经不存在的设备（删掉记录 / 撤销后又被删）不再算"此刻谁在说话"（五次打磨）：
      // 那条记录已经没了，画出来的只是一枚幽灵——页面给它套上"未知凭据"的壳，看着像另一台不认识的设备。
      .filter(
        (peer) =>
          !(
            peer.kind === "device" &&
            peer.id !== null &&
            !deviceRecords.some((device) => device.id === peer.id)
          ),
      )
      .filter((peer) => now - peer.lastAt <= LIVE_PEER_TTL_MS)
      .sort((a, b) => b.lastAt - a.lastAt)
      .map((peer) => ({
        id: peer.id,
        name: peer.name,
        kind: peer.kind,
        revoked: peer.revoked,
        transport: peer.transport,
        path: peer.path,
        firstAt: peer.firstAt,
        lastAt: peer.lastAt,
        secondsAgo: Math.max(0, Math.round((now - peer.lastAt) / 1000)),
        // 认领用的短号：只给"认不出的凭据"，且只有 sha256 前 8 位（反推不了令牌）。
        tokenHint: peer.kind === "unknown" && peer.tokenHash ? peer.tokenHash.slice(0, 8) : null,
      }));
    // 「来过、但没登记」的凭据（五次打磨）：活口只回答"这一分钟谁在说话"，它回答
    // "最近谁来过却一直被拒"——平板隔几分钟才问一次的时候，这一行才是看得见的那一行。
    const unclaimed = pairAdoptEnabled()
      ? pairing.listUnclaimed(now).map((item) => ({
          ...item,
          secondsAgo: Math.max(0, Math.round((now - item.lastAt) / 1000)),
        }))
      : [];
    return c.json({ devices, unpaired, live, unclaimed });
  });

  /** 撤掉一台设备（CORS 只放 GET/POST，所以用 POST 而不是 DELETE） */
  app.post("/api/v1/pair/devices/:id/revoke", (c) => {
    const ok = pairing.revokeDevice(c.req.param("id"));
    return ok ? c.json({ ok: true }) : c.json({ ok: false }, 404);
  });

  /**
   * 彻底删掉一条**已撤销**的设备记录（2026-11-14 五次打磨）。
   *
   * 撤销只让凭据作废，记录还在名册里占一行（"已移除 · #xxxx"）。用户想清理这种残壳，
   * 但删活动设备等于绕过"先撤销"的顺序，所以这里只认 revoked 的记录，别的给 409。
   */
  app.post("/api/v1/pair/devices/:id/delete", (c) => {
    const id = c.req.param("id");
    const record = pairing.listDevices().find((item) => item.id === id);
    if (!record) return c.json({ error: "unknown_device" }, 404);
    if (!record.revokedAt) return c.json({ error: "still_active" }, 409);
    const ok = pairing.removeDevice(id);
    return ok ? c.json({ ok: true }) : c.json({ error: "unknown_device" }, 404);
  });

  /**
   * 认领一枚"本机没登记、但此刻正连着"的凭据（2026-11-14 五次打磨）。
   *
   * 为什么需要：平板手里那枚令牌不是这台机器发的（别处配的 / 中继发的 / 旧库留下的），
   * 于是每个请求都 403，页面只能把它叫「未知凭据」——"找不到平板"说的就是这件事。
   * 认领 = 把它的 sha256 登记成一台设备，凭据立刻生效、也立刻能像别人一样"移除"。
   *
   * 三条硬口径：
   * ① **只许本机页面**（`isLoopback`）调：这等于把一枚陌生凭据升级成长期设备，不能从网络上按一下就过；
   * ② 只认留下的这枚凭据：活口表里 5 分钟内正在说的，或"来过"表里 7 天内的（平板隔几分钟才问一次，
   *    只认活口会经常"点的时候它刚好没在说话"）；
   * ③ 页面只拿得到 8 位短号，拿到哈希本体的是服务端自己——网页永远看不到完整凭据指纹。
   */
  app.post("/api/v1/pair/devices/adopt", async (c) => {
    if (!pairAdoptEnabled()) return c.json({ error: "not_found" }, 404);
    if (!isLoopback(c)) return c.json({ error: "forbidden" }, 403);
    const body = (await c.req.json().catch(() => null)) as { tokenHint?: string; name?: string } | null;
    const hint = body?.tokenHint?.trim().toLowerCase() ?? "";
    if (!/^[0-9a-f]{8}$/.test(hint)) return c.json({ error: "bad_request" }, 400);
    const now = Date.now();
    const peer = [...livePeers.values()]
      .filter(
        (item) =>
          item.kind === "unknown" &&
          item.tokenHash &&
          now - item.lastAt <= LIVE_PEER_TTL_MS &&
          item.tokenHash.startsWith(hint),
      )
      .sort((a, b) => b.lastAt - a.lastAt)[0];
    const tokenHash = peer?.tokenHash ?? pairing.unclaimedHashByHint(hint, now);
    if (!tokenHash) return c.json({ error: "peer_gone" }, 404);
    const result = pairing.adoptTokenHash(tokenHash, body?.name?.trim() || "设备");
    if (result === "duplicate") return c.json({ error: "duplicate" }, 409);
    if (result === "too_many") return c.json({ error: "too_many_devices" }, 409);
    // 这枚"匿名活口"已经有了名字，立刻撤掉，免得列表里同一台设备出现两行（一行有名、一行"未知"）
    if (peer) livePeers.delete(peer.key);
    pairing.forgetUnclaimed(tokenHash);
    console.log(`[pair] 认领了一枚没登记但来过门的凭据 → 设备「${result.name}」`);
    return c.json({ ok: true, id: result.id, name: result.name });
  });

  /** 配对页每次打开都换一枚新码（旧码立即作废，符合"一次性"语义） */
  app.get("/pair", async (c) => {
    const { code, expiresAt } = pairing.issueCode();
    const url = buildPairUrl(resolvePairBase(currentPort()), code);
    const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320 });
    c.header("Cache-Control", "no-store");
    return c.html(
      pairPage({
        url,
        dataUrl,
        machineName: hostname(),
        expiresInSeconds: Math.max(1, Math.round((expiresAt - Date.now()) / 1000)),
      }),
    );
  });

  /** 探活：手机在兑换前先确认"这台机器在不在"（不含任何密钥） */
  app.get("/api/v1/pair/info", (c) =>
    c.json({ name: hostname(), version: SERVER_VERSION, pairing: true }),
  );

  /** 出一枚新码（命令行/别的客户端用；调试页走 /pair 页面） */
  app.post("/api/v1/pair/code", (c) => c.json(issuePairCode(pairing, currentPort())));

  /**
   * USB 自动发码（2026-11-28 P0：全路径无感配对方案 §二）。
   *
   * 手机插线 → 探一次 `adb devices` → 给每台已授权设备建 reverse 隧道、确保一枚一次性码、
   * 写进 `Settings.Global`；手机端读码后走**现有** redeem / 两段式 confirm 换长期令牌。
   * 充当信任锚的是 adb 授权本身（能插线跑 shell 的人本来就能装应用），不扩大攻击面。
   *
   * 这是「按钮立即发码」那条路：每次调用探一次。后台另有一条常驻保码循环
   * （`startUsbProvisionLoop`，每 30s 一轮，见 listen 回调），手机一直插着线就永远有码可用。
   *
   * 开关 `LIFEDIARY_USB_AUTO_PAIRING=false` → 400 带说明（业务拒绝，不是"路由不存在"），常驻循环也不启动。
   * 响应不回传码：前端不需要，少一个人手里有明文；日志只记台数与 result 计数。
   */
  app.post("/api/v1/pair/usb-provision", async (c) => {
    if (!usbAutoPairingEnabled()) return c.json({ error: "USB 自动配对已关闭" }, 400);
    return c.json(await provisionUsbDevices(pairing, currentPort()));
  });

  // ── 同一 WiFi 一键批准（2026-11-28 P1：全路径无感配对方案 §三，契约 §5）──────────
  /**
   * 手机 NSD 发现 `_lifediary-pair._tcp` → 点一台电脑 → 起一条 claim → 电脑浮层弹
   * 「有新设备（型号）想连接」→ 允许 → 手机轮询拿到一次性短码走**既有** redeem。
   *
   * **同网 ≠ 可信**：批准那一下是 P1 的信任锚，所以 approve / 列表要鉴权（电脑端调），
   * 发起与轮询免鉴权（手机此刻还没有凭据）。四个端点整体受 `LIFEDIARY_WIFI_TAP_PAIR=false`
   * 控制：关掉 = 四端点全 404，mDNS 广告也不起。
   *
   * claim 只存在内存（120 秒 TTL、同刻只留最新一条）；日志只记条数，deviceName / model 不进日志。
   */
  app.post("/api/v1/pair/claim", async (c) => {
    if (!wifiTapPairEnabled()) return c.json({ error: "not_found" }, 404);
    const ip = (() => {
      try {
        return getConnInfo(c).remote.address ?? "local";
      } catch {
        return "local";
      }
    })();
    // 与 redeem 共用 per-IP 限流（10/min）：防同网扫描把电脑浮层当弹窗广告位。
    if (redeemRateLimited(ip)) return c.json({ error: "too_many_attempts" }, 429);

    const body = (await c.req.json().catch(() => null)) as
      | { deviceName?: unknown; model?: unknown }
      | null;
    const deviceName = normalizeClaimField(body?.deviceName);
    const model = normalizeClaimField(body?.model);
    if (deviceName === null || model === null) return c.json({ error: "bad_request" }, 400);

    const { claimId, expiresAt } = pairingClaims.create(deviceName, model);
    console.log("[pair] WiFi 配对：新增 claim 1 条（等待电脑确认）");
    return c.json({ claimId, expiresAt });
  });

  /** 手机轮询（≥2s 一次）：pending / approved+码 / 未知或过期一律 expired（免鉴权）。 */
  app.get("/api/v1/pair/claim/:id", (c) => {
    if (!wifiTapPairEnabled()) return c.json({ error: "not_found" }, 404);
    return c.json(pairingClaims.status(c.req.param("id") ?? ""));
  });

  /** 电脑浮层读最新 pending claim（需鉴权；只给 claimId 之外的展示字段，码不在这里）。 */
  app.get("/api/v1/pair/claim", (c) => {
    if (!wifiTapPairEnabled()) return c.json({ error: "not_found" }, 404);
    const pending = pairingClaims.pending();
    if (!pending) return c.json({ status: "none" });
    return c.json({ status: "pending", ...pending });
  });

  /**
   * 电脑端批准最新 pending claim（需鉴权）：置 approved 并当场出一次性短码。
   * 码走 `issuePairCode()`（与 `pair/code` / USB 自动发码同一枚码语义），只回给手机侧轮询。
   */
  app.post("/api/v1/pair/claim/approve", (c) => {
    if (!wifiTapPairEnabled()) return c.json({ error: "not_found" }, 404);
    const approved = pairingClaims.approve(() => issuePairCode(pairing, currentPort()).code);
    if (!approved) return c.json({ error: "no_pending_claim" }, 404);
    console.log("[pair] WiFi 配对：已批准 1 条 claim（已出码）");
    return c.json({ ok: true, claimId: approved.claimId });
  });

  /**
   * 用码换设备凭据（单段 / 回滚通道，免鉴权：手机此刻还没有任何凭据）。
   *
   * 2026-11-10 批 28 §一：两段式默认开（PAIR_TWO_STEP=true）时这条单段捷径**关闭**，
   * 否则"只扫码拿到 code 就能兑凭据"会让两段式形同虚设（手机绝不代确认）。
   * 回滚：PAIR_TWO_STEP=false → 逐字节回到旧单段行为。
   */
  app.post("/api/v1/pair/redeem", async (c) => {
    if (pairTwoStepEnabled()) {
      return c.json(
        {
          error: "two_step_required",
          message: "单段配对在 PAIR_TWO_STEP=true 时关闭；请改用 /api/v1/pairing/begin + /confirm",
        },
        410,
      );
    }
    const ip = (() => {
      try {
        return getConnInfo(c).remote.address ?? "local";
      } catch {
        return "local";
      }
    })();
    if (redeemRateLimited(ip)) return c.json({ error: "too_many_attempts" }, 429);

    const body = (await c.req.json().catch(() => null)) as
      | { code?: string; deviceName?: string; hardwareId?: unknown }
      | null;
    const code = body?.code?.trim();
    if (!code) return c.json({ error: "bad_request" }, 400);

    // 2026-11-24 C-10：可选 hardwareId（客户端算好的硬件哈希）→ 服务端只存二次 hash 做归并键。
    // 缺字段 / 形状不对 / 开关 DEVICE_HARDWARE_MERGE=false → undefined，逐字走旧行为。
    const result = pairing.redeem(
      code,
      body?.deviceName?.trim() || "手机",
      Date.now(),
      hardwareHashForRequest(body?.hardwareId),
    );
    if (typeof result === "string") {
      const status =
        result === "unknown_code"
          ? 404
          : result === "code_used"
            ? 409
            : result === "code_expired"
              ? 410
              : 429;
      return c.json({ error: result }, status);
    }
    console.log(`[pair] 新设备已配对（${ip}），当前共 ${pairing.listDevices().length} 台`);
    return c.json({
      deviceToken: result.deviceToken,
      deviceId: result.deviceId,
      ...(result.fingerprint ? { fingerprint: result.fingerprint } : {}),
      name: hostname(),
      version: SERVER_VERSION,
    });
  });

  // ── 两段式配对（2026-11-10 批 28 §一）──────────────────────────────
  /**
   * 第一段：电脑端（已鉴权）起一枚两段式码。
   * `code` 给手机扫（进二维码），`confirmToken` 只回电脑端确认用、**不随二维码下发**。
   * `PAIR_TWO_STEP=false` 时整组两段式端点不启用（404，回到旧单段）。
   */
  app.post("/api/v1/pairing/begin", (c) => {
    if (!pairTwoStepEnabled()) return c.json({ error: "not_found" }, 404);
    const { code, expiresAt, confirmToken } = pairing.begin();
    return c.json({ code, expiresAt, confirmToken });
  });

  /**
   * 第二段：`code` + `confirmToken` 同时正确才发设备令牌（免鉴权：手机此刻还没有凭据）。
   * 只拿到 code 不能完成——必须有人在电脑端把 confirmToken 输进去（手机绝不代确认）。
   */
  app.post("/api/v1/pairing/confirm", async (c) => {
    if (!pairTwoStepEnabled()) return c.json({ error: "not_found" }, 404);
    const ip = (() => {
      try {
        return getConnInfo(c).remote.address ?? "local";
      } catch {
        return "local";
      }
    })();
    // 与 redeem 共用 IP 限流；码内 attempts 限流由 PairingStore.confirm 负责（两者同一计数器）。
    if (redeemRateLimited(ip)) return c.json({ error: "too_many_attempts" }, 429);

    const body = (await c.req.json().catch(() => null)) as
      | { code?: string; confirmToken?: string; deviceName?: string; hardwareId?: unknown }
      | null;
    const code = body?.code?.trim();
    if (!code) return c.json({ error: "bad_request" }, 400);

    // 2026-11-24 C-10：与单段 redeem 同一口径（可选 hardwareId → 只存二次 hash 做归并键）。
    const result = pairing.confirm(
      code,
      body?.confirmToken?.trim() ?? "",
      body?.deviceName?.trim() || "手机",
      Date.now(),
      hardwareHashForRequest(body?.hardwareId),
    );
    if (typeof result === "string") {
      const status =
        result === "unknown_code"
          ? 404
          : result === "confirm_required" || result === "bad_confirm"
            ? 400
            : result === "code_used"
              ? 409
              : result === "code_expired"
                ? 410
                : 429;
      return c.json({ error: result }, status);
    }
    console.log(`[pair] 新设备已两段式配对（${ip}），当前共 ${pairing.listDevices().length} 台`);
    return c.json({
      deviceToken: result.deviceToken,
      deviceId: result.deviceId,
      ...(result.fingerprint ? { fingerprint: result.fingerprint } : {}),
      name: hostname(),
      version: SERVER_VERSION,
    });
  });

  app.get("/api/v1/pair/devices", (c) => c.json(pairing.listDevices()));

  app.post("/api/v1/pair/devices/:id/revoke", (c) =>
    pairing.revokeDevice(c.req.param("id"))
      ? c.json({ ok: true })
      : c.json({ error: "unknown_device" }, 404),
  );
}
