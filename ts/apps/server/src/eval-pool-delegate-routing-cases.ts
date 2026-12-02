/**
 * eval-pool-delegate-routing-cases
 *
 * 2026-11-14 从 eval-pool.ts 的 L227–L446 整段切出；正文原文搬运，未改一行实现。
 * 内含：DELEGATE_ROUTING_CASES / runDelegateRoutingCase / RunSourceEvalInput。
 */

import { resolveDelegateRouting } from "./delegate-routing.ts";
import type { DelegateRoutingEvalInput, EvalCase } from "./eval-pool-approval-cases.ts";

const DELEGATE_ROUTING_CASES: EvalCase<DelegateRoutingEvalInput>[] = [
	// tune：四象限主干
	{
		id: "routing-chief-managed",
		pool: "tune",
		input: { caller: { partnerId: "chief", domain: null }, requestedDomain: "frontend" },
		expected: "managed:identity=frontend",
	},
	{
		id: "routing-owner-empty-domain-bare",
		pool: "tune",
		input: { caller: { partnerId: null, domain: null }, requestedDomain: "" },
		expected: "managed:bare",
	},
	{
		id: "routing-minister-own-domain-direct",
		pool: "tune",
		input: { caller: { partnerId: "p-1", domain: "frontend" }, requestedDomain: "frontend" },
		expected: "direct:frontend",
	},
	{
		id: "routing-minister-empty-request-direct-own",
		pool: "tune",
		// 没填 domain = 在自己领域里干活，直派自己，不退化成"再叫一遍自己"
		input: { caller: { partnerId: "p-1", domain: "frontend" }, requestedDomain: "" },
		expected: "direct:frontend",
	},
	{
		id: "routing-minister-cross-domain-rejected",
		pool: "tune",
		input: { caller: { partnerId: "p-1", domain: "frontend" }, requestedDomain: "backend" },
		expected: "rejected",
	},
	{
		id: "routing-minister-without-domain-managed",
		pool: "tune",
		// 普通执事（没记 domain）：原样分管，不参与直派
		input: { caller: { partnerId: "p-2", domain: null }, requestedDomain: "frontend" },
		expected: "managed:identity=frontend",
	},

	// holdout：回滚与边界（发布前跑，平时不改）
	{
		id: "routing-rollback-false-managed",
		pool: "holdout",
		input: {
			caller: { partnerId: "p-1", domain: "frontend" },
			requestedDomain: "frontend",
			env: { MINISTER_DIRECT_DISPATCH: "false" },
		},
		expected: "managed:identity=frontend",
	},
	{
		id: "routing-rollback-0-swallows-rejection",
		pool: "holdout",
		// 回滚路径连跨域拒绝一起吞掉：旧行为里本来就没有"拒绝"这一路
		input: {
			caller: { partnerId: "p-1", domain: "frontend" },
			requestedDomain: "coding",
			env: { MINISTER_DIRECT_DISPATCH: "0" },
		},
		expected: "managed:identity=coding",
	},
	{
		id: "routing-request-whitespace-trimmed",
		pool: "holdout",
		input: { caller: { partnerId: "p-1", domain: "frontend" }, requestedDomain: " frontend " },
		expected: "direct:frontend",
	},
	{
		id: "routing-domain-case-sensitive-rejected",
		pool: "holdout",
		// 领域匹配是精确比较（domain 约定小写 ASCII），不折大小写
		input: { caller: { partnerId: "p-1", domain: "frontend" }, requestedDomain: "Frontend" },
		expected: "rejected",
	},
	{
		id: "routing-blank-own-domain-as-non-minister",
		pool: "holdout",
		// own trim 后为空 = 当普通会话走分管，不能拿着空白领域去比对
		input: { caller: { partnerId: "p-3", domain: "  " }, requestedDomain: "frontend" },
		expected: "managed:identity=frontend",
	},
	{
		id: "routing-rollback-env-parsing",
		pool: "holdout",
		// 总闸读法与 directDispatchEnabled 同口径：trim + 小写后才是 false
		input: {
			caller: { partnerId: "p-1", domain: "frontend" },
			requestedDomain: "frontend",
			env: { MINISTER_DIRECT_DISPATCH: " FALSE " },
		},
		expected: "managed:identity=frontend",
	},
];

function runDelegateRoutingCase(input: DelegateRoutingEvalInput): string {
	const routing = resolveDelegateRouting(input.caller, input.requestedDomain, input.env ?? {});
	if (routing.kind === "rejected") return "rejected";
	if (routing.kind === "direct") return `direct:${routing.domain}`;
	return routing.identityDomain ? `managed:identity=${routing.identityDomain}` : "managed:bare";
}

export interface RunSourceEvalInput {
	device?: boolean;
	routineTurn?: boolean;
	/** 必填：不传就会读开发机 env（测试进程里 NODE_TEST_CONTEXT 恒命中，全表会变成 test） */
	env: NodeJS.ProcessEnv;
}

export { DELEGATE_ROUTING_CASES, runDelegateRoutingCase };
