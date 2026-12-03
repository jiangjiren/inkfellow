import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import {
  AGY_INSTALL_URL,
  cancelActiveCodexLogin,
  launchAgyLogin,
  parseCodexLoginOutput,
  startCodexLogin,
  withPrependedPath,
} from "./member-login.js";

test("withPrependedPath prepends dir without duplicating and preserves case-insensitive Windows Path key", () => {
  const env1 = withPrependedPath({ Path: "C:\\Windows" }, "C:\\Bundled\\bin");
  assert.ok(env1.Path.startsWith("C:\\Bundled\\bin"));
  assert.equal("PATH" in env1, false);

  const env2 = withPrependedPath(env1, "C:\\Bundled\\bin");
  assert.equal(env2.Path, env1.Path);
});

test("parseCodexLoginOutput extracts OAuth browser URL and device-auth verification code", () => {
  const browserOut = "\x1b[32mOpen this URL in your browser:\x1b[0m\nhttps://auth.openai.com/oauth/authorize?client_id=abc&state=123\n";
  const parsedBrowser = parseCodexLoginOutput(browserOut);
  assert.equal(parsedBrowser.authUrl, "https://auth.openai.com/oauth/authorize?client_id=abc&state=123");
  assert.equal(parsedBrowser.userCode, null);

  const deviceOut = [
    "Follow these steps to sign in with ChatGPT using device code:",
    "1. Open this link in your browser:",
    "   https://auth.openai.com/codex/device",
    "2. Enter this one-time code:",
    "   ABCD-9K2M",
  ].join("\n");
  const parsedDevice = parseCodexLoginOutput(deviceOut);
  assert.equal(parsedDevice.verificationUrl, "https://auth.openai.com/codex/device");
  assert.equal(parsedDevice.userCode, "ABCD-9K2M");
});

test("startCodexLogin spawns bundled codex silently and captures URL / device code", async () => {
  const missing = await startCodexLogin({ bin: null });
  assert.equal(missing.launched, false);
  assert.match(missing.error, /Codex/);

  const calls = [];
  const fakeSpawn = (bin, args, options) => {
    calls.push({ bin, args, options });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    setTimeout(() => {
      proc.stderr.emit("data", "Visit https://auth.openai.com/codex/device\nEnter code: ZXCV-1234\n");
    }, 10);
    return proc;
  };

  const res = await startCodexLogin({
    bin: "C:\\sdk\\codex.exe",
    pathDirs: ["C:\\sdk\\codex-path"],
    mode: "device",
    env: { Path: "C:\\Windows" },
    spawnImpl: fakeSpawn,
    waitMs: 500,
  });

  cancelActiveCodexLogin();
  assert.equal(res.launched, true);
  assert.equal(res.mode, "device");
  assert.equal(res.verificationUrl, "https://auth.openai.com/codex/device");
  assert.equal(res.userCode, "ZXCV-1234");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ["login", "--device-auth"]);
  assert.equal(calls[0].options.windowsHide, true);
  assert.ok(calls[0].options.env.Path.startsWith("C:\\sdk\\codex-path"));
});

test("launchAgyLogin returns installUrl when agy is not installed and launches terminal when installed", () => {
  const notInstalled = launchAgyLogin({ bin: null });
  assert.equal(notInstalled.launched, false);
  assert.equal(notInstalled.notInstalled, true);
  assert.equal(notInstalled.installUrl, AGY_INSTALL_URL);

  const calls = [];
  const res = launchAgyLogin({
    bin: "C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe",
    env: { Path: "C:\\Windows" },
    platform: "win32",
    spawnImpl: (cmd, args, options) => {
      calls.push({ cmd, args, options });
      return { on() {}, unref() {} };
    },
  });
  assert.equal(res.launched, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "cmd.exe");
  assert.ok(calls[0].options.env.Path.startsWith("C:\\Users\\demo\\AppData\\Local\\agy\\bin"));
});

test("server.js wires bundled claude binary and codex/agy login endpoints with local-reuse short-circuit", async () => {
  const serverSrc = await readFile(new URL("./server.js", import.meta.url), "utf8");
  assert.match(serverSrc, /function findClaudeBinary\(\)/);
  assert.match(serverSrc, /url === "\/api\/codex\/login" && method === "POST"/);
  assert.match(serverSrc, /url === "\/api\/agy\/login" && method === "POST"/);
  assert.match(serverSrc, /alreadyAuthenticated:\s*true,\s*reused:\s*true/);
});

test("index.html wires local-reuse + in-app login for all 3 memberships and first-run card", async () => {
  const html = await readFile(new URL("./public/index.html", import.meta.url), "utf8");
  assert.match(html, /async function startCodexLogin/);
  assert.match(html, /async function startAgyLogin/);
  assert.match(html, /function getUnreadyStandardMembers/);
  assert.match(html, /function syncFirstRunAuthCard/);
  assert.match(html, /first-run-auth-card/);
  assert.match(html, /api\/codex\/login/);
  assert.match(html, /api\/agy\/login/);
});
