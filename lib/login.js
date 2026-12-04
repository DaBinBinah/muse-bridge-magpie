// Browser-assisted muse.ai login for MuseBridge (adapted from MIT-licensed
// magpie-muse-web and magpie-plugin-muse2api, made Node + Bun compatible and
// wired to DaBinBinah/muse-bridge's /admin/accounts endpoints).
//
// Launches an isolated Chromium-family window to https://muse.ai/, polls
// Storage.getCookies over CDP, auto-navigates to /thread/new after hatch_sess
// appears so gateway/VM cookies (hatch_gw, hatch_vml) are captured too,
// imports (or refreshes) the account in MuseBridge via /admin/accounts, and
// deletes the temporary browser profile afterwards.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, platform } from "node:os";
import { delimiter, dirname, join, win32 as win32Path } from "node:path";

import {
  authHeaders,
  normalizeBase,
  normalizeKey,
  pickError,
  resolvePluginConfig,
  sleep,
} from "./config.js";

export const ESSENTIAL_COOKIES = ["hatch_sess"];
export const EXTRA_SESSION_COOKIES = ["hatch_gw", "hatch_vml"];
export const LOGIN_URL = "https://muse.ai/";
export const LOGIN_LIMIT_MS = 15 * 60 * 1000;

const POLL_MS = 1500;
const EXTRA_COOKIE_GRACE_MS = 12_000;
const STDERR_LIMIT = 4096;
const MUSE_DOMAINS = ["muse.ai", "www.muse.ai"];

/** Return true on Linux without an X11 or Wayland display (cannot open login window). */
export function noDesktop(os = platform(), env = process.env) {
  return os === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

/** Candidate executable paths for Chromium-family browsers on macOS / Windows / Linux. */
export function browserCandidates(os = platform(), env = process.env) {
  if (os === "darwin") {
    const apps = [
      ["Google Chrome", "Google Chrome"],
      ["Microsoft Edge", "Microsoft Edge"],
      ["Chromium", "Chromium"],
      ["Brave Browser", "Brave Browser"],
    ];
    const roots = ["/Applications", join(env.HOME || "", "Applications")].filter(Boolean);
    return roots.flatMap((root) => apps.map(([app, bin]) => join(root, `${app}.app`, "Contents", "MacOS", bin)));
  }
  if (os === "win32") {
    const roots = [env.PROGRAMFILES || env.ProgramFiles, env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"], env.LOCALAPPDATA]
      .filter(Boolean);
    const rels = [
      ["Google", "Chrome", "Application", "chrome.exe"],
      ["Microsoft", "Edge", "Application", "msedge.exe"],
      ["Chromium", "Application", "chrome.exe"],
      ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
    ];
    return rels.flatMap((rel) => roots.map((root) => win32Path.join(root, ...rel)));
  }
  const names = [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "microsoft-edge-stable",
    "brave-browser",
  ];
  const dirs = String(env.PATH || "/usr/bin:/usr/local/bin")
    .split(delimiter)
    .filter(Boolean)
    .concat(["/usr/bin", "/snap/bin", "/opt/google/chrome"]);
  return [...new Set(dirs)]
    .flatMap((dir) => names.map((name) => join(dir, name)))
    .concat(["/opt/google/chrome/chrome"]);
}

function browserName(file) {
  const lower = String(file).toLowerCase();
  if (lower.includes("msedge") || lower.includes("microsoft-edge") || lower.includes("microsoft edge")) {
    return "Microsoft Edge";
  }
  if (lower.includes("brave")) return "Brave";
  if (lower.includes("chromium")) return "Chromium";
  return "Google Chrome";
}

function defaultExists(file, os = platform()) {
  if (!file || !existsSync(file)) return false;
  if (os === "linux") {
    try {
      accessSync(file, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Deduplicated list of installed Chromium-family browsers for the login prompt.
 * Checks MUSE_CHROME / MUSE_WEB_CHROME first, then standard install paths.
 */
export function browserOptions(env = process.env, os = platform(), exists = (p) => defaultExists(p, os)) {
  const out = [];
  const seen = new Set();
  const add = (file, name, label = name) => {
    if (seen.has(name)) return;
    seen.add(name);
    out.push({ label, value: file });
  };
  const own = String(env.MUSE_CHROME || env.MUSE_WEB_CHROME || "").trim();
  if (own && exists(own)) {
    const name = browserName(own);
    add(own, name, `自定义浏览器（${name}）`);
  }
  for (const file of browserCandidates(os, env)) {
    if (exists(file)) add(file, browserName(file));
  }
  return out;
}

/** Return the first available Chromium-family browser path, or null. */
export function findBrowser(env = process.env, os = platform(), exists = (p) => defaultExists(p, os)) {
  const own = String(env.MUSE_CHROME || env.MUSE_WEB_CHROME || "").trim();
  if (own) return exists(own) ? own : null;
  return browserCandidates(os, env).find((p) => exists(p)) ?? null;
}

/** Build hardened Chromium launch flags for a throwaway login profile. */
export function browserArgs({ port, profileDir, proxy = "", url = LOGIN_URL, os = platform() }) {
  const args = [
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--remote-allow-origins=*",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-features=OptimizationGuideModelDownloading,OptimizationHintsFetching,OptimizationTargetPrediction,OptimizationHints,Translate,MediaRouter",
    "--disable-sync",
    "--disable-domain-reliability",
    "--disable-dev-shm-usage",
    "--disable-background-mode",
    "--new-window",
    "--window-size=1180,860",
    "--proxy-bypass-list=<-loopback>",
    "--use-mock-keychain",
    "--password-store=basic",
  ];
  if (proxy === "direct") args.push("--no-proxy-server");
  else if (proxy) args.push(`--proxy-server=${String(proxy).replace(/\/+$/, "")}`);
  if (os === "linux" && typeof process.getuid === "function" && process.getuid() === 0) {
    args.push("--no-sandbox");
  }
  args.push(url);
  return args;
}

export function profileRoot() {
  return join(homedir(), ".config", "magpie", "plugins", "musebridge-login-profiles");
}

export function newProfileDir(now = Date.now()) {
  const dir = join(profileRoot(), `p-${now}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Check whether a Chromium process is still holding SingletonLock in `dir`. */
function inUse(dir) {
  try {
    const pid = Number(readlinkSync(join(dir, "SingletonLock")).split("-").pop());
    if (!(pid > 0)) return false;
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function removeProfile(dir) {
  if (!dir) return false;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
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
      if (inUse(dir)) continue;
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

function startFailure({ code, signal, stderr }) {
  const status = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
  const detail = String(stderr || "").trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" | ");
  return new Error(`浏览器启动后提前退出（${status}）${detail ? `：${detail}` : ""}`);
}

function launchBrowser({ browser, cdpPort, url, profile, proxy = "" }) {
  const args = browserArgs({ port: cdpPort, profileDir: profile, proxy, url });
  const proc = spawn(browser, args, {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: false,
  });
  let stderr = "";
  proc.stderr?.setEncoding("utf8");
  proc.stderr?.on("error", () => {});
  proc.stderr?.on("data", (chunk) => {
    if (stderr.length < STDERR_LIMIT) stderr += chunk;
  });
  const state = { exited: false, code: null, signal: null, spawnError: null, stderr: () => stderr };
  proc.on("error", (err) => { state.spawnError = err; });
  proc.on("exit", (code, signal) => {
    state.exited = true;
    state.code = code;
    state.signal = signal;
  });
  return { proc, state };
}

async function stopBrowser(proc, cdp) {
  if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) {
    cdp?.close();
    return;
  }
  const gone = new Promise((resolveExit) => proc.once("exit", resolveExit));
  try {
    await cdp?.send("Browser.close", {}, 2500).catch(() => {});
  } catch {
    // ignore
  }
  cdp?.close();
  const killTimer = setTimeout(() => {
    try {
      if (platform() === "win32") {
        spawn("taskkill", ["/pid", String(proc.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
      } else {
        proc.kill("SIGKILL");
      }
    } catch {
      // already gone
    }
  }, 3000);
  killTimer.unref?.();
  await Promise.race([gone, sleep(3500)]);
  clearTimeout(killTimer);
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

async function waitForCdp(port, state, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < end) {
    if (state?.spawnError) throw state.spawnError;
    if (state?.exited) {
      await sleep(150);
      throw startFailure({ code: state.code, signal: state.signal, stderr: state.stderr() });
    }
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
    await sleep(300);
  }
  throw new Error(`登录窗口没有开出调试端口（${lastError}）`);
}

/**
 * Navigate the first page tab to https://muse.ai/thread/new so muse.ai also
 * issues gateway & VM cookies (hatch_gw, hatch_vml) beyond hatch_sess.
 */
async function openChatPage(port, site = LOGIN_URL) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) return false;
    const list = await res.json();
    const tab = Array.isArray(list) ? list.find((t) => t?.type === "page" && t.webSocketDebuggerUrl) : null;
    if (!tab) return false;
    const page = await CdpClient.connect(tab.webSocketDebuggerUrl, 5_000);
    try {
      await page.send("Page.navigate", { url: `${site.replace(/\/+$/, "")}/thread/new` }, 5_000);
      return true;
    } finally {
      page.close();
    }
  } catch {
    return false;
  }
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

export function hasExtraSessionCookies(cookies) {
  const names = new Set((cookies ?? []).map((c) => c.name));
  return EXTRA_SESSION_COOKIES.every((name) => names.has(name));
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
    if (noDesktop()) {
      throw new Error("当前 Linux 环境没有图形桌面（DISPLAY / WAYLAND_DISPLAY 均未设置），无法弹出浏览器登录窗口");
    }

    const chosen = typeof inputs?.browser === "string" ? inputs.browser.trim() : "";
    if (chosen && !existsSync(chosen)) {
      throw new Error(`指定的浏览器不存在：${chosen}`);
    }
    const browser = chosen || findBrowser();
    if (!browser) {
      throw new Error("未找到可用的 Chromium 系浏览器（Chrome / Edge / Chromium / Brave），可通过 MUSE_CHROME 指定路径");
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
    const proxy = String(process.env.MUSE_PROXY || process.env.MUSE_WEB_PROXY || "").trim();
    const { proc, state } = launchBrowser({ browser, cdpPort, url: LOGIN_URL, profile, proxy });

    let cleaned = false;
    const cleanup = async (cdp) => {
      if (cleaned) return;
      cleaned = true;
      await stopBrowser(proc, cdp);
      removeProfile(profile);
    };

    const label = String(inputs?.label ?? "").trim()
      || `muse.ai ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;

    return {
      url: LOGIN_URL,
      instructions:
        "请在弹出的浏览器窗口中登录 muse.ai。登录后会自动跳转聊天页补齐会话 Cookie，随后关闭窗口并导入 MuseBridge 账号池。",
      method: "auto",
      async callback() {
        let cdp = null;
        try {
          const wsUrl = await waitForCdp(cdpPort, state);
          cdp = await CdpClient.connect(wsUrl);
          const deadline = Date.now() + LOGIN_LIMIT_MS;
          let essentialSeenAt = 0;
          let navigatedToChat = false;

          while (Date.now() < deadline) {
            if (state.exited) {
              return { type: "failed", error: "登录窗口在登录完成前被关掉了" };
            }
            const res = await cdp.send("Storage.getCookies", {});
            const museCookies = pickMuseCookies(res?.cookies);
            if (museCookies.length && missingEssentials(museCookies).length === 0) {
              if (!essentialSeenAt) essentialSeenAt = Date.now();
              // Navigate to /thread/new once so muse.ai also sets hatch_gw / hatch_vml.
              if (!hasExtraSessionCookies(museCookies) && !navigatedToChat) {
                navigatedToChat = true;
                await openChatPage(cdpPort, LOGIN_URL);
              }
              if (!hasExtraSessionCookies(museCookies) && Date.now() - essentialSeenAt < EXTRA_COOKIE_GRACE_MS) {
                await sleep(POLL_MS);
                continue;
              }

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
          await cleanup(cdp);
        }
      },
    };
  };
}
