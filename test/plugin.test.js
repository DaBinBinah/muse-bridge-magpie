import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { _internal } from "../plugin.js";

test("normalizeBase: default, trim, trailing slash, /v1 strip, scheme check", () => {
  assert.equal(_internal.normalizeBase(""), _internal.DEFAULT_BASE);
  assert.equal(_internal.normalizeBase(undefined), _internal.DEFAULT_BASE);
  assert.equal(_internal.normalizeBase("  http://box:18610// "), "http://box:18610");
  assert.equal(_internal.normalizeBase("https://m2.example.com/v1/"), "https://m2.example.com");
  assert.equal(_internal.normalizeBase("https://m2.example.com/V1"), "https://m2.example.com");
  assert.equal(_internal.normalizeBase("ftp://x"), null);
  assert.equal(_internal.normalizeBase("127.0.0.1:18610"), null);
});

test("normalizeKey and isValidKey: strips Bearer prefix, rejects empty/whitespace", () => {
  assert.equal(_internal.normalizeKey("  Bearer m2a-abc  "), "m2a-abc");
  assert.equal(_internal.isValidKey("m2a-abc"), true);
  assert.equal(_internal.isValidKey("Bearer m2a-abc"), true);
  assert.equal(_internal.isValidKey(""), false);
  assert.equal(_internal.isValidKey("m2a abc"), false);
  assert.equal(_internal.isValidKey(undefined), false);
});

test("resolveCtx: api key or oauth access, metadata baseURL wins, fallback supported", () => {
  assert.deepEqual(
    _internal.resolveCtx({ key: "Bearer k", metadata: { baseURL: "http://box:1/v1" } }),
    { base: "http://box:1", key: "k" },
  );
  assert.deepEqual(
    _internal.resolveCtx({ type: "oauth", access: "m2a-oauth", metadata: { baseURL: "http://box:2" } }),
    { base: "http://box:2", key: "m2a-oauth" },
  );
  assert.deepEqual(
    _internal.resolveCtx({ key: "k" }),
    { base: _internal.DEFAULT_BASE, key: "k" },
  );
  assert.equal(_internal.resolveCtx(undefined), null);
  assert.equal(_internal.resolveCtx({ key: " " }), null);
  assert.equal(_internal.resolveCtx({ key: "k", metadata: { baseURL: "bad" } }), null);
});

test("staticModels: chat models have tool_call + text/image input; image/video have native modalities", () => {
  const m = _internal.staticModels();
  assert.ok(m["muse-chat"] && m["gpt-4o"] && m["gpt-5"]);
  assert.equal(m["muse-chat"].limit.context, 131072);
  assert.equal(m["muse-chat"].limit.output, 16384);
  assert.equal(m["muse-chat"].tool_call, true);
  assert.deepEqual(m["muse-chat"].modalities, { input: ["text", "image"], output: ["text"] });

  assert.ok(m["muse-image"] && m["dall-e-3"] && m["gpt-image-1"]);
  assert.equal(m["muse-image"].tool_call, false);
  assert.deepEqual(m["muse-image"].modalities.output, ["image"]);

  assert.ok(m["muse-video"] && m["sora"]);
  assert.equal(m["muse-video"].tool_call, false);
  assert.deepEqual(m["muse-video"].modalities.output, ["video"]);
  assert.deepEqual(m["muse-tts"].modalities, { input: ["text"], output: ["audio"] });
});

test("mapModels: reuses base entries, classifies new ids by row.kind, falls back on empty", () => {
  const base = _internal.staticModels();
  const list = [
    { id: "muse-chat", kind: "chat" },
    { id: "brand-new-chat", kind: "chat" },
    { id: "brand-new-img", kind: "image" },
    { id: "brand-new-vid", kind: "video" },
    { id: "new-voice", kind: "audio" },
    "plain-string-id",
    { nope: 1 },
  ];
  const out = _internal.mapModels(list, base);
  assert.deepEqual(out["muse-chat"], base["muse-chat"]);
  assert.notEqual(out["muse-chat"], base["muse-chat"]);
  assert.equal(out["brand-new-chat"].tool_call, true);
  assert.deepEqual(out["brand-new-img"].modalities.output, ["image"]);
  assert.equal(out["brand-new-img"].tool_call, false);
  assert.deepEqual(out["brand-new-vid"].modalities.output, ["video"]);
  assert.deepEqual(out["new-voice"].modalities.output, ["audio"]);
  assert.equal(out["plain-string-id"].name, "plain-string-id → Muse Chat");
  assert.ok(!("nope" in out));
  assert.equal(_internal.mapModels(undefined, base), null);
  assert.equal(_internal.mapModels([], base), null);
  assert.equal(_internal.mapModels("garbage", base), null);
});

test("forwardHeaders: adds Authorization, keeps existing, strips duplicate Bearer", () => {
  const h = _internal.forwardHeaders({ headers: { "x-a": "1" } }, "Bearer m2a-k");
  assert.equal(h.get("authorization"), "Bearer m2a-k");
  assert.equal(h.get("x-a"), "1");
  const replaced = _internal.forwardHeaders(
    { headers: { Authorization: "Bearer old" } },
    "m2a-new",
  );
  assert.equal(replaced.get("authorization"), "Bearer m2a-new");
});

test("sanitizeHeaders drops length/encoding, keeps content-type", () => {
  const h = _internal.sanitizeHeaders(new Headers({
    "content-type": "text/event-stream",
    "content-length": "123",
    "content-encoding": "gzip",
  }));
  assert.equal(h.get("content-type"), "text/event-stream");
  assert.equal(h.get("content-length"), null);
  assert.equal(h.get("content-encoding"), null);
});

test("errorResponse: OpenAI-style body, exact status", async () => {
  const res = _internal.errorResponse(502, "服务没起来", "bridge_unreachable");
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error.code, "bridge_unreachable");
  assert.equal(body.error.message, "服务没起来");
});

test("checkRefs & normalizeRefs: validates count, reads local file to data URL, enforces size cap", async () => {
  assert.equal(_internal.checkRefs(["a", "b", "c", "d"]), undefined);
  assert.match(_internal.checkRefs(["1", "2", "3", "4", "5"]), /最多 4 张/);
  assert.match(_internal.checkRefs("not-array"), /字符串数组/);

  const dir = mkdtempSync(join(tmpdir(), "musebridge-test-"));
  try {
    const pngPath = join(dir, "tiny.png");
    writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const ok = await _internal.normalizeRefs([
      "https://example.com/a.png",
      pngPath,
      "data:image/png;base64,iVBORw==",
    ]);
    assert.equal(ok.error, undefined);
    assert.equal(ok.failed.length, 0);
    assert.equal(ok.refs[0], "https://example.com/a.png");
    assert.ok(ok.refs[1].startsWith("data:image/png;base64,"));
    assert.equal(ok.refs[2], "data:image/png;base64,iVBORw==");

    const tooBig = await _internal.normalizeRefs([pngPath], { maxImageBytes: 2 });
    assert.match(tooBig.error, /超过单张上限/);

    const missing = await _internal.normalizeRefs([join(dir, "nope.png")]);
    assert.equal(missing.failed.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("login cookie helpers: filters muse.ai domain, checks essentials, computes deterministic fingerprint", () => {
  const raw = [
    { domain: ".muse.ai", name: "hatch_sess", value: "sess123", expires: 1900000000.5 },
    { domain: "www.muse.ai", name: "hatch_vml", value: "vml456" },
    { domain: ".google.com", name: "NID", value: "ignore" },
  ];
  const picked = _internal.pickMuseCookies(raw);
  assert.equal(picked.length, 2);
  assert.deepEqual(_internal.missingEssentials(picked), []);
  assert.deepEqual(_internal.missingEssentials([{ domain: "muse.ai", name: "other", value: "1" }]), ["hatch_sess"]);
  assert.deepEqual(_internal.toCookieMap(picked), { hatch_sess: "sess123", hatch_vml: "vml456" });
  assert.deepEqual(_internal.toCookieExpires(picked), { hatch_sess: 1900000000 });
  const fp1 = _internal.fingerprint(picked);
  const fp2 = _internal.fingerprint([...picked].reverse());
  assert.equal(fp1.length, 32);
  assert.equal(fp1, fp2);
});

test("buildTools: builds JSON Schema without SDK and Zod args when SDK is present", async () => {
  const noSdk = await _internal.buildTools({ sdk: null });
  assert.deepEqual(Object.keys(noSdk).sort(), [
    "generate_image",
    "generate_speech",
    "generate_video",
    "image_status",
    "speech_status",
    "video_status",
  ]);
  assert.equal(noSdk.generate_image.args.type, "object");
  assert.deepEqual(noSdk.generate_image.args.required, ["prompt"]);
  assert.deepEqual(noSdk.generate_speech.args.required, ["input"]);

  // Minimal mock of @opencode-ai/plugin tool() + schema
  const fakeZod = (kind) => ({
    kind,
    isOptional: false,
    describe(d) { return { ...this, description: d }; },
    optional() { return { ...this, isOptional: true }; },
  });
  const fakeTool = (def) => ({ __fromSdk: true, ...def });
  fakeTool.schema = {
    string: () => fakeZod("string"),
    number: () => fakeZod("number"),
    boolean: () => fakeZod("boolean"),
    array: (item) => fakeZod(`array<${item.kind}>`),
  };
  const withSdk = await _internal.buildTools({ sdk: { tool: fakeTool } });
  assert.equal(withSdk.generate_image.__fromSdk, true);
  assert.equal(withSdk.generate_image.args.prompt.kind, "string");
  assert.equal(withSdk.generate_image.args.prompt.isOptional, false);
  assert.equal(withSdk.generate_image.args.reference_images.isOptional, true);
  assert.equal(withSdk.generate_speech.args.speakers.kind, "array<string>");
});

test("browserOptions & noDesktop & browserArgs: deduplicates browsers, detects headless Linux, builds hardened flags", () => {
  const fakeInstalled = new Set([
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/microsoft-edge",
    "/opt/custom/brave-browser",
  ]);
  const opts = _internal.browserOptions(
    { PATH: "/usr/bin", MUSE_CHROME: "/opt/custom/brave-browser" },
    "linux",
    (p) => fakeInstalled.has(p.replaceAll("\\", "/")),
  );
  assert.equal(opts.length, 3);
  assert.equal(opts[0].value, "/opt/custom/brave-browser");
  assert.match(opts[0].label, /Brave/);
  assert.equal(opts[1].label, "Google Chrome");
  assert.equal(opts[2].label, "Microsoft Edge");

  assert.equal(_internal.noDesktop("linux", {}), true);
  assert.equal(_internal.noDesktop("linux", { DISPLAY: ":0" }), false);
  assert.equal(_internal.noDesktop("linux", { WAYLAND_DISPLAY: "wayland-0" }), false);
  assert.equal(_internal.noDesktop("darwin", {}), false);

  const directArgs = _internal.browserArgs({ port: 9222, profileDir: "/tmp/p", proxy: "direct", url: "https://muse.ai/", os: "darwin" });
  assert.ok(directArgs.includes("--no-proxy-server"));
  assert.ok(directArgs.includes("--use-mock-keychain"));
  assert.ok(directArgs.includes("--disable-component-update"));
  assert.equal(directArgs.at(-1), "https://muse.ai/");

  const proxiedArgs = _internal.browserArgs({ port: 9222, profileDir: "/tmp/p", proxy: "http://127.0.0.1:7890/", os: "darwin" });
  assert.ok(proxiedArgs.includes("--proxy-server=http://127.0.0.1:7890"));
});

test("hasExtraSessionCookies & structuredWindows: validates extra cookies and filters malformed quota meters", () => {
  assert.equal(_internal.hasExtraSessionCookies([{ name: "hatch_sess", value: "1" }]), false);
  assert.equal(_internal.hasExtraSessionCookies([
    { name: "hatch_sess", value: "1" },
    { name: "hatch_gw", value: "2" },
    { name: "hatch_vml", value: "3" },
  ]), true);

  const valid = _internal.structuredWindows([
    { name: "每周额度", used: 42 },
    { name: "", used: 10 },
    { name: "bad-high", used: 101 },
    { name: "bad-nan", used: Number.NaN },
    null,
  ]);
  assert.deepEqual(valid, [{ name: "每周额度", used: 42 }]);
});

test("formatTaskView: validates body object, status, returned task_id, and timeout statuses", () => {
  const mapDone = (b) => ({ task_id: "tts-1", url: b?.result?.url });

  // Valid matching id, matching task_id, and omitted id/task_id
  const okWithId = JSON.parse(_internal.formatTaskView(
    { id: "tts-1", status: "succeeded", result: { url: "https://example.com/1.mp3" } },
    "tts-1",
    mapDone,
  ));
  assert.equal(okWithId.ok, true);
  assert.equal(okWithId.status, "completed");
  assert.equal(okWithId.url, "https://example.com/1.mp3");

  const okWithTaskId = JSON.parse(_internal.formatTaskView(
    { task_id: "tts-1", status: "running", progress: 40 },
    "tts-1",
    mapDone,
  ));
  assert.equal(okWithTaskId.ok, true);
  assert.equal(okWithTaskId.status, "running");
  assert.equal(okWithTaskId.progress, 40);

  const okOmittedId = JSON.parse(_internal.formatTaskView(
    { status: "succeeded", result: { url: "https://example.com/2.mp3" } },
    "tts-1",
    mapDone,
  ));
  assert.equal(okOmittedId.ok, true);
  assert.equal(okOmittedId.url, "https://example.com/2.mp3");

  // Mismatched id / task_id
  const mismatchId = JSON.parse(_internal.formatTaskView(
    { id: "tts-2", status: "succeeded", result: { url: "https://example.com/wrong.mp3" } },
    "tts-1",
    mapDone,
  ));
  assert.equal(mismatchId.ok, false);
  assert.equal(mismatchId.task_id, "tts-1");
  assert.equal(mismatchId.returned_task_id, "tts-2");
  assert.match(mismatchId.error, /不匹配/);

  const mismatchTaskId = JSON.parse(_internal.formatTaskView(
    { task_id: "tts-9", status: "queued" },
    "tts-1",
    mapDone,
  ));
  assert.equal(mismatchTaskId.ok, false);
  assert.equal(mismatchTaskId.returned_task_id, "tts-9");

  // Timeout terminal statuses
  for (const status of ["timeout", "timed_out"]) {
    const timedOut = JSON.parse(_internal.formatTaskView(
      { id: "tts-1", status, error: "upstream timed out" },
      "tts-1",
      mapDone,
    ));
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.status, status);
    assert.equal(timedOut.error, "upstream timed out");
  }

  // Invalid bodies: null, array, missing/non-string status
  for (const badBody of [null, undefined, [], "plain", {}, { status: "" }, { status: 123 }]) {
    const res = JSON.parse(_internal.formatTaskView(badBody, "tts-1", mapDone));
    assert.equal(res.ok, false);
    assert.equal(res.task_id, "tts-1");
  }
});
