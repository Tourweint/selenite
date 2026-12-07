import Bonjour from "bonjour-service";
import { hostname } from "node:os";

/**
 * 起 mDNS 广告（2026-11-28 P1：方案 §三「发现」）。
 *
 * 手机 NSD 扫 `_lifediary-pair._tcp` 就能列出同网电脑（实例名 = `hostname()`，与 `/pair/info`
 * 同源），不必手输 IP、换 WiFi 也不用改地址。只在 **listen 成功后**广播。
 * 失败（多播不可用 / 5353 被占 / 权限）只记一行 warning，**服务照常起**——扫码兜底一直在。
 * 返回停止函数；没起（开关关着 / publish 抛错）返回 undefined。
 */
export function startPairAdvertiser(servicePort: number): (() => void) | undefined {
  let warned = false;
  const warnOnce = (detail: string) => {
    if (warned) return;
    warned = true;
    console.warn(`[pair] mDNS 广告不可用（扫码/手输地址不受影响）: ${detail}`);
  };
  try {
    const bonjour = new Bonjour({}, (error: unknown) => {
      warnOnce(error instanceof Error ? error.message : String(error));
    });
    // bonjour-service 1.4 自己不接管 multicast-dns 的 `error` 事件（errorCallback 只覆盖 respond 回调）：
    // 5353 被占（EADDRINUSE）/ 无多播权限（EACCES）会变成 uncaughtException，把服务带崩。
    // 这里补一个 listener，让"广告起不来"退化成一行 warning——任务书口径：广告失败不影响服务起。
    const mdns = (
      bonjour as unknown as {
        server?: { mdns?: { on: (event: string, listener: (error: unknown) => void) => void } };
      }
    ).server?.mdns;
    mdns?.on("error", (error) => warnOnce(error instanceof Error ? error.message : String(error)));
    const service = bonjour.publish({
      name: hostname(),
      type: "lifediary-pair",
      protocol: "tcp",
      port: servicePort,
    });
    // 实例名冲突时 bonjour-service 自己会停掉这条服务并打一行日志（不抛错），服务不受影响。
    service.on("up", () =>
      console.log(`[pair] mDNS 广告已生效：_lifediary-pair._tcp → ${hostname()}:${servicePort}`),
    );
    return () => {
      try {
        // unpublish 先发 goodbye 再拆组播套接字（比单条 stop 少一次状态判断，只有这一条服务）。
        bonjour.unpublishAll();
        bonjour.destroy();
      } catch {
        /* 关停阶段尽力而为：goodbye 发不出去最多让对端多等一次 TTL */
      }
    };
  } catch (error) {
    warnOnce(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}
