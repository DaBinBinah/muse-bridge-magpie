// 模拟宿主加载检查：按 Magpie 契约逐条验证插件，不依赖真实 magpie 宿主。
//
//  1. 模块导出形状（只允许插件入口 + _internal）
//  2. config 钩子 ??= 语义（不覆盖用户已有配置）
//  3. auth methods / prompts / authorize / usage 形状
//  4. loader：未登录返回 {}；登录后返回 baseURL + 自定义 fetch
//  5. 对 mock 上游端到端：非流式 JSON、SSE 帧（含 [DONE]）、错误码透传
//     （401/404/429/500）、x-magpie-sign-in 标头、服务不可达 → 502、无 Key 泄漏
//  6. provider.models（含 chat/image/video 模态）、chat.headers、auth.usage、
//     图片、视频与语音任务的提交和查询，以及账号导入
//
// 用法：node test/load-check.mjs

import assert from "node:assert/strict";
import http from "node:http";
import process from "node:process";

const plugin = await import("../plugin.js");

// ---- 1. 导出形状 ----
const exportKeys = Object.keys(plugin).sort();
assert.deepEqual(
  exportKeys,
  ["MuseBridge", "_internal"],
  `模块只能导出插件入口和 _internal，实际：${exportKeys}`,
);
assert.equal(typeof plugin.MuseBridge, "function");
assert.equal(typeof plugin._internal, "object");
console.log("ok 1/8 导出形状");

// ---- 2. config ??= 语义 ----
const hooks = await plugin.MuseBridge({}, {});
assert.equal(typeof hooks.config, "function");

const fresh = {};
await hooks.config(fresh);
const declared = fresh.provider?.musebridge;
assert.ok(declared, "config 未声明 musebridge 供应商");
assert.equal(declared.npm, "@ai-sdk/openai-compatible");
assert.ok(declared.models["muse-chat"]);
assert.deepEqual(declared.models["muse-image"].modalities.output, ["image"]);
assert.deepEqual(declared.models["muse-video"].modalities.output, ["video"]);

const userCfg = { provider: { musebridge: { name: "我的改名", models: { custom: { name: "C" } } } } };
await hooks.config(userCfg);
assert.equal(userCfg.provider.musebridge.name, "我的改名", "覆盖了用户配置！");
assert.ok(userCfg.provider.musebridge.models.custom, "覆盖了用户模型！");
console.log("ok 2/8 config ??= 不覆盖用户配置（含 chat/image/video 模型）");

// ---- 3. auth 形状 ----
assert.equal(hooks.auth.provider, "musebridge");
assert.ok(Array.isArray(hooks.auth.methods) && hooks.auth.methods.length === 2);
const apiMethod = hooks.auth.methods.find((m) => m.type === "api");
const oauthMethod = hooks.auth.methods.find((m) => m.type === "oauth");
assert.ok(apiMethod && oauthMethod);
assert.equal(apiMethod.prompts.find((p) => p.key === "baseURL").validate("ftp://x"),
  "需为 http(s):// 开头的服务地址");
assert.equal(apiMethod.prompts.find((p) => p.key === "baseURL").validate(""), undefined);
assert.equal(typeof hooks.auth.authorize, "function");
assert.equal(typeof hooks.auth.usage, "function");
assert.equal(typeof oauthMethod.authorize, "function");
console.log("ok 3/8 auth methods（API Key + 网页登录）/ authorize / usage 形状");

// ---- 4. loader ----
assert.deepEqual(await hooks.auth.loader(async () => undefined), {},
  "未登录时 loader 应返回 {}");
assert.deepEqual(await hooks.auth.loader(async () => ({ key: " " })), {});
const KEY = "m2a-check-key";
const loaded = await hooks.auth.loader(
  async () => ({ key: KEY, metadata: { baseURL: "http://127.0.0.1:8777" } }));
assert.equal(loaded.baseURL, "http://127.0.0.1:8777/v1");
assert.equal(typeof loaded.fetch, "function");
console.log("ok 4/8 loader（未登录 {}，登录后 baseURL+fetch）");

// ---- 5. mock 上游端到端 ----
let imagePollCount = 0;
const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/readyz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      ready: true,
      driver: { ok: true, name: "browser-cdp" },
      accounts: { total: 4, available: 3, invalid: 0, inflight: 1 },
    }));
    return;
  }

  const auth = req.headers.authorization;
  if (auth !== `Bearer ${KEY}`) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "bad key", code: "invalid_api_key" } }));
    return;
  }

  if (req.method === "GET" && req.url === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: [
        { id: "muse-chat", kind: "chat" },
        { id: "gpt-4o", kind: "chat" },
        { id: "muse-image", kind: "image" },
        { id: "muse-video", kind: "video" },
        { id: "muse-tts", kind: "audio" },
        { id: "brand-new", kind: "chat" },
      ],
    }));
    return;
  }

  if (req.method === "GET" && req.url === "/v1/images/generations/img-task-1") {
    imagePollCount++;
    res.writeHead(200, { "content-type": "application/json" });
    if (imagePollCount === 1) {
      res.end(JSON.stringify({ id: "img-task-1", status: "running", progress: 50 }));
    } else {
      res.end(JSON.stringify({
        id: "img-task-1",
        status: "completed",
        progress: 100,
        result: {
          created: 1700000000,
          data: [{ url: "http://127.0.0.1/v1/media/img_1.png", revised_prompt: "a cat" }],
        },
      }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/v1/videos/vid-task-1") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "vid-task-1",
      status: "completed",
      progress: 100,
      result: { url: "http://127.0.0.1/v1/media/vid_1.mp4", mime: "video/mp4", width: 1280, height: 720 },
    }));
    return;
  }

  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};

  if (req.method === "POST" && req.url === "/v1/audio/speech") {
    assert.equal(body.model, "muse-tts");
    assert.equal(body.async, true);
    if (body.input === "submit-fail") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "tts-submit-fail", status: "failed", error: "voice unavailable" }));
      return;
    }
    assert.equal(body.language, "zh");
    if (body.voice) {
      assert.equal(body.voice, "Calming Shawl");
      assert.equal(body.input, "下雨了。");
    } else {
      assert.deepEqual(body.speakers, { 甲: "A", 乙: "B" });
      assert.equal(body.input, "甲：早\n乙：你好");
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "tts-1", status: "queued" }));
    return;
  }
  if (req.method === "GET" && req.url === "/v1/audio/speech/tts-1") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      status: "succeeded", result: { url: "http://127.0.0.1/v1/media/tts.mp3", mime: "audio/mpeg" },
    }));
    return;
  }
  if (req.method === "GET" && req.url === "/v1/audio/speech/tts-fail") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      status: "failed", error: { message: "unknown voice: bad", code: "invalid_voice" },
    }));
    return;
  }
  if (req.method === "GET" && req.url === "/v1/audio/speech/tts-interleaved-a") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "tts-interleaved-b",
      status: "succeeded",
      result: { url: "http://127.0.0.1/v1/media/wrong-b.mp3", mime: "audio/mpeg" },
    }));
    return;
  }
  if (req.method === "GET" && req.url === "/v1/audio/speech/tts-timed-out") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "tts-timed-out", status: "timed_out", error: "task timed out" }));
    return;
  }
  if (req.method === "GET" && req.url === "/v1/audio/speech/tts-timeout") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "tts-timeout", status: "timeout" }));
    return;
  }
  if (req.method === "GET" && req.url === "/v1/audio/speech/tts-non-json") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body>upstream proxy ok</body></html>");
    return;
  }

  if (req.method === "POST" && req.url === "/v1/images/generations") {
    assert.equal(body.async, true);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "img-task-1", status: "queued", progress: 0 }));
    return;
  }

  if (req.method === "POST" && req.url === "/v1/videos") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "vid-task-1", status: "queued", progress: 0 }));
    return;
  }

  if (req.method === "POST" && req.url === "/admin/accounts") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ account: { id: "acc-1", label: body.label }, missing_cookies: [] }));
    return;
  }

  if (req.method === "PATCH" && req.url === "/admin/accounts/acc-1") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ account: { id: "acc-1", label: "refreshed" } }));
    return;
  }

  if (body.model === "sora") {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "model sora is a video model", code: "model_not_found" } }));
    return;
  }
  if (body.model === "busy") {
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "rate limited" } }));
    return;
  }
  if (body.model === "boom") {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "upstream exploded" } }));
    return;
  }
  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const frames = [
      { id: "c1", object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content: "你" } }] },
      { id: "c1", object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { content: "好😀" } }] },
      { id: "c1", object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 } },
    ];
    for (const f of frames) await new Promise((r) => res.write(`data: ${JSON.stringify(f)}\n\n`, r));
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: "c2",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: `echo:${body.model}` }, finish_reason: "stop" }],
  }));
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const BASE = `http://127.0.0.1:${port}`;
const CHAT_URL = `${BASE}/v1/chat/completions`;

// auth.authorize 校验
const authOk = await hooks.auth.authorize({ baseURL: `${BASE}/v1`, apiKey: KEY });
assert.equal(authOk.type, "success");
assert.equal(authOk.metadata.baseURL, BASE);
const authBad = await hooks.auth.authorize({ baseURL: BASE, apiKey: "wrong-key" });
assert.equal(authBad.type, "failed");
assert.match(authBad.error, /401/);

const live = await hooks.auth.loader(async () => ({ key: KEY, metadata: { baseURL: BASE } }));
const call = (payload) => live.fetch(CHAT_URL, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(payload),
  signal: AbortSignal.timeout(5000),
});

// 非流式 + x-magpie-sign-in: kept
const plain = await call({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });
assert.equal(plain.status, 200);
assert.equal(plain.headers.get("x-magpie-sign-in"), "kept");
assert.equal((await plain.json()).choices[0].message.content, "echo:gpt-4o");

// 流式：帧序列原样透传、[DONE] 收尾
const streamed = await call({ model: "gpt-4o", stream: true, messages: [{ role: "user", content: "hi" }] });
assert.equal(streamed.status, 200);
assert.equal(streamed.headers.get("content-type"), "text/event-stream");
assert.equal(streamed.headers.get("content-length"), null);
const text = await streamed.text();
const frames = text.split("\n\n").filter((b) => b.startsWith("data: ")).map((b) => b.slice(6));
assert.equal(frames.at(-1), "[DONE]");
const deltas = frames.slice(0, -1).map((f) => JSON.parse(f));
assert.equal(deltas[1].choices[0].delta.content, "好😀");

// 错误码透传 + 401 x-magpie-sign-in: expired
for (const [model, status] of [["sora", 404], ["busy", 429], ["boom", 500]]) {
  const res = await call({ model, messages: [{ role: "user", content: "x" }] });
  assert.equal(res.status, status, `model ${model} 应透传 ${status}`);
}
const unauthorized = await hooks.auth.loader(async () => ({ key: "wrong", metadata: { baseURL: BASE } }))
  .then((l) => l.fetch(CHAT_URL, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", messages: [] }),
  }));
assert.equal(unauthorized.status, 401);
assert.equal(unauthorized.headers.get("x-magpie-sign-in"), "expired");
console.log("ok 5/8 mock 上游端到端（authorize / JSON / SSE / 错误透传 / sign-in 标头）");

// ---- 6. provider.models + auth.usage + chat.headers ----
const refreshed = await hooks.provider.models(
  { models: plugin._internal.staticModels() },
  { auth: { key: KEY, metadata: { baseURL: BASE } } },
);
assert.ok(refreshed["brand-new"].tool_call === true);
assert.deepEqual(refreshed["muse-image"].modalities.output, ["image"]);
assert.deepEqual(refreshed["muse-video"].modalities.output, ["video"]);
assert.deepEqual(refreshed["muse-tts"].modalities.output, ["audio"]);

const fallbackProvider = { models: { "muse-chat": { name: "static" } } };
const fellBack = await hooks.provider.models(
  fallbackProvider,
  { auth: { key: KEY, metadata: { baseURL: "http://127.0.0.1:1" } } },
);
assert.equal(fellBack, fallbackProvider.models);

const usage = await hooks.auth.usage(async () => ({ key: KEY, metadata: { baseURL: BASE } }));
assert.equal(usage.signIn, "kept");
assert.equal(usage.plan, "MuseBridge · browser-cdp");
assert.equal(usage.windows.length, 1);
assert.equal(usage.windows[0].used, 25);

// auth.refreshLead + auth.refresh（有效续期 / 401 标记过期 / 服务不可达不误判过期）
assert.equal(hooks.auth.refreshLead, 600_000);
const refreshedApi = await hooks.auth.refresh({ type: "api", key: KEY, metadata: { baseURL: BASE } });
assert.ok(Number.isFinite(refreshedApi.expires) && refreshedApi.expires > Date.now());
const refreshedOauth = await hooks.auth.refresh({ type: "oauth", access: KEY, refresh: KEY, metadata: { baseURL: BASE } });
assert.equal(refreshedOauth.access, KEY);
assert.equal(refreshedOauth.refresh, KEY);
await assert.rejects(
  () => hooks.auth.refresh({ type: "api", key: "wrong-key", metadata: { baseURL: BASE } }),
  (err) => err.signIn === "expired",
);
await assert.rejects(
  () => hooks.auth.refresh({ type: "api", key: KEY, metadata: { baseURL: "http://127.0.0.1:1" } }),
  (err) => err.signIn === undefined,
);

const badUsage = await hooks.auth.usage(async () => ({ key: "wrong", metadata: { baseURL: BASE } }));
assert.equal(badUsage.signIn, "expired");

const chatOut = { headers: {} };
await hooks["chat.headers"]({ model: { providerID: "musebridge" }, sessionID: "sess-42" }, chatOut);
assert.equal(chatOut.headers["x-muse-session"], "sess-42");
const otherOut = { headers: {} };
await hooks["chat.headers"]({ model: { providerID: "openai" }, sessionID: "sess-99" }, otherOut);
assert.equal(otherOut.headers["x-muse-session"], undefined);
console.log("ok 6/8 provider.models / auth.usage / chat.headers");

// ---- 7. 媒体工具（图片、视频和配音）+ 账号导入 ----
const configuredHooks = await plugin.MuseBridge({}, { baseUrl: BASE, apiKey: KEY });
const imgSubmit = JSON.parse(await configuredHooks.tool.generate_image.execute({
  prompt: "a cute cat",
  background: "transparent",
}));
assert.equal(imgSubmit.ok, true);
assert.equal(imgSubmit.task_id, "img-task-1");

const imgDone = JSON.parse(await configuredHooks.tool.image_status.execute({
  task_id: "img-task-1",
  wait_seconds: 5,
}));
assert.equal(imgDone.ok, true);
assert.equal(imgDone.status, "completed");
assert.equal(imgDone.url, "http://127.0.0.1/v1/media/img_1.png");

const vidSubmit = JSON.parse(await configuredHooks.tool.generate_video.execute({
  prompt: "ocean waves",
  duration: 5,
}));
assert.equal(vidSubmit.ok, true);
assert.equal(vidSubmit.task_id, "vid-task-1");

const vidDone = JSON.parse(await configuredHooks.tool.video_status.execute({ task_id: "vid-task-1" }));
assert.equal(vidDone.ok, true);
assert.equal(vidDone.url, "http://127.0.0.1/v1/media/vid_1.mp4");

const { generate_speech, speech_status } = configuredHooks.tool;
for (const args of [
  { input: "下雨了。", voice: "Calming Shawl" },
  { input: "甲：早\n乙：你好", speakers: ["甲=A", "乙=B"] },
]) {
  const speech = JSON.parse(await generate_speech.execute({ ...args, language: "zh" }));
  assert.equal(speech.task_id, "tts-1");
  const done = JSON.parse(await speech_status.execute({ task_id: speech.task_id }));
  assert.equal(done.url, "http://127.0.0.1/v1/media/tts.mp3");
  assert.equal(done.mime, "audio/mpeg");
}
const duplicate = await generate_speech.execute({ input: "甲：早", speakers: ["甲=A", "甲=B"] });
assert.equal(JSON.parse(duplicate).ok, false);
const speechFailed = JSON.parse(await speech_status.execute({ task_id: "tts-fail" }));
assert.equal(speechFailed.ok, false);
assert.equal(speechFailed.status, "failed");
assert.equal(typeof speechFailed.error, "string");
assert.equal(speechFailed.error, "unknown voice: bad");

const mismatchedSpeech = JSON.parse(await speech_status.execute({ task_id: "tts-interleaved-a" }));
assert.equal(mismatchedSpeech.ok, false);
assert.equal(mismatchedSpeech.task_id, "tts-interleaved-a");
assert.equal(mismatchedSpeech.returned_task_id, "tts-interleaved-b");

const timedOutSpeech = JSON.parse(await speech_status.execute({ task_id: "tts-timed-out" }));
assert.equal(timedOutSpeech.ok, false);
assert.equal(timedOutSpeech.status, "timed_out");

const timeoutSpeech = JSON.parse(await speech_status.execute({ task_id: "tts-timeout" }));
assert.equal(timeoutSpeech.ok, false);
assert.equal(timeoutSpeech.status, "timeout");

const nonJsonSpeech = JSON.parse(await speech_status.execute({ task_id: "tts-non-json" }));
assert.equal(nonJsonSpeech.ok, false);
assert.equal(nonJsonSpeech.task_id, "tts-non-json");

const submitFailedSpeech = JSON.parse(await generate_speech.execute({ input: "submit-fail", voice: "Calming Shawl" }));
assert.equal(submitFailedSpeech.ok, false);
assert.equal(submitFailedSpeech.status, "failed");
assert.equal(submitFailedSpeech.task_id, "tts-submit-fail");

const imported = await plugin._internal.importAccount({
  baseUrl: BASE,
  apiKey: KEY,
  cookies: [{ name: "hatch_sess", value: "s1", expires: 1900000000 }],
  label: "test-acc",
});
assert.equal(imported.ok, true);
assert.equal(imported.id, "acc-1");

const updated = await plugin._internal.refreshAccount({
  baseUrl: BASE,
  apiKey: KEY,
  id: "acc-1",
  cookies: [{ name: "hatch_sess", value: "s2" }],
});
assert.equal(updated.ok, true);
console.log("ok 7/8 媒体工具（图片/视频/配音）与账号导入/刷新");

// ---- 8. 服务不可达 → 502，错误信息可读且不含 Key ----
const down = await hooks.auth.loader(
  async () => ({ key: KEY, metadata: { baseURL: "http://127.0.0.1:1" } }))
  .then((l) => l.fetch("http://127.0.0.1:1/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", messages: [] }),
  }));
assert.equal(down.status, 502);
const downBody = await down.json();
assert.ok(downBody.error.message.includes("无法连接 MuseBridge 服务"));
assert.ok(!JSON.stringify(downBody).includes(KEY), "502 错误体泄漏了 API Key！");
console.log("ok 8/8 服务不可达 → 502，无凭证泄漏");

server.close();
console.log("\n加载检查全部通过 ✓（真实 magpie 宿主沙盒步骤见 README）");
process.exit(0);
