// MuseBridge provider plugin for Magpie / OpenCode.
//
// MuseBridge (https://github.com/DaBinBinah/muse-bridge) is an OpenAI-compatible
// reverse proxy for muse.ai with multi-account rotation, dashboard management,
// emulated tool calling, image generation (including transparent cutout) and
// video generation.
//
// Contract notes (https://usemagpie.ai/docs/zh/plugins):
// - Only the plugin entry (`MuseBridge`) and `_internal` are exported; every
//   exported function would otherwise be treated as a plugin.
// - `config` uses ??= so user configuration is never overwritten.
// - Error statuses pass through unchanged: 401 marks sign-in expired, 404
//   rejects the model, and 429/5xx let Magpie fail over.
// - Streamed bodies are forwarded as-is (dropping content-length/encoding).

import {
  DEFAULT_BASE,
  PROVIDER_ID,
  PROVIDER_NAME,
  authHeaders,
  isValidKey,
  normalizeBase,
  normalizeKey,
  pickError,
  resolveCtx,
  resolvePluginConfig,
  validateBasePrompt,
} from "./lib/config.js";
import {
  browserArgs,
  browserCandidates,
  browserOptions,
  buildBrowserLogin,
  fingerprint,
  hasExtraSessionCookies,
  importAccount,
  isMuseCookie,
  missingEssentials,
  noDesktop,
  pickMuseCookies,
  refreshAccount,
  toCookieExpires,
  toCookieMap,
} from "./lib/login.js";
import { mapModels, staticModels } from "./lib/models.js";
import { buildTools, checkRefs, formatTaskView, normalizeRefs, toJsonSchema, toZod } from "./lib/tools.js";

const REFRESH_LEAD_MS = 10 * 60_000;

function structuredWindows(windows) {
  if (!Array.isArray(windows)) return [];
  return windows.filter(
    (item) => item && typeof item.name === "string" && item.name.trim() !== ""
      && typeof item.used === "number" && Number.isFinite(item.used)
      && item.used >= 0 && item.used <= 100,
  );
}

const AUTH_ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCIgd2lkdGg9IjEyOCIgaGVpZ2h0PSIxMjgiPgogIDxkZWZzPgogICAgPGxpbmVhckdyYWRpZW50IGlkPSJnIiB4MT0iMCIgeTE9IjAiIHgyPSIxIiB5Mj0iMSI+CiAgICAgIDxzdG9wIG9mZnNldD0iMCIgc3RvcC1jb2xvcj0iIzcyQjdGRiIvPgogICAgICA8c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiMyNTYzRUIiLz4KICAgIDwvbGluZWFyR3JhZGllbnQ+CiAgPC9kZWZzPgogIDxyZWN0IHdpZHRoPSI2NCIgaGVpZ2h0PSI2NCIgcng9IjE2IiBmaWxsPSJ1cmwoI2cpIi8+CiAgPHBhdGggZD0iTTE3IDQ2VjI0QzI0IDM3LjYgNDAgMzcuNiA0NyAyNFY0NiIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZmZmIiBzdHJva2Utd2lkdGg9IjYiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPgo8L3N2Zz4K";

function isOurs(input) {
  const id =
    input?.model?.providerID
    ?? input?.provider?.info?.id
    ?? input?.message?.model?.providerID
    ?? "";
  return id === PROVIDER_ID || id === `${PROVIDER_ID}-plugin`;
}

function makeLog(input) {
  return (level, message) => {
    try {
      input?.client?.app?.log?.({ level, service: PROVIDER_ID, message });
    } catch {
      // ignore
    }
  };
}

export const MuseBridge = async (input, options) => {
  const log = makeLog(input);
  let lastCtx = null;
  const getLastCtx = () => lastCtx;
  const browsers = browserOptions();

  const hooks = {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] ??= {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        models: staticModels(),
      };
    },

    auth: {
      provider: PROVIDER_ID,
      maxConcurrency: 4,
      icon: AUTH_ICON,
      refreshLead: REFRESH_LEAD_MS,
      methods: [
        {
          type: "api",
          label: "MuseBridge API Key",
          placeholder: "m2a-…（管理面板或服务端 data/api_key 里取）",
          prompts: [
            {
              type: "text",
              key: "baseURL",
              message: "MuseBridge 服务地址（回车用默认）",
              placeholder: DEFAULT_BASE,
              validate: validateBasePrompt,
            },
          ],
        },
        {
          type: "oauth",
          label: "muse.ai 网页登录（自动导入 Cookie 到 MuseBridge）",
          prompts: [
            {
              type: "text",
              key: "baseURL",
              message: "MuseBridge 服务地址（回车用默认）",
              placeholder: DEFAULT_BASE,
              validate: validateBasePrompt,
            },
            {
              type: "password",
              key: "apiKey",
              message: "MuseBridge 管理员/主密钥（已填插件选项时可留空）",
              placeholder: "m2a-…",
            },
            {
              type: "text",
              key: "label",
              message: "账号备注名（可留空）",
              placeholder: "我的 muse.ai 账号",
            },
            ...(browsers.length
              ? [{
                  type: "select",
                  key: "browser",
                  message: "用哪个浏览器登录 muse.ai？（只列本机已装的 Chromium 系）",
                  options: browsers,
                }]
              : []),
          ],
          authorize: buildBrowserLogin({ input, options, getLastCtx, log }),
        },
      ],

      async authorize(inputs) {
        const base = normalizeBase(inputs?.baseURL ?? inputs?.baseUrl);
        if (!base) return { type: "failed", error: "需为 http(s):// 开头的服务地址" };
        const key = normalizeKey(inputs?.apiKey ?? inputs?.key);
        if (!isValidKey(key)) return { type: "failed", error: "请填写有效的 MuseBridge API Key" };

        let res;
        try {
          res = await fetch(`${base}/v1/models`, {
            headers: { Authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(10_000),
          });
        } catch (err) {
          return {
            type: "failed",
            error: `无法连接 MuseBridge 服务（${base}）：${err?.message ?? err}。请确认 muse2api 已启动。`,
          };
        }
        if (res.status === 401 || res.status === 403) {
          return { type: "failed", error: `API Key 无效（MuseBridge 返回 HTTP ${res.status}）` };
        }
        if (!res.ok) {
          return {
            type: "failed",
            error: `MuseBridge 返回 HTTP ${res.status}，请确认地址正确且服务已启动`,
          };
        }
        lastCtx = { base, key };
        return { type: "success", key, metadata: { baseURL: base } };
      },

      async refresh(auth) {
        const fallback = resolvePluginConfig({ options, input, lastCtx });
        const ctx = resolveCtx(auth, fallback);
        if (!ctx) throw Object.assign(new Error("MuseBridge 未登录或 API Key 无效"), { signIn: "expired" });
        return _internal.refreshSession(auth, ctx);
      },

      async usage(getAuth) {
        const auth = await getAuth();
        const fallback = resolvePluginConfig({ options, input, lastCtx });
        const ctx = resolveCtx(auth, fallback);
        if (!ctx) return { error: "MuseBridge 未登录或 API Key 无效", signIn: "expired" };
        return _internal.fetchUsage(ctx);
      },

      async loader(getAuth) {
        const auth = await getAuth();
        const fallback = resolvePluginConfig({ options, input, lastCtx });
        const ctx = resolveCtx(auth, fallback);
        if (!ctx) return {};
        lastCtx = ctx;
        return { baseURL: `${ctx.base}/v1`, fetch: _internal.bridgeFetch.bind(ctx) };
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        const fallback = resolvePluginConfig({ options, input, lastCtx });
        const ctx = auth ? resolveCtx(auth, fallback) : null;
        if (!ctx) return provider.models;
        try {
          const res = await fetch(`${ctx.base}/v1/models`, {
            headers: { Authorization: `Bearer ${ctx.key}` },
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`/v1/models ${res.status}`);
          const body = await res.json();
          const mapped = mapModels(body?.data ?? [], provider.models);
          return mapped ?? provider.models;
        } catch {
          return provider.models;
        }
      },
    },

    "chat.headers": async (chatInput, output) => {
      if (!isOurs(chatInput)) return;
      if (chatInput?.sessionID) {
        output.headers ??= {};
        output.headers["x-muse-session"] = String(chatInput.sessionID);
      }
    },
  };

  try {
    hooks.tool = await buildTools({ input, options, getLastCtx });
  } catch (err) {
    log("warn", `MuseBridge 媒体工具注册失败：${err?.message ?? err}`);
  }

  return hooks;
};

export const _internal = {
  DEFAULT_BASE,
  PROVIDER_ID,
  AUTH_ICON,
  REFRESH_LEAD_MS,
  normalizeBase,
  validateBasePrompt,
  normalizeKey,
  isValidKey,
  resolveCtx,
  resolvePluginConfig,
  staticModels,
  mapModels,
  buildTools,
  checkRefs,
  normalizeRefs,
  formatTaskView,
  toJsonSchema,
  toZod,
  noDesktop,
  browserCandidates,
  browserOptions,
  browserArgs,
  isMuseCookie,
  pickMuseCookies,
  missingEssentials,
  hasExtraSessionCookies,
  toCookieMap,
  toCookieExpires,
  fingerprint,
  importAccount,
  refreshAccount,
  structuredWindows,

  /** Gateway headers + our Authorization; never log them. */
  forwardHeaders(init, key) {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${normalizeKey(key)}`);
    return headers;
  },

  /** Response headers safe to re-emit (no length/encoding after body reuse). */
  sanitizeHeaders(headers) {
    const h = new Headers(headers);
    h.delete("content-length");
    h.delete("content-encoding");
    return h;
  },

  errorResponse(status, message, code) {
    return new Response(
      JSON.stringify({ error: { message, type: "bridge_error", code } }),
      { status, headers: { "content-type": "application/json" } },
    );
  },

  /**
   * Verify (and optionally renew) a MuseBridge sign-in before expiry.
   * Mirrors magpie-muse-web's refresh contract: 401/403 marks signIn expired;
   * temporary network / 5xx failures throw without expiring the sign-in.
   */
  async refreshSession(auth, ctx) {
    let res;
    try {
      res = await fetch(`${ctx.base}/v1/models`, {
        headers: authHeaders(ctx.key),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new Error(`MuseBridge 服务不可达（${ctx.base}）`);
    }
    if (res.status === 401 || res.status === 403) {
      throw Object.assign(new Error(`API Key 已失效（HTTP ${res.status}）`), { signIn: "expired" });
    }
    if (!res.ok) {
      throw new Error(`MuseBridge 会话校验暂不可用（HTTP ${res.status}）`);
    }

    // Best-effort renew on the specific muse.ai account when imported via browser login.
    const accountId = typeof auth?.metadata?.museAccountId === "string"
      ? auth.metadata.museAccountId.trim()
      : "";
    if (accountId) {
      await fetch(`${ctx.base}/admin/accounts/${encodeURIComponent(accountId)}/renew`, {
        method: "POST",
        headers: authHeaders(ctx.key),
        signal: AbortSignal.timeout(8000),
      }).catch(() => {});
    }

    const expires = Date.now() + 7 * 24 * 60 * 60 * 1000;
    return auth?.type === "oauth"
      ? { access: ctx.key, refresh: ctx.key, expires }
      : { expires };
  },

  /**
   * Build a Magpie quota/status card from MuseBridge's /v1/models (auth check)
   * and /readyz (account pool availability & driver status), plus optional
   * structured quota windows from /admin/accounts when available.
   */
  async fetchUsage(ctx) {
    let modelsRes;
    try {
      modelsRes = await fetch(`${ctx.base}/v1/models`, {
        headers: authHeaders(ctx.key),
        signal: AbortSignal.timeout(8000),
      });
    } catch (err) {
      return { error: `无法连接 MuseBridge 服务（${ctx.base}）：${err?.message ?? err}` };
    }
    if (modelsRes.status === 401 || modelsRes.status === 403) {
      return { error: `API Key 无效（HTTP ${modelsRes.status}）`, signIn: "expired" };
    }
    if (!modelsRes.ok) {
      return { error: `MuseBridge 状态异常（HTTP ${modelsRes.status}）` };
    }

    let ready = null;
    try {
      const r = await fetch(`${ctx.base}/readyz`, { signal: AbortSignal.timeout(5000) });
      if (r.ok) ready = await r.json();
    } catch {
      // /readyz is optional on older/custom servers
    }

    const accounts = ready?.accounts;
    const total = Number(accounts?.total ?? 0);
    const available = Number(accounts?.available ?? 0);
    const invalid = Number(accounts?.invalid ?? 0);
    const inflight = Number(accounts?.inflight ?? 0);
    const driverName = typeof ready?.driver?.driver === "string"
      ? ready.driver.driver
      : typeof ready?.driver?.name === "string"
        ? ready.driver.name
        : "";

    const rawWindows = [];
    if (total > 0) {
      const unavailablePct = Math.round(((total - available) / total) * 100);
      rawWindows.push({
        name: `账号池可用 ${available}/${total}${invalid > 0 ? `（失效 ${invalid}）` : ""}${inflight > 0 ? ` · 并发 ${inflight}` : ""}`,
        used: Math.min(100, Math.max(0, unavailablePct)),
      });
    }

    // Best-effort: if the key has admin access and accounts carry cached quota
    // windows (from GET /admin/accounts/{id}/quota), include valid meters too.
    try {
      const accRes = await fetch(`${ctx.base}/admin/accounts`, {
        headers: authHeaders(ctx.key),
        signal: AbortSignal.timeout(4000),
      });
      if (accRes.ok) {
        const accBody = await accRes.json();
        const rows = Array.isArray(accBody?.data) ? accBody.data : [];
        for (const row of rows) {
          const extra = structuredWindows(row?.meta?.quota?.windows);
          for (const w of extra) {
            const prefix = row?.label ? `${row.label} · ` : "";
            rawWindows.push({ ...w, name: `${prefix}${w.name}` });
          }
        }
      }
    } catch {
      // client API keys without admin access simply skip this
    }

    const windows = structuredWindows(rawWindows);

    const plan = driverName
      ? `MuseBridge · ${driverName}`
      : ready?.ready === false
        ? "MuseBridge（无可用账号）"
        : "MuseBridge";

    return {
      plan,
      windows,
      signIn: "kept",
    };
  },

  /**
   * Custom fetch installed by the loader. `this` = { base, key }.
   * Network failures become a 502 (5xx → gateway failover) with a readable
   * message; upstream error statuses pass through untouched with sign-in hints.
   */
  async bridgeFetch(input, init) {
    let upstream;
    try {
      upstream = await fetch(input, {
        ...init,
        headers: _internal.forwardHeaders(init, this.key),
      });
    } catch (err) {
      if (init?.signal?.aborted || err?.name === "AbortError") throw err;
      return _internal.errorResponse(
        502,
        `无法连接 MuseBridge 服务（${this.base}）：${err?.message ?? err}。`
          + "请确认 muse2api 已启动（python -m muse2api）。",
        "bridge_unreachable",
      );
    }
    const headers = _internal.sanitizeHeaders(upstream.headers);
    if (upstream.status === 401) headers.set("x-magpie-sign-in", "expired");
    else if (upstream.ok) headers.set("x-magpie-sign-in", "kept");

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  },

  pickError,
};
