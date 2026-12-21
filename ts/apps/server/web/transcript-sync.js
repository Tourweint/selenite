/**
 * 会话实时视图的 transcript 对齐（2026-12-17）。
 *
 * 轮询每拍拿到的是服务端「尾窗」消息列表；运行中的半截 assistant（例如外部票
 * `steps.jsonl` 投影，或 host/pool 未收尾轮）会随步骤增长而改变内容 / `at`。
 * 以前只按「屏上最后一条指纹」往后追加，尾巴一变就整段重复堆叠。这里改为纯函数
 * 对齐：
 * - 旧消息与新消息比较签名，允许尾窗向前滑动（旧窗口滑出的消息仍留在 DOM）；
 * - 从第一个变化处起返回 matched（前缀保留数）与 offset（旧窗口滑出数）；
 * - 渲染态（live / stepsPhase）变化也算变化，running 翻成 false 时会重画尾巴。
 *
 * 只算位置，不碰 DOM；DOM 增删与重画由 chat-open.js 按结果执行。
 */

/** 一条 transcript 消息的渲染相关签名：steps 增长、at 变化都算变化。 */
export function transcriptSignature(message) {
  const steps = Array.isArray(message?.steps)
    ? message.steps
        .map((step) =>
          [
            step?.name ?? "",
            step?.label ?? "",
            step?.args ?? "",
            step?.output ?? "",
            step?.diff ?? "",
            step?.ok === false ? "0" : "1",
            step?.ms ?? "",
            step?.format ?? "",
          ].join("\u0001"),
        )
        .join("\u0002")
    : "";
  const images = Array.isArray(message?.images)
    ? message.images.map((image) => `${image?.mimeType || ""}:${String(image?.data || "").length}`).join(",")
    : "";
  const files = Array.isArray(message?.files)
    ? message.files.map((file) => `${file?.path || ""}|${file?.name || ""}`).join(",")
    : "";
  const author = message?.author
    ? [
        message.author.kind ?? "",
        message.author.name ?? "",
        message.author.domain ?? "",
        Array.isArray(message.author.tickets) ? message.author.tickets.join(",") : "",
      ].join("\u0001")
    : "";
  const agent = message?.agent
    ? [
        message.agent.messageId ?? "",
        message.agent.threadId ?? "",
        message.agent.messageKind ?? "",
        message.agent.status ?? "",
        message.agent.legacy === true ? "1" : "0",
        message.agent.from?.kind ?? "",
        message.agent.from?.name ?? "",
        message.agent.to?.kind ?? "",
        message.agent.to?.name ?? "",
        message.agent.body ?? "",
        message.agent.createdAt ?? "",
      ].join("\u0001")
    : "";
  return JSON.stringify([
    message?.role ?? "",
    message?.text ?? "",
    Number(message?.at) || 0,
    message?.id ?? "",
    author,
    message?.synthesized === true,
    Number(message?.endedAt) || 0,
    Number(message?.workMs) || 0,
    steps,
    images,
    files,
    agent,
  ]);
}

/**
 * 一条消息在当前 transcript 里的渲染选项（只影响空正文 + steps 的 assistant）：
 * - 运行中且是最后一条（半截）→ `{ live: true }`：工作块显示「进行中」；
 * - 运行结束但后面还有消息（外部票步骤投影后接最终报告）→ `{ stepsPhase: "done" }`；
 * - 其余保持现有口径（有正文 done / 异常收尾 aborted）。
 */
export function transcriptRenderOptions(messages, index, running) {
  const message = Array.isArray(messages) ? messages[index] : null;
  if (!message || message.role !== "assistant" || message.agent) return {};
  if (!Array.isArray(message.steps) || message.steps.length === 0) return {};
  if (String(message.text ?? "").trim()) return {};
  const isLast = index === messages.length - 1;
  if (running === true && isLast) return { live: true };
  if (!isLast) return { stepsPhase: "done" };
  return {};
}

/** 渲染态指纹：用来发现「消息没变但 running 变了 / 后面多了一条」需要重画。 */
export function transcriptVariantKey(options) {
  if (options?.live === true) return "live";
  if (options?.stepsPhase) return String(options.stepsPhase);
  return "";
}

function commonPrefix(oldSignatures, oldStart, newSignatures) {
  let count = 0;
  while (
    oldStart + count < oldSignatures.length &&
    count < newSignatures.length &&
    oldSignatures[oldStart + count] === newSignatures[count]
  ) {
    count += 1;
  }
  return count;
}

/**
 * 旧快照 → 新消息列表的对齐结果。
 *
 * 返回 `{ offset, matched }`：
 * - `offset`：旧窗口前 `offset` 条已滑出服务端尾窗（保留 DOM，不再跟踪新快照）；
 * - `matched`：`old[offset..offset+matched-1]` 与 `new[0..matched-1]` 逐条同签名、同渲染态，
 *   对应 DOM 原样保留；
 * - 旧 `offset+matched` 起的节点应删除；新 `matched` 起应重画。
 */
export function alignTranscriptMessages(
  oldMessages,
  newMessages,
  oldVariants = [],
  newVariants = [],
) {
  const oldList = Array.isArray(oldMessages) ? oldMessages : [];
  const newList = Array.isArray(newMessages) ? newMessages : [];
  const oldSignatures = oldList.map(transcriptSignature);
  const newSignatures = newList.map(transcriptSignature);
  let offset = 0;
  let matched = commonPrefix(oldSignatures, 0, newSignatures);
  for (let candidate = 1; candidate <= oldList.length; candidate += 1) {
    const candidateMatched = commonPrefix(oldSignatures, candidate, newSignatures);
    if (candidateMatched > matched) {
      offset = candidate;
      matched = candidateMatched;
    }
  }
  for (let index = 0; index < matched; index += 1) {
    const oldVariant = oldVariants[offset + index] || "";
    const newVariant = newVariants[index] || "";
    if (oldVariant !== newVariant) {
      matched = index;
      break;
    }
  }
  return { offset, matched };
}
