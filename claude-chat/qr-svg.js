/**
 * 零依赖标准 QR Code (ISO/IEC 18004, Byte Mode, ECC Level L, Version 1–10) SVG 生成器。
 * 用于本地生成微信登录二维码，避免将登录 URL 发送给外部第三方图床，且离线/弱网环境零碎图。
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a, b) {
  return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) rem[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return rem;
}

// Version 1–10, ECC Level L: [totalDataCodewords, ecPerBlock, [[blockCount, dataPerBlock], ...], alignmentCenters]
const VERSION_L = [
  null,
  [19,  7,  [[1, 19]],            []],
  [34,  10, [[1, 34]],            [6, 18]],
  [55,  15, [[1, 55]],            [6, 22]],
  [80,  20, [[1, 80]],            [6, 26]],
  [108, 26, [[1, 108]],           [6, 30]],
  [136, 18, [[2, 68]],            [6, 34]],
  [156, 20, [[2, 78]],            [6, 22, 38]],
  [194, 24, [[2, 97]],            [6, 24, 42]],
  [232, 30, [[2, 116]],           [6, 26, 46]],
  [274, 18, [[2, 68], [2, 69]],   [6, 28, 50]],
];

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSION_L.length; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const capacityBits = VERSION_L[v][0] * 8;
    if (4 + countBits + byteLen * 8 <= capacityBits) return v;
  }
  return -1;
}

function encodeDataCodewords(bytes, version) {
  const totalData = VERSION_L[version][0];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalData * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    out.push(b);
  }
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (out.length < totalData) {
    out.push(padBytes[pi & 1]);
    pi++;
  }
  return out;
}

function interleaveBlocks(dataCodewords, version) {
  const [, ecPerBlock, groups] = VERSION_L[version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [count, dataLen] of groups) {
    for (let i = 0; i < count; i++) {
      const slice = dataCodewords.slice(offset, offset + dataLen);
      offset += dataLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsRemainder(slice, ecPerBlock));
    }
  }
  const res = [];
  const maxData = Math.max(...dataBlocks.map(b => b.length));
  for (let i = 0; i < maxData; i++) {
    for (const blk of dataBlocks) if (i < blk.length) res.push(blk[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of ecBlocks) res.push(blk[i]);
  }
  return res;
}

function formatBits(mask) {
  // ECC L = 01
  const data = (0b01 << 3) | (mask & 7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penalty(grid) {
  const n = grid.length;
  let score = 0;
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === grid[r][c - 1]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r][c] === grid[r - 1][c]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
    }
  }
  let dark = 0;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (grid[r][c]) dark++;
  const ratio = Math.abs((dark * 100) / (n * n) - 50);
  score += Math.floor(ratio / 5) * 10;
  return score;
}

export function buildQrMatrix(text) {
  const bytes = Buffer.from(String(text || ""), "utf8");
  if (!bytes.length) return null;
  const version = chooseVersion(bytes.length);
  if (version < 0) return null;
  const size = version * 4 + 17;
  const base = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setFn = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    base[r][c] = dark ? 1 : 0;
    reserved[r][c] = 1;
  };

  // Finder patterns + separators
  const placeFinder = (row, col) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = row + dr, c = col + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inOuter && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFn(r, c, dark);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = VERSION_L[version][3];
  for (const r of centers) {
    for (const c of centers) {
      if (reserved[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFn(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i < 9; i++) {
    if (i !== 6) { reserved[8][i] = 1; reserved[i][8] = 1; }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }
  setFn(size - 8, 8, true);

  // Version info (v >= 7)
  if (version >= 7) {
    const vb = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vb >>> i) & 1;
      const a = Math.floor(i / 3), b = size - 11 + (i % 3);
      setFn(a, b, Boolean(bit));
      setFn(b, a, Boolean(bit));
    }
  }

  // Place interleaved data bits
  const codewords = interleaveBlocks(encodeDataCodewords(bytes, version), version);
  const allBits = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) allBits.push((cw >>> i) & 1);
  }
  let bi = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!reserved[row][c]) {
          base[row][c] = bi < allBits.length ? allBits[bi++] : 0;
        }
      }
    }
    upward = !upward;
  }

  // Pick best mask
  let bestGrid = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const g = base.map(row => new Uint8Array(row));
    const fn = MASK_FNS[m];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!reserved[r][c] && fn(r, c)) g[r][c] ^= 1;
      }
    }
    // Write format info
    const fb = formatBits(m);
    for (let i = 0; i < 15; i++) {
      const bit = (fb >>> i) & 1;
      if (i < 6) g[i][8] = bit;
      else if (i < 8) g[i + 1][8] = bit;
      else g[size - 15 + i][8] = bit;
      if (i < 8) g[8][size - 1 - i] = bit;
      else if (i < 9) g[8][15 - i] = bit;
      else g[8][14 - i] = bit;
    }
    const sc = penalty(g);
    if (sc < bestScore) {
      bestScore = sc;
      bestGrid = g;
    }
  }
  return bestGrid;
}

export function renderQrSvgDataUrl(text, { margin = 2, fg = "#1d1d1f", bg = "#ffffff" } = {}) {
  const matrix = buildQrMatrix(text);
  if (!matrix) return null;
  const n = matrix.length;
  const dim = n + margin * 2;
  const parts = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges">`
    + `<rect width="${dim}" height="${dim}" fill="${bg}"/>`
    + `<path d="${parts.join("")}" fill="${fg}"/></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}
