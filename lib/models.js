// Model catalog and /v1/models mapping for MuseBridge.
//
// MuseBridge (DaBinBinah/muse-bridge) exposes chat, image, video and audio models
// (each with a `kind` field on GET /v1/models). Declaring image/video models
// with proper `modalities` lets Magpie's Settings -> Models -> Image Model
// picker discover them natively, while chat models declare text+image input
// and emulated tool_call support.

export const CONTEXT_LIMIT = 131072;
export const OUTPUT_LIMIT = 16384;
export const MEDIA_CONTEXT_LIMIT = 32768;
export const MEDIA_OUTPUT_LIMIT = 8192;

export const MODEL_LIMIT = { context: CONTEXT_LIMIT, output: OUTPUT_LIMIT };
export const MEDIA_LIMIT = { context: MEDIA_CONTEXT_LIMIT, output: MEDIA_OUTPUT_LIMIT };

const ZERO_COST = { input: 0, output: 0, cache_read: 0, cache_write: 0 };

function chatEntry(name) {
  return {
    name,
    reasoning: false,
    attachment: true,
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    limit: { ...MODEL_LIMIT },
    cost: { ...ZERO_COST },
  };
}

function imageEntry(name) {
  return {
    name,
    reasoning: false,
    attachment: true,
    tool_call: false,
    modalities: { input: ["text", "image"], output: ["image"] },
    limit: { ...MEDIA_LIMIT },
    cost: { ...ZERO_COST },
  };
}

function videoEntry(name) {
  return {
    name,
    reasoning: false,
    attachment: true,
    tool_call: false,
    modalities: { input: ["text", "image"], output: ["video"] },
    limit: { ...MEDIA_LIMIT },
    cost: { ...ZERO_COST },
  };
}

function speechEntry(name) {
  return {
    name,
    reasoning: false,
    attachment: false,
    tool_call: false,
    modalities: { input: ["text"], output: ["audio"] },
    limit: { ...MEDIA_LIMIT },
    cost: { ...ZERO_COST },
  };
}

export const STATIC_CATALOG = {
  "muse-tts": speechEntry("Muse Speech (单人 / 多人配音)"),
  "muse-chat": chatEntry("Muse Chat (默认)"),
  "gpt-4o": chatEntry("gpt-4o → Muse Chat"),
  "gpt-4o-mini": chatEntry("gpt-4o-mini → Muse Chat"),
  "gpt-4.1": chatEntry("gpt-4.1 → Muse Chat"),
  "gpt-5": chatEntry("gpt-5 → Muse Chat"),
  "claude-sonnet-4": chatEntry("claude-sonnet-4 → Muse Chat"),
  "deepseek-chat": chatEntry("deepseek-chat → Muse Chat"),
  "muse-image": imageEntry("Muse Image (文生图 / 图生图)"),
  "dall-e-3": imageEntry("dall-e-3 → Muse Image"),
  "gpt-image-1": imageEntry("gpt-image-1 → Muse Image"),
  "muse-video": videoEntry("Muse Video (文生视频 / 首帧生视频)"),
  "sora": videoEntry("sora → Muse Video"),
};

const KNOWN_IMAGE_IDS = new Set(["muse-image", "dall-e-3", "gpt-image-1"]);
const KNOWN_VIDEO_IDS = new Set(["muse-video", "sora"]);

function cloneEntry(entry) {
  return {
    ...entry,
    ...(entry.limit ? { limit: { ...entry.limit } } : {}),
    ...(entry.cost ? { cost: { ...entry.cost } } : {}),
    ...(entry.modalities
      ? {
          modalities: {
            input: [...(entry.modalities.input ?? [])],
            output: [...(entry.modalities.output ?? [])],
          },
        }
      : {}),
  };
}

export function staticModels() {
  const out = {};
  for (const [id, entry] of Object.entries(STATIC_CATALOG)) {
    out[id] = cloneEntry(entry);
  }
  return out;
}

function inferKind(row, id) {
  const k = typeof row === "object" && row ? row.kind : undefined;
  if (k === "image" || k === "video" || k === "chat" || k === "audio") return k;
  if (id === "muse-tts") return "audio";
  if (KNOWN_IMAGE_IDS.has(id)) return "image";
  if (KNOWN_VIDEO_IDS.has(id)) return "video";
  return "chat";
}

/**
 * Convert `/v1/models` rows into Magpie catalog entries, reusing `base` entries
 * for known ids and classifying newly discovered models by `row.kind`.
 * Returns null on empty/invalid list so callers fall back to the static catalog.
 */
export function mapModels(list, base = {}) {
  if (!Array.isArray(list) || !list.length) return null;
  const out = {};
  for (const row of list) {
    const id = typeof row === "string" ? row : row?.id;
    if (!id || typeof id !== "string" || out[id]) continue;
    if (base[id]) {
      out[id] = cloneEntry(base[id]);
      continue;
    }
    const kind = inferKind(row, id);
    if (kind === "image") out[id] = imageEntry(`${id} → Muse Image`);
    else if (kind === "video") out[id] = videoEntry(`${id} → Muse Video`);
    else if (kind === "audio") out[id] = speechEntry(`${id} → Muse Speech`);
    else out[id] = chatEntry(`${id} → Muse Chat`);
  }
  return Object.keys(out).length ? out : null;
}
