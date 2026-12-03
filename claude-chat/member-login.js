/**
 * 会员账号（Claude / ChatGPT / Gemini）软件内直接登录与本地状态复用辅助。
 *
 * 原则：本地 CLI 已登录则直接复用；未登录时优先调用安装包内置的 CLI 二进制
 * 发起官方 OAuth 登录，完成后凭据落在标准本地路径，软件与终端双向互通。
 */

import { spawn } from "node:child_process";
import { delimiter, dirname } from "node:path";

export const AGY_INSTALL_URL = "https://antigravity.google/download";

/**
 * 把指定目录插到 PATH 最前面（兼容 Windows 大小写不一的 Path / PATH 键名）。
 */
export function withPrependedPath(env = process.env, dir = "") {
  const next = { ...env };
  if (!dir) return next;
  const pathKey = Object.keys(next).find(k => k.toLowerCase() === "path") || "PATH";
  const current = String(next[pathKey] || "");
  const parts = current ? current.split(delimiter) : [];
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  if (!parts.some(p => norm(p) === norm(dir))) {
    next[pathKey] = current ? `${dir}${delimiter}${current}` : dir;
  }
  return next;
}

/** 去掉 ANSI 转义序列，方便稳定提取 OAuth URL 与设备码。 */
export function stripAnsi(text) {
  return String(text || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

/**
 * 从 `codex login` / `codex login --device-auth` 的标准输出里提取：
 * - authUrl：浏览器 OAuth 跳转链接
 * - verificationUrl：设备码验证链接
 * - userCode：形如 ABCD-1234 的一次性设备码
 */
export function parseCodexLoginOutput(raw) {
  const clean = stripAnsi(raw);
  const urls = [...clean.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)]
    .map(m => m[0].replace(/[.,;:!?]+$/, ""));
  const authUrl = urls.find(u => /auth\.openai\.com|chatgpt\.com|localhost:\d+/i.test(u)) || urls[0] || null;
  const verificationUrl = urls.find(u => /device/i.test(u)) || authUrl;

  let userCode = null;
  // 优先匹配带明确语义的行（如 "Enter code: ABCD-EFGH" 或独立一行的 4-5 位短码）
  const labeled = clean.match(/(?:code|代码|验证码)[^A-Z0-9\n]{0,16}\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/i);
  if (labeled) {
    userCode = labeled[1].toUpperCase();
  } else {
    for (const line of clean.split(/\r?\n/)) {
      const m = line.trim().match(/^([A-Z0-9]{4,5}-[A-Z0-9]{4,5})$/);
      if (m) {
        userCode = m[1];
        break;
      }
    }
  }
  return { authUrl, verificationUrl, userCode };
}

let activeCodexLoginProc = null;
let activeCodexLoginTimer = null;

export function cancelActiveCodexLogin() {
  if (activeCodexLoginTimer) {
    clearTimeout(activeCodexLoginTimer);
    activeCodexLoginTimer = null;
  }
  if (activeCodexLoginProc) {
    try { activeCodexLoginProc.kill(); } catch { }
    activeCodexLoginProc = null;
  }
}

/**
 * 静默拉起内置 `codex login`（默认浏览器回调模式；也支持 `--device-auth` 设备码模式）。
 * 不弹黑框终端，等待最多 waitMs 毫秒抓取登录链接/设备码后立即返回给前端展示。
 */
export function startCodexLogin({
  bin,
  pathDirs = [],
  mode = "browser",
  env = process.env,
  spawnImpl = spawn,
  waitMs = 2400,
  timeoutMs = 10 * 60_000,
} = {}) {
  if (!bin) {
    return Promise.resolve({
      launched: false,
      mode,
      error: "未找到内置 Codex 组件，请先重新安装或检查依赖",
      command: mode === "device" ? "codex login --device-auth" : "codex login",
    });
  }

  cancelActiveCodexLogin();

  let childEnv = { ...env, NO_COLOR: "1" };
  for (const dir of [...pathDirs].reverse()) {
    childEnv = withPrependedPath(childEnv, dir);
  }
  const args = mode === "device" ? ["login", "--device-auth"] : ["login"];
  const manualCmd = mode === "device" ? "codex login --device-auth" : "codex login";

  return new Promise((resolveStart) => {
    let settled = false;
    let combined = "";
    let proc;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolveStart(payload);
    };

    try {
      proc = spawnImpl(bin, args, {
        env: childEnv,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({
        launched: false,
        mode,
        error: String(err?.message || err),
        command: manualCmd,
      });
      return;
    }

    activeCodexLoginProc = proc;
    activeCodexLoginTimer = setTimeout(() => {
      if (activeCodexLoginProc === proc) cancelActiveCodexLogin();
    }, timeoutMs);
    activeCodexLoginTimer.unref?.();

    const maybeSettle = () => {
      const parsed = parseCodexLoginOutput(combined);
      const ready = mode === "device"
        ? Boolean(parsed.userCode && parsed.verificationUrl)
        : Boolean(parsed.authUrl);
      if (ready) {
        finish({
          launched: true,
          mode,
          authUrl: parsed.authUrl,
          verificationUrl: parsed.verificationUrl,
          userCode: parsed.userCode,
          command: manualCmd,
        });
      }
    };

    const onData = (chunk) => {
      combined += String(chunk || "");
      maybeSettle();
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);

    proc.on?.("error", (err) => {
      if (activeCodexLoginProc === proc) cancelActiveCodexLogin();
      finish({
        launched: false,
        mode,
        error: String(err?.message || err),
        command: manualCmd,
      });
    });

    proc.on?.("close", (code) => {
      if (activeCodexLoginProc === proc) {
        if (activeCodexLoginTimer) { clearTimeout(activeCodexLoginTimer); activeCodexLoginTimer = null; }
        activeCodexLoginProc = null;
      }
      const parsed = parseCodexLoginOutput(combined);
      if (code === 0) {
        finish({
          launched: true,
          alreadyDone: true,
          mode,
          authUrl: parsed.authUrl,
          verificationUrl: parsed.verificationUrl,
          userCode: parsed.userCode,
          command: manualCmd,
        });
      } else {
        const snippet = stripAnsi(combined).trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" · ");
        finish({
          launched: false,
          mode,
          error: snippet || `codex login 退出（代码 ${code}）`,
          authUrl: parsed.authUrl,
          verificationUrl: parsed.verificationUrl,
          userCode: parsed.userCode,
          command: manualCmd,
        });
      }
    });

    const waitTimer = setTimeout(() => {
      const parsed = parseCodexLoginOutput(combined);
      finish({
        launched: true,
        mode,
        authUrl: parsed.authUrl,
        verificationUrl: parsed.verificationUrl,
        userCode: parsed.userCode,
        command: manualCmd,
      });
    }, waitMs);
    waitTimer.unref?.();
  });
}

function appleScriptString(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * 启动 Antigravity（agy）首次登录。
 * 若本机未安装 agy，返回 notInstalled + 官方下载链接；已安装则打开终端拉起 agy 完成 Google 认证。
 */
export function launchAgyLogin({
  bin,
  env = process.env,
  platform = process.platform,
  spawnImpl = spawn,
} = {}) {
  if (!bin) {
    return {
      launched: false,
      notInstalled: true,
      installUrl: AGY_INSTALL_URL,
      command: "agy",
    };
  }
  const childEnv = withPrependedPath(env, dirname(bin));
  try {
    if (platform === "win32") {
      const child = spawnImpl("cmd.exe", ["/d", "/s", "/c", `"start "Antigravity login" cmd.exe /k agy"`], {
        env: childEnv,
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: "ignore",
        detached: true,
      });
      child.on?.("error", () => { });
      child.unref?.();
      return { launched: true, binary: bin, command: "agy" };
    }
    if (platform === "darwin") {
      const child = spawnImpl("osascript", [
        "-e", `tell application "Terminal" to do script ${appleScriptString(bin)}`,
        "-e", `tell application "Terminal" to activate`,
      ], { env: childEnv, stdio: "ignore", detached: true });
      child.on?.("error", () => { });
      child.unref?.();
      return { launched: true, binary: bin, command: bin };
    }
  } catch {
    return { launched: false, binary: bin, command: bin };
  }
  return { launched: false, binary: bin, command: bin };
}
