/**
 * 阶段 2.6 任务模板：前端纯函数（2026-12-20）。
 *
 * 不碰 DOM、不 import 浏览器 API，便于 node --test 直接测（web-task-template.test.mjs）。
 * 口径与后端 task-templates.ts 对齐：依赖只允许指向排在前面且已包含的步骤；不生成、
 * 不补写内容（不做模型润色 / 变量插值 / 通用 DAG）。
 */

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function charLength(value) {
  return [...value].length;
}

function clipChars(value, max) {
  const chars = [...value];
  return chars.length <= max ? value : chars.slice(0, max).join("");
}

function firstLineOf(text, max) {
  const line = String(text ?? "")
    .replace(/\r/g, "")
    .split("\n")
    .map((item) => item.trim())
    .find(Boolean);
  return line ? clipChars(line, max) : "";
}

function cleanStringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    const text = trimmed(entry);
    if (text) out.push(text);
  }
  return out;
}

/** 适用当前项目的模板：通用（projectId=null/空）+ 绑定当前项目。 */
export function applicableTemplates(templates, projectId) {
  const list = Array.isArray(templates) ? templates : [];
  const pid = trimmed(projectId);
  return list.filter((template) => {
    const bound = trimmed(template?.projectId);
    return !bound || (pid !== "" && bound === pid);
  });
}

/** 单步要求正文：instruction + 完成标准（非空）+ 预计写入范围（非空）。与后端同一口径。 */
export function assembleStepRequirement(step) {
  const lines = [trimmed(step?.instruction)];
  const doneWhen = trimmed(step?.doneWhen);
  if (doneWhen) lines.push("", `完成标准：${doneWhen}`);
  const writes = cleanStringList(step?.writes);
  if (writes.length > 0) lines.push("", `预计写入范围：${writes.join("、")}`);
  return lines.join("\n");
}

/**
 * 当前输入框文字 → 单步模板创建请求体（source=draft）。
 * 空文本返回 null；title/name 取首行截 40 字。
 */
export function templateDraftFromDraftRequirement(text, projectId = "") {
  const instruction = trimmed(text);
  if (!instruction) return null;
  const title = firstLineOf(instruction, 40) || "任务模板";
  const project = trimmed(projectId);
  return {
    name: title,
    description: "",
    ...(project ? { project } : {}),
    steps: [
      {
        ref: "a",
        title,
        instruction,
        doneWhen: "",
        writes: [],
        dependsOn: [],
      },
    ],
    source: "draft",
  };
}

function nodeTime(node) {
  const raw = node?.createdAt ?? node?.created_at;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/**
 * 一次成功编排（GET /agent/orchestration 视图 + 父票号）→ 模板创建请求体。
 * - 取父票下直接子票，按 createdAt 升序（缺失则保原顺序）；最多取前 5 步并给出提示；
 * - 每步 title = 子票 prompt 首行截 40 字、instruction = prompt trim；
 *   doneWhen / writes 留空（不编造既有票没有的结构化标准）；
 * - dependsOn 按子票原 ticketId 映射到前面步骤的 ref（未知 / 后向忽略）。
 * 没有可映射的子票返回 null。
 */
export function templateDraftFromOrchestration(view, rootId, options = {}) {
  const nodes = Array.isArray(view?.nodes) ? view.nodes.filter((node) => node && typeof node === "object") : [];
  const root = trimmed(rootId);
  if (!root) return null;
  const rootNode = nodes.find((node) => trimmed(node.ticketId) === root) || null;
  const children = nodes
    .filter((node) => trimmed(node.parentTicketId) === root && trimmed(node.ticketId) !== root)
    .map((node, index) => ({ node, index }))
    .sort((a, b) => {
      const ta = nodeTime(a.node);
      const tb = nodeTime(b.node);
      if (ta !== null && tb !== null && ta !== tb) return ta - tb;
      return a.index - b.index;
    })
    .map((entry) => entry.node);
  if (children.length === 0) return null;

  const total = children.length;
  const selected = children.slice(0, 5);
  const stepTicketToRef = new Map();
  const steps = [];
  selected.forEach((node, index) => {
    const ticketId = trimmed(node.ticketId);
    const ref = String.fromCharCode(97 + index);
    const instruction = trimmed(node.prompt);
    const title = firstLineOf(instruction, 40) || `步骤 ${index + 1}`;
    const dependsOn = [];
    if (Array.isArray(node.dependsOn)) {
      for (const dependency of node.dependsOn) {
        const depId = trimmed(dependency);
        const depRef = stepTicketToRef.get(depId);
        if (depRef && !dependsOn.includes(depRef)) dependsOn.push(depRef);
      }
    }
    stepTicketToRef.set(ticketId, ref);
    steps.push({
      ref,
      title,
      instruction: instruction || title,
      doneWhen: "",
      writes: [],
      dependsOn,
    });
  });

  const name = firstLineOf(rootNode?.prompt, 40) || "任务模板";
  const project = trimmed(options?.project);
  const body = {
    name,
    description: "",
    ...(project ? { project } : {}),
    steps,
    source: "orchestration",
  };
  if (total > 5) {
    body.truncated = true;
    body.totalSteps = total;
    body.warning = `这次编排有 ${total} 张子票，模板最多 5 步：只取了前 5 步，其余请在弹窗里手动取舍。`;
  }
  return body;
}

/**
 * 模板卡展示数据：只读步骤 + 依赖标签 + 生效执行器（draft override > 模板缺省 > 全局默认）。
 */
export function templateCardView(template, draftOverride = {}) {
  const steps = Array.isArray(template?.steps) ? template.steps : [];
  const titleById = new Map(
    steps
      .filter((step) => typeof step?.stepId === "string" && step.stepId)
      .map((step) => [step.stepId, trimmed(step.title) || "（未命名步骤）"]),
  );
  const override = draftOverride && typeof draftOverride === "object" ? draftOverride : {};
  const executor = trimmed(override.executor) || trimmed(template?.executor);
  const model = trimmed(override.model) || trimmed(template?.model);
  const providerId = trimmed(override.providerId) || trimmed(template?.providerId);
  return {
    templateId: trimmed(template?.templateId),
    name: trimmed(template?.name),
    description: trimmed(template?.description),
    projectId: template?.projectId ?? null,
    executor,
    effectiveExecutor: executor,
    model,
    providerId,
    steps: steps.map((step, index) => {
      const dependsOn = Array.isArray(step?.dependsOn)
        ? step.dependsOn.filter((item) => typeof item === "string" && item)
        : [];
      return {
        stepId: trimmed(step?.stepId),
        index: index + 1,
        title: trimmed(step?.title),
        instruction: trimmed(step?.instruction),
        doneWhen: trimmed(step?.doneWhen),
        writes: cleanStringList(step?.writes),
        dependsOn,
        dependencyLabels: dependsOn.map((stepId) => ({
          stepId,
          title: titleById.get(stepId) || stepId,
        })),
      };
    }),
  };
}

/**
 * 刷新恢复分派：单步 → prefill 输入框；多步 → 重画模板卡；无 / 空 / 非法 → clear。
 */
export function restoreTemplateDraftAction(template) {
  if (!template || typeof template !== "object") return { action: "clear" };
  const steps = Array.isArray(template.steps) ? template.steps : [];
  if (steps.length === 0) return { action: "clear" };
  if (steps.length === 1) {
    return {
      action: "prefill",
      requirement: assembleStepRequirement(steps[0]),
      template,
    };
  }
  return { action: "show-card", template };
}
