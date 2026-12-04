// Browser-assisted muse.ai login for MuseBridge (adapted from MIT-licensed
// magpie-plugin-muse2api, made Node + Bun compatible and wired to
// DaBinBinah/muse-bridge's /admin/accounts endpoints).
//
// Launches an isolated Chromium-family window to https://muse.ai/, polls
// Storage.getCookies over CDP until `hatch_sess` is present, imports (or
// refreshes) the account in MuseBridge via /admin/accounts, and deletes the
// temporary browser profile afterwards.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, platform } from "node:os";
import { delimiter, dirname, join } from "node:path";

import {
  authHeaders,
  normalizeBase,
  normalizeKey,
  pickError,
  resolvePluginConfig,
  sleep,
} from "./config.js";

export const ESSENTIAL_COOKIES = ["hatch_sess"];
export const LOGIN_URL = "https://muse.ai/";
export const LOGIN_LIMIT_MS = 15 * 60 * 1000;

const POLL_MS = 1500;
const MUSE_DOMAINS = ["muse.ai", "www.muse.ai"];

const BROWSER_CANDIDATES = {
  win32: [
    "PROGRAMFILES/Google/Chrome/Application/chrome.exe",
    "PROGRAMFILES(X86)/Google/Chrome/Application/chrome.exe",
    "LOCALAPPDATA/Google/Chrome/Application/chrome.exe",
    "PROGRAMFILES/Microsoft/Edge/Application/msedge.exe",
    "PROGRAMFILES(X86)/Microsoft/Edge/Application/msedge.exe",
    "PROGRAMFILES/Chromium/Application/chrome.exe",
    "PROGRAMFILES/BraveSoftware/Brave-Browser/Application/brave.exe",
  ],
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  linux: [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "brave-browser",
  ],
};

function expandWindowsPath(p) {
  return p
    .replace(/PROGRAMFILES\(X86\)/g, process.env["ProgramFiles(x86)"] ?? "")
    .replace(/PROGRAMFILES/g, process.env.ProgramFiles ?? "")
    .replace(/LOCALAPPDATA/g, process.env.LOCALAPPDATA ?? "");
}

function whichOnPath(cmd) {
  const dirs = String(process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = join(dir, cmd);
    try {
      accessSync(full, fsConstants.X_OK);
      return full;
    } catch {
      // keep scanning
    }
  }
  return null;
}

/** Return the first available Chromium-family browser path, or null. */
export function findBrowser() {
  const os = platform();
  const list = BROWSER_CANDIDATES[os] ?? [];
  for (const item of list) {
    if (os === "linux") {
      const found = whichOnPath(item);
      if (found) return found;
      continue;
    }
    const p = os === "win32" ? expandWindowsPath(item) : item;
    if (p && existsSync(p)) return p;
  }
  return null;
}

export function profileRoot() {
  return join(homedir(), ".config", "magpie", "plugins", "musebridge-login-profiles");
}

export function newProfileDir(now = Date.now()) {
  const dir = join(profileRoot(), `p-${now}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function removeProfile(dir) {
  if (!dir) return false;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    return true;
  } catch {
    return false;
  }
}

export function cleanupProfiles({ maxAgeMs = 12 * 60 * 60 * 1000, now = Date.now() } = {}) {
  const root = profileRoot();
  if (!existsSync(root)) return 0;
  let removed = 0;
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    try {
      if (now - statSync(dir).mtimeMs < maxAgeMs) continue;
      removeProfile(dir);
      removed++;
    } catch {
      // ignore races
    }
  }
  return removed;
}

/** Pick an ephemeral TCP port on 127.0.0.1 (works in both Node and Bun). */
export function freePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function launchBrowser({ browser, cdpPort, url, profile }) {
  const args = [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter",
    "--disable-background-networking",
    "--disable-sync",
    "--window-size=1100,860",
    url,
  ];
  const proc = spawn(browser, args, {
    stdio: "ignore",
    windowsHide: false,
    detached: platform() !== "win32",
  });
  proc.on("error", () => {});
  return proc.pid;
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (platform() === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
      return;
    }
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

class CdpClient {
  #ws = null;
  #seq = 0;
  #pending = new Map();

  static async connect(wsUrl, timeoutMs = 15_000) {
    const client = new CdpClient();
    await client.#open(wsUrl, timeoutMs);
    return client;
  }

  #open(wsUrl, timeoutMs) {
    return new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error(`连不上浏览器调试端口：${wsUrl}`)), timeoutMs);
      let ws;
      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        clearTimeout(timer);
        rejectOpen(err);
        return;
      }
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.#ws = ws;
        resolveOpen();
      });
      ws.addEventListener("message", (event) => {
        let msg;
        try {
          msg = JSON.parse(typeof event.data === "string" ? event.data : "");
        } catch {
          return;
        }
        const pending = this.#pending.get(msg.id);
        if (!pending) return;
        this.#pending.delete(msg.id);
        if (msg.error) pending.reject(new Error(msg.error.message ?? "CDP 调用失败"));
        else pending.resolve(msg.result);
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        rejectOpen(new Error(`浏览器调试端口握手失败：${wsUrl}`));
      });
      ws.addEventListener("close", () => {
        for (const [, p] of this.#pending) p.reject(new Error("浏览器已关闭"));
        this.#pending.clear();
      });
    });
  }

  send(method, params = {}, timeoutMs = 10_000) {
    const ws = this.#ws;
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error("浏览器调试会话已关闭"));
    const id = ++this.#seq;
    return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectSend(new Error(`浏览器没有响应 ${method}`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolveSend(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          rejectSend(e);
        },
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        rejectSend(err);
      }
    });
  }

  close() {
    try {
      this.#ws?.close();
    } catch {
      // ignore
    }
    this.#ws = null;
  }
}

async function waitForCdp(port, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < end) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.ok) {
        const info = await res.json();
        if (info?.webSocketDebuggerUrl) return info.webSocketDebuggerUrl;
        lastError = "浏览器没有给出调试地址";
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = err?.message ?? String(err);
    }
    await sleep(500);
  }
  throw new Error(`登录窗口没有开出调试端口（${lastError}）`);
}

export function isMuseCookie(cookie) {
  const domain = String(cookie?.domain ?? "").replace(/^\./, "").toLowerCase();
  return MUSE_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
}

export function pickMuseCookies(all) {
  return (Array.isArray(all) ? all : []).filter(
    (c) => isMuseCookie(c) && typeof c?.name === "string" && c.name && typeof c.value === "string",
  );
}

export function missingEssentials(cookies) {
  const names = new Set((cookies ?? []).map((c) => c.name));
  return ESSENTIAL_COOKIES.filter((name) => !names.has(name));
}

export function toCookieMap(cookies) {
  const map = {};
  for (const c of cookies ?? []) {
    if (c?.name && c?.value) map[c.name] = c.value;
  }
  return map;
}

export function toCookieExpires(cookies) {
  const out = {};
  for (const c of cookies ?? []) {
    if (!c?.name || !c?.value) continue;
    const exp = Number(c.expires ?? c.expirationDate);
    if (Number.isFinite(exp) && exp > 0) out[c.name] = Math.floor(exp);
  }
  return out;
}

export function fingerprint(cookies) {
  const map = toCookieMap(cookies);
  const seed = [map.hatch_sess, map.hatch_vml].filter(Boolean).join("|");
  if (!seed) return "";
  return createHash("sha256").update(seed).digest("hex").slice(0, 32);
}

function defaultLedgerPath() {
  return join(homedir(), ".config", "magpie", "plugins", "musebridge-login-ledger.json");
}

export function readLedger(file = defaultLedgerPath()) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function writeLedger(ledger, file = defaultLedgerPath()) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Import captured cookies into DaBinBinah/muse-bridge via POST /admin/accounts.
 */
export async function importAccount({ baseUrl, apiKey, cookies, label }) {
  const endpoint = `${normalizeBase(baseUrl)}/admin/accounts`;
  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: authHeaders(apiKey),
      body: JSON.stringify({
        label: label || "",
        cookies: toCookieMap(cookies),
        cookie_expires: toCookieExpires(cookies),
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    return { ok: false, error: `连不上 ${endpoint}：${err?.message ?? err}` };
  }
  const text = await res.text().catch(() => "");
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403
      ? "（需要 MuseBridge 管理员密钥或默认主密钥）"
      : "";
    return { ok: false, error: `${pickError({ status: res.status, body, text })}${hint}` };
  }
  const acc = body?.account ?? (Array.isArray(body?.added) ? body.added[0] : null);
  if (!acc?.id) return { ok: false, error: "MuseBridge 未返回新账号 ID" };
  return {
    ok: true,
    id: acc.id,
    label: acc.label ?? label ?? "",
    missingCookies: Array.isArray(body?.missing_cookies) ? body.missing_cookies : [],
  };
}

/**
 * Refresh cookies on an existing MuseBridge account via PATCH /admin/accounts/{id}.
 */
export async function refreshAccount({ baseUrl, apiKey, id, cookies }) {
  const endpoint = `${normalizeBase(baseUrl)}/admin/accounts/${encodeURIComponent(id)}`;
  let res;
  try {
    res = await fetch(endpoint, {
      method: "PATCH",
      headers: authHeaders(apiKey),
      body: JSON.stringify({
        cookies: toCookieMap(cookies),
        cookie_expires: toCookieExpires(cookies),
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    return { ok: false, error: `连不上 ${endpoint}：${err?.message ?? err}` };
  }
  const text = await res.text().catch(() => "");
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (res.status === 404) {
    return { ok: false, missing: true, error: pickError({ status: 404, body, text }) };
  }
  if (!res.ok) return { ok: false, error: pickError({ status: res.status, body, text }) };
  const acc = body?.account ?? {};
  return { ok: true, id: acc.id ?? id, label: acc.label ?? "" };
}

export function buildBrowserLogin({ input, options, getLastCtx, log } = {}) {
  return async (inputs = {}) => {
    const cfg = resolvePluginConfig({ options, input, lastCtx: getLastCtx?.() });
    const baseUrl = normalizeBase(inputs?.baseURL ?? inputs?.baseUrl ?? cfg.baseUrl);
    const apiKey = normalizeKey(inputs?.apiKey ?? inputs?.key ?? cfg.apiKey);

    if (!baseUrl) {
      throw new Error("MuseBridge 服务地址无效，需为 http(s):// 开头");
    }
    if (!apiKey) {
      throw new Error("请填写 MuseBridge API Key（或先在插件选项中配置 apiKey）");
    }

    const browser = findBrowser();
    if (!browser) {
      throw new Error("未找到可用的 Chromium 系浏览器（Chrome / Edge / Chromium / Brave）");
    }

    // Verify MuseBridge is reachable and key is valid before opening the browser.
    let ping;
    try {
      ping = await fetch(`${baseUrl}/v1/models`, {
        headers: authHeaders(apiKey),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new Error(`无法连接 MuseBridge 服务（${baseUrl}）：${err?.message ?? err}`);
    }
    if (ping.status === 401 || ping.status === 403) {
      throw new Error(`API Key 无效（HTTP ${ping.status}）`);
    }
    if (!ping.ok) {
      throw new Error(`MuseBridge 返回 HTTP ${ping.status}，请确认服务正常运行`);
    }

    cleanupProfiles();
    const profile = newProfileDir();
    const cdpPort = await freePort();
    const pid = launchBrowser({ browser, cdpPort, url: LOGIN_URL, profile });

    const cleanup = (cdp) => {
      try {
        cdp?.close();
      } catch {
        // ignore
      }
      killTree(pid);
      setTimeout(() => removeProfile(profile), 1500).unref?.();
    };

    const label = String(inputs?.label ?? "").trim()
      || `muse.ai ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;

    return {
      url: LOGIN_URL,
      instructions:
        "请在弹出的浏览器窗口中登录 muse.ai。检测到登录会话后窗口会自动关闭，并把 Cookie 导入 MuseBridge 账号池。",
      method: "auto",
      async callback() {
        let cdp = null;
        try {
          const wsUrl = await waitForCdp(cdpPort);
          cdp = await CdpClient.connect(wsUrl);
          const deadline = Date.now() + LOGIN_LIMIT_MS;

          while (Date.now() < deadline) {
            const res = await cdp.send("Storage.getCookies", {});
            const museCookies = pickMuseCookies(res?.cookies);
            if (museCookies.length && missingEssentials(museCookies).length === 0) {
              const fp = fingerprint(museCookies);
              const ledger = readLedger();
              const existing = fp ? ledger[fp] : null;
              let saved = null;

              if (existing?.id) {
                const refreshed = await refreshAccount({
                  baseUrl,
                  apiKey,
                  id: existing.id,
                  cookies: museCookies,
                });
                if (refreshed.ok) {
                  saved = { id: refreshed.id, label: existing.label || label };
                } else if (!refreshed.missing) {
                  return { type: "failed", error: `刷新已有账号失败：${refreshed.error}` };
                }
              }

              if (!saved) {
                const imported = await importAccount({
                  baseUrl,
                  apiKey,
                  cookies: museCookies,
                  label,
                });
                if (!imported.ok) {
                  return { type: "failed", error: `导入 MuseBridge 失败：${imported.error}` };
                }
                saved = { id: imported.id, label: imported.label || label };
              }

              if (fp) {
                ledger[fp] = { id: saved.id, label: saved.label, at: Date.now() };
                writeLedger(ledger);
              }

              log?.("info", `muse.ai 账号已导入 MuseBridge（${saved.id}）`);
              return {
                type: "success",
                access: apiKey,
                refresh: apiKey,
                expires: Date.now() + 30 * 24 * 60 * 60 * 1000,
                accountId: saved.label || saved.id,
                metadata: { baseURL: baseUrl, museAccountId: saved.id },
              };
            }
            await sleep(POLL_MS);
          }

          return { type: "failed", error: "muse.ai 登录超时（15 分钟内未检测到有效会话）" };
        } catch (err) {
          return { type: "failed", error: `muse.ai 网页登录失败：${err?.message ?? err}` };
        } finally {
          cleanup(cdp);
        }
      },
    };
  };
}
