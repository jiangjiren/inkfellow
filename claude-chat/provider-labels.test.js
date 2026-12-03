/**
 * 厂商名称和额度面板的文案约定。
 *
 * 这几条跟「AI 对话那批修复」无关，是账号面板那一轮改动留下的，原先误放在
 * ai-chat-fixes.test.js 里。文案本身没有可执行的逻辑，源码断言是这里能做到的
 * 最好的一档——但至少别混在别的主题里。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("./public/index.html", import.meta.url), "utf8");
const server = await readFile(new URL("./server.js", import.meta.url), "utf8");

test("Codex 会员文案改为 ChatGPT，且保留用户自定义账号名", () => {
  assert.match(server, /const CODEX_PROFILE_NAME = "ChatGPT 会员"/);
  assert.match(server, /normalizeCodexProfileName/);
  assert.match(server, /LEGACY_CODEX_PROFILE_NAMES/);
  assert.doesNotMatch(server, /name: "Codex（GPT 会员）"/);
  assert.doesNotMatch(server, /name: "GPT（Codex 会员）"/);
});

test("会员额度使用用户可读的窗口名称并带独立说明行", () => {
  assert.match(html, /codex: "ChatGPT"/);
  assert.match(html, /auth-limit-summary/);
  assert.match(html, /额度剩余：/);
  assert.match(html, /label === "5h" \? "5小时"/);
  assert.match(html, /label === "周" \? "7天"/);
  assert.match(html, /后重置/);
});

test("Gemini 会员卡片只显示 Gemini 的 5 小时和 7 天额度", () => {
  const start = html.indexOf("function renderQuotaBarRow(");
  const end = html.indexOf("async function checkProviderUsageLimits(", start);
  assert.ok(start >= 0 && end > start);
  const render = new Function("_providerUsageLimits", "formatLimitReset", "escapeAttr", "escapeHtml",
    html.slice(start, end) + '\nreturn renderProviderUsageLimit({ provider: "antigravity" });');
  const fiveHour = { usedPercent: 10, remainingPercent: 90, resetAt: "2026-11-25T12:00:00Z" };
  const week = { usedPercent: 80, remainingPercent: 20, resetAt: "2026-11-29T12:00:00Z" };
  const otherWeek = { usedPercent: 100, remainingPercent: 0, resetAt: "2026-11-30T12:00:00Z" };
  const resetCalls = [];
  const formatReset = (resetAt, format) => { resetCalls.push([resetAt, format]); return "1 小时"; };
  const renderGroups = groups => render({ antigravity: { available: true, groups } },
    formatReset, value => value, value => value);
  const thirdParty = { key: "3p", label: "Claude/GPT", week: otherWeek };
  const argon = { key: "gemini-argon-wtu", label: "Argon", week: otherWeek };
  const output = renderGroups([thirdParty, { key: "gemini", label: "Gemini", fiveHour, week }, argon]);
  assert.equal((output.match(/class="auth-quota-row"/g) ?? []).length, 2);
  assert.match(output, /5 小时额度 90%.*7 天额度 20%/);
  assert.deepEqual(resetCalls, [[fiveHour.resetAt, "hm"], [week.resetAt, "dh"]]);
  assert.equal(renderGroups([thirdParty, argon]), "");
});
