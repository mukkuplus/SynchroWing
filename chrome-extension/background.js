/**
 * SynchroWing - Background Service Worker v5
 * ・閉じたタブ・古いタブIDを自動検出し、常に生きているタブへ確実に接続
 * ・一括再生・同期・個別再生/一時停止の確実な連動（クールダウンによる取りこぼしバグを修正）
 * ・Service Worker 再起動時の安全な状態復元
 */

const sessionState = {
  extensionEnabled: true,
  streamerTabId: null,
  contentTabId: null,

  overlayActive: false,
  chatOverlayActive: false,
  pipRelayActive: false,
  overlayCropToOcr: false,
  ocrWaitingForStart: false,
  waitingForPositiveContentStart: false,

  syncLocked: false,
  targetOffsetSeconds: 0,
  cumulativeNudge: 0,
  nudgeMethod: 'smooth',
  streamerMediaKey: '',
  contentSiteKey: '',

  adHandlingMode: 'pause-wait',
  streamerVolume: null,
  contentVolume: null,

  adSession: {
    active: false,
    side: null,
    startedAtMs: 0,
    adClearSinceMs: 0,
    streamerTimeAtStart: 0,
    contentTimeAtStart: 0,
    pausedOtherSide: false
  },

  lastAutoSeekMs: 0,
  lastStreamerAutoSeekMs: 0,
  lastContentAutoSeekMs: 0,
  lastStreamerAutoSeekTarget: null,
  lastContentAutoSeekTarget: null,
  lastStreamerReportAtMs: 0,
  lastContentReportAtMs: 0,
  postSeekSettleUntilMs: 0,
  postSeekSettleCount: 0,
  sustainedDriftCount: 0,
  sustainedDriftDir: 0,
  lastDriftSampleAtMs: 0,
  lastEpisodeSwitchAtMs: 0,
  lastSyncLockAtMs: 0,
  lastAdEndMs: 0,
  ignoreStreamerPauseUntilMs: 0,
  ignoreContentPauseUntilMs: 0,
  prevStreamerPaused: true,
  prevContentPaused: true,
  prevStreamerTime: 0,
  lastTrackedStreamerTime: null,
  lastTrackedStreamerAtMs: 0,
  prevContentUrl: '',
  prevContentTitle: '',
  prevContentTime: 0,
  prevContentDuration: 0,
  lastTrackedContentTime: null,
  lastTrackedContentAtMs: 0,
  episodeChangedNotice: false,
  nextEpisodeHoldUntilMs: 0,
  ocrNormalizedRect: null,

  streamer: {
    hasVideo: false,
    platform: 'web',
    url: '',
    title: '未設定',
    paused: true,
    currentTime: 0,
    duration: 0,
    volume: 1,
    muted: false,
    playbackRate: 1,
    isAdPlaying: false,
    isLive: false
  },

  content: {
    hasVideo: false,
    platform: 'web',
    url: '',
    title: '未設定',
    paused: true,
    currentTime: 0,
    duration: 0,
    volume: 1,
    muted: false,
    playbackRate: 1,
    isAdPlaying: false,
    isLive: false
  }
};

function persistSessionState() {
  chrome.storage.local
    .set({
      wps_enabled: sessionState.extensionEnabled,
      wps_persisted: {
        streamerTabId: sessionState.streamerTabId,
        contentTabId: sessionState.contentTabId,
        syncLocked: sessionState.syncLocked,
        targetOffsetSeconds: sessionState.targetOffsetSeconds,
        cumulativeNudge: sessionState.cumulativeNudge,
        waitingForPositiveContentStart: sessionState.waitingForPositiveContentStart,
        episodeChangedNotice: Boolean(sessionState.episodeChangedNotice),
        streamerMediaKey: sessionState.streamerMediaKey,
        contentSiteKey: sessionState.contentSiteKey,
        adHandlingMode: sessionState.adHandlingMode,
    streamerVolume:
      typeof sessionState.streamerVolume === 'number'
        ? sessionState.streamerVolume
        : (typeof sessionState.streamer.volume === 'number' ? sessionState.streamer.volume : 1.0),
    streamerVolumeForced: typeof sessionState.streamerVolume === 'number',
    contentVolume:
      typeof sessionState.contentVolume === 'number'
        ? sessionState.contentVolume
        : (typeof sessionState.content.volume === 'number' ? sessionState.content.volume : 1.0),
    contentVolumeForced: typeof sessionState.contentVolume === 'number',
        ocrNormalizedRect: sessionState.ocrNormalizedRect
      }
    })
    .catch(() => {});
}

function updateToolbarBadge() {
  const on = sessionState.extensionEnabled;
  chrome.action.setBadgeText({ text: on ? 'ON' : 'OFF' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: on ? '#00d4aa' : '#555b6e' }).catch(() => {});
}

function resetFixedNudgeForRoleChange() {
  sessionState.cumulativeNudge = 0;
  sessionState.waitingForPositiveContentStart = false;
  sessionState.sustainedDriftCount = 0;
  sessionState.sustainedDriftDir = 0;
}

function clearRoleSlot(role, unlockSync = true) {
  if (role === 'streamer') {
    sessionState.streamerTabId = null;
    sessionState.streamerMediaKey = '';
    sessionState.prevStreamerTime = 0;
    sessionState.lastTrackedStreamerTime = null;
    sessionState.lastTrackedStreamerAtMs = 0;
    sessionState.lastStreamerAutoSeekTarget = null;
    sessionState.streamer.hasVideo = false;
    sessionState.streamer.isLive = false;
    sessionState.streamer.isAdPlaying = false;
    sessionState.streamer.paused = true;
    sessionState.streamer.smoothAdjusting = false;
    sessionState.streamer.duration = 0;
  } else if (role === 'content') {
    sessionState.contentTabId = null;
    sessionState.contentSiteKey = '';
    sessionState.prevContentUrl = '';
    sessionState.prevContentTitle = '';
    sessionState.prevContentTime = 0;
    sessionState.prevContentDuration = 0;
    sessionState.lastTrackedContentTime = null;
    sessionState.lastContentAutoSeekTarget = null;
    sessionState.content.hasVideo = false;
    sessionState.content.isLive = false;
    sessionState.content.isAdPlaying = false;
    sessionState.content.paused = true;
    sessionState.content.ended = false;
    sessionState.content.smoothAdjusting = false;
    sessionState.content.duration = 0;
  }
  if (unlockSync) {
    sessionState.syncLocked = false;
    sessionState.ocrWaitingForStart = false;
    sessionState.episodeChangedNotice = false;
    sessionState.adSession.active = false;
    sessionState.chatOverlayActive = false;
  }
  resetFixedNudgeForRoleChange();
}

function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch (_) {
    return str;
  }
}

function getQueryParamFromUrl(urlStr, paramName) {
  if (!urlStr) return '';
  const qIdx = urlStr.indexOf('?');
  if (qIdx < 0) return '';
  const hashIdx = urlStr.indexOf('#', qIdx);
  const query = hashIdx >= 0 ? urlStr.slice(qIdx + 1, hashIdx) : urlStr.slice(qIdx + 1);
  const pairs = query.split('&');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    const key = eqIdx >= 0 ? safeDecodeURIComponent(pair.slice(0, eqIdx)) : safeDecodeURIComponent(pair);
    if (key === paramName) {
      return eqIdx >= 0 ? safeDecodeURIComponent(pair.slice(eqIdx + 1).replace(/\+/g, ' ')) : '';
    }
  }
  return '';
}

function getOriginAndPathKey(urlStr) {
  if (!urlStr) return '';
  const noHash = urlStr.split('#')[0];
  const noQuery = noHash.split('?')[0];
  return noQuery;
}

function getHostnameFromUrl(urlStr) {
  if (!urlStr) return '';
  const m = String(urlStr).match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]+)/);
  return m ? m[1].toLowerCase() : '';
}

function getBaseFileNameFromPath(pathStr) {
  if (!pathStr) return '';
  const clean = String(pathStr).split('#')[0].split('?')[0];
  const decoded = safeDecodeURIComponent(clean);
  const parts = decoded.split(/[\\/]/);
  const last = parts[parts.length - 1] || '';
  return last.trim();
}

function extractLocalFileNameFromUrl(urlStr) {
  if (!urlStr) return '';
  if (urlStr.includes('local-player.html')) {
    const srcParam = getQueryParamFromUrl(urlStr, 'src');
    if (srcParam) {
      return getBaseFileNameFromPath(srcParam);
    }
    return '';
  }
  if (urlStr.startsWith('file://')) {
    return getBaseFileNameFromPath(urlStr);
  }
  return '';
}

function isPlaceholderLocalTitle(titleStr) {
  if (!titleStr) return true;
  const t = String(titleStr).trim();
  return (
    !t ||
    t === 'ローカル動画プレイヤー - SynchroWing' ||
    t === 'ローカル動画プレイヤー - WatchParty Sync' ||
    t.includes('ローカル動画プレイヤー') ||
    t.includes('読み込み中') ||
    t.includes('ファイル未選択') ||
    t.includes('自動読込')
  );
}

function getLocalFileNameFromTitle(titleStr) {
  if (isPlaceholderLocalTitle(titleStr)) return '';
  const cleaned = String(titleStr).replace(/\s*-\s*(?:SynchroWing|WatchParty Sync)\s*$/, '').trim();
  return getBaseFileNameFromPath(cleaned);
}

function getStreamerMediaKey(state) {
  if (!state || !state.hasVideo) return '';
  const plat = state.platform || 'web';
  const urlStr = state.url || '';

  if (plat === 'local') {
    const fromTitle = urlStr.includes('local-player.html') ? getLocalFileNameFromTitle(state.title) : '';
    const name = fromTitle || extractLocalFileNameFromUrl(urlStr) || getLocalFileNameFromTitle(state.title);
    return name ? `local:${name}` : '';
  }

  if (plat === 'youtube') {
    const vParam = getQueryParamFromUrl(urlStr, 'v');
    if (vParam) return `yt:${vParam}`;
    const pathMatch = urlStr.match(/\/(?:live|shorts|embed)\/([^/?#]+)/);
    if (pathMatch) return `yt:${pathMatch[1]}`;
    return urlStr ? `yturl:${getOriginAndPathKey(urlStr)}` : '';
  }

  return urlStr ? `${plat}:${getOriginAndPathKey(urlStr)}` : '';
}

function getContentSiteKey(state) {
  if (!state || !state.hasVideo) return '';
  const plat = state.platform || 'web';
  const urlStr = state.url || '';

  if (plat === 'local') {
    const fromTitle = urlStr.includes('local-player.html') ? getLocalFileNameFromTitle(state.title) : '';
    const name = fromTitle || extractLocalFileNameFromUrl(urlStr) || getLocalFileNameFromTitle(state.title);
    return name ? `local:${name}` : '';
  }

  if (plat === 'prime' || plat === 'danime' || plat === 'youtube') {
    return plat;
  }

  const host = getHostnameFromUrl(urlStr);
  return host ? `web:${host}` : '';
}

function updateRoleMediaKeyAndResetIfChanged(role, nextState) {
  if (role === 'streamer') {
    const nextKey = getStreamerMediaKey(nextState);
    if (!nextKey) return;
    if (sessionState.streamerMediaKey && sessionState.streamerMediaKey !== nextKey) {
      resetFixedNudgeForRoleChange();
    }
    sessionState.streamerMediaKey = nextKey;
  } else if (role === 'content') {
    const nextKey = getContentSiteKey(nextState);
    if (!nextKey) return;
    if (sessionState.contentSiteKey && sessionState.contentSiteKey !== nextKey) {
      resetFixedNudgeForRoleChange();
    }
    sessionState.contentSiteKey = nextKey;
  }
}

// Validate that restored tab IDs actually still exist in Chrome
function validateRestoredTabs() {
  if (sessionState.streamerTabId) {
    chrome.tabs
      .get(sessionState.streamerTabId)
      .then((tab) => {
        if (!tab) {
          clearRoleSlot('streamer', false);
          persistSessionState();
        }
      })
      .catch(() => {
        clearRoleSlot('streamer', false);
        persistSessionState();
      });
  }
  if (sessionState.contentTabId) {
    chrome.tabs
      .get(sessionState.contentTabId)
      .then((tab) => {
        if (!tab) {
          clearRoleSlot('content', false);
          persistSessionState();
        }
      })
      .catch(() => {
        clearRoleSlot('content', false);
        persistSessionState();
      });
  }
}

// Clear tab assignment immediately if user closes that tab
chrome.tabs.onRemoved.addListener((tabId) => {
  let changed = false;
  if (sessionState.streamerTabId === tabId) {
    clearRoleSlot('streamer');
    changed = true;
  }
  if (sessionState.contentTabId === tabId) {
    clearRoleSlot('content');
    changed = true;
  }
  if (changed) {
    persistSessionState();
    broadcastSessionToActiveTabs();
  }
});

// Restore persisted state immediately on Service Worker startup
chrome.storage.local.get(['wps_enabled', 'wps_persisted'], (res) => {
  if (typeof res.wps_enabled === 'boolean') {
    sessionState.extensionEnabled = res.wps_enabled;
  }
  if (res.wps_persisted) {
    const p = res.wps_persisted;
    if (typeof p.streamerTabId === 'number') sessionState.streamerTabId = p.streamerTabId;
    if (typeof p.contentTabId === 'number') sessionState.contentTabId = p.contentTabId;
    if (typeof p.syncLocked === 'boolean') sessionState.syncLocked = p.syncLocked;
    if (typeof p.targetOffsetSeconds === 'number') sessionState.targetOffsetSeconds = p.targetOffsetSeconds;
    if (typeof p.cumulativeNudge === 'number') sessionState.cumulativeNudge = p.cumulativeNudge;
    if (typeof p.waitingForPositiveContentStart === 'boolean') {
      sessionState.waitingForPositiveContentStart = p.waitingForPositiveContentStart;
    }
    if (typeof p.episodeChangedNotice === 'boolean') {
      sessionState.episodeChangedNotice = p.episodeChangedNotice;
    }
    if (typeof p.streamerMediaKey === 'string') sessionState.streamerMediaKey = p.streamerMediaKey;
    if (typeof p.contentSiteKey === 'string') sessionState.contentSiteKey = p.contentSiteKey;
    if (p.adHandlingMode) sessionState.adHandlingMode = p.adHandlingMode;
    if (p.ocrNormalizedRect) sessionState.ocrNormalizedRect = p.ocrNormalizedRect;
  }
  updateToolbarBadge();
  validateRestoredTabs();
});

chrome.runtime.onInstalled.addListener(() => {
  updateToolbarBadge();
  chrome.tabs.query(
    {
      url: [
        '*://*.youtube.com/*',
        '*://*.amazon.co.jp/*',
        '*://*.primevideo.com/*',
        '*://animestore.docomo.ne.jp/*'
      ]
    },
    (tabs) => {
      for (const tab of tabs) {
        if (!tab.id) continue;
        chrome.scripting
          .insertCSS({ target: { tabId: tab.id }, files: ['content-style.css'] })
          .catch(() => {});
        chrome.scripting
          .executeScript({ target: { tabId: tab.id }, files: ['ocr-engine.js', 'content-script.js'] })
          .catch(() => {});
      }
    }
  );
});

function sendCommandToRole(role, cmd) {
  if (!sessionState.extensionEnabled) return;
  const tabId = role === 'streamer' ? sessionState.streamerTabId : sessionState.contentTabId;
  if (!tabId) return;

  // Mark echo-suppression window for the target role so its own state report doesn't bounce back
  const now = Date.now();
  if (cmd.action === 'play' || cmd.action === 'pause' || cmd.action === 'seekAndPlay' || cmd.action === 'pauseAndSeek') {
    if (role === 'streamer') sessionState.ignoreStreamerPauseUntilMs = now + 750;
    if (role === 'content') {
      const suppressMs = (cmd.action === 'play' || cmd.action === 'seekAndPlay') ? 2000 : 750;
      sessionState.ignoreContentPauseUntilMs = now + suppressMs;
    }
  }

  const isSeekCmd =
    cmd.action === 'seek' ||
    cmd.action === 'seekAndPlay' ||
    cmd.action === 'pauseAndSeek' ||
    cmd.action === 'seekRelative';
  if (isSeekCmd) {
    let targetPos = null;
    if (typeof cmd.time === 'number' && Number.isFinite(cmd.time)) {
      targetPos = Math.max(0, cmd.time);
    } else if (cmd.action === 'seekRelative' && typeof cmd.delta === 'number' && Number.isFinite(cmd.delta)) {
      const curBase = role === 'streamer' ? (sessionState.streamer.currentTime || 0) : (sessionState.content.currentTime || 0);
      targetPos = Math.max(0, curBase + cmd.delta);
    }
    if (role === 'streamer') {
      sessionState.lastStreamerAutoSeekTarget = targetPos;
    } else if (role === 'content') {
      sessionState.lastContentAutoSeekTarget = targetPos;
    }
  }

  chrome.tabs.sendMessage(tabId, { type: 'player:command', command: cmd }).catch(() => {
    // If tab no longer exists, clear stale tabId
    if (role === 'streamer' && sessionState.streamerTabId === tabId) sessionState.streamerTabId = null;
    if (role === 'content' && sessionState.contentTabId === tabId) sessionState.contentTabId = null;
  });
}

function broadcastSessionToAllTabs() {
  const payload = {
    type: 'session:update',
    session: getPublicSessionSnapshot()
  };
  chrome.tabs.query({}, (tabs) => {
    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, payload).catch(() => {});
      }
    }
  });
}

function broadcastSessionToActiveTabs() {
  const payload = {
    type: 'session:update',
    session: getPublicSessionSnapshot()
  };
  if (sessionState.streamerTabId) {
    chrome.tabs.sendMessage(sessionState.streamerTabId, payload).catch(() => {});
  }
  if (sessionState.contentTabId && sessionState.contentTabId !== sessionState.streamerTabId) {
    chrome.tabs.sendMessage(sessionState.contentTabId, payload).catch(() => {});
  }
}

function getPublicSessionSnapshot() {
  const nowSnap = Date.now();
  const estStreamer = getEstimatedStreamerTime(nowSnap);
  const estContent = getEstimatedContentTime(nowSnap);
  const expectedContentTime = estStreamer + sessionState.targetOffsetSeconds;
  const drift = estContent - expectedContentTime;
  const adElapsed = sessionState.adSession.active
    ? Math.max(0, (nowSnap - sessionState.adSession.startedAtMs) / 1000)
    : 0;

  return {
    extensionEnabled: sessionState.extensionEnabled,
    streamerTabId: sessionState.streamerTabId,
    contentTabId: sessionState.contentTabId,
    overlayActive: sessionState.overlayActive,
    chatOverlayActive: sessionState.chatOverlayActive,
    pipRelayActive: sessionState.pipRelayActive,
    overlayCropToOcr: sessionState.overlayCropToOcr,
    ocrWaitingForStart: sessionState.ocrWaitingForStart,
    waitingForPositiveContentStart: Boolean(sessionState.waitingForPositiveContentStart),
    episodeChangedNotice: sessionState.episodeChangedNotice,
    syncLocked: sessionState.syncLocked,
    targetOffsetSeconds: sessionState.targetOffsetSeconds,
    cumulativeNudge: sessionState.cumulativeNudge,
    nudgeMethod: sessionState.nudgeMethod,
    adHandlingMode: sessionState.adHandlingMode,
    streamerVolume:
      typeof sessionState.streamerVolume === 'number'
        ? sessionState.streamerVolume
        : (typeof sessionState.streamer.volume === 'number' ? sessionState.streamer.volume : 1.0),
    streamerVolumeForced: typeof sessionState.streamerVolume === 'number',
    contentVolume:
      typeof sessionState.contentVolume === 'number'
        ? sessionState.contentVolume
        : (typeof sessionState.content.volume === 'number' ? sessionState.content.volume : 1.0),
    contentVolumeForced: typeof sessionState.contentVolume === 'number',
    adSession: {
      ...sessionState.adSession,
      elapsedSeconds: adElapsed
    },
    ocrNormalizedRect: sessionState.ocrNormalizedRect,
    driftSeconds: drift,
    streamer: sessionState.streamer,
    content: sessionState.content
  };
}

function getEstimatedStreamerTime(now = Date.now()) {
  const s = sessionState.streamer;
  const base = Number(s.currentTime) || 0;
  if (!s.hasVideo || s.paused || s.buffering || !sessionState.lastStreamerReportAtMs) {
    return base;
  }
  const ageSec = Math.max(0, Math.min(1.2, (now - sessionState.lastStreamerReportAtMs) / 1000));
  return base + ageSec * (s.playbackRate || 1);
}

function getEstimatedContentTime(now = Date.now()) {
  const c = sessionState.content;
  const base = Number(c.currentTime) || 0;
  if (!c.hasVideo || c.paused || c.buffering || !sessionState.lastContentReportAtMs) {
    return base;
  }
  const ageSec = Math.max(0, Math.min(1.2, (now - sessionState.lastContentReportAtMs) / 1000));
  return base + ageSec * (c.playbackRate || 1);
}

function areBothReportsFresh(now = Date.now(), maxAgeMs = 650) {
  if (!sessionState.lastStreamerReportAtMs || !sessionState.lastContentReportAtMs) return false;
  return (
    now - sessionState.lastStreamerReportAtMs <= maxAgeMs &&
    now - sessionState.lastContentReportAtMs <= maxAgeMs
  );
}

function armPostSeekSettle(now = Date.now()) {
  sessionState.postSeekSettleUntilMs = now + 7000;
  sessionState.postSeekSettleCount = 0;
  sessionState.sustainedDriftCount = 0;
  sessionState.sustainedDriftDir = 0;
}

function isArchiveSyncMode(s = sessionState.streamer) {
  return Boolean(s && (s.platform === 'local' || (!s.isLive && sessionState.adHandlingMode !== 'catch-up')));
}

function alignContentToStreamerNow(alsoPlay = false, seekThreshold = 0.45) {
  const s = sessionState.streamer;
  const c = sessionState.content;
  if (!sessionState.contentTabId) return;

  const nowAlign = Date.now();
  const rawExpected = getEstimatedStreamerTime(nowAlign) + sessionState.targetOffsetSeconds;
  sessionState.lastAutoSeekMs = nowAlign;
  sessionState.lastContentAutoSeekMs = nowAlign;

  if (rawExpected < 0) {
    sessionState.waitingForPositiveContentStart = true;
    sessionState.prevContentPaused = true;
    sendCommandToRole('content', { action: 'pauseAndSeek', time: 0 });
    return;
  }

  sessionState.waitingForPositiveContentStart = false;
  const expectedContent = rawExpected;
  const drift = getEstimatedContentTime(nowAlign) - expectedContent;

  if (alsoPlay) {
    if (Math.abs(drift) > seekThreshold) {
      armPostSeekSettle(nowAlign);
      sendCommandToRole('content', { action: 'seekAndPlay', time: expectedContent });
    } else {
      sendCommandToRole('content', { action: 'play' });
    }
  } else if (Math.abs(drift) > seekThreshold) {
    armPostSeekSettle(nowAlign);
    sendCommandToRole('content', { action: 'seek', time: expectedContent });
  }
}

function alignStreamerToContentNow(alsoPlay = false, seekThreshold = 0.45) {
  const s = sessionState.streamer;
  const c = sessionState.content;
  if (!sessionState.streamerTabId) return;

  const nowAlign = Date.now();
  const rawExpectedStreamer = getEstimatedContentTime(nowAlign) - sessionState.targetOffsetSeconds;
  const maxStreamer = s.duration > 0 ? Math.max(0, s.duration - 0.5) : Infinity;
  const targetStreamer = Math.max(0, Math.min(maxStreamer, rawExpectedStreamer));

  sessionState.lastAutoSeekMs = nowAlign;
  sessionState.lastStreamerAutoSeekMs = nowAlign;
  sessionState.waitingForPositiveContentStart = false;

  const drift = targetStreamer - getEstimatedStreamerTime(nowAlign);

  if (alsoPlay) {
    if (Math.abs(drift) > seekThreshold) {
      armPostSeekSettle(nowAlign);
      sendCommandToRole('streamer', { action: 'seekAndPlay', time: targetStreamer });
      sessionState.ignoreStreamerPauseUntilMs = nowAlign + 1500;
    } else {
      sendCommandToRole('streamer', { action: 'play' });
    }
    sessionState.prevStreamerPaused = false;
  } else if (Math.abs(drift) > seekThreshold) {
    armPostSeekSettle(nowAlign);
    sendCommandToRole('streamer', { action: 'seek', time: targetStreamer });
  }
}

function releaseSyncForNextEpisode() {
  sessionState.syncLocked = false;
  sessionState.ocrWaitingForStart = false;
  sessionState.waitingForPositiveContentStart = false;
  sessionState.adSession.active = false;
  sessionState.episodeChangedNotice = true;
  sessionState.sustainedDriftCount = 0;
  sessionState.sustainedDriftDir = 0;
  sessionState.lastAutoSeekMs = Date.now();
  persistSessionState();
}

function checkEpisodeTransition(updatedRole, s, c, suppressAfterAd = false) {
  if (!c || !c.hasVideo) {
    if (
      updatedRole === 'content' &&
      !suppressAfterAd &&
      sessionState.syncLocked &&
      sessionState.prevContentDuration > 60 &&
      sessionState.prevContentTime >= sessionState.prevContentDuration - 15
    ) {
      sessionState.lastEpisodeSwitchAtMs = Date.now();
      releaseSyncForNextEpisode();
    }
    return;
  }

  if (updatedRole === 'content') {
    const now = Date.now();
    const recentlyAutoSeekedContent = now - sessionState.lastContentAutoSeekMs < 3500;
    const isStreamerSeekable = isArchiveSyncMode(s);
    const urlChanged = Boolean(sessionState.prevContentUrl && c.url && c.url !== sessionState.prevContentUrl);
    // Ignore delayed SPA document.title updates while playing a newly started episode
    const titleChanged =
      !suppressAfterAd &&
      !urlChanged &&
      (c.currentTime || 0) < 30 &&
      now - sessionState.lastEpisodeSwitchAtMs > 12000 &&
      now - sessionState.lastSyncLockAtMs > 8000 &&
      Boolean(sessionState.prevContentTitle && c.title && c.title !== sessionState.prevContentTitle);
    const timeResetToStart =
      !suppressAfterAd &&
      !recentlyAutoSeekedContent &&
      !sessionState.waitingForPositiveContentStart &&
      sessionState.prevContentTime > 300 &&
      c.currentTime >= 0 &&
      c.currentTime < 20 &&
      (c.duration <= 0 || sessionState.prevContentTime >= c.duration - 240);
    const episodeEnded =
      !suppressAfterAd &&
      !recentlyAutoSeekedContent &&
      !sessionState.waitingForPositiveContentStart &&
      sessionState.syncLocked &&
      c.duration > 60 &&
      (Boolean(c.ended) ||
        (Boolean(c.paused) && (c.currentTime || 0) >= c.duration - 4.5));

    // Also check streamer vs content mismatch: only when streamer is non-seekable live so negative nudge/seek on local never falsely triggers next episode
    const expectedContent = s && s.hasVideo ? s.currentTime + sessionState.targetOffsetSeconds : 0;
    const largeStartMismatch =
      !suppressAfterAd &&
      !recentlyAutoSeekedContent &&
      !sessionState.waitingForPositiveContentStart &&
      !isStreamerSeekable &&
      sessionState.syncLocked &&
      c.currentTime < 30 &&
      expectedContent > 300;

    const nextWaitPos = Math.max(0, Number(sessionState.cumulativeNudge) || 0);
    const episodeSwitched = urlChanged || titleChanged || timeResetToStart || episodeEnded || largeStartMismatch;
    if (episodeSwitched) {
      sessionState.lastEpisodeSwitchAtMs = now;
      if (sessionState.syncLocked) {
        releaseSyncForNextEpisode();
      } else {
        sessionState.waitingForPositiveContentStart = false;
        if (!sessionState.ocrWaitingForStart) {
          sessionState.episodeChangedNotice = true;
        }
        persistSessionState();
      }
      // Pause next episode at 0:00 (or positive fixed nudge offset) and hold for 3.5s (never rewind if still on previous episode's end screen!)
      if (!episodeEnded && (c.currentTime || 0) < Math.max(60, nextWaitPos + 30)) {
        sessionState.nextEpisodeHoldUntilMs = now + 3500;
        sessionState.prevContentPaused = true;
        sessionState.lastAutoSeekMs = now;
        sessionState.lastContentAutoSeekMs = now;
        sendCommandToRole('content', { action: 'pauseAndSeek', time: nextWaitPos });
      }
    } else if (
      now < sessionState.nextEpisodeHoldUntilMs &&
      (sessionState.episodeChangedNotice || sessionState.ocrWaitingForStart) &&
      !sessionState.syncLocked &&
      !c.paused &&
      (c.currentTime || 0) < nextWaitPos + 20
    ) {
      // Suppress delayed auto-play triggered by d-anime / Prime Video after episode navigation
      sessionState.prevContentPaused = true;
      sessionState.lastAutoSeekMs = now;
      sessionState.lastContentAutoSeekMs = now;
      sendCommandToRole('content', { action: 'pauseAndSeek', time: nextWaitPos });
    }

    if (c.url) sessionState.prevContentUrl = c.url;
    if (c.title) sessionState.prevContentTitle = c.title;
    sessionState.prevContentTime = Number(c.currentTime) || 0;
    if (c.duration > 0) sessionState.prevContentDuration = Number(c.duration) || 0;
  }

  if (updatedRole === 'streamer' && s && s.hasVideo) {
    const expectedContent = s.currentTime + sessionState.targetOffsetSeconds;
    const streamerSeekDelta = s.currentTime - sessionState.prevStreamerTime;

    if (!suppressAfterAd && sessionState.syncLocked && c.duration > 180) {
      const nowEp = Date.now();
      // Case A: Content ended cleanly OR Streamer time + old offset exceeded episode duration
      const exceededEpisodeDuration =
        Boolean(c.ended) ||
        expectedContent >= c.duration + 1.5;
      // Case B: User manually scrubbed streamer backward out of current episode by > 15 min (never trigger on in-episode seeks or system-mirrored seeks!)
      const largeEpisodeJump =
        nowEp - sessionState.lastAutoSeekMs > 2500 &&
        nowEp - sessionState.lastStreamerAutoSeekMs > 2500 &&
        expectedContent < -60 &&
        Math.abs(streamerSeekDelta) > 900;

      if (exceededEpisodeDuration || largeEpisodeJump) {
        sessionState.lastEpisodeSwitchAtMs = nowEp;
        releaseSyncForNextEpisode();
      }
    }

    sessionState.prevStreamerTime = Number(s.currentTime) || 0;
  }
}

function evaluateAdAndSync(updatedRole) {
  if (!sessionState.extensionEnabled) return;
  const s = sessionState.streamer;
  const c = sessionState.content;
  const anyAd = Boolean(s.isAdPlaying || c.isAdPlaying);
  const now = Date.now();

  // Never run time-based episode transition detection during an active ad session or within 5s after ad ends (explicit URL change is still detected)
  if (!anyAd && !sessionState.adSession.active) {
    checkEpisodeTransition(updatedRole, s, c, now - sessionState.lastAdEndMs <= 5000);
  }
  if (sessionState.ocrWaitingForStart) return;

  // ================= 1. Ad Interruption Start =================
  if (anyAd && !sessionState.adSession.active) {
    const adSide = s.isAdPlaying ? 'streamer' : 'content';
    const otherSide = adSide === 'streamer' ? 'content' : 'streamer';

    sessionState.adSession = {
      active: true,
      side: adSide,
      startedAtMs: now,
      adClearSinceMs: 0,
      streamerTimeAtStart: s.currentTime,
      contentTimeAtStart: c.currentTime,
      adEndContentTime: null,
      pausedOtherSide: false
    };

    if (sessionState.adHandlingMode === 'pause-wait') {
      sendCommandToRole(otherSide, { action: 'pause' });
      sessionState.adSession.pausedOtherSide = true;
    }
    return;
  }

  if (anyAd && sessionState.adSession.active) {
    sessionState.adSession.adClearSinceMs = 0;
    sessionState.adSession.adEndContentTime = null;
    if (sessionState.adHandlingMode === 'pause-wait') {
      const otherSide = sessionState.adSession.side === 'streamer' ? 'content' : 'streamer';
      if (!sessionState[otherSide].paused && now > (otherSide === 'content' ? sessionState.ignoreContentPauseUntilMs : sessionState.ignoreStreamerPauseUntilMs)) {
        sendCommandToRole(otherSide, { action: 'pause' });
        sessionState.adSession.pausedOtherSide = true;
      }
    }
    return;
  }

  // ================= 2. Ad Interruption End Recovery (3.0s debounce + NEVER seek Prime Video after ad!) =================
  if (!anyAd && sessionState.adSession.active) {
    const adSess = sessionState.adSession;
    const adSide = adSess.side;
    const otherSide = adSide === 'streamer' ? 'content' : 'streamer';
    const adSideFeatureReady = adSide === 'content' ? (!c.paused && !c.buffering) : (!s.paused && !s.buffering);

    if (!adSess.adClearSinceMs) {
      adSess.adClearSinceMs = now;
      adSess.adEndContentTime = c.currentTime;
    }

    // Wait 2.0s of continuous no-ad state AND ensure feature video has resumed before resuming the other side
    if (now - adSess.adClearSinceMs < 2000 || !adSideFeatureReady) {
      if (sessionState.adHandlingMode === 'pause-wait') {
        if (!sessionState[otherSide].paused && now > (otherSide === 'content' ? sessionState.ignoreContentPauseUntilMs : sessionState.ignoreStreamerPauseUntilMs)) {
          sendCommandToRole(otherSide, { action: 'pause' });
        }
      }
      return;
    }

    const elapsedAdSec = Math.max(0, (now - adSess.startedAtMs) / 1000);
    const resumeElapsedSec = Math.max(0, (now - adSess.adClearSinceMs) / 1000);
    sessionState.adSession.active = false;
    sessionState.adSession.adClearSinceMs = 0;
    sessionState.lastAdEndMs = now;
    sessionState.lastAutoSeekMs = now;

    if (sessionState.adHandlingMode === 'pause-wait') {
      sessionState.prevStreamerPaused = Boolean(s.paused);
      sessionState.prevContentPaused = Boolean(c.paused);

      if (adSide === 'content' && sessionState.syncLocked && s.hasVideo && c.hasVideo) {
        // Hybrid Post-Ad Recovery:
        // If waiting for negative-offset positive content start, keep Content paused at 0:00 and do not use clamped c.currentTime=0 for offset math
        if (sessionState.waitingForPositiveContentStart) {
          const safeStreamer = Math.max(0, (adSess.streamerTimeAtStart || 0) + resumeElapsedSec);
          const expectedAtResume = safeStreamer + sessionState.targetOffsetSeconds;
          if (expectedAtResume < 0) {
            sendCommandToRole('content', { action: 'pauseAndSeek', time: 0 });
            sessionState.prevContentPaused = true;
          } else {
            sessionState.waitingForPositiveContentStart = false;
            sendCommandToRole('content', { action: 'seekAndPlay', time: expectedAtResume });
            sessionState.prevContentPaused = false;
          }
          if (Math.abs(s.currentTime - (adSess.streamerTimeAtStart || 0)) > 1.0 && safeStreamer < (s.duration || 999999)) {
            sessionState.lastStreamerAutoSeekMs = now;
            sendCommandToRole('streamer', { action: 'seekAndPlay', time: safeStreamer });
          } else {
            sendCommandToRole('streamer', { action: 'play' });
          }
        } else {
          // Use expectedByOffset when net feature time (c.currentTime) agrees within 6s of pre-ad timeline;
          // otherwise fall back to safe pre-ad position + actual post-ad progress (guards against missed SSAI shift).
          const postAdProgress =
            typeof adSess.adEndContentTime === 'number'
              ? Math.max(0, Math.min(3.0, c.currentTime - adSess.adEndContentTime))
              : resumeElapsedSec;
          const expectedByPreAd = Math.max(0, (adSess.streamerTimeAtStart || 0) + postAdProgress);
          const expectedByOffset = Math.max(0, c.currentTime - sessionState.targetOffsetSeconds);
          const targetStreamerTime =
            Math.abs(expectedByOffset - expectedByPreAd) <= 6.0 ? expectedByOffset : expectedByPreAd;

          const streamerDrift = Math.abs(s.currentTime - targetStreamerTime);
          if (streamerDrift > 1.0 && targetStreamerTime < (s.duration || 999999)) {
            sessionState.lastStreamerAutoSeekMs = now;
            sendCommandToRole('streamer', { action: 'seekAndPlay', time: targetStreamerTime });
          } else {
            sendCommandToRole('streamer', { action: 'play' });
          }
        }
      } else {
        if (adSide === 'streamer' && sessionState.syncLocked && isArchiveSyncMode(s) && s.hasVideo && c.hasVideo) {
          sendCommandToRole('content', { action: 'play' });
          alignStreamerToContentNow(true);
        } else {
          sendCommandToRole(otherSide, { action: 'play' });
          if (adSide === 'streamer') {
            sendCommandToRole('streamer', { action: 'play' });
            if (sessionState.syncLocked) {
              alignContentToStreamerNow(true);
            }
          }
        }
      }
    } else {
      // Pattern B: catch-up (Live Stream mode - never rewind streamer; catch content up to streamer!)
      if (adSide === 'streamer' && s.isLive) {
        sessionState.lastStreamerAutoSeekMs = now;
        sendCommandToRole('streamer', { action: 'jumpToLiveEdge' });
      } else if (adSide === 'streamer') {
        sessionState.lastStreamerAutoSeekMs = now;
        sendCommandToRole('streamer', { action: 'seekAndPlay', time: adSess.streamerTimeAtStart + elapsedAdSec });
      } else if (adSide === 'content' && sessionState.syncLocked) {
        alignContentToStreamerNow(true);
      }
    }
    return;
  }

  // ================= 3. Automatic Play/Pause Mirroring & Drift Recovery when Sync Locked =================
  if (sessionState.syncLocked && s.hasVideo && c.hasVideo) {
    const rawExpected = getEstimatedStreamerTime(now) + sessionState.targetOffsetSeconds;

    if (sessionState.waitingForPositiveContentStart) {
      if (updatedRole === 'streamer') {
        sessionState.prevStreamerPaused = Boolean(s.paused);
        if (!s.paused && rawExpected >= 0) {
          sessionState.waitingForPositiveContentStart = false;
          sessionState.lastAutoSeekMs = now;
          sessionState.lastContentAutoSeekMs = now;
          armPostSeekSettle(now);
          sendCommandToRole('content', { action: 'seekAndPlay', time: rawExpected });
          sessionState.prevContentPaused = false;
          sessionState.ignoreContentPauseUntilMs = now + 2500;
        } else if (rawExpected < 0 && !c.paused && now >= sessionState.ignoreContentPauseUntilMs) {
          sessionState.lastAutoSeekMs = now;
          sessionState.lastContentAutoSeekMs = now;
          sendCommandToRole('content', { action: 'pauseAndSeek', time: 0 });
          sessionState.prevContentPaused = true;
        }
        sessionState.lastTrackedStreamerTime = s.currentTime || 0;
        sessionState.lastTrackedStreamerAtMs = now;
        return;
      }

      if (updatedRole === 'content') {
        const dtSec = Math.max(0, (now - sessionState.lastTrackedContentAtMs) / 1000);
        const expectedDelta = c.paused ? 0 : dtSec * (c.playbackRate || 1);
        const contentJump = (c.currentTime || 0) - (sessionState.lastTrackedContentTime ?? (c.currentTime || 0));
        const contentDidManualSeek =
          sessionState.lastTrackedContentTime !== null &&
          now - sessionState.lastContentAutoSeekMs > 1200 &&
          now - sessionState.lastAdEndMs > 1800 &&
          !sessionState.episodeChangedNotice &&
          Math.abs(contentJump - expectedDelta) > 2.2;

        if (!contentDidManualSeek) {
          if (rawExpected < 0 && !c.paused && now >= sessionState.ignoreContentPauseUntilMs) {
            sessionState.lastAutoSeekMs = now;
            sessionState.lastContentAutoSeekMs = now;
            sendCommandToRole('content', { action: 'pauseAndSeek', time: 0 });
            sessionState.prevContentPaused = true;
          } else {
            sessionState.prevContentPaused = Boolean(c.paused);
          }
          sessionState.lastTrackedContentTime = c.currentTime || 0;
          sessionState.lastTrackedContentAtMs = now;
          return;
        }
        // User manually scrubbed Content out of waiting state -> fall through to manual seek handling
        sessionState.waitingForPositiveContentStart = false;
      }
    } else if (updatedRole === 'streamer' && rawExpected < -1.0) {
      // Streamer was scrubbed backwards before Content 0:00 (due to negative offset): hold Content paused at 0:00
      sessionState.waitingForPositiveContentStart = true;
      sessionState.prevStreamerPaused = Boolean(s.paused);
      sessionState.prevContentPaused = true;
      sessionState.lastAutoSeekMs = now;
      sessionState.lastContentAutoSeekMs = now;
      sessionState.lastTrackedStreamerTime = s.currentTime || 0;
      sessionState.lastTrackedStreamerAtMs = now;
      sendCommandToRole('content', { action: 'pauseAndSeek', time: 0 });
      return;
    }

    if (updatedRole === 'streamer') {
      // 1. Detect manual scrubbing on Streamer FIRST (so Content follows Streamer in BOTH Archive & Live modes without bouncing back!)
      let didHandleStreamerManualSeek = false;
      if (
        sessionState.lastTrackedStreamerTime !== null &&
        now - sessionState.lastStreamerAutoSeekMs > 1200 &&
        now - sessionState.lastAdEndMs > 1800 &&
        !sessionState.episodeChangedNotice
      ) {
        const dtSec = Math.max(0, (now - sessionState.lastTrackedStreamerAtMs) / 1000);
        const expectedDelta = s.paused ? 0 : dtSec * (s.playbackRate || 1);
        const streamerJump = (s.currentTime || 0) - sessionState.lastTrackedStreamerTime;
        const isSlowAutoSeekCompletion =
          sessionState.lastStreamerAutoSeekTarget !== null &&
          now - sessionState.lastStreamerAutoSeekMs < 3500 &&
          Math.abs((s.currentTime || 0) - sessionState.lastStreamerAutoSeekTarget) <= 4.0;
        if (Math.abs(streamerJump - expectedDelta) > 2.2) {
          if (isSlowAutoSeekCompletion) {
            sessionState.lastStreamerAutoSeekTarget = null;
          } else {
            didHandleStreamerManualSeek = true;
            sessionState.lastStreamerAutoSeekTarget = null;
            const rawTargetContent = (s.currentTime || 0) + sessionState.targetOffsetSeconds;
            sessionState.lastAutoSeekMs = now;
            sessionState.lastContentAutoSeekMs = now;
            if (rawTargetContent < 0) {
              sessionState.waitingForPositiveContentStart = true;
              sessionState.prevStreamerPaused = Boolean(s.paused);
              sessionState.prevContentPaused = true;
              sendCommandToRole('content', { action: 'pauseAndSeek', time: 0 });
            } else {
              const maxContent = c.duration > 0 ? Math.max(0, c.duration - 0.5) : Infinity;
              const targetContent = Math.max(0, Math.min(maxContent, rawTargetContent));
              if (!s.paused) {
                armPostSeekSettle(now);
                sendCommandToRole('content', { action: 'seekAndPlay', time: targetContent });
                sessionState.prevStreamerPaused = false;
                sessionState.prevContentPaused = false;
                sessionState.ignoreContentPauseUntilMs = now + 1500;
              } else {
                sendCommandToRole('content', { action: 'pauseAndSeek', time: targetContent });
                sessionState.prevStreamerPaused = true;
                sessionState.prevContentPaused = true;
                sessionState.ignoreContentPauseUntilMs = now + 900;
              }
            }
          }
        }
      }

      // 2. Mirror Play/Pause from Streamer to Content
      if (!didHandleStreamerManualSeek) {
        if (now >= sessionState.ignoreStreamerPauseUntilMs) {
          if (s.paused !== sessionState.prevStreamerPaused) {
            if (s.paused && !c.paused) {
              sendCommandToRole('content', { action: 'pause' });
              sessionState.prevContentPaused = true;
            } else if (!s.paused && c.paused) {
              alignContentToStreamerNow(true);
              sessionState.prevContentPaused = false;
            }
          }
          sessionState.prevStreamerPaused = Boolean(s.paused);
        } else if (!s.paused && sessionState.prevStreamerPaused) {
          sessionState.prevStreamerPaused = false;
        }
      }

      sessionState.lastTrackedStreamerTime = s.currentTime || 0;
      sessionState.lastTrackedStreamerAtMs = now;
    } else if (updatedRole === 'content') {
      const canSeekStreamer = isArchiveSyncMode(s);

      // 1. Detect manual scrubbing on Content's native seekbar FIRST (before pause/play mirroring!)
      let didHandleContentManualSeek = false;
      if (
        sessionState.lastTrackedContentTime !== null &&
        now - sessionState.lastContentAutoSeekMs > 1200 &&
        now - sessionState.lastAdEndMs > 1800 &&
        !sessionState.episodeChangedNotice
      ) {
        const dtSec = Math.max(0, (now - sessionState.lastTrackedContentAtMs) / 1000);
        const expectedDelta = c.paused ? 0 : dtSec * (c.playbackRate || 1);
        const contentJump = (c.currentTime || 0) - sessionState.lastTrackedContentTime;
        const isSlowAutoSeekCompletion =
          sessionState.lastContentAutoSeekTarget !== null &&
          now - sessionState.lastContentAutoSeekMs < 3500 &&
          Math.abs((c.currentTime || 0) - sessionState.lastContentAutoSeekTarget) <= 4.0;
        if (Math.abs(contentJump - expectedDelta) > 2.2) {
          if (isSlowAutoSeekCompletion) {
            sessionState.lastContentAutoSeekTarget = null;
          } else if (canSeekStreamer) {
            // Archive / Local video mode: ALWAYS mirror Content's manual seek onto Streamer!
            const rawTargetStreamer = (c.currentTime || 0) - sessionState.targetOffsetSeconds;
            const maxStreamer = s.duration > 0 ? Math.max(0, s.duration - 0.5) : Infinity;
            const targetStreamer = Math.max(0, Math.min(maxStreamer, rawTargetStreamer));
            didHandleContentManualSeek = true;
            sessionState.lastContentAutoSeekTarget = null;
            sessionState.lastAutoSeekMs = now;
            sessionState.lastStreamerAutoSeekMs = now;
            if (!c.paused) {
              armPostSeekSettle(now);
              sendCommandToRole('streamer', { action: 'seekAndPlay', time: targetStreamer });
              sessionState.prevStreamerPaused = false;
              sessionState.prevContentPaused = false;
              sessionState.ignoreStreamerPauseUntilMs = now + 1200;
            } else {
              sendCommandToRole('streamer', { action: 'pauseAndSeek', time: targetStreamer });
              sessionState.prevStreamerPaused = true;
              sessionState.prevContentPaused = true;
              sessionState.ignoreStreamerPauseUntilMs = now + 900;
            }
          } else {
            // True Live stream mode (non-local): Streamer cannot be scrubbed, so align Content back to Streamer
            didHandleContentManualSeek = true;
            alignContentToStreamerNow(!c.paused);
          }
        }
      }

      // 2. Mirror Play/Pause from Content to Streamer (skipping alignContentToStreamerNow if manual seek just occurred!)
      if (!didHandleContentManualSeek) {
        if (now >= sessionState.ignoreContentPauseUntilMs) {
          if (c.paused !== sessionState.prevContentPaused) {
            if (c.paused && !s.paused) {
              sendCommandToRole('streamer', { action: 'pause' });
              sessionState.prevStreamerPaused = true;
            } else if (!c.paused && s.paused) {
              if (canSeekStreamer && now - sessionState.lastAutoSeekMs < 2500) {
                // Content just finished a paused scrub and resumed; play Streamer at its newly-mirrored position without pulling Content back!
                sendCommandToRole('streamer', { action: 'play' });
                sessionState.prevStreamerPaused = false;
                sessionState.ignoreStreamerPauseUntilMs = now + 1000;
              } else if (canSeekStreamer) {
                // Archive / Local: align Streamer to Content when Content resumes, so Content's position is authoritative
                const rawTargetStreamer = (c.currentTime || 0) - sessionState.targetOffsetSeconds;
                const maxStreamer = s.duration > 0 ? Math.max(0, s.duration - 0.5) : Infinity;
                const targetStreamer = Math.max(0, Math.min(maxStreamer, rawTargetStreamer));
                if (Math.abs((s.currentTime || 0) - targetStreamer) > 0.8) {
                  sessionState.lastAutoSeekMs = now;
                  sessionState.lastStreamerAutoSeekMs = now;
                  sendCommandToRole('streamer', { action: 'seekAndPlay', time: targetStreamer });
                } else {
                  sendCommandToRole('streamer', { action: 'play' });
                }
                sessionState.prevStreamerPaused = false;
                sessionState.ignoreStreamerPauseUntilMs = now + 1000;
              } else {
                sendCommandToRole('streamer', { action: 'play' });
                sessionState.prevStreamerPaused = false;
                alignContentToStreamerNow(true);
              }
            }
          }
          sessionState.prevContentPaused = Boolean(c.paused);
        } else if (!c.paused && sessionState.prevContentPaused) {
          // Content finished buffering and began playing during suppression window; record it without firing commands
          sessionState.prevContentPaused = false;
        }
      }

      sessionState.lastTrackedContentTime = c.currentTime || 0;
      sessionState.lastTrackedContentAtMs = now;
    }

    // Drift Alignment Direction:
    // - Archive / Local Mode -> sync Streamer to Content (keeps movie/anime Content 100% smooth!)
    // - Live Stream Mode -> sync Content to Streamer (streamer cannot be scrubbed; never micro-rewind Content)
    const bothFresh = areBothReportsFresh(now, 650);
    const contentAutoSeekInFlight =
      sessionState.lastContentAutoSeekTarget !== null &&
      now - sessionState.lastContentAutoSeekMs < 3500 &&
      Math.abs((c.currentTime || 0) - sessionState.lastContentAutoSeekTarget) > 8;
    const streamerAutoSeekInFlight =
      sessionState.lastStreamerAutoSeekTarget !== null &&
      now - sessionState.lastStreamerAutoSeekMs < 3500 &&
      Math.abs((s.currentTime || 0) - sessionState.lastStreamerAutoSeekTarget) > 8;
    if (!s.paused && !c.paused && !s.buffering && !c.buffering && !s.smoothAdjusting && !c.smoothAdjusting && bothFresh && !contentAutoSeekInFlight && !streamerAutoSeekInFlight) {
      const estStreamer = getEstimatedStreamerTime(now);
      const estContent = getEstimatedContentTime(now);
      const expectedContent = estStreamer + sessionState.targetOffsetSeconds;
      const expectedStreamer = estContent - sessionState.targetOffsetSeconds;
      const drift = estContent - expectedContent; // >0: Content ahead / Streamer behind; <0: Content behind / Streamer ahead
      const archiveMode = isArchiveSyncMode(s);

      if (archiveMode) {
        if (expectedStreamer >= 0 && (s.duration <= 0 || expectedStreamer < s.duration)) {
          const inSettleWindow =
            now < sessionState.postSeekSettleUntilMs &&
            sessionState.postSeekSettleCount < 2 &&
            now - sessionState.lastStreamerAutoSeekMs > 1200 &&
            now - sessionState.lastContentAutoSeekMs > 1200;

          if (inSettleWindow && Math.abs(drift) > 0.35) {
            sessionState.postSeekSettleCount += 1;
            sessionState.sustainedDriftCount = 0;
            sessionState.sustainedDriftDir = 0;
            sessionState.lastAutoSeekMs = now;
            sessionState.lastStreamerAutoSeekMs = now;
            if (Math.abs(drift) >= 2.2) {
              sendCommandToRole('streamer', { action: 'seek', time: expectedStreamer });
            } else {
              sendCommandToRole('streamer', {
                action: 'nudge',
                delta: drift,
                targetTime: expectedStreamer,
                effectiveDelta: drift,
                mode: 'smooth'
              });
            }
          } else if (
            now >= sessionState.postSeekSettleUntilMs &&
            now - sessionState.lastAutoSeekMs > 5000 &&
            now - sessionState.lastStreamerAutoSeekMs > 5000 &&
            now - sessionState.lastContentAutoSeekMs > 5000
          ) {
            const needCorrection = drift < -1.2 || drift > 1.0;
            if (needCorrection) {
              const dir = drift > 0 ? 1 : -1;
              if (sessionState.sustainedDriftDir !== dir || now - sessionState.lastDriftSampleAtMs > 4000) {
                sessionState.sustainedDriftDir = dir;
                sessionState.sustainedDriftCount = 1;
                sessionState.lastDriftSampleAtMs = now;
              } else if (now - sessionState.lastDriftSampleAtMs >= 450) {
                sessionState.sustainedDriftCount += 1;
                sessionState.lastDriftSampleAtMs = now;
              }

              const requiredCount = dir > 0 ? 4 : 5;
              if (sessionState.sustainedDriftCount >= requiredCount) {
                sessionState.sustainedDriftCount = 0;
                sessionState.sustainedDriftDir = 0;
                sessionState.lastAutoSeekMs = now;
                sessionState.lastStreamerAutoSeekMs = now;
                if (drift <= -3.5 || drift >= 2.5) {
                  sendCommandToRole('streamer', { action: 'seek', time: expectedStreamer });
                } else {
                  sendCommandToRole('streamer', {
                    action: 'nudge',
                    delta: drift,
                    targetTime: expectedStreamer,
                    effectiveDelta: drift,
                    mode: 'smooth'
                  });
                }
              }
            } else {
              sessionState.sustainedDriftCount = 0;
              sessionState.sustainedDriftDir = 0;
            }
          }
        } else {
          sessionState.sustainedDriftCount = 0;
          sessionState.sustainedDriftDir = 0;
        }
      } else if (expectedContent >= 0 && (c.duration <= 0 || expectedContent < c.duration)) {
        const inSettleWindow =
          now < sessionState.postSeekSettleUntilMs &&
          sessionState.postSeekSettleCount < 2 &&
          now - sessionState.lastContentAutoSeekMs > 1200;

        if (inSettleWindow && drift < -0.35) {
          sessionState.postSeekSettleCount += 1;
          sessionState.sustainedDriftCount = 0;
          sessionState.sustainedDriftDir = 0;
          sessionState.lastAutoSeekMs = now;
          sessionState.lastContentAutoSeekMs = now;
          if (drift <= -2.2) {
            sendCommandToRole('content', { action: 'seek', time: expectedContent });
          } else {
            sendCommandToRole('content', {
              action: 'nudge',
              delta: -drift,
              targetTime: expectedContent,
              effectiveDelta: -drift,
              mode: 'smooth'
            });
          }
        } else if (
          now >= sessionState.postSeekSettleUntilMs &&
          now - sessionState.lastAutoSeekMs > 5000 &&
          now - sessionState.lastContentAutoSeekMs > 5000
        ) {
          const needCorrection = drift < -1.0 || drift > 1.5;
          if (needCorrection) {
            const dir = drift < 0 ? -1 : 1;
            if (sessionState.sustainedDriftDir !== dir || now - sessionState.lastDriftSampleAtMs > 4000) {
              sessionState.sustainedDriftDir = dir;
              sessionState.sustainedDriftCount = 1;
              sessionState.lastDriftSampleAtMs = now;
            } else if (now - sessionState.lastDriftSampleAtMs >= 450) {
              sessionState.sustainedDriftCount += 1;
              sessionState.lastDriftSampleAtMs = now;
            }

            const requiredCount = dir < 0 ? 4 : 5;
            if (sessionState.sustainedDriftCount >= requiredCount) {
              sessionState.sustainedDriftCount = 0;
              sessionState.sustainedDriftDir = 0;
              sessionState.lastAutoSeekMs = now;
              sessionState.lastContentAutoSeekMs = now;
              if (drift <= -2.5 || drift > 4.0) {
                sendCommandToRole('content', { action: 'seek', time: expectedContent });
              } else {
                sendCommandToRole('content', {
                  action: 'nudge',
                  delta: -drift,
                  targetTime: expectedContent,
                  effectiveDelta: -drift,
                  mode: 'smooth'
                });
              }
            }
          } else {
            sessionState.sustainedDriftCount = 0;
            sessionState.sustainedDriftDir = 0;
          }
        }
      } else {
        sessionState.sustainedDriftCount = 0;
        sessionState.sustainedDriftDir = 0;
      }
    } else {
      sessionState.sustainedDriftCount = 0;
      sessionState.sustainedDriftDir = 0;
    }
  } else {
    sessionState.sustainedDriftCount = 0;
    sessionState.sustainedDriftDir = 0;
    sessionState.prevStreamerPaused = Boolean(s.paused);
    sessionState.prevContentPaused = Boolean(c.paused);
    if (updatedRole === 'streamer' && s.hasVideo) {
      sessionState.lastTrackedStreamerTime = s.currentTime || 0;
      sessionState.lastTrackedStreamerAtMs = now;
    } else if (updatedRole === 'content' && c.hasVideo) {
      sessionState.lastTrackedContentTime = c.currentTime || 0;
      sessionState.lastTrackedContentAtMs = now;
    }
  }
}

async function arrangeWindowsSideBySide(ratio = 0.45, screenBounds = null) {
  const sTabId = sessionState.streamerTabId;
  const cTabId = sessionState.contentTabId;
  if (!sTabId || !cTabId) {
    return {
      ok: false,
      error: '先に配信側のタブで「🎙配信枠」、本編側のタブで「🎬本編枠」を設定してください。'
    };
  }

  try {
    const sTab = await chrome.tabs.get(sTabId);
    const cTab = await chrome.tabs.get(cTabId);

    const availLeft = screenBounds && Number.isFinite(screenBounds.availLeft) ? screenBounds.availLeft : 0;
    const availTop = screenBounds && Number.isFinite(screenBounds.availTop) ? screenBounds.availTop : 0;
    const availWidth =
      screenBounds && screenBounds.availWidth >= 800 ? screenBounds.availWidth : 1920;
    const availHeight =
      screenBounds && screenBounds.availHeight >= 500 ? screenBounds.availHeight : 1040;

    const borderPad = 7;
    const leftWidth = Math.round(availWidth * ratio);
    const rightWidth = availWidth - leftWidth;

    const leftRect = {
      left: availLeft - borderPad,
      top: availTop,
      width: leftWidth + borderPad * 2,
      height: availHeight + borderPad
    };

    const rightRect = {
      left: availLeft + leftWidth - borderPad,
      top: availTop,
      width: rightWidth + borderPad * 2,
      height: availHeight + borderPad
    };

    await chrome.windows.update(sTab.windowId, {
      state: 'normal',
      ...leftRect,
      focused: true
    });
    await chrome.tabs.update(sTabId, { active: true });

    if (cTab.windowId === sTab.windowId) {
      await chrome.windows.create({
        tabId: cTabId,
        ...rightRect,
        focused: true
      });
    } else {
      await chrome.windows.update(cTab.windowId, {
        state: 'normal',
        ...rightRect,
        focused: true
      });
      await chrome.tabs.update(cTabId, { active: true });
    }

    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender && sender.id && sender.id !== chrome.runtime.id) return false;
  if (!msg || typeof msg !== 'object') return false;
  const senderTabId = sender.tab ? sender.tab.id : null;

  switch (msg.type) {
    case 'extension:setEnabled': {
      sessionState.extensionEnabled = Boolean(msg.enabled);
      if (!sessionState.extensionEnabled) {
        sessionState.overlayActive = false;
        sessionState.chatOverlayActive = false;
        sessionState.syncLocked = false;
        sessionState.ocrWaitingForStart = false;
      }
      persistSessionState();
      updateToolbarBadge();
      broadcastSessionToAllTabs();
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'tab:reportState': {
      if (!senderTabId) break;

      if (msg.claimedRole === 'streamer' && !sessionState.streamerTabId) {
        sessionState.streamerTabId = senderTabId;
      } else if (msg.claimedRole === 'content' && !sessionState.contentTabId) {
        sessionState.contentTabId = senderTabId;
      }

      if (msg.state && msg.state.hasVideo) {
        const plat = msg.state.platform;
        if (plat === 'prime' && !sessionState.contentTabId && senderTabId !== sessionState.streamerTabId) {
          sessionState.contentTabId = senderTabId;
          persistSessionState();
        } else if (plat === 'youtube' && !sessionState.streamerTabId && senderTabId !== sessionState.contentTabId) {
          sessionState.streamerTabId = senderTabId;
          persistSessionState();
        }
      }

      if (msg.savedOcrRect && !sessionState.ocrNormalizedRect) {
        sessionState.ocrNormalizedRect = msg.savedOcrRect;
      }

      if (sessionState.extensionEnabled) {
        const nowReport = Date.now();
        const reportAtMs =
          typeof msg.reportedAtMs === 'number' && Number.isFinite(msg.reportedAtMs)
            ? Math.min(nowReport, Math.max(nowReport - 400, msg.reportedAtMs))
            : nowReport;
        if (senderTabId === sessionState.streamerTabId) {
          sessionState.streamer = { ...sessionState.streamer, ...msg.state };
          sessionState.lastStreamerReportAtMs = reportAtMs;
          updateRoleMediaKeyAndResetIfChanged('streamer', sessionState.streamer);
          evaluateAdAndSync('streamer');
          broadcastSessionToActiveTabs();
        } else if (senderTabId === sessionState.contentTabId) {
          sessionState.content = { ...sessionState.content, ...msg.state };
          sessionState.lastContentReportAtMs = reportAtMs;
          updateRoleMediaKeyAndResetIfChanged('content', sessionState.content);
          evaluateAdAndSync('content');
          broadcastSessionToActiveTabs();
        }
      }

      const assignedRole =
        senderTabId === sessionState.streamerTabId
          ? 'streamer'
          : senderTabId === sessionState.contentTabId
          ? 'content'
          : null;

      sendResponse({
        ok: true,
        myRole: assignedRole,
        session: getPublicSessionSnapshot()
      });
      return false;
    }

    case 'tab:assignRole': {
      const targetTabId = msg.tabId || senderTabId;
      if (!targetTabId) {
        sendResponse({ ok: false });
        return false;
      }
      if (msg.role === 'streamer') {
        const prevStreamerTab = sessionState.streamerTabId;
        if (prevStreamerTab !== null && prevStreamerTab !== targetTabId) {
          clearRoleSlot('streamer');
        }
        sessionState.streamerTabId = targetTabId;
        if (sessionState.contentTabId === targetTabId) {
          clearRoleSlot('content');
        }
        if (msg.initialState) {
          const nowAssign = Date.now();
          sessionState.streamer = { ...sessionState.streamer, ...msg.initialState };
          sessionState.lastStreamerReportAtMs = nowAssign;
          sessionState.prevStreamerPaused = Boolean(sessionState.streamer.paused);
          sessionState.prevStreamerTime = Number(sessionState.streamer.currentTime) || 0;
          sessionState.lastTrackedStreamerTime = sessionState.prevStreamerTime;
          sessionState.lastTrackedStreamerAtMs = nowAssign;
          updateRoleMediaKeyAndResetIfChanged('streamer', sessionState.streamer);
        }
      } else if (msg.role === 'content') {
        const prevContentTab = sessionState.contentTabId;
        if (prevContentTab !== null && prevContentTab !== targetTabId) {
          clearRoleSlot('content');
        }
        sessionState.contentTabId = targetTabId;
        if (sessionState.streamerTabId === targetTabId) {
          clearRoleSlot('streamer');
        }
        if (msg.initialState) {
          const nowAssign = Date.now();
          sessionState.content = { ...sessionState.content, ...msg.initialState };
          sessionState.lastContentReportAtMs = nowAssign;
          sessionState.prevContentPaused = Boolean(sessionState.content.paused);
          if (sessionState.content.url) sessionState.prevContentUrl = sessionState.content.url;
          if (sessionState.content.title) sessionState.prevContentTitle = sessionState.content.title;
          sessionState.prevContentTime = Number(sessionState.content.currentTime) || 0;
          sessionState.prevContentDuration = Number(sessionState.content.duration) || 0;
          sessionState.lastTrackedContentTime = sessionState.prevContentTime;
          sessionState.lastTrackedContentAtMs = nowAssign;
          updateRoleMediaKeyAndResetIfChanged('content', sessionState.content);
        }
      } else if (msg.role === 'clear') {
        if (sessionState.streamerTabId === targetTabId) {
          clearRoleSlot('streamer');
        }
        if (sessionState.contentTabId === targetTabId) {
          clearRoleSlot('content');
        }
      }
      persistSessionState();
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true, myRole: msg.role, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'session:get': {
      sendResponse({
        ok: true,
        myTabId: senderTabId,
        myRole:
          senderTabId && senderTabId === sessionState.streamerTabId
            ? 'streamer'
            : senderTabId && senderTabId === sessionState.contentTabId
            ? 'content'
            : null,
        session: getPublicSessionSnapshot()
      });
      return false;
    }

    case 'master:playPause': {
      // During 00:00 wait or negative-offset start wait, only toggle Streamer playback so Content stays paused waiting!
      if (sessionState.ocrWaitingForStart || sessionState.waitingForPositiveContentStart) {
        const streamerAction = sessionState.streamer.hasVideo && !sessionState.streamer.paused ? 'pause' : 'play';
        sessionState.prevStreamerPaused = streamerAction === 'pause';
        sendCommandToRole('streamer', { action: streamerAction });
        broadcastSessionToActiveTabs();
        sendResponse({ ok: true, session: getPublicSessionSnapshot() });
        return false;
      }

      const bothPlaying =
        sessionState.streamer.hasVideo &&
        sessionState.content.hasVideo &&
        !sessionState.streamer.paused &&
        !sessionState.content.paused;
      const action = bothPlaying ? 'pause' : 'play';
      const wasEpisodeChanged = Boolean(sessionState.episodeChangedNotice);

      sessionState.prevStreamerPaused = action === 'pause';
      sessionState.prevContentPaused = action === 'pause';
      if (action === 'play') {
        sessionState.nextEpisodeHoldUntilMs = 0;
        if (wasEpisodeChanged && sessionState.streamer.hasVideo && sessionState.content.hasVideo) {
          const nowPlay = Date.now();
          const estStreamer = getEstimatedStreamerTime(nowPlay);
          const estContent = getEstimatedContentTime(nowPlay);
          const fixedNudge = Number(sessionState.cumulativeNudge) || 0;
          if (estContent <= Math.max(3.0, Math.max(0, fixedNudge) + 2.0)) {
            sessionState.episodeChangedNotice = false;
            sessionState.syncLocked = true;
            sessionState.lastSyncLockAtMs = nowPlay;
            sessionState.targetOffsetSeconds = fixedNudge - estStreamer;
          }
        }
      }

      if (action === 'play' && sessionState.syncLocked) {
        if (!wasEpisodeChanged && !sessionState.waitingForPositiveContentStart && isArchiveSyncMode()) {
          sendCommandToRole('content', { action: 'play' });
          alignStreamerToContentNow(true, 0.45);
        } else {
          sendCommandToRole('streamer', { action: 'play' });
          alignContentToStreamerNow(true, wasEpisodeChanged ? 0.2 : 0.45);
        }
        if (wasEpisodeChanged) persistSessionState();
      } else {
        sendCommandToRole('streamer', { action });
        sendCommandToRole('content', { action });
      }
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'master:resyncToLockedOffset': {
      const wasEpisodeChanged = Boolean(sessionState.episodeChangedNotice);
      const nowResync = Date.now();
      const estStreamer = getEstimatedStreamerTime(nowResync);
      const estContent = getEstimatedContentTime(nowResync);
      const fixedNudge = Number(sessionState.cumulativeNudge) || 0;
      sessionState.ocrWaitingForStart = false;
      sessionState.episodeChangedNotice = false;
      sessionState.syncLocked = true;
      sessionState.lastSyncLockAtMs = nowResync;
      sessionState.sustainedDriftCount = 0;
      sessionState.sustainedDriftDir = 0;
      sessionState.prevStreamerPaused = false;
      sessionState.prevContentPaused = false;
      const atNextEpisodeHead = wasEpisodeChanged && estContent <= Math.max(3.0, Math.max(0, fixedNudge) + 2.0);
      if (atNextEpisodeHead) {
        sessionState.targetOffsetSeconds = fixedNudge - estStreamer;
      }
      if (!atNextEpisodeHead && !sessionState.waitingForPositiveContentStart && isArchiveSyncMode()) {
        sendCommandToRole('content', { action: 'play' });
        alignStreamerToContentNow(true, 0.25);
      } else {
        sendCommandToRole('streamer', { action: 'play' });
        alignContentToStreamerNow(true, 0.25);
      }
      persistSessionState();
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'master:seekRelative': {
      const delta = Number(msg.delta) || 0;
      const nowSeek = Date.now();
      sessionState.lastAutoSeekMs = nowSeek;
      sessionState.lastStreamerAutoSeekMs = nowSeek;
      sessionState.lastContentAutoSeekMs = nowSeek;
      sendCommandToRole('streamer', { action: 'seekRelative', delta });

      if (sessionState.ocrWaitingForStart) {
        // During 00:00 wait, keep Content parked at wait position instead of seeking Content relative to 0
        const waitPos = Math.max(0, Number(sessionState.cumulativeNudge) || 0);
        sessionState.prevContentPaused = true;
        sendCommandToRole('content', { action: 'pauseAndSeek', time: waitPos });
      } else if (sessionState.syncLocked) {
        const nextStreamer = Math.max(0, (sessionState.streamer.currentTime || 0) + delta);
        const rawExpected = nextStreamer + sessionState.targetOffsetSeconds;
        if (rawExpected < 0) {
          sessionState.waitingForPositiveContentStart = true;
          sessionState.prevContentPaused = true;
          sendCommandToRole('content', { action: 'pauseAndSeek', time: 0 });
        } else if (sessionState.waitingForPositiveContentStart) {
          sessionState.waitingForPositiveContentStart = false;
          const act = !sessionState.streamer.paused ? 'seekAndPlay' : 'pauseAndSeek';
          sendCommandToRole('content', { action: act, time: rawExpected });
          if (act === 'seekAndPlay') {
            sessionState.prevContentPaused = false;
            sessionState.ignoreContentPauseUntilMs = nowSeek + 2500;
          } else {
            sessionState.prevContentPaused = true;
          }
        } else {
          sendCommandToRole('content', { action: 'seekRelative', delta });
        }
      } else {
        sendCommandToRole('content', { action: 'seekRelative', delta });
      }
      persistSessionState();
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true });
      return false;
    }

    case 'master:toggleSyncLock': {
      const wasEpisodeChanged = Boolean(sessionState.episodeChangedNotice);
      sessionState.syncLocked = !sessionState.syncLocked;
      sessionState.ocrWaitingForStart = false;
      sessionState.episodeChangedNotice = false;
      sessionState.waitingForPositiveContentStart = false;
      sessionState.sustainedDriftCount = 0;
      sessionState.sustainedDriftDir = 0;
      sessionState.prevStreamerPaused = Boolean(sessionState.streamer.paused);
      sessionState.prevContentPaused = Boolean(sessionState.content.paused);
      if (sessionState.syncLocked && sessionState.streamer.hasVideo && sessionState.content.hasVideo) {
        const nowLock = Date.now();
        sessionState.lastSyncLockAtMs = nowLock;
        const estStreamer = getEstimatedStreamerTime(nowLock);
        const estContent = getEstimatedContentTime(nowLock);
        const fixedNudge = Number(sessionState.cumulativeNudge) || 0;
        if (wasEpisodeChanged && estContent <= Math.max(3.0, Math.max(0, fixedNudge) + 2.0)) {
          // Next episode parked at episode head: preserve fixed nudge from previous episode without double-adding
          sessionState.targetOffsetSeconds = fixedNudge - estStreamer;
          alignContentToStreamerNow(!sessionState.streamer.paused, 0.25);
        } else {
          sessionState.targetOffsetSeconds = estContent - estStreamer;
        }
      }
      persistSessionState();
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'master:lockCurrentOffset': {
      const wasEpisodeChanged = Boolean(sessionState.episodeChangedNotice);
      const nowLock = Date.now();
      const estStreamer = getEstimatedStreamerTime(nowLock);
      const estContent = getEstimatedContentTime(nowLock);
      const fixedNudge = Number(sessionState.cumulativeNudge) || 0;
      sessionState.syncLocked = true;
      sessionState.lastSyncLockAtMs = nowLock;
      sessionState.ocrWaitingForStart = false;
      sessionState.episodeChangedNotice = false;
      sessionState.waitingForPositiveContentStart = false;
      sessionState.sustainedDriftCount = 0;
      sessionState.sustainedDriftDir = 0;
      sessionState.prevStreamerPaused = Boolean(sessionState.streamer.paused);
      sessionState.prevContentPaused = Boolean(sessionState.content.paused);
      if (wasEpisodeChanged && estContent <= Math.max(3.0, Math.max(0, fixedNudge) + 2.0)) {
        sessionState.targetOffsetSeconds = fixedNudge - estStreamer;
        alignContentToStreamerNow(!sessionState.streamer.paused, 0.25);
      } else {
        sessionState.targetOffsetSeconds = estContent - estStreamer;
      }
      persistSessionState();
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'master:nudge':
    case 'master:setNudge': {
      const isSetMode = msg.type === 'master:setNudge';
      let delta = 0;
      let nextNudge = Number(sessionState.cumulativeNudge) || 0;
      if (isSetMode) {
        const targetNudge = Number(msg.value);
        if (!Number.isFinite(targetNudge)) {
          sendResponse({ ok: false, error: 'Invalid nudge value' });
          return false;
        }
        delta = targetNudge - nextNudge;
        nextNudge = targetNudge;
      } else {
        delta = Number(msg.delta) || 0;
        nextNudge += delta;
      }

      if (msg.method) sessionState.nudgeMethod = msg.method;
      sessionState.cumulativeNudge = nextNudge;
      sessionState.sustainedDriftCount = 0;
      sessionState.sustainedDriftDir = 0;
      const nowNudge = Date.now();

      if (sessionState.ocrWaitingForStart) {
        // Keep waiting paused at 00:00 (or shifted positive wait position)
        const waitPos = Math.max(0, nextNudge);
        sessionState.lastAutoSeekMs = nowNudge;
        sessionState.lastContentAutoSeekMs = nowNudge;
        sessionState.prevContentPaused = true;
        sendCommandToRole('content', { action: 'pauseAndSeek', time: waitPos });
      } else if (sessionState.syncLocked) {
        const wasWaitingPos = Boolean(sessionState.waitingForPositiveContentStart);
        sessionState.targetOffsetSeconds += delta;
        const estStreamerTime = getEstimatedStreamerTime(nowNudge);
        const rawExpected = estStreamerTime + sessionState.targetOffsetSeconds;
        sessionState.lastAutoSeekMs = nowNudge;
        sessionState.lastContentAutoSeekMs = nowNudge;

        if (rawExpected < 0) {
          sessionState.waitingForPositiveContentStart = true;
          sessionState.prevContentPaused = true;
          sendCommandToRole('content', { action: 'pauseAndSeek', time: 0 });
        } else if (wasWaitingPos) {
          sessionState.waitingForPositiveContentStart = false;
          const act = !sessionState.streamer.paused ? 'seekAndPlay' : 'pauseAndSeek';
          sendCommandToRole('content', { action: act, time: rawExpected });
          if (act === 'seekAndPlay') {
            sessionState.prevContentPaused = false;
            sessionState.ignoreContentPauseUntilMs = nowNudge + 2500;
          } else {
            sessionState.prevContentPaused = true;
          }
        } else if (Math.abs(delta) > 0.001 || Math.abs(rawExpected - getEstimatedContentTime(nowNudge)) > 0.15) {
          const effectiveDelta = rawExpected - getEstimatedContentTime(nowNudge);
          const useInstant =
            sessionState.nudgeMethod === 'instant' ||
            Boolean(sessionState.content.paused) ||
            Math.abs(delta) >= 0.8 ||
            Math.abs(effectiveDelta) >= 1.5;
          if (useInstant) {
            sessionState.ignoreContentPauseUntilMs = nowNudge + 1200;
            armPostSeekSettle(nowNudge);
          }
          sendCommandToRole('content', {
            action: 'nudge',
            delta,
            targetTime: rawExpected,
            effectiveDelta,
            mode: useInstant ? 'instant' : 'smooth'
          });
        }
      } else {
        sessionState.targetOffsetSeconds += delta;
        if (Math.abs(delta) > 0.001 && sessionState.content.hasVideo) {
          sessionState.lastAutoSeekMs = nowNudge;
          sessionState.lastContentAutoSeekMs = nowNudge;
          const nudgeMode = isSetMode && Math.abs(delta) > 1.5 ? 'instant' : sessionState.nudgeMethod;
          sendCommandToRole('content', {
            action: 'nudge',
            delta,
            mode: nudgeMode
          });
        }
      }

      persistSessionState();
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'master:armZeroTimerWait': {
      sessionState.ocrWaitingForStart = true;
      sessionState.episodeChangedNotice = false;
      sessionState.waitingForPositiveContentStart = false;
      sessionState.syncLocked = false;
      if (msg.ocrNormalizedRect) {
        sessionState.ocrNormalizedRect = msg.ocrNormalizedRect;
      }
      const fixedNudge = Number(sessionState.cumulativeNudge) || 0;
      const waitPos = Math.max(0, fixedNudge);
      const nowArm = Date.now();
      const c = sessionState.content || {};
      const onOldEpisodeEndScreen =
        Boolean(msg.autoFromWatcher) &&
        c.hasVideo &&
        (Boolean(c.ended) ||
          (c.duration > 60 && (c.currentTime || 0) >= Math.max(60, waitPos + 30)));
      sessionState.lastAutoSeekMs = nowArm;
      if (!onOldEpisodeEndScreen) {
        sessionState.lastContentAutoSeekMs = nowArm;
        sessionState.prevContentPaused = true;
        sendCommandToRole('content', { action: 'pauseAndSeek', time: waitPos });
      }
      persistSessionState();
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'master:startFromOcrTrigger': {
      const timerSeconds = Number(msg.seconds) || 0;
      const fixedNudge = Number(sessionState.cumulativeNudge) || 0;
      const nowTrig = Date.now();
      const captureDelaySec =
        !sessionState.streamer.paused && typeof msg.capturedAtMs === 'number'
          ? Math.max(0, Math.min(2.0, (nowTrig - msg.capturedAtMs) / 1000)) * (sessionState.streamer.playbackRate || 1)
          : 0;
      const hasExactStreamerAtCap =
        typeof msg.streamerTimeAtCapture === 'number' && Number.isFinite(msg.streamerTimeAtCapture);
      const estStreamer = hasExactStreamerAtCap
        ? msg.streamerTimeAtCapture + captureDelaySec
        : getEstimatedStreamerTime(nowTrig);
      const effectiveContent = timerSeconds + captureDelaySec + fixedNudge;
      sessionState.ocrWaitingForStart = false;
      sessionState.episodeChangedNotice = false;
      sessionState.nextEpisodeHoldUntilMs = 0;
      sessionState.lastAutoSeekMs = nowTrig;
      sessionState.lastContentAutoSeekMs = nowTrig;
      sessionState.lastSyncLockAtMs = nowTrig;
      sessionState.sustainedDriftCount = 0;
      sessionState.sustainedDriftDir = 0;
      sessionState.targetOffsetSeconds = effectiveContent - estStreamer;
      sessionState.syncLocked = true;
      sessionState.prevStreamerPaused = Boolean(sessionState.streamer.paused);
      if (msg.ocrNormalizedRect) {
        sessionState.ocrNormalizedRect = msg.ocrNormalizedRect;
      }
      if (effectiveContent >= 0) {
        sessionState.waitingForPositiveContentStart = false;
        sessionState.prevContentPaused = false;
        armPostSeekSettle(nowTrig);
        persistSessionState();
        sendCommandToRole('content', { action: 'seekAndPlay', time: effectiveContent });
        sessionState.ignoreContentPauseUntilMs = Date.now() + 2500;
      } else {
        sessionState.waitingForPositiveContentStart = true;
        sessionState.prevContentPaused = true;
        persistSessionState();
        sendCommandToRole('content', { action: 'pauseAndSeek', time: 0 });
        sessionState.ignoreContentPauseUntilMs = Date.now() + 1200;
      }
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'master:syncToTimerSeconds': {
      const timerSeconds = Number(msg.seconds);
      if (!Number.isNaN(timerSeconds) && timerSeconds >= 0) {
        const fixedNudge = Number(sessionState.cumulativeNudge) || 0;
        const nowSync = Date.now();
        const captureDelaySec =
          !sessionState.streamer.paused && typeof msg.capturedAtMs === 'number'
            ? Math.max(0, Math.min(2.0, (nowSync - msg.capturedAtMs) / 1000)) * (sessionState.streamer.playbackRate || 1)
            : 0;
        const hasExactStreamerAtCap =
          typeof msg.streamerTimeAtCapture === 'number' && Number.isFinite(msg.streamerTimeAtCapture);
        const estStreamer = hasExactStreamerAtCap
          ? msg.streamerTimeAtCapture + captureDelaySec
          : getEstimatedStreamerTime(nowSync);
        const effectiveContent = timerSeconds + captureDelaySec + fixedNudge;
        sessionState.ocrWaitingForStart = false;
        sessionState.episodeChangedNotice = false;
        sessionState.nextEpisodeHoldUntilMs = 0;
        sessionState.lastAutoSeekMs = nowSync;
        sessionState.lastContentAutoSeekMs = nowSync;
        sessionState.lastSyncLockAtMs = nowSync;
        sessionState.sustainedDriftCount = 0;
        sessionState.sustainedDriftDir = 0;
        sessionState.targetOffsetSeconds = effectiveContent - estStreamer;
        sessionState.syncLocked = true;
        sessionState.prevStreamerPaused = Boolean(sessionState.streamer.paused);
        if (msg.ocrNormalizedRect) {
          sessionState.ocrNormalizedRect = msg.ocrNormalizedRect;
        }
        if (effectiveContent >= 0) {
          sessionState.waitingForPositiveContentStart = false;
          sessionState.prevContentPaused = Boolean(sessionState.content.paused);
          if (!sessionState.streamer.paused) {
            armPostSeekSettle(nowSync);
          }
          persistSessionState();
          const cmdAction = !sessionState.streamer.paused ? 'seekAndPlay' : 'seek';
          sendCommandToRole('content', { action: cmdAction, time: effectiveContent });
          sessionState.ignoreContentPauseUntilMs = Date.now() + 2500;
        } else {
          sessionState.waitingForPositiveContentStart = true;
          sessionState.prevContentPaused = true;
          persistSessionState();
          sendCommandToRole('content', { action: 'pauseAndSeek', time: 0 });
          sessionState.ignoreContentPauseUntilMs = Date.now() + 1200;
        }
        broadcastSessionToActiveTabs();
      }
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'master:triggerRemoteOcr': {
      if (sessionState.streamerTabId) {
        const action = msg.mode === 'zeroWait' ? 'startZeroWaitOcr' : 'runSavedOcr';
        chrome.tabs
          .sendMessage(sessionState.streamerTabId, {
            type: 'player:command',
            command: { action, ocrNormalizedRect: sessionState.ocrNormalizedRect }
          })
          .catch(() => {});
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'master:setAdMode': {
      if (msg.mode) {
        sessionState.adHandlingMode = msg.mode;
      }
      persistSessionState();
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'master:setVolume': {
      const syncYoutubePlayerVol = (tabId, pct) => {
        if (!tabId || !chrome.scripting || typeof chrome.scripting.executeScript !== 'function') return;
        chrome.scripting
          .executeScript({
            target: { tabId },
            world: 'MAIN',
            func: (targetPct) => {
              const p = document.getElementById('movie_player');
              if (p && typeof p.setVolume === 'function') {
                if (targetPct > 0 && typeof p.isMuted === 'function' && p.isMuted() && typeof p.unMute === 'function') {
                  p.unMute();
                }
                p.setVolume(targetPct);
              }
              // Override YouTube's loudness normalization immediately in the same turn
              const v = document.querySelector('#movie_player video.html5-main-video, #movie_player video');
              if (v) {
                const rawVol = Math.max(0, Math.min(1, targetPct / 100));
                v.volume = rawVol;
                if (rawVol > 0 && v.muted) v.muted = false;
              }
            },
            args: [pct]
          })
          .catch(() => {});
      };

      if (typeof msg.streamerVolume === 'number') {
        const v = Math.max(0, Math.min(1, msg.streamerVolume));
        sessionState.streamerVolume = v;
        sendCommandToRole('streamer', { action: 'setVolume', volume: v });
        if (sessionState.streamer.platform === 'youtube') {
          syncYoutubePlayerVol(sessionState.streamerTabId, Math.round(v * 100));
        }
      }
      if (typeof msg.contentVolume === 'number') {
        const v = Math.max(0, Math.min(1, msg.contentVolume));
        sessionState.contentVolume = v;
        sendCommandToRole('content', { action: 'setVolume', volume: v });
        if (sessionState.content.platform === 'youtube') {
          syncYoutubePlayerVol(sessionState.contentTabId, Math.round(v * 100));
        }
      }
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'master:dismissAd': {
      sessionState.streamer.isAdPlaying = false;
      sessionState.content.isAdPlaying = false;
      sessionState.adSession.active = false;
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'master:clearVolumeForce': {
      if (msg.role === 'streamer') sessionState.streamerVolume = null;
      if (msg.role === 'content') sessionState.contentVolume = null;
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true });
      return false;
    }

    case 'tab:openLocalPlayer': {
      const localPlayerBase = chrome.runtime.getURL('local-player.html');
      const requestedUrl = typeof msg.url === 'string' ? msg.url : localPlayerBase;
      const safeUrl =
        requestedUrl === localPlayerBase || requestedUrl.startsWith(`${localPlayerBase}?`)
          ? requestedUrl
          : localPlayerBase;
      if (msg.newTab || !senderTabId) {
        chrome.tabs.create({ url: safeUrl }).catch(() => {});
      } else {
        chrome.tabs.update(senderTabId, { url: safeUrl }).catch(() => {
          chrome.tabs.create({ url: safeUrl }).catch(() => {});
        });
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'tab:openManual': {
      chrome.tabs.create({ url: chrome.runtime.getURL('manual.html') }).catch(() => {});
      sendResponse({ ok: true });
      return false;
    }

    case 'layout:sideBySide': {
      if (sessionState.overlayActive) {
        sessionState.overlayActive = false;
        broadcastSessionToActiveTabs();
      }
      arrangeWindowsSideBySide(msg.ratio || 0.45, msg.screenBounds).then(sendResponse);
      return true;
    }

    case 'layout:togglePipOverlay': {
      if (msg.mode === 'inpage-overlay') {
        if (!sessionState.streamerTabId || !sessionState.contentTabId) {
          sendResponse({
            ok: false,
            error: '透過オーバーレイを使うには、先に配信枠タブと本編枠タブの両方を設定してください。'
          });
          return false;
        }
        sessionState.overlayActive =
          typeof msg.force === 'boolean' ? msg.force : !sessionState.overlayActive;
        broadcastSessionToActiveTabs();
        if (sessionState.overlayActive && sessionState.contentTabId) {
          chrome.tabs.get(sessionState.contentTabId, (tab) => {
            if (tab) {
              chrome.windows.update(tab.windowId, { state: 'maximized', focused: true }).catch(() => {});
              chrome.tabs.update(sessionState.contentTabId, { active: true }).catch(() => {});
            }
          });
        }
      } else if (msg.mode === 'pip-relay') {
        sessionState.pipRelayActive = typeof msg.active === 'boolean' ? msg.active : !sessionState.pipRelayActive;
        broadcastSessionToActiveTabs();
      } else if (sessionState.streamerTabId) {
        sendCommandToRole('streamer', { action: 'togglePip' });
      }
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'pip:entered': {
      // Once streamer enters PiP, bring the Content tab forward so the floating PiP sits over Content!
      if (sessionState.contentTabId) {
        chrome.tabs.get(sessionState.contentTabId, (tab) => {
          if (tab) {
            chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
            chrome.tabs.update(sessionState.contentTabId, { active: true }).catch(() => {});
          }
        });
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'pip:failed': {
      // Chrome blocks requestPictureInPicture() when triggered from another tab without user gesture.
      // Focus streamer tab so user can click PiP directly, or offer overlay.
      if (sessionState.streamerTabId) {
        chrome.tabs.get(sessionState.streamerTabId, (tab) => {
          if (tab) {
            chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
            chrome.tabs.update(sessionState.streamerTabId, { active: true }).catch(() => {});
          }
        });
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'overlay:setCropMode': {
      sessionState.overlayCropToOcr = Boolean(msg.cropToOcr);
      broadcastSessionToActiveTabs();
      sendResponse({ ok: true });
      return false;
    }

    case 'chatOverlay:toggle': {
      const nextActive =
        typeof msg.force === 'boolean' ? msg.force : !sessionState.chatOverlayActive;
      if (nextActive) {
        if (!sessionState.streamerTabId || !sessionState.contentTabId) {
          sendResponse({
            ok: false,
            error: 'コメント表示を使うには、先に配信枠タブと本編枠タブの両方を設定してください。'
          });
          return false;
        }
        if (sessionState.streamer.platform && sessionState.streamer.platform !== 'youtube') {
          sendResponse({
            ok: false,
            error: 'YouTubeの配信タブが設定されている場合のみコメントを表示できます。'
          });
          return false;
        }
      }
      sessionState.chatOverlayActive = nextActive;
      broadcastSessionToActiveTabs();
      if (sessionState.chatOverlayActive && sessionState.streamerTabId) {
        chrome.tabs
          .sendMessage(sessionState.streamerTabId, { type: 'chatOverlay:requestSnapshot' })
          .catch(() => {});
      }
      sendResponse({ ok: true, session: getPublicSessionSnapshot() });
      return false;
    }

    case 'chatOverlay:messages': {
      if (
        senderTabId === sessionState.streamerTabId &&
        sessionState.chatOverlayActive &&
        sessionState.contentTabId
      ) {
        const safeMessages = Array.isArray(msg.messages) ? msg.messages.slice(0, 60) : [];
        const renderPayload = {
          type: 'chatOverlay:render',
          messages: safeMessages,
          reset: Boolean(msg.reset),
          status: typeof msg.status === 'string' ? msg.status : 'ok',
          statusText: typeof msg.statusText === 'string' ? msg.statusText.slice(0, 200) : ''
        };
        if (typeof msg.canSend === 'boolean') {
          renderPayload.canSend = msg.canSend;
        }
        if (typeof msg.sendHint === 'string') {
          renderPayload.sendHint = msg.sendHint.slice(0, 120);
        }
        chrome.tabs.sendMessage(sessionState.contentTabId, renderPayload).catch(() => {});
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'chatOverlay:sendMessage': {
      if (!senderTabId || senderTabId !== sessionState.contentTabId) {
        sendResponse({ ok: false, error: '本編枠タブからのみチャットを送信できます。' });
        return false;
      }
      if (!sessionState.streamerTabId || (sessionState.streamer.platform && sessionState.streamer.platform !== 'youtube')) {
        sendResponse({ ok: false, error: 'YouTubeの配信タブが設定されていません。' });
        return false;
      }
      const text = typeof msg.text === 'string' ? msg.text.replace(/\r?\n/g, ' ').trim() : '';
      if (!text) {
        sendResponse({ ok: false, error: 'メッセージを入力してください。' });
        return false;
      }
      if (text.length > 200) {
        sendResponse({ ok: false, error: '200文字以内で入力してください。' });
        return false;
      }

      try {
        const sendPromise = chrome.tabs.sendMessage(sessionState.streamerTabId, {
          type: 'chatOverlay:submitToYoutube',
          text
        });
        if (sendPromise && typeof sendPromise.then === 'function') {
          sendPromise
            .then((res) => {
              sendResponse(res || { ok: false, error: '配信タブから応答がありませんでした。' });
            })
            .catch(() => {
              sendResponse({ ok: false, error: '配信タブに接続できませんでした。' });
            });
          return true;
        }
      } catch (_) {}
      sendResponse({ ok: false, error: '配信タブへの送信に失敗しました。' });
      return false;
    }

    case 'overlay:frame': {
      if (
        senderTabId === sessionState.streamerTabId &&
        (sessionState.overlayActive || sessionState.pipRelayActive) &&
        sessionState.contentTabId
      ) {
        chrome.tabs
          .sendMessage(sessionState.contentTabId, {
            type: 'overlay:renderFrame',
            dataUrl: msg.dataUrl,
            width: msg.width,
            height: msg.height
          })
          .catch(() => {});
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'overlay:captureTabFrame': {
      if (
        senderTabId !== sessionState.streamerTabId ||
        (!sessionState.overlayActive && !sessionState.pipRelayActive) ||
        !sessionState.contentTabId ||
        !sender.tab
      ) {
        sendResponse({ ok: false });
        return false;
      }
      const nowCap = Date.now();
      if (nowCap - (globalThis.__wpsLastCaptureVisibleTabMs || 0) < 550) {
        sendResponse({ ok: false });
        return false;
      }
      globalThis.__wpsLastCaptureVisibleTabMs = nowCap;
      chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: 'jpeg', quality: 60 }, (dataUrl) => {
        if (!chrome.runtime.lastError && dataUrl && sessionState.contentTabId) {
          chrome.tabs
            .sendMessage(sessionState.contentTabId, {
              type: 'overlay:renderFrame',
              dataUrl,
              cropRect: msg.cropRect || null
            })
            .catch(() => {});
        } else if (sessionState.contentTabId) {
          chrome.tabs
            .sendMessage(sessionState.contentTabId, {
              type: 'overlay:renderFrame',
              errorMsg: 'file://直接開きはChrome制限で重ね不可\n⚙設定の「📁ローカル動画」から開いてください'
            })
            .catch(() => {});
        }
        sendResponse({ ok: !chrome.runtime.lastError });
      });
      return true;
    }

    case 'ocr:captureVisibleTab': {
      if (sender.tab && sender.tab.active === false) {
        sendResponse({ ok: false, error: 'TAB_NOT_ACTIVE' });
        return false;
      }
      const winId = sender.tab ? sender.tab.windowId : chrome.windows.WINDOW_ID_CURRENT;
      const attemptCapture = (retried) => {
        const nowCap = Date.now();
        const elapsed = nowCap - (globalThis.__wpsLastCaptureVisibleTabMs || 0);
        if (elapsed < 550) {
          setTimeout(() => attemptCapture(retried), 560 - elapsed);
          return;
        }
        globalThis.__wpsLastCaptureVisibleTabMs = Date.now();
        chrome.tabs.captureVisibleTab(winId, { format: 'png' }, (dataUrl) => {
          const capturedAtMs = Date.now();
          const errMsg = chrome.runtime.lastError ? chrome.runtime.lastError.message : '';
          if (errMsg || !dataUrl) {
            if (!retried && errMsg.includes('MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND')) {
              setTimeout(() => attemptCapture(true), 600);
              return;
            }
            sendResponse({ ok: false, error: errMsg || 'Capture failed' });
          } else {
            sendResponse({ ok: true, dataUrl, capturedAtMs });
          }
        });
      };
      attemptCapture(false);
      return true;
    }
  }
  return false;
});
