import assert from "node:assert/strict";
import { test } from "node:test";

import { lastErrorCardModel, retryTextFromMessages } from "../web/chat-last-error.js";

/**
 * 会话错误持久化的前端判型（2026-12-08 方案 §2.7）。
 *
 * 两件事必须在纯函数层钉住：
 * 1. 刷新后重试要能真重发——从 `/messages` 回读里找最后一条主人原话，
 *    跳过合成上下文 / 来信 / 空正文；拿不到就返回空串（调用方不挂重试按钮）。
 * 2. `lastError` 形状不合法时返回 null，不渲染空卡。
 */

test("重试原文：取最后一条主人原话", () => {
  const messages = [
    { role: "user", text: "第一句" },
    { role: "assistant", text: "回答一" },
    { role: "user", text: "第二句" },
    { role: "assistant", text: "" },
  ];
  assert.equal(retryTextFromMessages(messages), "第二句");
});

test("重试原文：跳过后台唤醒注入的合成上下文", () => {
  const messages = [
    { role: "user", text: "帮我看看日志" },
    { role: "assistant", text: "好" },
    { role: "user", text: "[Scheduled run context]\n到点了，做事" },
  ];
  assert.equal(retryTextFromMessages(messages), "帮我看看日志");
});

test("重试原文：跳过带 author 的来信（执事递话 / 工人汇报镜像）", () => {
  const messages = [
    { role: "user", text: "原话" },
    { role: "user", text: "执事递来的一句话", author: { kind: "partner", id: "p1", name: "小记" } },
  ];
  assert.equal(retryTextFromMessages(messages), "原话");
});

test("重试原文：跳过空正文（纯附件消息），取更早的一条", () => {
  const messages = [
    { role: "user", text: "看图" },
    { role: "user", text: "   ", images: ["a.png"] },
  ];
  assert.equal(retryTextFromMessages(messages), "看图");
});

test("重试原文：拿不到就返回空串（调用方不挂重试按钮）", () => {
  assert.equal(retryTextFromMessages([]), "");
  assert.equal(retryTextFromMessages(null), "");
  assert.equal(retryTextFromMessages(undefined), "");
  assert.equal(retryTextFromMessages([{ role: "assistant", text: "只有回答" }]), "");
  assert.equal(retryTextFromMessages([{ role: "user", text: "" }]), "");
  assert.equal(
    retryTextFromMessages([{ role: "user", text: "[Delegation wake context]\n只有唤醒" }]),
    "",
  );
});

test("lastError 判型：合法形状透传，缺 message 返回 null", () => {
  assert.deepEqual(lastErrorCardModel({ message: "上游限流了", code: "rate_limited", detail: "429", at: 1 }), {
    message: "上游限流了",
    detail: "429",
    code: "rate_limited",
    at: 1,
  });
  assert.deepEqual(lastErrorCardModel({ message: "只有一句", at: 2 }), {
    message: "只有一句",
    detail: "",
    code: "",
    at: 2,
  });
  assert.equal(lastErrorCardModel(null), null);
  assert.equal(lastErrorCardModel(undefined), null);
  assert.equal(lastErrorCardModel({}), null);
  assert.equal(lastErrorCardModel({ message: "   " }), null);
  assert.equal(lastErrorCardModel({ code: "auth" }), null);
});
