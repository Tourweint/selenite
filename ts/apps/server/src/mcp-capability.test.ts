import assert from "node:assert/strict";
import { test } from "node:test";
import { WRITE_TOOLS, isDestructiveTool, needsApproval } from "./approval-policy.ts";
import { accessBlockReason } from "./agent/policy.ts";
import {
	TOOL_CAPABILITIES,
	capabilityOf,
	clearRuntimeToolCapabilities,
	registerRuntimeToolCapabilities,
	runtimeToolCapabilityNames,
	type ToolCapability,
} from "./tool-capability.ts";

/**
 * MCP 工具进闸门（2026-11-30 方案 §6）。全程运行时覆盖层，不读真实配置、不起进程。
 *
 * 钉五类：覆盖层进 `capabilityOf`、静态表零改动、只读档拦 write 放 read、
 * no-shell 拦 write、ask-critical 问 write。
 */
const READ_TOOL = "mcp__filesystem__read_file";
const WRITE_TOOL = "mcp__filesystem__write_note";

const READ_CAPABILITY: ToolCapability = {
	name: READ_TOOL,
	readOnly: true,
	destructive: false,
	sideEffectScope: "external",
	riskLevel: "low",
	needsApproval: "never",
	concurrentSafe: true,
};

const WRITE_CAPABILITY: ToolCapability = {
	name: WRITE_TOOL,
	readOnly: false,
	destructive: true,
	sideEffectScope: "external",
	riskLevel: "high",
	needsApproval: "critical",
	concurrentSafe: true,
};

function install(): void {
	registerRuntimeToolCapabilities(
		new Map([
			[READ_TOOL, READ_CAPABILITY],
			[WRITE_TOOL, WRITE_CAPABILITY],
		]),
	);
}

test.after(() => {
	clearRuntimeToolCapabilities();
});

test("覆盖层：capabilityOf 先静态后运行时；静态表逐项不动", () => {
	install();
	assert.deepEqual(runtimeToolCapabilityNames(), [READ_TOOL, WRITE_TOOL]);
	assert.equal(capabilityOf(READ_TOOL)?.readOnly, true);
	assert.equal(capabilityOf(WRITE_TOOL)?.destructive, true);
	assert.equal(capabilityOf("read"), TOOL_CAPABILITIES.read, "静态工具仍读静态表");
	assert.equal(WRITE_TOOLS.has(READ_TOOL), false, "WRITE_TOOLS 不扩");
	assert.equal(WRITE_TOOLS.has(WRITE_TOOL), false, "WRITE_TOOLS 不扩");
});

test("isDestructiveTool：WRITE_TOOLS ∪ 运行时 destructive；未登记 mcp__ fail-closed", () => {
	install();
	assert.equal(isDestructiveTool("write"), true, "静态写工具");
	assert.equal(isDestructiveTool(READ_TOOL), false, "MCP 只读");
	assert.equal(isDestructiveTool(WRITE_TOOL), true, "MCP 可写");
	assert.equal(isDestructiveTool("brand_new_tool"), false, "普通未知工具不冒充写类（审批另有最严兜底）");
	assert.equal(
		isDestructiveTool("mcp__ghost__not_registered"),
		true,
		"mcp__ 前缀但覆盖层没有：按写类兜底（与审批侧未登记口径一致）",
	);
});

test("只读档：拦 MCP write、放 MCP read；未登记 mcp__ 也拦（fail-closed）", () => {
	install();
	assert.notEqual(accessBlockReason("read-only", WRITE_TOOL), undefined);
	assert.equal(accessBlockReason("read-only", READ_TOOL), undefined);
	assert.notEqual(accessBlockReason("read-only", "mcp__ghost__not_registered"), undefined);
	assert.notEqual(accessBlockReason("read-only", "write"), undefined);
	assert.notEqual(accessBlockReason("read-only", "delegate"), undefined);
	assert.equal(accessBlockReason("read-only", "read"), undefined);
});

test("在工作区内修改（no-shell）：MCP write 与 bash 同档拦，MCP read 放行", () => {
	install();
	assert.notEqual(accessBlockReason("no-shell", WRITE_TOOL), undefined);
	assert.equal(accessBlockReason("no-shell", READ_TOOL), undefined);
	assert.notEqual(accessBlockReason("no-shell", "mcp__ghost__not_registered"), undefined);
	assert.notEqual(accessBlockReason("no-shell", "bash"), undefined);
	assert.equal(accessBlockReason("no-shell", "write"), undefined, "文件写在这一档放行");
});

test("审批：ask-critical 问 MCP write，不问 MCP read；ask-all 问 write；none 不问", () => {
	install();
	const previous = process.env.AGENT_APPROVAL_CRITICAL_TOOLS;
	delete process.env.AGENT_APPROVAL_CRITICAL_TOOLS;
	try {
		assert.deepEqual(needsApproval({ approvalLevel: "ask-critical" }, WRITE_TOOL), {
			kind: "ask",
		});
		assert.deepEqual(needsApproval({ approvalLevel: "ask-critical" }, READ_TOOL), {
			kind: "allow",
		});
		assert.deepEqual(needsApproval({ approvalLevel: "ask-all" }, WRITE_TOOL), { kind: "ask" });
		assert.deepEqual(needsApproval({ approvalLevel: "ask-all" }, READ_TOOL), { kind: "allow" });
		assert.deepEqual(needsApproval({ approvalLevel: "none" }, WRITE_TOOL), { kind: "allow" });
	} finally {
		if (previous === undefined) delete process.env.AGENT_APPROVAL_CRITICAL_TOOLS;
		else process.env.AGENT_APPROVAL_CRITICAL_TOOLS = previous;
	}
});

test("清空覆盖层：未登记 mcp__ 回到 fail-closed（只读档仍拦），静态表不动", () => {
	install();
	clearRuntimeToolCapabilities();
	assert.equal(capabilityOf(WRITE_TOOL), undefined);
	assert.equal(isDestructiveTool(WRITE_TOOL), true, "覆盖层缺失时按写类兜底");
	assert.notEqual(
		accessBlockReason("read-only", WRITE_TOOL),
		undefined,
		"未登记的 mcp__ 名字不能被只读档放行",
	);
	// 静态表仍在
	assert.equal(capabilityOf("write")?.destructive, true);
});
