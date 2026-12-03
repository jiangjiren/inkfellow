import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { buildQrMatrix, renderQrSvgDataUrl } from "./qr-svg.js";

function assertFinderPattern(matrix, top, left) {
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      const expected =
        r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4) ? 1 : 0;
      assert.equal(
        matrix[top + r][left + c],
        expected,
        `Finder pattern mismatch at (${top + r}, ${left + c})`,
      );
    }
  }
}

test("buildQrMatrix produces valid square QR matrices with finder patterns and dark module", () => {
  const samples = [
    "hello",
    "https://ilinkai.weixin.qq.com/qr?session=abc1234567890&ts=1730000000",
    "https://example.com/" + "a".repeat(180),
  ];

  let prevSize = 0;
  for (const text of samples) {
    const matrix = buildQrMatrix(text);
    assert.ok(Array.isArray(matrix), `expected matrix for length ${text.length}`);
    const n = matrix.length;
    assert.equal((n - 21) % 4, 0, `invalid QR dimension ${n}`);
    assert.ok(n >= 21 && n <= 57, `QR dimension ${n} out of v1..v10 range`);
    for (const row of matrix) {
      assert.equal(row.length, n);
      assert.ok(row.every((v) => v === 0 || v === 1));
    }
    assertFinderPattern(matrix, 0, 0);
    assertFinderPattern(matrix, 0, n - 7);
    assertFinderPattern(matrix, n - 7, 0);
    assert.equal(matrix[n - 8][8], 1, "dark module must be 1");
    assert.ok(n >= prevSize, "longer payload should not shrink QR version");
    prevSize = n;
  }
});

test("buildQrMatrix and renderQrSvgDataUrl gracefully reject empty or oversized inputs", () => {
  assert.equal(buildQrMatrix(""), null);
  assert.equal(renderQrSvgDataUrl(""), null);
  const oversized = "x".repeat(300);
  assert.equal(buildQrMatrix(oversized), null);
  assert.equal(renderQrSvgDataUrl(oversized), null);
});

test("renderQrSvgDataUrl encodes a self-contained SVG data URL", () => {
  const url = renderQrSvgDataUrl("https://ilinkai.weixin.qq.com/qr?token=test_token_12345");
  assert.ok(typeof url === "string" && url.startsWith("data:image/svg+xml;base64,"));
  const svg = Buffer.from(url.slice("data:image/svg+xml;base64,".length), "base64").toString("utf8");
  assert.match(svg, /^<svg\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /viewBox="0 0 \d+ \d+"/);
  assert.match(svg, /<rect\s+width="\d+"\s+height="\d+"\s+fill="#ffffff"/);
  assert.match(svg, /<path\s+d="M\d+,\d+h1v1h-1z/);
});

test("server.js exposes API test-connection endpoint and local WeChat SVG QR", async () => {
  const serverSrc = await readFile(new URL("./server.js", import.meta.url), "utf8");
  assert.match(serverSrc, /import\s*\{\s*renderQrSvgDataUrl\s*\}\s*from\s*"\.\/qr-svg\.js"/);
  assert.match(serverSrc, /url\s*===\s*"\/api\/auth-profile\/test"\s*&&\s*method\s*===\s*"POST"/);
  assert.match(serverSrc, /qrcodeSvgDataUrl/);
});

test("settings redesign preserves required DOM contracts and has zero script syntax errors", async () => {
  const html = await readFile(new URL("./public/index.html", import.meta.url), "utf8");

  for (const id of [
    "auth-dialog",
    "auth-backdrop",
    "auth-profile-list",
    "auth-profile-menu",
    "auth-add-toggle",
    "auth-view-list",
    "auth-view-form",
    "auth-back",
    "auth-close",
    "auth-form-close",
    "add-test-btn",
    "add-key-eye",
    "auth-member-picker",
    "wechat-notify-mode",
    "wechat-tab-dot",
    "wechat-bot-id-label",
    "completion-preferences",
    "completion-notifications-enabled",
    "auth-auto-close-pref",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing required element id="${id}"`);
  }

  for (const tab of ["accounts", "channels", "prefs"]) {
    assert.ok(html.includes(`data-auth-tab="${tab}"`), `missing tab "${tab}"`);
  }

  // WeChat disconnect flow must use inline confirmation instead of browser confirm()/alert()
  const wechatSectionStart = html.indexOf("// ── WeChat Controller");
  assert.ok(wechatSectionStart > 0, "missing WeChat controller block");
  const wechatSection = html.slice(wechatSectionStart, wechatSectionStart + 8000);
  assert.ok(!/\bconfirm\s*\(/.test(wechatSection), "WeChat controller should not call browser confirm()");
  assert.ok(!/\balert\s*\(/.test(wechatSection), "WeChat controller should not call browser alert()");

  // All inline scripts must parse cleanly
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length > 0);
  for (let i = 0; i < scripts.length; i++) {
    const code = scripts[i][1];
    if (!code.trim()) continue;
    assert.doesNotThrow(() => {
      new vm.Script(code, { filename: `index.html#script-${i}` });
    });
  }
});
