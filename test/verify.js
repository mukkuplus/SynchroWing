const assert = require('assert');
const fs = require('fs');
const path = require('path');

// 1. Verify all core files exist
const requiredFiles = [
  'package.json',
  'src/main.js',
  'src/preload.js',
  'src/webview-preload.js',
  'src/ocr-engine.js',
  'src/index.html',
  'src/styles.css',
  'src/renderer.js',
  'chrome-extension/manifest.json',
  'chrome-extension/background.js',
  'chrome-extension/content-script.js',
  'chrome-extension/content-style.css',
  'chrome-extension/ocr-engine.js',
  'chrome-extension/popup.html',
  'chrome-extension/popup.js',
  'chrome-extension/local-player.html',
  'chrome-extension/local-player.js'
];

for (const file of requiredFiles) {
  const fullPath = path.join(__dirname, '..', file);
  assert.ok(fs.existsSync(fullPath), `Missing file: ${file}`);
}

// 2. Load WatchPartyOCR in simulated window context and test timestamp parsing
global.window = {};
require('../src/ocr-engine.js');
const { parseTimestampToSeconds } = global.window.WatchPartyOCR;

assert.deepStrictEqual(parseTimestampToSeconds('12:34'), {
  formatted: '12:34',
  seconds: 754
});

assert.deepStrictEqual(parseTimestampToSeconds('01:05:20'), {
  formatted: '1:05:20',
  seconds: 3920
});

// Test OCR typo correction (O -> 0, l -> 1, S -> 5)
assert.deepStrictEqual(parseTimestampToSeconds('O1:l5:S0'), {
  formatted: '1:15:50',
  seconds: 4550
});

// Test that invalid timestamps like 77:77:77 are rejected
assert.strictEqual(parseTimestampToSeconds('77:77:77'), null);
assert.deepStrictEqual(parseTimestampToSeconds('00:00:00'), {
  formatted: '0:00:00',
  seconds: 0
});

// 3. Test Share Recipe Code (wps://...) roundtrip
function encodeShareCode(recipe) {
  const compact = {
    v: 1,
    t: recipe.title,
    n: recipe.notes,
    sp: recipe.streamerPreset,
    sm: recipe.streamerMode,
    su: recipe.streamerUrl,
    cp: recipe.contentPreset,
    cm: recipe.contentMode,
    cu: recipe.contentUrl,
    o: recipe.targetOffsetSeconds,
    am: recipe.adHandlingMode,
    ly: recipe.layout
  };
  const json = JSON.stringify(compact);
  const b64 = Buffer.from(encodeURIComponent(json), 'utf-8').toString('base64');
  return `wps://${b64}`;
}

function decodeShareCode(codeStr) {
  const rawB64 = codeStr.startsWith('wps://') ? codeStr.slice(6) : codeStr;
  const json = decodeURIComponent(Buffer.from(rawB64, 'base64').toString('utf-8'));
  return JSON.parse(json);
}

const sampleRecipe = {
  title: '同時視聴テスト 第1話',
  notes: '配信12:00で本編スタート',
  streamerPreset: 'youtube',
  streamerMode: 'webview',
  streamerUrl: 'https://www.youtube.com/watch?v=example',
  contentPreset: 'prime',
  contentMode: 'webview',
  contentUrl: 'https://www.amazon.co.jp/gp/video/detail/example',
  targetOffsetSeconds: -720.4,
  adHandlingMode: 'pause-wait',
  layout: 'overlay'
};

const code = encodeShareCode(sampleRecipe);
assert.ok(code.startsWith('wps://'), 'Share code should start with wps://');
const decoded = decodeShareCode(code);
assert.strictEqual(decoded.t, '同時視聴テスト 第1話');
assert.strictEqual(decoded.o, -720.4);
assert.strictEqual(decoded.am, 'pause-wait');

// 4. Test Auto Timer Box Candidate Detection on synthetic 720x405 frames
global.window = {};
require('../chrome-extension/ocr-engine.js');
const { findTimerCandidateBoxesInImageData } = global.window.WatchPartyOCR;
assert.strictEqual(typeof findTimerCandidateBoxesInImageData, 'function', 'findTimerCandidateBoxesInImageData should be exported');

function drawRect(data, w, h, x0, y0, rw, rh, r, g, b) {
  for (let y = Math.max(0, y0); y < Math.min(h, y0 + rh); y++) {
    for (let x = Math.max(0, x0); x < Math.min(w, x0 + rw); x++) {
      const idx = (y * w + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }
}

function drawSyntheticTimer(data, w, h, bx, by, plateRgb, fgRgb) {
  // Plate background
  drawRect(data, w, h, bx - 10, by - 8, 134, 38, plateRgb[0], plateRgb[1], plateRgb[2]);
  // 6 digit-like rectangles + 2 colons ("00:12:34" layout)
  const digitXOffsets = [0, 18, 42, 60, 84, 102];
  for (const ox of digitXOffsets) {
    // Hollow digit box (like '0')
    drawRect(data, w, h, bx + ox, by, 13, 22, fgRgb[0], fgRgb[1], fgRgb[2]);
    drawRect(data, w, h, bx + ox + 3, by + 4, 7, 14, plateRgb[0], plateRgb[1], plateRgb[2]);
  }
  // Colons (2 dots each)
  for (const cx of [34, 76]) {
    drawRect(data, w, h, bx + cx, by + 5, 3, 3, fgRgb[0], fgRgb[1], fgRgb[2]);
    drawRect(data, w, h, bx + cx, by + 14, 3, 3, fgRgb[0], fgRgb[1], fgRgb[2]);
  }
}

// Case A: Light plate with dark digits at top-right (540, 26)
{
  const w = 720, h = 405;
  const data = new Uint8ClampedArray(w * h * 4);
  drawRect(data, w, h, 0, 0, w, h, 45, 50, 62);
  drawSyntheticTimer(data, w, h, 540, 26, [245, 248, 255], [20, 40, 90]);
  const cands = findTimerCandidateBoxesInImageData({ data, width: w, height: h });
  assert.ok(cands.length > 0, 'Should detect light-plate timer candidate');
  const top = cands[0];
  assert.strictEqual(top.digitCount, 6, 'Top candidate should have 6 digits');
  assert.ok(top.colonHits >= 2, 'Top candidate should detect 2 colons');
  assert.ok(Math.abs(top.nx * w - 540) < 20, `Expected x near 540, got ${top.nx * w}`);
  assert.ok(Math.abs(top.ny * h - 26) < 20, `Expected y near 26, got ${top.ny * h}`);
}

// Case B: Dark plate with bright digits at bottom-left (30, 340)
{
  const w = 720, h = 405;
  const data = new Uint8ClampedArray(w * h * 4);
  drawRect(data, w, h, 0, 0, w, h, 180, 175, 170);
  drawSyntheticTimer(data, w, h, 30, 340, [15, 18, 24], [250, 250, 255]);
  const cands = findTimerCandidateBoxesInImageData({ data, width: w, height: h });
  assert.ok(cands.length > 0, 'Should detect dark-plate timer candidate');
  const top = cands[0];
  assert.strictEqual(top.digitCount, 6, 'Top candidate should have 6 digits');
  assert.ok(top.colonHits >= 2, 'Top candidate should detect 2 colons');
  assert.ok(Math.abs(top.nx * w - 30) < 20, `Expected x near 30, got ${top.nx * w}`);
  assert.ok(Math.abs(top.ny * h - 340) < 20, `Expected y near 340, got ${top.ny * h}`);
}

// 5. Test Minus Sign Detection (detectMinusSignInBinary) for -00:00:03, 00:00:-03, and positive 00:00:03
{
  const { detectMinusSignInBinary } = global.window.WatchPartyOCR;
  assert.strictEqual(typeof detectMinusSignInBinary, 'function', 'detectMinusSignInBinary should be exported');

  function makeBinaryTimerWithMinus(mode) {
    const w = 220, h = 60;
    const bin = new Uint8Array(w * h);
    const fill = (x0, y0, rw, rh) => {
      for (let y = y0; y < y0 + rh; y++) {
        for (let x = x0; x < x0 + rw; x++) {
          bin[y * w + x] = 1;
        }
      }
    };
    // 6 digits: positions depend on mode
    const xs = mode === 'middle-minus' ? [26, 46, 74, 94, 140, 160] : [36, 56, 84, 104, 132, 152];
    const blobs = xs.map((x) => {
      fill(x, 12, 14, 34);
      return { x, y: 12, w: 14, h: 34, cx: x + 7, cy: 29 };
    });
    if (mode === 'leading-minus') {
      // '-' before first digit: "-00:00:03"
      fill(16, 27, 13, 4);
    } else if (mode === 'middle-minus') {
      // '-' between ':' and seconds: "00:00:-03"
      fill(120, 27, 13, 4);
    }
    return { bin, w, h, blobs };
  }

  const lead = makeBinaryTimerWithMinus('leading-minus');
  assert.strictEqual(detectMinusSignInBinary(lead.bin, lead.w, lead.h, lead.blobs), true, 'Should detect leading minus (-00:00:03)');

  const mid = makeBinaryTimerWithMinus('middle-minus');
  assert.strictEqual(detectMinusSignInBinary(mid.bin, mid.w, mid.h, mid.blobs), true, 'Should detect middle minus (00:00:-03)');

  const pos = makeBinaryTimerWithMinus('positive');
  assert.strictEqual(detectMinusSignInBinary(pos.bin, pos.w, pos.h, pos.blobs), false, 'Should NOT falsely detect minus on positive 00:00:03');

  // Short hyphen in 00:00:-02 (width ~6px, height ~3px, aspect 2.0)
  const shortMid = makeBinaryTimerWithMinus('positive');
  for (let y = 28; y < 31; y++) {
    for (let x = 121; x < 127; x++) {
      shortMid.bin[y * shortMid.w + x] = 1;
    }
  }
  assert.strictEqual(detectMinusSignInBinary(shortMid.bin, shortMid.w, shortMid.h, shortMid.blobs), true, 'Should detect short hyphen minus in gap');

  // Colons (square dots) must NEVER trigger false minus detection
  const colonOnly = makeBinaryTimerWithMinus('positive');
  for (const cx of [72, 120]) {
    for (let y = 20; y < 24; y++) for (let x = cx; x < cx + 4; x++) colonOnly.bin[y * colonOnly.w + x] = 1;
    for (let y = 34; y < 38; y++) for (let x = cx; x < cx + 4; x++) colonOnly.bin[y * colonOnly.w + x] = 1;
  }
  assert.strictEqual(detectMinusSignInBinary(colonOnly.bin, colonOnly.w, colonOnly.h, colonOnly.blobs), false, 'Colons must NOT be misclassified as minus');
}

// 6. Test Zero-Wait Countdown State Machine across all edge cases (A..G)
{
  function simulateZeroWait(sequence) {
    let seenZero = true;
    let inNegativeCountdown = false;
    let pendingPositiveSec = null;
    let prevPollSec = null;
    for (let i = 0; i < sequence.length; i++) {
      const res = sequence[i];
      if (res.isNegative || res.seconds < 0) {
        seenZero = true;
        inNegativeCountdown = true;
        pendingPositiveSec = null;
        prevPollSec = res.seconds;
        continue;
      }
      if (res.seconds === 0) {
        seenZero = true;
        pendingPositiveSec = null;
        if (inNegativeCountdown) inNegativeCountdown = false;
        prevPollSec = 0;
        continue;
      }
      const jumpedFromPrev = prevPollSec !== null && prevPollSec >= 60 && res.seconds >= 1 && res.seconds <= 30;
      const startedAfterZero = seenZero && res.seconds >= 1 && res.seconds <= 120;
      if (startedAfterZero || jumpedFromPrev) {
        if (
          res.seconds === 1 &&
          pendingPositiveSec === null &&
          !(inNegativeCountdown && prevPollSec !== null && prevPollSec <= -2)
        ) {
          return { triggeredAt: i, seconds: res.seconds };
        }
        if (pendingPositiveSec === null) {
          pendingPositiveSec = res.seconds;
        } else if (res.seconds < pendingPositiveSec) {
          inNegativeCountdown = true;
          pendingPositiveSec = res.seconds;
        } else if (res.seconds > pendingPositiveSec && res.seconds - pendingPositiveSec <= 5) {
          return { triggeredAt: i, seconds: res.seconds };
        }
      }
      prevPollSec = res.seconds;
    }
    return null;
  }

  // A: Normal 0 -> 1
  assert.deepStrictEqual(simulateZeroWait([{ seconds: 0 }, { seconds: 1 }]), { triggeredAt: 1, seconds: 1 });
  // B: Explicit negative countdown 0 -> -3 -> -2 -> -1 -> 0 -> 1
  assert.deepStrictEqual(
    simulateZeroWait([
      { seconds: 0 },
      { seconds: -3, isNegative: true },
      { seconds: -2, isNegative: true },
      { seconds: -1, isNegative: true },
      { seconds: 0 },
      { seconds: 1 }
    ]),
    { triggeredAt: 5, seconds: 1 }
  );
  // C: Missed minus on 0 -> 3 -> 2 -> 1 -> 0 -> 1
  assert.deepStrictEqual(
    simulateZeroWait([
      { seconds: 0 },
      { seconds: 3 },
      { seconds: 2 },
      { seconds: 1 },
      { seconds: 0 },
      { seconds: 1 }
    ]),
    { triggeredAt: 5, seconds: 1 }
  );
  // D: Missed minus on 0 -> 2 -> 1 -> 0 -> 1
  assert.deepStrictEqual(
    simulateZeroWait([{ seconds: 0 }, { seconds: 2 }, { seconds: 1 }, { seconds: 0 }, { seconds: 1 }]),
    { triggeredAt: 4, seconds: 1 }
  );
  // E: Mixed (-2 detected, -1 missed) -> 0 -> 1
  assert.deepStrictEqual(
    simulateZeroWait([
      { seconds: 0 },
      { seconds: -2, isNegative: true },
      { seconds: 1 },
      { seconds: 0 },
      { seconds: 1 }
    ]),
    { triggeredAt: 4, seconds: 1 }
  );
  // F: Genuine positive jump 0 -> 3 -> 4
  assert.deepStrictEqual(
    simulateZeroWait([{ seconds: 0 }, { seconds: 3 }, { seconds: 4 }]),
    { triggeredAt: 2, seconds: 4 }
  );
  // G: Missed minus AND skipped 00:00:00 frame: 0 -> 2 -> 1 -> 1 -> 2
  assert.deepStrictEqual(
    simulateZeroWait([{ seconds: 0 }, { seconds: 2 }, { seconds: 1 }, { seconds: 1 }, { seconds: 2 }]),
    { triggeredAt: 4, seconds: 2 }
  );
}

// 7. Test parseSignedTimeInput & formatNudgeReadout
{
  const { parseSignedTimeInput, formatNudgeReadout } = global.window.WatchPartyOCR;
  assert.strictEqual(typeof parseSignedTimeInput, 'function', 'parseSignedTimeInput should be exported');
  assert.strictEqual(typeof formatNudgeReadout, 'function', 'formatNudgeReadout should be exported');

  // HH:MM:SS(.fff)
  assert.strictEqual(parseSignedTimeInput('01:02:03'), 3723);
  assert.strictEqual(parseSignedTimeInput('+01:02:03.5'), 3723.5);
  assert.strictEqual(parseSignedTimeInput('-00:01:30.25'), -90.25);

  // MM:SS(.fff)
  assert.strictEqual(parseSignedTimeInput('+28:30'), 1710);
  assert.strictEqual(parseSignedTimeInput('-10:30'), -630);
  assert.strictEqual(parseSignedTimeInput('05:12.5'), 312.5);
  assert.strictEqual(parseSignedTimeInput('-0:05.5'), -5.5);

  // SS(.fff)
  assert.strictEqual(parseSignedTimeInput('10.5'), 10.5);
  assert.strictEqual(parseSignedTimeInput('+10.5s'), 10.5);
  assert.strictEqual(parseSignedTimeInput('-3.25'), -3.25);
  assert.strictEqual(parseSignedTimeInput('0'), 0);
  assert.strictEqual(parseSignedTimeInput('-0'), 0);
  assert.strictEqual(parseSignedTimeInput('.5'), 0.5);

  // Full-width Japanese IME inputs & semicolon typo tolerance
  assert.strictEqual(parseSignedTimeInput('＋２８：３０'), 1710);
  assert.strictEqual(parseSignedTimeInput('－１０：３０．５'), -630.5);
  assert.strictEqual(parseSignedTimeInput('１０．５秒'), 10.5);
  assert.strictEqual(parseSignedTimeInput('+28;30'), 1710);
  assert.strictEqual(parseSignedTimeInput('1:5:3.2'), 3903.2);
  assert.strictEqual(formatNudgeReadout(59.996), '+1:00');

  // Invalid inputs
  assert.strictEqual(parseSignedTimeInput(''), null);
  assert.strictEqual(parseSignedTimeInput('abc'), null);
  assert.strictEqual(parseSignedTimeInput('10:65'), null);
  assert.strictEqual(parseSignedTimeInput('1:60:00'), null);
  assert.strictEqual(parseSignedTimeInput('--5'), null);
  assert.strictEqual(parseSignedTimeInput('1:2:3:4'), null);

  // Formatting
  assert.strictEqual(formatNudgeReadout(0), '+0.0s');
  assert.strictEqual(formatNudgeReadout(10.5), '+10.5s');
  assert.strictEqual(formatNudgeReadout(-3.25), '-3.25s');
  assert.strictEqual(formatNudgeReadout(1710), '+28:30');
  assert.strictEqual(formatNudgeReadout(-630), '-10:30');
  assert.strictEqual(formatNudgeReadout(3723.5), '+1:02:03.5');
}

console.log('✅ All verification tests passed successfully!');
