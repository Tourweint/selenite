/**
 * 进程内 ACP 控制面（2026-12-07 协议型工人 P1）。
 *
 * 作用：把「运行中会话」按 ticketId 暴露给宿主，让 `sayWorker` 的审批答复能
 * 投递回 ACP 的 `session/request_permission`。不跨进程、不落盘；进程重启后
 * 旧会话已不存在，查不到是正确结果。
 *
 * 外部 CLI 的一次性实现没有这条通道；开关关闭时这张表始终为空，行为与旧实现一致。
 */

/** 一张正在跑的 ACP 会话。由 employee.ts 创建，server 只调用这里的方法。 */
export interface AcpSessionControl {
  readonly ticketId: string;
  /**
   * 投递一次审批答复；返回是否真的送达（false = 当前没有在等审批的请求）。
   * 多问题不会出现：P1 只支持单请求二值审批。
   */
  deliverAnswer(allow: boolean): boolean;
  /** 运行中取消：走与 AbortSignal 相同的 cancel → 5s → 杀树路径。 */
  cancel(): void;
  /** 是否正在等审批（测试与诊断用）。 */
  hasPendingPermission(): boolean;
}

const controls = new Map<string, AcpSessionControl>();

/** 注册一张会话；返回注销函数（只摘自己那一个，避免旧轮误删新轮）。 */
export function registerAcpControl(
  ticketId: string,
  control: AcpSessionControl,
): () => void {
  if (ticketId.trim() === "") return () => {};
  controls.set(ticketId, control);
  return () => {
    if (controls.get(ticketId) === control) controls.delete(ticketId);
  };
}

/** 查这张单有没有正在跑的 ACP 会话。 */
export function acpControlFor(ticketId: string): AcpSessionControl | undefined {
  return controls.get(ticketId);
}

export function hasAcpSession(ticketId: string): boolean {
  return controls.has(ticketId);
}

/** 把一段答复文本投递给 ticketId 的 ACP 会话；没命中返回 false。 */
export function deliverAnswer(ticketId: string, text: string): boolean {
  const control = controls.get(ticketId);
  if (!control) return false;
  return control.deliverAnswer(parsePermissionAnswer(text));
}

/** 取消 ticketId 上正在跑的 ACP 轮次；没命中返回 false。 */
export function cancel(ticketId: string): boolean {
  const control = controls.get(ticketId);
  if (!control) return false;
  control.cancel();
  return true;
}

/**
 * 审批答复 → allow/deny（fail-closed）。
 *
 * 只认选项语义，不认 optionId：`Allow once` / 「允许」→ 允许；
 * `Reject` / 「拒绝」→ 拒绝；两边都出现、说不清、空串 → 拒绝。
 * 「不允许」这类否定词优先级高于「允许」，避免子串误判。
 */
export function parsePermissionAnswer(text: string): boolean {
  const value = text.trim().toLowerCase();
  if (value === "") return false;
  if (/拒绝|不允许|不批准|不同意|不通过|否/.test(value)) return false;
  if (/\b(reject|deny|no|false|decline)\b/.test(value)) return false;
  if (/允许|同意|批准|可以|通过/.test(value)) return true;
  if (/\b(allow|approve|yes|true|ok)\b/.test(value)) return true;
  return false;
}

export type PermissionOutcome = "allow" | "deny" | "timeout" | "cancelled";

/**
 * 单请求审批队列（employee.ts 内部用）。
 *
 * ACP 的 `session/request_permission` 是传输层请求；employee 收到后在这里挂一个
 * waiter，控制面答复 / 超时 / 取消任一发生即结算。队列按先到先答（P1 不支持并发审批）。
 */
export class PermissionGate {
  private waiters: Waiter[] = [];

  wait(timeoutMs: number): Promise<PermissionOutcome> {
    return new Promise<PermissionOutcome>((resolve) => {
      const waiter: Waiter = {
        settled: false,
        resolve,
        timer: null,
      };
      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        waiter.timer = setTimeout(() => this.finish(waiter, "timeout"), timeoutMs);
      }
      this.waiters.push(waiter);
    });
  }

  /** 答复最早一个等待；没有等待返回 false。 */
  answer(allow: boolean): boolean {
    const waiter = this.waiters[0];
    if (!waiter) return false;
    this.finish(waiter, allow ? "allow" : "deny");
    return true;
  }

  /** 取消 / 中止时把所有等待结算成 cancelled（client 会回 `{outcome:"cancelled"}`）。 */
  cancelAll(): void {
    for (const waiter of [...this.waiters]) this.finish(waiter, "cancelled");
  }

  get pending(): number {
    return this.waiters.length;
  }

  private finish(waiter: Waiter, outcome: PermissionOutcome): void {
    if (waiter.settled) return;
    waiter.settled = true;
    if (waiter.timer !== null) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    const index = this.waiters.indexOf(waiter);
    if (index >= 0) this.waiters.splice(index, 1);
    waiter.resolve(outcome);
  }
}

interface Waiter {
  settled: boolean;
  resolve: (outcome: PermissionOutcome) => void;
  timer: NodeJS.Timeout | null;
}
