import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { Hono } from "hono";

/**
 * 供应商默认协议 + 临时模型预览端点（2026-12-13，接口文档 §2.10）。
 *
 * 只测真实挂载的路由；上游一律用 fetch 桩，不依赖 live 数据。
 * providers.json 指到临时目录，绝不碰仓库 `.data`。
 */
const dir = mkdtempSync(join(tmpdir(), "lh-agent-model-api-"));
process.env.LLM_PROVIDER = "faux";
process.env.LLM_API_KEY = "";
process.env.PROVIDERS_CONFIG = "true";
process.env.PROVIDERS_PATH = join(dir, "providers.json");
process.env.MODEL_RUNTIME_PATH = join(dir, "runtime.json");

const { mountAgentModelApi } = await import("./agent-model-api.ts");

const app = new Hono();
mountAgentModelApi(app);

const previewPath = "/api/v1/agent/providers/models/preview";
const json = (value: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(value),
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface FetchCall {
  url: string;
  auth: string | undefined;
}

/** 每个用例自己换 responder；调用记录跨用例累积，断言用 before/after 计数差。 */
const calls: FetchCall[] = [];
let responder: () => Response = () =>
  new Response(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }), { status: 200 });
const realFetch = globalThis.fetch;

test("POST /providers/models/preview：正常返回模型 id，带显式 Key", async () => {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined;
    calls.push({ url: String(input), auth: headers?.authorization });
    return responder();
  }) as typeof fetch;
  try {
    const response = await app.request(
      previewPath,
      json({ baseUrl: "https://api.example.com/v1", apiKey: "sk-preview" }),
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      models: string[];
      items: { id: string; api: string | null }[];
    };
    assert.deepEqual(body, {
      ok: true,
      models: ["model-a", "model-b"],
      items: [
        { id: "model-a", api: null },
        { id: "model-b", api: null },
      ],
    });
    assert.equal(calls.at(-1)?.url, "https://api.example.com/v1/models");
    assert.equal(calls.at(-1)?.auth, "Bearer sk-preview");
    assert.ok(!JSON.stringify(body).includes("sk-preview"), "响应不回显 Key");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("POST /providers/models/preview：透传 recommended_api 映射后的 items（2026-12-13）", async () => {
  responder = () =>
    new Response(
      JSON.stringify({
        object: "list",
        data: [
          { id: "chat-a", object: "model", recommended_api: "chat-completions" },
          { id: "resp-a", object: "model", recommended_api: "responses" },
          { id: "no-api-a", object: "model" },
          { id: "embed-a", object: "model", recommended_api: "embeddings" },
        ],
      }),
      { status: 200 },
    );
  globalThis.fetch = (async () => responder()) as typeof fetch;
  try {
    const response = await app.request(previewPath, json({ baseUrl: "https://opencode.example/v1" }));
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      models: string[];
      items: { id: string; api: string | null }[];
    };
    assert.deepEqual(body.models, ["chat-a", "resp-a", "no-api-a"], "models 仍是扁平 id");
    assert.deepEqual(body.items, [
      { id: "chat-a", api: "openai-completions" },
      { id: "resp-a", api: "openai-responses" },
      { id: "no-api-a", api: null },
    ]);
    assert.equal(body.items.length, body.models.length);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("POST /providers/models/preview：baseUrl 缺失 / 非 http / 超长 → 400 bad_base_url", async () => {
  const before = calls.length;
  for (const baseUrl of [undefined, "", "ftp://api.example.com/v1", `https://a.example/${"x".repeat(600)}`]) {
    const response = await app.request(previewPath, json({ baseUrl }));
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string };
    assert.equal(body.error, "bad_base_url");
  }
  assert.equal(calls.length, before, "校验失败不发上游请求");
});

test("POST /providers/models/preview：apiKey 超长 → 400 bad_request", async () => {
  const response = await app.request(
    previewPath,
    json({ baseUrl: "https://api.example.com/v1", apiKey: "k".repeat(513) }),
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.equal(body.error, "bad_request");
});

test("POST /providers/models/preview：未知 providerId（无 apiKey）→ 404 unknown_provider", async () => {
  const response = await app.request(
    previewPath,
    json({ baseUrl: "https://api.example.com/v1", providerId: "nope" }),
  );
  assert.equal(response.status, 404);
  const body = (await response.json()) as { error: string };
  assert.equal(body.error, "unknown_provider");
});

test("POST /providers/models/preview：上游非 2xx → 400 models_fetch_failed", async () => {
  responder = () => new Response("boom", { status: 500 });
  globalThis.fetch = (async () => responder()) as typeof fetch;
  try {
    const response = await app.request(previewPath, json({ baseUrl: "https://api.example.com/v1" }));
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string; message: string };
    assert.equal(body.error, "models_fetch_failed");
    assert.match(body.message, /500/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("POST /providers/models/preview：上游空清单 → 400 bad_models", async () => {
  responder = () => new Response(JSON.stringify({ data: [] }), { status: 200 });
  globalThis.fetch = (async () => responder()) as typeof fetch;
  try {
    const response = await app.request(previewPath, json({ baseUrl: "https://api.example.com/v1" }));
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string };
    assert.equal(body.error, "bad_models");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("POST /providers/models/preview：请求体不是 JSON → 400 bad_request", async () => {
  const response = await app.request(previewPath, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "not json",
  });
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.equal(body.error, "bad_request");
});

test("POST /providers/models/preview：PROVIDERS_CONFIG=false → 400 providers_disabled", async () => {
  process.env.PROVIDERS_CONFIG = "false";
  try {
    const response = await app.request(previewPath, json({ baseUrl: "https://api.example.com/v1" }));
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string };
    assert.equal(body.error, "providers_disabled");
  } finally {
    process.env.PROVIDERS_CONFIG = "true";
  }
});

test("POST /providers：defaultApi 经路由落盘，GET 投影返回生效值", async () => {
  const create = await app.request(
    "/api/v1/agent/providers",
    json({
      id: "preview-default",
      name: "PreviewDefault",
      baseUrl: "https://api.example.com/v1",
      keyEnv: "PV_DEFAULT_KEY",
      models: ["m1"],
      defaultApi: "openai-responses",
    }),
  );
  assert.equal(create.status, 200);
  const created = (await create.json()) as {
    ok: boolean;
    provider: { id: string; defaultApi: string; modelApis: Record<string, string> };
  };
  assert.equal(created.provider.defaultApi, "openai-responses");
  assert.deepEqual(created.provider.modelApis, {});

  const list = await app.request("/api/v1/agent/providers");
  assert.equal(list.status, 200);
  const catalog = (await list.json()) as {
    providers: { id: string; defaultApi: string; modelApis: Record<string, string> }[];
  };
  const projected = catalog.providers.find((item) => item.id === "preview-default");
  assert.equal(projected?.defaultApi, "openai-responses");
  assert.deepEqual(projected?.modelApis, {});

  // null = 删除字段，生效值回到 completions
  const cleared = await app.request(
    "/api/v1/agent/providers",
    json({
      id: "preview-default",
      previousId: "preview-default",
      name: "PreviewDefault",
      baseUrl: "https://api.example.com/v1",
      keyEnv: "PV_DEFAULT_KEY",
      models: ["m1"],
      defaultApi: null,
    }),
  );
  assert.equal(cleared.status, 200);
  const clearedBody = (await cleared.json()) as { provider: { defaultApi: string } };
  assert.equal(clearedBody.provider.defaultApi, "openai-completions");

  // 非法值 → 400 bad_default_api
  const rejected = await app.request(
    "/api/v1/agent/providers",
    json({
      id: "preview-default",
      previousId: "preview-default",
      name: "PreviewDefault",
      baseUrl: "https://api.example.com/v1",
      keyEnv: "PV_DEFAULT_KEY",
      models: ["m1"],
      defaultApi: "responses-native",
    }),
  );
  assert.equal(rejected.status, 400);
  const rejectedBody = (await rejected.json()) as { error: string };
  assert.equal(rejectedBody.error, "bad_default_api");
});
