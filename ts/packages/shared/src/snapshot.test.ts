import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AgentMessageSchema,
	ChatKindSchema,
	ChatLastErrorSchema,
	ChatMessageSchema,
	ChatRequestSchema,
	NewChatKindSchema,
	ChatTranscriptSchema,
	FinishReasonSchema,
	RoleSchema,
	StreamErrorCodeSchema,
	TranscriptMessageSchema,
	TranscriptStepSchema,
	RelayWelcomeSchema,
	RelayInvokeHeadersFrameSchema,
	RelayInvokeChunkFrameSchema,
	RelayInvokeEndFrameSchema,
	RelayInvokeAbortFrameSchema,
	FeedItemSchema,
	FeedKindSchema,
	FeedFeedbackSchema,
	FeedFeedbackActionSchema,
	FeedListResponseSchema,
	FeedFeedbackRequestSchema,
	FeedFeedbackResponseSchema,
	FeedReadResponseSchema,
	FeedInstructionRequestSchema,
	FeedInstructionResponseSchema,
	FeedRefreshRequestSchema,
	FeedRefreshResponseSchema,
	TicketBillSchema,
	TicketBillBriefSchema,
	ExecutionCheckSchema,
	SplitSuggestionSchema,
	SplitSuggestionItemSchema,
	SplitSuggestionItemInputSchema,
	SplitSuggestionStatusSchema,
	SplitSuggestionTicketResultSchema,
	SplitSuggestionResultSchema,
	CreateSplitSuggestionRequestSchema,
	CommitSplitSuggestionRequestSchema,
	SplitSuggestionResponseSchema,
	SplitSuggestionCommitResponseSchema,
	SplitSuggestionCancelResponseSchema,
	TaskTemplateSourceSchema,
	TaskTemplateStepInputSchema,
	TaskTemplateStepSchema,
	TaskTemplateSchema,
	CreateTaskTemplateRequestSchema,
	UpdateTaskTemplateRequestSchema,
	ApplyTaskTemplateRequestSchema,
	TaskTemplateResponseSchema,
	TaskTemplateListResponseSchema,
	TaskTemplateDeleteResponseSchema,
	TaskTemplateApplyTicketSchema,
	ApplyTaskTemplateResponseSchema,
	RetrospectiveTriggerKindSchema,
	RetrospectiveSubjectTypeSchema,
	RetrospectiveStatusSchema,
	RetrospectiveSuggestionKindSchema,
	RetrospectiveSuggestionStatusSchema,
	RetrospectiveNarrativeSchema,
	RetrospectiveSuggestionPayloadSchema,
	RetrospectiveSuggestionResultSchema,
	RetrospectiveSuggestionSchema,
	RetrospectiveSchema,
	CreateRetrospectiveRequestSchema,
	CreateRetrospectiveResponseSchema,
	RetrospectiveListResponseSchema,
	RetrospectiveResponseSchema,
	ConfirmRetrospectiveSuggestionRequestSchema,
	ConfirmRetrospectiveSuggestionResponseSchema,
	RejectRetrospectiveSuggestionResponseSchema,
	DismissRetrospectiveResponseSchema,
	MilestoneStatusSchema,
	MilestoneTicketRoleSchema,
	MilestoneChangeKindSchema,
	MilestoneChangeActorSchema,
	MilestoneTicketLinkSchema,
	MilestoneChangeSchema,
	MilestoneSchema,
	CreateMilestoneRequestSchema,
	UpdateMilestoneRequestSchema,
	MilestoneStatusActionSchema,
	MilestoneStatusActionRequestSchema,
	MilestoneTicketLinkRequestSchema,
	ReanchorMilestoneRequestSchema,
	createSseDecoder,
	encodeSseEvent,
	type ChatEvent,
} from "./index.ts";

/**
 * 契约快照：shared 是服务端与手机端共用的单文件契约，
 * 任何字段增删改都该在 review 里显形（接口文档 §7「文档滞后即 bug」）。
 *
 * 做法：自己写 shapeOf 按 zod 3.25 的 _def 抽「字段形状」（不是值），
 * 再序列化成 key 排序的确定性 JSON 跟内联快照比 —— 不引入新依赖、不落 .snap 文件。
 */

interface Def {
	typeName?: string;
	values?: readonly string[];
	shape?: () => Record<string, unknown>;
	type?: unknown;
	innerType?: unknown;
	/** ZodUnion / ZodDiscriminatedUnion 的成员 */
	options?: readonly unknown[];
	/** ZodRecord 的值类型 */
	valueType?: unknown;
	/** ZodLiteral 的字面值 */
	value?: unknown;
}

function shapeOf(schema: unknown): unknown {
	const def = (schema as { _def: Def })._def;
	switch (def.typeName) {
		case "ZodObject": {
			const shape = def.shape!();
			const fields: Record<string, unknown> = {};
			// 字段名排序：序列化结果跨平台稳定。
			for (const key of Object.keys(shape).sort()) fields[key] = shapeOf(shape[key]);
			return { kind: "object", fields };
		}
		case "ZodEnum":
			return { kind: "enum", values: [...(def.values ?? [])] };
		case "ZodString":
			return { kind: "string" };
		case "ZodNumber":
			return { kind: "number" };
		case "ZodBoolean":
			return { kind: "boolean" };
		case "ZodLiteral":
			return { kind: "literal", value: def.value };
		case "ZodArray":
			return { kind: "array", of: shapeOf(def.type) };
		case "ZodRecord":
			return { kind: "record", of: shapeOf(def.valueType) };
		case "ZodOptional":
			return { kind: "optional", of: shapeOf(def.innerType) };
		case "ZodDefault":
			return { kind: "default", of: shapeOf(def.innerType) };
		case "ZodNullable":
			return { kind: "nullable", of: shapeOf(def.innerType) };
		case "ZodUnion":
		case "ZodDiscriminatedUnion":
			return { kind: "union", of: (def.options ?? []).map(shapeOf) };
		default:
			// 未知类型以原始 typeName 顶上来：将来 schema 换了种类，快照立刻显形。
			return { kind: def.typeName ?? "unknown" };
	}
}

/** key 排序的确定性序列化：跨平台 / 跨 zod 小版本稳定。 */
function canonical(value: unknown): string {
	if (value === undefined) return "undefined";
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const obj = value as Record<string, unknown>;
		return `{${Object.keys(obj)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

const SCHEMAS = {
	AgentMessageSchema,
	ChatRequestSchema,
	ChatMessageSchema,
	TranscriptMessageSchema,
	TranscriptStepSchema,
	ChatTranscriptSchema,
	ChatLastErrorSchema,
	StreamErrorCodeSchema,
	RoleSchema,
	FinishReasonSchema,
	RelayWelcomeSchema,
	RelayInvokeHeadersFrameSchema,
	RelayInvokeChunkFrameSchema,
	RelayInvokeEndFrameSchema,
	RelayInvokeAbortFrameSchema,
	FeedItemSchema,
	FeedKindSchema,
	FeedFeedbackSchema,
	FeedFeedbackActionSchema,
	FeedListResponseSchema,
	FeedFeedbackRequestSchema,
	FeedFeedbackResponseSchema,
	FeedReadResponseSchema,
	FeedInstructionRequestSchema,
	FeedInstructionResponseSchema,
	FeedRefreshRequestSchema,
	FeedRefreshResponseSchema,
	TicketBillSchema,
	TicketBillBriefSchema,
	SplitSuggestionSchema,
	SplitSuggestionItemSchema,
	SplitSuggestionItemInputSchema,
	SplitSuggestionStatusSchema,
	SplitSuggestionTicketResultSchema,
	SplitSuggestionResultSchema,
	CreateSplitSuggestionRequestSchema,
	CommitSplitSuggestionRequestSchema,
	SplitSuggestionResponseSchema,
	SplitSuggestionCommitResponseSchema,
	SplitSuggestionCancelResponseSchema,
	TaskTemplateSourceSchema,
	TaskTemplateStepInputSchema,
	TaskTemplateStepSchema,
	TaskTemplateSchema,
	CreateTaskTemplateRequestSchema,
	UpdateTaskTemplateRequestSchema,
	ApplyTaskTemplateRequestSchema,
	TaskTemplateResponseSchema,
	TaskTemplateListResponseSchema,
	TaskTemplateDeleteResponseSchema,
	TaskTemplateApplyTicketSchema,
	ApplyTaskTemplateResponseSchema,
	RetrospectiveTriggerKindSchema,
	RetrospectiveSubjectTypeSchema,
	RetrospectiveStatusSchema,
	RetrospectiveSuggestionKindSchema,
	RetrospectiveSuggestionStatusSchema,
	RetrospectiveNarrativeSchema,
	RetrospectiveSuggestionPayloadSchema,
	RetrospectiveSuggestionResultSchema,
	RetrospectiveSuggestionSchema,
	RetrospectiveSchema,
	CreateRetrospectiveRequestSchema,
	CreateRetrospectiveResponseSchema,
	RetrospectiveListResponseSchema,
	RetrospectiveResponseSchema,
	ConfirmRetrospectiveSuggestionRequestSchema,
	ConfirmRetrospectiveSuggestionResponseSchema,
	RejectRetrospectiveSuggestionResponseSchema,
	DismissRetrospectiveResponseSchema,
	MilestoneStatusSchema,
	MilestoneTicketRoleSchema,
	MilestoneChangeKindSchema,
	MilestoneChangeActorSchema,
	MilestoneTicketLinkSchema,
	MilestoneChangeSchema,
	MilestoneSchema,
	CreateMilestoneRequestSchema,
	UpdateMilestoneRequestSchema,
	MilestoneStatusActionSchema,
	MilestoneStatusActionRequestSchema,
	MilestoneTicketLinkRequestSchema,
	ReanchorMilestoneRequestSchema,
};

/** 步骤形状被两处引用（TranscriptStep / messages[].steps），抽出来免得改一处漏一处。 */
const STEP_SHAPE = {
	kind: "object",
	fields: {
		args: { kind: "optional", of: { kind: "string" } },
		diff: { kind: "optional", of: { kind: "string" } },
		// 「说」步渲染档（2026-11-10 批 32）：md = output 按正文渲染，缺省 = 工具输出 pre
		format: { kind: "optional", of: { kind: "literal", value: "md" } },
		label: { kind: "optional", of: { kind: "string" } },
		ms: { kind: "optional", of: { kind: "number" } },
		name: { kind: "string" },
		ok: { kind: "boolean" },
		output: { kind: "optional", of: { kind: "string" } },
	},
};

/** 上行内容分段（2026-11-08 扫尾批 4a）：text | image，形状对齐 pi-ai；
 *  2026-11-13 附件走路径增加 file（只带路径，不带内容）。 */
const PART_SHAPE = {
	kind: "union",
	of: [
		{
			kind: "object",
			fields: {
				text: { kind: "string" },
				type: { kind: "literal", value: "text" },
			},
		},
		{
			kind: "object",
			fields: {
				data: { kind: "string" },
				mimeType: { kind: "string" },
				type: { kind: "literal", value: "image" },
			},
		},
		{
			kind: "object",
			fields: {
				bytes: { kind: "optional", of: { kind: "number" } },
				mimeType: { kind: "optional", of: { kind: "string" } },
				name: { kind: "string" },
				path: { kind: "string" },
				type: { kind: "literal", value: "file" },
			},
		},
	],
};

/** content 的 union：老客户端纯字符串 / 新客户端分段数组。 */
const CONTENT_SHAPE = {
	kind: "union",
	of: [{ kind: "string" }, { kind: "array", of: PART_SHAPE }],
};

/** 2026-12-08 双向消息：Agent 消息的一方 / 消息本体（TranscriptMessage.agent 引用）。 */
const AGENT_PARTY_SHAPE = {
	kind: "object",
	fields: {
		kind: { kind: "enum", values: ["human", "chief", "partner", "worker", "system"] },
		id: { kind: "string" },
		name: { kind: "string" },
		domain: { kind: "optional", of: { kind: "string" } },
	},
};

const AGENT_MESSAGE_SHAPE = {
	kind: "object",
	fields: {
		messageId: { kind: "string" },
		threadId: { kind: "string" },
		from: AGENT_PARTY_SHAPE,
		to: AGENT_PARTY_SHAPE,
		messageKind: {
			kind: "enum",
			values: ["request", "reply", "progress", "question", "answer", "report", "notice"],
		},
		body: { kind: "string" },
		status: { kind: "enum", values: ["queued", "delivered", "failed"] },
		createdAt: { kind: "string" },
		legacy: { kind: "optional", of: { kind: "boolean" } },
	},
};

/** 回读消息形状被 TranscriptMessage / ChatTranscript.messages 两处引用。 */
const MESSAGE_SHAPE = {
	kind: "object",
	fields: {
		at: { kind: "number" },
		// 2026-11-08 4a：可寻址 messageId（uuid 形状，不是内部条目 id）+ 用户消息图片
		id: { kind: "optional", of: { kind: "string" } },
		images: {
			kind: "optional",
			of: {
				kind: "array",
				of: {
					kind: "object",
					fields: { data: { kind: "string" }, mimeType: { kind: "string" } },
				},
			},
		},
		// 2026-11-13 附件走路径：用户消息带的文件（只有路径，没有内容）
		files: {
			kind: "optional",
			of: {
				kind: "array",
				of: {
					kind: "object",
					fields: {
						bytes: { kind: "optional", of: { kind: "number" } },
						mimeType: { kind: "optional", of: { kind: "string" } },
						name: { kind: "string" },
						path: { kind: "string" },
					},
				},
			},
		},
		role: { kind: "enum", values: ["user", "assistant"] },
		steps: { kind: "optional", of: { kind: "array", of: STEP_SHAPE } },
		text: { kind: "string" },
		// 2026-11-15 作者标记：非主人来源的 user 消息带作者（结构与正文分离）
		author: {
			kind: "optional",
			of: {
				kind: "object",
				fields: {
					kind: { kind: "enum", values: ["partner", "chief", "worker"] },
					id: { kind: "string" },
					name: { kind: "string" },
					domain: { kind: "optional", of: { kind: "string" } },
					hop: { kind: "optional", of: { kind: "number" } },
				},
			},
		},
		// 2026-12-08 双向消息：入站/出站都带 agent 信封（纯增量）
		agent: { kind: "optional", of: AGENT_MESSAGE_SHAPE },
		workMs: { kind: "optional", of: { kind: "number" } },
		// 2026-11-17 消息时刻：assistant 的收尾时间（at 是请求开始）
		endedAt: { kind: "optional", of: { kind: "number" } },
	},
};

/** 个人动态（2026-12-17 E-2）：卡片与四个端点的契约形状。 */
const FEED_KIND_SHAPE = { kind: "enum", values: ["memory", "conversation", "agent", "news", "personal"] };
const FEED_FEEDBACK_SHAPE = { kind: "enum", values: ["like", "dislike"] };
const FEED_FEEDBACK_ACTION_SHAPE = { kind: "enum", values: ["like", "dislike", "clear"] };
const FEED_ITEM_SHAPE = {
	kind: "object",
	fields: {
		category: { kind: "nullable", of: { kind: "string" } },
		createdAt: { kind: "string" },
		feedback: { kind: "nullable", of: FEED_FEEDBACK_SHAPE },
		generator: { kind: "enum", values: ["llm", "local", "agent"] },
		id: { kind: "string" },
		kind: FEED_KIND_SHAPE,
		link: { kind: "nullable", of: { kind: "string" } },
		publishedAt: { kind: "string" },
		read: { kind: "boolean" },
		reason: { kind: "string" },
		sourceName: { kind: "nullable", of: { kind: "string" } },
		sourceRef: { kind: "nullable", of: { kind: "string" } },
		summary: { kind: "string" },
		tags: { kind: "array", of: { kind: "string" } },
		title: { kind: "string" },
	},
};

/** 阶段 4.2 可执行验收（2026-12-20）：检查定义形状（assert | cmd 联合）。 */
const EXECUTION_CHECK_SHAPE = {
	kind: "union",
	of: [
		{
			kind: "object",
			fields: {
				key: { kind: "string" },
				kind: { kind: "literal", value: "assert" },
				op: {
					kind: "enum",
					values: ["path_exists", "file_nonempty", "report_artifacts_exist"],
				},
				path: { kind: "optional", of: { kind: "string" } },
			},
		},
		{
			kind: "object",
			fields: {
				argv: { kind: "array", of: { kind: "string" } },
				cwd: { kind: "optional", of: { kind: "string" } },
				key: { kind: "string" },
				kind: { kind: "literal", value: "cmd" },
				timeoutMs: { kind: "optional", of: { kind: "number" } },
			},
		},
	],
};

/** 阶段 2.7 自动拆解（2026-12-20）：建议 / 提交 / 响应形状。 */
const SPLIT_SUGGESTION_ITEM_SHAPE = {

	kind: "object",
	fields: {
		draftId: { kind: "string" },
		title: { kind: "string" },
		instruction: { kind: "string" },
		doneWhen: { kind: "string" },
		writes: { kind: "array", of: { kind: "string" } },
		dependsOn: { kind: "array", of: { kind: "string" } },
		checks: { kind: "optional", of: { kind: "array", of: EXECUTION_CHECK_SHAPE } },
	},
};
const SPLIT_SUGGESTION_ITEM_INPUT_SHAPE = {

	kind: "object",
	fields: {
		draftId: { kind: "string" },
		title: { kind: "string" },
		instruction: { kind: "string" },
		doneWhen: { kind: "string" },
		writes: { kind: "optional", of: { kind: "array", of: { kind: "string" } } },
		dependsOn: { kind: "optional", of: { kind: "array", of: { kind: "string" } } },
		checks: { kind: "optional", of: { kind: "array", of: EXECUTION_CHECK_SHAPE } },
	},
};
const SPLIT_SUGGESTION_TICKET_SHAPE = {

	kind: "object",
	fields: {
		draftId: { kind: "string" },
		ticketId: { kind: "string" },
		parentTicketId: { kind: "nullable", of: { kind: "string" } },
		dependsOn: { kind: "array", of: { kind: "string" } },
	},
};
const SPLIT_SUGGESTION_RESULT_SHAPE = {

	kind: "object",
	fields: {
		parentTicketId: { kind: "nullable", of: { kind: "string" } },
		tickets: { kind: "array", of: SPLIT_SUGGESTION_TICKET_SHAPE },
	},
};
const SPLIT_SUGGESTION_SHAPE = {

	kind: "object",
	fields: {
		suggestionId: { kind: "string" },
		status: {
			kind: "enum",
			values: ["pending", "committed", "canceled", "expired", "failed"],
		},
		requirement: { kind: "string" },
		projectId: { kind: "nullable", of: { kind: "string" } },
		items: { kind: "array", of: SPLIT_SUGGESTION_ITEM_SHAPE },
		risks: { kind: "array", of: { kind: "string" } },
		estimatedConcurrency: { kind: "number" },
		createdAt: { kind: "number" },
		expiresAt: { kind: "number" },
		committedAt: { kind: "nullable", of: { kind: "number" } },
		result: { kind: "nullable", of: SPLIT_SUGGESTION_RESULT_SHAPE },
		error: { kind: "nullable", of: { kind: "string" } },
	},
};


const TASK_TEMPLATE_STEP_INPUT_SHAPE = {
	kind: "object",
	fields: {
		ref: { kind: "string" },
		title: { kind: "string" },
		instruction: { kind: "string" },
		doneWhen: { kind: "optional", of: { kind: "string" } },
		writes: { kind: "optional", of: { kind: "array", of: { kind: "string" } } },
		dependsOn: { kind: "optional", of: { kind: "array", of: { kind: "string" } } },
		checks: { kind: "optional", of: { kind: "array", of: EXECUTION_CHECK_SHAPE } },
	},
};
const TASK_TEMPLATE_STEP_SHAPE = {
	kind: "object",
	fields: {
		stepId: { kind: "string" },
		title: { kind: "string" },
		instruction: { kind: "string" },
		doneWhen: { kind: "string" },
		writes: { kind: "array", of: { kind: "string" } },
		dependsOn: { kind: "array", of: { kind: "string" } },
		checks: { kind: "optional", of: { kind: "array", of: EXECUTION_CHECK_SHAPE } },
	},
};
const TASK_TEMPLATE_SHAPE = {
	kind: "object",
	fields: {
		templateId: { kind: "string" },
		name: { kind: "string" },
		description: { kind: "string" },
		projectId: { kind: "nullable", of: { kind: "string" } },
		executor: { kind: "optional", of: { kind: "string" } },
		model: { kind: "optional", of: { kind: "string" } },
		providerId: { kind: "optional", of: { kind: "string" } },
		steps: { kind: "array", of: TASK_TEMPLATE_STEP_SHAPE },
		source: {
			kind: "enum",
			values: ["manual", "draft", "orchestration", "suggestion", "retrospective"],
		},
		createdAt: { kind: "number" },
		updatedAt: { kind: "number" },
	},
};
const TASK_TEMPLATE_APPLY_TICKET_SHAPE = {
	kind: "object",
	fields: {
		stepId: { kind: "string" },
		ticketId: { kind: "string" },
		parentTicketId: { kind: "nullable", of: { kind: "string" } },
		dependsOn: { kind: "array", of: { kind: "string" } },
	},
};

const CREATE_TASK_TEMPLATE_REQUEST_SHAPE = {
	kind: "object",
	fields: {
		name: { kind: "string" },
		description: { kind: "optional", of: { kind: "string" } },
		project: { kind: "optional", of: { kind: "string" } },
		executor: { kind: "optional", of: { kind: "string" } },
		model: { kind: "optional", of: { kind: "string" } },
		providerId: { kind: "optional", of: { kind: "string" } },
		steps: { kind: "array", of: TASK_TEMPLATE_STEP_INPUT_SHAPE },
		source: {
			kind: "optional",
			of: {
				kind: "enum",
				values: ["manual", "draft", "orchestration", "suggestion", "retrospective"],
			},
		},
	},
};
const RETRO_NARRATIVE_SHAPE = {
	kind: "object",
	fields: {
		did: { kind: "string" },
		worked: { kind: "array", of: { kind: "string" } },
		failed: { kind: "array", of: { kind: "string" } },
		lessons: { kind: "array", of: { kind: "string" } },
	},
};
const RETRO_RESULT_SHAPE = {
	kind: "union",
	of: [
		{ kind: "object", fields: { type: { kind: "literal", value: "memory" }, recordId: { kind: "string" } } },
		{ kind: "object", fields: { type: { kind: "literal", value: "skill" }, name: { kind: "string" } } },
		{ kind: "object", fields: { type: { kind: "literal", value: "task_template" }, templateId: { kind: "string" } } },
	],
};
const RETRO_PAYLOAD_SHAPE = {
	kind: "union",
	of: [
		{
			kind: "object",
			fields: {
				kind: { kind: "literal", value: "memory_preference" },
				content: { kind: "string" },
				reason: { kind: "optional", of: { kind: "string" } },
			},
		},
		{
			kind: "object",
			fields: {
				kind: { kind: "literal", value: "memory_contract" },
				sourceMemoryId: { kind: "string" },
				reason: { kind: "optional", of: { kind: "string" } },
			},
		},
		{
			kind: "object",
			fields: {
				kind: { kind: "literal", value: "skill" },
				name: { kind: "string" },
				summary: { kind: "string" },
				content: { kind: "string" },
			},
		},
		{
			kind: "object",
			fields: {
				kind: { kind: "literal", value: "task_template" },
				template: CREATE_TASK_TEMPLATE_REQUEST_SHAPE,
			},
		},
	],
};
const RETRO_SUGGESTION_SHAPE = {
	kind: "object",
	fields: {
		suggestionId: { kind: "string" },
		kind: {
			kind: "enum",
			values: ["memory_preference", "memory_contract", "skill", "task_template"],
		},
		status: {
			kind: "enum",
			values: ["pending", "confirmed", "rejected", "stale"],
		},
		payload: RETRO_PAYLOAD_SHAPE,
		createdAt: { kind: "number" },
		decidedAt: { kind: "nullable", of: { kind: "number" } },
		result: { kind: "nullable", of: RETRO_RESULT_SHAPE },
	},
};
const MILESTONE_LINK_SHAPE = {
	kind: "object",
	fields: {
		linkId: { kind: "string" },
		ticketId: { kind: "nullable", of: { kind: "string" } },
		groupId: { kind: "nullable", of: { kind: "string" } },
		role: { kind: "enum", values: ["root", "member", "group"] },
		linkSource: { kind: "enum", values: ["manual", "suggested_confirmed"] },
		available: { kind: "boolean" },
		createdAt: { kind: "number" },
	},
};
const MILESTONE_CHANGE_SHAPE = {
	kind: "object",
	fields: {
		changeId: { kind: "string" },
		milestoneId: { kind: "string" },
		changeKind: {
			kind: "enum",
			values: [
				"created",
				"updated",
				"reordered",
				"status_changed",
				"ticket_linked",
				"ticket_unlinked",
				"archived",
				"reopened",
				"goal_reanchored",
			],
		},
		actorKind: { kind: "enum", values: ["user", "system", "confirmed_suggestion"] },
		source: { kind: "enum", values: ["api", "goal_mode", "suggestion"] },
		before: { kind: "nullable", of: { kind: "record", of: { kind: "ZodUnknown" } } },
		after: { kind: "nullable", of: { kind: "record", of: { kind: "ZodUnknown" } } },
		reason: { kind: "nullable", of: { kind: "string" } },
		createdAt: { kind: "number" },
	},
};
const MILESTONE_SHAPE = {
	kind: "object",
	fields: {
		milestoneId: { kind: "string" },
		partnerId: { kind: "string" },
		title: { kind: "string" },
		description: { kind: "string" },
		status: { kind: "enum", values: ["planned", "active", "paused", "done", "archived"] },
		sortOrder: { kind: "number" },
		projectId: { kind: "nullable", of: { kind: "string" } },
		goalStale: { kind: "boolean" },
		checks: { kind: "optional", of: { kind: "array", of: EXECUTION_CHECK_SHAPE } },
		linkedTickets: { kind: "array", of: MILESTONE_LINK_SHAPE },
		createdAt: { kind: "number" },
		updatedAt: { kind: "number" },
		completedAt: { kind: "nullable", of: { kind: "number" } },
	},
};
const CREATE_MILESTONE_REQUEST_SHAPE = {
	kind: "object",
	fields: {
		title: { kind: "string" },
		description: { kind: "optional", of: { kind: "string" } },
		project: { kind: "optional", of: { kind: "string" } },
		sortOrder: { kind: "optional", of: { kind: "number" } },
		checks: { kind: "optional", of: { kind: "array", of: EXECUTION_CHECK_SHAPE } },
	},
};
const RETRO_SHAPE = {
	kind: "object",
	fields: {
		retrospectiveId: { kind: "string" },
		triggerKind: {
			kind: "enum",
			values: ["milestone_end", "parent_summary_end", "periodic", "manual"],
		},
		subjectType: { kind: "enum", values: ["milestone", "ticket_group", "period"] },
		subjectId: { kind: "string" },
		projectId: { kind: "nullable", of: { kind: "string" } },
		windowStart: { kind: "nullable", of: { kind: "number" } },
		windowEnd: { kind: "nullable", of: { kind: "number" } },
		status: { kind: "enum", values: ["generating", "ready", "dismissed", "failed"] },
		errorCode: { kind: "nullable", of: { kind: "string" } },
		narrative: { kind: "nullable", of: RETRO_NARRATIVE_SHAPE },
		suggestions: { kind: "array", of: RETRO_SUGGESTION_SHAPE },
		createdAt: { kind: "number" },
		updatedAt: { kind: "number" },
	},
};

/** 内联快照：形状改动在 diff 里一目了然，不另起 .snap 文件。 */
const EXPECTED: Record<string, unknown> = {
	AgentMessageSchema: AGENT_MESSAGE_SHAPE,
	TranscriptStepSchema: STEP_SHAPE,
	// 2026-12-08 错误持久化：lastError 与 SSE error.code 共用这一份枚举
	StreamErrorCodeSchema: {
		kind: "enum",
		values: [
			"rate_limited",
			"auth",
			"timeout",
			"network",
			"context_overflow",
			"model_error",
			"storage_conflict",
			"unknown",
		],
	},
	ChatLastErrorSchema: {
		kind: "object",
		fields: {
			at: { kind: "number" },
			code: { kind: "optional", of: { kind: "enum", values: [
				"rate_limited",
				"auth",
				"timeout",
				"network",
				"context_overflow",
				"model_error",
				"storage_conflict",
				"unknown",
			] } },
			detail: { kind: "optional", of: { kind: "string" } },
			message: { kind: "string" },
		},
	},
	RoleSchema: { kind: "enum", values: ["system", "user", "assistant"] },
	FinishReasonSchema: { kind: "enum", values: ["stop", "length", "aborted", "error"] },
	ChatMessageSchema: {
		kind: "object",
		fields: {
			content: CONTENT_SHAPE,
			role: { kind: "enum", values: ["system", "user", "assistant"] },
		},
	},
	TranscriptMessageSchema: MESSAGE_SHAPE,
	ChatTranscriptSchema: {
		kind: "object",
		fields: {
			conversationId: { kind: "string" },
			messages: { kind: "array", of: MESSAGE_SHAPE },
			// 2026-11-13 历史分页（可选，只有分页请求才带）
			hasMore: { kind: "optional", of: { kind: "boolean" } },
			nextBefore: { kind: "optional", of: { kind: "string" } },
			// 2026-12-15 档 1：任务会话目标卡（可选，无计划不出现）
			taskPlan: { kind: "optional", of: { kind: "object", fields: {
				steps: { kind: "array", of: { kind: "object", fields: {
					status: { kind: "enum", values: ["todo", "doing", "done"] },
					text: { kind: "string" },
				} } },
			} } },
			// 2026-12-08 错误持久化（可选，刷新后恢复同一张错误卡）
			lastError: { kind: "optional", of: { kind: "object", fields: {
				at: { kind: "number" },
				code: { kind: "optional", of: { kind: "enum", values: [
					"rate_limited",
					"auth",
					"timeout",
					"network",
					"context_overflow",
					"model_error",
					"storage_conflict",
					"unknown",
				] } },
				detail: { kind: "optional", of: { kind: "string" } },
				message: { kind: "string" },
			} } },
		},
	},
	ChatRequestSchema: {
		kind: "object",
		fields: {
			// 2026-11-06 侧栏调整 B2：新会话种类（续话带不匹配值 → 400）
			chatKind: { kind: "optional", of: { kind: "enum", values: ["chief", "worker"] } },
			conversationId: { kind: "optional", of: { kind: "string" } },
			// 2026-11-17 新建 worker 会话直接指定工作目录（纯增量）
			dirPath: { kind: "optional", of: { kind: "string" } },
			messages: {
				kind: "array",
				of: {
					kind: "object",
					fields: {
						content: CONTENT_SHAPE,
						role: { kind: "enum", values: ["system", "user", "assistant"] },
					},
				},
			},
			requestId: { kind: "optional", of: { kind: "string" } },
			// 2026-11-07 消息即引导：忙时投递方式（steer 插进当前轮 / followUp 排队）
			whenBusy: { kind: "optional", of: { kind: "enum", values: ["steer", "followUp"] } },
			// 2026-11-19 会话级模型切换：新建会话可带一次模型选择（纯增量）
			model: {
				kind: "optional",
				of: {
					kind: "object",
					fields: {
						modelId: { kind: "string" },
						providerId: { kind: "string" },
						thinking: {
							kind: "optional",
							of: { kind: "enum", values: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
						},
					},
				},
			},
			// 2026-11-21 新会话初始思考档（纯增量）：拨盘 > model.thinking > 全局默认档 > off
			thinking: {
				kind: "optional",
				of: { kind: "enum", values: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
			},
		},
	},
	// 2026-12-11 中继流式转发：welcome 能力宣告 + 四个增量帧。
	RelayWelcomeSchema: {
		kind: "object",
		fields: {
			capabilities: { kind: "optional", of: { kind: "array", of: { kind: "string" } } },
			deviceId: { kind: "string" },
			devices: {
				kind: "array",
				of: {
					kind: "object",
					fields: {
						capabilities: { kind: "default", of: { kind: "array", of: { kind: "string" } } },
						description: { kind: "optional", of: { kind: "string" } },
						id: { kind: "string" },
						isHome: { kind: "optional", of: { kind: "boolean" } },
						lastSeenAt: { kind: "optional", of: { kind: "number" } },
						name: { kind: "string" },
						online: { kind: "boolean" },
						platform: { kind: "string" },
					},
				},
			},
			kind: { kind: "literal", value: "welcome" },
		},
	},
	RelayInvokeHeadersFrameSchema: {
		kind: "object",
		fields: {
			id: { kind: "string" },
			kind: { kind: "literal", value: "invoke_headers" },
			payload: {
				kind: "object",
				fields: {
					headers: { kind: "record", of: { kind: "string" } },
					status: { kind: "number" },
				},
			},
		},
	},
	RelayInvokeChunkFrameSchema: {
		kind: "object",
		fields: {
			id: { kind: "string" },
			kind: { kind: "literal", value: "invoke_chunk" },
			payload: { kind: "object", fields: { data: { kind: "string" } } },
		},
	},
	RelayInvokeEndFrameSchema: {
		kind: "object",
		fields: {
			id: { kind: "string" },
			kind: { kind: "literal", value: "invoke_end" },
			payload: { kind: "object", fields: {} },
		},
	},

	// 2026-12-20 任务账单：未知=null 的契约形状（加/删字段必须过 review）
	TicketBillBriefSchema: {
		kind: "object",
		fields: {
			calls: { kind: "nullable", of: { kind: "number" } },
			elapsedMs: { kind: "nullable", of: { kind: "number" } },
			partial: { kind: "boolean" },
			tokens: { kind: "nullable", of: { kind: "number" } },
		},
	},
	TicketBillSchema: {
		kind: "object",
		fields: {
			elapsed: {
				kind: "object",
				fields: {
					activeMs: { kind: "nullable", of: { kind: "number" } },
					attempts: { kind: "number" },
					elapsedMs: { kind: "nullable", of: { kind: "number" } },
					queueMs: { kind: "nullable", of: { kind: "number" } },
				},
			},
			generatedAt: { kind: "string" },
			partial: { kind: "boolean" },
			sources: {
				kind: "object",
				fields: {
					elapsed: { kind: "enum", values: ["recorded", "estimated"] },
					tokens: { kind: "enum", values: ["recorded", "unrecorded"] },
					tools: { kind: "enum", values: ["recorded", "backfilled", "unrecorded"] },
				},
			},
			stuck: {
				kind: "object",
				fields: {
					blockedReason: { kind: "nullable", of: { kind: "string" } },
					error: { kind: "nullable", of: { kind: "string" } },
					failure: {
						kind: "nullable",
						of: {
							kind: "object",
							fields: {
								attempt: { kind: "number" },
								failureClass: { kind: "string" },
								taskSeq: { kind: "number" },
								taskSlug: { kind: "string" },
							},
						},
					},
					lastAction: { kind: "nullable", of: { kind: "string" } },
					lastHeartbeat: { kind: "nullable", of: { kind: "string" } },
					runState: {
						kind: "enum",
						values: ["queued", "running", "waiting", "stopped", "failed"],
					},
					status: { kind: "string" },
					waitingFor: {
						kind: "enum",
						values: [
							"worker",
							"user",
							"dependencies",
							"queue",
							"budget",
							"file_lease",
							"next_step",
							"none",
							"unknown",
						],
					},
					waitingOn: { kind: "nullable", of: { kind: "string" } },
				},
			},
			ticketId: { kind: "string" },
			tokens: {
				kind: "nullable",
				of: {
					kind: "object",
					fields: {
						cacheRead: { kind: "number" },
						cacheWrite: { kind: "number" },
						input: { kind: "number" },
						output: { kind: "number" },
						total: { kind: "number" },
					},
				},
			},
			tools: {
				kind: "object",
				fields: {
					calls: { kind: "nullable", of: { kind: "number" } },
					errors: { kind: "nullable", of: { kind: "number" } },
					source: { kind: "enum", values: ["recorded", "backfilled", "unrecorded"] },
				},
			},
		},
	},
	RelayInvokeAbortFrameSchema: {
		kind: "object",
		fields: {
			id: { kind: "string" },
			kind: { kind: "literal", value: "invoke_abort" },
			payload: {
				kind: "object",
				fields: { message: { kind: "optional", of: { kind: "string" } } },
			},
		},
	},
	FeedKindSchema: FEED_KIND_SHAPE,
	FeedFeedbackSchema: FEED_FEEDBACK_SHAPE,
	FeedFeedbackActionSchema: FEED_FEEDBACK_ACTION_SHAPE,
	FeedItemSchema: FEED_ITEM_SHAPE,
	FeedListResponseSchema: {
		kind: "object",
		fields: {
			hasMore: { kind: "boolean" },
			items: { kind: "array", of: FEED_ITEM_SHAPE },
			nextCursor: { kind: "nullable", of: { kind: "string" } },
			ok: { kind: "literal", value: true },
			total: { kind: "number" },
		},
	},
	FeedFeedbackRequestSchema: {
		kind: "object",
		fields: { action: FEED_FEEDBACK_ACTION_SHAPE },
	},
	FeedFeedbackResponseSchema: {
		kind: "object",
		fields: {
			feedback: { kind: "nullable", of: FEED_FEEDBACK_SHAPE },
			id: { kind: "string" },
			ok: { kind: "literal", value: true },
			updatedAt: { kind: "string" },
		},
	},
	FeedReadResponseSchema: {
		kind: "object",
		fields: {
			id: { kind: "string" },
			ok: { kind: "literal", value: true },
			read: { kind: "literal", value: true },
			readAt: { kind: "string" },
		},
	},
	FeedInstructionRequestSchema: {
		kind: "object",
		fields: { instruction: { kind: "string" } },
	},
	FeedInstructionResponseSchema: {
		kind: "object",
		fields: {
			instruction: { kind: "string" },
			ok: { kind: "literal", value: true },
			updatedAt: { kind: "nullable", of: { kind: "string" } },
		},
	},
	FeedRefreshRequestSchema: {
		kind: "object",
		fields: { force: { kind: "optional", of: { kind: "boolean" } } },
	},
	FeedRefreshResponseSchema: {
		kind: "object",
		fields: {
			added: { kind: "number" },
			at: { kind: "string" },
			generatedBy: { kind: "enum", values: ["llm", "local", "mixed", "throttled"] },
			ok: { kind: "literal", value: true },
			skipped: { kind: "number" },
			throttled: { kind: "optional", of: { kind: "boolean" } },
			total: { kind: "number" },
		},
	},
	// 2026-12-20 阶段 2.7 自动拆解：建议 / 提交 / 响应契约
	SplitSuggestionItemSchema: SPLIT_SUGGESTION_ITEM_SHAPE,
	SplitSuggestionItemInputSchema: SPLIT_SUGGESTION_ITEM_INPUT_SHAPE,
	SplitSuggestionStatusSchema: {
		kind: "enum",
		values: ["pending", "committed", "canceled", "expired", "failed"],
	},
	SplitSuggestionTicketResultSchema: SPLIT_SUGGESTION_TICKET_SHAPE,
	SplitSuggestionResultSchema: SPLIT_SUGGESTION_RESULT_SHAPE,
	ExecutionCheckSchema: EXECUTION_CHECK_SHAPE,
	SplitSuggestionSchema: SPLIT_SUGGESTION_SHAPE,
	CreateSplitSuggestionRequestSchema: {
		kind: "object",
		fields: {
			requirement: { kind: "string" },
			project: { kind: "optional", of: { kind: "string" } },
			draftId: { kind: "optional", of: { kind: "string" } },
			executor: { kind: "optional", of: { kind: "string" } },
			model: { kind: "optional", of: { kind: "string" } },
			providerId: { kind: "optional", of: { kind: "string" } },
		},
	},
	CommitSplitSuggestionRequestSchema: {
		kind: "object",
		fields: {
			items: { kind: "array", of: SPLIT_SUGGESTION_ITEM_INPUT_SHAPE },
		},
	},
	SplitSuggestionResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			suggestion: SPLIT_SUGGESTION_SHAPE,
		},
	},
	SplitSuggestionCommitResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			status: { kind: "literal", value: "committed" },
			parentTicketId: { kind: "nullable", of: { kind: "string" } },
			tickets: { kind: "array", of: SPLIT_SUGGESTION_TICKET_SHAPE },
			conversationId: { kind: "nullable", of: { kind: "string" } },
		},
	},
	SplitSuggestionCancelResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			status: { kind: "literal", value: "canceled" },
		},
	},
	// 2026-12-20 阶段 2.6 任务模板
	TaskTemplateSourceSchema: {
		kind: "enum",
		values: ["manual", "draft", "orchestration", "suggestion", "retrospective"],
	},
	TaskTemplateStepInputSchema: TASK_TEMPLATE_STEP_INPUT_SHAPE,
	TaskTemplateStepSchema: TASK_TEMPLATE_STEP_SHAPE,
	TaskTemplateSchema: TASK_TEMPLATE_SHAPE,
	CreateTaskTemplateRequestSchema: {
		kind: "object",
		fields: {
			name: { kind: "string" },
			description: { kind: "optional", of: { kind: "string" } },
			project: { kind: "optional", of: { kind: "string" } },
			executor: { kind: "optional", of: { kind: "string" } },
			model: { kind: "optional", of: { kind: "string" } },
			providerId: { kind: "optional", of: { kind: "string" } },
			steps: { kind: "array", of: TASK_TEMPLATE_STEP_INPUT_SHAPE },
			source: {
				kind: "optional",
				of: {
					kind: "enum",
					values: ["manual", "draft", "orchestration", "suggestion", "retrospective"],
				},
			},
		},
	},
	UpdateTaskTemplateRequestSchema: {
		kind: "object",
		fields: {
			name: { kind: "string" },
			description: { kind: "optional", of: { kind: "string" } },
			project: { kind: "optional", of: { kind: "string" } },
			executor: { kind: "optional", of: { kind: "string" } },
			model: { kind: "optional", of: { kind: "string" } },
			providerId: { kind: "optional", of: { kind: "string" } },
			steps: { kind: "array", of: TASK_TEMPLATE_STEP_INPUT_SHAPE },
			source: {
				kind: "optional",
				of: {
					kind: "enum",
					values: ["manual", "draft", "orchestration", "suggestion", "retrospective"],
				},
			},
		},
	},
	ApplyTaskTemplateRequestSchema: {
		kind: "object",
		fields: {
			applicationId: { kind: "string" },
			project: { kind: "optional", of: { kind: "string" } },
			executor: { kind: "optional", of: { kind: "string" } },
			model: { kind: "optional", of: { kind: "string" } },
			providerId: { kind: "optional", of: { kind: "string" } },
		},
	},
	TaskTemplateResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			template: TASK_TEMPLATE_SHAPE,
		},
	},
	TaskTemplateListResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			templates: { kind: "array", of: TASK_TEMPLATE_SHAPE },
		},
	},
	TaskTemplateDeleteResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			deleted: { kind: "literal", value: true },
		},
	},
	TaskTemplateApplyTicketSchema: TASK_TEMPLATE_APPLY_TICKET_SHAPE,
	ApplyTaskTemplateResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			templateId: { kind: "string" },
			applicationId: { kind: "string" },
			parentTicketId: { kind: "nullable", of: { kind: "string" } },
			tickets: { kind: "array", of: TASK_TEMPLATE_APPLY_TICKET_SHAPE },
			conversationId: { kind: "nullable", of: { kind: "string" } },
		},
	},
	// 2026-12-20 阶段 4.3 复盘与改进
	RetrospectiveTriggerKindSchema: {
		kind: "enum",
		values: ["milestone_end", "parent_summary_end", "periodic", "manual"],
	},
	RetrospectiveSubjectTypeSchema: {
		kind: "enum",
		values: ["milestone", "ticket_group", "period"],
	},
	RetrospectiveStatusSchema: {
		kind: "enum",
		values: ["generating", "ready", "dismissed", "failed"],
	},
	RetrospectiveSuggestionKindSchema: {
		kind: "enum",
		values: ["memory_preference", "memory_contract", "skill", "task_template"],
	},
	RetrospectiveSuggestionStatusSchema: {
		kind: "enum",
		values: ["pending", "confirmed", "rejected", "stale"],
	},
	RetrospectiveNarrativeSchema: RETRO_NARRATIVE_SHAPE,
	RetrospectiveSuggestionPayloadSchema: RETRO_PAYLOAD_SHAPE,
	RetrospectiveSuggestionResultSchema: RETRO_RESULT_SHAPE,
	RetrospectiveSuggestionSchema: RETRO_SUGGESTION_SHAPE,
	RetrospectiveSchema: RETRO_SHAPE,
	CreateRetrospectiveRequestSchema: {
		kind: "object",
		fields: {
			subjectType: { kind: "literal", value: "ticket_group" },
			subjectId: { kind: "string" },
			project: { kind: "optional", of: { kind: "string" } },
			requestId: { kind: "optional", of: { kind: "string" } },
		},
	},
	CreateRetrospectiveResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			retrospective: RETRO_SHAPE,
		},
	},
	RetrospectiveListResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			retrospectives: { kind: "array", of: RETRO_SHAPE },
		},
	},
	RetrospectiveResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			retrospective: RETRO_SHAPE,
		},
	},
	ConfirmRetrospectiveSuggestionRequestSchema: {
		kind: "object",
		fields: {
			enable: { kind: "optional", of: { kind: "boolean" } },
		},
	},
	ConfirmRetrospectiveSuggestionResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			suggestion: RETRO_SUGGESTION_SHAPE,
			result: RETRO_RESULT_SHAPE,
		},
	},
	RejectRetrospectiveSuggestionResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			suggestionId: { kind: "string" },
			status: { kind: "literal", value: "rejected" },
		},
	},
	DismissRetrospectiveResponseSchema: {
		kind: "object",
		fields: {
			ok: { kind: "literal", value: true },
			retrospectiveId: { kind: "string" },
			status: { kind: "literal", value: "dismissed" },
		},
	},
	// 2026-12-20 阶段 4.1 目标与里程碑
	MilestoneStatusSchema: {
		kind: "enum",
		values: ["planned", "active", "paused", "done", "archived"],
	},
	MilestoneTicketRoleSchema: { kind: "enum", values: ["root", "member", "group"] },
	MilestoneChangeKindSchema: {
		kind: "enum",
		values: [
			"created",
			"updated",
			"reordered",
			"status_changed",
			"ticket_linked",
			"ticket_unlinked",
			"archived",
			"reopened",
			"goal_reanchored",
		],
	},
	MilestoneChangeActorSchema: {
		kind: "enum",
		values: ["user", "system", "confirmed_suggestion"],
	},
	MilestoneTicketLinkSchema: MILESTONE_LINK_SHAPE,
	MilestoneChangeSchema: MILESTONE_CHANGE_SHAPE,
	MilestoneSchema: MILESTONE_SHAPE,
	CreateMilestoneRequestSchema: CREATE_MILESTONE_REQUEST_SHAPE,
	UpdateMilestoneRequestSchema: {
		kind: "object",
		fields: {
			title: { kind: "optional", of: { kind: "string" } },
			description: { kind: "optional", of: { kind: "string" } },
			project: { kind: "optional", of: { kind: "nullable", of: { kind: "string" } } },
			sortOrder: { kind: "optional", of: { kind: "number" } },
			checks: { kind: "optional", of: { kind: "array", of: EXECUTION_CHECK_SHAPE } },
			reason: { kind: "optional", of: { kind: "string" } },
		},
	},
	MilestoneStatusActionSchema: {
		kind: "enum",
		values: ["activate", "pause", "resume", "complete", "reopen", "archive"],
	},
	MilestoneStatusActionRequestSchema: {
		kind: "object",
		fields: {
			action: {
				kind: "enum",
				values: ["activate", "pause", "resume", "complete", "reopen", "archive"],
			},
			reason: { kind: "optional", of: { kind: "string" } },
		},
	},
	MilestoneTicketLinkRequestSchema: {
		kind: "object",
		fields: {
			ticketId: { kind: "optional", of: { kind: "string" } },
			groupId: { kind: "optional", of: { kind: "string" } },
			role: { kind: "optional", of: { kind: "enum", values: ["root", "member", "group"] } },
		},
	},
	ReanchorMilestoneRequestSchema: {
		kind: "object",
		fields: {
			reason: { kind: "optional", of: { kind: "string" } },
		},
	},
};

// ===== 2.1 字段形状快照 =====

test("契约字段形状快照：各 schema 的形状与内联快照一致", () => {
	for (const [name, schema] of Object.entries(SCHEMAS)) {
		assert.equal(
			canonical(shapeOf(schema)),
			canonical(EXPECTED[name]),
			`${name} 字段形状变了（加/删/改字段需过 review）`,
		);
	}
});

test("ChatKind 增 task；NewChatKind 仍拒绝客户端自报 task（2026-12-08）", () => {
	assert.equal(ChatKindSchema.safeParse("task").success, true, "读回侧要认识 task");
	assert.equal(NewChatKindSchema.safeParse("task").success, false, "任务会话只能由服务端建");
	assert.equal(NewChatKindSchema.safeParse("worker").success, true);
	assert.equal(NewChatKindSchema.safeParse("partner").success, false);
});

// ===== 2.2 SSE 编解码行为回归 =====

test("encodeSseEvent 只写 data 行、不写 event: 行", () => {
	assert.equal(
		encodeSseEvent({ type: "delta", text: "hi" }),
		"data: {\"type\":\"delta\",\"text\":\"hi\"}\n\n",
	);
});

test("createSseDecoder：帧被逐字符切分也能完整解出", () => {
	const decoder = createSseDecoder();
	const frame = encodeSseEvent({ type: "delta", text: "你好" });
	const got: ChatEvent[] = [];
	for (const ch of frame) got.push(...decoder.push(ch));
	assert.deepEqual(got, [{ type: "delta", text: "你好" }]);
});

test("createSseDecoder：两个事件粘在一个 chunk 里能都解出", () => {
	const decoder = createSseDecoder();
	const chunk =
		encodeSseEvent({ type: "delta", text: "a" }) +
		encodeSseEvent({ type: "done", id: "m1", finishReason: "stop" });
	assert.deepEqual(decoder.push(chunk), [
		{ type: "delta", text: "a" },
		{ type: "done", id: "m1", finishReason: "stop" },
	]);
});

test("createSseDecoder：畸形 JSON 帧被跳过且后续帧不受影响", () => {
	const decoder = createSseDecoder();
	const chunk = "data: {不是 JSON}\n\n" + encodeSseEvent({ type: "delta", text: "ok" });
	assert.deepEqual(decoder.push(chunk), [{ type: "delta", text: "ok" }]);
});

// ===== 2.3 ChatEvent 联合成员清单 =====

type ChatEventType = ChatEvent["type"];
const ALL_EVENT_TYPES = [
	"start",
	"delta",
	"thinking",
	"progress",
	"tool",
	"done",
	"error",
	"delegate",
	"attention",
	"approval",
	"notice",
	// 2026-11-19 批2：worker 决策上报（跑动中 escalate，答复走插话回投）
	"escalation",
	// 2026-12-08 双向消息：Agent 消息现场推送
	"agent_message",
] as const satisfies readonly ChatEventType[];

type Listed = (typeof ALL_EVENT_TYPES)[number];
type AssertNever<T extends never> = true;
// 正向：清单不能拼错；反向：不能漏成员。少写一个，Exclude 不是 never → typecheck 直接红。
type _NoTypo = AssertNever<Exclude<Listed, ChatEventType>>;
type _NoMissing = AssertNever<Exclude<ChatEventType, Listed>>;

const SAMPLES: ChatEvent[] = [
	{ type: "start", id: "m1", conversationId: "c1" },
	{ type: "delta", text: "hi" },
	{ type: "thinking", text: "..." },
	{ type: "progress", phase: "thinking" },
	{ type: "tool", name: "read", status: "start" },
	{ type: "done", id: "m1", finishReason: "stop" },
	{ type: "error", message: "boom" },
	{ type: "delegate", ticketId: "t1", domain: "d", phase: "running", done: 0, total: 1, current: "x" },
	{ type: "attention", ticketId: "t1", domain: "d", kind: "need_input", question: "q?" },
	{ type: "approval", callId: "a1", tool: "bash", args: "{}", deadlineAt: "2026-11-04T00:00:00Z" },
	{ type: "notice", text: "「阅读助手」当前不可用，跳过" },
	{
		type: "escalation",
		ticketId: "t1",
		domain: "d",
		escalationId: "e1",
		question: "目录结构要 A 还是 B？",
		context: "两种都可行，工时相同",
		options: ["A", "B"],
		urgency: "normal",
	},
	{
		type: "agent_message",
		direction: "in",
		message: {
			messageId: "m-1",
			threadId: "t1",
			from: { kind: "worker", id: "t1", name: "工人" },
			to: { kind: "chief", id: "c1", name: "总管" },
			messageKind: "report",
			body: "改完了",
			status: "delivered",
			createdAt: "2026-12-08T12:00:00.000Z",
		},
	},
];

test("ChatEvent 全部成员都有代表性样例，编码回读后 type 都在清单里", () => {
	const known = new Set<string>(ALL_EVENT_TYPES);
	for (const sample of SAMPLES) {
		const encoded = encodeSseEvent(sample);
		const parsed = JSON.parse(encoded.slice("data: ".length).trim()) as { type: string };
		assert.equal(parsed.type, sample.type);
		assert.ok(known.has(parsed.type), `未知事件类型 ${parsed.type}`);
	}
	assert.equal(SAMPLES.length, ALL_EVENT_TYPES.length, "样例数要跟成员清单对齐");
});
