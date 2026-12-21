/**
 * 工具执行流：话 → 灰块 → 话 → 灰块
 *
 * 2026-11-13 用户拍板 E1 方案，替换原「工作过程面板」（旧 work-panel.js 已删）。
 *
 * 形状：模型说一句、动一次手、再说一句。说出来的话留在正文，动手缩成一枚小灰块。
 * 主界面**不写"几步/几秒"**；步数、耗时、命令、输出、diff 全在点击后的详情里。
 * 细节形态（原地展开 / 附近小窗）由 `tool-chips.js` 按设置决定，默认内联。
 *
 * 两个元素把一轮串起来：
 * - `.body`：每一段话一个正文段（streamView 绑一段，说完就换下一段）；
 * - `.tchips`：一组灰块（一次连续动手 = 一组），插在两段话之间。
 * 收尾后每组收进行首那枚「工作 N 步」折叠条（tool-chips.js）。
 */

import { renderMarkdown } from "./markdown.js";
import { createToolChips, createTurnWork } from "./tool-chips.js";
import { TOOL_ICON_PATHS, shortDuration, toolKindOf } from "./tool-meta.js";

/**
 * 「等太久」的阈值（2026-12-08）。15 秒：正常首字远快于此，超过它才值得说一句。
 * 宁可晚一点、少打扰，也不要在正常延迟里冒提示。
 */
const SLOW_HINT_MS = 15000;

/**
 * 消息类工具（2026-12-08 P1）：调用本身由 `agent_message` 事件画成消息行，
 * 不再在「工作 N 步」里补一枚灰块。**`delegate` 不在此列**——旧路径还要 chip，
 * 新路径由 composer-send 按 `event.messageId` 决定是否跳过。
 */
const AGENT_MESSAGE_TOOLS = new Set(["send_message", "reply"]);

function isAgentMessageTool(name) {
  return AGENT_MESSAGE_TOOLS.has(String(name || ""));
}

/** 工具图标的内联 SVG（灰块和详情标题共用一套） */
function toolIconSvg(kind) {
  return (
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ` +
    `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `${TOOL_ICON_PATHS[kind] || TOOL_ICON_PATHS.tool}</svg>`
  );
}

/** +A/−M 摘要（和文件汇总卡同一口径：只数改文件的行） */
function diffSummaryOf(diff) {
  let add = 0;
  let del = 0;
  for (const line of String(diff || "").split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) add += 1;
    else if (line.startsWith("-")) del += 1;
  }
  if (!add && !del) return "";
  return `+${add} −${del}`;
}

/**
 * 消息该不该挂 `.body`（纯函数，2026-12-07 §2.6）。
 *
 * - 用户消息：有正文才挂（纯附件消息不挂空 body）；
 * - 助手：有正文才挂；现场占位（streaming）必须挂——delta 要往这块里写。
 * - 空正文 + 有 steps 的异常收尾轮：也不挂 body，消息根照建，步骤由
 *   toolFlowFromSteps 直接挂进 `.flow`（见下）。
 */
export function shouldMountBody({ role, text, streaming = false }) {
  if (streaming) return true;
  // 用户消息沿用旧口径（有正文字符就挂）；助手按 trim 后的空白判空。
  if (role === "user") return Boolean(text);
  return Boolean(String(text ?? "").trim());
}

/**
 * 一轮里的工具流。调用方：
 * - `start(name, label, args)` 工具开始；
 * - `end(name, ok, output, diff)` 工具结束；
 * - `breakGroup()` 这段话结束、下一组另起（工具动手前调）；
 * - `track(label, domain)` 派活；
 * - `finish()` 一轮收尾。
 */
function createToolFlow(root, options = {}) {
  const live = options.live === true;
  let group = null; // 当前这组灰块（createToolChips 的实例）
  // 这轮出现过的所有组：收尾时要一起收（中间被 breakGroup 切走的组也得塌下去）。
  const groups = [];
  // 一轮一份开合/计数状态（2026-11-25）：组再多也只留一枚「工作 N 步」。
  const turn = createTurnWork();
  // 刷新续看的兜底要能改整轮状态（2026-12-07 P2）：挂在 flow 根上。
  root.__turnWork = turn;
  let stepCount = 0;

  const ensureGroup = () => {
    if (!group) {
      group = createToolChips(root, { live, turn });
      groups.push(group);
    }
    return group;
  };

  return {
    root,
    start(name, label, args) {
      if (isAgentMessageTool(name)) return null;
      const kind = toolKindOf(name);
      ensureGroup().push({
        id: name,
        verb: kind.verb || name,
        target: label || "",
        iconSvg: toolIconSvg(kind.icon),
        args,
        state: "run",
      });
      stepCount += 1;
      return group;
    },
    /**
     * 思考段（2026-11-17 用户口径：和工具同款灰块）。
     * 排在它真正发生的位置（通常是一组里最前面），图标 sparkles、动词「思考」；
     * 正文进详情（限高、内部滚动），主界面照样不写秒数。
     * 返回句柄：`append(增量)` 追加正文，`finish()` 定格并补「用时」。
     * 2026-11-21 翻案：没等到思考正文的也不再撤（drop 退役、仅留兜底）——
     * 转圈消失会让人以为思考这一步被藏了（用户口径「思考过程也要显示出来」）。
     */
    think() {
      const id = `think:${stepCount}`;
      stepCount += 1;
      // 定格要落到**创建它的那一组**上：中间被 breakGroup 切走也不能丢了终态。
      const owner = ensureGroup();
      const chip = owner.push({
        id,
        verb: "思考",
        iconSvg: toolIconSvg("think"),
        state: "run",
        kind: "think",
      });
      const startedAt = performance.now();
      let text = "";
      /**
       * 等太久（2026-12-08）：发出去 15 秒还没有任何进展（没思考正文、没工具、
       * 没第一个字），把这枚块上的动词从「思考」换成「等待响应」——就一句话，
       * 不写秒数（主界面不写秒数，2026-11-21 口径）、不弹卡片、不加第二行。
       * 一旦有进展就换回去：它只解释「这么久没动静」，不变成常驻信息。
       */
      let slowTimer = setTimeout(() => {
        slowTimer = 0;
        if (chip.dataset.state === "run") {
          chip.dataset.slow = "1";
          chip.__setVerb?.("等待响应");
        }
      }, SLOW_HINT_MS);
      const clearSlow = () => {
        if (slowTimer) {
          clearTimeout(slowTimer);
          slowTimer = 0;
        }
        if (chip.dataset.slow) {
          delete chip.dataset.slow;
          chip.__setVerb?.("思考");
        }
      };
      return {
        append(delta) {
          text += delta || "";
          chip.__streamText?.(text);
          // 有思考正文了：不是「没响应」，是「在想」。
          if (text.trim()) clearSlow();
        },
        finish() {
          clearSlow();
          owner.settle(id, {
            state: "ok",
            output: text,
            duration: shortDuration(performance.now() - startedAt),
          });
        },
        drop() {
          clearSlow();
          owner.remove(id);
        },
      };
    },
    end(name, ok, output, diff) {
      if (!group || isAgentMessageTool(name)) return;
      const duration = group.durationOf?.(name);
      group.settle(name, {
        state: ok ? "ok" : "err",
        output,
        diff,
        diffSummary: diff ? diffSummaryOf(diff) : "",
        duration: duration ? shortDuration(duration) : "",
      });
    },
    /** 一段话结束（工具要动手了）：这组灰块封口，下一段话接在它们后面。 */
    breakGroup() {
      // 不收起整轮：下一枚工具马上就要动手，进度得留在正文里；只封这一组。
      group?.seal();
      group = null;
    },
    /**
     * 派活这类后台长任务：也是一枚块，标签随进度帧更新。
     *
     * `workerLabel`（2026-11-30）：服务端下发的执行器展示名（`执行器池` / `Claude Code`），
     * 优先写进 target（`派活 · 执行器池 · 1/2 …`）；老宿主没有这个字段 → 只有 domain。
     * 进度帧 `setLabel` 也带着这段前缀，免得更新一轮就把"派给谁"抹掉。
     */
    track(label, domain, workerLabel) {
      const kind = toolKindOf("delegate");
      const lead = [String(workerLabel || "").trim(), String(domain || "").trim()]
        .filter(Boolean)
        .join(" · ");
      const targetOf = (text) => (lead ? `${lead} · ${text || ""}`.trim() : text || "");
      const chip = ensureGroup().push({
        id: `delegate:${stepCount}`,
        verb: kind.verb || "派活",
        target: targetOf(label),
        iconSvg: toolIconSvg(kind.icon),
        args: label,
        state: "run",
      });
      stepCount += 1;
      return {
        row: chip,
        setLabel(text) {
          chip.__setTarget?.(targetOf(text));
        },
        close(ok, output) {
          delete chip.dataset.bgTicket;
          chip.__setState?.(ok ? "ok" : "err");
          chip.__setDetail?.({ output });
        },
        handoff() {
          chip.__setState?.("back");
          chip.__setDetail?.({ output: "派单已受理，还在后台继续跑；进度看任务会话。" });
        },
      };
    },
    finish(options = {}) {
      // 一轮真的结束：整轮所有组收成一枚「工作 N 步」（2026-11-25 合并口径）。
      // 用户手动摊开的整轮不强行收（2026-11-21），见 tool-chips.js 的 finish。
      // phase 由收尾方判定（现场：composer-send；历史：toolFlowFromSteps）。
      groups[0]?.finish({ collapse: true, phase: options.phase });
      group = null;
    },
    /** 收尾时还有没有没 settle 的步骤（composer-send 判定 aborted 用，2026-12-07）。 */
    running() {
      return turn.running();
    },
    /**
     * 立即应用所有排队中的工具落定（2026-12-08 运行态最小可见时长）。
     * 收尾判 aborted 之前必须调用：把「已拿到终态、只是还差几十毫秒可见时长」
     * 的块先落定，否则 running() 会把成功当成没跑完。
     */
    flushSettles() {
      turn.flushSettles();
    },
    get count() {
      return stepCount;
    },
  };
}

/**
 * 历史回读：把服务端下发的一轮 steps 还原成同一形状——
 * 「说」是正文段，工具是灰块，按真实顺序插在最终回答之前。
 *
 * options（2026-12-17 实时步骤）：
 * - `live: true`：轮询中的尾部半截 steps-only（外部票 steps.jsonl 投影 / 未收尾轮）——
 *   整轮 phase 用现有运行态 `"running"`、不收起，随下一拍替换重画；
 * - `phase: "done"`：已结束但空正文 + steps 后接最终报告（外部票合成记录后的步骤投影）——
 *   标已完成，不当异常收尾。
 */
function toolFlowFromSteps(root, steps, options = {}) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const flow = document.createElement("div");
  flow.className = "flow";
  const body = root.querySelector(":scope > .body");
  // 空正文的异常收尾轮不挂 `.body`（2026-12-07 §2.6）：此时锚点退到脚注
  // （复制 / 分支），工作流必须插在脚注**之前**，否则脚注会被追加到流程上面。
  const anchor = body || root.querySelector(":scope > .msg-foot");
  if (anchor) root.insertBefore(flow, anchor);
  else root.append(flow);
  root.classList.add("has-flow");

  // 每组工具一块自己的 .tchips：中间夹了「说」就另起一组，顺序才是真实的
  // "话 → 块 → 话 → 块"。只用一个实例会把第二组块也塞回第一组里。
  // 开合/计数仍归整轮一份（2026-11-25）：回读也只见一枚「工作 N 步」。
  const turn = createTurnWork();
  let chips = null;
  const groups = [];
  const segment = (text) => {
    // 空白 say 不算一个气泡，也不切断组（2026-11-26 用户口径：两个气泡之间的
    // 块都算一组）。现场路径同样只按"真的留下了气泡"才 breakGroup。
    if (!String(text || "").trim()) return;
    if (chips) {
      chips.seal();
      chips = null;
    }
    const seg = document.createElement("div");
    seg.className = "body";
    seg.innerHTML = renderMarkdown(text);
    flow.append(seg);
  };

  for (const step of steps) {
    if (step.name === "say" && step.format === "md") {
      segment(step.output || "");
      continue;
    }
    // 消息工具不画灰块（2026-12-08 P1）：消息本体走 agent_message 行。
    if (isAgentMessageTool(step.name)) continue;
    if (!chips) {
      chips = createToolChips(flow, { live: false, turn });
      groups.push(chips);
    }
    // 回读里的思考步（2026-11-19）：和现场同一枚「思考」块，
    // 不参与「N 个工具调用」的收起，翻旧会话也看得到想了什么。
    const isThink = step.name === "think";
    const kind = isThink ? { icon: "think", verb: "思考" } : toolKindOf(step.name);
    chips.push({
      id: step.name,
      verb: kind.verb || step.name,
      target: step.label || "",
      iconSvg: toolIconSvg(kind.icon),
      args: step.args,
      state: step.ok === false ? "err" : "ok",
      output: step.output,
      diff: step.diff,
      diffSummary: step.diff ? diffSummaryOf(step.diff) : "",
      duration: typeof step.ms === "number" ? shortDuration(step.ms) : "",
      ...(isThink ? { kind: "think" } : {}),
    });
  }
  // 回读的每一轮默认已经是"跑完"的状态：整轮收起，别让旧会话一打开满屏块。
  // 回合状态（2026-12-07 §2.2）：服务端对异常收尾轮刻意产出 assistant text="" + steps
  // （撞工具回合上限 / 被停 / 崩在工具里）；这时正文段不存在（或为空）→ aborted。
  // 有正常正文的轮次 → done。
  // 2026-12-17：运行中的尾部半截用现有运行态 running（不收起，随步骤增长替换重画）；
  // 调用方显式给 phase（外部票结束后空正文步骤仍算 done）优先。
  const live = options.live === true;
  const phase = live
    ? "running"
    : options.phase === "done" || options.phase === "aborted" || options.phase === "running"
      ? options.phase
      : body && String(body.textContent || "").trim()
        ? "done"
        : "aborted";
  turn.phase = phase;
  groups[0]?.finish({ collapse: !live, phase });
  // 最终回答那段 body 移到 flow 末尾，保持"话在块后"的顺序；
  // 空正文段不再挪进来（异常收尾轮不挂空 body，2026-12-07 §2.6）。
  if (body && body.textContent.trim()) flow.append(body);
  // 刷新续看的 degraded 兜底要改「本轮还在跑」的折叠条状态（2026-12-07 P2）：
  // 把整轮状态挂在消息根上，live-turn 才能改 phase 后走正式的 syncFold，
  // 用户展开时不会被历史收尾态写回。只加一个内部引用，不改变渲染。
  root.__turnWork = turn;
  return flow;
}

export { createToolFlow, diffSummaryOf, isAgentMessageTool, toolFlowFromSteps };
