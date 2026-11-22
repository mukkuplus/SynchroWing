/**
 * WatchParty Sync - High-Accuracy Local Timer OCR Engine v4
 * ・背景色（白背景 vs 黒背景）の自動判定により背景の隙間誤認識を防止
 * ・ぼかし特徴ベクトルによるコサイン類似度マッチング（細字・太字・アンチエイリアス差を吸収）
 * ・Windows標準フォント（Segoe UI / Meiryo / Yu Gothic UI / Consolas / Arial）の標準ウェイト＆太字対応
 * ・細字「1」のテンプレート除外バグを修正し、00:12:01 等の細身デジタルタイマーを高精度に認識
 */

(function (global) {
  const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
  const GRID_W = 16;
  const GRID_H = 24;
  const FONT_SPECS = [
    '28px "Segoe UI", "Meiryo", "Yu Gothic UI", sans-serif',
    'bold 28px "Segoe UI", "Meiryo", "Yu Gothic UI", sans-serif',
    '28px "Arial", "Helvetica", "Verdana", sans-serif',
    'bold 28px "Arial", "Helvetica", "Verdana", sans-serif',
    '28px "Consolas", "Courier New", monospace',
    'bold 28px "Consolas", "Courier New", monospace'
  ];

  let digitTemplates = null;

  // Apply 3x3 smoothing blur so 1px stroke thickness differences don't hurt matching
  function computeBlurredVector(norm, w, h) {
    const vec = new Float32Array(w * h);
    let sqSum = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;
        let cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const weight = dx === 0 && dy === 0 ? 2.0 : 1.0;
            sum += norm[ny * w + nx] * weight;
            cnt += weight;
          }
        }
        const val = sum / cnt;
        vec[y * w + x] = val;
        sqSum += val * val;
      }
    }
    const normLen = Math.sqrt(sqSum) || 1;
    for (let i = 0; i < vec.length; i++) {
      vec[i] /= normLen;
    }
    return vec;
  }

  function buildDigitTemplates() {
    if (digitTemplates) return digitTemplates;
    digitTemplates = [];

    const cw = 36;
    const ch = 44;
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    for (const d of DIGITS) {
      for (const font of FONT_SPECS) {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, cw, ch);
        ctx.fillStyle = '#fff';
        ctx.font = font;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(d, cw / 2, ch / 2);

        const rgba = ctx.getImageData(0, 0, cw, ch).data;
        const bin = new Uint8Array(cw * ch);
        let minX = cw, minY = ch, maxX = -1, maxY = -1;
        for (let y = 0; y < ch; y++) {
          for (let x = 0; x < cw; x++) {
            const v = rgba[(y * cw + x) * 4] > 110 ? 1 : 0;
            bin[y * cw + x] = v;
            if (v) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        if (maxX >= minX && maxY >= minY) {
          const bw = maxX - minX + 1;
          const bh = maxY - minY + 1;
          const norm = resampleToGrid(bin, cw, minX, minY, bw, bh, GRID_W, GRID_H);
          const holeInfo = analyzeInternalHoles(norm, GRID_W, GRID_H);
          digitTemplates.push({
            char: d,
            aspect: bw / Math.max(1, bh),
            bitmap: norm,
            vec: computeBlurredVector(norm, GRID_W, GRID_H),
            holes: holeInfo.count
          });
        }
      }
    }
    return digitTemplates;
  }

  function resampleToGrid(bin, fullW, rx, ry, rw, rh, outW, outH) {
    const out = new Uint8Array(outW * outH);
    for (let y = 0; y < outH; y++) {
      const sy = Math.min(ry + rh - 1, ry + Math.floor(((y + 0.5) * rh) / outH));
      for (let x = 0; x < outW; x++) {
        const sx = Math.min(rx + rw - 1, rx + Math.floor(((x + 0.5) * rw) / outW));
        out[y * outW + x] = bin[sy * fullW + sx];
      }
    }
    return out;
  }

  function regionDensity(norm, x0, x1, y0, y1) {
    let ones = 0;
    let total = 0;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        ones += norm[y * GRID_W + x];
        total++;
      }
    }
    return total > 0 ? ones / total : 0;
  }

  function analyzeInternalHoles(norm, w, h) {
    const pw = w + 2;
    const ph = h + 2;
    const grid = new Uint8Array(pw * ph);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        grid[(y + 1) * pw + (x + 1)] = norm[y * w + x];
      }
    }

    const visited = new Uint8Array(pw * ph);
    const queue = new Int32Array(pw * ph);
    let bgComponents = 0;
    let holeCount = 0;
    let holeYSum = 0;
    let holePixels = 0;

    for (let startIdx = 0; startIdx < pw * ph; startIdx++) {
      if (grid[startIdx] === 0 && !visited[startIdx]) {
        bgComponents++;
        let head = 0;
        let tail = 0;
        let area = 0;
        let ySum = 0;
        visited[startIdx] = 1;
        queue[tail++] = startIdx;

        while (head < tail) {
          const cur = queue[head++];
          const cx = cur % pw;
          const cy = (cur - cx) / pw;
          area++;
          ySum += cy - 1;

          const neighbors = [
            cy > 0 ? cur - pw : -1,
            cy < ph - 1 ? cur + pw : -1,
            cx > 0 ? cur - 1 : -1,
            cx < pw - 1 ? cur + 1 : -1
          ];
          for (const nb of neighbors) {
            if (nb >= 0 && grid[nb] === 0 && !visited[nb]) {
              visited[nb] = 1;
              queue[tail++] = nb;
            }
          }
        }
        if (bgComponents > 1 && area >= 4) {
          holeCount++;
          holeYSum += ySum;
          holePixels += area;
        }
      }
    }
    return {
      count: holeCount,
      avgY: holePixels > 0 ? holeYSum / holePixels / h : 0.5
    };
  }

  function createBinaryCandidates(imgData) {
    const { data, width, height } = imgData;
    const n = width * height;

    const lum = new Float32Array(n);
    const minRGB = new Float32Array(n);
    const maxRGB = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      const r = data[i * 4];
      const g = data[i * 4 + 1];
      const b = data[i * 4 + 2];
      lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      minRGB[i] = Math.min(r, g, b);
      maxRGB[i] = Math.max(r, g, b);
    }

    // Estimate background polarity from border pixels + interior brightness
    let borderLumSum = 0;
    let borderCnt = 0;
    for (let x = 0; x < width; x++) {
      borderLumSum += lum[x] + lum[(height - 1) * width + x];
      borderCnt += 2;
    }
    for (let y = 1; y < height - 1; y++) {
      borderLumSum += lum[y * width] + lum[y * width + (width - 1)];
      borderCnt += 2;
    }
    const borderMeanLum = borderCnt > 0 ? borderLumSum / borderCnt : 128;

    let brightCount = 0;
    let darkCount = 0;
    const yStart = Math.floor(height * 0.25);
    const yEnd = Math.ceil(height * 0.75);
    for (let y = yStart; y < yEnd; y++) {
      for (let x = 0; x < width; x++) {
        const l = lum[y * width + x];
        if (l > 170) brightCount++;
        else if (l < 85) darkCount++;
      }
    }
    const clearlyLightBg = brightCount > darkCount * 1.25 && borderMeanLum >= 135;
    const clearlyDarkBg = darkCount > brightCount * 1.25 && borderMeanLum <= 120;
    const tryLightBg = clearlyLightBg || !clearlyDarkBg;
    const tryDarkBg = clearlyDarkBg || !clearlyLightBg;

    function binarizeChannel(arr, invert, factor) {
      const y0 = Math.floor(height * 0.18);
      const y1 = Math.max(y0 + 1, Math.ceil(height * 0.82));
      const x0 = Math.floor(width * 0.05);
      const x1 = Math.max(x0 + 1, Math.ceil(width * 0.95));

      let minV = 255;
      let maxV = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const val = invert ? 255 - arr[y * width + x] : arr[y * width + x];
          if (val < minV) minV = val;
          if (val > maxV) maxV = val;
        }
      }

      const range = maxV - minV;
      if (range < 22) return null;
      const thresh = minV + range * factor;
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const val = invert ? 255 - arr[i] : arr[i];
        out[i] = val >= thresh ? 1 : 0;
      }
      return out;
    }

    const candidates = [];
    if (tryLightBg) {
      // Light/mid-light background (e.g., white/pastel box with black/cyan/blue digits)
      for (const f of [0.45, 0.55]) {
        const cMin = binarizeChannel(minRGB, true, f);
        if (cMin) candidates.push(cMin);
        const cLum = binarizeChannel(lum, true, f);
        if (cLum) candidates.push(cLum);
      }
    }
    if (tryDarkBg) {
      // Dark/mid-dark background (e.g., black/translucent box with white/cyan/yellow digits)
      for (const f of [0.45, 0.55]) {
        const cMax = binarizeChannel(maxRGB, false, f);
        if (cMax) candidates.push(cMax);
        const cLum = binarizeChannel(lum, false, f);
        if (cLum) candidates.push(cLum);
      }
    }

    return candidates;
  }

  function extractDigitRowComponents(bin, width, height) {
    const visited = new Uint8Array(width * height);
    const queue = new Int32Array(width * height);
    const blobs = [];

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (bin[idx] === 1 && !visited[idx]) {
          let head = 0;
          let tail = 0;
          visited[idx] = 1;
          queue[tail++] = idx;

          let minX = x, maxX = x, minY = y, maxY = y;
          let area = 0;

          while (head < tail) {
            const cur = queue[head++];
            area++;
            const cx = cur % width;
            const cy = (cur - cx) / width;
            if (cx < minX) minX = cx;
            if (cx > maxX) maxX = cx;
            if (cy < minY) minY = cy;
            if (cy > maxY) maxY = cy;

            if (cy > 0) {
              const up = cur - width;
              if (bin[up] && !visited[up]) { visited[up] = 1; queue[tail++] = up; }
            }
            if (cy < height - 1) {
              const dn = cur + width;
              if (bin[dn] && !visited[dn]) { visited[dn] = 1; queue[tail++] = dn; }
            }
            if (cx > 0) {
              const lf = cur - 1;
              if (bin[lf] && !visited[lf]) { visited[lf] = 1; queue[tail++] = lf; }
            }
            if (cx < width - 1) {
              const rt = cur + 1;
              if (bin[rt] && !visited[rt]) { visited[rt] = 1; queue[tail++] = rt; }
            }
          }

          const bw = maxX - minX + 1;
          const bh = maxY - minY + 1;
          const cy = (minY + maxY) / 2;

          if (
            bh >= Math.max(10, height * 0.18) &&
            bh <= height * 0.94 &&
            bw >= 3 &&
            bw <= width * 0.35 &&
            cy >= height * 0.14 &&
            cy <= height * 0.86 &&
            area >= 12
          ) {
            blobs.push({ x: minX, y: minY, w: bw, h: bh, cy, area });
          }
        }
      }
    }

    if (blobs.length < 4) return [];

    let bestCluster = [];
    for (const ref of blobs) {
      const cluster = blobs.filter(
        (b) =>
          Math.abs(b.h - ref.h) <= Math.max(6, ref.h * 0.25) &&
          Math.abs(b.cy - ref.cy) <= Math.max(6, ref.h * 0.22)
      );
      if (cluster.length > bestCluster.length) {
        bestCluster = cluster;
      }
    }

    if (bestCluster.length < 4 || bestCluster.length > 8) return [];
    bestCluster.sort((a, b) => a.x - b.x);
    return bestCluster;
  }

  function classifyDigitBlob(bin, fullW, blob, templates, maxBlobW, maxAspect) {
    const aspect = blob.w / Math.max(1, blob.h);

    // Very narrow vertical bar is definitely '1'
    if (aspect < 0.38 || (maxAspect >= 0.50 && blob.w < maxBlobW * 0.62 && aspect < 0.48)) {
      return { char: '1', score: 0.96 };
    }

    const norm = resampleToGrid(bin, fullW, blob.x, blob.y, blob.w, blob.h, GRID_W, GRID_H);
    const vec = computeBlurredVector(norm, GRID_W, GRID_H);
    const holeInfo = analyzeInternalHoles(norm, GRID_W, GRID_H);
    const holes = holeInfo.count;

    const botBar = regionDensity(norm, 2, 13, 19, 23);
    const midBar = regionDensity(norm, 4, 11, 10, 13);
    const centerBox = regionDensity(norm, 5, 10, 9, 14);
    const leftEdge = regionDensity(norm, 0, 3, 4, 19);

    let bestChar = '0';
    let bestScore = -1;

    for (const tpl of templates) {
      // Allow '1' to compete for slender/serifed '1's, but penalize if blob is very wide
      if (tpl.char === '1' && aspect > 0.62) continue;

      // Cosine similarity on blurred feature vectors
      let dot = 0;
      for (let i = 0; i < vec.length; i++) {
        dot += vec[i] * tpl.vec[i];
      }
      let score = dot;

      // Aspect ratio consistency bonus
      const aspDiff = Math.abs(aspect - tpl.aspect);
      score -= aspDiff * 0.22;

      // Topological hole matching
      if (holes === tpl.holes) {
        score += 0.12;
      } else {
        score -= 0.14 * Math.abs(holes - tpl.holes);
      }

      // Specific structural disambiguation
      if (tpl.char === '0' && holes === 1 && centerBox < 0.15 && midBar < 0.22) {
        score += 0.12;
      } else if (tpl.char === '1' && holes === 0 && leftEdge < 0.30 && botBar < 0.45) {
        score += 0.10;
      } else if (tpl.char === '2' && holes === 0 && botBar > 0.55) {
        score += 0.10;
      } else if (tpl.char === '6' && holes === 1 && holeInfo.avgY > 0.52) {
        score += 0.12;
      } else if (tpl.char === '9' && holes === 1 && holeInfo.avgY < 0.48) {
        score += 0.12;
      } else if (tpl.char === '8' && holes >= 2) {
        score += 0.14;
      }

      if (score > bestScore) {
        bestScore = score;
        bestChar = tpl.char;
      }
    }

    return { char: bestChar, score: bestScore };
  }

  function parseTimestampToSeconds(rawText) {
    if (!rawText) return null;
    const cleaned = String(rawText)
      .replace(/[OQoD]/g, '0')
      .replace(/[Il|!]/g, '1')
      .replace(/[Zz]/g, '2')
      .replace(/[Ss]/g, '5')
      .replace(/[Bb]/g, '8')
      .replace(/[.;]/g, ':')
      .replace(/[^0-9:]/g, '');

    const matchHMS = cleaned.match(/(\d{1,2}):(\d{2}):(\d{2})/);
    if (matchHMS) {
      const h = parseInt(matchHMS[1], 10);
      const m = parseInt(matchHMS[2], 10);
      const s = parseInt(matchHMS[3], 10);
      if (h < 24 && m < 60 && s < 60) {
        return {
          formatted: `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`,
          seconds: h * 3600 + m * 60 + s
        };
      }
    }

    const matchMS = cleaned.match(/(\d{1,3}):(\d{2})/);
    if (matchMS) {
      const m = parseInt(matchMS[1], 10);
      const s = parseInt(matchMS[2], 10);
      if (m < 300 && s < 60) {
        const totalSeconds = m * 60 + s;
        const h = Math.floor(totalSeconds / 3600);
        const remM = Math.floor((totalSeconds % 3600) / 60);
        const remS = totalSeconds % 60;
        const formatted =
          h > 0
            ? `${h}:${String(remM).padStart(2, '0')}:${String(remS).padStart(2, '0')}`
            : `${m}:${String(s).padStart(2, '0')}`;
        return {
          formatted,
          seconds: totalSeconds
        };
      }
    }

    const digitsOnly = cleaned.replace(/:/g, '');
    if (digitsOnly.length === 4) {
      const m = parseInt(digitsOnly.slice(0, 2), 10);
      const s = parseInt(digitsOnly.slice(2, 4), 10);
      if (m < 60 && s < 60) {
        return {
          formatted: `${m}:${String(s).padStart(2, '0')}`,
          seconds: m * 60 + s
        };
      }
    } else if (digitsOnly.length === 5) {
      const h = parseInt(digitsOnly.slice(0, 1), 10);
      const m = parseInt(digitsOnly.slice(1, 3), 10);
      const s = parseInt(digitsOnly.slice(3, 5), 10);
      if (m < 60 && s < 60) {
        return {
          formatted: `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`,
          seconds: h * 3600 + m * 60 + s
        };
      }
    } else if (digitsOnly.length === 6) {
      const h = parseInt(digitsOnly.slice(0, 2), 10);
      const m = parseInt(digitsOnly.slice(2, 4), 10);
      const s = parseInt(digitsOnly.slice(4, 6), 10);
      if (h < 24 && m < 60 && s < 60) {
        return {
          formatted: `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`,
          seconds: h * 3600 + m * 60 + s
        };
      }
    }

    return null;
  }

  function detectMinusSignInBinary(bin, width, height, digitBlobs) {
    if (!digitBlobs || digitBlobs.length < 4) return false;
    let hSum = 0;
    let cySum = 0;
    for (const b of digitBlobs) {
      hSum += b.h;
      cySum += b.cy;
    }
    const avgH = hSum / digitBlobs.length;
    const rowCy = cySum / digitBlobs.length;

    const first = digitBlobs[0];
    const last = digitBlobs[digitBlobs.length - 1];
    // Search horizontal band around the middle of the digit row, from before the first digit through the last digit
    const searchX0 = Math.max(0, Math.floor(first.x - avgH * 1.1));
    const searchX1 = Math.min(width - 1, Math.ceil(last.x + last.w));
    const searchY0 = Math.max(0, Math.floor(rowCy - avgH * 0.34));
    const searchY1 = Math.min(height - 1, Math.ceil(rowCy + avgH * 0.34));

    const visited = new Uint8Array(width * height);
    const queue = new Int32Array(width * height);

    for (let y = searchY0; y <= searchY1; y++) {
      for (let x = searchX0; x <= searchX1; x++) {
        const startIdx = y * width + x;
        if (bin[startIdx] !== 1 || visited[startIdx]) continue;

        let head = 0;
        let tail = 0;
        visited[startIdx] = 1;
        queue[tail++] = startIdx;

        let minX = x, maxX = x, minY = y, maxY = y;
        let area = 0;

        while (head < tail) {
          const cur = queue[head++];
          area++;
          const cx = cur % width;
          const cy = (cur - cx) / width;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;

          if (cy > 0) {
            const up = cur - width;
            if (bin[up] && !visited[up]) { visited[up] = 1; queue[tail++] = up; }
          }
          if (cy < height - 1) {
            const dn = cur + width;
            if (bin[dn] && !visited[dn]) { visited[dn] = 1; queue[tail++] = dn; }
          }
          if (cx > 0) {
            const lf = cur - 1;
            if (bin[lf] && !visited[lf]) { visited[lf] = 1; queue[tail++] = lf; }
          }
          if (cx < width - 1) {
            const rt = cur + 1;
            if (bin[rt] && !visited[rt]) { visited[rt] = 1; queue[tail++] = rt; }
          }
        }

        const bw = maxX - minX + 1;
        const bh = maxY - minY + 1;
        const cy = (minY + maxY) / 2;
        const aspect = bw / Math.max(1, bh);
        const fill = area / Math.max(1, bw * bh);

        // Minus sign geometry: horizontal bar centered vertically in the digit row
        if (
          bw >= Math.max(4, avgH * 0.15) &&
          bw <= avgH * 0.95 &&
          bh >= 1 &&
          bh <= Math.max(6, avgH * 0.26) &&
          aspect >= 1.7 &&
          fill >= 0.50 &&
          Math.abs(cy - rowCy) <= avgH * 0.28
        ) {
          // Verify it is NOT inside any digit's bounding box (i.e., either before the first digit or inside a gap between digits)
          const overlapsDigit = digitBlobs.some(
            (d) => maxX >= d.x + 1 && minX <= d.x + d.w - 1
          );
          if (!overlapsDigit) {
            const beforeFirst = maxX <= first.x + 2 && first.x - maxX <= avgH * 0.95;
            let inDigitGap = false;
            for (let i = 0; i < digitBlobs.length - 1; i++) {
              const leftEnd = digitBlobs[i].x + digitBlobs[i].w;
              const rightStart = digitBlobs[i + 1].x;
              if (minX >= leftEnd - 2 && maxX <= rightStart + 2) {
                inDigitGap = true;
                break;
              }
            }
            if (beforeFirst || inDigitGap) {
              return true;
            }
          }
        }
      }
    }
    return false;
  }

  function recognizeTimerFromCanvas(sourceEl) {
    const templates = buildDigitTemplates();
    const srcW = sourceEl.width || sourceEl.naturalWidth || 0;
    const srcH = sourceEl.height || sourceEl.naturalHeight || 0;
    if (srcW < 16 || srcH < 10) {
      return {
        ok: false,
        error: '画像サイズが小さすぎます。'
      };
    }

    const targetH = 84;
    const scale = Math.max(1, Math.min(3, targetH / Math.max(16, srcH)));
    const innerW = Math.max(32, Math.round(srcW * scale));
    const innerH = Math.max(24, Math.round(srcH * scale));
    const pad = 6;
    const width = innerW + pad * 2;
    const height = innerH + pad * 2;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(sourceEl, 0, 0, srcW, srcH, pad, pad, innerW, innerH);
    // Extend edge pixels into padding so tight manual crops never clip digits at canvas border
    ctx.drawImage(canvas, pad, pad, innerW, 1, pad, 0, innerW, pad);
    ctx.drawImage(canvas, pad, pad + innerH - 1, innerW, 1, pad, pad + innerH, innerW, pad);
    ctx.drawImage(canvas, pad, 0, 1, height, 0, 0, pad, height);
    ctx.drawImage(canvas, pad + innerW - 1, 0, 1, height, pad + innerW, 0, pad, height);
    const imgData = ctx.getImageData(0, 0, width, height);

    const candidates = createBinaryCandidates(imgData);
    let bestCandidate = null;
    let bestScore = -1;

    for (const bin of candidates) {
      const digitBlobs = extractDigitRowComponents(bin, width, height);
      if (digitBlobs.length < 4 || digitBlobs.length > 6) continue;

      let maxBlobW = 1;
      let maxAspect = 0;
      for (const b of digitBlobs) {
        if (b.w > maxBlobW) maxBlobW = b.w;
        const asp = b.w / Math.max(1, b.h);
        if (asp > maxAspect) maxAspect = asp;
      }

      let digitsStr = '';
      let scoreSum = 0;
      for (const blob of digitBlobs) {
        const res = classifyDigitBlob(bin, width, blob, templates, maxBlobW, maxAspect);
        digitsStr += res.char;
        scoreSum += res.score;
      }
      const avgScore = scoreSum / digitBlobs.length;
      const parsed = parseTimestampToSeconds(digitsStr);
      if (parsed && avgScore > bestScore) {
        const isNegative = detectMinusSignInBinary(bin, width, height, digitBlobs);
        const signedSeconds = isNegative ? -parsed.seconds : parsed.seconds;
        bestScore = avgScore;
        bestCandidate = {
          rawText: isNegative ? `-${digitsStr}` : digitsStr,
          formatted: isNegative ? `-${parsed.formatted}` : parsed.formatted,
          seconds: signedSeconds,
          isNegative,
          avgScore,
          digitCount: digitBlobs.length,
          confidence: Math.round(Math.min(100, avgScore * 100))
        };
      }
    }

    if (bestCandidate && bestScore >= 0.45) {
      return { ok: true, ...bestCandidate };
    }

    return {
      ok: false,
      error: 'タイマーの数字を認識できませんでした。数字の部分だけを囲んで再度お試しください。'
    };
  }

  async function recognizeTimerFromDataUrl(dataUrl) {
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = reject;
      image.src = dataUrl;
    });
    return recognizeTimerFromCanvas(img);
  }

  // ================= Auto Timer Box Detection on Full Frame =================
  function buildIntegralImage(arr, w, h) {
    const stride = w + 1;
    const integ = new Float64Array(stride * (h + 1));
    for (let y = 0; y < h; y++) {
      let rowSum = 0;
      const rowOff = y * w;
      const integRow = (y + 1) * stride;
      const integPrev = y * stride;
      for (let x = 0; x < w; x++) {
        rowSum += arr[rowOff + x];
        integ[integRow + x + 1] = integ[integPrev + x + 1] + rowSum;
      }
    }
    return integ;
  }

  function buildAdaptiveBinaryMaps(imgData) {
    const { data, width: w, height: h } = imgData;
    const n = w * h;
    const lum = new Float32Array(n);
    const minRGB = new Float32Array(n);
    const maxRGB = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      const r = data[i * 4];
      const g = data[i * 4 + 1];
      const b = data[i * 4 + 2];
      lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      minRGB[i] = Math.min(r, g, b);
      maxRGB[i] = Math.max(r, g, b);
    }

    const integLum = buildIntegralImage(lum, w, h);
    const integMin = buildIntegralImage(minRGB, w, h);
    const integMax = buildIntegralImage(maxRGB, w, h);
    const stride = w + 1;
    const radius = Math.max(10, Math.min(20, Math.round(h * 0.036)));

    // Map 0: Dark/colored digits on light background (e.g. white timer box)
    // Map 1: Bright digits on dark background (e.g. black timer box or dark video)
    const darkOnLight = new Uint8Array(n);
    const lightOnDark = new Uint8Array(n);

    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(h - 1, y + radius);
      const r0 = y0 * stride;
      const r1 = (y1 + 1) * stride;
      const dy = y1 - y0 + 1;
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - radius);
        const x1 = Math.min(w - 1, x + radius);
        const area = dy * (x1 - x0 + 1);
        const idx = y * w + x;

        const meanLum = (integLum[r1 + x1 + 1] - integLum[r0 + x1 + 1] - integLum[r1 + x0] + integLum[r0 + x0]) / area;
        const meanMin = (integMin[r1 + x1 + 1] - integMin[r0 + x1 + 1] - integMin[r1 + x0] + integMin[r0 + x0]) / area;
        const meanMax = (integMax[r1 + x1 + 1] - integMax[r0 + x1 + 1] - integMax[r1 + x0] + integMax[r0 + x0]) / area;

        if (lum[idx] < meanLum - 20 || minRGB[idx] < meanMin - 24) {
          darkOnLight[idx] = 1;
        }
        if (lum[idx] > meanLum + 20 || maxRGB[idx] > meanMax + 24) {
          lightOnDark[idx] = 1;
        }
      }
    }

    return [darkOnLight, lightOnDark];
  }

  function rectIoU(a, b) {
    const ix0 = Math.max(a.nx, b.nx);
    const iy0 = Math.max(a.ny, b.ny);
    const ix1 = Math.min(a.nx + a.nw, b.nx + b.nw);
    const iy1 = Math.min(a.ny + a.nh, b.ny + b.nh);
    const iw = Math.max(0, ix1 - ix0);
    const ih = Math.max(0, iy1 - iy0);
    const inter = iw * ih;
    if (inter <= 0) return 0;
    const union = a.nw * a.nh + b.nw * b.nh - inter;
    return union > 0 ? inter / union : 0;
  }

  function findTimerCandidateBoxesInImageData(imgData) {
    const { width: w, height: h } = imgData;
    if (w < 64 || h < 48) return [];

    const maps = buildAdaptiveBinaryMaps(imgData);
    const rawCandidates = [];

    const minDigitH = Math.max(8, Math.floor(h * 0.022));
    const maxDigitH = Math.max(24, Math.floor(h * 0.22));
    const maxDotDim = Math.max(14, Math.round(h * 0.045));
    const maxDotArea = Math.max(140, Math.round(maxDotDim * maxDotDim * 0.85));
    const visited = new Uint8Array(w * h);
    const queue = new Int32Array(w * h);

    for (const bin of maps) {
      visited.fill(0);
      const digitBlobs = [];
      const dotBlobs = [];

      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const startIdx = y * w + x;
          if (bin[startIdx] !== 1 || visited[startIdx]) continue;

          let head = 0;
          let tail = 0;
          visited[startIdx] = 1;
          queue[tail++] = startIdx;

          let minX = x, maxX = x, minY = y, maxY = y;
          let area = 0;

          while (head < tail) {
            const cur = queue[head++];
            area++;
            const cx = cur % w;
            const cy = (cur - cx) / w;
            if (cx < minX) minX = cx;
            if (cx > maxX) maxX = cx;
            if (cy < minY) minY = cy;
            if (cy > maxY) maxY = cy;

            if (cy > 0) {
              const up = cur - w;
              if (bin[up] && !visited[up]) { visited[up] = 1; queue[tail++] = up; }
            }
            if (cy < h - 1) {
              const dn = cur + w;
              if (bin[dn] && !visited[dn]) { visited[dn] = 1; queue[tail++] = dn; }
            }
            if (cx > 0) {
              const lf = cur - 1;
              if (bin[lf] && !visited[lf]) { visited[lf] = 1; queue[tail++] = lf; }
            }
            if (cx < w - 1) {
              const rt = cur + 1;
              if (bin[rt] && !visited[rt]) { visited[rt] = 1; queue[tail++] = rt; }
            }
          }

          const bw = maxX - minX + 1;
          const bh = maxY - minY + 1;
          const fillRatio = area / Math.max(1, bw * bh);

          if (
            bh >= minDigitH &&
            bh <= maxDigitH &&
            bw >= 2 &&
            bw <= bh * 1.15 &&
            area >= 10 &&
            fillRatio >= 0.12 &&
            fillRatio <= 0.94
          ) {
            digitBlobs.push({
              x: minX,
              y: minY,
              w: bw,
              h: bh,
              cx: (minX + maxX) / 2,
              cy: (minY + maxY) / 2
            });
          }
          if (bw >= 1 && bw <= maxDotDim && bh >= 1 && bh <= maxDotDim && area >= 2 && area <= maxDotArea) {
            dotBlobs.push({
              x: minX,
              y: minY,
              w: bw,
              h: bh,
              cx: (minX + maxX) / 2,
              cy: (minY + maxY) / 2
            });
          }
        }
      }

      if (digitBlobs.length < 4) continue;

      // Sort by X so horizontal runs can be built cleanly
      digitBlobs.sort((a, b) => a.x - b.x);

      const usedRowSeeds = new Set();
      for (let i = 0; i < digitBlobs.length; i++) {
        const ref = digitBlobs[i];
        const rowKey = `${Math.round(ref.cy / 5)}_${Math.round(ref.h / 5)}`;
        if (usedRowSeeds.has(rowKey)) continue;
        usedRowSeeds.add(rowKey);

        const rowBlobs = digitBlobs.filter(
          (b) =>
            Math.abs(b.cy - ref.cy) <= Math.max(4, ref.h * 0.28) &&
            Math.abs(b.h - ref.h) <= Math.max(4, ref.h * 0.28)
        );
        if (rowBlobs.length < 4) continue;

        // Split rowBlobs into horizontally contiguous runs (allowing colon gap up to ~1.55 * h for slender '1's)
        const runs = [];
        let curRun = [rowBlobs[0]];
        for (let k = 1; k < rowBlobs.length; k++) {
          const prev = curRun[curRun.length - 1];
          const cur = rowBlobs[k];
          const gap = cur.x - (prev.x + prev.w);
          if (gap < -3) {
            // Horizontally overlapping duplicate/inner blob: keep the larger one without breaking the run
            if (cur.w * cur.h > prev.w * prev.h) {
              curRun[curRun.length - 1] = cur;
            }
            continue;
          }
          if (gap <= Math.max(10, ref.h * 1.55)) {
            curRun.push(cur);
          } else {
            if (curRun.length >= 4) runs.push(curRun);
            curRun = [cur];
          }
        }
        if (curRun.length >= 4) runs.push(curRun);

        for (const run of runs) {
          // Evaluate full run if 4..6 digits, or sliding windows of 6, 5, 4 if run is longer
          const slices = [];
          if (run.length >= 4 && run.length <= 6) {
            slices.push(run);
          } else if (run.length > 6 && run.length <= 14) {
            for (const len of [6, 5, 4]) {
              for (let s = 0; s <= run.length - len; s++) {
                slices.push(run.slice(s, s + len));
              }
            }
          }

          for (const grp of slices) {
            const minX = grp[0].x;
            const maxX = grp[grp.length - 1].x + grp[grp.length - 1].w;
            let minY = h, maxY = 0, hSum = 0;
            for (const b of grp) {
              if (b.y < minY) minY = b.y;
              if (b.y + b.h > maxY) maxY = b.y + b.h;
              hSum += b.h;
            }
            const avgH = hSum / grp.length;
            const boxW = maxX - minX;
            const boxH = maxY - minY;
            const aspect = boxW / Math.max(1, boxH);
            if (aspect < 1.7 || aspect > 8.2) continue;

            // Check if there are colon-like dots inside the horizontal gaps between digit pairs
            let colonHits = 0;
            for (let gIdx = 0; gIdx < grp.length - 1; gIdx++) {
              const leftEnd = grp[gIdx].x + grp[gIdx].w;
              const rightStart = grp[gIdx + 1].x;
              const gapW = rightStart - leftEnd;
              if (gapW >= Math.max(2, avgH * 0.14)) {
                const dotsInGap = dotBlobs.filter(
                  (d) =>
                    d.cx >= leftEnd - 1 &&
                    d.cx <= rightStart + 1 &&
                    d.cy >= minY &&
                    d.cy <= maxY
                );
                if (dotsInGap.length >= 2) colonHits++;
              }
            }

            // Add comfortable padding around the detected digits (extra horizontal room for '-' in 00:00:-03 / -00:00:03)
            const padX = Math.max(8, Math.round(avgH * 0.45));
            const padY = Math.max(5, Math.round(avgH * 0.28));
            const px0 = Math.max(0, minX - padX);
            const py0 = Math.max(0, minY - padY);
            const px1 = Math.min(w, maxX + padX);
            const py1 = Math.min(h, maxY + padY);

            const nx = px0 / w;
            const ny = py0 / h;
            const nw = (px1 - px0) / w;
            const nh = (py1 - py0) / h;

            // Heuristic priority score: 6 digits & colons & corner/edge placement are strongest signals
            let heuristicScore = 0;
            if (grp.length === 6) heuristicScore += 3.0;
            else if (grp.length === 5) heuristicScore += 2.0;
            else heuristicScore += 1.2;

            heuristicScore += Math.min(2, colonHits) * 2.2;

            const centerX = nx + nw / 2;
            const centerY = ny + nh / 2;
            const nearTopOrBottom = centerY < 0.25 || centerY > 0.75;
            const nearLeftOrRight = centerX < 0.30 || centerX > 0.70;
            if (nearTopOrBottom) heuristicScore += 0.8;
            if (nearLeftOrRight) heuristicScore += 0.6;

            rawCandidates.push({
              nx,
              ny,
              nw,
              nh,
              digitCount: grp.length,
              colonHits,
              heuristicScore
            });
          }
        }
      }
    }

    // Deduplicate overlapping candidates keeping the highest heuristicScore
    rawCandidates.sort((a, b) => b.heuristicScore - a.heuristicScore);
    const deduped = [];
    for (const cand of rawCandidates) {
      if (deduped.some((existing) => rectIoU(existing, cand) > 0.65)) continue;
      deduped.push(cand);
      if (deduped.length >= 16) break;
    }
    return deduped;
  }

  function autoDetectTimerRectFromCanvas(sourceCanvas) {
    const srcW = sourceCanvas.width || sourceCanvas.naturalWidth || 0;
    const srcH = sourceCanvas.height || sourceCanvas.naturalHeight || 0;
    if (srcW < 80 || srcH < 60) {
      return { ok: false, error: '映像サイズが小さすぎます。' };
    }

    const workW = Math.min(720, srcW);
    const workH = Math.max(48, Math.round(srcH * (workW / srcW)));
    const workCanvas = document.createElement('canvas');
    workCanvas.width = workW;
    workCanvas.height = workH;
    const wCtx = workCanvas.getContext('2d', { willReadFrequently: true });
    wCtx.drawImage(sourceCanvas, 0, 0, srcW, srcH, 0, 0, workW, workH);
    const workImgData = wCtx.getImageData(0, 0, workW, workH);

    const candidates = findTimerCandidateBoxesInImageData(workImgData);
    if (candidates.length === 0) {
      return { ok: false, error: 'タイマー候補が見つかりませんでした。' };
    }

    const cropCanvas = document.createElement('canvas');
    const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true });

    let bestMatch = null;
    let bestTotalScore = -1;

    for (const cand of candidates) {
      const sx = Math.max(0, Math.floor(cand.nx * srcW));
      const sy = Math.max(0, Math.floor(cand.ny * srcH));
      const sw = Math.max(16, Math.min(srcW - sx, Math.ceil(cand.nw * srcW)));
      const sh = Math.max(12, Math.min(srcH - sy, Math.ceil(cand.nh * srcH)));

      cropCanvas.width = sw;
      cropCanvas.height = sh;
      cropCtx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

      const ocrRes = recognizeTimerFromCanvas(cropCanvas);
      if (!ocrRes || !ocrRes.ok) continue;

      const baseScore = typeof ocrRes.avgScore === 'number' ? ocrRes.avgScore : (ocrRes.confidence || 0) / 100;
      if (baseScore < 0.52) continue;

      let totalScore = baseScore;
      if (ocrRes.digitCount === 6) totalScore += 0.16;
      else if (ocrRes.digitCount === 5) totalScore += 0.09;
      if (cand.colonHits >= 2) totalScore += 0.12;
      else if (cand.colonHits === 1) totalScore += 0.06;

      const cx = cand.nx + cand.nw / 2;
      const cy = cand.ny + cand.nh / 2;
      if (cy < 0.25 || cy > 0.75) totalScore += 0.04;
      if (cx < 0.30 || cx > 0.70) totalScore += 0.03;
      // Penalize native player bottom seekbar timestamps (e.g., "12:49 / 2:53:14" at very bottom edge)
      if (cy > 0.90 && cand.nh < 0.065) totalScore -= 0.28;

      if (totalScore > bestTotalScore) {
        bestTotalScore = totalScore;
        bestMatch = {
          ok: true,
          normRect: {
            nx: cand.nx,
            ny: cand.ny,
            nw: cand.nw,
            nh: cand.nh
          },
          formatted: ocrRes.formatted,
          seconds: ocrRes.seconds,
          confidence: ocrRes.confidence,
          rawText: ocrRes.rawText,
          previewDataUrl: cropCanvas.toDataURL('image/png')
        };
      }
    }

    if (bestMatch) {
      return bestMatch;
    }
    return { ok: false, error: 'タイマーの自動認識に失敗しました。手動で囲んでください。' };
  }

  function parseSignedTimeInput(rawText) {
    if (rawText === null || rawText === undefined) return null;
    // Normalize full-width characters (Japanese IME) and trim optional trailing 's' / '秒'
    let str = String(rawText)
      .trim()
      .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/＋/g, '+')
      .replace(/[－ー−―]/g, '-')
      .replace(/[：;；]/g, ':')
      .replace(/．/g, '.')
      .replace(/\s+/g, '')
      .replace(/[sS秒]+$/, '');

    if (!str) return null;

    let sign = 1;
    if (str.startsWith('+')) {
      str = str.slice(1);
    } else if (str.startsWith('-')) {
      sign = -1;
      str = str.slice(1);
    }
    if (!str || str.startsWith('+') || str.startsWith('-')) return null;

    // 1. HH:MM:SS(.fff)
    const hmsMatch = str.match(/^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
    if (hmsMatch) {
      const h = parseInt(hmsMatch[1], 10);
      const m = parseInt(hmsMatch[2], 10);
      const s = parseFloat(hmsMatch[3]);
      if (Number.isNaN(h) || Number.isNaN(m) || Number.isNaN(s) || m >= 60 || s >= 60) return null;
      const total = sign * (h * 3600 + m * 60 + s);
      return Object.is(total, -0) ? 0 : total;
    }

    // 2. MM:SS(.fff)
    const msMatch = str.match(/^(\d+):(\d{1,2}(?:\.\d+)?)$/);
    if (msMatch) {
      const m = parseInt(msMatch[1], 10);
      const s = parseFloat(msMatch[2]);
      if (Number.isNaN(m) || Number.isNaN(s) || s >= 60) return null;
      const total = sign * (m * 60 + s);
      return Object.is(total, -0) ? 0 : total;
    }

    // 3. SS(.fff) or .fff
    const secMatch = str.match(/^(?:\d+(?:\.\d+)?|\.\d+)$/);
    if (secMatch) {
      const s = parseFloat(str);
      if (!Number.isFinite(s)) return null;
      const total = sign * s;
      return Object.is(total, -0) ? 0 : total;
    }

    return null;
  }

  function formatNudgeReadout(sec) {
    const val = Number(sec) || 0;
    const rounded = Math.round(val * 100) / 100;
    const sign = rounded < 0 ? '-' : '+';
    const abs = Math.abs(rounded);

    if (abs < 60) {
      const hasSecondDecimal = Math.round(abs * 100) % 10 !== 0;
      return `${sign}${abs.toFixed(hasSecondDecimal ? 2 : 1)}s`;
    }

    const totalWholeSec = Math.floor(abs);
    const frac = Math.round((abs - totalWholeSec) * 100) / 100;
    const h = Math.floor(totalWholeSec / 3600);
    const m = Math.floor((totalWholeSec % 3600) / 60);
    const s = totalWholeSec % 60;
    let fracStr = '';
    if (frac >= 0.005) {
      fracStr = frac.toFixed(2).replace(/0$/, '').slice(1); // e.g. ".5" or ".25"
    }

    if (h > 0) {
      return `${sign}${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${fracStr}`;
    }
    return `${sign}${m}:${String(s).padStart(2, '0')}${fracStr}`;
  }

  global.WatchPartyOCR = {
    recognizeTimerFromDataUrl,
    recognizeTimerFromCanvas,
    autoDetectTimerRectFromCanvas,
    findTimerCandidateBoxesInImageData,
    detectMinusSignInBinary,
    parseTimestampToSeconds,
    parseSignedTimeInput,
    formatNudgeReadout
  };
})(window);
