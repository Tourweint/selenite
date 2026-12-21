import assert from "node:assert/strict";
import { test } from "node:test";
import {
	isAutonomyTurn,
	markAutonomyTurn,
	unmarkAutonomyTurn,
	writeToolAuditAuto,
} from "./autonomy-state.ts";

test("writeToolAuditAuto：自主轮带 auto:true；普通轮 / 开关关时不带这个键", () => {
	delete process.env.AUDIT_TIMELINE;
	markAutonomyTurn(101);
	try {
		assert.equal(isAutonomyTurn(101), true);
		assert.deepEqual(writeToolAuditAuto(101), { auto: true });
		assert.deepEqual(writeToolAuditAuto(102), {});
		assert.equal("auto" in writeToolAuditAuto(102), false);

		process.env.AUDIT_TIMELINE = "false";
		assert.deepEqual(writeToolAuditAuto(101), {});
		assert.equal("auto" in writeToolAuditAuto(101), false);

		process.env.AUDIT_TIMELINE = "off";
		assert.deepEqual(writeToolAuditAuto(101), {});
	} finally {
		delete process.env.AUDIT_TIMELINE;
		unmarkAutonomyTurn(101);
	}
	assert.deepEqual(writeToolAuditAuto(101), {});
});
