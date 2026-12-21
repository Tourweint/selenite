import { getPolicy } from "@lifediary/agent/agent/policy.ts";
import { attachmentsEnabled, editResendEnabled, fileAttachmentsEnabled, groupAttachmentsEnabled } from "@lifediary/core/attachments";
import { acceptanceInspectorEnabled, chatProjectLabelEnabled, chatKindTaskEnabled, taskExecutorPickerEnabled, flagCascadeEnabled, flagsUiEnabled, groupAvatarEnabled, milestonesEnabled, splitSuggestEnabled, taskTemplatesEnabled, retrospectiveEnabled } from "@lifediary/core/flags";
import { chatMapEnabled } from "@lifediary/agent/agent/chat-map.ts";
import { chatBranchEnabled } from "@lifediary/agent/agent/branch-copy.ts";

/**
 * 前端声明式显隐注册表的总闸（2026-11-25）：`PLUGIN_SURFACE_HIDE=false|0|off` 算关，缺省开。
 * 关着时前端不再按 `/agent/flags` 的 effectiveValue 收面（回到「关了照旧显示、点了才 404」）。
 */
export function pluginSurfacesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.PLUGIN_SURFACE_HIDE ?? "").trim().toLowerCase();
  return !(raw === "false" || raw === "0" || raw === "off");
}

/** policy 投影：档位 + 标签 + 能力开关（只读投影，不写 .data/policy.json）。 */
export function policyProjection() {
  return {
    ...getPolicy(),
    attachments: attachmentsEnabled(),
    fileAttachments: fileAttachmentsEnabled(),
    // 群头像 / 群附件（2026-12-07）：前端据此决定画不画群头像编辑与群加号。
    // groupAttachments 是 GROUP_ATTACHMENTS_ENABLED ∧ AGENT_ATTACHMENTS 的合取。
    groupAvatar: groupAvatarEnabled(),
    groupAttachments: groupAttachmentsEnabled(),
    editResend: editResendEnabled(),
    // 会话画板（2026-11-17）：前端据此决定会话顶栏要不要挂「会话地图」。
    chatMap: chatMapEnabled(),
    // 会话分叉（2026-11-17 批3b；2026-11-18 抠进插件清单）：前端据此决定回答脚注要不要挂「从这里分支」。
    chatBranch: chatBranchEnabled(),
    // 会话工作归属标签（2026-11-18）：前端据此决定输入框左下角要不要显示只读项目/工作区。
    chatProjectLabel: chatProjectLabelEnabled(),
    // 任务会话身份（2026-12-08）：false = 前端空白任务页回到借总管壳（服务端也不写 task）。
    chatKindTask: chatKindTaskEnabled(),
    // 新建任务选工人与模型（2026-12-08）：false = 不渲染执行器 chip、建单忽略 override。
    taskExecutorPicker: taskExecutorPickerEnabled(),
    // 阶段 2.7 自动拆解（2026-12-20）：false = 隐藏「拆解」chip、4 个建议端点 404。
    splitSuggest: splitSuggestEnabled(),
    // 阶段 2.6 任务模板（2026-12-20）：false = 隐藏模板 chip / 管理入口、6 个端点 404。
    taskTemplates: taskTemplatesEnabled(),
    // 阶段 4.3 复盘与改进（2026-12-20）：false = 隐藏复盘入口、7 个端点 404、触发 no-op。
    retrospective: retrospectiveEnabled(),
    // 阶段 4.1 目标与里程碑（2026-12-20）：false = 隐藏里程碑区、9 个新端点 404、不碰新表。
    milestones: milestonesEnabled(),
    // 阶段 2.3 验收检查（2026-12-20，默认关）：false = 不渲染「验收检查」卡 / 按钮、端点 404。
    acceptanceInspector: acceptanceInspectorEnabled(),
    // 前置连开 / 父项连带关的总闸（2026-11-25）：前端据此决定画不画「打开这些前置」/「确认关闭」。
    // AGENT_FLAGS_UI=false 时插件页整组不挂，这两个门也不该报 true（契约字段不能撒谎）。
    flagCascade: flagsUiEnabled() && flagCascadeEnabled(),
    // 界面显隐注册表总闸（2026-11-25）：前端据此决定收不收面。
    pluginSurfaces: flagsUiEnabled() && pluginSurfacesEnabled(),
    // 任务页统一链（2026-12-15 档 2）已固定；旧任务前端模块已删（档 4），
    // 回滚靠回退上一版发布，不再下发 `taskTranscriptUnified`（档 4 删除）。
  };
}
