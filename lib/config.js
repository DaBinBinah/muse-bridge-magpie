// Shared configuration, normalization, and HTTP helpers for MuseBridge.
// Zero runtime dependencies; works in both Node (>= 18) and Bun.

export const PROVIDER_ID = "musebridge";
export const PROVIDER_NAME = "MuseBridge (muse.ai)";
export const DEFAULT_BASE = "http://127.0.0.1:18610";

// MuseBridge /v1/images/generations allows at most 4 reference images.
export const MAX_REFERENCE_IMAGES = 4;
export const MAX_REFERENCE_IMAGE_BYTES = 40 * 1024 * 1024;
export const MAX_REFERENCE_TOTAL_BYTES = 100 * 1024 * 1024;

const MIB = 1024 * 1024;

export function formatBytes(n) {
  if (n >= MIB) return `${(n / MIB).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}

/**
 * Trim a server address, strip trailing slashes and accidental `/v1` suffix.
 * Empty input falls back to DEFAULT_BASE. Returns null when not http(s).
 */
export function normalizeBase(v) {
  const s = String(v ?? "").trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
  if (!s) return DEFAULT_BASE;
  return /^https?:\/\/.+/i.test(s) ? s : null;
}

/** Strict URL validator for interactive prompts (empty is allowed → default). */
export function validateBasePrompt(v) {
  const raw = String(v ?? "").trim();
  if (!raw) return undefined;
  return normalizeBase(raw) === null ? "需为 http(s):// 开头的服务地址" : undefined;
}

/** Trim an API key and strip an accidental `Bearer ` prefix. */
export function normalizeKey(v) {
  if (typeof v !== "string") return "";
  return v.trim().replace(/^Bearer\s+/i, "").trim();
}

/** Non-empty, no whitespace — enough for a bearer token. */
export function isValidKey(v) {
  const s = normalizeKey(v);
  return s.length > 0 && !/\s/.test(s);
}

/**
 * Extract `{ base, key }` from a Magpie auth record (`api` or `oauth`) plus
 * optional fallback config. Returns null when the key or base URL is unusable.
 */
export function resolveCtx(auth, fallback = {}) {
  const rawKey = auth?.key ?? auth?.access ?? fallback?.apiKey ?? "";
  if (!isValidKey(rawKey)) return null;
  const rawBase = auth?.metadata?.baseURL ?? auth?.metadata?.baseUrl ?? fallback?.baseUrl ?? "";
  const base = normalizeBase(rawBase);
  return base ? { base, key: normalizeKey(rawKey) } : null;
}

/**
 * Resolve MuseBridge connection config for tools / browser login.
 * Precedence: plugin options → input.magpie.option() → env → lastCtx (from auth).
 */
export function resolvePluginConfig({ options, input, lastCtx } = {}) {
  const opt = options && typeof options === "object" ? options : {};
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : "");

  let fromMagpie = { baseUrl: "", apiKey: "" };
  try {
    fromMagpie = {
      baseUrl: str(input?.magpie?.option?.("baseUrl") ?? input?.magpie?.option?.("baseURL")),
      apiKey: str(input?.magpie?.option?.("apiKey")),
    };
  } catch {
    // OpenCode or older Magpie hosts without option()
  }

  const rawBase =
    str(opt.baseUrl ?? opt.baseURL)
    || fromMagpie.baseUrl
    || str(process.env.MUSE2API_BASE_URL ?? process.env.MUSE2API_BASE)
    || str(lastCtx?.base);

  const rawKey =
    str(opt.apiKey)
    || fromMagpie.apiKey
    || str(process.env.MUSE2API_KEY)
    || str(lastCtx?.key);

  const baseUrl = rawBase ? normalizeBase(rawBase) : DEFAULT_BASE;
  const apiKey = normalizeKey(rawKey);
  return { baseUrl: baseUrl ?? "", apiKey };
}

export function authHeaders(key, extra = {}) {
  return {
    Authorization: `Bearer ${normalizeKey(key)}`,
    "content-type": "application/json",
    ...extra,
  };
}

export function pickError({ status, body, text } = {}) {
  const msg =
    body?.error?.message
    ?? (typeof body?.error === "string" ? body.error : undefined)
    ?? body?.detail
    ?? body?.message;
  if (typeof msg === "string" && msg.trim()) return msg.trim();
  if (typeof text === "string" && text.trim()) return text.trim().slice(0, 300);
  return status ? `HTTP ${status}` : "unknown error";
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("aborted"));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function requestJson(url, init = {}, ctx = undefined, timeoutMs = 30_000) {
  const timeout = AbortSignal.timeout(Math.max(1_000, Number(timeoutMs) || 30_000));
  const signal = ctx?.abort ? AbortSignal.any([ctx.abort, timeout]) : timeout;
  let res;
  try {
    res = await fetch(url, { ...init, signal });
  } catch (err) {
    return { ok: false, status: 0, error: err?.message ?? String(err), body: null, text: "" };
  }
  const text = await res.text().catch(() => "");
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { ok: res.ok, status: res.status, body, text, headers: res.headers };
}
