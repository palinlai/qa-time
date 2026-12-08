/**
 * 純 JavaScript ISO/IEC 18004 QR Code 產生器（零外部依賴、可離線產生 SVG）
 * 支援 Byte 模式（UTF-8 中文與網址）、版本 1–15、自動選擇 ECC Level M 或 L
 */

const ALIGNMENT_POSITIONS = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
];

// [version, eccLevel ('M'|'L'), totalBytes, dataBytes, eccPerBlock, groups: [[count, dataPerBlock], ...]]
const VERSION_SPECS = [
  // ECC Level M (1..15)
  { v: 1, ecc: 'M', eccBits: 0, dataBytes: 16, eccPerBlock: 10, groups: [[1, 16]] },
  { v: 2, ecc: 'M', eccBits: 0, dataBytes: 28, eccPerBlock: 16, groups: [[1, 28]] },
  { v: 3, ecc: 'M', eccBits: 0, dataBytes: 44, eccPerBlock: 26, groups: [[1, 44]] },
  { v: 4, ecc: 'M', eccBits: 0, dataBytes: 64, eccPerBlock: 18, groups: [[2, 32]] },
  { v: 5, ecc: 'M', eccBits: 0, dataBytes: 86, eccPerBlock: 24, groups: [[2, 43]] },
  { v: 6, ecc: 'M', eccBits: 0, dataBytes: 108, eccPerBlock: 16, groups: [[4, 27]] },
  { v: 7, ecc: 'M', eccBits: 0, dataBytes: 124, eccPerBlock: 18, groups: [[4, 31]] },
  { v: 8, ecc: 'M', eccBits: 0, dataBytes: 154, eccPerBlock: 22, groups: [[2, 38], [2, 39]] },
  { v: 9, ecc: 'M', eccBits: 0, dataBytes: 182, eccPerBlock: 22, groups: [[3, 36], [2, 37]] },
  { v: 10, ecc: 'M', eccBits: 0, dataBytes: 216, eccPerBlock: 26, groups: [[4, 43], [1, 44]] },
  { v: 11, ecc: 'M', eccBits: 0, dataBytes: 254, eccPerBlock: 30, groups: [[1, 50], [4, 51]] },
  { v: 12, ecc: 'M', eccBits: 0, dataBytes: 290, eccPerBlock: 22, groups: [[6, 36], [2, 37]] },
  { v: 13, ecc: 'M', eccBits: 0, dataBytes: 334, eccPerBlock: 22, groups: [[8, 37], [1, 38]] },
  { v: 14, ecc: 'M', eccBits: 0, dataBytes: 365, eccPerBlock: 24, groups: [[4, 40], [5, 41]] },
  { v: 15, ecc: 'M', eccBits: 0, dataBytes: 415, eccPerBlock: 24, groups: [[5, 41], [5, 42]] },
  // Fallback ECC Level L for longer URLs (12..15)
  { v: 13, ecc: 'L', eccBits: 1, dataBytes: 428, eccPerBlock: 26, groups: [[4, 107]] },
  { v: 14, ecc: 'L', eccBits: 1, dataBytes: 461, eccPerBlock: 30, groups: [[3, 115], [1, 116]] },
  { v: 15, ecc: 'L', eccBits: 1, dataBytes: 523, eccPerBlock: 22, groups: [[5, 87], [1, 88]] },
];

// GF(256) with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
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

function rsComputeRemainder(data, eccLen) {
  const gen = rsGeneratorPoly(eccLen);
  const res = new Uint8Array(data.length + eccLen);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

function utf8Bytes(str) {
  return new TextEncoder().encode(String(str));
}

function selectSpec(byteLength) {
  for (const spec of VERSION_SPECS) {
    const charCountBits = spec.v <= 9 ? 8 : 16;
    const overheadBits = 4 + charCountBits;
    const totalDataBits = spec.dataBytes * 8;
    const maxPayloadBytes = Math.floor((totalDataBits - overheadBits) / 8);
    if (byteLength <= maxPayloadBytes) {
      return spec;
    }
  }
  throw new Error('QR Code 資料過長（超過 520 bytes）');
}

function buildCodewords(bytes, spec) {
  const bits = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode: 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.v <= 9 ? 8 : 16);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const maxBits = spec.dataBytes * 8;
  const terminator = Math.min(4, maxBits - bits.length);
  pushBits(0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    dataBytes.push(val);
  }

  const pads = [0xec, 0x11];
  let padIdx = 0;
  while (dataBytes.length < spec.dataBytes) {
    dataBytes.push(pads[padIdx % 2]);
    padIdx++;
  }

  // Split into RS blocks & interleave
  const dataBlocks = [];
  const eccBlocks = [];
  let offset = 0;
  for (const [count, blockLen] of spec.groups) {
    for (let i = 0; i < count; i++) {
      const slice = new Uint8Array(dataBytes.slice(offset, offset + blockLen));
      offset += blockLen;
      dataBlocks.push(slice);
      eccBlocks.push(rsComputeRemainder(slice, spec.eccPerBlock));
    }
  }

  const interleaved = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const b of dataBlocks) {
      if (i < b.length) interleaved.push(b[i]);
    }
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (const b of eccBlocks) {
      interleaved.push(b[i]);
    }
  }

  return interleaved;
}

function getBchFormatInfo(eccBits, mask) {
  const data = (eccBits << 3) | mask;
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function getBchVersionInfo(version) {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function createEmptyGrid(size) {
  return Array.from({ length: size }, () => new Int8Array(size));
}

function placeFunctionPatterns(version) {
  const size = version * 4 + 17;
  const modules = createEmptyGrid(size);
  const isFunc = createEmptyGrid(size);

  const setFunc = (r, c, dark) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r][c] = dark ? 1 : 0;
      isFunc[r][c] = 1;
    }
  };

  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(r, c, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const pos = ALIGNMENT_POSITIONS[version] || [];
  for (const rCenter of pos) {
    for (const cCenter of pos) {
      if (
        (rCenter <= 8 && cCenter <= 8) ||
        (rCenter <= 8 && cCenter >= size - 9) ||
        (rCenter >= size - 9 && cCenter <= 8)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(rCenter + dr, cCenter + dc, dist !== 1);
        }
      }
    }
  }

  // Dark module
  setFunc(4 * version + 9, 8, true);

  // Reserve format info areas
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
    if (i < 8) {
      isFunc[8][size - 1 - i] = 1;
      isFunc[size - 1 - i][8] = 1;
    }
  }

  // Version info areas (versions >= 7)
  if (version >= 7) {
    const vBits = getBchVersionInfo(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  return { size, modules, isFunc };
}

function drawCodewords(size, modules, isFunc, codewords) {
  const totalBits = codewords.length * 8;
  let bitIdx = 0;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const upward = ((right + 1) & 2) === 0;
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          const byte = codewords[bitIdx >>> 3];
          bit = (byte >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        modules[r][c] = bit;
      }
    }
  }
}

function applyMask(size, modules, isFunc, mask) {
  const masked = modules.map((row) => row.slice());
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (isFunc[r][c]) continue;
      let invert = false;
      switch (mask) {
        case 0: invert = (r + c) % 2 === 0; break;
        case 1: invert = r % 2 === 0; break;
        case 2: invert = c % 3 === 0; break;
        case 3: invert = (r + c) % 3 === 0; break;
        case 4: invert = (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0; break;
        case 5: invert = ((r * c) % 2) + ((r * c) % 3) === 0; break;
        case 6: invert = (((r * c) % 2) + ((r * c) % 3)) % 2 === 0; break;
        case 7: invert = (((r + c) % 2) + ((r * c) % 3)) % 2 === 0; break;
      }
      if (invert) masked[r][c] ^= 1;
    }
  }
  return masked;
}

function drawFormatBits(size, modules, eccBits, mask) {
  const bits = getBchFormatInfo(eccBits, mask);
  for (let i = 0; i <= 5; i++) modules[8][i] = (bits >>> i) & 1;
  modules[8][7] = (bits >>> 6) & 1;
  modules[8][8] = (bits >>> 7) & 1;
  modules[7][8] = (bits >>> 8) & 1;
  for (let i = 9; i < 15; i++) modules[14 - i][8] = (bits >>> i) & 1;

  for (let i = 0; i < 8; i++) modules[size - 1 - i][8] = (bits >>> i) & 1;
  for (let i = 8; i < 15; i++) modules[8][size - 15 + i] = (bits >>> i) & 1;
}

function computePenalty(size, m) {
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules in row/col
  for (let r = 0; r < size; r++) {
    let runColor = m[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (m[r][c] === runColor) {
        runLen++;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = m[r][c];
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c++) {
    let runColor = m[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (m[r][c] === runColor) {
        runLen++;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = m[r][c];
        runLen = 1;
      }
    }
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const sum = m[r][c] + m[r][c + 1] + m[r + 1][c] + m[r + 1][c + 1];
      if (sum === 0 || sum === 4) penalty += 3;
    }
  }

  // Rule 3: finder-like pattern 1:1:3:1:1 with 4 light modules
  const matchFinder = (line) => {
    let count = 0;
    for (let i = 0; i <= line.length - 11; i++) {
      if (
        (line[i] === 1 && line[i + 1] === 0 && line[i + 2] === 1 && line[i + 3] === 1 &&
          line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 &&
          line[i + 7] === 0 && line[i + 8] === 0 && line[i + 9] === 0 && line[i + 10] === 0) ||
        (line[i] === 0 && line[i + 1] === 0 && line[i + 2] === 0 && line[i + 3] === 0 &&
          line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 &&
          line[i + 7] === 1 && line[i + 8] === 1 && line[i + 9] === 0 && line[i + 10] === 1)
      ) {
        count++;
      }
    }
    return count;
  };
  for (let r = 0; r < size; r++) penalty += matchFinder(m[r]) * 40;
  for (let c = 0; c < size; c++) {
    const col = new Int8Array(size);
    for (let r = 0; r < size; r++) col[r] = m[r][c];
    penalty += matchFinder(col) * 40;
  }

  // Rule 4: dark ratio
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) darkCount += m[r][c];
  }
  const percent = (darkCount * 100) / (size * size);
  const k = Math.floor(Math.abs(percent - 50) / 5);
  penalty += k * 10;

  return penalty;
}

export function generateQrMatrix(text) {
  const bytes = utf8Bytes(text);
  const spec = selectSpec(bytes.length);
  const codewords = buildCodewords(bytes, spec);
  const { size, modules, isFunc } = placeFunctionPatterns(spec.v);

  drawCodewords(size, modules, isFunc, codewords);

  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestGrid = null;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMask(size, modules, isFunc, mask);
    drawFormatBits(size, candidate, spec.eccBits, mask);
    const penalty = computePenalty(size, candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestGrid = candidate;
    }
  }

  return {
    version: spec.v,
    ecc: spec.ecc,
    mask: bestMask,
    size,
    modules: bestGrid.map((row) => Array.from(row)),
  };
}

export function renderQrSvg(text, options = {}) {
  const {
    margin = 3,
    darkColor = '#182026',
    lightColor = '#FFFFFF',
    sizePx = 220,
  } = options;

  const qr = generateQrMatrix(text);
  const viewSize = qr.size + margin * 2;
  const rects = [];

  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (qr.modules[r][c] === 1) {
        rects.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" ` +
    `width="${sizePx}" height="${sizePx}" shape-rendering="crispEdges" role="img" aria-label="同步連結 QR Code">` +
    `<rect width="${viewSize}" height="${viewSize}" fill="${lightColor}" rx="4"/>` +
    `<path d="${rects.join('')}" fill="${darkColor}"/>` +
    `</svg>`
  );
}
