/**
 * 刷新续看的纯事件归并（2026-12-07 P2，设计 §2.4）
 *
 * 这一层不碰 DOM，只回答三件事：
 * 1. 重放窗口能不能用（滑窗 / 缺帧 / 没有 start 帧 → degraded，不假装能补）；
 * 2. 当前这一轮从哪一帧开始（**最后一个 `start` 帧**）；
 * 3. 把这一轮的事件按渲染需要的顺序归并成 ops（工具 start/end 按名字 FIFO 配对，
 *    同一 seq 只认一次，未配到 end 的工具保持 run）。
 *
 * 为什么和渲染分开：chat-open 打开会话时回读到的是半截历史，重放帧可能和
 * transcript 已提交的步骤重叠。这里的口径是「以最后一个 start 帧之后为准整轮重建」，
 * 调用方把 transcript 里本轮的临时 assistant 条目整体撤掉再按 ops 重画，因此
 * 去重发生在批次层，不靠猜 callId（`tool` 事件本身不带 callId，见 shared 契约）。
 *
 * 渲染语义对齐 `composer-send.js` 的现场分发：
 * - thinking 累积成思考块正文；delta 累积成当前正文段；
 * - 工具动手前先封口当前正文段（`say` 在 `tool-start` 之前）；
 * - 工具 end 只是结算，不新建步骤；配不到 start 的 end 忽略（无法画出无主结果）。
 */

/** 重放行可能是 `{ event }` 包裹（ReplayEvent），也可能直接是事件对象。 */
export function eventOf(row) {
  if (row && typeof row === "object" && row.event && typeof row.event === "object") return row.event;
  return row && typeof row === "object" ? row : null;
}

/** 最后一个 `start` 帧的下标；没有返回 -1。 */
export function findLastStartIndex(rows) {
  if (!Array.isArray(rows)) return -1;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (eventOf(rows[index])?.type === "start") return index;
  }
  return -1;
}

/** 事件序号是否出现跳空（落库窗口缺帧 / 坏行）。只判前进方向的缺口。 */
export function hasSeqGap(events) {
  let previous = null;
  for (const event of Array.isArray(events) ? events : []) {
    const seq = typeof event?.seq === "number" ? event.seq : null;
    if (seq === null) continue;
    if (previous !== null && seq > previous + 1) return true;
    if (previous === null || seq > previous) previous = seq;
  }
  return false;
}

/**
 * 判定重放是否可用。
 *
 * - `fromSeq > sinceSeq + 1`：补帧窗口已经滑过，不能假装补齐（方案 §2.4-3）；
 * - 没有 `start` 帧：不知道这一轮从哪儿开始，不能猜；
 * - 事件 seq 有缺口：中间丢了帧，重建出来会缺步骤；
 * - 没有事件数组（`AGENT_SSE_SEQ=off` / 老服务端）：不可用。
 *
 * 返回 `{ degraded, reason }` 或 `{ degraded:false, startIndex, startSeq, lastSeq, turnEvents }`。
 * `turnEvents` 只含最后一个 start 帧及其后的事件（含 start 本身）。
 */
export function planLiveReplay({ rows, fromSeq, sinceSeq = 0 } = {}) {
  if (!Array.isArray(rows)) return { degraded: true, reason: "no-events" };
  if (Number.isFinite(fromSeq) && fromSeq > sinceSeq + 1) {
    return { degraded: true, reason: "window" };
  }
  const startIndex = findLastStartIndex(rows);
  if (startIndex < 0) return { degraded: true, reason: "no-start" };
  const turnEvents = rows.slice(startIndex).map(eventOf).filter(Boolean);
  if (hasSeqGap(turnEvents)) return { degraded: true, reason: "gap" };
  let lastSeq = sinceSeq;
  for (const event of rows.map(eventOf)) {
    if (event && typeof event.seq === "number" && event.seq > lastSeq) lastSeq = event.seq;
  }
  return {
    degraded: false,
    startIndex,
    startSeq: typeof turnEvents[0]?.seq === "number" ? turnEvents[0].seq : null,
    lastSeq,
    turnEvents,
  };
}

/**
 * 把当前一轮的事件归并成渲染 ops。
 *
 * op 形状（渲染方只看这些）：
 * - `{ type: "think", text }`：一段思考正文（连续 thinking 合并）；
 * - `{ type: "say", text }`：一段正文增量（连续 delta 合并，空串不产 op）；
 * - `{ type: "tool-start", key, name, label, args }`
 * - `{ type: "tool-end", key, name, ok, output, diff }`
 * - `{ type: "notice", text, steer? }`
 * - `{ type: "approval" | "attention" | "escalation" | "delegate" | "agent_message", event }`
 * - `{ type: "error", message, detail, code?, unanswered? }`
 * - `{ type: "done", finishReason, usage? }`
 *
 * 工具配对按 `name` 先进先出：与 `createToolChips.settle(id)`「第一个同名且还在 run 的块」
 * 同语义；同一 seq 重复到达只处理一次（轮询与首轮重放的合流去重）。
 */
export function buildTurnOps(rows) {
  const events = Array.isArray(rows) ? rows.map(eventOf).filter(Boolean) : [];
  const ops = [];
  const seenSeq = new Set();
  const open = [];
  let toolOrdinal = 0;
  let lastSeq = 0;
  let sawDone = false;
  let sawError = false;
  let done = null;
  let thinkBuffer = "";
  let sayBuffer = "";

  const flushThink = () => {
    if (!thinkBuffer) return;
    ops.push({ type: "think", text: thinkBuffer });
    thinkBuffer = "";
  };
  const flushSay = () => {
    // 纯空白 delta 也要保留：markdown 的段落 / 换行就靠它们；段已封口时
    // 渲染方会用 ensureSegment 丢掉（与现场同一判据，不在这里提前裁）。
    if (!sayBuffer) return;
    ops.push({ type: "say", text: sayBuffer });
    sayBuffer = "";
  };

  for (const event of events) {
    if (typeof event.seq === "number") {
      if (seenSeq.has(event.seq)) continue;
      seenSeq.add(event.seq);
      if (event.seq > lastSeq) lastSeq = event.seq;
    }
    if (event.type === "thinking") {
      flushSay();
      thinkBuffer += event.text || "";
      continue;
    }
    if (event.type === "delta") {
      flushThink();
      sayBuffer += event.text || "";
      continue;
    }
    if (event.type === "tool") {
      flushThink();
      flushSay();
      if (event.status === "start") {
        const key = `${event.name || "tool"}#${toolOrdinal}`;
        toolOrdinal += 1;
        open.push({ key, name: event.name || "", label: event.label || "" });
        ops.push({
          type: "tool-start",
          key,
          name: event.name || "",
          label: event.label || "",
          args: event.args,
        });
        continue;
      }
      const index = open.findIndex((item) => item.name === (event.name || ""));
      if (index < 0) continue; // 没有 start 的结果画不出来，丢掉而不是造一条无主步骤
      const [entry] = open.splice(index, 1);
      ops.push({
        type: "tool-end",
        key: entry.key,
        name: event.name || "",
        label: entry.label,
        ok: event.ok !== false,
        output: event.output,
        diff: event.diff,
      });
      continue;
    }
    if (event.type === "delegate") {
      // 派活和工具动手一样要封口当前正文段（composer-send 里先 breakForWork）。
      flushThink();
      flushSay();
      ops.push({ type: "delegate", event });
      continue;
    }
    if (event.type === "agent_message") {
      // Agent 间消息（2026-12-08 P1）：消息行接在已说出口的正文后面，
      // 同样先封口；别让它落到「认不出忽略」。
      flushThink();
      flushSay();
      ops.push({ type: "agent_message", event });
      continue;
    }
    if (event.type === "notice") {
      ops.push({ type: "notice", text: event.text || "", steer: event.steer });
      continue;
    }
    if (event.type === "approval" || event.type === "attention" || event.type === "escalation") {
      ops.push({ type: event.type, event });
      continue;
    }
    if (event.type === "unanswered") {
      sawError = true;
      ops.push({ type: "error", message: event.message || "", detail: event.detail, unanswered: true });
      continue;
    }
    if (event.type === "error") {
      sawError = true;
      ops.push({ type: "error", message: event.message || "出错了", detail: event.detail, code: event.code });
      continue;
    }
    if (event.type === "done") {
      sawDone = true;
      done = event;
      flushThink();
      flushSay();
      ops.push({ type: "done", finishReason: event.finishReason, usage: event.usage });
      continue;
    }
    // start / progress / 认不出的类型：不影响这一轮的渲染
  }
  flushThink();
  flushSay();
  return {
    ops,
    sawDone,
    sawError,
    done,
    lastSeq,
    /** 还没等到 end 的工具（运行中）；渲染方不必用，单测拿它验配对。 */
    pendingTools: open.map((item) => ({ key: item.key, name: item.name })),
  };
}

/**
 * 回读数据里「本轮还没收尾」的形状（2026-12-07 P2）。
 *
 * 服务端跑动中会下发 `text="" + steps` 的兜底条；工具执行中若模型先说过话，
 * 也可能是 `text!="" + steps`。两种都是本轮半截快照，续看要整条撤掉再按帧重建，
 * 否则会画出双份正文/步骤。
 *
 * 判据保留「最后一步未 settle（ok=false 且无 output）」：最后一条若是 user
 * （本轮还没提交条目）就不撤，避免误删上一轮历史；失败工具通常有错误正文，
 * 也不会被误判成未结算。
 */
export function runningFallbackShape(messages) {
  const last = Array.isArray(messages) && messages.length > 0 ? messages[messages.length - 1] : null;
  const assistantWithSteps = Boolean(
    last && last.role === "assistant" && Array.isArray(last.steps) && last.steps.length > 0,
  );
  const lastStep = assistantWithSteps ? last.steps[last.steps.length - 1] : null;
  const unsettledLastStep = Boolean(lastStep && lastStep.ok === false && !lastStep.output);
  const partialAssistant = Boolean(
    assistantWithSteps && (unsettledLastStep || !String(last.text ?? "").trim()),
  );
  return { partialAssistant, unsettledLastStep };
}
