/**
 * SynchroWing - Content Script v3
 * ① 3つのパネル表示モード:
 *    - コンパクト横モード (compact-h): 最小限の再生・微調整・OCRボタンのみの1行スリムバー
 *    - 縦モード (compact-v): ウィンドウ時の左右の黒帯（ピラーボックス）に収まる幅68pxの縦型バー
 *    - フル設定モード (full): 役割設定・2画面整列・オーバーレイ・保存/共有・広告設定を含む全機能パネル
 * ② 本編開始前の OCR 00:00:00 待機＆カウント開始時の自動再生・同期スタート機能
 */

(function () {
  // If a previous version of content-script was running in this tab before extension reload, clean it up cleanly
  if (typeof window.__watchPartySyncCleanup === 'function') {
    try {
      window.__watchPartySyncCleanup();
    } catch (_) {}
  }

  let myRole = null; // 'streamer' | 'content' | null
  let currentSession = null;
  let smoothNudgeTimer = null;
  let smoothNudgeCheckFn = null;
  let basePlaybackRate = 1.0;
  let savedOcrVideoRect = null;
  let panelMode = 'compact-v'; // 'compact-h' | 'compact-v' | 'full'
  let ocrWaitPollTimer = null;
  let postStartVerifyTimer = null;
  let nextEpisodeWatchTimer = null;
  let lastAutoWatchedOcrSec = null;
  let isAutoWatchTickRunning = false;
  let docPipWindow = null;
  let docPipCanvas = null;
  let mainLoopInterval = null;
  let lastStateReportSentMs = 0;
  const boundStateReportVideos = new WeakSet();
  let instanceDisposed = false;
  let danimePromptDismissed = false;
  let isDockMinimized = false;

  const captureCanvas = document.createElement('canvas');
  const captureCtx = captureCanvas.getContext('2d');

  function isExtensionContextValid() {
    try {
      return Boolean(!instanceDisposed && typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function cleanupInstance() {
    instanceDisposed = true;
    if (mainLoopInterval) {
      clearInterval(mainLoopInterval);
      mainLoopInterval = null;
    }
    if (ocrWaitPollTimer) {
      clearInterval(ocrWaitPollTimer);
      ocrWaitPollTimer = null;
    }
    if (postStartVerifyTimer) {
      clearInterval(postStartVerifyTimer);
      postStartVerifyTimer = null;
    }
    if (nextEpisodeWatchTimer) {
      clearInterval(nextEpisodeWatchTimer);
      nextEpisodeWatchTimer = null;
    }
    if (typeof stopYoutubeChatObserver === 'function') {
      stopYoutubeChatObserver();
    }
    if (docPipWindow && !docPipWindow.closed) {
      try {
        docPipWindow.close();
      } catch (_) {}
    }
    docPipWindow = null;
    docPipCanvas = null;
    if (smoothNudgeTimer) {
      clearInterval(smoothNudgeTimer);
      smoothNudgeTimer = null;
    }
    smoothNudgeCheckFn = null;
    document.removeEventListener('fullscreenchange', syncRootMountToFullscreen);
    document.removeEventListener('webkitfullscreenchange', syncRootMountToFullscreen);
    const existingRoot = document.getElementById('wps-root-container');
    if (existingRoot) {
      existingRoot.remove();
    }
  }

  function syncRootMountToFullscreen() {
    const root = document.getElementById('wps-root-container');
    if (!root) return;
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    const targetParent = fsEl && fsEl.tagName !== 'VIDEO' ? fsEl : document.documentElement;
    if (root.parentElement !== targetParent) {
      targetParent.appendChild(root);
    }
  }

  window.__watchPartySyncCleanup = cleanupInstance;

  function safeSendMessage(msg, callback) {
    if (!isExtensionContextValid()) {
      cleanupInstance();
      return;
    }
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        try {
          if (!isExtensionContextValid() || chrome.runtime.lastError) return;
          if (callback) callback(res);
        } catch (_) {
          cleanupInstance();
        }
      });
    } catch (_) {
      cleanupInstance();
    }
  }

  function safeSendMessageAsync(msg) {
    return new Promise((resolve) => {
      if (!isExtensionContextValid()) {
        cleanupInstance();
        return resolve(null);
      }
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          try {
            if (!isExtensionContextValid() || chrome.runtime.lastError) return resolve(null);
            resolve(res);
          } catch (_) {
            cleanupInstance();
            resolve(null);
          }
        });
      } catch (_) {
        cleanupInstance();
        resolve(null);
      }
    });
  }

  function safeStorageGet(keys, callback) {
    if (!isExtensionContextValid()) return;
    try {
      chrome.storage.local.get(keys, (res) => {
        try {
          if (!isExtensionContextValid() || chrome.runtime.lastError) return;
          if (callback) callback(res || {});
        } catch (_) {}
      });
    } catch (_) {
      cleanupInstance();
    }
  }

  function safeStorageSet(items, callback) {
    if (!isExtensionContextValid()) return;
    try {
      chrome.storage.local.set(items, () => {
        try {
          if (!isExtensionContextValid() || chrome.runtime.lastError) return;
          if (callback) callback();
        } catch (_) {}
      });
    } catch (_) {
      cleanupInstance();
    }
  }

  // Restore role from sessionStorage if tab was already assigned before extension reload
  try {
    const storedRole = sessionStorage.getItem('wps_tab_role');
    if (storedRole === 'streamer' || storedRole === 'content') {
      myRole = storedRole;
    }
  } catch (_) {}

  function setLocalRole(role) {
    myRole = role;
    try {
      if (role) sessionStorage.setItem('wps_tab_role', role);
      else sessionStorage.removeItem('wps_tab_role');
    } catch (_) {}
    document.querySelectorAll('#wps-root-container .wps-streamer-only').forEach((el) => {
      el.classList.toggle('wps-hidden', myRole !== 'streamer');
    });
  }

  // Load saved panel mode (compact preference only; never auto-open full settings) & saved OCR rect
  safeStorageGet(['wps_panel_mode', 'wps_saved_ocr_rect'], (res) => {
    if (res && ['compact-h', 'compact-v'].includes(res.wps_panel_mode)) {
      panelMode = res.wps_panel_mode;
      applyPanelModeUI();
    }
    if (res && res.wps_saved_ocr_rect && !savedOcrVideoRect) {
      savedOcrVideoRect = res.wps_saved_ocr_rect;
    }
  });

  // ================= Video & Platform Detection =================
  function getBestVideoElement() {
    const allVideos = Array.from(document.querySelectorAll('video'));
    if (allVideos.length === 0) return null;

    // Filter to visible video elements with real screen dimensions
    const visibleVideos = allVideos.filter((v) => {
      const r = v.getBoundingClientRect();
      if (r.width < 100 || r.height < 60) return false;
      const st = window.getComputedStyle(v);
      return st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity) > 0.05;
    });

    const candidates = visibleVideos.length > 0 ? visibleVideos : allVideos;
    if (candidates.length === 1) return candidates[0];

    let best = candidates[0];
    let bestScore = -1;
    for (const v of candidates) {
      const rect = v.getBoundingClientRect();
      const area = Math.max(0, rect.width) * Math.max(0, rect.height);
      const inMainPlayer = v.closest('#dv-web-player, .atvwebplayersdk-video-surface, #movie_player, .html5-video-player')
        ? 2000000
        : 0;
      const isMainHtml5Video = v.classList.contains('html5-main-video') ? 3000000 : 0;
      const dur = Number.isFinite(v.duration) ? v.duration : 0;
      const longFeatureBonus = dur > 180 ? 5000000 : dur * 1000;
      const notEndedBonus = !v.ended ? 1000000 : 0;
      const hasSrcBonus = v.currentSrc || v.src ? 500000 : 0;
      const readyBonus = v.readyState >= 2 ? 200000 : v.readyState >= 1 ? 50000 : 0;
      const score = longFeatureBonus + isMainHtml5Video + inMainPlayer + notEndedBonus + hasSrcBonus + readyBonus + area;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  function detectPlatform() {
    const host = location.hostname || '';
    if (host.includes('youtube.com')) return 'youtube';
    if (host.includes('amazon.') || host.includes('primevideo.com')) return 'prime';
    if (host.includes('animestore.docomo.ne.jp')) return 'danime';
    if (location.protocol === 'file:' || location.protocol === 'chrome-extension:') return 'local';
    return 'web';
  }

  function isDanimePlayerPage() {
    if (detectPlatform() !== 'danime') return false;
    const p = location.pathname || '';
    if (p.includes('/sc_d_pc') || p.includes('/sc_d_')) return true;
    return Boolean(document.querySelector('video#video, #video'));
  }

  let adDismissedUntilMs = 0;

  function isElementVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 4 || r.height <= 4) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) < 0.1) {
      return false;
    }
    return true;
  }

  let lastPrimeAdCheckMs = 0;
  let lastPrimeAdResult = false;

  function detectAdPlaying() {
    const now = Date.now();
    if (now < adDismissedUntilMs) return false;

    const platform = detectPlatform();

    // 1. YouTube Official Player Ad Class Check (100% exact, zero false positives)
    if (platform === 'youtube') {
      const player = document.querySelector('#movie_player, .html5-video-player');
      if (player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))) {
        return true;
      }
      return false;
    }

    // 2. Amazon Prime Video Active Ad Countdown Check (e.g. "広告 0:34" at top-right, or short ad <video> playing)
    if (platform === 'prime') {
      if (now - lastPrimeAdCheckMs < 300) return lastPrimeAdResult;
      lastPrimeAdCheckMs = now;

      // 2-A. Physical video check: A large visible short ad clip (3..150s) is actively playing while the main >3min feature video is present
      const allVids = Array.from(document.querySelectorAll('video'));
      const hasFeatureVideo = allVids.some((v) => Number.isFinite(v.duration) && v.duration > 180);
      const adClipPlaying = allVids.some((v) => {
        const r = v.getBoundingClientRect();
        return (
          r.width > 200 &&
          r.height > 120 &&
          !v.paused &&
          v.readyState >= 2 &&
          Number.isFinite(v.duration) &&
          v.duration > 3 &&
          v.duration <= 150
        );
      });
      if (hasFeatureVideo && adClipPlaying) {
        lastPrimeAdResult = true;
        return true;
      }

      // 2-B. XPath text check (Prime Video SSAI plays ads inside the main <video> timeline, so UI badge is the primary signal!)
      const adTextPattern = /(広告|Ad)\s*\d+:\d{2}|\d+\s*\/\s*\d+\s*件の広告|(広告|Ad)\s*\d+\s*秒/;
      try {
        const xpath = "//*[not(self::script) and not(self::style) and (contains(text(), '広告') or contains(text(), 'Ad'))]";
        const snap = document.evaluate(xpath, document.body || document.documentElement, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        for (let i = 0; i < snap.snapshotLength; i++) {
          const el = snap.snapshotItem(i);
          if (!el || (el.closest && el.closest('#wps-root-container'))) continue;
          const candidates = [el, el.parentElement, el.parentElement && el.parentElement.parentElement];
          const matchedText = candidates.some((node) => {
            if (!node) return false;
            const txt = (node.textContent || '').replace(/\s+/g, ' ').trim();
            return txt.length >= 3 && txt.length <= 40 && adTextPattern.test(txt);
          });
          if (matchedText) {
            const r = el.getBoundingClientRect();
            const st = window.getComputedStyle(el);
            if (r.width > 2 && r.height > 2 && st.display !== 'none' && st.visibility !== 'hidden') {
              lastPrimeAdResult = true;
              return true;
            }
          }
        }
      } catch (_) {}

      lastPrimeAdResult = false;
      return false;
    }

    return false;
  }

  function detectIsLive(video) {
    const platform = detectPlatform();
    if (platform === 'local') return false;
    if (platform === 'youtube') {
      const watchFlexy = document.querySelector('ytd-watch-flexy');
      const player = document.querySelector('#movie_player');
      if (
        watchFlexy &&
        watchFlexy.hasAttribute('is-live-now') &&
        player &&
        player.classList.contains('ytp-live')
      ) {
        return true;
      }
      return false;
    }
    if (video && !Number.isFinite(video.duration) && video.readyState >= 2) {
      return true;
    }
    return false;
  }

  function trySkipAd() {
    const selectors = [
      '.ytp-ad-skip-button',
      '.ytp-ad-skip-button-modern',
      '.ytp-skip-ad-button',
      '[data-automation-id="ad-skip-button"]'
    ];
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && isElementVisible(btn)) {
        btn.click();
        return true;
      }
    }
    return false;
  }

  let lastPrimeSsaiShift = 0;
  let lastPrimeShiftCheckMs = 0;
  let wasPrimeAdPlaying = false;
  let primeAdStartRawTime = 0;
  let prevPrimeRawTime = 0;
  let prevPrimeUrl = '';
  let targetForcedVolume = null;
  let isSettingVolumeInternally = false;
  let volGuardWindowStartMs = 0;
  let volGuardBurstCount = 0;

  function canUnmuteDocument() {
    return !navigator.userActivation || navigator.userActivation.hasBeenActive;
  }

  function applyForcedVolumeNow(video, vol) {
    if (!video || typeof vol !== 'number' || Number.isNaN(vol)) return;
    isSettingVolumeInternally = true;
    try {
      if (Math.abs((video.volume || 0) - vol) > 0.005) {
        video.volume = vol;
      }
      if (vol > 0 && video.muted && canUnmuteDocument()) {
        video.muted = false;
      }
    } catch (_) {
    } finally {
      isSettingVolumeInternally = false;
    }
  }

  function bindVolumeGuard(video) {
    if (!video || video.__wpsVolBound) return;
    video.__wpsVolBound = true;
    video.addEventListener('volumechange', () => {
      if (isSettingVolumeInternally || !isExtensionContextValid() || targetForcedVolume === null) return;
      if (detectAdPlaying()) return;
      if (Math.abs((video.volume || 0) - targetForcedVolume) > 0.02) {
        const now = Date.now();
        if (now - volGuardWindowStartMs > 1000) {
          volGuardWindowStartMs = now;
          volGuardBurstCount = 0;
        }
        if (volGuardBurstCount >= 10) return;
        volGuardBurstCount += 1;
        applyForcedVolumeNow(video, targetForcedVolume);
      }
    });
  }

  function parseTimerStrToSeconds(str) {
    if (!str) return null;
    const parts = str.trim().split(':').map(Number);
    if (parts.some((n) => Number.isNaN(n))) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return null;
  }

  function getPrimeVideoUiElapsedSeconds() {
    try {
      const timePattern = /^\d{1,2}:\d{2}(?::\d{2})?$/;
      const container = document.querySelector('#dv-web-player, .atvwebplayersdk-overlays-container') || document.body;
      if (!container) return null;
      const maxLeft = window.innerWidth * 0.35;
      const minTop = window.innerHeight * 0.65;

      // 1. Prefer official Prime Video time indicator elements
      const primaryNodes = container.querySelectorAll('.atvwebplayersdk-timeindicator-text');
      for (let i = 0; i < primaryNodes.length; i++) {
        const el = primaryNodes[i];
        if (!el || (el.closest && el.closest('#wps-root-container'))) continue;
        const txt = (el.textContent || '').trim();
        if (timePattern.test(txt)) {
          const r = el.getBoundingClientRect();
          if (r.width > 5 && r.height > 5 && r.left >= 0 && r.left < maxLeft && r.top > minTop) {
            return parseTimerStrToSeconds(txt);
          }
        }
      }

      // 2. Fallback scan of leaf text nodes at bottom-left of player
      const nodes = container.querySelectorAll('span, div');
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (!el || (el.closest && el.closest('#wps-root-container'))) continue;
        if (el.children && el.children.length > 0) continue;
        const txt = (el.textContent || '').trim();
        if (!txt || txt.length > 10 || !timePattern.test(txt)) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 5 && r.height > 5 && r.left >= 0 && r.left < maxLeft && r.top > minTop) {
          const st = window.getComputedStyle(el);
          if (st.display !== 'none' && st.visibility !== 'hidden') {
            return parseTimerStrToSeconds(txt);
          }
        }
      }
    } catch (_) {}
    return null;
  }

  function getPrimeSsaiShiftNow(platform = detectPlatform()) {
    return platform === 'prime' ? lastPrimeSsaiShift : 0;
  }

  function getNetVideoTimeNow(video, platform = detectPlatform()) {
    if (!video) return 0;
    return Math.max(0, (video.currentTime || 0) - getPrimeSsaiShiftNow(platform));
  }

  function bindStateReportEvents(video) {
    if (!video || boundStateReportVideos.has(video)) return;
    boundStateReportVideos.add(video);

    const handleImmediate = () => {
      if (!isExtensionContextValid() || instanceDisposed) return;
      if (myRole !== 'streamer' && myRole !== 'content') return;
      sendVideoStateReportNow(Date.now());
    };

    const handleTimeUpdate = () => {
      if (!isExtensionContextValid() || instanceDisposed) return;
      if (typeof smoothNudgeCheckFn === 'function') {
        smoothNudgeCheckFn();
      }
      if (myRole !== 'streamer' && myRole !== 'content') return;
      const nowMs = Date.now();
      if (nowMs - lastStateReportSentMs >= 180) {
        sendVideoStateReportNow(nowMs);
      }
    };

    video.addEventListener('play', handleImmediate);
    video.addEventListener('pause', handleImmediate);
    video.addEventListener('seeked', handleImmediate);
    video.addEventListener('ended', handleImmediate);
    video.addEventListener('ratechange', handleImmediate);
    video.addEventListener('timeupdate', handleTimeUpdate);
  }

  function gatherLocalVideoState() {
    const video = getBestVideoElement();
    const isAdPlaying = detectAdPlaying(video);
    const isLive = detectIsLive(video);
    const platform = detectPlatform();

    if (!video) {
      return {
        hasVideo: false,
        platform,
        url: location.href,
        title: document.title || '',
        isAdPlaying,
        isLive
      };
    }

    let seekableEnd = video.duration || 0;
    if (video.seekable && video.seekable.length > 0) {
      seekableEnd = video.seekable.end(video.seekable.length - 1);
    }

    const rawTime = video.currentTime || 0;
    let reportedTime = rawTime;
    if (platform === 'prime') {
      const prevRawSnapshot = prevPrimeRawTime;
      const episodeReset =
        (prevPrimeUrl && prevPrimeUrl !== location.href) ||
        (prevPrimeRawTime > 120 && rawTime < 15) ||
        (rawTime < 2 && !isAdPlaying);
      if (episodeReset) {
        lastPrimeSsaiShift = 0;
        wasPrimeAdPlaying = false;
      }
      prevPrimeUrl = location.href;
      if (!isAdPlaying) {
        prevPrimeRawTime = rawTime;
      }

      if (isAdPlaying && !wasPrimeAdPlaying) {
        primeAdStartRawTime = rawTime;
      }

      const now = Date.now();
      const justEndedAd = !isAdPlaying && wasPrimeAdPlaying;
      const isRawStable = Math.abs(rawTime - prevRawSnapshot) <= 2.5;

      // Never recalibrate SSAI shift mid-seek or for sub-3.5s UI integer lag (prevents 0..1.5s sawtooth jitter!)
      if (!isAdPlaying && !video.seeking && (justEndedAd || (isRawStable && now - lastPrimeShiftCheckMs >= 400))) {
        lastPrimeShiftCheckMs = now;
        const uiSec = getPrimeVideoUiElapsedSeconds();
        if (uiSec !== null && rawTime >= uiSec - 1 && rawTime - uiSec <= 600) {
          const rawUiDiff = rawTime - uiSec;
          if (rawUiDiff < 3.5) {
            if (justEndedAd || lastPrimeSsaiShift !== 0) {
              lastPrimeSsaiShift = 0;
            }
          } else if (justEndedAd || Math.abs(rawUiDiff - lastPrimeSsaiShift) >= 3.5) {
            lastPrimeSsaiShift = Math.max(0, rawUiDiff - 0.5);
          }
        } else if (justEndedAd) {
          const rawAdvanceDuringAd = rawTime - primeAdStartRawTime;
          if (rawAdvanceDuringAd >= 4 && rawAdvanceDuringAd <= 300) {
            lastPrimeSsaiShift += rawAdvanceDuringAd;
          }
        }
      }
      wasPrimeAdPlaying = isAdPlaying;
      reportedTime = Math.max(0, rawTime - lastPrimeSsaiShift);
    }

    bindVolumeGuard(video);
    bindStateReportEvents(video);
    if (
      !isAdPlaying &&
      targetForcedVolume !== null &&
      (Math.abs((video.volume || 0) - targetForcedVolume) > 0.02 ||
        (targetForcedVolume > 0 && video.muted && canUnmuteDocument()))
    ) {
      applyForcedVolumeNow(video, targetForcedVolume);
    }

    return {
      hasVideo: true,
      platform,
      url: location.href,
      title: document.title || '',
      paused: video.paused,
      ended: Boolean(video.ended),
      buffering: video.readyState < 3,
      smoothAdjusting: Boolean(smoothNudgeTimer),
      currentTime: reportedTime,
      duration: Number.isFinite(video.duration) ? video.duration : seekableEnd,
      volume: video.volume,
      muted: video.muted,
      playbackRate: video.playbackRate,
      isAdPlaying,
      isLive
    };
  }

  function clickNativePlayButtonFallback() {
    const selectors = [
      '.atvwebplayersdk-playpause-button',
      'button[aria-label*="再生"]',
      'button[aria-label*="Play"]',
      '.ytp-play-button'
    ];
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && isElementVisible(btn)) {
        const label = (btn.getAttribute('aria-label') || '').toLowerCase();
        if (!label.includes('一時停止') && !label.includes('pause')) {
          btn.click();
          return true;
        }
      }
    }
    return false;
  }

  function ensureVideoPlaying(video) {
    if (!video) return;
    const attemptPlay = () => {
      if (!video.paused) return;
      const p = video.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          clickNativePlayButtonFallback();
        });
      }
    };
    attemptPlay();
    setTimeout(() => {
      if (video.paused && isExtensionContextValid()) {
        attemptPlay();
        setTimeout(() => {
          if (video.paused && isExtensionContextValid()) {
            clickNativePlayButtonFallback();
          }
        }, 250);
      }
    }, 250);
  }

  function promptFileProtocolSwitchIfNeeded() {
    if (location.protocol !== 'file:') return false;
    const openDedicated = confirm(
      '⚠ ブラウザへ直接ドロップしたローカル動画（file://）は、Chrome のセキュリティ制限により「重ね（透過オーバーレイ）」や「本編側PiP」で映像が映りません。\n' +
        '（※2画面横並びや再生同期は利用できます）\n\n' +
        '「重ね」を使う場合は、SynchroWing 専用のローカル動画プレイヤーから開いてください。\n\n' +
        '・[OK] 専用ローカル動画プレイヤーへ自動で切り替える\n' +
        '・[キャンセル] このまま2画面用として配信枠に設定する'
    );
    if (openDedicated && isExtensionContextValid()) {
      const v = getBestVideoElement();
      const curT = v && Number.isFinite(v.currentTime) ? Math.floor(v.currentTime) : 0;
      const targetUrl =
        chrome.runtime.getURL('local-player.html') +
        `?autoRole=streamer&src=${encodeURIComponent(location.href)}&t=${curT}`;
      safeSendMessage({ type: 'tab:openLocalPlayer', url: targetUrl });
      return true;
    }
    return false;
  }

  // ================= Execute Commands on Video =================
  function executePlayerCommand(cmd) {
    if (!cmd) return;

    if (cmd.action === 'skipAd') {
      trySkipAd();
      return;
    }

    if (cmd.action === 'runSavedOcr') {
      const rectToUse = cmd.ocrNormalizedRect || savedOcrVideoRect;
      if (rectToUse) {
        captureAndRecognizeTimer(rectToUse);
      }
      return;
    }

    if (cmd.action === 'startZeroWaitOcr') {
      const rectToUse = cmd.ocrNormalizedRect || savedOcrVideoRect;
      if (rectToUse) {
        startOcrZeroWaitPolling(rectToUse);
      }
      return;
    }

    if (cmd.action === 'promptFileStreamerWarning') {
      if (promptFileProtocolSwitchIfNeeded()) return;
      setLocalRole('streamer');
      safeSendMessage(
        { type: 'tab:assignRole', role: 'streamer', initialState: gatherLocalVideoState() },
        (res) => {
          if (res && res.session) updateHudFromSession(res.session);
        }
      );
      return;
    }

    const video = getBestVideoElement();
    if (!video) return;
    const ssaiShift = detectPlatform() === 'prime' ? lastPrimeSsaiShift : 0;

    switch (cmd.action) {
      case 'play':
        ensureVideoPlaying(video);
        break;
      case 'pause':
        video.pause();
        break;
      case 'pauseAndSeek':
        if (!video.paused) video.pause();
        if (typeof cmd.time === 'number' && !Number.isNaN(cmd.time)) {
          const targetT = Math.max(0, cmd.time + ssaiShift);
          if (Math.abs((video.currentTime || 0) - targetT) > 0.5) {
            video.currentTime = targetT;
          }
        }
        break;
      case 'seekAndPlay': {
        let didSeek = false;
        if (typeof cmd.time === 'number' && !Number.isNaN(cmd.time)) {
          const targetT = Math.max(0, cmd.time + ssaiShift);
          if (Math.abs((video.currentTime || 0) - targetT) > 0.25) {
            video.currentTime = targetT;
            didSeek = true;
          }
        }
        if (didSeek) {
          const onSeeked = () => {
            video.removeEventListener('seeked', onSeeked);
            ensureVideoPlaying(video);
          };
          video.addEventListener('seeked', onSeeked, { once: true });
        }
        ensureVideoPlaying(video);
        break;
      }
      case 'toggle':
        if (video.paused) video.play().catch(() => {});
        else video.pause();
        break;
      case 'seek':
        if (typeof cmd.time === 'number' && !Number.isNaN(cmd.time)) {
          video.currentTime = Math.max(0, cmd.time + ssaiShift);
        }
        break;
      case 'seekRelative':
        if (typeof cmd.delta === 'number' && !Number.isNaN(cmd.delta)) {
          video.currentTime = Math.max(0, (video.currentTime || 0) + cmd.delta);
        }
        break;
      case 'nudge': {
        const hasTargetTime = typeof cmd.targetTime === 'number' && Number.isFinite(cmd.targetTime);
        const currentNetTime = Math.max(0, (video.currentTime || 0) - ssaiShift);
        const actualDelta = hasTargetTime ? (cmd.targetTime - currentNetTime) : (Number(cmd.delta) || 0);
        const mode = cmd.mode || 'smooth';

        if (smoothNudgeTimer) {
          clearInterval(smoothNudgeTimer);
          smoothNudgeTimer = null;
          smoothNudgeCheckFn = null;
          video.playbackRate = basePlaybackRate;
        } else if (video.playbackRate >= 0.25 && video.playbackRate <= 2.0) {
          basePlaybackRate = video.playbackRate;
        }

        if (mode === 'instant' || video.paused || Math.abs(actualDelta) >= 4.2 || (mode !== 'smooth' && Math.abs(actualDelta) >= 0.8)) {
          const desiredRaw = hasTargetTime ? (cmd.targetTime + ssaiShift) : ((video.currentTime || 0) + actualDelta);
          const maxT = Number.isFinite(video.duration) && video.duration > 1 ? video.duration - 0.5 : Infinity;
          video.currentTime = Math.max(0, Math.min(maxT, desiredRaw));
        } else if (Math.abs(actualDelta) >= 0.03) {
          // Closed-loop playbackRate phase adjustment: never writes video.currentTime on completion (zero MSE keyframe rewind!)
          const sign = actualDelta >= 0 ? 1 : -1;
          const rateShift = sign > 0
            ? Math.min(0.45, Math.max(0.18, actualDelta * 0.6))
            : -Math.min(0.30, Math.max(0.15, Math.abs(actualDelta) * 0.4));
          const tempRate = Math.min(2.0, Math.max(0.25, basePlaybackRate + rateShift));
          const effectiveShiftRate = Math.abs(tempRate - basePlaybackRate);

          if (effectiveShiftRate < 0.05) {
            if (Math.abs(actualDelta) >= 0.4 && sign > 0) {
              const maxT = Number.isFinite(video.duration) && video.duration > 1 ? video.duration - 0.5 : Infinity;
              video.currentTime = Math.max(0, Math.min(maxT, currentNetTime + actualDelta + ssaiShift));
            }
            break;
          }

          const startWallMs = performance.now();
          const startNetTime = currentNetTime;
          const maxDurationMs = Math.min(
            18000,
            Math.max(1200, Math.round((Math.abs(actualDelta) / effectiveShiftRate) * 1000) + 1500)
          );
          video.playbackRate = tempRate;

          const stopSmoothNudge = () => {
            if (smoothNudgeTimer) {
              clearInterval(smoothNudgeTimer);
              smoothNudgeTimer = null;
            }
            smoothNudgeCheckFn = null;
            video.playbackRate = basePlaybackRate;
          };

          const checkProgress = () => {
            if (!isExtensionContextValid() || instanceDisposed || video.paused || video.seeking) {
              stopSmoothNudge();
              return;
            }
            const elapsedSec = (performance.now() - startWallMs) / 1000;
            const nowNet = getNetVideoTimeNow(video, detectPlatform());
            const achievedShift = (nowNet - startNetTime) - elapsedSec * basePlaybackRate;

            const done = sign > 0
              ? achievedShift >= actualDelta - 0.02
              : achievedShift <= actualDelta + 0.02;
            if (done || elapsedSec * 1000 >= maxDurationMs) {
              stopSmoothNudge();
              return;
            }

            if (elapsedSec >= 0.5 && sign > 0 && actualDelta >= 0.5 && Math.abs(video.playbackRate - basePlaybackRate) < 0.03) {
              stopSmoothNudge();
              const targetForward = hasTargetTime
                ? cmd.targetTime + elapsedSec * basePlaybackRate
                : nowNet + (actualDelta - achievedShift);
              const latestShift = getPrimeSsaiShiftNow();
              const maxT = Number.isFinite(video.duration) && video.duration > 1 ? video.duration - 0.5 : Infinity;
              video.currentTime = Math.max(0, Math.min(maxT, targetForward + latestShift));
            }
          };

          smoothNudgeCheckFn = checkProgress;
          smoothNudgeTimer = setInterval(checkProgress, 50);
        }
        break;
      }
      case 'jumpToLiveEdge': {
        const liveBadge = document.querySelector('.ytp-live-badge');
        if (liveBadge && !liveBadge.hasAttribute('disabled')) {
          liveBadge.click();
        } else if (video.seekable && video.seekable.length > 0) {
          video.currentTime = video.seekable.end(video.seekable.length - 1);
        }
        break;
      }
      case 'togglePip': {
        if (document.pictureInPictureElement) {
          document.exitPictureInPicture().catch(() => {});
        } else if (video.requestPictureInPicture) {
          video
            .requestPictureInPicture()
            .then(() => {
              safeSendMessage({ type: 'pip:entered' });
            })
            .catch(() => {
              setOcrStatusFeedback('⚠このタブのPiPボタンを押してください');
              safeSendMessage({ type: 'pip:failed' });
            });
        }
        break;
      }
      case 'setVolume': {
        if (typeof cmd.volume === 'number') {
          const vol = Math.max(0, Math.min(1, Number(cmd.volume)));
          if (!Number.isNaN(vol)) {
            bindVolumeGuard(video);
            targetForcedVolume = vol;
            applyForcedVolumeNow(video, vol);
          }
        }
        if (typeof cmd.muted === 'boolean') {
          if (cmd.muted || canUnmuteDocument()) {
            video.muted = cmd.muted;
          }
        }
        break;
      }
    }
  }

  // ================= Formatting Helpers =================
  function formatTime(sec, includeHours = false) {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0 || includeHours) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function formatSigned(sec) {
    const sign = sec >= 0 ? '+' : '-';
    const abs = Math.abs(sec);
    if (abs >= 60) {
      const m = Math.floor(abs / 60);
      const s = (abs % 60).toFixed(1).padStart(4, '0');
      return `${sign}${m}分${s}秒`;
    }
    return `${sign}${abs.toFixed(2)}秒`;
  }

  // ================= Build Floating HUD & Modals =================
  const ui = {};

  function setPanelMode(newMode) {
    panelMode = newMode;
    if (newMode === 'compact-h' || newMode === 'compact-v') {
      safeStorageSet({ wps_panel_mode: newMode });
    }
    applyPanelModeUI();
  }

  function applyPanelModeUI() {
    const dock = ui['wps-dock'];
    if (!dock) return;

    // Reset inline positioning when switching modes so default placement for that mode applies cleanly
    dock.style.left = '';
    dock.style.top = '';
    dock.style.bottom = '';
    dock.style.right = '';
    dock.style.transform = '';

    dock.classList.remove('wps-mode-full', 'wps-mode-compact-h', 'wps-mode-compact-v');
    dock.classList.add(`wps-mode-${panelMode}`);

    if (ui['wps-view-full']) ui['wps-view-full'].classList.toggle('wps-hidden', panelMode !== 'full');
    if (ui['wps-view-compact-h']) ui['wps-view-compact-h'].classList.toggle('wps-hidden', panelMode !== 'compact-h');
    if (ui['wps-view-compact-v']) ui['wps-view-compact-v'].classList.toggle('wps-hidden', panelMode !== 'compact-v');
  }

  function createFloatingHud() {
    if (document.getElementById('wps-root-container')) return;

    const wingSvg = `<svg class="wps-wing-icon" viewBox="0 0 36 24" aria-hidden="true"><ellipse cx="18" cy="4.2" rx="5.2" ry="1.8" fill="none" stroke="#fde68a" stroke-width="1.6"/><path d="M16.2 19.5C15.8 14.2 12.6 10.6 4.2 6.8C5.4 10.2 8.2 11.9 10.8 12.6C7.6 12.6 5.4 11.4 3.4 9.8C4.8 13.0 7.6 14.5 10.5 15.0C7.8 15.2 5.8 14.6 4.5 13.4C6.2 16.4 9.2 17.4 12.2 17.2C10.8 18.2 9.4 18.6 8.2 18.5C10.8 20.0 14.2 20.2 16.2 19.5Z" fill="#93c5fd"/><path d="M19.8 19.5C20.2 14.2 23.4 10.6 31.8 6.8C30.6 10.2 27.8 11.9 25.2 12.6C28.4 12.6 30.6 11.4 32.6 9.8C31.2 13.0 28.4 14.5 25.5 15.0C28.2 15.2 30.2 14.6 31.5 13.4C29.8 16.4 26.8 17.4 23.8 17.2C25.2 18.2 26.6 18.6 27.8 18.5C25.2 20.0 21.8 20.2 19.8 19.5Z" fill="#5ef2d2"/></svg>`;

    const root = document.createElement('div');
    root.id = 'wps-root-container';
    root.className = 'wps-hidden';
    root.innerHTML = `
      <!-- Minimized Pill (Top-Right One-Touch Show Button) -->
      <div id="wps-mini-pill" class="wps-mini-pill wps-hidden" title="クリック（または Alt+H）で SynchroWing パネルを再表示します">
        ${wingSvg}<span>SynchroWing</span>
      </div>

      <!-- Main Floating Dock (Supports 3 Modes: Compact-H, Compact-V for black bars, and Full) -->
      <div id="wps-dock" class="wps-dock wps-mode-compact-v">
        <!-- Ad Alert Banner -->
        <div id="wps-ad-banner" class="wps-ad-banner wps-hidden">
          <span id="wps-ad-text">📢 広告検知 — 自動制御中</span>
          <div class="wps-group">
            <button id="wps-btn-skip-ad" class="wps-btn wps-btn-accent">スキップ</button>
            <button id="wps-btn-dismiss-ad" class="wps-btn" title="広告ではない場合（誤検知）はクリックして解除します">✕ 解除</button>
          </div>
        </div>

        <!-- ==================== VIEW A: COMPACT HORIZONTAL (Grouped Zones for Clean 2-Window Layout) ==================== -->
        <div id="wps-view-compact-h" class="wps-row wps-hidden">
          <div class="wps-zone wps-zone-meta">
            <span class="wps-drag-handle wps-drag-trigger" title="ここをドラッグして好きな位置へ移動">${wingSvg}<span>移動</span></span>
            <span class="wps-role-badge wps-role-display" title="現在のタブ役割（設定画面の「タブ役割」から変更できます）">❓未設定</span>
            <span class="wps-content-time-badge" style="font-family:Consolas,monospace;font-variant-numeric:tabular-nums;background:#121622;border:1px solid #34405e;border-radius:6px;padding:3px 7px;color:#b5d8ff;font-size:13px;font-weight:700;white-space:nowrap;" title="本編の再生開始からの経過時間">🎬 00:00:00</span>
          </div>

          <div class="wps-zone wps-zone-seek">
            <span class="wps-zone-label" title="配信と本編の両方を同時に移動・再生します">⏯両方</span>
            <button class="wps-btn wps-btn-master-play wps-act-play-pause" title="配信と本編の両方を同時に再生/一時停止">▶ 両方を再生</button>
            <button class="wps-btn wps-act-seek" data-seek="-60" title="両方1分戻す">⏪1m</button>
            <button class="wps-btn wps-act-seek" data-seek="-5" title="両方5秒戻す">◀5s</button>
            <button class="wps-btn wps-act-seek" data-seek="5" title="両方5秒進める">5s▶</button>
            <button class="wps-btn wps-act-seek" data-seek="60" title="両方1分進める">1m⏩</button>
          </div>

          <div class="wps-zone wps-zone-nudge">
            <span class="wps-zone-label" title="本編のズレ（オフセット）だけを調整・再同期します">🎛ズレ</span>
            <button class="wps-btn wps-nudge-btn" data-delta="-1.0" title="本編を1.0秒遅らせる">-1.0</button>
            <button class="wps-btn wps-btn-nudge-fine wps-nudge-btn" data-delta="-0.2" title="本編を0.2秒遅らせる (Alt+←)">-0.2</button>
            <span class="wps-nudge-readout" style="font-family:Consolas,monospace;color:#00f0be;font-size:13.5px;font-weight:700;min-width:48px;text-align:center;" title="クリックしてズレ幅を直接入力（例: +28:30 / -10:30 / 10.5 / 00:01:30.5）">±0.0s</span>
            <button class="wps-btn wps-btn-nudge-fine wps-nudge-btn" data-delta="0.2" title="本編を0.2秒早める (Alt+→)">+0.2</button>
            <button class="wps-btn wps-nudge-btn" data-delta="1.0" title="本編を1.0秒早める">+1.0</button>
            <button class="wps-btn wps-btn-resync wps-act-resync-offset" title="クリックで今すぐ再同期：記憶済みのオフセット（ズレ幅）に合わせて本編をシークし、両方再生します">🔄再同期</button>
          </div>

          <div class="wps-zone wps-zone-tools">
            <button class="wps-btn wps-act-side-by-side" title="配信タブと本編タブを左右に2画面並べて表示します">◫ 2画面</button>
            <button class="wps-btn wps-act-pip" title="配信映像を独立した最前面の小窓（PiP）で表示します">❐ PiP</button>
            <button class="wps-btn wps-act-overlay" title="本編画面の上に配信映像を透過オーバーレイで重ねて表示します">❐ 重ね</button>
            <button class="wps-btn wps-btn-accent wps-act-ocr-select wps-streamer-only wps-hidden" title="配信画面のタイマー枠を自動検出（合わなければ手動で囲み直し）して同期します">🎯OCR枠</button>
            <button class="wps-btn wps-act-ocr-resync wps-hidden" title="記憶したタイマー枠をもう一度OCRで読み取って同期">🔄OCR再読取</button>
            <span class="wps-status-short" style="color:#00d4aa;font-weight:700;font-size:13px;"></span>

            <button id="wps-to-v-from-h" class="wps-btn wps-btn-edge-mode" title="左右の黒帯に収まる「縦モード」へ切り替え">📏縦へ</button>
            <button id="wps-to-full-from-h" class="wps-btn wps-btn-edge-mode" title="すべての設定ボタンを展開">⚙設定</button>
            <button class="wps-btn wps-btn-edge-hide wps-act-minimize" title="ウインドウをワンタッチで隠します (Alt+H)">👁 隠す</button>
          </div>
        </div>

        <!-- ==================== VIEW B: COMPACT VERTICAL (Fits in left/right black pillarbox bars!) ==================== -->
        <div id="wps-view-compact-v" style="display:flex;flex-direction:column;gap:6px;">
          <div class="wps-drag-handle wps-drag-trigger" title="ドラッグして左右の黒帯など好きな位置へ移動">${wingSvg}<span>移動</span></div>
          <span class="wps-role-badge wps-role-display" style="width:100%;" title="現在のタブ役割（⚙設定から変更できます）">❓未設定</span>
          <div class="wps-content-time-badge" style="font-family:Consolas,monospace;font-variant-numeric:tabular-nums;background:#121622;border:1px solid #34405e;border-radius:6px;padding:3px 4px;color:#b5d8ff;font-size:12px;font-weight:700;text-align:center;white-space:nowrap;" title="本編の再生開始からの経過時間">🎬 00:00:00</div>

          <div class="wps-zone-v wps-zone-seek">
            <div class="wps-zone-label">⏯ 両方シーク</div>
            <button class="wps-btn wps-btn-master-play wps-act-play-pause" style="width:100%;padding:7px 4px;font-size:13px;" title="両方を再生/一時停止">▶ 両方再生</button>
            <div class="wps-v-grid2">
              <button class="wps-btn wps-act-seek" data-seek="-5" title="両方5秒戻す">◀5s</button>
              <button class="wps-btn wps-act-seek" data-seek="5" title="両方5秒進める">5s▶</button>
            </div>
            <div class="wps-v-grid2">
              <button class="wps-btn wps-act-seek" data-seek="-60" title="両方1分戻す">⏪1m</button>
              <button class="wps-btn wps-act-seek" data-seek="60" title="両方1分進める">1m⏩</button>
            </div>
          </div>

          <div class="wps-zone-v wps-zone-nudge">
            <div class="wps-zone-label">🎛 ズレ調整</div>
            <div class="wps-v-grid2">
              <button class="wps-btn wps-btn-nudge-fine wps-nudge-btn" data-delta="-0.2" title="本編を0.2秒遅らせる">-0.2</button>
              <button class="wps-btn wps-btn-nudge-fine wps-nudge-btn" data-delta="0.2" title="本編を0.2秒早める">+0.2</button>
            </div>
            <div class="wps-v-grid2">
              <button class="wps-btn wps-nudge-btn" data-delta="-1.0" title="本編を1.0秒遅らせる">-1.0</button>
              <button class="wps-btn wps-nudge-btn" data-delta="1.0" title="本編を1.0秒早める">+1.0</button>
            </div>
            <div class="wps-nudge-readout" style="font-family:Consolas,monospace;color:#00f0be;text-align:center;font-size:14px;font-weight:700;" title="クリックしてズレ幅を直接入力（例: +28:30 / -10:30 / 10.5 / 00:01:30.5）">±0.0s</div>
            <button class="wps-btn wps-btn-resync wps-act-resync-offset" style="width:100%;" title="クリックで記憶したズレ幅に合わせて本編を即座に再同期＆再生します">🔄再同期</button>
          </div>
          <button class="wps-btn wps-act-side-by-side" style="width:100%;" title="配信と本編を左右に2画面並べます">◫ 2画面</button>
          <div class="wps-v-grid2">
            <button class="wps-btn wps-act-pip" title="配信映像を小窓PiPで表示">❐ PiP</button>
            <button class="wps-btn wps-act-overlay" title="本編の上に配信映像を透過表示">❐ 重ね</button>
          </div>
          <button class="wps-btn wps-btn-accent wps-act-ocr-select wps-streamer-only wps-hidden" style="width:100%;" title="配信画面のタイマー枠を自動検出（合わなければ手動で囲み直し）して同期します">🎯OCR枠</button>
          <button class="wps-btn wps-act-ocr-resync wps-hidden" style="width:100%;" title="OCR再読取＆同期">🔄OCR再読取</button>
          <div class="wps-status-short" style="color:#00d4aa;font-weight:700;font-size:12px;text-align:center;word-break:break-all;"></div>

          <div style="border-top:1.5px solid #304269;padding-top:6px;margin-top:2px;display:flex;flex-direction:column;gap:5px;">
            <div class="wps-v-grid2">
              <button id="wps-to-h-from-v" class="wps-btn wps-btn-edge-mode" title="横コンパクトへ">📐横</button>
              <button id="wps-to-full-from-v" class="wps-btn wps-btn-edge-mode" title="全設定を開く">⚙設定</button>
            </div>
            <button class="wps-btn wps-btn-edge-hide wps-act-minimize" style="width:100%;font-size:12px;" title="ウインドウをワンタッチで隠します (Alt+H)">👁 パネル隠す</button>
          </div>
        </div>

        <!-- ==================== VIEW C: FULL SETTINGS MODE ==================== -->
        <div id="wps-view-full" class="wps-hidden" style="display:flex;flex-direction:column;gap:8px;">
          <!-- Top Window-Edge Prominent Bar -->
          <div class="wps-full-edge-bar">
            <div class="wps-full-edge-left">
              <span class="wps-drag-handle wps-drag-trigger" title="ここをドラッグして好きな位置へ移動">${wingSvg}<span>移動</span></span>
              <span id="wps-time-readout" class="wps-pill">配信 00:00 | 本編 00:00</span>
            </div>
            <div class="wps-full-edge-right">
              <button id="wps-to-h-from-full" class="wps-btn wps-btn-edge-mode" title="必要最低限の1行スリムバーに切り替えます">📐 コンパクト横</button>
              <button id="wps-to-v-from-full" class="wps-btn wps-btn-edge-mode" title="左右の黒帯に収まる縦型バーに切り替えます">📏 縦モード(黒帯)</button>
              <button id="wps-btn-open-manual" class="wps-btn" title="SynchroWing の操作マニュアルを新しいタブで開きます">📖 使い方</button>
              <button class="wps-btn wps-btn-edge-hide wps-act-minimize" title="ウインドウをワンタッチで隠します (Alt+H)">👁 ウインドウを隠す</button>
              <button id="wps-btn-power-off" class="wps-btn wps-btn-danger" title="SynchroWing 自体をオフにして完全に非表示にします（ツールバーアイコンから再ON可能）">⏻ OFF</button>
            </div>
          </div>

          <!-- Row 1 -->
          <div class="wps-row">
            <div class="wps-role-group" title="初期設定用：このタブが配信側か本編側かを指定します（再生中の操作は不要）">
              <span class="wps-role-label">タブ役割:</span>
              <button id="wps-btn-role-streamer" class="wps-btn wps-btn-role-streamer" title="【初期設定用】現在開いているこのタブを「配信者側の画面」として登録します">🎙 配信枠に設定</button>
              <button id="wps-btn-role-content" class="wps-btn wps-btn-role-content" title="【初期設定用】現在開いているこのタブを「映画・アニメ本編側の画面」として登録します">🎬 本編枠に設定</button>
            </div>

            <div class="wps-group">
              <button id="wps-btn-sync-lock" class="wps-btn" title="ONにすると片方の再生/停止にもう片方が自動連動します">🔓 連動同期 OFF</button>
              <button id="wps-btn-lock-now" class="wps-btn" title="OCRを使わず、現在の配信と本編の再生位置の差（ズレ幅）を基準として記憶＆連動ONにします">📌 今のズレを基準に記憶</button>
              <button class="wps-btn wps-btn-resync wps-act-resync-offset" title="クリックで今すぐ再同期：記憶しているタイミングのズレ幅（オフセット）に合わせて本編をシークし、両方再生します">🔄 ズレを即補正</button>
            </div>

            <div class="wps-group">
              <button id="wps-btn-side-by-side" class="wps-btn wps-act-side-by-side" title="配信タブと本編タブをモニター左右いっぱいに並べて表示します">◫ 2画面横並び</button>
              <button id="wps-btn-pip" class="wps-btn wps-act-pip" title="配信映像を独立した最前面の小窓（ピクチャーインピクチャー）で表示します">❐ 小窓PiP</button>
              <button id="wps-btn-inpage-overlay" class="wps-btn wps-act-overlay" title="本編画面の上に配信映像を透過小窓として重ねて表示します">❐ 透過オーバーレイ</button>
              <button id="wps-btn-open-local-player" class="wps-btn" title="PC内のローカル動画をChrome制限なしで重ね表示・同期できる専用プレイヤーを開きます">📁 ローカル動画</button>
            </div>
          </div>

          <!-- Row 2 -->
          <div class="wps-row wps-row-divider">
            <div class="wps-zone wps-zone-seek">
              <span class="wps-zone-label">⏯ 両方シーク</span>
              <button class="wps-btn wps-act-seek" data-seek="-60" title="1分戻す">⏪1m</button>
              <button class="wps-btn wps-act-seek" data-seek="-10" title="10秒戻す">⏪10s</button>
              <button class="wps-btn wps-act-seek" data-seek="-5" title="5秒戻す">◀5s</button>
              <button class="wps-btn wps-btn-master-play wps-act-play-pause">▶ 両方を再生</button>
              <button class="wps-btn wps-act-seek" data-seek="5" title="5秒進める">5s▶</button>
              <button class="wps-btn wps-act-seek" data-seek="10" title="10秒進める">10s⏩</button>
              <button class="wps-btn wps-act-seek" data-seek="60" title="1分進める">1m⏩</button>
            </div>

            <div class="wps-zone wps-zone-nudge">
              <span class="wps-zone-label">🎛 ズレ調整</span>
              <button class="wps-btn wps-nudge-btn" data-delta="-1.0">-1.0s</button>
              <button class="wps-btn wps-btn-nudge-fine wps-nudge-btn" data-delta="-0.2">-0.2s</button>
              <span class="wps-nudge-readout" style="font-family:Consolas,monospace;color:#00f0be;font-size:15px;font-weight:700;min-width:54px;text-align:center;" title="クリックしてズレ幅を直接入力（例: +28:30 / -10:30 / 10.5 / 00:01:30.5）">±0.0s</span>
              <button class="wps-btn wps-btn-nudge-fine wps-nudge-btn" data-delta="0.2">+0.2s</button>
              <button class="wps-btn wps-nudge-btn" data-delta="1.0">+1.0s</button>
              <select id="wps-nudge-method" class="wps-select" title="微調整の反映方法">
                <option value="smooth" selected>スムーズ速度補正</option>
                <option value="instant">即時シーク</option>
              </select>
            </div>

            <div class="wps-group">
              <button class="wps-btn wps-btn-accent wps-act-ocr-select" title="配信画面に表示されたタイマー部分をマウスドラッグで囲んで自動読取＆同期します">🎯 画面タイマーOCR枠を設定</button>
              <button class="wps-btn wps-act-ocr-resync wps-hidden" title="記憶済みのタイマー枠をもう一度読み取って本編を同期し直します">🔄 OCR再読取＆同期</button>
              <img id="wps-ocr-preview" class="wps-ocr-preview wps-hidden" title="読み取ったタイマー画像プレビュー" />
              <input id="wps-manual-timer" type="text" class="wps-input wps-timer-input" placeholder="00:12:05" title="本編を合わせたい時間を手動入力 (例: 12:05)" />
              <button id="wps-btn-manual-sync" class="wps-btn wps-btn-primary" title="OCRを使わず、左の欄に入力した時間に本編を直接ジャンプ＆連動ONにします">⚡ 入力時間で同期</button>
              <span id="wps-ocr-msg" style="color:#00d4aa;font-weight:700;font-size:14px;"></span>
            </div>

            <div class="wps-group">
              <select id="wps-ad-mode" class="wps-select" title="YouTube等で広告が割り込んだ時の動作を選びます">
                <option value="pause-wait">📢 広告時: もう片方を一時停止 (アーカイブ向け)</option>
                <option value="catch-up">📢 広告時: 終了後に時間追いつき (ライブ配信向け)</option>
              </select>
            </div>
          </div>

          <!-- Row 3: Volume Balance Controls -->
          <div class="wps-row wps-row-divider">
            <div class="wps-group">
              <span style="color:#b8cdf8;font-weight:700;">🔊 音量バランス:</span>
              <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;color:#ffd0da;" title="配信側の音量を調整します">
                🎙配信
                <input id="wps-vol-streamer" type="range" class="wps-vol-slider" min="0" max="100" step="5" value="100" />
                <span id="wps-vol-streamer-pct" class="wps-vol-pct">100%</span>
              </label>
              <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;color:#c7b8ff;" title="本編側の音量を調整します">
                🎬本編
                <input id="wps-vol-content" type="range" class="wps-vol-slider" min="0" max="100" step="5" value="100" />
                <span id="wps-vol-content-pct" class="wps-vol-pct">100%</span>
              </label>
              <button class="wps-btn wps-vol-preset" data-sv="100" data-cv="35" title="配信の声をはっきり聴きたい時（配信100% / 本編35%）">🎙配信優先</button>
              <button class="wps-btn wps-vol-preset" data-sv="80" data-cv="80" title="両方バランスよく聴く時（80% / 80%）">⚖均等</button>
              <button class="wps-btn wps-vol-preset" data-sv="35" data-cv="100" title="アニメや映画の音をメインにしたい時（配信35% / 本編100%）">🎬本編優先</button>
            </div>
          </div>
        </div>
      </div>

      <!-- OCR Selection Layer -->
      <div id="wps-ocr-layer" class="wps-ocr-layer wps-hidden">
        <div class="wps-ocr-banner">
          <span id="wps-ocr-banner-text">配信画面の「タイマー数字部分（00:00:00）」を囲んでください（※00:00:00なら本編を一時停止してカウント開始で自動再生します！）</span>
          <button id="wps-btn-ocr-confirm" class="wps-btn wps-btn-accent wps-hidden">✓ この枠で同期 (Enter)</button>
          <button id="wps-btn-ocr-manual" class="wps-btn wps-hidden">✏ 手動で囲み直す</button>
          <button id="wps-btn-ocr-cancel" class="wps-btn">キャンセル (Esc)</button>
        </div>
        <div id="wps-ocr-box" class="wps-ocr-box wps-hidden">
          <span id="wps-ocr-box-label" class="wps-ocr-box-label wps-hidden"></span>
        </div>
      </div>

      <!-- In-Page Translucent Streamer Live Video Overlay Window -->
      <div id="wps-inpage-overlay" class="wps-inpage-overlay wps-hidden">
        <div id="wps-inpage-overlay-header" class="wps-inpage-overlay-header">
          <div class="wps-group" style="gap:4px;">
            <span style="color:#8f9ec2;font-size:11px;">✥</span>
            <input id="wps-overlay-opacity" type="range" min="0.15" max="1" step="0.05" value="0.85" style="width:52px;vertical-align:middle;" title="オーバーレイの透明度を調整" />
            <button id="wps-btn-overlay-crop" class="wps-btn" style="padding:2px 6px;font-size:11px;" title="全体映像とタイマー部分拡大を切り替えます">🔍</button>
          </div>
          <div class="wps-group" style="gap:4px;">
            <span style="font-size:11px;color:#ffd0da;" title="配信側の音量を調整">🔊</span>
            <input id="wps-overlay-vol-streamer" type="range" min="0" max="100" step="5" value="100" style="width:58px;vertical-align:middle;accent-color:#ff5c82;" title="配信側の音量を調整 (0%〜100%)" />
            <button id="wps-btn-close-overlay" class="wps-btn" style="padding:2px 6px;font-size:11px;" title="透過オーバーレイを閉じる">✕</button>
          </div>
        </div>
        <canvas id="wps-overlay-canvas" class="wps-inpage-overlay-canvas"></canvas>
        <button id="wps-btn-overlay-chat" class="wps-btn wps-overlay-chat-fab" title="YouTubeのライブチャットを独立したオーバーレイウインドウで表示／非表示にします">💬 コメント</button>
      </div>

      <!-- Independent Translucent YouTube Live Chat Overlay Window -->
      <div id="wps-chat-overlay" class="wps-chat-overlay wps-hidden">
        <div id="wps-chat-overlay-header" class="wps-chat-overlay-header">
          <div class="wps-group" style="gap:4px;">
            <span>✥ 💬 コメント</span>
            <input id="wps-chat-opacity" type="range" min="0.2" max="1" step="0.05" value="0.88" style="width:48px;vertical-align:middle;accent-color:#00d4aa;" title="コメント欄の透明度を調整" />
          </div>
          <div class="wps-group" style="gap:3px;">
            <button id="wps-btn-chat-font-dec" class="wps-btn" style="padding:1px 5px;font-size:11px;" title="文字を小さく">A-</button>
            <button id="wps-btn-chat-font-inc" class="wps-btn" style="padding:1px 5px;font-size:11px;" title="文字を大きく">A+</button>
            <button id="wps-btn-close-chat-overlay" class="wps-btn" style="padding:1px 6px;font-size:11px;" title="コメントオーバーレイを閉じる">✕</button>
          </div>
        </div>
        <div class="wps-chat-overlay-body">
          <div id="wps-chat-overlay-list" class="wps-chat-overlay-list">
            <div class="wps-chat-status">YouTubeのライブチャットを読み込み中...</div>
          </div>
          <button id="wps-chat-jump-bottom" class="wps-chat-jump-bottom wps-hidden" title="最新のコメントまでスクロールして自動追従を再開">⬇ 最新コメントへ</button>
        </div>
        <div id="wps-chat-input-bar" class="wps-chat-input-bar">
          <div class="wps-chat-input-row">
            <input id="wps-chat-input" type="text" class="wps-chat-input" maxlength="200" placeholder="ライブチャットを入力... (Enterで送信)" autocomplete="off" />
            <button id="wps-btn-chat-send" class="wps-btn wps-chat-send-btn" title="YouTubeライブチャットへ送信">送信</button>
          </div>
          <div id="wps-chat-input-feedback" class="wps-chat-input-feedback wps-hidden"></div>
        </div>
      </div>
      <canvas id="wps-pip-relay-canvas" width="420" height="236" style="position:fixed;bottom:0;right:0;width:4px;height:4px;opacity:0.01;pointer-events:none;z-index:-1;"></canvas>
      <video id="wps-pip-relay-video" muted playsinline autoplay style="position:fixed;bottom:0;right:0;width:8px;height:8px;opacity:0.01;pointer-events:none;z-index:-1;"></video>

      <!-- d-anime Store Popup Window Role Confirmation Prompt -->
      <div id="wps-danime-prompt" class="wps-danime-prompt wps-hidden">
        <div class="wps-danime-prompt-title">${wingSvg} SynchroWing — dアニメストア再生画面</div>
        <div id="wps-danime-prompt-desc" class="wps-danime-prompt-desc">
          このウィンドウを「本編枠」に設定しますか？
        </div>
        <div class="wps-danime-prompt-actions">
          <button id="wps-btn-danime-decline" class="wps-btn">今回はしない</button>
          <button id="wps-btn-danime-accept" class="wps-btn wps-btn-role-content active">🎬 本編枠に設定する</button>
        </div>
      </div>

      <!-- Instant Hover Tooltip -->
      <div id="wps-tooltip" class="wps-tooltip wps-hidden"></div>
    `;

    document.documentElement.appendChild(root);

    const ids = [
      'wps-root-container', 'wps-mini-pill', 'wps-dock',
      'wps-view-compact-h', 'wps-view-compact-v', 'wps-view-full',
      'wps-to-v-from-h', 'wps-to-full-from-h', 'wps-to-h-from-v', 'wps-to-full-from-v', 'wps-to-h-from-full', 'wps-to-v-from-full',
      'wps-ad-banner', 'wps-ad-text', 'wps-btn-skip-ad', 'wps-btn-dismiss-ad',
      'wps-btn-role-streamer', 'wps-btn-role-content',
      'wps-time-readout', 'wps-btn-sync-lock', 'wps-btn-lock-now',
      'wps-btn-side-by-side', 'wps-btn-pip', 'wps-btn-inpage-overlay', 'wps-btn-open-local-player', 'wps-btn-open-manual', 'wps-btn-power-off',
      'wps-nudge-method', 'wps-ocr-preview', 'wps-manual-timer', 'wps-btn-manual-sync', 'wps-ocr-msg',
      'wps-ad-mode',
      'wps-vol-streamer', 'wps-vol-streamer-pct', 'wps-vol-content', 'wps-vol-content-pct',
      'wps-ocr-layer', 'wps-ocr-banner-text', 'wps-btn-ocr-confirm', 'wps-btn-ocr-manual', 'wps-btn-ocr-cancel', 'wps-ocr-box', 'wps-ocr-box-label',
      'wps-inpage-overlay', 'wps-inpage-overlay-header', 'wps-btn-overlay-crop', 'wps-overlay-opacity', 'wps-overlay-vol-streamer', 'wps-btn-close-overlay', 'wps-overlay-canvas', 'wps-btn-overlay-chat', 'wps-pip-relay-canvas', 'wps-pip-relay-video',
      'wps-chat-overlay', 'wps-chat-overlay-header', 'wps-chat-opacity', 'wps-btn-chat-font-dec', 'wps-btn-chat-font-inc', 'wps-btn-close-chat-overlay', 'wps-chat-overlay-list', 'wps-chat-jump-bottom',
      'wps-chat-input-bar', 'wps-chat-input', 'wps-btn-chat-send', 'wps-chat-input-feedback',
      'wps-danime-prompt', 'wps-danime-prompt-desc', 'wps-btn-danime-accept', 'wps-btn-danime-decline',
      'wps-tooltip'
    ];
    for (const id of ids) {
      ui[id] = document.getElementById(id);
    }

    // Pre-initialize non-hidden relay canvas stream for Content-side Picture-in-Picture
    if (ui['wps-pip-relay-canvas'] && ui['wps-pip-relay-video'] && ui['wps-pip-relay-canvas'].captureStream) {
      try {
        const c = ui['wps-pip-relay-canvas'];
        c.width = 420;
        c.height = 236;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#0d111a';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.fillStyle = '#b8cdf8';
        ctx.font = 'bold 14px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('🎙 配信映像を受信中...', c.width / 2, c.height / 2);
        const stream = c.captureStream(15);
        ui['wps-pip-relay-video'].srcObject = stream;
        ui['wps-pip-relay-video'].play().catch(() => {});
      } catch (_) {}
    }

    applyPanelModeUI();
    document.querySelectorAll('#wps-root-container .wps-streamer-only').forEach((el) => {
      el.classList.toggle('wps-hidden', myRole !== 'streamer');
    });
    bindHudEvents();
  }

  function setOcrStatusFeedback(text) {
    if (ui['wps-ocr-msg']) ui['wps-ocr-msg'].textContent = text;
    document.querySelectorAll('#wps-root-container .wps-status-short').forEach((el) => {
      el.textContent = text;
    });
  }

  // ================= OCR Capture & Countdown Zero-Wait Auto-Start =================
  function getRenderedVideoBounds(video) {
    if (!video) return null;
    const vr = video.getBoundingClientRect();
    if (vr.width <= 20 || vr.height <= 20) return null;
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    if (vw <= 0 || vh <= 0) {
      return { left: vr.left, top: vr.top, width: vr.width, height: vr.height };
    }
    const videoRatio = vw / vh;
    const elemRatio = vr.width / vr.height;
    let renderW = vr.width;
    let renderH = vr.height;
    let offsetX = 0;
    let offsetY = 0;
    if (elemRatio > videoRatio + 0.01) {
      renderW = vr.height * videoRatio;
      offsetX = (vr.width - renderW) / 2;
    } else if (elemRatio < videoRatio - 0.01) {
      renderH = vr.width / videoRatio;
      offsetY = (vr.height - renderH) / 2;
    }
    return {
      left: vr.left + offsetX,
      top: vr.top + offsetY,
      width: renderW,
      height: renderH
    };
  }

  let isOcrCapturing = false;

  async function captureFullFrameCanvasForAutoOcr() {
    const video = getBestVideoElement();
    if (video && video.videoWidth > 0 && video.videoHeight > 0) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        // Probe taint before returning
        ctx.getImageData(0, 0, 1, 1);
        return { canvas, target: 'video', video };
      } catch (_) {}
    }

    // Fallback: captureVisibleTab while temporarily hiding WatchParty HUD so our own "00:00:00" badge is never detected
    const rootEl = document.getElementById('wps-root-container');
    const prevVisibility = rootEl ? rootEl.style.visibility : '';
    isOcrCapturing = true;
    try {
      if (rootEl) {
        rootEl.style.visibility = 'hidden';
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }
      const cap = await safeSendMessageAsync({ type: 'ocr:captureVisibleTab' });
      if (cap && cap.ok && cap.dataUrl) {
        const img = await new Promise((resolve, reject) => {
          const im = new Image();
          im.onload = () => resolve(im);
          im.onerror = reject;
          im.src = cap.dataUrl;
        });

        // Crop strictly to the rendered video bounds if available so page chrome/controls outside video are excluded
        const vb = getRenderedVideoBounds(video);
        if (vb && vb.width > 100 && vb.height > 60 && window.innerWidth > 0 && window.innerHeight > 0) {
          const sx = Math.max(0, Math.round((vb.left / window.innerWidth) * img.width));
          const sy = Math.max(0, Math.round((vb.top / window.innerHeight) * img.height));
          const sw = Math.max(32, Math.min(img.width - sx, Math.round((vb.width / window.innerWidth) * img.width)));
          const sh = Math.max(24, Math.min(img.height - sy, Math.round((vb.height / window.innerHeight) * img.height)));
          const canvas = document.createElement('canvas');
          canvas.width = sw;
          canvas.height = sh;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
          return { canvas, target: 'video', video };
        }

        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        return { canvas, target: 'viewport', video };
      }
    } catch (_) {
    } finally {
      if (rootEl) rootEl.style.visibility = prevVisibility;
      isOcrCapturing = false;
    }
    return null;
  }

  let lastOcrCaptureError = '';

  async function grabCroppedTimerFrame(normRect) {
    lastOcrCaptureError = '';
    const video = getBestVideoElement();
    if (video && video.videoWidth > 0 && video.videoHeight > 0 && normRect.target === 'video') {
      try {
        const sx = Math.max(0, Math.round(normRect.nx * video.videoWidth));
        const sy = Math.max(0, Math.round(normRect.ny * video.videoHeight));
        const sw = Math.max(16, Math.round(normRect.nw * video.videoWidth));
        const sh = Math.max(12, Math.round(normRect.nh * video.videoHeight));

        const canvas = document.createElement('canvas');
        canvas.width = sw;
        canvas.height = sh;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);
        const capturedAtMs = Date.now();
        const streamerTimeAtCapture = getNetVideoTimeNow(video, detectPlatform());
        return {
          dataUrl: canvas.toDataURL('image/png'),
          capturedAtMs,
          streamerTimeAtCapture
        };
      } catch (_) {}
    }

    // Compute target viewport coordinates first so we know whether #wps-dock overlaps the timer area
    let vx = typeof normRect.vx === 'number' ? normRect.vx : normRect.nx || 0;
    let vy = typeof normRect.vy === 'number' ? normRect.vy : normRect.ny || 0;
    let vw = typeof normRect.vw === 'number' ? normRect.vw : normRect.nw || 0.1;
    let vh = typeof normRect.vh === 'number' ? normRect.vh : normRect.nh || 0.1;

    if (normRect.target === 'video' && typeof normRect.nx === 'number' && window.innerWidth > 0 && window.innerHeight > 0) {
      const vb = getRenderedVideoBounds(video);
      if (vb && vb.width > 20 && vb.height > 20) {
        vx = (vb.left + normRect.nx * vb.width) / window.innerWidth;
        vy = (vb.top + normRect.ny * vb.height) / window.innerHeight;
        vw = (normRect.nw * vb.width) / window.innerWidth;
        vh = (normRect.nh * vb.height) / window.innerHeight;
      }
    }

    const rootEl = document.getElementById('wps-root-container');
    const dockEl = ui['wps-dock'];
    let hidForOverlap = false;
    let prevVisibility = '';
    if (rootEl && dockEl && !dockEl.classList.contains('wps-hidden')) {
      const dr = dockEl.getBoundingClientRect();
      const tx0 = vx * window.innerWidth;
      const ty0 = vy * window.innerHeight;
      const tx1 = tx0 + vw * window.innerWidth;
      const ty1 = ty0 + vh * window.innerHeight;
      const overlaps = dr.width > 0 && dr.height > 0 && dr.left < tx1 && dr.right > tx0 && dr.top < ty1 && dr.bottom > ty0;
      if (overlaps) {
        prevVisibility = rootEl.style.visibility;
        rootEl.style.visibility = 'hidden';
        hidForOverlap = true;
      }
    }

    // Wait 2 animation frames so any recently hidden OCR selection box/overlay (or overlapped dock) is fully repainted out
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    let cap = null;
    try {
      cap = await safeSendMessageAsync({ type: 'ocr:captureVisibleTab' });
    } finally {
      if (hidForOverlap && rootEl) {
        rootEl.style.visibility = prevVisibility;
      }
    }
    if (cap && cap.ok && cap.dataUrl) {
      const capturedAtMs = typeof cap.capturedAtMs === 'number' ? cap.capturedAtMs : Date.now();
      let streamerTimeAtCapture = null;
      if (video) {
        const netNow = getNetVideoTimeNow(video, detectPlatform());
        const postCapSec = video.paused
          ? 0
          : Math.max(0, Math.min(0.5, (Date.now() - capturedAtMs) / 1000)) * (video.playbackRate || 1);
        streamerTimeAtCapture = Math.max(0, netNow - postCapSec);
      }

      const fullImg = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = reject;
        im.src = cap.dataUrl;
      });

      const sx = Math.max(0, Math.min(fullImg.width - 16, Math.round(vx * fullImg.width)));
      const sy = Math.max(0, Math.min(fullImg.height - 12, Math.round(vy * fullImg.height)));
      const sw = Math.max(16, Math.min(fullImg.width - sx, Math.round(vw * fullImg.width)));
      const sh = Math.max(12, Math.min(fullImg.height - sy, Math.round(vh * fullImg.height)));
      const canvas = document.createElement('canvas');
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(fullImg, sx, sy, sw, sh, 0, 0, sw, sh);
      return {
        dataUrl: canvas.toDataURL('image/png'),
        capturedAtMs,
        streamerTimeAtCapture
      };
    }

    lastOcrCaptureError = (cap && cap.error) || 'captureVisibleTab failed';
    console.warn('[SynchroWing] OCR capture failed:', lastOcrCaptureError);
    return null;
  }

  function stopNextEpisodeOcrWatcher() {
    if (nextEpisodeWatchTimer) {
      clearInterval(nextEpisodeWatchTimer);
      nextEpisodeWatchTimer = null;
    }
    lastAutoWatchedOcrSec = null;
    isAutoWatchTickRunning = false;
    if (ui['wps-ocr-msg'] && ui['wps-ocr-msg'].textContent.includes('次話タイマー待機中')) {
      setOcrStatusFeedback('');
    }
  }

  function stopPostStartOcrVerification() {
    if (postStartVerifyTimer) {
      clearInterval(postStartVerifyTimer);
      postStartVerifyTimer = null;
    }
  }

  function stopOcrZeroWaitPolling() {
    if (ocrWaitPollTimer) {
      clearInterval(ocrWaitPollTimer);
      ocrWaitPollTimer = null;
    }
    stopPostStartOcrVerification();
  }

  function startPostStartOcrVerification(normRect) {
    stopPostStartOcrVerification();
    if (!normRect) return;

    const startedAtMs = Date.now();
    let resyncCount = 0;
    let lastResyncMs = 0;
    let mismatchStreak = 0;
    let isVerifyTickRunning = false;

    postStartVerifyTimer = setInterval(async () => {
      if (isVerifyTickRunning) return;
      isVerifyTickRunning = true;
      try {
        if (!isExtensionContextValid()) {
          cleanupInstance();
          return;
        }
        const elapsedMs = Date.now() - startedAtMs;
        if (
          elapsedMs > 6500 ||
          !currentSession ||
          currentSession.extensionEnabled === false ||
          myRole !== 'streamer' ||
          ocrWaitPollTimer
        ) {
          stopPostStartOcrVerification();
          return;
        }

        const frame = await grabCroppedTimerFrame(normRect);
        if (!frame || !frame.dataUrl) return;
        const res = await window.WatchPartyOCR.recognizeTimerFromDataUrl(frame.dataUrl);
        if (!res || !res.ok) return;

        // If timer returned to 00:00:00 or negative countdown (e.g. -00:00:01 -> 00:00:00), revert to zero-wait!
        if (res.isNegative || res.seconds <= 0) {
          stopPostStartOcrVerification();
          startOcrZeroWaitPolling(normRect, true);
          return;
        }

        // Only resync if the streamer's onscreen timer itself diverged >= 2.0s from the locked offset for 2 consecutive checks.
        // Never compare against Content's startup buffered currentTime (that is absorbed by Post-Seek Settle without seeking).
        if (elapsedMs >= 1800 && res.seconds >= 1 && res.seconds <= 30 && resyncCount < 1 && Date.now() - lastResyncMs >= 2000) {
          const streamerState = currentSession.streamer || {};
          if (!streamerState.paused && typeof frame.streamerTimeAtCapture === 'number') {
            const fixedNudge = Number(currentSession.cumulativeNudge) || 0;
            const lockedTimerAtCap = frame.streamerTimeAtCapture + (Number(currentSession.targetOffsetSeconds) || 0) - fixedNudge;
            const timerMismatch = Math.abs((res.seconds + 0.3) - lockedTimerAtCap);
            if (timerMismatch >= 2.0) {
              mismatchStreak += 1;
              if (mismatchStreak >= 2) {
                mismatchStreak = 0;
                resyncCount += 1;
                lastResyncMs = Date.now();
                setOcrStatusFeedback(`🔄自動再同期(${res.formatted})`);
                if (ui['wps-manual-timer']) ui['wps-manual-timer'].value = res.formatted;
                safeSendMessage({
                  type: 'master:syncToTimerSeconds',
                  seconds: res.seconds,
                  capturedAtMs: frame.capturedAtMs,
                  streamerTimeAtCapture: frame.streamerTimeAtCapture,
                  fromOcr: true,
                  ocrNormalizedRect: normRect
                });
              }
            } else {
              mismatchStreak = 0;
            }
          }
        }
      } finally {
        isVerifyTickRunning = false;
      }
    }, 800);
  }

  function startOcrZeroWaitPolling(normRect, initialSeenZero = false, initialPendingPositiveSec = null, autoFromWatcher = false) {
    stopNextEpisodeOcrWatcher();
    stopOcrZeroWaitPolling();
    setOcrStatusFeedback('⏳00:00待機中(開始で自動再生)');

    let seenZero = Boolean(initialSeenZero);
    let inNegativeCountdown = false;
    let pendingPositiveSec = typeof initialPendingPositiveSec === 'number' ? initialPendingPositiveSec : null;
    let prevPollSec = typeof initialPendingPositiveSec === 'number' ? initialPendingPositiveSec : null;
    let isTickRunning = false;

    const triggerAutoStart = (res, frame) => {
      stopOcrZeroWaitPolling();
      setOcrStatusFeedback(`▶開始検知(${res.formatted}) 自動同期!`);
      if (ui['wps-manual-timer']) ui['wps-manual-timer'].value = res.formatted;
      safeSendMessage({
        type: 'master:startFromOcrTrigger',
        seconds: res.seconds,
        capturedAtMs: frame.capturedAtMs,
        streamerTimeAtCapture: frame.streamerTimeAtCapture,
        ocrNormalizedRect: normRect
      });
      // Monitor for ~6.5s after start to revert if countdown restarted or streamer timer actually jumped
      startPostStartOcrVerification(normRect);
    };

    // Tell background to enter zero-wait state (and park Content at 0:00 unless still on previous episode's end screen)
    safeSendMessage({
      type: 'master:armZeroTimerWait',
      autoFromWatcher: Boolean(autoFromWatcher),
      ocrNormalizedRect: normRect
    });

    ocrWaitPollTimer = setInterval(async () => {
      if (isTickRunning) return;
      isTickRunning = true;
      try {
        if (!isExtensionContextValid()) {
          cleanupInstance();
          return;
        }
        if (currentSession && currentSession.extensionEnabled === false) {
          stopOcrZeroWaitPolling();
          return;
        }
        const frame = await grabCroppedTimerFrame(normRect);
        if (!frame || !frame.dataUrl) return;

        const res = await window.WatchPartyOCR.recognizeTimerFromDataUrl(frame.dataUrl);
        if (res && res.ok) {
          if (res.isNegative || res.seconds < 0) {
            seenZero = true;
            inNegativeCountdown = true;
            pendingPositiveSec = null;
            setOcrStatusFeedback(`⏳カウントダウン中(${res.formatted})`);
            prevPollSec = res.seconds;
            return;
          }

          if (res.seconds === 0) {
            seenZero = true;
            pendingPositiveSec = null;
            if (inNegativeCountdown) {
              inNegativeCountdown = false;
              setOcrStatusFeedback('⏳00:00到達! 開始待ち');
            }
            prevPollSec = 0;
            return;
          }

          // Reject single-frame glitch jumps back to previous episode time (>= 60s)
          if (pendingPositiveSec !== null && res.seconds >= 60) {
            pendingPositiveSec = null;
            seenZero = false;
            prevPollSec = res.seconds;
            setOcrStatusFeedback('⏳00:00待機中(開始で自動再生)');
            return;
          }

          // Positive seconds (>= 1)
          const jumpedFromPreviousEpisode =
            prevPollSec !== null && prevPollSec >= 60 && res.seconds >= 1 && res.seconds <= 30;
          const startedAfterZero = seenZero && res.seconds >= 1 && res.seconds <= 120;

          if (startedAfterZero || jumpedFromPreviousEpisode) {
            // Case 1: Clean 00:00:00 -> 00:00:01 transition (never bypass pending countdown check!)
            if (
              res.seconds === 1 &&
              pendingPositiveSec === null &&
              !(inNegativeCountdown && prevPollSec !== null && prevPollSec <= -2)
            ) {
              triggerAutoStart(res, frame);
              return;
            }

            // Case 2: Jumped to >= 2s (or handed off from next-episode watcher): confirm counting UP vs counting DOWN
            if (pendingPositiveSec === null) {
              pendingPositiveSec = res.seconds;
              if (res.seconds >= 2 && res.seconds <= 10) {
                setOcrStatusFeedback(`⏳進行方向を確認中(${res.formatted})`);
              }
            } else if (res.seconds < pendingPositiveSec) {
              inNegativeCountdown = true;
              pendingPositiveSec = res.seconds;
              setOcrStatusFeedback(`⏳カウントダウン検知(-${res.formatted})`);
            } else if (res.seconds > pendingPositiveSec && res.seconds - pendingPositiveSec <= 5) {
              triggerAutoStart(res, frame);
              return;
            }
          }

          prevPollSec = res.seconds;
        }
      } finally {
        isTickRunning = false;
      }
    }, 200);
  }

  function startNextEpisodeOcrWatcher(normRect) {
    if (nextEpisodeWatchTimer || ocrWaitPollTimer || !normRect) return;
    lastAutoWatchedOcrSec = null;
    setOcrStatusFeedback('⏳次話タイマー待機中');
    nextEpisodeWatchTimer = setInterval(async () => {
      if (isAutoWatchTickRunning) return;
      isAutoWatchTickRunning = true;
      try {
        if (!isExtensionContextValid()) {
          cleanupInstance();
          return;
        }
        if (
          !currentSession ||
          currentSession.extensionEnabled === false ||
          myRole !== 'streamer' ||
          currentSession.syncLocked ||
          currentSession.ocrWaitingForStart
        ) {
          stopNextEpisodeOcrWatcher();
          return;
        }

        const frame = await grabCroppedTimerFrame(normRect);
        if (!frame || !frame.dataUrl) return;
        const res = await window.WatchPartyOCR.recognizeTimerFromDataUrl(frame.dataUrl);
        if (!res || !res.ok) return;

        if (res.isNegative || res.seconds <= 0) {
          // Timer reset to 00:00:00 or negative countdown detected automatically! Transition immediately to fast zero-wait polling.
          startOcrZeroWaitPolling(normRect, true, null, true);
          return;
        }

        if (lastAutoWatchedOcrSec !== null && lastAutoWatchedOcrSec >= 60 && res.seconds >= 1 && res.seconds <= 30) {
          // Missed the brief 00:00:00 frame: hand off to fast zero-wait polling to verify upward progression before starting
          startOcrZeroWaitPolling(normRect, true, res.seconds, true);
          return;
        }

        lastAutoWatchedOcrSec = res.seconds;
      } finally {
        isAutoWatchTickRunning = false;
      }
    }, 800);
  }

  async function captureAndRecognizeTimer(normRect) {
    stopOcrZeroWaitPolling();
    setOcrStatusFeedback('🔍解析中...');

    const frame = await grabCroppedTimerFrame(normRect);
    if (!frame || !frame.dataUrl) {
      if (lastOcrCaptureError === 'TAB_NOT_ACTIVE') {
        setOcrStatusFeedback('⚠配信タブを表示して再試行');
      } else {
        setOcrStatusFeedback('⚠キャプチャ失敗(拡張再読込を確認)');
      }
      return;
    }

    if (ui['wps-ocr-preview']) {
      ui['wps-ocr-preview'].src = frame.dataUrl;
      ui['wps-ocr-preview'].classList.remove('wps-hidden');
    }

    const res = await window.WatchPartyOCR.recognizeTimerFromDataUrl(frame.dataUrl);
    if (res.ok) {
      if (ui['wps-manual-timer']) ui['wps-manual-timer'].value = res.formatted;

      if (res.isNegative || res.seconds <= 0) {
        // ② Timer is at 00:00:00 or negative countdown (e.g. 00:00:-03) before episode starts!
        // Pause Content at 0:00 and automatically start Content when timer begins positive counting!
        startOcrZeroWaitPolling(normRect, true);
      } else {
        // Timer is already > 0: sync immediately using exact post-capture frame timestamp & streamer video position!
        setOcrStatusFeedback(`✓${res.formatted}同期!`);
        safeSendMessage({
          type: 'master:syncToTimerSeconds',
          seconds: res.seconds,
          capturedAtMs: frame.capturedAtMs,
          streamerTimeAtCapture: frame.streamerTimeAtCapture,
          fromOcr: true,
          ocrNormalizedRect: normRect
        });
      }
    } else {
      setOcrStatusFeedback('⚠認識失敗');
    }
  }

  // ================= Live Frame Streaming for Translucent Overlay =================
  let lastTabCaptureOverlayMs = 0;

  function captureAndSendOverlayFrameIfStreamer() {
    if (!currentSession || !currentSession.extensionEnabled) return;
    if (!currentSession.overlayActive && !currentSession.pipRelayActive) return;
    if (myRole !== 'streamer') return;

    const video = getBestVideoElement();
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) return;

    const ocrCrop = currentSession.overlayCropToOcr && (savedOcrVideoRect || currentSession.ocrNormalizedRect);
    try {
      if (ocrCrop && ocrCrop.target === 'video') {
        const sx = Math.max(0, Math.round(ocrCrop.nx * video.videoWidth));
        const sy = Math.max(0, Math.round(ocrCrop.ny * video.videoHeight));
        const sw = Math.max(24, Math.round(ocrCrop.nw * video.videoWidth));
        const sh = Math.max(16, Math.round(ocrCrop.nh * video.videoHeight));
        captureCanvas.width = Math.min(480, sw * 2);
        captureCanvas.height = Math.min(270, sh * 2);
        captureCtx.drawImage(video, sx, sy, sw, sh, 0, 0, captureCanvas.width, captureCanvas.height);
      } else {
        captureCanvas.width = 420;
        captureCanvas.height = 236;
        captureCtx.drawImage(video, 0, 0, video.videoWidth, video.videoHeight, 0, 0, 420, 236);
      }

      const dataUrl = captureCanvas.toDataURL('image/jpeg', 0.68);
      safeSendMessage({
        type: 'overlay:frame',
        dataUrl,
        width: captureCanvas.width,
        height: captureCanvas.height
      });
    } catch (_) {
      // Fallback for file:// tainted canvas: capture visible tab area via background
      // Respect Chrome's MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND (2/sec -> >=550ms interval)
      if (isOcrCapturing || ocrWaitPollTimer || postStartVerifyTimer) return;
      const now = Date.now();
      if (now - lastTabCaptureOverlayMs < 600 || document.hidden) return;
      lastTabCaptureOverlayMs = now;
      const vr = video.getBoundingClientRect();
      const vw = window.innerWidth || 1;
      const vh = window.innerHeight || 1;
      let nx = Math.max(0, vr.left / vw);
      let ny = Math.max(0, vr.top / vh);
      let nw = Math.min(1 - nx, vr.width / vw);
      let nh = Math.min(1 - ny, vr.height / vh);
      if (ocrCrop && ocrCrop.target === 'video') {
        nx += nw * ocrCrop.nx;
        ny += nh * ocrCrop.ny;
        nw *= ocrCrop.nw;
        nh *= ocrCrop.nh;
      }
      if (nw > 0.02 && nh > 0.02) {
        safeSendMessage({
          type: 'overlay:captureTabFrame',
          cropRect: { nx, ny, nw, nh }
        });
      }
    }
  }

  function renderIncomingOverlayFrame(dataUrl, width, height, cropRect, errorMsg) {
    if (myRole !== 'content' || !ui['wps-overlay-canvas']) return;
    if (currentSession && currentSession.overlayActive && ui['wps-inpage-overlay']) {
      ui['wps-inpage-overlay'].classList.remove('wps-hidden');
    }

    const canvas = ui['wps-overlay-canvas'];
    if (errorMsg) {
      if (canvas.width !== 420 || canvas.height !== 236) {
        canvas.width = 420;
        canvas.height = 236;
      }
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#0d111a';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#ffd166';
      ctx.font = 'bold 14px sans-serif';
      ctx.textAlign = 'center';
      const lines = String(errorMsg).split('\n');
      lines.forEach((line, idx) => {
        ctx.fillText(line, canvas.width / 2, 106 + idx * 26);
      });
      return;
    }
    if (!dataUrl) return;
    const relayCanvas = ui['wps-pip-relay-canvas'];
    const img = new Image();
    img.onload = () => {
      const sx = cropRect ? Math.max(0, Math.round(cropRect.nx * img.width)) : 0;
      const sy = cropRect ? Math.max(0, Math.round(cropRect.ny * img.height)) : 0;
      const sw = cropRect ? Math.max(16, Math.round(cropRect.nw * img.width)) : img.width;
      const sh = cropRect ? Math.max(16, Math.round(cropRect.nh * img.height)) : img.height;

      const w = width || (cropRect ? 420 : img.width);
      const h = height || (cropRect ? Math.max(120, Math.round(420 * (sh / sw))) : img.height);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);

      if (relayCanvas && currentSession && currentSession.pipRelayActive) {
        if (relayCanvas.width !== w || relayCanvas.height !== h) {
          relayCanvas.width = w;
          relayCanvas.height = h;
        }
        const rctx = relayCanvas.getContext('2d');
        rctx.drawImage(img, sx, sy, sw, sh, 0, 0, relayCanvas.width, relayCanvas.height);
      }

      if (docPipCanvas && docPipWindow && !docPipWindow.closed) {
        if (docPipCanvas.width !== w || docPipCanvas.height !== h) {
          docPipCanvas.width = w;
          docPipCanvas.height = h;
        }
        const dctx = docPipCanvas.getContext('2d');
        dctx.drawImage(img, sx, sy, sw, sh, 0, 0, docPipCanvas.width, docPipCanvas.height);
      }
    };
    img.src = dataUrl;
  }

  // ================= YouTube Live Chat Overlay (Streamer -> Content Independent Window) =================
  const CHAT_RENDERER_SELECTOR =
    'yt-live-chat-text-message-renderer, yt-live-chat-paid-message-renderer, yt-live-chat-paid-sticker-renderer, yt-live-chat-membership-item-renderer';
  let ytChatObserver = null;
  let ytChatObservedItemsEl = null;
  let ytChatObservedDoc = null;
  let ytChatPendingNodes = [];
  let ytChatPendingReset = false;
  let ytChatFlushTimer = null;
  let ytChatSentIds = new Set();
  let ytChatLastHealthCheckMs = 0;
  let ytChatExpandAttemptedUrl = '';
  let ytChatLastSentStatus = '';
  let ytChatLastInputStateKey = '';

  let chatOverlayRenderedIds = new Set();
  let chatOverlayAutoScroll = true;
  let chatOverlayFontSize = 13;
  let chatSendFeedbackTimer = null;

  function isSafeHttpsUrl(url) {
    return typeof url === 'string' && /^https:\/\//i.test(url.trim());
  }

  function isSafeCssColor(color) {
    if (typeof color !== 'string') return false;
    const c = color.trim();
    return /^(rgb|rgba)\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$|^#[0-9a-fA-F]{3,8}$/.test(c);
  }

  function extractChatPartsFromMessageEl(msgEl) {
    const parts = [];
    if (!msgEl) return parts;
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const txt = node.nodeValue || '';
        if (txt) parts.push({ t: 'text', v: txt });
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = (node.tagName || '').toUpperCase();
      if (tag === 'IMG') {
        const src = node.getAttribute('src') || node.currentSrc || '';
        const alt = node.getAttribute('alt') || node.getAttribute('shared-tooltip-text') || '';
        if (isSafeHttpsUrl(src)) {
          parts.push({ t: 'img', src, alt });
        } else if (alt) {
          parts.push({ t: 'text', v: alt });
        }
        return;
      }
      if (node.childNodes && node.childNodes.length > 0) {
        for (let i = 0; i < node.childNodes.length; i++) {
          walk(node.childNodes[i]);
        }
      }
    };
    walk(msgEl);
    return parts;
  }

  function extractChatMessageFromRenderer(el) {
    if (!el || el.nodeType !== 1) return null;
    const tag = (el.tagName || '').toLowerCase();
    let kind = 'text';
    if (tag === 'yt-live-chat-paid-message-renderer') kind = 'paid';
    else if (tag === 'yt-live-chat-paid-sticker-renderer') kind = 'sticker';
    else if (tag === 'yt-live-chat-membership-item-renderer') kind = 'membership';
    else if (tag !== 'yt-live-chat-text-message-renderer') return null;

    const authorEl = el.querySelector('#author-name');
    const author = authorEl ? (authorEl.textContent || '').trim() : '';
    const authorTypeAttr =
      (el.getAttribute('author-type') || (authorEl && authorEl.getAttribute('type')) || '').toLowerCase();
    let authorType = '';
    if (authorTypeAttr === 'owner') authorType = 'owner';
    else if (authorTypeAttr === 'moderator') authorType = 'moderator';
    else if (authorTypeAttr === 'member') authorType = 'member';

    const avatarImg = el.querySelector('#author-photo img, img#img');
    const avatarRaw = avatarImg ? avatarImg.getAttribute('src') || avatarImg.currentSrc || '' : '';
    const avatarUrl = isSafeHttpsUrl(avatarRaw) ? avatarRaw : '';

    const badgeUrls = [];
    const badgeImgs = el.querySelectorAll('#chat-badges img');
    for (let i = 0; i < badgeImgs.length; i++) {
      const bSrc = badgeImgs[i].getAttribute('src') || badgeImgs[i].currentSrc || '';
      if (isSafeHttpsUrl(bSrc)) badgeUrls.push(bSrc);
    }

    const amountEl = el.querySelector('#purchase-amount, #purchase-amount-chip');
    const amount = amountEl ? (amountEl.textContent || '').trim() : '';

    let bgColor = '';
    let textColor = '';
    if (kind === 'paid' || kind === 'sticker') {
      try {
        const card = el.querySelector('#card') || el;
        const view = el.ownerDocument && el.ownerDocument.defaultView;
        if (view) {
          const cs = view.getComputedStyle(card);
          const candidate =
            (cs.getPropertyValue('--yt-live-chat-paid-message-primary-color') || '').trim() ||
            (cs.getPropertyValue('--yt-live-chat-paid-sticker-background-color') || '').trim() ||
            (cs.backgroundColor || '').trim();
          if (isSafeCssColor(candidate) && candidate !== 'rgba(0, 0, 0, 0)') {
            bgColor = candidate;
          }
          const txtCandidate =
            (cs.getPropertyValue('--yt-live-chat-paid-message-color') || '').trim() ||
            (cs.getPropertyValue('--yt-live-chat-paid-sticker-author-name-color') || '').trim() ||
            (cs.color || '').trim();
          if (isSafeCssColor(txtCandidate)) {
            textColor = txtCandidate;
          }
        }
      } catch (_) {}
    }

    const msgEl =
      el.querySelector('#message') ||
      (kind === 'membership' ? el.querySelector('#header-subtext, #header-primary-text') : null);
    const parts = extractChatPartsFromMessageEl(msgEl);

    let stickerUrl = '';
    if (kind === 'sticker') {
      const stickerImg = el.querySelector('#sticker img');
      const sRaw = stickerImg ? stickerImg.getAttribute('src') || stickerImg.currentSrc || '' : '';
      if (isSafeHttpsUrl(sRaw)) stickerUrl = sRaw;
    }

    const timestampEl = el.querySelector('#timestamp');
    const timestamp = timestampEl ? (timestampEl.textContent || '').trim() : '';

    if (!author && parts.length === 0 && !amount && !stickerUrl) return null;

    const rawId = el.getAttribute('id') || '';
    const fallbackKey = `${kind}|${timestamp}|${author}|${amount}|${parts.map((p) => (p.t === 'text' ? p.v : p.alt || p.src)).join('')}`;
    const id = rawId || fallbackKey;

    return {
      id,
      kind,
      author,
      authorType,
      avatarUrl,
      badgeUrls,
      amount,
      bgColor,
      textColor,
      parts,
      stickerUrl,
      timestamp
    };
  }

  function tryExpandYoutubeChatIfCollapsed() {
    if (ytChatExpandAttemptedUrl === location.href) return false;
    const frameHost = document.querySelector('ytd-live-chat-frame');
    if (!frameHost) return false;
    const isCollapsed =
      frameHost.hasAttribute('collapsed') ||
      !frameHost.querySelector('iframe#chatframe');
    if (!isCollapsed) return false;
    const toggleBtn = frameHost.querySelector('#show-hide-button button, #show-hide-button yt-button-shape button');
    if (toggleBtn && isElementVisible(toggleBtn)) {
      ytChatExpandAttemptedUrl = location.href;
      try {
        toggleBtn.click();
        return true;
      } catch (_) {}
    }
    return false;
  }

  function inspectYoutubeChatInputState(chatDoc, chatFrame) {
    try {
      const frameSrc = (chatFrame && (chatFrame.getAttribute('src') || chatFrame.src)) || '';
      if (
        frameSrc.includes('live_chat_replay') ||
        (chatDoc && chatDoc.querySelector('yt-live-chat-replay-panel-renderer'))
      ) {
        return {
          canSend: false,
          sendHint: 'アーカイブ（チャットリプレイ）では入力できません'
        };
      }
      if (!chatDoc) {
        return {
          canSend: false,
          sendHint: 'YouTubeライブチャットを読み込み中...'
        };
      }
      const inputEl = chatDoc.querySelector('yt-live-chat-text-input-field-renderer #input[contenteditable]');
      if (inputEl) {
        const panel = inputEl.closest('yt-live-chat-message-input-renderer');
        const panelStyle =
          panel && chatDoc.defaultView ? chatDoc.defaultView.getComputedStyle(panel) : null;
        if (!panelStyle || (panelStyle.display !== 'none' && panelStyle.visibility !== 'hidden')) {
          return { canSend: true, sendHint: '' };
        }
      }
      const restrictedEl = chatDoc.querySelector(
        'yt-live-chat-restricted-participation-renderer #message, yt-live-chat-restricted-participation-renderer'
      );
      if (restrictedEl) {
        const reason = (restrictedEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
        return {
          canSend: false,
          sendHint: reason || '現在チャットへの参加が制限されています'
        };
      }
    } catch (_) {}
    return {
      canSend: false,
      sendHint: 'YouTubeにログインしているか、チャット入力が有効か確認してください'
    };
  }

  function submitYoutubeChatMessage(text, sendResponse) {
    const cleanText = typeof text === 'string' ? text.replace(/\r?\n/g, ' ').trim() : '';
    if (!cleanText) {
      sendResponse({ ok: false, error: 'メッセージを入力してください。' });
      return;
    }
    const chatFrame =
      document.querySelector('iframe#chatframe') ||
      document.querySelector('ytd-live-chat-frame iframe');
    let chatDoc = null;
    try {
      chatDoc = chatFrame ? chatFrame.contentDocument : null;
    } catch (_) {
      chatDoc = null;
    }
    const inputState = inspectYoutubeChatInputState(chatDoc, chatFrame);
    const inputEl = chatDoc
      ? chatDoc.querySelector('yt-live-chat-text-input-field-renderer #input[contenteditable]')
      : null;

    if (!inputState.canSend || !inputEl) {
      sendResponse({
        ok: false,
        error: inputState.sendHint || '現在YouTube側でチャット入力欄が見つかりません。'
      });
      return;
    }

    try {
      const view = chatDoc.defaultView || window;
      inputEl.focus();
      inputEl.textContent = cleanText;
      try {
        const sel = view.getSelection && view.getSelection();
        if (sel && chatDoc.createRange) {
          const range = chatDoc.createRange();
          range.selectNodeContents(inputEl);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch (_) {}

      try {
        inputEl.dispatchEvent(
          new view.InputEvent('input', {
            bubbles: true,
            composed: true,
            inputType: 'insertText',
            data: cleanText
          })
        );
      } catch (_) {
        inputEl.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }));
      }
      inputEl.dispatchEvent(new view.Event('change', { bubbles: true }));

      setTimeout(() => {
        try {
          const sendBtn = chatDoc.querySelector(
            'yt-live-chat-message-input-renderer #send-button button, #send-button yt-button-shape button, #send-button button'
          );
          const isBtnDisabled =
            !sendBtn ||
            sendBtn.disabled ||
            sendBtn.getAttribute('aria-disabled') === 'true';

          if (!isBtnDisabled) {
            sendBtn.click();
          } else {
            inputEl.dispatchEvent(
              new view.KeyboardEvent('keydown', {
                key: 'Enter',
                code: 'Enter',
                keyCode: 13,
                which: 13,
                bubbles: true,
                cancelable: true
              })
            );
          }

          setTimeout(() => {
            try {
              const remaining = (inputEl.textContent || '').trim();
              if (!remaining) {
                sendResponse({ ok: true });
                return;
              }
              const errEl = chatDoc.querySelector(
                'yt-live-chat-message-input-renderer #message-error, yt-live-chat-error-message-renderer'
              );
              const errTxt = errEl ? (errEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
              if (errTxt) {
                sendResponse({ ok: false, error: errTxt.slice(0, 80) });
                return;
              }
              // Second fallback: Enter key inside input field
              inputEl.dispatchEvent(
                new view.KeyboardEvent('keydown', {
                  key: 'Enter',
                  code: 'Enter',
                  keyCode: 13,
                  which: 13,
                  bubbles: true,
                  cancelable: true
                })
              );
              setTimeout(() => {
                const stillRemaining = (inputEl.textContent || '').trim();
                if (!stillRemaining) {
                  sendResponse({ ok: true });
                } else {
                  sendResponse({
                    ok: false,
                    error: '送信できませんでした（低速モード中または文字数制限を確認してください）'
                  });
                }
              }, 160);
            } catch (_) {
              sendResponse({ ok: false, error: '送信後の状態確認に失敗しました。' });
            }
          }, 220);
        } catch (_) {
          sendResponse({ ok: false, error: '送信ボタンの操作に失敗しました。' });
        }
      }, 45);
    } catch (_) {
      sendResponse({ ok: false, error: 'チャット欄への入力に失敗しました。' });
    }
  }

  function stopYoutubeChatObserver() {
    if (ytChatObserver) {
      try {
        ytChatObserver.disconnect();
      } catch (_) {}
      ytChatObserver = null;
    }
    if (ytChatFlushTimer) {
      clearTimeout(ytChatFlushTimer);
      ytChatFlushTimer = null;
    }
    ytChatObservedItemsEl = null;
    ytChatObservedDoc = null;
    ytChatPendingNodes = [];
    ytChatPendingReset = false;
    ytChatSentIds.clear();
    ytChatLastSentStatus = '';
    ytChatLastInputStateKey = '';
  }

  function flushYoutubeChatBatch() {
    ytChatFlushTimer = null;
    if (!currentSession || !currentSession.chatOverlayActive || myRole !== 'streamer') {
      ytChatPendingNodes = [];
      ytChatPendingReset = false;
      return;
    }
    const doReset = ytChatPendingReset;
    ytChatPendingReset = false;
    if (doReset) {
      ytChatSentIds.clear();
    }

    const nodesToProcess = ytChatPendingNodes.splice(0, 80);
    const batch = [];
    for (let i = 0; i < nodesToProcess.length; i++) {
      const node = nodesToProcess[i];
      if (!node || !node.isConnected) continue;
      const parsed = extractChatMessageFromRenderer(node);
      if (!parsed || !parsed.id || ytChatSentIds.has(parsed.id)) continue;
      ytChatSentIds.add(parsed.id);
      batch.push(parsed);
    }

    if (ytChatSentIds.size > 600) {
      const iter = ytChatSentIds.values();
      for (let i = 0; i < 150; i++) {
        const first = iter.next();
        if (first.done) break;
        ytChatSentIds.delete(first.value);
      }
    }

    if (batch.length > 0 || doReset) {
      ytChatLastSentStatus = batch.length > 0 ? 'ok' : 'waiting';
      const chatFrame =
        document.querySelector('iframe#chatframe') ||
        document.querySelector('ytd-live-chat-frame iframe');
      const inputState = inspectYoutubeChatInputState(ytChatObservedDoc, chatFrame);
      ytChatLastInputStateKey = `${inputState.canSend}:${inputState.sendHint}`;
      safeSendMessage({
        type: 'chatOverlay:messages',
        messages: batch,
        reset: doReset,
        status: batch.length > 0 ? 'ok' : 'waiting',
        statusText: batch.length > 0 ? '' : 'コメントを待機しています...',
        canSend: inputState.canSend,
        sendHint: inputState.sendHint
      });
    }

    if (ytChatPendingNodes.length > 0) {
      ytChatFlushTimer = setTimeout(flushYoutubeChatBatch, 100);
    }
  }

  function enqueueYoutubeChatNode(node) {
    if (!node || node.nodeType !== 1) return;
    ytChatPendingNodes.push(node);
    if (!ytChatFlushTimer) {
      // Wait 110ms so YouTube's Polymer renderer finishes populating avatar/emoji src & computed colors
      ytChatFlushTimer = setTimeout(flushYoutubeChatBatch, 110);
    }
  }

  function sendYoutubeChatStatus(status, statusText, inputState = null) {
    const key = `${status}:${statusText}:${inputState ? `${inputState.canSend}:${inputState.sendHint}` : ''}`;
    if (ytChatLastSentStatus === key) return;
    ytChatLastSentStatus = key;
    const payload = {
      type: 'chatOverlay:messages',
      messages: [],
      reset: false,
      status,
      statusText
    };
    if (inputState) {
      payload.canSend = inputState.canSend;
      payload.sendHint = inputState.sendHint;
    }
    safeSendMessage(payload);
  }

  function ensureYoutubeChatObserver(forceSnapshot = false) {
    if (!currentSession || !currentSession.extensionEnabled || !currentSession.chatOverlayActive) {
      stopYoutubeChatObserver();
      return;
    }
    if (myRole !== 'streamer') {
      stopYoutubeChatObserver();
      return;
    }
    if (detectPlatform() !== 'youtube') {
      sendYoutubeChatStatus('unavailable', 'YouTubeの配信タブが設定されている場合のみコメントを表示できます。', {
        canSend: false,
        sendHint: 'YouTubeの配信タブでのみ送信できます'
      });
      return;
    }

    const chatFrame =
      document.querySelector('iframe#chatframe') ||
      document.querySelector('ytd-live-chat-frame iframe');

    // Fast path: already observing a live connected #items container and no forced snapshot requested
    if (!forceSnapshot && ytChatObserver && ytChatObservedItemsEl && ytChatObservedItemsEl.isConnected) {
      const curState = inspectYoutubeChatInputState(ytChatObservedDoc, chatFrame);
      const stateKey = `${curState.canSend}:${curState.sendHint}`;
      if (stateKey !== ytChatLastInputStateKey) {
        ytChatLastInputStateKey = stateKey;
        safeSendMessage({
          type: 'chatOverlay:messages',
          messages: [],
          reset: false,
          status: 'ok',
          statusText: '',
          canSend: curState.canSend,
          sendHint: curState.sendHint
        });
      }
      return;
    }

    if (!chatFrame) {
      const expanded = tryExpandYoutubeChatIfCollapsed();
      if (expanded) {
        sendYoutubeChatStatus('loading', 'YouTubeのチャット欄を開いています...', {
          canSend: false,
          sendHint: 'YouTubeのチャット欄を開いています...'
        });
      } else {
        sendYoutubeChatStatus(
          'unavailable',
          'YouTubeのライブチャットが見つかりません。\n（ライブ配信／チャットリプレイ対応動画でチャット欄が開いているか確認してください）',
          { canSend: false, sendHint: 'チャット欄が開いていません' }
        );
      }
      return;
    }

    let chatDoc = null;
    try {
      chatDoc = chatFrame.contentDocument;
    } catch (_) {
      chatDoc = null;
    }
    if (!chatDoc) {
      sendYoutubeChatStatus('loading', 'YouTubeライブチャットを読み込み中...', {
        canSend: false,
        sendHint: 'チャットを読み込み中...'
      });
      return;
    }

    const itemsEl = chatDoc.querySelector('yt-live-chat-item-list-renderer #items');
    if (!itemsEl) {
      const frameHost = document.querySelector('ytd-live-chat-frame');
      if (frameHost && frameHost.hasAttribute('collapsed')) {
        tryExpandYoutubeChatIfCollapsed();
      }
      sendYoutubeChatStatus('loading', 'YouTubeライブチャットの準備を待っています...', {
        canSend: false,
        sendHint: 'チャットの準備を待っています...'
      });
      return;
    }

    const targetChanged = itemsEl !== ytChatObservedItemsEl || chatDoc !== ytChatObservedDoc;
    if (targetChanged) {
      if (ytChatObserver) {
        try {
          ytChatObserver.disconnect();
        } catch (_) {}
      }
      ytChatObservedItemsEl = itemsEl;
      ytChatObservedDoc = chatDoc;
      ytChatSentIds.clear();
      ytChatPendingNodes = [];
      ytChatPendingReset = false;

      ytChatObserver = new MutationObserver((mutations) => {
        let removedCount = 0;
        for (let i = 0; i < mutations.length; i++) {
          const removed = mutations[i].removedNodes;
          if (removed && removed.length) removedCount += removed.length;
        }
        // Detect archive replay seek/rewind where YouTube clears and rebuilds #items in-place
        if (removedCount >= 5 || itemsEl.children.length === 0) {
          ytChatPendingReset = true;
          ytChatPendingNodes = [];
          const fresh = itemsEl.querySelectorAll(CHAT_RENDERER_SELECTOR);
          const start = Math.max(0, fresh.length - 40);
          for (let k = start; k < fresh.length; k++) {
            ytChatPendingNodes.push(fresh[k]);
          }
          if (!ytChatFlushTimer) {
            ytChatFlushTimer = setTimeout(flushYoutubeChatBatch, 140);
          }
          return;
        }

        for (let i = 0; i < mutations.length; i++) {
          const added = mutations[i].addedNodes;
          for (let j = 0; j < added.length; j++) {
            const node = added[j];
            if (!node || node.nodeType !== 1) continue;
            if (node.matches && node.matches(CHAT_RENDERER_SELECTOR)) {
              enqueueYoutubeChatNode(node);
            } else if (node.querySelectorAll) {
              const nested = node.querySelectorAll(CHAT_RENDERER_SELECTOR);
              for (let k = 0; k < nested.length; k++) {
                enqueueYoutubeChatNode(nested[k]);
              }
            }
          }
        }
      });
      ytChatObserver.observe(itemsEl, { childList: true });
    }

    if (targetChanged || forceSnapshot) {
      const allRenderers = itemsEl.querySelectorAll(CHAT_RENDERER_SELECTOR);
      const startIdx = Math.max(0, allRenderers.length - 40);
      const snapshot = [];
      ytChatSentIds.clear();
      for (let i = startIdx; i < allRenderers.length; i++) {
        const parsed = extractChatMessageFromRenderer(allRenderers[i]);
        if (parsed && !ytChatSentIds.has(parsed.id)) {
          ytChatSentIds.add(parsed.id);
          snapshot.push(parsed);
        }
      }
      const inputState = inspectYoutubeChatInputState(chatDoc, chatFrame);
      ytChatLastInputStateKey = `${inputState.canSend}:${inputState.sendHint}`;
      ytChatLastSentStatus = snapshot.length > 0 ? 'ok' : 'waiting';
      safeSendMessage({
        type: 'chatOverlay:messages',
        messages: snapshot,
        reset: true,
        status: snapshot.length > 0 ? 'ok' : 'waiting',
        statusText: snapshot.length > 0 ? '' : 'コメントを待機しています...',
        canSend: inputState.canSend,
        sendHint: inputState.sendHint
      });
    }
  }

  function tickYoutubeChatObserverIfStreamer() {
    if (!currentSession || !currentSession.extensionEnabled || !currentSession.chatOverlayActive) return;
    if (myRole !== 'streamer') return;
    const now = Date.now();
    if (now - ytChatLastHealthCheckMs < 1000) return;
    ytChatLastHealthCheckMs = now;
    ensureYoutubeChatObserver(false);
  }

  function createChatMessageElement(msg) {
    const item = document.createElement('div');
    const isPaid = msg.kind === 'paid' || msg.kind === 'sticker';
    const isMember = msg.kind === 'membership';
    item.className = isPaid
      ? 'wps-chat-item wps-chat-item-paid'
      : isMember
        ? 'wps-chat-item wps-chat-item-membership'
        : 'wps-chat-item';
    if (isPaid && isSafeCssColor(msg.bgColor)) {
      item.style.background = msg.bgColor;
    }
    if (isPaid && isSafeCssColor(msg.textColor)) {
      item.style.color = msg.textColor;
    }

    const buildAvatar = () => {
      if (!isSafeHttpsUrl(msg.avatarUrl)) return null;
      const img = document.createElement('img');
      img.className = 'wps-chat-avatar';
      img.src = msg.avatarUrl;
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      return img;
    };

    const buildAuthorSpan = () => {
      const span = document.createElement('span');
      span.className = 'wps-chat-author';
      if (msg.authorType === 'owner') span.classList.add('is-owner');
      else if (msg.authorType === 'moderator') span.classList.add('is-moderator');
      else if (msg.authorType === 'member') span.classList.add('is-member');
      span.textContent = msg.author || '';
      return span;
    };

    const buildBadgesSpan = () => {
      if (!Array.isArray(msg.badgeUrls) || msg.badgeUrls.length === 0) return null;
      const wrap = document.createElement('span');
      wrap.className = 'wps-chat-badges';
      for (let i = 0; i < msg.badgeUrls.length; i++) {
        if (!isSafeHttpsUrl(msg.badgeUrls[i])) continue;
        const b = document.createElement('img');
        b.className = 'wps-chat-badge';
        b.src = msg.badgeUrls[i];
        b.alt = '';
        b.loading = 'lazy';
        b.referrerPolicy = 'no-referrer';
        wrap.appendChild(b);
      }
      return wrap.childNodes.length > 0 ? wrap : null;
    };

    const buildMessageSpan = () => {
      const msgSpan = document.createElement('span');
      msgSpan.className = 'wps-chat-msg';
      const parts = Array.isArray(msg.parts) ? msg.parts : [];
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (!p) continue;
        if (p.t === 'img' && isSafeHttpsUrl(p.src)) {
          const em = document.createElement('img');
          em.className = 'wps-chat-emoji';
          em.src = p.src;
          em.alt = p.alt || '';
          em.title = p.alt || '';
          em.loading = 'lazy';
          em.referrerPolicy = 'no-referrer';
          msgSpan.appendChild(em);
        } else if (p.t === 'text' && p.v) {
          msgSpan.appendChild(document.createTextNode(p.v));
        }
      }
      return msgSpan;
    };

    if (isPaid || isMember) {
      const head = document.createElement('div');
      head.className = 'wps-chat-paid-head';
      const av = buildAvatar();
      if (av) head.appendChild(av);
      head.appendChild(buildAuthorSpan());
      const badges = buildBadgesSpan();
      if (badges) head.appendChild(badges);
      if (msg.amount) {
        const amt = document.createElement('span');
        amt.className = 'wps-chat-paid-amount';
        amt.textContent = msg.amount;
        head.appendChild(amt);
      }
      item.appendChild(head);
      const bodyMsg = buildMessageSpan();
      if (bodyMsg.childNodes.length > 0) {
        item.appendChild(bodyMsg);
      }
      if (msg.kind === 'sticker' && isSafeHttpsUrl(msg.stickerUrl)) {
        const st = document.createElement('img');
        st.className = 'wps-chat-sticker';
        st.src = msg.stickerUrl;
        st.alt = 'Sticker';
        st.loading = 'lazy';
        st.referrerPolicy = 'no-referrer';
        item.appendChild(st);
      }
      return item;
    }

    const av = buildAvatar();
    if (av) item.appendChild(av);
    const content = document.createElement('div');
    content.className = 'wps-chat-content';
    content.appendChild(buildAuthorSpan());
    const badges = buildBadgesSpan();
    if (badges) content.appendChild(badges);
    content.appendChild(buildMessageSpan());
    item.appendChild(content);
    return item;
  }

  function updateChatOverlayInputAvailability(canSend, sendHint) {
    const input = ui['wps-chat-input'];
    const btn = ui['wps-btn-chat-send'];
    if (!input || !btn) return;
    if (canSend) {
      input.disabled = false;
      btn.disabled = false;
      input.placeholder = 'ライブチャットを入力... (Enterで送信)';
    } else {
      input.disabled = true;
      btn.disabled = true;
      input.placeholder = sendHint || '現在チャット入力できません';
    }
  }

  function showChatSendFeedback(text, isError = false) {
    const fb = ui['wps-chat-input-feedback'];
    if (!fb) return;
    if (chatSendFeedbackTimer) {
      clearTimeout(chatSendFeedbackTimer);
      chatSendFeedbackTimer = null;
    }
    if (!text) {
      fb.textContent = '';
      fb.classList.add('wps-hidden');
      fb.classList.remove('is-error', 'is-ok');
      return;
    }
    fb.textContent = text;
    fb.classList.remove('wps-hidden');
    fb.classList.toggle('is-error', Boolean(isError));
    fb.classList.toggle('is-ok', !isError);
    chatSendFeedbackTimer = setTimeout(() => {
      chatSendFeedbackTimer = null;
      fb.classList.add('wps-hidden');
      fb.textContent = '';
    }, isError ? 4000 : 2000);
  }

  function renderIncomingChatOverlay(payload) {
    if (myRole !== 'content' || !ui['wps-chat-overlay-list']) return;
    if (typeof payload.canSend === 'boolean') {
      updateChatOverlayInputAvailability(payload.canSend, payload.sendHint || '');
    }
    const list = ui['wps-chat-overlay-list'];
    const wasNearBottom =
      chatOverlayAutoScroll || list.scrollHeight - list.scrollTop - list.clientHeight < 48;

    if (payload.reset) {
      list.textContent = '';
      chatOverlayRenderedIds.clear();
    }

    if (payload.status && payload.status !== 'ok' && payload.statusText) {
      if (payload.status === 'unavailable' || list.querySelectorAll('.wps-chat-item').length === 0) {
        list.textContent = '';
        chatOverlayRenderedIds.clear();
        const st = document.createElement('div');
        st.className = 'wps-chat-status';
        st.style.whiteSpace = 'pre-line';
        st.textContent = payload.statusText;
        list.appendChild(st);
      }
      return;
    }

    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    if (messages.length > 0) {
      const existingStatus = list.querySelector('.wps-chat-status');
      if (existingStatus) existingStatus.remove();
      const frag = document.createDocumentFragment();
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (!m || !m.id || chatOverlayRenderedIds.has(m.id)) continue;
        chatOverlayRenderedIds.add(m.id);
        frag.appendChild(createChatMessageElement(m));
      }
      if (frag.childNodes.length > 0) {
        list.appendChild(frag);
      }
      // Trim old items to keep DOM fast (max 150)
      while (list.children.length > 150) {
        list.removeChild(list.firstElementChild);
      }
      if (chatOverlayRenderedIds.size > 400) {
        const iter = chatOverlayRenderedIds.values();
        for (let i = 0; i < 150; i++) {
          const first = iter.next();
          if (first.done) break;
          chatOverlayRenderedIds.delete(first.value);
        }
      }
    }

    if (wasNearBottom) {
      list.scrollTop = list.scrollHeight;
      chatOverlayAutoScroll = true;
      if (ui['wps-chat-jump-bottom']) ui['wps-chat-jump-bottom'].classList.add('wps-hidden');
    } else if (messages.length > 0 && ui['wps-chat-jump-bottom']) {
      ui['wps-chat-jump-bottom'].classList.remove('wps-hidden');
    }
  }

  // ================= Event Bindings =================
  function bindHudEvents() {
    // Instant Custom Hover Tooltip (converts title attributes into crisp floating explanations)
    const tooltipEl = ui['wps-tooltip'];
    document.querySelectorAll('#wps-root-container [title]').forEach((el) => {
      const tipText = el.getAttribute('title');
      if (!tipText) return;
      el.setAttribute('data-tip', tipText);
      el.removeAttribute('title');

      el.addEventListener('mouseenter', () => {
        if (!tooltipEl) return;
        tooltipEl.textContent = el.getAttribute('data-tip');
        tooltipEl.classList.remove('wps-hidden');
        const r = el.getBoundingClientRect();
        const tipW = tooltipEl.offsetWidth || 260;
        const tipH = tooltipEl.offsetHeight || 50;
        let left = r.left;
        if (left + tipW > window.innerWidth - 10) {
          left = Math.max(8, window.innerWidth - tipW - 10);
        }
        let top = r.bottom + 8;
        if (top + tipH > window.innerHeight - 10) {
          top = Math.max(8, r.top - tipH - 8);
        }
        tooltipEl.style.left = `${Math.round(left)}px`;
        tooltipEl.style.top = `${Math.round(top)}px`;
      });

      el.addEventListener('mouseleave', () => {
        if (tooltipEl) tooltipEl.classList.add('wps-hidden');
      });
    });

    // Mode Switchers (Compact-H / Compact-V / Full)
    ui['wps-to-v-from-h'].addEventListener('click', () => setPanelMode('compact-v'));
    ui['wps-to-full-from-h'].addEventListener('click', () => setPanelMode('full'));
    ui['wps-to-h-from-v'].addEventListener('click', () => setPanelMode('compact-h'));
    ui['wps-to-full-from-v'].addEventListener('click', () => setPanelMode('full'));
    ui['wps-to-h-from-full'].addEventListener('click', () => setPanelMode('compact-h'));
    ui['wps-to-v-from-full'].addEventListener('click', () => setPanelMode('compact-v'));

    // Power OFF button
    ui['wps-btn-power-off'].addEventListener('click', () => {
      stopOcrZeroWaitPolling();
      safeSendMessage({ type: 'extension:setEnabled', enabled: false });
    });

    // Dragging the Dock from any .wps-drag-trigger
    let dockDragging = false;
    let dockOffX = 0;
    let dockOffY = 0;
    document.querySelectorAll('#wps-root-container .wps-drag-trigger').forEach((handle) => {
      handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        dockDragging = true;
        const r = ui['wps-dock'].getBoundingClientRect();
        dockOffX = e.clientX - r.left;
        dockOffY = e.clientY - r.top;
        ui['wps-dock'].style.transform = 'none';
        ui['wps-dock'].style.bottom = 'auto';
        ui['wps-dock'].style.right = 'auto';
        ui['wps-dock'].style.left = `${r.left}px`;
        ui['wps-dock'].style.top = `${r.top}px`;
      });
    });
    window.addEventListener('mousemove', (e) => {
      if (!dockDragging) return;
      const nx = Math.max(0, Math.min(window.innerWidth - 60, e.clientX - dockOffX));
      const ny = Math.max(0, Math.min(window.innerHeight - 36, e.clientY - dockOffY));
      ui['wps-dock'].style.left = `${nx}px`;
      ui['wps-dock'].style.top = `${ny}px`;
    });
    window.addEventListener('mouseup', () => {
      dockDragging = false;
    });

    // Minimize / Expand
    document.querySelectorAll('#wps-root-container .wps-act-minimize').forEach((btn) => {
      btn.addEventListener('click', () => {
        isDockMinimized = true;
        ui['wps-dock'].classList.add('wps-hidden');
        ui['wps-mini-pill'].classList.remove('wps-hidden');
      });
    });

    ui['wps-mini-pill'].addEventListener('click', () => {
      isDockMinimized = false;
      ui['wps-mini-pill'].classList.add('wps-hidden');
      ui['wps-dock'].classList.remove('wps-hidden');
    });

    // d-anime Store Popup Window Role Confirmation Prompt
    if (ui['wps-btn-danime-accept']) {
      ui['wps-btn-danime-accept'].addEventListener('click', () => {
        danimePromptDismissed = true;
        if (ui['wps-danime-prompt']) ui['wps-danime-prompt'].classList.add('wps-hidden');
        isDockMinimized = false;
        setLocalRole('content');
        safeSendMessage(
          { type: 'tab:assignRole', role: 'content', initialState: gatherLocalVideoState() },
          (res) => {
            if (res && res.session) updateHudFromSession(res.session);
          }
        );
      });
    }

    if (ui['wps-btn-danime-decline']) {
      ui['wps-btn-danime-decline'].addEventListener('click', () => {
        danimePromptDismissed = true;
        isDockMinimized = true;
        if (ui['wps-danime-prompt']) ui['wps-danime-prompt'].classList.add('wps-hidden');
        if (currentSession) updateHudFromSession(currentSession);
      });
    }

    // Role Assignment
    ui['wps-btn-role-streamer'].addEventListener('click', () => {
      if (promptFileProtocolSwitchIfNeeded()) return;
      setLocalRole('streamer');
      safeSendMessage(
        { type: 'tab:assignRole', role: 'streamer', initialState: gatherLocalVideoState() },
        (res) => {
          if (res && res.session) updateHudFromSession(res.session);
        }
      );
    });

    ui['wps-btn-role-content'].addEventListener('click', () => {
      setLocalRole('content');
      safeSendMessage(
        { type: 'tab:assignRole', role: 'content', initialState: gatherLocalVideoState() },
        (res) => {
          if (res && res.session) updateHudFromSession(res.session);
        }
      );
    });


    // Transport (Play/Pause & Seek across all 3 views)
    document.querySelectorAll('#wps-root-container .wps-act-play-pause').forEach((btn) => {
      btn.addEventListener('click', () => {
        safeSendMessage({ type: 'master:playPause' });
      });
    });

    document.querySelectorAll('#wps-root-container .wps-act-seek').forEach((btn) => {
      btn.addEventListener('click', () => {
        const delta = parseFloat(btn.getAttribute('data-seek'));
        safeSendMessage({ type: 'master:seekRelative', delta });
      });
    });

    // Sync Lock
    ui['wps-btn-sync-lock'].addEventListener('click', () => {
      safeSendMessage({ type: 'master:toggleSyncLock' }, (res) => {
        if (res && res.session) updateHudFromSession(res.session);
      });
    });

    ui['wps-btn-lock-now'].addEventListener('click', () => {
      safeSendMessage({ type: 'master:lockCurrentOffset' }, (res) => {
        if (res && res.session) updateHudFromSession(res.session);
      });
    });

    // 1-Click Resync to Locked Offset (without needing to re-run OCR)
    document.querySelectorAll('#wps-root-container .wps-act-resync-offset').forEach((btn) => {
      btn.addEventListener('click', () => {
        stopOcrZeroWaitPolling();
        safeSendMessage({ type: 'master:resyncToLockedOffset' }, (res) => {
          if (res && res.session) updateHudFromSession(res.session);
        });
      });
    });

    // Fine Nudge (±0.2s / ±1.0s across all 3 views)
    document.querySelectorAll('#wps-root-container .wps-nudge-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const delta = parseFloat(btn.getAttribute('data-delta'));
        const method = ui['wps-nudge-method'] ? ui['wps-nudge-method'].value : 'smooth';
        safeSendMessage({ type: 'master:nudge', delta, method }, (res) => {
          if (res && res.session) updateHudFromSession(res.session);
        });
      });
    });

    // Click-to-edit Direct Nudge Input (+28:30, -10:30, 10.5, 00:01:30.5) across all 3 views
    document.querySelectorAll('#wps-root-container .wps-nudge-readout').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        if (el.dataset.editing === '1') return;
        if (ui['wps-tooltip']) ui['wps-tooltip'].classList.add('wps-hidden');

        el.dataset.editing = '1';
        const curNudge = (currentSession && typeof currentSession.cumulativeNudge === 'number')
          ? currentSession.cumulativeNudge
          : 0;
        const formattedCur =
          window.WatchPartyOCR && typeof window.WatchPartyOCR.formatNudgeReadout === 'function'
            ? window.WatchPartyOCR.formatNudgeReadout(curNudge)
            : `${curNudge >= 0 ? '+' : ''}${curNudge.toFixed(1)}s`;

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'wps-nudge-inline-input';
        input.placeholder = '+28:30 / 10.5';
        input.value = Math.abs(curNudge) < 0.005 ? '' : formattedCur.replace(/s$/, '');
        if (el.closest('#wps-view-compact-v')) {
          input.style.width = '100%';
        }

        el.textContent = '';
        el.appendChild(input);
        input.focus();
        input.select();

        let finished = false;
        const finishEdit = (shouldCommit, keepOpenOnError = false) => {
          if (finished) return;
          const raw = input.value.trim();
          if (shouldCommit && raw !== '') {
            const parsed =
              window.WatchPartyOCR && typeof window.WatchPartyOCR.parseSignedTimeInput === 'function'
                ? window.WatchPartyOCR.parseSignedTimeInput(raw)
                : null;
            if (parsed === null) {
              if (keepOpenOnError) {
                input.classList.add('wps-input-error');
                setOcrStatusFeedback('⚠形式: 10.5 / +28:30 / 1:02:03');
                setTimeout(() => input.classList.remove('wps-input-error'), 650);
                return;
              }
            } else {
              finished = true;
              el.dataset.editing = '0';
              const newText =
                window.WatchPartyOCR && typeof window.WatchPartyOCR.formatNudgeReadout === 'function'
                  ? window.WatchPartyOCR.formatNudgeReadout(parsed)
                  : `${parsed >= 0 ? '+' : ''}${parsed.toFixed(1)}s`;
              el.textContent = newText;
              const method = ui['wps-nudge-method'] ? ui['wps-nudge-method'].value : 'smooth';
              safeSendMessage({ type: 'master:setNudge', value: parsed, method }, (res) => {
                if (res && res.session) updateHudFromSession(res.session);
              });
              return;
            }
          }
          finished = true;
          el.dataset.editing = '0';
          el.textContent = formattedCur;
        };

        input.addEventListener('mousedown', (me) => me.stopPropagation());
        input.addEventListener('click', (ce) => ce.stopPropagation());
        input.addEventListener('keydown', (ke) => {
          ke.stopPropagation();
          if (ke.isComposing || ke.keyCode === 229) return;
          if (ke.code === 'Enter' || ke.key === 'Enter') {
            ke.preventDefault();
            finishEdit(true, true);
          } else if (ke.code === 'Escape' || ke.key === 'Escape') {
            ke.preventDefault();
            finishEdit(false, false);
          }
        });
        input.addEventListener('keyup', (ke) => ke.stopPropagation());
        input.addEventListener('keypress', (ke) => ke.stopPropagation());
        input.addEventListener('blur', () => {
          finishEdit(true, false);
        });
      });
    });

    // Full-Monitor Side-by-Side Layout
    document.querySelectorAll('#wps-root-container .wps-act-side-by-side').forEach((btn) => {
      btn.addEventListener('click', () => {
        const screenBounds = {
          availLeft: window.screen.availLeft || 0,
          availTop: window.screen.availTop || 0,
          availWidth: window.screen.availWidth || 1920,
          availHeight: window.screen.availHeight || 1040
        };
        safeSendMessage({ type: 'layout:sideBySide', ratio: 0.45, screenBounds }, (res) => {
          if (res && !res.ok && res.error) alert(res.error);
        });
      });
    });

    // PiP & Live Stream Translucent Overlay
    if (ui['wps-pip-relay-video']) {
      ui['wps-pip-relay-video'].addEventListener('leavepictureinpicture', () => {
        safeSendMessage({ type: 'layout:togglePipOverlay', mode: 'pip-relay', active: false });
      });
    }

    document.querySelectorAll('#wps-root-container .wps-act-pip').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (myRole === 'content') {
          // 1. Prefer Document Picture-in-Picture (reliable on any site, opens right on Content's display!)
          if (window.documentPictureInPicture && typeof window.documentPictureInPicture.requestWindow === 'function') {
            if (docPipWindow && !docPipWindow.closed) {
              docPipWindow.close();
              docPipWindow = null;
              docPipCanvas = null;
              safeSendMessage({ type: 'layout:togglePipOverlay', mode: 'pip-relay', active: false });
              return;
            }
            try {
              const pipWin = await window.documentPictureInPicture.requestWindow({
                width: 420,
                height: 236
              });
              docPipWindow = pipWin;
              pipWin.document.body.style.margin = '0';
              pipWin.document.body.style.background = '#05070b';
              pipWin.document.body.style.overflow = 'hidden';
              pipWin.document.title = '🎙 配信 PiP';
              const c = pipWin.document.createElement('canvas');
              c.width = 420;
              c.height = 236;
              c.style.width = '100vw';
              c.style.height = '100vh';
              c.style.objectFit = 'contain';
              c.style.display = 'block';
              const ctx = c.getContext('2d');
              ctx.fillStyle = '#0d111a';
              ctx.fillRect(0, 0, 420, 236);
              ctx.fillStyle = '#b8cdf8';
              ctx.font = 'bold 15px sans-serif';
              ctx.textAlign = 'center';
              ctx.fillText('🎙 配信映像を受信中...', 210, 118);
              pipWin.document.body.appendChild(c);
              docPipCanvas = c;

              pipWin.addEventListener('pagehide', () => {
                docPipWindow = null;
                docPipCanvas = null;
                safeSendMessage({ type: 'layout:togglePipOverlay', mode: 'pip-relay', active: false });
              });

              safeSendMessage({ type: 'layout:togglePipOverlay', mode: 'pip-relay', active: true });
              return;
            } catch (err) {
              // Fall through to video PiP fallback if Document PiP fails
            }
          }

          // 2. Fallback: <video> Picture-in-Picture via relay stream
          if (ui['wps-pip-relay-video'] && ui['wps-pip-relay-video'].requestPictureInPicture) {
            const pv = ui['wps-pip-relay-video'];
            if (document.pictureInPictureElement === pv) {
              document.exitPictureInPicture().catch(() => {});
              safeSendMessage({ type: 'layout:togglePipOverlay', mode: 'pip-relay', active: false });
              return;
            }
            safeSendMessage({ type: 'layout:togglePipOverlay', mode: 'pip-relay', active: true });
            const openRelayPip = () => {
              pv.requestPictureInPicture().catch(() => {
                safeSendMessage({ type: 'layout:togglePipOverlay', mode: 'pip-relay', active: false });
                alert('PiPを開けませんでした。代わりに「❐ 重ね（透過オーバーレイ）」をご利用ください。');
              });
            };
            if (pv.readyState >= 1) {
              pv.play().catch(() => {});
              openRelayPip();
            } else {
              pv.play().then(openRelayPip).catch(() => {
                alert('PiPを開けませんでした。代わりに「❐ 重ね（透過オーバーレイ）」をご利用ください。');
              });
            }
          }
        } else if (myRole === 'streamer') {
          // Call requestPictureInPicture directly inside click handler to preserve User Activation!
          const video = getBestVideoElement();
          if (document.pictureInPictureElement) {
            document.exitPictureInPicture().catch(() => {});
          } else if (video && video.requestPictureInPicture) {
            video
              .requestPictureInPicture()
              .then(() => {
                safeSendMessage({ type: 'pip:entered' });
              })
              .catch(() => {});
          }
        } else {
          safeSendMessage({ type: 'layout:togglePipOverlay', mode: 'pip' });
        }
      });
    });

    document.querySelectorAll('#wps-root-container .wps-act-overlay').forEach((btn) => {
      btn.addEventListener('click', () => {
        safeSendMessage({ type: 'layout:togglePipOverlay', mode: 'inpage-overlay' }, (res) => {
          if (res && !res.ok && res.error) alert(res.error);
        });
      });
    });

    if (ui['wps-btn-open-local-player']) {
      ui['wps-btn-open-local-player'].addEventListener('click', () => {
        if (!isExtensionContextValid()) return;
        safeSendMessage({ type: 'tab:openLocalPlayer', newTab: true });
      });
    }

    if (ui['wps-btn-open-manual']) {
      ui['wps-btn-open-manual'].addEventListener('click', () => {
        if (!isExtensionContextValid()) return;
        safeSendMessage({ type: 'tab:openManual' });
      });
    }

    ui['wps-btn-overlay-crop'].addEventListener('click', () => {
      const nextCrop = !(currentSession && currentSession.overlayCropToOcr);
      safeSendMessage({ type: 'overlay:setCropMode', cropToOcr: nextCrop });
    });

    ui['wps-overlay-opacity'].addEventListener('input', (e) => {
      ui['wps-inpage-overlay'].style.opacity = e.target.value;
    });

    ui['wps-btn-close-overlay'].addEventListener('click', () => {
      ui['wps-inpage-overlay'].classList.add('wps-hidden');
      safeSendMessage({ type: 'layout:togglePipOverlay', mode: 'inpage-overlay', force: false });
    });

    // Bottom-right Comment Toggle Button inside Streamer Overlay
    if (ui['wps-btn-overlay-chat']) {
      ui['wps-btn-overlay-chat'].addEventListener('click', (e) => {
        e.stopPropagation();
        safeSendMessage({ type: 'chatOverlay:toggle' }, (res) => {
          if (res && !res.ok && res.error) {
            setOcrStatusFeedback(`⚠${res.error}`);
          } else if (res && res.session) {
            updateHudFromSession(res.session);
          }
        });
      });
    }

    // Independent Comment Overlay Controls (Opacity, Font Size, Close, Scroll)
    const saveChatOverlayPrefs = () => {
      safeStorageSet({
        wpsChatOverlayPrefs: {
          opacity: ui['wps-chat-opacity'] ? Number(ui['wps-chat-opacity'].value) : 0.88,
          fontSize: chatOverlayFontSize
        }
      });
    };

    safeStorageGet(['wpsChatOverlayPrefs'], (res) => {
      const prefs = res && res.wpsChatOverlayPrefs;
      if (!prefs) return;
      if (typeof prefs.opacity === 'number' && !Number.isNaN(prefs.opacity) && ui['wps-chat-overlay'] && ui['wps-chat-opacity']) {
        const op = Math.max(0.2, Math.min(1, prefs.opacity));
        ui['wps-chat-opacity'].value = String(op);
        ui['wps-chat-overlay'].style.opacity = String(op);
      }
      if (typeof prefs.fontSize === 'number' && !Number.isNaN(prefs.fontSize) && ui['wps-chat-overlay']) {
        chatOverlayFontSize = Math.max(11, Math.min(20, Math.round(prefs.fontSize)));
        ui['wps-chat-overlay'].style.fontSize = `${chatOverlayFontSize}px`;
      }
    });

    if (ui['wps-chat-opacity']) {
      ui['wps-chat-opacity'].addEventListener('input', (e) => {
        if (ui['wps-chat-overlay']) ui['wps-chat-overlay'].style.opacity = e.target.value;
        saveChatOverlayPrefs();
      });
    }

    if (ui['wps-btn-chat-font-dec']) {
      ui['wps-btn-chat-font-dec'].addEventListener('click', () => {
        chatOverlayFontSize = Math.max(11, chatOverlayFontSize - 1);
        if (ui['wps-chat-overlay']) ui['wps-chat-overlay'].style.fontSize = `${chatOverlayFontSize}px`;
        saveChatOverlayPrefs();
      });
    }

    if (ui['wps-btn-chat-font-inc']) {
      ui['wps-btn-chat-font-inc'].addEventListener('click', () => {
        chatOverlayFontSize = Math.min(20, chatOverlayFontSize + 1);
        if (ui['wps-chat-overlay']) ui['wps-chat-overlay'].style.fontSize = `${chatOverlayFontSize}px`;
        saveChatOverlayPrefs();
      });
    }

    if (ui['wps-btn-close-chat-overlay']) {
      ui['wps-btn-close-chat-overlay'].addEventListener('click', () => {
        if (ui['wps-chat-overlay']) ui['wps-chat-overlay'].classList.add('wps-hidden');
        safeSendMessage({ type: 'chatOverlay:toggle', force: false }, (res) => {
          if (res && res.session) updateHudFromSession(res.session);
        });
      });
    }

    if (ui['wps-chat-overlay-list']) {
      ui['wps-chat-overlay-list'].addEventListener('scroll', () => {
        const list = ui['wps-chat-overlay-list'];
        const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
        chatOverlayAutoScroll = nearBottom;
        if (nearBottom && ui['wps-chat-jump-bottom']) {
          ui['wps-chat-jump-bottom'].classList.add('wps-hidden');
        }
      });
    }

    if (ui['wps-chat-jump-bottom']) {
      ui['wps-chat-jump-bottom'].addEventListener('click', () => {
        if (ui['wps-chat-overlay-list']) {
          ui['wps-chat-overlay-list'].scrollTop = ui['wps-chat-overlay-list'].scrollHeight;
        }
        chatOverlayAutoScroll = true;
        ui['wps-chat-jump-bottom'].classList.add('wps-hidden');
      });
    }

    let isSendingChat = false;
    const submitChatFromOverlay = () => {
      const input = ui['wps-chat-input'];
      const btn = ui['wps-btn-chat-send'];
      if (!input || !btn || input.disabled || isSendingChat) return;
      const text = (input.value || '').replace(/\r?\n/g, ' ').trim();
      if (!text) {
        showChatSendFeedback('メッセージを入力してください', true);
        return;
      }
      isSendingChat = true;
      btn.disabled = true;
      safeSendMessage({ type: 'chatOverlay:sendMessage', text }, (res) => {
        isSendingChat = false;
        btn.disabled = Boolean(input.disabled);
        if (res && res.ok) {
          input.value = '';
          showChatSendFeedback('✓ 送信しました', false);
          if (ui['wps-chat-overlay-list']) {
            ui['wps-chat-overlay-list'].scrollTop = ui['wps-chat-overlay-list'].scrollHeight;
            chatOverlayAutoScroll = true;
            if (ui['wps-chat-jump-bottom']) ui['wps-chat-jump-bottom'].classList.add('wps-hidden');
          }
        } else {
          showChatSendFeedback((res && res.error) || '送信できませんでした', true);
        }
      });
    };

    if (ui['wps-btn-chat-send']) {
      ui['wps-btn-chat-send'].addEventListener('click', submitChatFromOverlay);
    }
    if (ui['wps-chat-input']) {
      ui['wps-chat-input'].addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          submitChatFromOverlay();
        } else if (e.key === 'Escape') {
          ui['wps-chat-input'].blur();
        }
      });
      ui['wps-chat-input'].addEventListener('keyup', (e) => e.stopPropagation());
      ui['wps-chat-input'].addEventListener('keypress', (e) => e.stopPropagation());
    }

    const rootEl = ui['wps-root-container'];
    if (rootEl) {
      const stopInputKeyPropagation = (e) => {
        if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable)) {
          e.stopPropagation();
        }
      };
      rootEl.addEventListener('keydown', stopInputKeyPropagation);
      rootEl.addEventListener('keyup', stopInputKeyPropagation);
      rootEl.addEventListener('keypress', stopInputKeyPropagation);
    }

    // Manual Timer Sync
    ui['wps-btn-manual-sync'].addEventListener('click', () => {
      const parsed = window.WatchPartyOCR.parseTimestampToSeconds(ui['wps-manual-timer'].value.trim());
      if (!parsed) {
        setOcrStatusFeedback('⚠MM:SSで入力');
        return;
      }
      stopOcrZeroWaitPolling();
      setOcrStatusFeedback(`✓${parsed.formatted}同期!`);
      safeSendMessage({ type: 'master:syncToTimerSeconds', seconds: parsed.seconds });
    });

    // Ad Skip & Mode
    ui['wps-btn-skip-ad'].addEventListener('click', () => trySkipAd());
    ui['wps-btn-dismiss-ad'].addEventListener('click', () => {
      adDismissedUntilMs = Date.now() + 60000;
      safeSendMessage({ type: 'master:dismissAd' });
    });
    ui['wps-ad-mode'].addEventListener('change', (e) => {
      safeSendMessage({ type: 'master:setAdMode', mode: e.target.value });
    });

    // OCR Region Selector with Auto-Detection + Visual Confirmation & Manual Fallback
    let ocrDragging = false;
    let startX = 0;
    let startY = 0;
    let pendingAutoOcrRect = null;
    let isAutoDetectingOcr = false;

    function resetOcrLayerToManualMode(bannerMsg) {
      pendingAutoOcrRect = null;
      const box = ui['wps-ocr-box'];
      box.classList.add('wps-hidden');
      box.classList.remove('wps-ocr-box-auto');
      const banner = ui['wps-ocr-layer'] ? ui['wps-ocr-layer'].querySelector('.wps-ocr-banner') : null;
      if (banner) {
        banner.style.top = '';
        banner.style.bottom = '';
      }
      if (ui['wps-ocr-box-label']) {
        ui['wps-ocr-box-label'].classList.add('wps-hidden');
        ui['wps-ocr-box-label'].style.top = '';
        ui['wps-ocr-box-label'].style.bottom = '';
      }
      if (ui['wps-btn-ocr-confirm']) ui['wps-btn-ocr-confirm'].classList.add('wps-hidden');
      if (ui['wps-btn-ocr-manual']) ui['wps-btn-ocr-manual'].classList.add('wps-hidden');
      if (ui['wps-ocr-banner-text']) {
        ui['wps-ocr-banner-text'].textContent =
          bannerMsg ||
          '配信画面の「タイマー数字部分（00:00:00）」をドラッグして囲んでください（※00:00:00ならカウント開始で自動再生します）';
      }
    }

    async function applyAndSyncOcrRect(normRect) {
      savedOcrVideoRect = normRect;
      safeStorageSet({ wps_saved_ocr_rect: normRect });
      document.querySelectorAll('#wps-root-container .wps-act-ocr-resync').forEach((el) => {
        el.classList.remove('wps-hidden');
      });
      await captureAndRecognizeTimer(normRect);
    }

    document.querySelectorAll('#wps-root-container .wps-act-ocr-select').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (isAutoDetectingOcr) return;
        if (myRole !== 'streamer') {
          if (promptFileProtocolSwitchIfNeeded()) return;
          setLocalRole('streamer');
          safeSendMessage({ type: 'tab:assignRole', role: 'streamer', initialState: gatherLocalVideoState() });
        }

        // Capture full frame BEFORE showing the semi-transparent OCR overlay so fallback tab capture is unobstructed
        isAutoDetectingOcr = true;
        setOcrStatusFeedback('🔍自動検出中...');
        let autoRes = null;
        let captured = null;
        try {
          if (window.WatchPartyOCR && typeof window.WatchPartyOCR.autoDetectTimerRectFromCanvas === 'function') {
            captured = await captureFullFrameCanvasForAutoOcr();
            if (captured && captured.canvas) {
              autoRes = window.WatchPartyOCR.autoDetectTimerRectFromCanvas(captured.canvas);
            }
          }
        } catch (_) {
          autoRes = null;
        } finally {
          isAutoDetectingOcr = false;
        }

        ui['wps-ocr-layer'].classList.remove('wps-hidden');

        if (autoRes && autoRes.ok && autoRes.normRect && captured) {
          const nr = autoRes.normRect;
          let dispX = 0;
          let dispY = 0;
          let dispW = 0;
          let dispH = 0;
          let fullNormRect = null;

          if (captured.target === 'video') {
            const vb = getRenderedVideoBounds(captured.video);
            if (vb) {
              dispX = vb.left + nr.nx * vb.width;
              dispY = vb.top + nr.ny * vb.height;
              dispW = nr.nw * vb.width;
              dispH = nr.nh * vb.height;
              fullNormRect = {
                nx: nr.nx,
                ny: nr.ny,
                nw: nr.nw,
                nh: nr.nh,
                vx: dispX / Math.max(1, window.innerWidth),
                vy: dispY / Math.max(1, window.innerHeight),
                vw: dispW / Math.max(1, window.innerWidth),
                vh: dispH / Math.max(1, window.innerHeight),
                target: 'video'
              };
            }
          } else {
            dispX = nr.nx * window.innerWidth;
            dispY = nr.ny * window.innerHeight;
            dispW = nr.nw * window.innerWidth;
            dispH = nr.nh * window.innerHeight;
            fullNormRect = {
              vx: nr.nx,
              vy: nr.ny,
              vw: nr.nw,
              vh: nr.nh,
              target: 'viewport'
            };
          }

          if (fullNormRect && dispW >= 16 && dispH >= 10) {
            pendingAutoOcrRect = fullNormRect;
            const box = ui['wps-ocr-box'];
            box.style.left = `${Math.round(dispX)}px`;
            box.style.top = `${Math.round(dispY)}px`;
            box.style.width = `${Math.round(dispW)}px`;
            box.style.height = `${Math.round(dispH)}px`;
            box.classList.add('wps-ocr-box-auto');
            box.classList.remove('wps-hidden');

            if (ui['wps-ocr-box-label']) {
              ui['wps-ocr-box-label'].textContent = `✨ 自動検出: ${autoRes.formatted}`;
              if (dispY < 32) {
                ui['wps-ocr-box-label'].style.bottom = 'auto';
                ui['wps-ocr-box-label'].style.top = 'calc(100% + 6px)';
              } else {
                ui['wps-ocr-box-label'].style.top = '';
                ui['wps-ocr-box-label'].style.bottom = '';
              }
              ui['wps-ocr-box-label'].classList.remove('wps-hidden');
            }
            const banner = ui['wps-ocr-layer'] ? ui['wps-ocr-layer'].querySelector('.wps-ocr-banner') : null;
            if (banner) {
              if (dispY < 115) {
                banner.style.top = 'auto';
                banner.style.bottom = '28px';
              } else {
                banner.style.top = '';
                banner.style.bottom = '';
              }
            }
            if (ui['wps-ocr-banner-text']) {
              ui['wps-ocr-banner-text'].textContent =
                `✨ タイマーを自動検出（${autoRes.formatted}）— この枠で合っていますか？（違えば画面をドラッグして手動で囲み直せます）`;
            }
            if (ui['wps-btn-ocr-confirm']) ui['wps-btn-ocr-confirm'].classList.remove('wps-hidden');
            if (ui['wps-btn-ocr-manual']) ui['wps-btn-ocr-manual'].classList.remove('wps-hidden');
            setOcrStatusFeedback('');
            return;
          }
        }

        setOcrStatusFeedback('');
        resetOcrLayerToManualMode(
          captured
            ? '自動検出できなかったため、配信画面の「タイマー数字部分（00:00:00）」を手動でドラッグして囲んでください'
            : '⚠画面キャプチャを取得できませんでした（拡張機能の再読み込みを確認してください）。手動で囲んで再試行できます'
        );
      });
    });

    if (ui['wps-btn-ocr-confirm']) {
      ui['wps-btn-ocr-confirm'].addEventListener('click', async () => {
        if (!pendingAutoOcrRect) return;
        const rectToApply = pendingAutoOcrRect;
        pendingAutoOcrRect = null;
        ui['wps-ocr-layer'].classList.add('wps-hidden');
        await applyAndSyncOcrRect(rectToApply);
      });
    }

    if (ui['wps-btn-ocr-manual']) {
      ui['wps-btn-ocr-manual'].addEventListener('click', () => {
        resetOcrLayerToManualMode(
          '手動モード：配信画面の「タイマー数字部分（00:00:00）」をドラッグして囲んでください'
        );
      });
    }

    ui['wps-btn-ocr-cancel'].addEventListener('click', () => {
      pendingAutoOcrRect = null;
      ui['wps-ocr-layer'].classList.add('wps-hidden');
      ocrDragging = false;
    });

    document.querySelectorAll('#wps-root-container .wps-act-ocr-resync').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rectToUse = savedOcrVideoRect || (currentSession && currentSession.ocrNormalizedRect);
        if (myRole === 'streamer' && rectToUse) {
          captureAndRecognizeTimer(rectToUse);
        } else {
          safeSendMessage({ type: 'master:triggerRemoteOcr' });
        }
      });
    });

    ui['wps-ocr-layer'].addEventListener('mousedown', (e) => {
      if (e.target && e.target.closest && e.target.closest('.wps-ocr-banner')) return;
      pendingAutoOcrRect = null;
      if (ui['wps-btn-ocr-confirm']) ui['wps-btn-ocr-confirm'].classList.add('wps-hidden');
      if (ui['wps-btn-ocr-manual']) ui['wps-btn-ocr-manual'].classList.add('wps-hidden');
      if (ui['wps-ocr-box-label']) ui['wps-ocr-box-label'].classList.add('wps-hidden');

      ocrDragging = true;
      startX = e.clientX;
      startY = e.clientY;
      const box = ui['wps-ocr-box'];
      box.classList.remove('wps-ocr-box-auto');
      box.style.left = `${startX}px`;
      box.style.top = `${startY}px`;
      box.style.width = '0px';
      box.style.height = '0px';
      box.classList.remove('wps-hidden');
    });

    window.addEventListener('mousemove', (e) => {
      if (!ocrDragging) return;
      const x = Math.min(startX, e.clientX);
      const y = Math.min(startY, e.clientY);
      const w = Math.abs(e.clientX - startX);
      const h = Math.abs(e.clientY - startY);
      const box = ui['wps-ocr-box'];
      box.style.left = `${x}px`;
      box.style.top = `${y}px`;
      box.style.width = `${w}px`;
      box.style.height = `${h}px`;
    });

    window.addEventListener('mouseup', async (e) => {
      if (!ocrDragging) return;
      ocrDragging = false;
      ui['wps-ocr-layer'].classList.add('wps-hidden');
      const x = Math.min(startX, e.clientX);
      const y = Math.min(startY, e.clientY);
      const w = Math.abs(e.clientX - startX);
      const h = Math.abs(e.clientY - startY);
      if (w < 16 || h < 10) return;

      const video = getBestVideoElement();
      const normRect = {
        vx: x / window.innerWidth,
        vy: y / window.innerHeight,
        vw: w / window.innerWidth,
        vh: h / window.innerHeight,
        target: 'viewport'
      };

      const vb = getRenderedVideoBounds(video);
      if (vb && vb.width > 20 && vb.height > 20) {
        normRect.nx = Math.max(0, Math.min(1, (x - vb.left) / vb.width));
        normRect.ny = Math.max(0, Math.min(1, (y - vb.top) / vb.height));
        normRect.nw = Math.max(0.01, Math.min(1 - normRect.nx, w / vb.width));
        normRect.nh = Math.max(0.01, Math.min(1 - normRect.ny, h / vb.height));
        normRect.target = 'video';
      }

      await applyAndSyncOcrRect(normRect);
    });

    // Volume Balance Sliders & Presets
    if (ui['wps-vol-streamer']) {
      ui['wps-vol-streamer'].addEventListener('input', (e) => {
        const pct = Math.round(Number(e.target.value));
        if (ui['wps-vol-streamer-pct']) ui['wps-vol-streamer-pct'].textContent = `${pct}%`;
        if (ui['wps-overlay-vol-streamer']) ui['wps-overlay-vol-streamer'].value = pct;
        safeSendMessage({ type: 'master:setVolume', streamerVolume: pct / 100 });
      });
    }
    if (ui['wps-overlay-vol-streamer']) {
      ui['wps-overlay-vol-streamer'].addEventListener('input', (e) => {
        const pct = Math.round(Number(e.target.value));
        if (ui['wps-vol-streamer']) ui['wps-vol-streamer'].value = pct;
        if (ui['wps-vol-streamer-pct']) ui['wps-vol-streamer-pct'].textContent = `${pct}%`;
        safeSendMessage({ type: 'master:setVolume', streamerVolume: pct / 100 });
      });
    }
    if (ui['wps-vol-content']) {
      ui['wps-vol-content'].addEventListener('input', (e) => {
        const pct = Math.round(Number(e.target.value));
        if (ui['wps-vol-content-pct']) ui['wps-vol-content-pct'].textContent = `${pct}%`;
        safeSendMessage({ type: 'master:setVolume', contentVolume: pct / 100 });
      });
    }
    document.querySelectorAll('#wps-root-container .wps-vol-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sv = Math.round(Number(btn.getAttribute('data-sv')));
        const cv = Math.round(Number(btn.getAttribute('data-cv')));
        if (ui['wps-vol-streamer']) ui['wps-vol-streamer'].value = sv;
        if (ui['wps-vol-streamer-pct']) ui['wps-vol-streamer-pct'].textContent = `${sv}%`;
        if (ui['wps-vol-content']) ui['wps-vol-content'].value = cv;
        if (ui['wps-vol-content-pct']) ui['wps-vol-content-pct'].textContent = `${cv}%`;
        safeSendMessage({ type: 'master:setVolume', streamerVolume: sv / 100, contentVolume: cv / 100 });
      });
    });

    // Dragging In-Page Overlay Window
    let ovDragging = false;
    let ovOffX = 0;
    let ovOffY = 0;
    ui['wps-inpage-overlay-header'].addEventListener('mousedown', (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'BUTTON') return;
      ovDragging = true;
      const r = ui['wps-inpage-overlay'].getBoundingClientRect();
      ovOffX = e.clientX - r.left;
      ovOffY = e.clientY - r.top;
    });
    window.addEventListener('mousemove', (e) => {
      if (!ovDragging) return;
      ui['wps-inpage-overlay'].style.left = `${Math.max(0, e.clientX - ovOffX)}px`;
      ui['wps-inpage-overlay'].style.top = `${Math.max(0, e.clientY - ovOffY)}px`;
      ui['wps-inpage-overlay'].style.right = 'auto';
    });
    window.addEventListener('mouseup', () => {
      ovDragging = false;
    });

    // Dragging Independent Comment Overlay Window
    let chatDragging = false;
    let chatOffX = 0;
    let chatOffY = 0;
    if (ui['wps-chat-overlay-header'] && ui['wps-chat-overlay']) {
      ui['wps-chat-overlay-header'].addEventListener('mousedown', (e) => {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'BUTTON') return;
        chatDragging = true;
        const r = ui['wps-chat-overlay'].getBoundingClientRect();
        chatOffX = e.clientX - r.left;
        chatOffY = e.clientY - r.top;
      });
      window.addEventListener('mousemove', (e) => {
        if (!chatDragging) return;
        const maxLeft = Math.max(0, window.innerWidth - 80);
        const maxTop = Math.max(0, window.innerHeight - 60);
        ui['wps-chat-overlay'].style.left = `${Math.max(0, Math.min(maxLeft, e.clientX - chatOffX))}px`;
        ui['wps-chat-overlay'].style.top = `${Math.max(0, Math.min(maxTop, e.clientY - chatOffY))}px`;
        ui['wps-chat-overlay'].style.right = 'auto';
      });
      window.addEventListener('mouseup', () => {
        chatDragging = false;
      });
    }

    // Keyboard shortcut Alt + Left / Right for ±0.2s Nudge, Alt + H for One-Touch Hide/Show
    window.addEventListener('keydown', (e) => {
      if (!isExtensionContextValid()) return;
      if (!currentSession || !currentSession.extensionEnabled) return;
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) {
        return;
      }
      if (e.altKey && e.code === 'ArrowLeft') {
        e.preventDefault();
        safeSendMessage({ type: 'master:nudge', delta: -0.2 });
      } else if (e.altKey && e.code === 'ArrowRight') {
        e.preventDefault();
        safeSendMessage({ type: 'master:nudge', delta: 0.2 });
      } else if (e.altKey && e.code === 'KeyH') {
        e.preventDefault();
        const isHidden = ui['wps-dock'].classList.contains('wps-hidden');
        isDockMinimized = !isHidden;
        ui['wps-dock'].classList.toggle('wps-hidden', !isHidden);
        ui['wps-mini-pill'].classList.toggle('wps-hidden', isHidden);
      } else if (e.code === 'Escape') {
        ocrDragging = false;
        pendingAutoOcrRect = null;
        ui['wps-ocr-layer'].classList.add('wps-hidden');
        if (ui['wps-danime-prompt'] && !ui['wps-danime-prompt'].classList.contains('wps-hidden')) {
          danimePromptDismissed = true;
          isDockMinimized = true;
          ui['wps-danime-prompt'].classList.add('wps-hidden');
          if (currentSession) updateHudFromSession(currentSession);
        }
      } else if (e.code === 'Enter' && pendingAutoOcrRect && !ui['wps-ocr-layer'].classList.contains('wps-hidden')) {
        e.preventDefault();
        const rectToApply = pendingAutoOcrRect;
        pendingAutoOcrRect = null;
        ui['wps-ocr-layer'].classList.add('wps-hidden');
        applyAndSyncOcrRect(rectToApply);
      }
    });
  }

  function updateHudFromSession(sess) {
    currentSession = sess;
    const root = document.getElementById('wps-root-container');
    if (!root) return;

    const bothRolesAssigned = Boolean(sess.streamerTabId && sess.contentTabId);
    const isThisTabAssigned = myRole === 'streamer' || myRole === 'content';
    const shouldShowDanimePrompt =
      sess.extensionEnabled !== false &&
      isDanimePlayerPage() &&
      !isThisTabAssigned &&
      !danimePromptDismissed;

    // Hide HUD completely if extension is OFF, OR if both roles are assigned to other tabs (unless showing d-anime confirmation prompt!)
    if (sess.extensionEnabled === false || (bothRolesAssigned && !isThisTabAssigned && !shouldShowDanimePrompt)) {
      root.classList.add('wps-hidden');
      if (ui['wps-danime-prompt']) ui['wps-danime-prompt'].classList.add('wps-hidden');
      return;
    }
    root.classList.remove('wps-hidden');

    if (ui['wps-danime-prompt']) {
      if (shouldShowDanimePrompt) {
        if (ui['wps-danime-prompt-desc']) {
          ui['wps-danime-prompt-desc'].textContent = sess.contentTabId
            ? 'このdアニメストアのウィンドウを「本編枠」に設定しますか？（※現在の本編枠から切り替わります）'
            : 'このdアニメストアのウィンドウを「本編枠」に設定しますか？';
        }
        ui['wps-danime-prompt'].classList.remove('wps-hidden');
        // Keep dock & mini-pill hidden while confirmation prompt is visible so UI stays clean and uncluttered
        if (ui['wps-dock']) ui['wps-dock'].classList.add('wps-hidden');
        if (ui['wps-mini-pill']) ui['wps-mini-pill'].classList.add('wps-hidden');
        return;
      } else {
        ui['wps-danime-prompt'].classList.add('wps-hidden');
      }
    }

    // Restore dock visibility when not minimized (e.g. immediately after accepting d-anime prompt)
    if (ui['wps-dock'] && ui['wps-mini-pill']) {
      ui['wps-dock'].classList.toggle('wps-hidden', isDockMinimized);
      ui['wps-mini-pill'].classList.toggle('wps-hidden', !isDockMinimized);
    }

    ui['wps-btn-role-streamer'].classList.toggle('active', myRole === 'streamer');
    ui['wps-btn-role-content'].classList.toggle('active', myRole === 'content');

    document.querySelectorAll('#wps-root-container .wps-streamer-only').forEach((el) => {
      el.classList.toggle('wps-hidden', myRole !== 'streamer');
    });

    document.querySelectorAll('#wps-root-container .wps-role-display').forEach((badge) => {
      badge.classList.remove('wps-btn-role-streamer', 'wps-btn-role-content', 'active');
      if (myRole === 'streamer') {
        badge.textContent = '🎙配信枠';
        badge.classList.add('wps-btn-role-streamer', 'active');
      } else if (myRole === 'content') {
        badge.textContent = '🎬本編枠';
        badge.classList.add('wps-btn-role-content', 'active');
      } else {
        badge.textContent = '❓未設定';
      }
    });

    document.querySelectorAll('#wps-root-container .wps-act-overlay').forEach((btn) => {
      btn.classList.toggle('active', Boolean(sess.overlayActive));
    });

    if (myRole === 'content' && sess.overlayActive) {
      ui['wps-inpage-overlay'].classList.remove('wps-hidden');
    } else {
      ui['wps-inpage-overlay'].classList.add('wps-hidden');
    }

    const isStreamerYoutube = Boolean(sess.streamer && sess.streamer.platform === 'youtube');
    if (ui['wps-btn-overlay-chat']) {
      ui['wps-btn-overlay-chat'].classList.toggle('active', Boolean(sess.chatOverlayActive));
      ui['wps-btn-overlay-chat'].classList.toggle('wps-chat-fab-disabled', Boolean(sess.streamer && sess.streamer.platform && !isStreamerYoutube));
      ui['wps-btn-overlay-chat'].textContent = sess.chatOverlayActive ? '💬 コメントON' : '💬 コメント';
    }

    if (ui['wps-chat-overlay']) {
      if (myRole === 'content' && sess.chatOverlayActive) {
        ui['wps-chat-overlay'].classList.remove('wps-hidden');
        if (sess.streamer && sess.streamer.platform && !isStreamerYoutube) {
          updateChatOverlayInputAvailability(false, 'YouTubeの配信タブでのみ送信できます');
        }
      } else {
        ui['wps-chat-overlay'].classList.add('wps-hidden');
      }
    }

    if (myRole === 'streamer') {
      if (sess.chatOverlayActive) {
        ensureYoutubeChatObserver(false);
      } else if (ytChatObserver || ytChatObservedItemsEl) {
        stopYoutubeChatObserver();
      }
    }

    const s = sess.streamer || {};
    const c = sess.content || {};
    const drift = sess.driftSeconds || 0;

    const contentTimeText = `🎬 ${formatTime(c.currentTime, true)}`;
    document.querySelectorAll('#wps-root-container .wps-content-time-badge').forEach((el) => {
      el.textContent = contentTimeText;
    });

    const nudgeVal = Number(sess.cumulativeNudge) || 0;
    const nudgeText =
      window.WatchPartyOCR && typeof window.WatchPartyOCR.formatNudgeReadout === 'function'
        ? window.WatchPartyOCR.formatNudgeReadout(nudgeVal)
        : `${nudgeVal >= 0 ? '+' : ''}${nudgeVal.toFixed(1)}s`;
    const hasFixedNudge = Math.abs(nudgeVal) >= 0.05;

    if (sess.ocrWaitingForStart || ocrWaitPollTimer) {
      ui['wps-time-readout'].textContent =
        '⏳ OCR 00:00:00 待機中（カウント開始で本編を自動再生します）' +
        (hasFixedNudge ? ` （固定ズレ ${nudgeText} 適用）` : '');
      setOcrStatusFeedback('⏳00:00待機中');
    } else if (sess.waitingForPositiveContentStart) {
      const remainSec = Math.max(0, Math.ceil(-(s.currentTime + (sess.targetOffsetSeconds || 0))));
      ui['wps-time-readout'].textContent =
        `⏳ 固定ズレ待機中（あと約 ${remainSec}s で本編 0:00 から自動再生）`;
    } else {
      if (ui['wps-ocr-msg'] && ui['wps-ocr-msg'].textContent.includes('00:00待機中')) {
        setOcrStatusFeedback('');
      }
      if (sess.episodeChangedNotice) {
        ui['wps-time-readout'].textContent =
          `📺 1話終了／次話切替検知 — 配信再生のまま次話タイマー待機中`;
      } else {
        ui['wps-time-readout'].textContent =
          `🎙配信 ${formatTime(s.currentTime, true)} | 🎬本編 ${formatTime(c.currentTime, true)} (誤差 ${drift >= 0 ? '+' : ''}${drift.toFixed(2)}s)`;
      }
    }

    ui['wps-btn-sync-lock'].textContent = sess.syncLocked ? '🔗 連動同期 ON' : '🔓 連動同期 OFF';
    ui['wps-btn-sync-lock'].classList.toggle('wps-btn-accent', Boolean(sess.syncLocked));

    const bothPlaying = !s.paused && !c.paused && s.hasVideo && c.hasVideo;
    document.querySelectorAll('#wps-root-container .wps-act-play-pause').forEach((btn) => {
      const isVert = Boolean(btn.closest('#wps-view-compact-v'));
      if (sess.ocrWaitingForStart || ocrWaitPollTimer || sess.waitingForPositiveContentStart) {
        const streamerPlaying = s.hasVideo && !s.paused;
        if (streamerPlaying) {
          btn.textContent = isVert ? '⏸ 配信停止' : '⏸ 配信のみ停止';
        } else {
          btn.textContent = isVert ? '▶ 配信再生' : '▶ 配信のみ再生';
        }
      } else if (bothPlaying) {
        btn.textContent = isVert ? '⏸ 両方停止' : '⏸ 両方を一時停止';
      } else {
        btn.textContent = isVert ? '▶ 両方再生' : '▶ 両方を再生';
      }
    });

    document.querySelectorAll('#wps-root-container .wps-nudge-readout').forEach((el) => {
      if (el.dataset.editing === '1') return;
      el.textContent = nudgeText;
    });

    ui['wps-ad-mode'].value = sess.adHandlingMode || 'pause-wait';

    if (typeof sess.streamerVolume === 'number') {
      if (myRole === 'streamer') {
        targetForcedVolume = sess.streamerVolumeForced ? sess.streamerVolume : null;
      }
      const svPct = Math.round(sess.streamerVolume * 100);
      if (ui['wps-vol-streamer'] && document.activeElement !== ui['wps-vol-streamer']) {
        ui['wps-vol-streamer'].value = svPct;
      }
      if (ui['wps-vol-streamer-pct']) ui['wps-vol-streamer-pct'].textContent = `${svPct}%`;
      if (ui['wps-overlay-vol-streamer'] && document.activeElement !== ui['wps-overlay-vol-streamer']) {
        ui['wps-overlay-vol-streamer'].value = svPct;
      }
    }
    if (typeof sess.contentVolume === 'number') {
      if (myRole === 'content') {
        targetForcedVolume = sess.contentVolumeForced ? sess.contentVolume : null;
      }
      if (ui['wps-vol-content'] && document.activeElement !== ui['wps-vol-content']) {
        const cvPct = Math.round(sess.contentVolume * 100);
        ui['wps-vol-content'].value = cvPct;
        if (ui['wps-vol-content-pct']) ui['wps-vol-content-pct'].textContent = `${cvPct}%`;
      }
    }

    const activeOcrRect = sess.ocrNormalizedRect || savedOcrVideoRect;
    if (activeOcrRect) {
      document.querySelectorAll('#wps-root-container .wps-act-ocr-resync').forEach((el) => {
        el.classList.remove('wps-hidden');
      });
    }

    const shouldAutoWatchNextEpisode =
      sess.extensionEnabled !== false &&
      myRole === 'streamer' &&
      Boolean(activeOcrRect) &&
      !ocrWaitPollTimer &&
      !sess.syncLocked &&
      !sess.ocrWaitingForStart &&
      (sess.episodeChangedNotice ||
        (c.hasVideo && c.paused && (c.currentTime || 0) <= Math.max(15, Math.max(0, nudgeVal) + 15)));

    if (shouldAutoWatchNextEpisode) {
      startNextEpisodeOcrWatcher(activeOcrRect);
    } else {
      stopNextEpisodeOcrWatcher();
    }

    if (sess.adSession && sess.adSession.active) {
      ui['wps-ad-banner'].classList.remove('wps-hidden');
      const sideLabel = sess.adSession.side === 'streamer' ? '配信枠' : '本編枠';
      const elapsed = (sess.adSession.elapsedSeconds || 0).toFixed(1);
      ui['wps-ad-text'].textContent = `📢 ${sideLabel}広告中 (${elapsed}s)`;
    } else {
      ui['wps-ad-banner'].classList.add('wps-hidden');
    }
  }

  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!isExtensionContextValid()) return false;
      if (msg.type === 'player:command') {
        executePlayerCommand(msg.command);
      } else if (msg.type === 'session:update') {
        updateHudFromSession(msg.session);
      } else if (msg.type === 'overlay:renderFrame') {
        renderIncomingOverlayFrame(msg.dataUrl, msg.width, msg.height, msg.cropRect, msg.errorMsg);
      } else if (msg.type === 'chatOverlay:requestSnapshot') {
        ensureYoutubeChatObserver(true);
      } else if (msg.type === 'chatOverlay:render') {
        renderIncomingChatOverlay(msg);
      } else if (msg.type === 'chatOverlay:submitToYoutube') {
        submitYoutubeChatMessage(msg.text, sendResponse);
        return true;
      }
      return false;
    });
  } catch (_) {}

  createFloatingHud();
  document.addEventListener('fullscreenchange', syncRootMountToFullscreen);
  document.addEventListener('webkitfullscreenchange', syncRootMountToFullscreen);
  document.addEventListener('mousedown', (e) => {
    if (e.target && e.target.closest && e.target.closest('.ytp-volume-panel, .ytp-volume-slider, .ytp-mute-button')) {
      if (!e.target.closest('#wps-root-container')) {
        targetForcedVolume = null;
        if (myRole === 'streamer' || myRole === 'content') {
          safeSendMessage({ type: 'master:clearVolumeForce', role: myRole });
        }
      }
    }
  });
  syncRootMountToFullscreen();

  safeSendMessage({ type: 'session:get' }, (res) => {
    if (res && res.ok) {
      if (res.myRole !== undefined) setLocalRole(res.myRole);
      updateHudFromSession(res.session);
    }
    try {
      const autoRole = new URLSearchParams(location.search).get('autoRole');
      if (autoRole === 'streamer' || autoRole === 'content') {
        setLocalRole(autoRole);
        safeSendMessage(
          { type: 'tab:assignRole', role: autoRole, initialState: gatherLocalVideoState() },
          (assignRes) => {
            if (assignRes && assignRes.session) updateHudFromSession(assignRes.session);
          }
        );
      }
    } catch (_) {}
  });

  function sendVideoStateReportNow(nowMs = Date.now()) {
    if (!isExtensionContextValid()) {
      cleanupInstance();
      return;
    }
    if (currentSession && currentSession.extensionEnabled === false) return;
    lastStateReportSentMs = nowMs;
    const state = gatherLocalVideoState();
    safeSendMessage(
      {
        type: 'tab:reportState',
        state,
        reportedAtMs: nowMs,
        claimedRole: myRole,
        savedOcrRect: savedOcrVideoRect
      },
      (res) => {
        if (res && res.ok) {
          if (res.myRole !== undefined) setLocalRole(res.myRole);
          updateHudFromSession(res.session);
        }
      }
    );
  }

  mainLoopInterval = setInterval(() => {
    if (!isExtensionContextValid()) {
      cleanupInstance();
      return;
    }
    createFloatingHud();
    syncRootMountToFullscreen();
    if (currentSession && currentSession.extensionEnabled === false) return;

    sendVideoStateReportNow(Date.now());
    captureAndSendOverlayFrameIfStreamer();
    tickYoutubeChatObserverIfStreamer();
  }, 150);
})();
