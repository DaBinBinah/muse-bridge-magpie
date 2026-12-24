// Media generation tools for MuseBridge (adapted from MIT-licensed
// magpie-plugin-muse2api, wired directly to DaBinBinah/muse-bridge endpoints).
//
// Tools exposed to Magpie / OpenCode agents:
//   - generate_image  → POST /v1/images/generations (async: true)
//   - image_status    → GET  /v1/images/generations/{task_id} (bounded short poll)
//   - generate_video  → POST /v1/videos
//   - video_status    → GET  /v1/videos/{task_id} (single-shot query)
//   - generate_speech → POST /v1/audio/speech (async: true)
//   - speech_status   → GET  /v1/audio/speech/{task_id}

import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  MAX_REFERENCE_IMAGES,
  MAX_REFERENCE_IMAGE_BYTES,
  MAX_REFERENCE_TOTAL_BYTES,
  authHeaders,
  formatBytes,
  pickError,
  requestJson,
  resolvePluginConfig,
  sleep,
} from "./config.js";

const IMAGE_MODEL = "muse-image";
const VIDEO_MODEL = "muse-video";
const SPEECH_MAX_INPUT_LENGTH = 4000;
const SPEECH_MIN_SPEED = 0.5;
const SPEECH_MAX_SPEED = 2;
const DONE_STATUSES = new Set(["completed", "succeeded", "success"]);
const FAIL_STATUSES = new Set(["failed", "error", "cancelled", "canceled", "timeout", "timed_out"]);
const PENDING_HINT = "任务仍在生成，稍后传同一个 task_id 再次查询";

const isJsonObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function extractTaskError(body) {
  const msg =
    body?.error?.message
    ?? (typeof body?.error === "string" ? body.error : undefined)
    ?? body?.detail
    ?? body?.message;
  return typeof msg === "string" && msg.trim() ? msg.trim() : "生成失败";
}

const REF_LIMIT_TEXT =
  `最多 ${MAX_REFERENCE_IMAGES} 张，单张 ≤${formatBytes(MAX_REFERENCE_IMAGE_BYTES)}、合计 ≤${formatBytes(MAX_REFERENCE_TOTAL_BYTES)}`;

const okJson = (payload) => JSON.stringify({ ok: true, ...payload });
const failJson = (payload) => JSON.stringify({ ok: false, ...payload });

export const TOOL_SCHEMAS = {
  generate_speech: {
    input: {
      type: "string",
      required: true,
      maxLength: SPEECH_MAX_INPUT_LENGTH,
      description: "朗读正文，或每行一条的「角色：台词」，最多 4000 字符",
    },
    voice: { type: "string", description: "单人音色，如 Calming Shawl。与 speakers 互斥" },
    speakers: {
      type: "array",
      items: { type: "string" },
      minItems: 2,
      description: "多人配音的角色和音色，例如 [\"小林=Calming Shawl\", \"阿远=Dramatic Thundercloud\"]",
    },
    language: { type: "string", description: "语言代码，中文用 zh，默认跟随正文" },
    speed: {
      type: "number",
      minimum: SPEECH_MIN_SPEED,
      maximum: SPEECH_MAX_SPEED,
      description: "语速倍率 0.5 到 2，默认 1",
    },
  },
  speech_status: {
    task_id: { type: "string", required: true, description: "generate_speech 返回的 task_id" },
  },
  generate_image: {
    prompt: { type: "string", required: true, description: "图片描述（越具体越好）" },
    size: { type: "string", description: "尺寸，例如 1024x1024；不填由上游决定" },
    n: { type: "number", description: "生成张数（1-4），默认 1" },
    background: {
      type: "string",
      description: "背景模式：auto / opaque / transparent（transparent 会本地抠图返回透明 PNG）",
    },
    reference_images: {
      type: "array",
      items: { type: "string" },
      description: `参考图（${REF_LIMIT_TEXT}）：http(s) URL、data URL 或本地文件路径，用于图生图`,
    },
    model: { type: "string", description: `模型，默认 ${IMAGE_MODEL}` },
  },
  image_status: {
    task_id: { type: "string", required: true, description: "generate_image 返回的 task_id" },
    wait_seconds: { type: "number", description: "最多轮询等待秒数，默认 40，上限 40" },
  },
  generate_video: {
    prompt: { type: "string", required: true, description: "视频描述（画面、镜头、动作）" },
    duration: { type: "number", description: "时长（秒，1-60），不填由上游决定" },
    size: { type: "string", description: "分辨率，例如 1280x720" },
    first_frame: {
      type: "string",
      description: `首帧参考图（单张 ≤${formatBytes(MAX_REFERENCE_IMAGE_BYTES)}）：http(s) URL、data URL 或本地文件路径`,
    },
    model: { type: "string", description: `模型，默认 ${VIDEO_MODEL}` },
  },
  video_status: {
    task_id: { type: "string", required: true, description: "generate_video 返回的 task_id" },
  },
};

export function toJsonSchema(spec) {
  const properties = {};
  const required = [];
  for (const [key, value] of Object.entries(spec)) {
    const { required: isRequired, ...rest } = value;
    properties[key] = rest;
    if (isRequired) required.push(key);
  }
  return { type: "object", properties, required, additionalProperties: false };
}

export function toZod(spec, schema) {
  const out = {};
  for (const [key, value] of Object.entries(spec)) {
    let z;
    if (value.type === "array") {
      z = schema.array(schema.string());
      if (value.minItems !== undefined && typeof z.min === "function") z = z.min(value.minItems);
    } else if (value.type === "number") {
      z = schema.number();
      if (value.minimum !== undefined && typeof z.min === "function") z = z.min(value.minimum);
      if (value.maximum !== undefined && typeof z.max === "function") z = z.max(value.maximum);
    } else if (value.type === "boolean") {
      z = schema.boolean();
    } else {
      z = schema.string();
      if (value.maxLength !== undefined && typeof z.max === "function") z = z.max(value.maxLength);
    }
    if (value.description) z = z.describe(value.description);
    if (!value.required) z = z.optional();
    out[key] = z;
  }
  return out;
}

const isRemote = (v) => /^https?:\/\//i.test(v);
const isData = (v) => /^data:/i.test(v);

function dataUrlBytes(value) {
  const comma = value.indexOf(",");
  if (comma < 0) return 0;
  const payload = value.slice(comma + 1);
  if (!/;base64/i.test(value.slice(0, comma))) return Buffer.byteLength(payload);
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

export function checkRefs(rawRefs, maxCount = MAX_REFERENCE_IMAGES) {
  if (rawRefs === undefined || rawRefs === null) return undefined;
  if (!Array.isArray(rawRefs)) return "reference_images 必须是字符串数组";
  if (rawRefs.length > maxCount) {
    return `参考图最多 ${maxCount} 张（当前 ${rawRefs.length} 张）`;
  }
  return undefined;
}

/**
 * Normalize image references: keep http(s) and data URLs as-is, read local
 * files into base64 data URLs with per-image and total byte limits.
 */
export async function normalizeRefs(refs, limits = {}) {
  const maxImage = limits.maxImageBytes ?? MAX_REFERENCE_IMAGE_BYTES;
  const maxTotal = limits.maxTotalBytes ?? MAX_REFERENCE_TOTAL_BYTES;
  const out = [];
  const failed = [];
  let total = 0;

  if (!Array.isArray(refs)) return { refs: out, failed, error: undefined };

  for (const raw of refs) {
    const value = String(raw ?? "").trim();
    if (!value) continue;

    let bytes = 0;
    let normalized = value;
    if (isRemote(value)) {
      out.push(value);
      continue;
    } else if (isData(value)) {
      bytes = dataUrlBytes(value);
    } else {
      try {
        const abs = resolve(value);
        const info = await stat(abs);
        if (info.size > maxImage) {
          return {
            refs: out,
            failed,
            error: `参考图 ${value.slice(0, 80)} 超过单张上限 ${formatBytes(maxImage)}（当前 ${formatBytes(info.size)}）`,
          };
        }
        if (total + info.size > maxTotal) {
          return {
            refs: out,
            failed,
            error: `参考图合计超过 ${formatBytes(maxTotal)} 上限（累计 ${formatBytes(total + info.size)}）`,
          };
        }
        const buf = await readFile(abs);
        bytes = buf.length;
        const ext = extname(value).toLowerCase();
        const mime =
          ext === ".png" ? "image/png"
          : ext === ".webp" ? "image/webp"
          : ext === ".gif" ? "image/gif"
          : "image/jpeg";
        normalized = `data:${mime};base64,${buf.toString("base64")}`;
      } catch (err) {
        failed.push({ value, error: err?.message ?? String(err) });
        continue;
      }
    }

    if (bytes > maxImage) {
      return {
        refs: out,
        failed,
        error: `参考图 ${value.slice(0, 80)} 超过单张上限 ${formatBytes(maxImage)}（当前 ${formatBytes(bytes)}）`,
      };
    }
    total += bytes;
    if (total > maxTotal) {
      return {
        refs: out,
        failed,
        error: `参考图合计超过 ${formatBytes(maxTotal)} 上限（累计 ${formatBytes(total)}）`,
      };
    }
    out.push(normalized);
  }

  return { refs: out, failed, error: undefined };
}

function extractImageCompleted(taskId, body) {
  const resultData = Array.isArray(body?.result?.data) ? body.result.data : null;
  const topData = Array.isArray(body?.data) ? body.data : null;
  const items = resultData ?? topData ?? [];
  const first = items[0];
  const urls = items.map((item) => item?.url).filter(Boolean);
  const url = first?.url ?? body?.result?.url ?? body?.url;
  return {
    task_id: taskId,
    url,
    ...(urls.length > 1 ? { urls } : {}),
    ...(first?.revised_prompt ? { revised_prompt: first.revised_prompt } : {}),
  };
}

function extractMediaCompleted(taskId, body) {
  const result = body?.result && typeof body.result === "object" ? body.result : {};
  const url = result.url ?? body?.url ?? body?.video?.url;
  return {
    task_id: taskId,
    url,
    ...(result.mime ? { mime: result.mime } : {}),
    ...(result.width ? { width: result.width } : {}),
    ...(result.height ? { height: result.height } : {}),
  };
}

export function formatTaskView(body, taskId, mapCompleted) {
  if (!isJsonObject(body)) {
    return failJson({
      task_id: taskId,
      error: "查询失败：上游返回了无效的任务响应",
    });
  }
  const returnedId = body.id ?? body.task_id;
  if (returnedId !== undefined && returnedId !== null) {
    if (String(returnedId).trim() !== String(taskId ?? "").trim()) {
      return failJson({
        task_id: taskId,
        returned_task_id: returnedId,
        error: `任务回执 ID 不匹配：期望 ${taskId}，实际返回 ${returnedId}`,
      });
    }
  }
  const status = typeof body.status === "string" ? body.status.trim() : "";
  if (!status) {
    return failJson({
      task_id: taskId,
      error: "查询失败：任务响应缺少有效的 status 字段",
    });
  }
  if (DONE_STATUSES.has(status)) {
    const done = mapCompleted(body);
    if (!done.url) {
      return failJson({
        status,
        task_id: taskId,
        error: "任务已完成但未返回 URL（请检查 MuseBridge 的 PUBLIC_BASE 配置）",
      });
    }
    return okJson({ status: "completed", ...done });
  }
  if (FAIL_STATUSES.has(status)) {
    return failJson({
      status,
      task_id: taskId,
      error: extractTaskError(body),
    });
  }
  return okJson({
    status,
    progress: body.progress ?? 0,
    task_id: taskId,
    hint: PENDING_HINT,
  });
}

async function pollImageTask(baseUrl, apiKey, taskId, budgetMs, ctx) {
  const url = `${baseUrl}/v1/images/generations/${encodeURIComponent(taskId)}`;
  const deadline = Date.now() + budgetMs;
  let last = {};

  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) {
      return okJson({
        status: last?.status ?? "queued",
        progress: last?.progress ?? 0,
        task_id: taskId,
        hint: PENDING_HINT,
      });
    }
    const r = await requestJson(url, { headers: authHeaders(apiKey) }, ctx, Math.min(left, 10_000));
    if (r.status === 0) {
      return failJson({ task_id: taskId, error: `查询失败：${r.error}`, baseUrl });
    }
    if (!r.ok) {
      return failJson({
        task_id: taskId,
        http_status: r.status,
        error: `查询失败（HTTP ${r.status}）：${pickError(r)}`,
        baseUrl,
      });
    }
    if (!isJsonObject(r.body)) {
      return failJson({
        task_id: taskId,
        http_status: r.status,
        error: `查询失败：上游返回非 JSON 响应：${r.text.slice(0, 300)}`,
        baseUrl,
      });
    }
    const body = r.body;
    const returnedId = body.id ?? body.task_id;
    const idMismatch = returnedId !== undefined && returnedId !== null
      && String(returnedId).trim() !== String(taskId ?? "").trim();
    const status = typeof body.status === "string" ? body.status.trim() : "";
    if (idMismatch || !status || DONE_STATUSES.has(status) || FAIL_STATUSES.has(status)) {
      return formatTaskView(body, taskId, (b) => extractImageCompleted(taskId, b));
    }
    last = body;
    if (deadline - Date.now() <= 1500) {
      return okJson({
        status,
        progress: body.progress ?? 0,
        task_id: taskId,
        hint: PENDING_HINT,
      });
    }
    try {
      await sleep(1500, ctx?.abort);
    } catch (err) {
      return failJson({ task_id: taskId, error: `已取消：${err?.message ?? err}` });
    }
  }
}

async function queryMediaTask(baseUrl, apiKey, path, taskId, ctx) {
  const url = `${baseUrl}/v1/${path}/${encodeURIComponent(taskId)}`;
  const r = await requestJson(url, { headers: authHeaders(apiKey) }, ctx, 20_000);
  if (r.status === 0) {
    return failJson({ task_id: taskId, error: `查询失败：${r.error}`, baseUrl });
  }
  if (!r.ok) {
    return failJson({
      task_id: taskId,
      http_status: r.status,
      error: `查询失败（HTTP ${r.status}）：${pickError(r)}`,
      baseUrl,
    });
  }
  if (!isJsonObject(r.body)) {
    return failJson({
      task_id: taskId,
      http_status: r.status,
      error: `查询失败：上游返回非 JSON 响应：${r.text.slice(0, 300)}`,
      baseUrl,
    });
  }
  return formatTaskView(r.body, taskId, (b) => extractMediaCompleted(taskId, b));
}

function missingConfigFail() {
  return failJson({
    error: "未配置 MuseBridge 连接信息（baseUrl / apiKey）",
    hint: "请在 Magpie「插件 → 已安装 → MuseBridge → 选项」填写 baseUrl 与 apiKey，或设置环境变量 MUSE2API_BASE_URL / MUSE2API_KEY（也可以先登录 MuseBridge 供应商）",
  });
}

export function makeToolDefinitions({ input, options, getLastCtx } = {}) {
  const ready = () => {
    const cfg = resolvePluginConfig({ options, input, lastCtx: getLastCtx?.() });
    return cfg.baseUrl && cfg.apiKey ? cfg : null;
  };
  const clampWait = (v) => Math.min(Math.max(Number(v ?? 40) || 40, 1), 40);

  async function submitMedia(c, path, body, hint, ctx) {
    const r = await requestJson(
      `${c.baseUrl}/v1/${path}`,
      { method: "POST", headers: authHeaders(c.apiKey), body: JSON.stringify(body) },
      ctx,
    );
    if (r.status === 0) {
      return failJson({ error: `连接失败（${c.baseUrl}）：${r.error}`, baseUrl: c.baseUrl });
    }
    if (!r.ok) {
      return failJson({
        http_status: r.status,
        error: `提交失败（HTTP ${r.status}）：${pickError(r)}`,
        baseUrl: c.baseUrl,
      });
    }
    if (!isJsonObject(r.body)) {
      return failJson({
        http_status: r.status,
        error: `提交失败：上游返回非 JSON 响应：${r.text.slice(0, 300)}`,
        baseUrl: c.baseUrl,
      });
    }
    const taskId = r.body.id ?? r.body.task_id;
    if (!taskId) {
      return failJson({
        error: `提交失败：MuseBridge 未返回 task_id：${r.text.slice(0, 300)}`,
        baseUrl: c.baseUrl,
      });
    }
    const status = typeof r.body.status === "string" ? r.body.status.trim() : "";
    if (FAIL_STATUSES.has(status)) {
      return failJson({
        task_id: taskId,
        status,
        error: extractTaskError(r.body),
        baseUrl: c.baseUrl,
      });
    }
    return okJson({
      task_id: taskId,
      status: status || "queued",
      progress: r.body.progress ?? 0,
      hint,
    });
  }

  function statusTool(name, path, label) {
    return {
      description: `查询 MuseBridge ${label}任务，完成后返回下载 URL。未完成时稍后用同一 task_id 再查。`,
      argsSpec: TOOL_SCHEMAS[name],
      async execute(args, ctx) {
        const c = ready();
        if (!c) return missingConfigFail();
        const taskId = String(args?.task_id ?? "").trim();
        if (!taskId) return failJson({ error: "缺少 task_id", field: "task_id" });
        return queryMediaTask(c.baseUrl, c.apiKey, path, taskId, ctx);
      },
    };
  }

  return {
    generate_image: {
      description:
        "提交一次 MuseBridge 图片生成（文生图/图生图，支持透明背景抠图），立即返回 task_id。随后调用 image_status 取结果。",
      argsSpec: TOOL_SCHEMAS.generate_image,
      async execute(args, ctx) {
        const prompt = String(args?.prompt ?? "").trim();
        if (!prompt) {
          return failJson({ error: "prompt 不能为空：请描述你想生成的画面", field: "prompt" });
        }
        const refErr = checkRefs(args?.reference_images, MAX_REFERENCE_IMAGES);
        if (refErr) return failJson({ error: refErr, field: "reference_images" });

        const c = ready();
        if (!c) return missingConfigFail();

        const body = { prompt, model: args?.model || IMAGE_MODEL, async: true };
        if (args?.size) body.size = String(args.size);
        if (args?.n !== undefined) {
          const n = Math.min(Math.max(Math.round(Number(args.n) || 1), 1), 4);
          body.n = n;
        }
        if (args?.background && ["auto", "opaque", "transparent"].includes(args.background)) {
          body.background = args.background;
        }

        const norm = await normalizeRefs(args?.reference_images);
        if (norm.error) return failJson({ error: norm.error, field: "reference_images" });
        if (norm.failed.length) {
          const detail = norm.failed.map((f) => `${f.value}（${f.error}）`).join("；");
          return failJson({ error: `参考图读取失败：${detail}`, field: "reference_images" });
        }
        if (norm.refs.length === 1) body.image = norm.refs[0];
        else if (norm.refs.length > 1) body.image = norm.refs;

        const r = await requestJson(
          `${c.baseUrl}/v1/images/generations`,
          { method: "POST", headers: authHeaders(c.apiKey), body: JSON.stringify(body) },
          ctx,
        );
        if (r.status === 0) {
          return failJson({ error: `连接失败（${c.baseUrl}）：${r.error}`, baseUrl: c.baseUrl });
        }
        if (!r.ok) {
          return failJson({
            http_status: r.status,
            error: `提交失败（HTTP ${r.status}）：${pickError(r)}`,
            baseUrl: c.baseUrl,
          });
        }
        const taskId = r.body?.id ?? r.body?.task_id;
        if (!taskId) {
          // If an older server ignored async:true and returned synchronous data, return it directly.
          const syncUrl = r.body?.data?.[0]?.url;
          if (syncUrl) {
            return okJson({
              status: "completed",
              url: syncUrl,
              ...(r.body.data[0].revised_prompt ? { revised_prompt: r.body.data[0].revised_prompt } : {}),
            });
          }
          return failJson({
            error: `提交失败：MuseBridge 未返回 task_id：${r.text.slice(0, 300)}`,
            baseUrl: c.baseUrl,
          });
        }
        const status = typeof r.body?.status === "string" ? r.body.status.trim() : "";
        if (FAIL_STATUSES.has(status)) {
          return failJson({
            task_id: taskId,
            status,
            error: extractTaskError(r.body),
            baseUrl: c.baseUrl,
          });
        }
        return okJson({
          task_id: taskId,
          status: status || "queued",
          progress: r.body?.progress ?? 0,
          hint: "调用 image_status 取结果",
        });
      },
    },

    image_status: {
      description:
        "查询 MuseBridge 图片任务（最多等待 wait_seconds 秒轮询）；完成时返回可直接打开的图片 URL。",
      argsSpec: TOOL_SCHEMAS.image_status,
      async execute(args, ctx) {
        const c = ready();
        if (!c) return missingConfigFail();
        const taskId = String(args?.task_id ?? "").trim();
        if (!taskId) return failJson({ error: "缺少 task_id", field: "task_id" });
        return pollImageTask(c.baseUrl, c.apiKey, taskId, clampWait(args?.wait_seconds) * 1000, ctx);
      },
    },

    generate_video: {
      description:
        "提交一次 MuseBridge 视频生成（文生视频/首帧图生视频），立即返回 task_id。视频通常需要数分钟，稍后用 video_status 查询。",
      argsSpec: TOOL_SCHEMAS.generate_video,
      async execute(args, ctx) {
        const prompt = String(args?.prompt ?? "").trim();
        if (!prompt) {
          return failJson({ error: "prompt 不能为空：请描述视频画面、镜头与动作", field: "prompt" });
        }
        const c = ready();
        if (!c) return missingConfigFail();

        const body = { prompt, model: args?.model || VIDEO_MODEL };
        if (args?.duration !== undefined) body.duration = Number(args.duration);
        if (args?.size) body.size = String(args.size);

        if (args?.first_frame) {
          const norm = await normalizeRefs([args.first_frame]);
          if (norm.error) return failJson({ error: norm.error, field: "first_frame" });
          if (norm.failed.length) {
            return failJson({
              error: `首帧读取失败：${norm.failed[0].value}（${norm.failed[0].error}）`,
              field: "first_frame",
            });
          }
          if (norm.refs[0]) body.image = norm.refs[0];
        }

        return submitMedia(c, "videos", body, "调用 video_status 取结果（视频通常需要数分钟，隔一会儿再查）", ctx);
      },
    },

    video_status: statusTool("video_status", "videos", "视频"),

    generate_speech: {
      description: "合成单人旁白或多人对话，返回 task_id。用 speech_status 获取 MP3 链接。",
      argsSpec: TOOL_SCHEMAS.generate_speech,
      async execute(args, ctx) {
        if (typeof args?.input !== "string" || !args.input.trim()) {
          return failJson({ error: "缺少配音正文", field: "input" });
        }
        if (args.input.length > SPEECH_MAX_INPUT_LENGTH) {
          return failJson({ error: `配音正文最多 ${SPEECH_MAX_INPUT_LENGTH} 字符`, field: "input" });
        }
        const { input, voice, language, speed, speakers } = args;
        if (speed !== undefined && speed !== null) {
          if (typeof speed !== "number" || !Number.isFinite(speed) || speed < SPEECH_MIN_SPEED || speed > SPEECH_MAX_SPEED) {
            return failJson({ error: "speed 需为 0.5 到 2 之间的数字", field: "speed" });
          }
        }
        const body = { model: "muse-tts", input, async: true };
        if (language != null) body.language = language;
        if (speed != null) body.speed = speed;
        if (speakers != null) {
          if (voice != null || !Array.isArray(speakers) || speakers.length < 2) {
            return failJson({ error: "多人配音请提供至少两个角色并省略 voice", field: "speakers" });
          }
          body.speakers = Object.create(null);
          for (const binding of speakers) {
            const [role, alias, extra] = String(binding).split("=").map(part => part.trim());
            if (!role || !alias || extra !== undefined || role in body.speakers) {
              return failJson({ error: "请按 角色=音色 填写，角色名不能重复", field: "speakers" });
            }
            body.speakers[role] = alias;
          }
        } else if (voice != null) {
          if (typeof voice !== "string" || !voice.trim()) {
            return failJson({ error: "voice 不能为空白字符串", field: "voice" });
          }
          body.voice = voice.trim();
        }
        const c = ready();
        if (!c) return missingConfigFail();
        return submitMedia(c, "audio/speech", body, "调用 speech_status 获取 MP3", ctx);
      },
    },

    speech_status: statusTool("speech_status", "audio/speech", "配音"),
  };
}

async function loadSdk(input) {
  try {
    return await import("@opencode-ai/plugin");
  } catch {
    // Try host directory fallback
  }
  const dir = typeof input?.directory === "string" ? input.directory : "";
  if (!dir) return null;
  try {
    const entry = join(dir, "plugins", "node_modules", "@opencode-ai", "plugin", "dist", "index.js");
    return await import(pathToFileURL(entry).href);
  } catch {
    return null;
  }
}

export async function buildTools({ input, options, getLastCtx, sdk: sdkOverride } = {}) {
  const definitions = makeToolDefinitions({ input, options, getLastCtx });
  const sdk = sdkOverride !== undefined ? sdkOverride : await loadSdk(input);
  const toolFn = sdk?.tool;
  const schema = sdk?.tool?.schema;

  const out = {};
  for (const [name, def] of Object.entries(definitions)) {
    if (typeof toolFn === "function" && schema) {
      out[name] = toolFn({
        description: def.description,
        args: toZod(def.argsSpec, schema),
        execute: def.execute,
      });
    } else {
      out[name] = {
        description: def.description,
        args: toJsonSchema(def.argsSpec),
        execute: def.execute,
      };
    }
  }
  return out;
}
