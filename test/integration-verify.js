const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ================= Chrome Extension API Mock Harness =================
function createChromeMock(initialTabs = []) {
  const storageData = {};
  const tabs = new Map();
  for (const t of initialTabs) {
    tabs.set(t.id, { ...t });
  }
  const sentMessagesToTab = [];
  const messageListeners = [];
  const removedListeners = [];
  const installedListeners = [];

  const chrome = {
    runtime: {
      lastError: null,
      onMessage: {
        addListener: (fn) => messageListeners.push(fn)
      },
      onInstalled: {
        addListener: (fn) => installedListeners.push(fn)
      }
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {}
    },
    storage: {
      local: {
        get: (keys, cb) => {
          const res = {};
          const arr = Array.isArray(keys) ? keys : [keys];
          for (const k of arr) {
            if (k in storageData) res[k] = storageData[k];
          }
          if (cb) cb(res);
          return Promise.resolve(res);
        },
        set: (items, cb) => {
          Object.assign(storageData, items);
          if (cb) cb();
          return Promise.resolve();
        }
      }
    },
    tabs: {
      get: (tabId, cb) => {
        const t = tabs.get(tabId);
        if (!t) {
          chrome.runtime.lastError = { message: 'No tab with id: ' + tabId };
          if (cb) cb(undefined);
          return Promise.reject(new Error('No tab'));
        }
        chrome.runtime.lastError = null;
        if (cb) cb(t);
        return Promise.resolve(t);
      },
      query: (_q, cb) => {
        const list = Array.from(tabs.values());
        if (cb) cb(list);
        return Promise.resolve(list);
      },
      update: () => Promise.resolve(),
      sendMessage: (tabId, msg) => {
        if (!tabs.has(tabId)) {
          return Promise.reject(new Error('Tab closed'));
        }
        sentMessagesToTab.push({ tabId, msg });
        if (msg && msg.type === 'chatOverlay:submitToYoutube') {
          return Promise.resolve({ ok: true });
        }
        return Promise.resolve();
      },
      onRemoved: {
        addListener: (fn) => removedListeners.push(fn)
      }
    },
    windows: {
      update: () => Promise.resolve(),
      create: () => Promise.resolve()
    },
    scripting: {
      insertCSS: async () => {},
      executeScript: async () => {}
    }
  };

  function dispatchFromTab(tabId, msg) {
    let response = null;
    const sender = { tab: tabs.get(tabId) };
    for (const fn of messageListeners) {
      fn(msg, sender, (res) => {
        response = res;
      });
    }
    return response;
  }

  function dispatchFromTabAsync(tabId, msg) {
    return new Promise((resolve) => {
      let resolved = false;
      const sender = { tab: tabs.get(tabId) };
      for (const fn of messageListeners) {
        const ret = fn(msg, sender, (res) => {
          resolved = true;
          resolve(res);
        });
        if (!ret && !resolved) {
          // Synchronous listener that didn't return true
        }
      }
    });
  }

  function closeTab(tabId) {
    tabs.delete(tabId);
    for (const fn of removedListeners) {
      fn(tabId);
    }
  }

  return {
    chrome,
    dispatchFromTab,
    dispatchFromTabAsync,
    closeTab,
    sentMessagesToTab,
    storageData,
    tabs
  };
}

// Load background.js inside isolated VM context
const bgCode = fs.readFileSync(
  path.join(__dirname, '..', 'chrome-extension', 'background.js'),
  'utf-8'
);

const mock = createChromeMock([
  { id: 101, windowId: 1, url: 'https://www.youtube.com/watch?v=abc' },
  { id: 102, windowId: 1, url: 'https://www.amazon.co.jp/gp/video/detail/xyz' }
]);

// Pre-populate stale/closed tab IDs in storage to verify validateRestoredTabs clears them!
mock.storageData.wps_persisted = {
  streamerTabId: 9999,
  contentTabId: 8888,
  syncLocked: true,
  targetOffsetSeconds: -720
};

const context = vm.createContext({
  chrome: mock.chrome,
  console,
  Date,
  Math,
  Number,
  Boolean,
  Array,
  Object,
  setTimeout,
  clearTimeout
});
vm.runInContext(bgCode, context);

// 1. Wait a tick for async validateRestoredTabs() to clear stale tab IDs (9999, 8888)
(async () => {
  await new Promise((r) => setTimeout(r, 20));

  const r1 = mock.dispatchFromTab(101, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'youtube', paused: true, currentTime: 720, duration: 3600, isAdPlaying: false }
  });
  assert.strictEqual(r1.myRole, 'streamer', 'YouTube tab 101 should auto-assign as streamer after stale tab 9999 was cleared');

  const r2 = mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: true, currentTime: 0, duration: 1400, isAdPlaying: false }
  });
  assert.strictEqual(r2.myRole, 'content', 'Prime Video tab 102 should auto-assign as content after stale tab 8888 was cleared');

  // 2. Test Master Play (both paused -> both receive play/seekAndPlay)
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(101, { type: 'master:playPause' });
  const playCmds = mock.sentMessagesToTab.filter((m) => m.msg.type === 'player:command');
  assert.ok(playCmds.some((m) => m.tabId === 101 && m.msg.command.action === 'play'), 'Tab 101 should receive play');
  assert.ok(
    playCmds.some((m) => m.tabId === 102 && (m.msg.command.action === 'play' || m.msg.command.action === 'seekAndPlay')),
    'Tab 102 should receive play or seekAndPlay'
  );

  // 3. Test Individual Pause Mirroring (after echo window expires)
  vm.runInContext('sessionState.ignoreStreamerPauseUntilMs = 0; sessionState.ignoreContentPauseUntilMs = 0;', context);
  mock.dispatchFromTab(101, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'youtube', paused: false, currentTime: 730, duration: 3600, isAdPlaying: false }
  });
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 10, duration: 1400, isAdPlaying: false }
  });

  // Now user clicks native pause button on Prime Video (tab 102)
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: true, currentTime: 10, duration: 1400, isAdPlaying: false }
  });
  const pauseMirror = mock.sentMessagesToTab.filter(
    (m) => m.tabId === 101 && m.msg.type === 'player:command' && m.msg.command.action === 'pause'
  );
  assert.strictEqual(pauseMirror.length, 1, 'Pausing Prime Video natively must automatically pause YouTube streamer');

  // 4. Test Individual Resume & Auto-Resync (user clicks play on YouTube tab 101)
  vm.runInContext('sessionState.ignoreStreamerPauseUntilMs = 0; sessionState.ignoreContentPauseUntilMs = 0;', context);
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(101, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'youtube', paused: false, currentTime: 735, duration: 3600, isAdPlaying: false }
  });
  const resumeCmd = mock.sentMessagesToTab.find(
    (m) => m.tabId === 102 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay'
  );
  assert.ok(resumeCmd, 'Resuming YouTube must auto-resume Prime Video and seek it to locked offset');
  assert.strictEqual(resumeCmd.msg.command.time, 15, 'Content should snap to 735 - 720 = 15s');

  // 5. Test Ad Interruption (Pattern A: pause-wait)
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 15, duration: 1400, isAdPlaying: true }
  });
  const adPause = mock.sentMessagesToTab.find(
    (m) => m.tabId === 101 && m.msg.type === 'player:command' && m.msg.command.action === 'pause'
  );
  assert.ok(adPause, 'Ad on Prime Video must immediately pause YouTube streamer');

  // Brief 500ms flicker in ad indicator must NOT resume yet
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 15, duration: 1400, isAdPlaying: false }
  });
  const prematureResume = mock.sentMessagesToTab.find(
    (m) => m.tabId === 101 && m.msg.type === 'player:command' && m.msg.command.action === 'play'
  );
  assert.strictEqual(prematureResume, undefined, 'Brief ad UI flicker must NOT prematurely resume streamer');

  // After 3.0s of continuous no-ad state & feature ready -> resume/align streamer without seeking Prime Video
  vm.runInContext('sessionState.adSession.adClearSinceMs = Date.now() - 3100;', context);
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 15, duration: 1400, isAdPlaying: false }
  });
  const adResume = mock.sentMessagesToTab.find(
    (m) => m.tabId === 101 && m.msg.type === 'player:command' && (m.msg.command.action === 'play' || m.msg.command.action === 'seekAndPlay')
  );
  assert.ok(adResume, 'Ending ad after 3.0s debounce must auto-resume/align YouTube streamer');
  const primePostAdSeek = mock.sentMessagesToTab.find(
    (m) => m.tabId === 102 && m.msg.type === 'player:command' && (m.msg.command.action === 'seek' || m.msg.command.action === 'seekAndPlay')
  );
  assert.strictEqual(primePostAdSeek, undefined, 'Must NOT seek Prime Video right after ad ends');

  // 5B. Test Prime Video Post-Ad Recovery (net feature time reported by content-script keeps targetOffsetSeconds invariant)
  mock.dispatchFromTab(101, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'youtube', paused: false, buffering: false, currentTime: 95, duration: 7200, isAdPlaying: false }
  });
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 100, duration: 1400, isAdPlaying: false }
  });
  mock.dispatchFromTab(101, { type: 'master:lockCurrentOffset' }); // offsetBeforeSsai = 5
  const offsetBeforeSsai = vm.runInContext('sessionState.targetOffsetSeconds', context);
  const streamerAtSsaiStart = vm.runInContext('sessionState.streamer.currentTime', context);
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 100, duration: 1400, isAdPlaying: true }
  });
  vm.runInContext('sessionState.adSession.startedAtMs = Date.now() - 48000;', context);
  // Ad ends at net feature time 100 (SSAI shift absorbed inside content-script.js)
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 100, duration: 1400, isAdPlaying: false }
  });
  vm.runInContext('sessionState.adSession.adClearSinceMs = Date.now() - 2100;', context);
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 102.1, duration: 1400, isAdPlaying: false }
  });
  const offsetAfterSsai = vm.runInContext('sessionState.targetOffsetSeconds', context);
  assert.ok(
    Math.abs(offsetAfterSsai - offsetBeforeSsai) < 0.01,
    'targetOffsetSeconds must remain invariant when content-script reports net feature time'
  );
  const ssaiResumeCmd = mock.sentMessagesToTab.find(
    (m) => m.tabId === 101 && m.msg.type === 'player:command'
  );
  assert.ok(ssaiResumeCmd, 'Streamer must resume after ad');
  if (ssaiResumeCmd.msg.command.action === 'seekAndPlay') {
    assert.ok(
      Math.abs(ssaiResumeCmd.msg.command.time - (streamerAtSsaiStart + 2.1)) < 0.5,
      'Streamer seekAndPlay time must resume from pre-ad position + actual post-ad progress (~2.1s)'
    );
  }

  // 5C. Test Live Stream Mode (catch-up): Ad on Prime Video must NOT rewind streamer; content must catch up to streamer!
  mock.dispatchFromTab(101, { type: 'master:setAdMode', mode: 'catch-up' });
  mock.dispatchFromTab(101, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'youtube', paused: false, buffering: false, currentTime: 200, duration: 7200, isAdPlaying: false }
  });
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 300, duration: 1400, isAdPlaying: false }
  });
  mock.dispatchFromTab(101, { type: 'master:lockCurrentOffset' }); // offset = 100
  mock.sentMessagesToTab.length = 0;
  // Ad starts on Prime Video at content 300; live streamer keeps playing to 240 (+40s)
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 300, duration: 1400, isAdPlaying: true }
  });
  const livePaused = mock.sentMessagesToTab.find((m) => m.tabId === 101 && m.msg.command && m.msg.command.action === 'pause');
  assert.strictEqual(livePaused, undefined, 'Live streamer must NOT be paused in catch-up mode');
  vm.runInContext('sessionState.adSession.startedAtMs = Date.now() - 40000;', context);
  mock.dispatchFromTab(101, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'youtube', paused: false, buffering: false, currentTime: 240, duration: 7200, isAdPlaying: false }
  });
  // Ad ends at net feature time 300
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 300, duration: 1400, isAdPlaying: false }
  });
  vm.runInContext('sessionState.adSession.adClearSinceMs = Date.now() - 2100;', context);
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 302, duration: 1400, isAdPlaying: false }
  });
  const liveRewind = mock.sentMessagesToTab.find((m) => m.tabId === 101 && m.msg.type === 'player:command');
  assert.strictEqual(liveRewind, undefined, 'Live streamer must NOT be rewound after content ad in catch-up mode');
  const contentCatchUp = mock.sentMessagesToTab.find(
    (m) => m.tabId === 102 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay'
  );
  assert.ok(contentCatchUp, 'Content must seekAndPlay forward to catch up to live streamer');
  assert.ok(
    Math.abs(contentCatchUp.msg.command.time - 340) < 1.0,
    'Content catch-up target must be net feature time 240 + 100 = 340'
  );
  mock.dispatchFromTab(101, { type: 'master:setAdMode', mode: 'pause-wait' });

  // 6. Test Episode Transition (Multi-episode watch-along on Prime Video)
  vm.runInContext('sessionState.lastAdEndMs = Date.now() - 6000;', context);
  mock.sentMessagesToTab.length = 0;
  // Simulate Prime Video switching to next episode (URL/title changes or time resets from >300s to 2s)
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 600, duration: 1400, url: 'https://www.amazon.co.jp/gp/video/detail/ep5', title: 'Ep 5', isAdPlaying: false }
  });
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 2, duration: 1400, url: 'https://www.amazon.co.jp/gp/video/detail/ep6', title: 'Ep 6', isAdPlaying: false }
  });
  assert.strictEqual(
    vm.runInContext('sessionState.syncLocked', context),
    false,
    'Switching to next episode must release old episode sync lock so it does not seek-loop while loading'
  );
  const unwantedSeek = mock.sentMessagesToTab.find(
    (m) => m.tabId === 102 && m.msg.type === 'player:command' && m.msg.command.action === 'seek'
  );
  assert.strictEqual(unwantedSeek, undefined, 'Must not send old episode seek command to newly loaded episode');
  const nextEpHoldPause = mock.sentMessagesToTab.find(
    (m) => m.tabId === 102 && m.msg.type === 'player:command' && m.msg.command.action === 'pauseAndSeek' && m.msg.command.time === 0
  );
  assert.ok(nextEpHoldPause, 'Switching to next episode must pause content at 0:00 and wait instead of auto-playing ahead');

  // 7. Test Streamer Seek Past Episode Duration (detects next episode from streamer vs content time comparison)
  mock.dispatchFromTab(101, {
    type: 'master:syncToTimerSeconds',
    seconds: 100
  });
  assert.strictEqual(vm.runInContext('sessionState.syncLocked', context), true, 'Sync should be locked');
  // Now user scrubs YouTube streamer forward by 30 minutes (past the 1400s duration of current episode)
  mock.dispatchFromTab(101, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'youtube', paused: false, currentTime: 2800, duration: 7200, isAdPlaying: false }
  });
  assert.strictEqual(
    vm.runInContext('sessionState.syncLocked', context),
    false,
    'Scrubbing streamer past current episode duration must release old lock for next episode'
  );
  assert.strictEqual(
    vm.runInContext('sessionState.episodeChangedNotice', context),
    true,
    'Episode changed notice should be shown when streamer advances past current episode'
  );

  // 8. Test Overlay Frame Relay & Content-Side PiP Relay
  mock.dispatchFromTab(102, {
    type: 'layout:togglePipOverlay',
    mode: 'inpage-overlay',
    force: true
  });
  assert.strictEqual(vm.runInContext('sessionState.overlayActive', context), true, 'Overlay should be active');
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(101, {
    type: 'overlay:frame',
    dataUrl: 'data:image/jpeg;base64,TESTFRAME',
    width: 420,
    height: 236
  });
  const relayedOverlay = mock.sentMessagesToTab.find(
    (m) => m.tabId === 102 && m.msg.type === 'overlay:renderFrame' && m.msg.dataUrl === 'data:image/jpeg;base64,TESTFRAME'
  );
  assert.ok(relayedOverlay, 'Overlay frame from streamer tab 101 must be relayed to content tab 102');

  // Unrelated tab 103 must NEVER be able to hijack overlay frame
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(103, {
    type: 'overlay:frame',
    dataUrl: 'data:image/jpeg;base64,WRONG_YOUTUBE_TAB',
    width: 420,
    height: 236
  });
  const hijackedOverlay = mock.sentMessagesToTab.find(
    (m) => m.tabId === 102 && m.msg.type === 'overlay:renderFrame'
  );
  assert.strictEqual(hijackedOverlay, undefined, 'Overlay frame from non-streamer tab 103 must be rejected');

  mock.dispatchFromTab(102, {
    type: 'layout:togglePipOverlay',
    mode: 'inpage-overlay',
    force: false
  });
  mock.dispatchFromTab(102, {
    type: 'layout:togglePipOverlay',
    mode: 'pip-relay',
    active: true
  });
  assert.strictEqual(vm.runInContext('sessionState.pipRelayActive', context), true, 'PiP relay should be active');
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(101, {
    type: 'overlay:frame',
    dataUrl: 'data:image/jpeg;base64,PIPRELAY',
    width: 420,
    height: 236
  });
  const relayedPip = mock.sentMessagesToTab.find(
    (m) => m.tabId === 102 && m.msg.type === 'overlay:renderFrame' && m.msg.dataUrl === 'data:image/jpeg;base64,PIPRELAY'
  );
  assert.ok(relayedPip, 'PiP relay frame from streamer tab 101 must be relayed to content tab 102');

  // 9. Test 00:00 Start Trigger: Prime Video buffering (still paused:true during startup) must NOT pause streamer
  mock.dispatchFromTab(101, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', paused: false, currentTime: 10, duration: 7200, isAdPlaying: false } });
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: true, currentTime: 0, duration: 1400, isAdPlaying: false } });
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(101, { type: 'master:startFromOcrTrigger', seconds: 1 });
  // Content reports paused:true while still buffering 800ms later
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: true, buffering: true, currentTime: 0, duration: 1400, isAdPlaying: false } });
  const falseStreamerPause = mock.sentMessagesToTab.find(
    (m) => m.tabId === 101 && m.msg.type === 'player:command' && m.msg.command.action === 'pause'
  );
  assert.strictEqual(falseStreamerPause, undefined, 'Content startup buffering must NOT falsely pause streamer');
  // Once content begins playing (paused:false), a subsequent manual pause on content MUST pause streamer
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 2, duration: 1400, isAdPlaying: false } });
  vm.runInContext('sessionState.ignoreContentPauseUntilMs = Date.now() - 10;', context);
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: true, buffering: false, currentTime: 3, duration: 1400, isAdPlaying: false } });
  const realStreamerPause = mock.sentMessagesToTab.find(
    (m) => m.tabId === 101 && m.msg.type === 'player:command' && m.msg.command.action === 'pause'
  );
  assert.ok(realStreamerPause, 'Manual pause on content after playback starts must pause streamer');

  // 10. Test Manual Scrubbing on Content Seekbar (Archive -> sync streamer; Live -> snap content back to streamer)
  mock.dispatchFromTab(101, { type: 'master:setAdMode', mode: 'pause-wait' });
  mock.dispatchFromTab(101, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', paused: false, isLive: false, currentTime: 100, duration: 7200, isAdPlaying: false } });
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 200, duration: 1400, isAdPlaying: false } });
  mock.dispatchFromTab(101, { type: 'master:lockCurrentOffset' }); // offset = 100
  vm.runInContext('sessionState.lastAutoSeekMs = Date.now() - 3000; sessionState.lastContentAutoSeekMs = Date.now() - 3000; sessionState.lastAdEndMs = Date.now() - 6000; sessionState.lastTrackedContentTime = 200; sessionState.lastTrackedContentAtMs = Date.now() - 200;', context);
  mock.sentMessagesToTab.length = 0;
  // ① Archive: user scrubs Content forward from 200 to 260 (+60s) -> Streamer should seekAndPlay to 160!
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 260, duration: 1400, isAdPlaying: false } });
  const archiveMirrorSeek = mock.sentMessagesToTab.find(
    (m) => m.tabId === 101 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 160) < 0.5
  );
  assert.ok(archiveMirrorSeek, 'In archive mode, scrubbing Content must mirror seek onto Streamer');

  // ② Live: streamer is live -> user scrubs Content from 260 to 320 -> Content must align back to Streamer (100 + 100 = 200)
  mock.dispatchFromTab(101, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', paused: false, isLive: true, currentTime: 100, duration: 7200, isAdPlaying: false } });
  vm.runInContext('sessionState.lastAutoSeekMs = Date.now() - 3000; sessionState.lastContentAutoSeekMs = Date.now() - 3000; sessionState.lastTrackedContentTime = 260; sessionState.lastTrackedContentAtMs = Date.now() - 200;', context);
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 320, duration: 1400, isAdPlaying: false } });
  const liveSnapBack = mock.sentMessagesToTab.find(
    (m) => m.tabId === 102 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 200) < 0.5
  );
  assert.ok(liveSnapBack, 'In live mode, scrubbing Content must align Content back to Streamer');

  // 11. Local Streamer + Prime Content: scrubbing Prime MUST ALWAYS mirror onto Local Streamer (even with pause-during-scrub, catch-up mode, or rapid consecutive scrubs!)
  mock.dispatchFromTab(101, { type: 'master:setAdMode', mode: 'catch-up' }); // even if catch-up is set, local video is NEVER live!
  mock.dispatchFromTab(101, { type: 'tab:reportState', state: { hasVideo: true, platform: 'local', paused: false, isLive: false, currentTime: 700, duration: 7200, isAdPlaying: false } });
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 100, duration: 3600, isAdPlaying: false } });
  mock.dispatchFromTab(101, { type: 'master:lockCurrentOffset' }); // offset = -600 (streamer 700 = content 100)
  vm.runInContext('sessionState.lastAutoSeekMs = Date.now() - 3000; sessionState.lastContentAutoSeekMs = Date.now() - 3000; sessionState.ignoreContentPauseUntilMs = 0; sessionState.lastTrackedContentTime = 100; sessionState.lastTrackedContentAtMs = Date.now() - 200;', context);

  // 11A. Prime briefly pauses while dragging seekbar, then resumes at new position (300s) -> Local streamer MUST jump to 900s and Content MUST NOT be pulled back!
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: true, currentTime: 100, duration: 3600, isAdPlaying: false } });
  mock.dispatchFromTab(101, { type: 'tab:reportState', state: { hasVideo: true, platform: 'local', paused: true, isLive: false, currentTime: 700, duration: 7200, isAdPlaying: false } });
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 300, duration: 3600, isAdPlaying: false } });
  const localFollow1 = mock.sentMessagesToTab.find(
    (m) => m.tabId === 101 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 900) < 0.5
  );
  const contentPulledBack1 = mock.sentMessagesToTab.find(
    (m) => m.tabId === 102 && m.msg.type === 'player:command' && (m.msg.command.action === 'seek' || m.msg.command.action === 'seekAndPlay')
  );
  assert.ok(localFollow1, 'Local streamer must follow Prime scrub-with-pause to 900s even in catch-up mode');
  assert.strictEqual(contentPulledBack1, undefined, 'Prime content must NEVER be pulled back to old streamer position');

  // 11B. Rapid consecutive scrub on Prime (300s -> 450s immediately within 200ms) -> Local streamer MUST follow again to 1050s!
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 450, duration: 3600, isAdPlaying: false } });
  const localFollow2 = mock.sentMessagesToTab.find(
    (m) => m.tabId === 101 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 1050) < 0.5
  );
  assert.ok(localFollow2, 'Rapid consecutive scrub on Prime must immediately mirror onto Local streamer');

  // 11C. Scrub Prime while paused (450s -> 500s paused), then press Play on Prime -> Streamer plays at 1100s without pulling Prime back!
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: true, currentTime: 450, duration: 3600, isAdPlaying: false } });
  mock.dispatchFromTab(101, { type: 'tab:reportState', state: { hasVideo: true, platform: 'local', paused: true, isLive: false, currentTime: 1050, duration: 7200, isAdPlaying: false } });
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: true, currentTime: 500, duration: 3600, isAdPlaying: false } });
  const localPausedSeek = mock.sentMessagesToTab.find(
    (m) => m.tabId === 101 && m.msg.type === 'player:command' && m.msg.command.action === 'pauseAndSeek' && Math.abs(m.msg.command.time - 1100) < 0.5
  );
  assert.ok(localPausedSeek, 'Scrubbing Prime while paused must pauseAndSeek Local streamer to 1100s');
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 500, duration: 3600, isAdPlaying: false } });
  const contentPulledBack3 = mock.sentMessagesToTab.find(
    (m) => m.tabId === 102 && m.msg.type === 'player:command' && (m.msg.command.action === 'seek' || m.msg.command.action === 'seekAndPlay')
  );
  assert.strictEqual(contentPulledBack3, undefined, 'Resuming Prime after paused scrub must NEVER pull Prime back to old streamer position');

  // 11D. Large >15min movie scrub on Prime (500s -> 1700s, +20min) -> Local streamer follows to 2300s and syncLocked MUST stay true!
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 1700, duration: 6400, isAdPlaying: false } });
  const localLargeFollow = mock.sentMessagesToTab.find(
    (m) => m.tabId === 101 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 2300) < 0.5
  );
  assert.ok(localLargeFollow, 'Large 20min movie scrub on Prime must mirror onto Local streamer at 2300s');
  // Streamer reports its new 2300s position right after system-mirrored seek -> must NOT unlock sync as episode jump!
  mock.dispatchFromTab(101, { type: 'tab:reportState', state: { hasVideo: true, platform: 'local', paused: false, isLive: false, currentTime: 2300, duration: 7200, isAdPlaying: false } });
  assert.strictEqual(vm.runInContext('sessionState.syncLocked', context), true, 'syncLocked must remain true after large mirrored movie scrub');

  // 12. Direct Nudge Input (master:setNudge: +28:30 -> -10:30 -> 10.5 -> 0)
  const baseOffset = vm.runInContext('sessionState.targetOffsetSeconds', context);
  vm.runInContext('sessionState.cumulativeNudge = 0;', context);
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, { type: 'master:setNudge', value: 1710, method: 'smooth' }); // +28:30
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 1710, 'cumulativeNudge should become 1710');
  assert.ok(Math.abs(vm.runInContext('sessionState.targetOffsetSeconds', context) - (baseOffset + 1710)) < 0.01);
  const nudgeCmd1 = mock.sentMessagesToTab.find((m) => m.tabId === 102 && m.msg.type === 'player:command' && m.msg.command.action === 'nudge');
  assert.ok(nudgeCmd1 && nudgeCmd1.msg.command.delta === 1710 && nudgeCmd1.msg.command.mode === 'instant', 'Large setNudge must use instant seek with delta +1710');

  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(102, { type: 'master:setNudge', value: -630, method: 'smooth' }); // -10:30 (delta = -2340)
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), -630, 'cumulativeNudge should become -630');
  const nudgeCmd2 = mock.sentMessagesToTab.find((m) => m.tabId === 102 && m.msg.type === 'player:command' && m.msg.command.action === 'nudge');
  assert.ok(nudgeCmd2 && nudgeCmd2.msg.command.delta === -2340 && nudgeCmd2.msg.command.mode === 'instant', 'Changing from +28:30 to -10:30 must send delta -2340');

  // 13. Test closing tab clears role immediately (and resets fixed nudge)
  mock.closeTab(101);
  assert.strictEqual(
    vm.runInContext('sessionState.streamerTabId', context),
    null,
    'Closing tab 101 should clear streamerTabId'
  );
  assert.strictEqual(
    vm.runInContext('sessionState.cumulativeNudge', context),
    0,
    'Closing streamer tab must reset fixed cumulativeNudge to 0'
  );

  // 14. Test Fixed Nudge (cumulativeNudge) Persistence Across Seek, 00-Wait, OCR Sync, Lock, Episode Transition & Reset Only on Role/Media Change
  mock.tabs.set(201, { id: 201, windowId: 1, url: 'file:///C:/videos/movie.mp4' });
  mock.tabs.set(202, { id: 202, windowId: 1, url: 'https://www.amazon.co.jp/gp/video/detail/ep1' });
  mock.tabs.set(203, { id: 203, windowId: 1, url: 'https://www.youtube.com/watch?v=otherStream' });
  mock.tabs.set(204, { id: 204, windowId: 1, url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=999' });

  mock.dispatchFromTab(201, {
    type: 'tab:assignRole',
    role: 'streamer',
    initialState: { hasVideo: true, platform: 'local', url: 'file:///C:/videos/movie.mp4', title: 'movie.mp4', paused: true, currentTime: 100, duration: 7200, isAdPlaying: false }
  });
  mock.dispatchFromTab(202, {
    type: 'tab:assignRole',
    role: 'content',
    initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', title: 'Ep 1', paused: true, currentTime: 0, duration: 1440, isAdPlaying: false }
  });

  // 14-1. Set fixed nudge +15.0s -> arm 00:00 wait -> cumulativeNudge MUST remain 15 and content pauses at 15s
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(202, { type: 'master:setNudge', value: 15, method: 'smooth' });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 15);
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(201, { type: 'master:armZeroTimerWait' });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 15, 'armZeroTimerWait must preserve fixed nudge');
  const armPauseCmd = mock.sentMessagesToTab.find(
    (m) => m.tabId === 202 && m.msg.type === 'player:command' && m.msg.command.action === 'pauseAndSeek' && m.msg.command.time === 15
  );
  assert.ok(armPauseCmd, 'armZeroTimerWait must pause content at max(0, cumulativeNudge) = 15s');

  // 14-2. Start from OCR trigger (1s) -> cumulativeNudge stays 15, content seekAndPlay to 16s, targetOffsetSeconds = 16 - 100 = -84
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(201, { type: 'master:startFromOcrTrigger', seconds: 1 });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 15, 'startFromOcrTrigger must preserve fixed nudge');
  assert.strictEqual(vm.runInContext('sessionState.targetOffsetSeconds', context), -84, 'targetOffsetSeconds must include fixed nudge (+15s)');
  const ocrStartCmd = mock.sentMessagesToTab.find(
    (m) => m.tabId === 202 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && m.msg.command.time === 16
  );
  assert.ok(ocrStartCmd, 'startFromOcrTrigger(1) with +15s fixed nudge must seekAndPlay content to 16s');

  // 14-3. Fine nudge button (+0.2s) adds to fixed nudge -> 15.2
  mock.dispatchFromTab(202, { type: 'master:nudge', delta: 0.2, method: 'smooth' });
  assert.ok(Math.abs(vm.runInContext('sessionState.cumulativeNudge', context) - 15.2) < 0.001, 'Fine nudge button must still add to fixed nudge (15 -> 15.2)');

  // 14-4. syncToTimerSeconds(600), lockCurrentOffset, content manual seek, same-site next episode ALL preserve cumulativeNudge (15.2)
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(201, { type: 'master:syncToTimerSeconds', seconds: 600 });
  assert.ok(Math.abs(vm.runInContext('sessionState.cumulativeNudge', context) - 15.2) < 0.001, 'syncToTimerSeconds must preserve fixed nudge');
  const sync600Cmd = mock.sentMessagesToTab.find(
    (m) => m.tabId === 202 && m.msg.type === 'player:command' && Math.abs(m.msg.command.time - 615.2) < 0.01
  );
  assert.ok(sync600Cmd, 'syncToTimerSeconds(600) with +15.2s fixed nudge must seek content to 615.2s');

  mock.dispatchFromTab(202, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', title: 'Ep 1', paused: false, currentTime: 615.2, duration: 1440, isAdPlaying: false } });
  mock.dispatchFromTab(201, { type: 'master:lockCurrentOffset' });
  assert.ok(Math.abs(vm.runInContext('sessionState.cumulativeNudge', context) - 15.2) < 0.001, 'lockCurrentOffset must preserve fixed nudge');

  // Content manual scrub
  vm.runInContext('sessionState.lastAutoSeekMs = Date.now() - 3000; sessionState.lastContentAutoSeekMs = Date.now() - 3000; sessionState.lastAdEndMs = Date.now() - 6000; sessionState.lastTrackedContentTime = 615.2; sessionState.lastTrackedContentAtMs = Date.now() - 200;', context);
  mock.dispatchFromTab(202, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', title: 'Ep 1', paused: false, currentTime: 700, duration: 1440, isAdPlaying: false } });
  assert.ok(Math.abs(vm.runInContext('sessionState.cumulativeNudge', context) - 15.2) < 0.001, 'Manual scrub on content must preserve fixed nudge');

  // Next episode within same Prime Video site (ep1 -> ep2) preserves fixed nudge and pauses ep2 at 15.2s!
  mock.sentMessagesToTab.length = 0;
  vm.runInContext('sessionState.lastContentAutoSeekMs = Date.now() - 5000;', context);
  mock.dispatchFromTab(202, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep2', title: 'Ep 2', paused: false, currentTime: 2, duration: 1440, isAdPlaying: false } });
  assert.ok(Math.abs(vm.runInContext('sessionState.cumulativeNudge', context) - 15.2) < 0.001, 'Same-site episode transition (Prime ep1 -> ep2) must preserve fixed nudge');
  const nextEpNudgePause = mock.sentMessagesToTab.find(
    (m) => m.tabId === 202 && m.msg.type === 'player:command' && m.msg.command.action === 'pauseAndSeek' && Math.abs(m.msg.command.time - 15.2) < 0.01
  );
  assert.ok(nextEpNudgePause, 'Next episode should pause at fixed nudge position 15.2s');

  // 14-5. Negative fixed nudge (-10.0s): wait paused at 0:00 until streamer advances enough for content >= 0!
  mock.dispatchFromTab(202, { type: 'master:setNudge', value: -10, method: 'smooth' });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), -10);
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(201, { type: 'master:armZeroTimerWait' });
  const negArmPause = mock.sentMessagesToTab.find(
    (m) => m.tabId === 202 && m.msg.type === 'player:command' && m.msg.command.action === 'pauseAndSeek' && m.msg.command.time === 0
  );
  assert.ok(negArmPause, 'Negative fixed nudge -10s must pause content at 0:00 during 00-wait');

  // Trigger at timer=1s with streamer at 100s -> effectiveContent = -9s -> waitingForPositiveContentStart=true
  mock.dispatchFromTab(201, { type: 'tab:reportState', state: { hasVideo: true, platform: 'local', paused: false, currentTime: 100, duration: 7200, isAdPlaying: false } });
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(201, { type: 'master:startFromOcrTrigger', seconds: 1 });
  assert.strictEqual(vm.runInContext('sessionState.waitingForPositiveContentStart', context), true, 'Should enter waitingForPositiveContentStart when effectiveContent < 0');
  const waitHoldCmd = mock.sentMessagesToTab.find(
    (m) => m.tabId === 202 && m.msg.type === 'player:command' && m.msg.command.action === 'pauseAndSeek' && m.msg.command.time === 0
  );
  assert.ok(waitHoldCmd, 'Content must pauseAndSeek(0) while effectiveContent < 0');

  // Ad interruption while in waitingForPositiveContentStart must NOT use clamped c=0 to jump streamer forward!
  mock.dispatchFromTab(201, { type: 'tab:reportState', state: { hasVideo: true, platform: 'local', paused: false, currentTime: 102, duration: 7200, isAdPlaying: false } });
  mock.dispatchFromTab(202, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, currentTime: 0, duration: 1440, isAdPlaying: true } });
  vm.runInContext('sessionState.adSession.startedAtMs = Date.now() - 10000;', context);
  mock.dispatchFromTab(202, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 0, duration: 1440, isAdPlaying: false } });
  vm.runInContext('sessionState.adSession.adClearSinceMs = Date.now() - 2100;', context);
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(202, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 0, duration: 1440, isAdPlaying: false } });
  assert.strictEqual(vm.runInContext('sessionState.waitingForPositiveContentStart', context), true, 'Post-ad must stay waitingForPositiveContentStart when streamer still < threshold');
  const falseAdJump = mock.sentMessagesToTab.find(
    (m) => m.tabId === 201 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && m.msg.command.time > 107
  );
  assert.strictEqual(falseAdJump, undefined, 'Post-ad must NEVER use clamped c=0 to jump streamer to 109s');

  // seekRelative(+60) while waitingForPositiveContentStart exits wait and seekAndPlay(51)!
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(201, { type: 'master:seekRelative', delta: 60 }); // nextStreamer = 162, targetOffset = -109 -> rawExpected = 53
  assert.strictEqual(vm.runInContext('sessionState.waitingForPositiveContentStart', context), false, 'seekRelative past threshold should exit wait');
  const relStartCmd = mock.sentMessagesToTab.find(
    (m) => m.tabId === 202 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 53) < 0.2
  );
  assert.ok(relStartCmd, 'seekRelative(+60) during negative-offset wait must seekAndPlay content to 53s');

  // Re-arm startFromOcrTrigger(1) at s=100 to verify natural playback crossing 109s threshold
  mock.dispatchFromTab(201, { type: 'tab:reportState', state: { hasVideo: true, platform: 'local', paused: false, currentTime: 100, duration: 7200, isAdPlaying: false } });
  mock.dispatchFromTab(201, { type: 'master:startFromOcrTrigger', seconds: 1 });

  // Streamer at 105s (rawExpected = -4s): content still paused at 0, streamer MUST NOT pause when content reports paused:true
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(201, { type: 'tab:reportState', state: { hasVideo: true, platform: 'local', paused: false, currentTime: 105, duration: 7200, isAdPlaying: false } });
  mock.dispatchFromTab(202, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: true, currentTime: 0, duration: 1440, isAdPlaying: false } });
  assert.strictEqual(vm.runInContext('sessionState.waitingForPositiveContentStart', context), true);
  assert.strictEqual(mock.sentMessagesToTab.find((m) => m.tabId === 201 && m.msg.command && m.msg.command.action === 'pause'), undefined, 'Streamer must NOT be paused while waiting for positive content start');

  // Streamer reaches 109.2s (rawExpected = +0.2s >= 0): content MUST auto-start via seekAndPlay!
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(201, { type: 'tab:reportState', state: { hasVideo: true, platform: 'local', paused: false, currentTime: 109.2, duration: 7200, isAdPlaying: false } });
  assert.strictEqual(vm.runInContext('sessionState.waitingForPositiveContentStart', context), false, 'Should exit waitingForPositiveContentStart once rawExpected >= 0');
  const autoLaunchCmd = mock.sentMessagesToTab.find(
    (m) => m.tabId === 202 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 0.2) < 0.05
  );
  assert.ok(autoLaunchCmd, 'Content must seekAndPlay(0.2) automatically when streamer crosses fixed negative offset threshold');

  // 14-6. Entering huge negative nudge (-630 = -10:30) when content is at 600s must NOT falsely trigger episodeChangedNotice!
  mock.dispatchFromTab(202, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep2', title: 'Ep 2', paused: false, currentTime: 600, duration: 1440, isAdPlaying: false } });
  mock.dispatchFromTab(201, { type: 'tab:reportState', state: { hasVideo: true, platform: 'local', paused: false, currentTime: 700, duration: 7200, isAdPlaying: false } });
  mock.dispatchFromTab(201, { type: 'master:lockCurrentOffset' }); // offset = -100, cumulativeNudge = -10
  mock.dispatchFromTab(202, { type: 'master:setNudge', value: -630, method: 'smooth' }); // delta = -620 -> targetOffset = -720 -> rawExpected = -20 < 0 -> pauseAndSeek(0)
  mock.dispatchFromTab(202, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep2', title: 'Ep 2', paused: true, currentTime: 0, duration: 1440, isAdPlaying: false } });
  assert.strictEqual(vm.runInContext('sessionState.episodeChangedNotice', context), false, 'Entering -10:30 nudge jumping content 600s->0s must NOT trigger episodeChangedNotice');
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), -630, 'cumulativeNudge must stay -630');

  // 14-7. Role/Media Change Reset Rules:
  // (a) Re-assigning same tab ID 201 and switching file:// -> local-player.html?src=...movie.mp4 MUST NOT reset!
  mock.dispatchFromTab(201, { type: 'tab:assignRole', role: 'streamer' });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), -630, 'Re-assigning same streamer tabId must NOT reset fixed nudge');
  mock.dispatchFromTab(201, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'local', url: 'chrome-extension://testext/local-player.html?autoRole=streamer&src=file%3A%2F%2F%2FC%3A%2Fvideos%2Fmovie.mp4&t=700', title: 'ローカル動画プレイヤー - WatchParty Sync', paused: false, currentTime: 700, duration: 7200, isAdPlaying: false }
  });
  mock.dispatchFromTab(201, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'local', url: 'chrome-extension://testext/local-player.html?autoRole=streamer&src=file%3A%2F%2F%2FC%3A%2Fvideos%2Fmovie.mp4&t=700', title: 'movie.mp4 - WatchParty Sync', paused: false, currentTime: 701, duration: 7200, isAdPlaying: false }
  });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), -630, 'Switching file:// -> local-player.html for same movie.mp4 must NOT reset fixed nudge');

  // (b) Changing local video file to movie2.mp4 inside same tab resets!
  mock.dispatchFromTab(201, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'local', url: 'chrome-extension://testext/local-player.html?autoRole=streamer&src=file%3A%2F%2F%2FC%3A%2Fvideos%2Fmovie.mp4&t=700', title: 'movie2.mp4 - WatchParty Sync', paused: false, currentTime: 0, duration: 5000, isAdPlaying: false }
  });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 0, 'Changing local file to movie2.mp4 must reset fixed nudge');

  // (c) Changing streamer tab to another tab (203) resets!
  mock.dispatchFromTab(202, { type: 'master:setNudge', value: 45, method: 'smooth' });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 45);
  mock.dispatchFromTab(203, {
    type: 'tab:assignRole',
    role: 'streamer',
    initialState: { hasVideo: true, platform: 'youtube', url: 'https://www.youtube.com/watch?v=otherStream', title: 'Other Stream', paused: true, currentTime: 0, duration: 3600, isAdPlaying: false }
  });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 0, 'Assigning a different tab as streamer must reset fixed nudge');

  // (d) Changing YouTube video inside same streamer tab (otherStream -> anotherStream) resets!
  mock.dispatchFromTab(202, { type: 'master:setNudge', value: -20, method: 'smooth' });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), -20);
  mock.dispatchFromTab(203, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'youtube', url: 'https://www.youtube.com/watch?v=anotherStream', title: 'Another Stream', paused: true, currentTime: 0, duration: 3600, isAdPlaying: false }
  });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 0, 'Navigating to another YouTube video in streamer tab must reset fixed nudge');

  // (e) Changing content site (Prime -> d-anime) in same content tab OR changing content tab (202 -> 204) resets!
  mock.dispatchFromTab(202, { type: 'master:setNudge', value: 12.5, method: 'smooth' });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 12.5);
  mock.dispatchFromTab(202, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'danime', url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=888', title: 'dAnime Ep', paused: true, currentTime: 0, duration: 1440, isAdPlaying: false }
  });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 0, 'Switching content platform (prime -> danime) must reset fixed nudge');

  mock.dispatchFromTab(202, { type: 'master:setNudge', value: 30, method: 'smooth' });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 30);
  mock.dispatchFromTab(204, {
    type: 'tab:assignRole',
    role: 'content',
    initialState: { hasVideo: true, platform: 'danime', url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=999', title: 'dAnime Ep 2', paused: true, currentTime: 0, duration: 1440, isAdPlaying: false }
  });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 0, 'Assigning a different tab as content must reset fixed nudge');
  assert.strictEqual(vm.runInContext('sessionState.episodeChangedNotice', context), false, 'Switching to a new content tab must not inherit false episodeChangedNotice');

  // (f) Closing content tab resets fixed nudge!
  mock.dispatchFromTab(204, { type: 'master:setNudge', value: 8, method: 'smooth' });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 8);
  mock.closeTab(204);
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 0, 'Closing content tab must reset fixed nudge');

  // 15. d-anime Store Popup Window: never auto-assigns silently (lets user confirm via popup), and switches cleanly on accept
  mock.tabs.set(205, { id: 205, windowId: 2, url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=12345' });
  const danimeReportEmpty = mock.dispatchFromTab(205, {
    type: 'tab:reportState',
    state: { hasVideo: true, platform: 'danime', url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=12345', title: 'dAnime Player', paused: true, currentTime: 0, duration: 1440, isAdPlaying: false }
  });
  assert.strictEqual(danimeReportEmpty.myRole, null, 'd-anime player window must wait for user confirmation prompt instead of silently auto-assigning');
  assert.strictEqual(vm.runInContext('sessionState.contentTabId', context), null, 'contentTabId should remain null until user clicks accept on d-anime prompt');

  // User accepts d-anime prompt -> assigns tab 205 as content
  const danimeAccept = mock.dispatchFromTab(205, {
    type: 'tab:assignRole',
    role: 'content',
    initialState: { hasVideo: true, platform: 'danime', url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=12345', title: 'dAnime Player', paused: true, currentTime: 0, duration: 1440, isAdPlaying: false }
  });
  assert.strictEqual(danimeAccept.myRole, 'content');
  assert.strictEqual(vm.runInContext('sessionState.contentTabId', context), 205, 'Accepting d-anime prompt must assign tab 205 as content');

  // 16. Nudge Resync Precision: absorbs existing drift into absolute targetTime, uses instant seek for ±1.0s, and handles rapid ±0.2s taps without losing displacement
  mock.dispatchFromTab(203, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', url: 'https://www.youtube.com/watch?v=anotherStream', paused: false, buffering: false, currentTime: 100, duration: 3600, isAdPlaying: false } });
  mock.dispatchFromTab(205, { type: 'tab:reportState', state: { hasVideo: true, platform: 'danime', url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=12345', paused: false, buffering: false, currentTime: 100, duration: 1440, isAdPlaying: false } });
  mock.dispatchFromTab(203, { type: 'master:lockCurrentOffset' }); // offset = 0
  // Simulate 0.5s existing drift (content at 99.5 while streamer at 100)
  mock.dispatchFromTab(205, { type: 'tab:reportState', state: { hasVideo: true, platform: 'danime', url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=12345', paused: false, buffering: false, currentTime: 99.5, duration: 1440, isAdPlaying: false } });
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(205, { type: 'master:nudge', delta: 0.2, method: 'smooth' });
  const fineResyncCmd = mock.sentMessagesToTab.find((m) => m.tabId === 205 && m.msg.type === 'player:command' && m.msg.command.action === 'nudge');
  assert.ok(fineResyncCmd, 'Fine +0.2s nudge must send nudge command');
  assert.ok(Math.abs(fineResyncCmd.msg.command.targetTime - 100.2) < 0.1, 'Fine nudge must target absolute synced time 100.2s (absorbing prior 0.5s drift)');
  assert.ok(Math.abs(fineResyncCmd.msg.command.effectiveDelta - 0.7) < 0.1, 'effectiveDelta must include prior drift (0.5 + 0.2 = 0.7s)');

  // -1.0s nudge MUST use instant seek (never clamped smooth rate that only moves -0.375s)
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(205, { type: 'master:nudge', delta: -1.0, method: 'smooth' });
  const oneSecCmd = mock.sentMessagesToTab.find((m) => m.tabId === 205 && m.msg.type === 'player:command' && m.msg.command.action === 'nudge');
  assert.ok(oneSecCmd && oneSecCmd.msg.command.mode === 'instant', '-1.0s nudge must use instant seek to guarantee exact -1.0s resync');
  assert.ok(Math.abs(oneSecCmd.msg.command.targetTime - 99.2) < 0.1, '-1.0s nudge targetTime must be 99.2s');

  // 17. Independent YouTube Live Chat Overlay: toggle, message relay, stays open when video overlay closes, rejects non-YouTube streamer
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(205, { type: 'layout:togglePipOverlay', mode: 'inpage-overlay', force: true });
  assert.strictEqual(vm.runInContext('sessionState.overlayActive', context), true);
  const chatOnRes = mock.dispatchFromTab(205, { type: 'chatOverlay:toggle' });
  assert.strictEqual(chatOnRes.ok, true, 'chatOverlay:toggle must succeed when YouTube streamer and content are assigned');
  assert.strictEqual(vm.runInContext('sessionState.chatOverlayActive', context), true);
  assert.ok(
    mock.sentMessagesToTab.some((m) => m.tabId === 203 && m.msg.type === 'chatOverlay:requestSnapshot'),
    'Enabling chat overlay must request initial snapshot from YouTube streamer tab'
  );

  // Closing the video overlay MUST NOT close the independent chat overlay
  mock.dispatchFromTab(205, { type: 'layout:togglePipOverlay', mode: 'inpage-overlay', force: false });
  assert.strictEqual(vm.runInContext('sessionState.overlayActive', context), false);
  assert.strictEqual(vm.runInContext('sessionState.chatOverlayActive', context), true, 'Chat overlay must remain independently open after closing video overlay');

  // Streamer relays chat messages -> Content tab receives chatOverlay:render
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(203, {
    type: 'chatOverlay:messages',
    reset: false,
    status: 'ok',
    messages: [{ id: 'msg-1', kind: 'text', author: 'Viewer', parts: [{ t: 'text', v: '草' }] }]
  });
  const relayedChat = mock.sentMessagesToTab.find((m) => m.tabId === 205 && m.msg.type === 'chatOverlay:render');
  assert.ok(relayedChat && relayedChat.msg.messages.length === 1 && relayedChat.msg.messages[0].id === 'msg-1', 'Chat messages must relay from streamer tab to content tab');

  // Individual close button turns chatOverlayActive off
  mock.dispatchFromTab(205, { type: 'chatOverlay:toggle', force: false });
  assert.strictEqual(vm.runInContext('sessionState.chatOverlayActive', context), false);

  // Non-YouTube streamer cannot enable YouTube chat overlay
  mock.dispatchFromTab(203, { type: 'tab:reportState', state: { hasVideo: true, platform: 'local', url: 'file:///C:/video.mp4', paused: false, currentTime: 100, duration: 3600, isAdPlaying: false } });
  const nonYtChatRes = mock.dispatchFromTab(205, { type: 'chatOverlay:toggle', force: true });
  assert.strictEqual(nonYtChatRes.ok, false, 'Non-YouTube streamer must return error when enabling chat overlay');
  assert.strictEqual(vm.runInContext('sessionState.chatOverlayActive', context), false);

  // 18. Multi-episode fixed nudge preservation & Post-Seek Settle lag absorption without inflating cumulativeNudge
  // (Archive mode aligns Streamer 203 -> Content 205; Live mode aligns Content 205 -> Streamer 203)
  mock.dispatchFromTab(203, { type: 'master:setAdMode', mode: 'pause-wait' });
  mock.dispatchFromTab(203, { type: 'tab:assignRole', role: 'streamer', initialState: { hasVideo: true, platform: 'youtube', isLive: false, url: 'https://www.youtube.com/watch?v=multiEpStream', paused: false, buffering: false, currentTime: 1000, duration: 7200, isAdPlaying: false } });
  mock.dispatchFromTab(205, { type: 'tab:assignRole', role: 'content', initialState: { hasVideo: true, platform: 'danime', url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=ep1', paused: true, buffering: false, currentTime: 0, duration: 1440, isAdPlaying: false } });
  // Episode 1: user sets +1.0s nudge
  mock.dispatchFromTab(205, { type: 'master:setNudge', value: 1.0 });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 1.0);
  // Episode 2: content navigates to partId=ep2 and sits at 0:00
  mock.dispatchFromTab(205, { type: 'tab:reportState', state: { hasVideo: true, platform: 'danime', url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=ep2', title: 'Ep2', paused: true, buffering: false, currentTime: 0, duration: 1440, isAdPlaying: false } });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 1.0, 'Episode 2 transition must keep cumulativeNudge at +1.0s');
  // OCR triggers episode 2 start at timer=1s (with fixedNudge=1.0 -> effectiveContent=2.0s)
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(203, { type: 'master:startFromOcrTrigger', seconds: 1, capturedAtMs: Date.now() });
  const ep2StartCmd = mock.sentMessagesToTab.find((m) => m.tabId === 205 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay');
  assert.ok(ep2StartCmd && ep2StartCmd.msg.command.time >= 2.0, 'Ep2 start must include fixed +1.0s nudge');
  // Archive startup lag (Content 1.2s behind Streamer): Post-Seek Settle aligns Streamer (203) to Content without disrupting Content!
  await new Promise((r) => setTimeout(r, 1250));
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(203, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, url: 'https://www.youtube.com/watch?v=multiEpStream', paused: false, buffering: false, currentTime: 1002.0, duration: 7200, isAdPlaying: false } });
  mock.dispatchFromTab(205, { type: 'tab:reportState', state: { hasVideo: true, platform: 'danime', url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=ep2', title: 'Ep2', paused: false, buffering: false, currentTime: 2.8, duration: 1440, isAdPlaying: false } });
  const archiveSettleCmd = mock.sentMessagesToTab.find((m) => m.tabId === 203 && m.msg.type === 'player:command' && (m.msg.command.action === 'seek' || m.msg.command.action === 'nudge'));
  const untouchedContentCmd = mock.sentMessagesToTab.find((m) => m.tabId === 205 && m.msg.type === 'player:command' && (m.msg.command.action === 'seek' || m.msg.command.action === 'nudge'));
  assert.ok(archiveSettleCmd, 'Archive Post-Seek Settle must sync Streamer (203) to Content without rewinding/nudging Content');
  assert.strictEqual(untouchedContentCmd, undefined, 'Archive Post-Seek Settle must leave Content completely untouched');
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), 1.0, 'Post-Seek Settle MUST NOT alter displayed cumulativeNudge');

  // Manual lock right after Episode 3 switch at 0:00 must apply fixed +1.0s nudge so display and actual offset match!
  mock.dispatchFromTab(205, { type: 'tab:reportState', state: { hasVideo: true, platform: 'danime', url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=ep3', title: 'Ep3', paused: true, buffering: false, currentTime: 0, duration: 1440, isAdPlaying: false } });
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(205, { type: 'master:lockCurrentOffset' });
  const ep3LockResync = mock.sentMessagesToTab.find((m) => m.tabId === 205 && m.msg.type === 'player:command' && (m.msg.command.action === 'seekAndPlay' || m.msg.command.action === 'seek'));
  assert.ok(ep3LockResync && Math.abs(ep3LockResync.msg.command.time - 1.0) < 0.6, 'Manual lock right after Ep3 switch must apply preserved +1.0s fixed nudge');

  // Negative fixed nudge (-2.0s) on Episode 4 switch + resyncToLockedOffset must hold waitingForPositiveContentStart and preserve -2.0s!
  mock.dispatchFromTab(205, { type: 'master:setNudge', value: -2.0 });
  mock.dispatchFromTab(205, { type: 'tab:reportState', state: { hasVideo: true, platform: 'danime', url: 'https://animestore.docomo.ne.jp/animestore/sc_d_pc?partId=ep4', title: 'Ep4', paused: true, buffering: false, currentTime: 0, duration: 1440, isAdPlaying: false } });
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), -2.0);
  const ep4ResyncRes = mock.dispatchFromTab(205, { type: 'master:resyncToLockedOffset' });
  assert.strictEqual(ep4ResyncRes.session.episodeChangedNotice, false, 'resyncToLockedOffset must clear episodeChangedNotice');
  assert.strictEqual(ep4ResyncRes.session.waitingForPositiveContentStart, true, 'resyncToLockedOffset with negative fixed nudge at 0:00 must arm positive start wait');
  assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', context), -2.0, 'Negative fixed nudge must stay -2.0s across resync');

  // 19. Overlay Live Chat Send: relays text to YouTube streamer tab asynchronously, forwards canSend/sendHint, validates empty/long/non-YT
  mock.dispatchFromTab(205, { type: 'chatOverlay:toggle', force: true });
  mock.sentMessagesToTab.length = 0;
  mock.dispatchFromTab(203, {
    type: 'chatOverlay:messages',
    reset: false,
    status: 'ok',
    canSend: true,
    sendHint: '',
    messages: []
  });
  const availRelay = mock.sentMessagesToTab.find((m) => m.tabId === 205 && m.msg.type === 'chatOverlay:render');
  assert.ok(availRelay && availRelay.msg.canSend === true, 'canSend must relay to content chat overlay');

  const sendOk = await mock.dispatchFromTabAsync(205, { type: 'chatOverlay:sendMessage', text: 'シンクロ最高！' });
  assert.strictEqual(sendOk.ok, true, 'chatOverlay:sendMessage must succeed and relay submitToYoutube');
  assert.ok(
    mock.sentMessagesToTab.some((m) => m.tabId === 203 && m.msg.type === 'chatOverlay:submitToYoutube' && m.msg.text === 'シンクロ最高！'),
    'YouTube streamer tab must receive submitToYoutube command with message text'
  );

  const sendEmpty = mock.dispatchFromTab(205, { type: 'chatOverlay:sendMessage', text: '   ' });
  assert.strictEqual(sendEmpty.ok, false, 'Empty chat message must be rejected');
  const sendLong = mock.dispatchFromTab(205, { type: 'chatOverlay:sendMessage', text: 'a'.repeat(201) });
  assert.strictEqual(sendLong.ok, false, 'Over-200-char chat message must be rejected');
  mock.dispatchFromTab(203, { type: 'tab:reportState', state: { hasVideo: true, platform: 'local', url: 'file:///C:/video.mp4', paused: false, currentTime: 100, duration: 3600, isAdPlaying: false } });
  const sendNonYt = mock.dispatchFromTab(205, { type: 'chatOverlay:sendMessage', text: 'test' });
  assert.strictEqual(sendNonYt.ok, false, 'Non-YouTube streamer must reject chat sending');

  // ================= Virtual Clock Background Harness for Multi-Episode & Throttling Tests =================
  function createVirtualBackgroundEnv(startMs = 1700000000000) {
    let clockMs = startMs;
    class VirtualDate extends Date {
      constructor(...args) {
        if (args.length === 0) super(clockMs);
        else super(...args);
      }
      static now() {
        return clockMs;
      }
    }
    const vMock = createChromeMock([
      { id: 301, windowId: 1, url: 'https://www.youtube.com/watch?v=longStream' },
      { id: 302, windowId: 1, url: 'https://www.amazon.co.jp/gp/video/detail/ep1' }
    ]);
    const timers = new Map();
    let nextTimerId = 1;
    const vSetTimeout = (fn, delay = 0) => {
      const id = nextTimerId++;
      timers.set(id, { at: clockMs + Math.max(0, delay), fn });
      return id;
    };
    const vClearTimeout = (id) => {
      timers.delete(id);
    };
    const vCtx = vm.createContext({
      chrome: vMock.chrome,
      console,
      Date: VirtualDate,
      Math,
      Number,
      Boolean,
      Array,
      Object,
      setTimeout: vSetTimeout,
      clearTimeout: vClearTimeout
    });
    vm.runInContext(bgCode, vCtx);

    const advanceMs = (ms) => {
      const target = clockMs + ms;
      while (true) {
        let nextEntry = null;
        for (const [id, t] of timers.entries()) {
          if (t.at <= target && (!nextEntry || t.at < nextEntry.at)) {
            nextEntry = { id, ...t };
          }
        }
        if (!nextEntry) break;
        timers.delete(nextEntry.id);
        clockMs = nextEntry.at;
        nextEntry.fn();
      }
      clockMs = target;
    };

    // Advance slightly so validateRestoredTabs settles
    advanceMs(20);
    return { vMock, vCtx, getNow: () => clockMs, advanceMs };
  }

  // 20. Background Tab Throttling (1.2s - 2.45s Streamer Report Delay) => ZERO False Rewinds (微巻き戻しゼロ)
  {
    const { vMock, vCtx, advanceMs } = createVirtualBackgroundEnv();
    vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', url: 'https://www.youtube.com/watch?v=longStream', paused: false, buffering: false, currentTime: 1000, duration: 14400, isAdPlaying: false }
    });
    vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', title: 'Ep 1', paused: true, buffering: false, currentTime: 0, duration: 1440, isAdPlaying: false }
    });

    // Lock episode 1 cleanly via OCR start trigger at timer=1s, streamer=1000s, +1.0s fixed nudge
    vMock.dispatchFromTab(302, { type: 'master:setNudge', value: 1.0 });
    vMock.dispatchFromTab(301, { type: 'master:startFromOcrTrigger', seconds: 1, capturedAtMs: vm.runInContext('Date.now()', vCtx), streamerTimeAtCapture: 1000.0 });
    vMock.sentMessagesToTab.length = 0;

    // Simulate 60 seconds of playback:
    // Content (foreground tab 302) reports every 150ms.
    // Streamer (background tab 301) is Chrome-throttled, reporting only every 1150ms (and a 2450ms stall at t=20..22.45s)!
    let trueStreamerTime = 1000.0;
    let trueContentTime = 2.0; // exact (1.0 + 1.0 fixed nudge)
    let sinceLastStreamerReport = 0;

    for (let step = 0; step < 400; step++) {
      advanceMs(150);
      trueStreamerTime += 0.15;
      trueContentTime += 0.15;
      sinceLastStreamerReport += 150;

      const isInThrottledStall = step >= 133 && step < 149; // 2400ms stall
      const streamerInterval = isInThrottledStall ? 2450 : 1150;
      if (sinceLastStreamerReport >= streamerInterval) {
        sinceLastStreamerReport = 0;
        vMock.dispatchFromTab(301, {
          type: 'tab:reportState',
          state: { hasVideo: true, platform: 'youtube', url: 'https://www.youtube.com/watch?v=longStream', paused: false, buffering: false, currentTime: trueStreamerTime, duration: 14400, isAdPlaying: false }
        });
      }

      vMock.dispatchFromTab(302, {
        type: 'tab:reportState',
        state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', title: 'Ep 1', paused: false, buffering: false, currentTime: trueContentTime, duration: 1440, isAdPlaying: false }
      });
    }

    const rewindOrSeekCmds = vMock.sentMessagesToTab.filter(
      (m) =>
        (m.tabId === 302 || m.tabId === 301) &&
        m.msg.type === 'player:command' &&
        (m.msg.command.action === 'seek' ||
          m.msg.command.action === 'seekAndPlay' ||
          (m.msg.command.action === 'nudge' && m.msg.command.delta < 0))
    );
    assert.strictEqual(
      rewindOrSeekCmds.length,
      0,
      `Background tab throttling must NEVER trigger false micro-rewinds or seeks on either side (got ${rewindOrSeekCmds.length})`
    );
    assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', vCtx), 1.0);
  }

  // 21. 10-Episode Continuous Watch-Along Stress Test (Same Streamer, Fixed Nudge Preserved, Delayed SPA Titles, Zero Rewind & Zero Double-Add)
  {
    const { vMock, vCtx, getNow, advanceMs } = createVirtualBackgroundEnv();
    vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', url: 'https://www.youtube.com/watch?v=longStream', paused: false, buffering: false, currentTime: 500, duration: 28800, isAdPlaying: false }
    });
    vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', title: 'Loading...', paused: true, buffering: false, currentTime: 0, duration: 1440, isAdPlaying: false }
    });

    // Episode 1: set fixed nudge +0.4s (previously broke "< 0.5" manual resync checks!)
    vMock.dispatchFromTab(302, { type: 'master:setNudge', value: 0.4 });

    let streamerPos = 500;
    for (let ep = 1; ep <= 10; ep++) {
      const epUrl = `https://www.amazon.co.jp/gp/video/detail/ep${ep}`;
      const epDuration = 1440;

      // Navigate content to Episode N at 0:00 (initially placeholder title)
      advanceMs(200);
      streamerPos += 0.2;
      vMock.dispatchFromTab(301, {
        type: 'tab:reportState',
        state: { hasVideo: true, platform: 'youtube', paused: false, buffering: false, currentTime: streamerPos, duration: 28800, isAdPlaying: false }
      });
      vMock.dispatchFromTab(302, {
        type: 'tab:reportState',
        state: { hasVideo: true, platform: 'prime', url: epUrl, title: 'Prime Video', paused: true, buffering: false, currentTime: 0, duration: epDuration, isAdPlaying: false }
      });
      assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', vCtx), 0.4, `Ep ${ep}: fixed nudge +0.4s must remain preserved`);

      vMock.sentMessagesToTab.length = 0;
      if (ep % 3 === 1) {
        // Test A: OCR start trigger with capturedAtMs (500ms capture+OCR processing delay) & throttled streamer report
        const trueStreamerAtCap = streamerPos + 1.0; // note: sessionState.streamer.currentTime is stale by 1.0s!
        const capturedAtMs = getNow() + 1000;
        advanceMs(1400); // streamer advances 1.4s total; 400ms spent in OCR after frame capture
        streamerPos += 1.4;
        vMock.dispatchFromTab(301, {
          type: 'master:startFromOcrTrigger',
          seconds: 1,
          capturedAtMs,
          streamerTimeAtCapture: trueStreamerAtCap
        });
        const expectedOffset = (1 + 0.4) - trueStreamerAtCap;
        const actualOffset = vm.runInContext('sessionState.targetOffsetSeconds', vCtx);
        assert.ok(
          Math.abs(actualOffset - expectedOffset) < 0.01,
          `Ep ${ep}: OCR offset must match exact frame capture (${expectedOffset}), got ${actualOffset}`
        );
      } else if (ep % 3 === 2) {
        // Test B: Content parked at nextWaitPos (+0.4s), user clicks master:resyncToLockedOffset
        vMock.dispatchFromTab(302, {
          type: 'tab:reportState',
          state: { hasVideo: true, platform: 'prime', url: epUrl, title: 'Prime Video', paused: true, buffering: false, currentTime: 0.4, duration: epDuration, isAdPlaying: false }
        });
        advanceMs(200);
        streamerPos += 0.2;
        vMock.dispatchFromTab(301, {
          type: 'tab:reportState',
          state: { hasVideo: true, platform: 'youtube', paused: false, buffering: false, currentTime: streamerPos, duration: 28800, isAdPlaying: false }
        });
        vMock.sentMessagesToTab.length = 0;
        vMock.dispatchFromTab(302, { type: 'master:resyncToLockedOffset' });
        const startCmd = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && (m.msg.command.action === 'seekAndPlay' || m.msg.command.action === 'play'));
        assert.ok(startCmd, `Ep ${ep}: resyncToLockedOffset must resume episode`);
        if (startCmd.msg.command.action === 'seekAndPlay') {
          assert.ok(Math.abs(startCmd.msg.command.time - 0.4) < 0.05, `Ep ${ep}: must NOT double-add +0.4s nudge (expected 0.4, got ${startCmd.msg.command.time})`);
        }
      } else {
        // Test C: Content parked at nextWaitPos (+0.4s), user clicks master:playPause (▶両方再生) without OCR
        vMock.dispatchFromTab(302, {
          type: 'tab:reportState',
          state: { hasVideo: true, platform: 'prime', url: epUrl, title: 'Prime Video', paused: true, buffering: false, currentTime: 0.4, duration: epDuration, isAdPlaying: false }
        });
        advanceMs(200);
        streamerPos += 0.2;
        vMock.dispatchFromTab(301, {
          type: 'tab:reportState',
          state: { hasVideo: true, platform: 'youtube', paused: false, buffering: false, currentTime: streamerPos, duration: 28800, isAdPlaying: false }
        });
        // Pause streamer briefly as user is about to hit Master Play, then hit Master Play
        vMock.dispatchFromTab(301, {
          type: 'tab:reportState',
          state: { hasVideo: true, platform: 'youtube', paused: true, buffering: false, currentTime: streamerPos, duration: 28800, isAdPlaying: false }
        });
        vMock.sentMessagesToTab.length = 0;
        vMock.dispatchFromTab(302, { type: 'master:playPause' });
        assert.strictEqual(vm.runInContext('sessionState.syncLocked', vCtx), true, `Ep ${ep}: master play from next episode head must lock sync`);
        assert.strictEqual(vm.runInContext('sessionState.episodeChangedNotice', vCtx), false);
      }

      // Now simulate playing through Episode N:
      // At +2.5s into playback, SPA asynchronously updates document.title! Must NOT falsely unlock or rewind to 0:00!
      vMock.sentMessagesToTab.length = 0;
      advanceMs(2500);
      streamerPos += 2.5;
      vMock.dispatchFromTab(301, {
        type: 'tab:reportState',
        state: { hasVideo: true, platform: 'youtube', paused: false, buffering: false, currentTime: streamerPos, duration: 28800, isAdPlaying: false }
      });
      vMock.dispatchFromTab(302, {
        type: 'tab:reportState',
        state: { hasVideo: true, platform: 'prime', url: epUrl, title: `Anime Official Title - Episode ${ep}`, paused: false, buffering: false, currentTime: 2.9, duration: epDuration, isAdPlaying: false }
      });
      assert.strictEqual(vm.runInContext('sessionState.syncLocked', vCtx), true, `Ep ${ep}: delayed SPA title update must NOT unlock sync`);
      const falseEpResetCmd = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'pauseAndSeek');
      assert.strictEqual(falseEpResetCmd, undefined, `Ep ${ep}: delayed SPA title update must NOT rewind playing episode to 0:00`);

      // Advance realistically in chunks (~143s each, total 1433s) to reach epDuration - 4s: must NOT unlock 5s before end!
      let contentPos = 2.9;
      const chunkMs = 143300;
      for (let chunk = 0; chunk < 10; chunk++) {
        advanceMs(chunkMs);
        streamerPos += chunkMs / 1000;
        contentPos += chunkMs / 1000;
        vMock.dispatchFromTab(301, {
          type: 'tab:reportState',
          state: { hasVideo: true, platform: 'youtube', paused: false, buffering: false, currentTime: streamerPos, duration: 28800, isAdPlaying: false }
        });
        vMock.dispatchFromTab(302, {
          type: 'tab:reportState',
          state: { hasVideo: true, platform: 'prime', url: epUrl, title: `Anime Official Title - Episode ${ep}`, paused: false, buffering: false, currentTime: contentPos, duration: epDuration, isAdPlaying: false }
        });
      }
      assert.strictEqual(vm.runInContext('sessionState.syncLocked', vCtx), true, `Ep ${ep}: 4s before end must NOT prematurely unlock sync`);

      // Intermission talk between episodes (streamer keeps playing for 30s)
      advanceMs(30000);
      streamerPos += 30.0;
    }
    assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', vCtx), 0.4, 'All 10 episodes completed with exact fixed nudge intact');
  }

  // 22. Sustained Drift Confirmation & Direction Split (Archive: syncs Streamer 301 -> Content 302; Live: syncs Content 302 -> Streamer 301)
  {
    const { vMock, vCtx, advanceMs } = createVirtualBackgroundEnv();
    vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', isLive: false, url: 'https://www.youtube.com/watch?v=longStream', paused: false, buffering: false, currentTime: 100, duration: 7200, isAdPlaying: false }
    });
    vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', paused: false, buffering: false, currentTime: 50, duration: 1440, isAdPlaying: false }
    });
    vMock.dispatchFromTab(301, { type: 'master:lockCurrentOffset' }); // offset = -50
    advanceMs(8000); // past 7s postSeekSettle window and 5s cooldown

    // 22A. Single +1.8s forward transient spike -> must NOT trigger any command on either tab
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 108, duration: 7200, isAdPlaying: false } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 59.8, duration: 1440, isAdPlaying: false } });
    assert.strictEqual(vMock.sentMessagesToTab.filter((m) => m.msg.type === 'player:command').length, 0, 'Single +1.8s spike must NOT trigger seek or rewind');

    // Return to normal immediately -> sustainedDriftCount resets
    advanceMs(500);
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 108.5, duration: 7200, isAdPlaying: false } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 58.5, duration: 1440, isAdPlaying: false } });

    // 22B. Archive Mode: persistent +2.0s drift (Streamer behind Content) -> syncs STREAMER (301) smoothly, leaving Content (302) untouched!
    vMock.sentMessagesToTab.length = 0;
    let sT = 108.5;
    const driftsAhead = [0.6, 1.2, 1.8, 2.0, 2.0, 2.0, 2.0];
    for (const d of driftsAhead) {
      advanceMs(500);
      sT += 0.5;
      vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: sT, duration: 7200, isAdPlaying: false } });
      vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: (sT - 50) + d, duration: 1440, isAdPlaying: false } });
    }
    const archiveStreamerCmd = vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && m.msg.command.action === 'nudge' && m.msg.command.mode === 'smooth' && m.msg.command.delta > 1.0);
    const archiveContentCmd = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command');
    assert.ok(archiveStreamerCmd, 'Archive mode: persistent drift must smoothly sync Streamer (301) to Content');
    assert.strictEqual(archiveContentCmd, undefined, 'Archive mode: drift correction must NEVER nudge/seek Content (302)');

    // 22C. Switch Streamer to Live Mode (isLive: true): wait cooldown, then persistent +2.0s ahead -> gently slows Content (302) via smooth nudge, never hard rewinding Content & never touching Streamer (301)!
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: sT - 50, duration: 1440, isAdPlaying: false } });
    advanceMs(5500);
    sT += 5.5;
    vMock.sentMessagesToTab.length = 0;
    for (const d of [0.6, 1.2, 1.8, 2.0, 2.0, 2.0, 2.0, 2.0]) {
      advanceMs(500);
      sT += 0.5;
      vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: true, paused: false, buffering: false, currentTime: sT, duration: 7200, isAdPlaying: false } });
      vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: (sT - 50) + d, duration: 1440, isAdPlaying: false } });
    }
    const liveSlowCmd = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'nudge' && m.msg.command.mode === 'smooth' && m.msg.command.delta < 0);
    const liveHardSeek = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'seek');
    const liveTouchedStreamer = vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command');
    assert.ok(liveSlowCmd, 'Live mode: persistent +2.0s ahead drift must gently slow Content (302) smoothly');
    assert.strictEqual(liveHardSeek, undefined, 'Live mode: +2.0s ahead drift (< 4.0s) must NEVER hard seek rewind Content');
    assert.strictEqual(liveTouchedStreamer, undefined, 'Live mode: drift correction must NEVER command Live Streamer (301)');

    // 22D. Live mode persistent -1.4s lag over 4 samples -> smooth acceleration nudge on Content (302)
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: sT - 50, duration: 1440, isAdPlaying: false } });
    advanceMs(5500);
    sT += 5.5;
    vMock.sentMessagesToTab.length = 0;
    for (const d of [-0.5, -1.0, -1.4, -1.4, -1.4, -1.4, -1.4]) {
      advanceMs(500);
      sT += 0.5;
      vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: true, paused: false, buffering: false, currentTime: sT, duration: 7200, isAdPlaying: false } });
      vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: (sT - 50) + d, duration: 1440, isAdPlaying: false } });
    }
    const liveCatchCmd = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'nudge' && m.msg.command.mode === 'smooth' && m.msg.command.delta > 1.0);
    assert.ok(liveCatchCmd, 'Live mode: persistent -1.4s lag must catch up Content smoothly via playbackRate nudge');
  }

  // 23. Content-Script Real Execution: Closed-Loop Smooth Nudge (Zero video.currentTime Rewind), Prime SSAI Zero Sawtooth Jitter & Event Reporting
  {
    const csCode = fs.readFileSync(
      path.join(__dirname, '..', 'chrome-extension', 'content-script.js'),
      'utf-8'
    );
    const ocrCode = fs.readFileSync(
      path.join(__dirname, '..', 'chrome-extension', 'ocr-engine.js'),
      'utf-8'
    );

    let clockMs = 1700000500000;
    let perfMs = 1000;
    class VDate extends Date {
      constructor(...a) { if (a.length === 0) super(clockMs); else super(...a); }
      static now() { return clockMs; }
    }

    const csIntervals = new Map();
    const csTimeouts = new Map();
    let timerSeq = 1;
    const vSetInterval = (fn, ms = 100) => {
      const id = timerSeq++;
      csIntervals.set(id, { interval: Math.max(10, ms), nextAt: clockMs + Math.max(10, ms), fn });
      return id;
    };
    const vClearInterval = (id) => { csIntervals.delete(id); };
    const vSetTimeout = (fn, ms = 0) => {
      const id = timerSeq++;
      csTimeouts.set(id, { at: clockMs + Math.max(0, ms), fn });
      return id;
    };
    const vClearTimeout = (id) => { csTimeouts.delete(id); };

    const makeEl = (tag = 'div', id = '') => {
      const listeners = new Map();
      const classes = new Set();
      const attrs = new Map();
      if (id) attrs.set('id', id);
      return {
        tagName: tag.toUpperCase(),
        id,
        style: {},
        value: '',
        textContent: '',
        children: [],
        childNodes: [],
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          toggle: (c, force) => { if (typeof force === 'boolean') { if (force) classes.add(c); else classes.delete(c); } else if (classes.has(c)) classes.delete(c); else classes.add(c); },
          contains: (c) => classes.has(c)
        },
        setAttribute: (k, v) => attrs.set(String(k), String(v)),
        getAttribute: (k) => attrs.get(String(k)) ?? null,
        removeAttribute: (k) => attrs.delete(String(k)),
        hasAttribute: (k) => attrs.has(String(k)),
        addEventListener: (ev, fn) => {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        removeEventListener: (ev, fn) => {
          const arr = listeners.get(ev);
          if (arr) listeners.set(ev, arr.filter((f) => f !== fn));
        },
        dispatchEvent: (evObj) => {
          const arr = listeners.get(evObj.type || evObj) || [];
          arr.forEach((fn) => fn(evObj));
        },
        appendChild: (c) => c,
        remove: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => null,
        getBoundingClientRect: () => ({ left: 10, top: 800, right: 120, bottom: 830, width: 110, height: 30 }),
        getContext: () => ({ fillStyle: '', fillRect: () => {}, fillText: () => {}, drawImage: () => {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }) }),
        toDataURL: () => 'data:image/png;base64,AAA',
        play: () => Promise.resolve(),
        pause: () => {},
        click: () => {}
      };
    };

    const seekWriteHistory = [];
    let _videoTime = 50.0;
    const mockVideo = makeEl('video', 'prime-vid');
    mockVideo.duration = 1440;
    mockVideo.paused = false;
    mockVideo.ended = false;
    mockVideo.readyState = 4;
    mockVideo.seeking = false;
    mockVideo.playbackRate = 1.0;
    mockVideo.volume = 1.0;
    mockVideo.muted = false;
    mockVideo.videoWidth = 1280;
    mockVideo.videoHeight = 720;
    mockVideo.currentSrc = 'blob:https://www.amazon.co.jp/123';
    mockVideo.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1280, bottom: 720, width: 1280, height: 720 });
    Object.defineProperty(mockVideo, 'currentTime', {
      get: () => _videoTime,
      set: (v) => {
        seekWriteHistory.push({ from: _videoTime, to: v, at: clockMs });
        _videoTime = v;
      }
    });

    const uiTimeEl = makeEl('span');
    uiTimeEl.textContent = '00:49'; // ~0.8-1.5s behind float rawTime (Prime Video integer UI lag)
    let mockUiVisible = true;
    let mockAdText = '';

    const elById = new Map();
    const docEl = makeEl('html');
    const mockDocument = {
      documentElement: docEl,
      body: makeEl('body'),
      title: 'Ep 1 - Prime Video',
      getElementById: (id) => {
        if (id === 'wps-root-container' && !elById.has(id)) return null;
        if (!elById.has(id)) elById.set(id, makeEl('div', id));
        return elById.get(id);
      },
      createElement: (tag) => {
        const el = makeEl(tag);
        if (tag === 'div') {
          let _inner = '';
          Object.defineProperty(el, 'innerHTML', {
            get: () => _inner,
            set: (val) => {
              _inner = val;
              elById.set('wps-root-container', el);
            }
          });
        }
        return el;
      },
      querySelectorAll: (sel) => {
        if (sel === 'video') return [mockVideo];
        if (sel === '.atvwebplayersdk-timeindicator-text') return mockUiVisible ? [uiTimeEl] : [];
        return [];
      },
      querySelector: () => null,
      evaluate: () => {
        const items = mockAdText ? [{ textContent: mockAdText, parentElement: null, getBoundingClientRect: () => ({ left: 1000, top: 20, width: 60, height: 20 }), closest: () => null }] : [];
        return { snapshotLength: items.length, snapshotItem: (i) => items[i] };
      },
      addEventListener: () => {},
      removeEventListener: () => {}
    };

    const reportedStates = [];
    const sentFromCs = [];
    let captureCompletedMs = 0;
    let captureVideoTimeSnapshot = 0;
    const csListeners = [];
    const mockLocation = {
      hostname: 'www.amazon.co.jp',
      href: 'https://www.amazon.co.jp/gp/video/detail/ep1',
      pathname: '/gp/video/detail/ep1',
      protocol: 'https:',
      search: ''
    };
    const csChrome = {
      runtime: {
        id: 'test-ext',
        lastError: null,
        onMessage: { addListener: (fn) => csListeners.push(fn) },
        sendMessage: (msg, cb) => {
          sentFromCs.push({ ...msg, atMs: clockMs });
          if (msg.type === 'session:get') {
            if (cb) cb({ ok: true, myRole: 'content', session: { extensionEnabled: true, adHandlingMode: 'pause-wait', streamer: {}, content: {} } });
          } else if (msg.type === 'tab:reportState') {
            reportedStates.push({ ...msg });
            if (cb) cb({ ok: true, myRole: 'content', session: { extensionEnabled: true, adHandlingMode: 'pause-wait', streamer: { paused: false, currentTime: 500 }, content: msg.state } });
          } else if (msg.type === 'ocr:captureVisibleTab') {
            vSetTimeout(() => {
              captureCompletedMs = clockMs;
              captureVideoTimeSnapshot = _videoTime;
              if (cb) cb({ ok: true, dataUrl: 'data:image/png;base64,BBB', capturedAtMs: clockMs });
            }, 520);
          } else {
            if (cb) cb({ ok: true });
          }
        }
      },
      storage: { local: { get: (_k, cb) => { if (cb) cb({}); }, set: (_v, cb) => { if (cb) cb(); } } }
    };

    const csWin = {
      innerWidth: 1280,
      innerHeight: 720,
      location: mockLocation,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      addEventListener: () => {},
      removeEventListener: () => {}
    };

    const csCtx = vm.createContext({
      window: csWin,
      self: csWin,
      document: mockDocument,
      location: mockLocation,
      navigator: { userActivation: { hasBeenActive: true } },
      sessionStorage: { getItem: () => 'content', setItem: () => {}, removeItem: () => {} },
      chrome: csChrome,
      performance: { now: () => perfMs },
      XPathResult: { ORDERED_NODE_SNAPSHOT_TYPE: 7 },
      requestAnimationFrame: (cb) => vSetTimeout(() => cb(perfMs), 16),
      Image: class { set src(_v) { vSetTimeout(() => this.onload && this.onload(), 5); } get width() { return 1280; } get height() { return 720; } },
      Date: VDate,
      Math,
      Number,
      Boolean,
      Array,
      Object,
      WeakSet,
      Set,
      Map,
      URLSearchParams,
      setTimeout: vSetTimeout,
      clearTimeout: vClearTimeout,
      setInterval: vSetInterval,
      clearInterval: vClearInterval,
      console
    });
    csWin.window = csWin;
    csWin.document = mockDocument;

    vm.runInContext(ocrCode, csCtx);
    vm.runInContext(csCode, csCtx);

    const stepContentSim = (ms) => {
      const target = clockMs + ms;
      while (clockMs < target) {
        const dtMs = Math.min(50, target - clockMs);
        clockMs += dtMs;
        perfMs += dtMs;
        _videoTime += (dtMs / 1000) * (mockVideo.playbackRate || 1);
        for (const [id, t] of Array.from(csTimeouts.entries())) {
          if (t.at <= clockMs) { csTimeouts.delete(id); t.fn(); }
        }
        for (const [, iv] of Array.from(csIntervals.entries())) {
          while (iv.nextAt <= clockMs) {
            iv.nextAt += iv.interval;
            iv.fn();
          }
        }
      }
    };

    // 23A. Verify closed-loop smooth nudge (+0.75s catch-up & -0.75s slowdown) NEVER touches video.currentTime!
    seekWriteHistory.length = 0;
    csListeners.forEach((fn) => fn({ type: 'player:command', command: { action: 'nudge', targetTime: _videoTime + 0.75, delta: 0.75, mode: 'smooth' } }, {}, () => {}));
    assert.ok(mockVideo.playbackRate > 1.1, 'Smooth forward nudge must accelerate playbackRate');
    const preCatchWall = perfMs;
    const preCatchVid = _videoTime;
    stepContentSim(3500);
    assert.ok(Math.abs(mockVideo.playbackRate - 1.0) < 0.01, 'Closed-loop smooth forward nudge must cleanly restore playbackRate to 1.0');
    const catchAdvance = (_videoTime - preCatchVid) - (perfMs - preCatchWall) / 1000;
    assert.ok(Math.abs(catchAdvance - 0.75) < 0.12, `Closed-loop catch-up should advance ~+0.75s (got ${catchAdvance.toFixed(3)})`);
    assert.strictEqual(seekWriteHistory.length, 0, 'Closed-loop smooth forward nudge must execute ZERO video.currentTime writes');

    csListeners.forEach((fn) => fn({ type: 'player:command', command: { action: 'nudge', targetTime: _videoTime - 0.75, delta: -0.75, mode: 'smooth' } }, {}, () => {}));
    assert.ok(mockVideo.playbackRate < 0.9, 'Smooth backward nudge must gently decelerate playbackRate without rewinding');
    stepContentSim(4000);
    assert.ok(Math.abs(mockVideo.playbackRate - 1.0) < 0.01, 'Closed-loop smooth slowdown nudge must cleanly restore playbackRate to 1.0');
    assert.strictEqual(seekWriteHistory.length, 0, 'Closed-loop smooth slowdown nudge must execute ZERO video.currentTime writes (ZERO micro-rewind!)');

    // 23B. Verify Prime Video UI integer lag (0.8..1.4s) produces ZERO sawtooth jitter, and 45s SSAI ad locks stably
    reportedStates.length = 0;
    for (let i = 0; i < 40; i++) {
      mockUiVisible = (i % 6) < 4; // UI overlay toggles visibility like real Prime Video
      const uiSec = Math.max(0, Math.floor(_videoTime - 0.9));
      const mm = String(Math.floor(uiSec / 60)).padStart(2, '0');
      const ss = String(uiSec % 60).padStart(2, '0');
      uiTimeEl.textContent = `${mm}:${ss}`;
      stepContentSim(300);
    }
    const maxJitter = reportedStates.reduce((mx, r) => Math.max(mx, Math.abs((r.state.currentTime || 0) - r.reportedAtMs * 0 - (r.state.currentTime))), 0);
    // All reported times during normal playback must match continuous video time (lastPrimeSsaiShift === 0)
    for (let i = 1; i < reportedStates.length; i++) {
      const prev = reportedStates[i - 1];
      const cur = reportedStates[i];
      const dt = (cur.reportedAtMs - prev.reportedAtMs) / 1000;
      const dVideo = cur.state.currentTime - prev.state.currentTime;
      assert.ok(dVideo >= 0, `Prime Video reportedTime must strictly increase monotonically without sawtooth drops (prev=${prev.state.currentTime}, cur=${cur.state.currentTime})`);
      assert.ok(Math.abs(dVideo - dt) < 0.1, `Prime Video reportedTime slope must stay ~1.0x without 400ms freezing (${dVideo.toFixed(3)} vs dt=${dt.toFixed(3)})`);
    }
    // Simulate a 45s SSAI ad insertion, then verify post-ad shift locks stably without subsequent sawtooth jitter
    const featureTimeBeforeAd = _videoTime;
    mockAdText = '広告 0:45';
    stepContentSim(600);
    _videoTime += 45.0; // SSAI ad block inside single video element
    mockAdText = '';
    const postAdStartFeature = featureTimeBeforeAd;
    reportedStates.length = 0;
    for (let i = 0; i < 30; i++) {
      const featureNow = postAdStartFeature + (_videoTime - (featureTimeBeforeAd + 45.6));
      const uiSec = Math.max(0, Math.floor(featureNow - 0.8));
      const mm = String(Math.floor(uiSec / 60)).padStart(2, '0');
      const ss = String(uiSec % 60).padStart(2, '0');
      uiTimeEl.textContent = `${mm}:${ss}`;
      stepContentSim(300);
    }
    for (let i = 2; i < reportedStates.length; i++) {
      const prev = reportedStates[i - 1];
      const cur = reportedStates[i];
      const dt = (cur.reportedAtMs - prev.reportedAtMs) / 1000;
      const dVideo = cur.state.currentTime - prev.state.currentTime;
      assert.ok(dVideo >= 0 && Math.abs(dVideo - dt) < 0.1, `Post-SSAI Prime reportedTime must remain monotonic and jitter-free (${dVideo.toFixed(3)} vs dt=${dt.toFixed(3)})`);
    }
    void maxJitter;

    // 23C. Verify <video> seeked/timeupdate events report immediately with reportedAtMs even when backgrounded
    const prevCount = reportedStates.length;
    mockVideo.dispatchEvent({ type: 'seeked' });
    assert.ok(reportedStates.length > prevCount, '<video> seeked event must immediately emit tab:reportState');
    assert.ok(typeof reportedStates[reportedStates.length - 1].reportedAtMs === 'number', 'tab:reportState must include reportedAtMs');

    // 23D. Verify OCR capture records capturedAtMs & streamerTimeAtCapture AFTER captureVisibleTab 520ms rate-limit wait (never before!)
    csWin.WatchPartyOCR.recognizeTimerFromDataUrl = async () => ({ ok: true, seconds: 120, formatted: '02:00', isNegative: false });
    sentFromCs.length = 0;
    const invokeOcrMs = clockMs;
    csListeners.forEach((fn) => fn({ type: 'player:command', command: { action: 'runSavedOcr', ocrNormalizedRect: { vx: 0.1, vy: 0.1, vw: 0.2, vh: 0.1, target: 'viewport' } } }, {}, () => {}));
    for (let s = 0; s < 20; s++) {
      stepContentSim(40);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
    const syncMsg = sentFromCs.find((m) => m.type === 'master:syncToTimerSeconds');
    assert.ok(syncMsg, 'runSavedOcr must send master:syncToTimerSeconds');
    assert.ok(syncMsg.capturedAtMs >= invokeOcrMs + 500 && Math.abs(syncMsg.capturedAtMs - captureCompletedMs) <= 20, `capturedAtMs must reflect post-delay capture instant (invoke=${invokeOcrMs}, capDone=${captureCompletedMs}, sent=${syncMsg.capturedAtMs})`);
    assert.ok(typeof syncMsg.streamerTimeAtCapture === 'number' && syncMsg.streamerTimeAtCapture >= 0, 'streamerTimeAtCapture must be populated accurately');

    // 23E. Verify gathered state exposes smoothAdjusting flag and rapid ±0.2s nudges stay smooth without instant keyframe snap
    seekWriteHistory.length = 0;
    csListeners.forEach((fn) => fn({ type: 'player:command', command: { action: 'nudge', delta: 0.6, mode: 'smooth' } }, {}, () => {}));
    reportedStates.length = 0;
    stepContentSim(300);
    assert.ok(reportedStates.some((r) => r.state && r.state.smoothAdjusting === true), 'smoothAdjusting must be true while closed-loop rate adjustment is running');
    stepContentSim(2500);
    assert.strictEqual(reportedStates[reportedStates.length - 1].state.smoothAdjusting, false, 'smoothAdjusting must return to false once completed');
    assert.strictEqual(seekWriteHistory.length, 0, 'Rapid smooth nudge must never trigger video.currentTime assignment');

    csWin.__watchPartySyncCleanup();
  }

  // 24. Background smoothAdjusting Guard + Full Play/Pause Hysteresis Zero Micro-Rewind (Live & Archive Modes)
  {
    const { vMock, vCtx, advanceMs } = createVirtualBackgroundEnv();
    vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', isLive: true, paused: false, buffering: false, currentTime: 2000, duration: 14400, isAdPlaying: false }
    });
    vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', paused: true, buffering: false, currentTime: 0, duration: 1440, isAdPlaying: false }
    });
    vMock.dispatchFromTab(302, { type: 'master:setNudge', value: 1.0 });
    vMock.dispatchFromTab(301, { type: 'master:startFromOcrTrigger', seconds: 1, capturedAtMs: vm.runInContext('Date.now()', vCtx), streamerTimeAtCapture: 2000.0 });

    // Live mode: Content buffers ~1.0s behind on startup -> postSeekSettle triggers smooth nudge ONCE, then holds off while smoothAdjusting=true!
    advanceMs(1500);
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: true, paused: false, buffering: false, currentTime: 2001.5, duration: 14400, isAdPlaying: false } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, smoothAdjusting: false, currentTime: 2.5, duration: 1440, isAdPlaying: false } });
    const firstSettle = vMock.sentMessagesToTab.filter((m) => m.tabId === 302 && m.msg.type === 'player:command');
    assert.strictEqual(firstSettle.length, 1);
    assert.strictEqual(firstSettle[0].msg.command.action, 'nudge');
    assert.strictEqual(firstSettle[0].msg.command.mode, 'smooth');

    // While content is smoothly catching up (smoothAdjusting: true), NO second duplicate settle nudge may fire!
    vMock.sentMessagesToTab.length = 0;
    for (let k = 0; k < 4; k++) {
      advanceMs(650);
      const st = 2001.5 + (k + 1) * 0.65;
      const ct = 2.5 + (k + 1) * 0.85;
      vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: true, paused: false, buffering: false, currentTime: st, duration: 14400, isAdPlaying: false } });
      vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, smoothAdjusting: true, currentTime: ct, duration: 1440, isAdPlaying: false } });
    }
    assert.strictEqual(vMock.sentMessagesToTab.filter((m) => m.msg.type === 'player:command').length, 0, 'Must NOT fire duplicate nudge/seek while Content smoothAdjusting is true');

    // Advance 5.9s naturally, pause both, then resume with 0.3s asymmetry (12.3 vs 12.0) -> must send 'play' cleanly without keyframe seekAndPlay rewind!
    advanceMs(5900);
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: true, paused: false, buffering: false, currentTime: 2010.0, duration: 14400, isAdPlaying: false } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, smoothAdjusting: false, currentTime: 12.0, duration: 1440, isAdPlaying: false } });
    advanceMs(200);
    vm.runInContext('sessionState.ignoreStreamerPauseUntilMs = 0; sessionState.ignoreContentPauseUntilMs = 0;', vCtx);
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: true, paused: true, buffering: false, currentTime: 2010.0, duration: 14400, isAdPlaying: false } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: true, buffering: false, smoothAdjusting: false, currentTime: 12.3, duration: 1440, isAdPlaying: false } });
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: true, paused: false, buffering: false, currentTime: 2010.0, duration: 14400, isAdPlaying: false } });
    const resumePlayOnly = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command');
    assert.ok(resumePlayOnly && resumePlayOnly.msg.command.action === 'play', 'Minor 0.3s resume asymmetry must send play without keyframe seekAndPlay');

    // Archive mode: Streamer smoothAdjusting=true must equally suppress duplicate drift nudges on Streamer
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 2010.0, duration: 14400, isAdPlaying: false } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, smoothAdjusting: false, currentTime: 12.0, duration: 1440, isAdPlaying: false } });
    advanceMs(8000);
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, smoothAdjusting: true, currentTime: 2018.0, duration: 14400, isAdPlaying: false } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, smoothAdjusting: false, currentTime: 20.0, duration: 1440, isAdPlaying: false } });
    vMock.sentMessagesToTab.length = 0;
    const gradualDrift = [0.5, 1.0, 1.5, 2.0, 2.0, 2.0];
    for (let k = 0; k < gradualDrift.length; k++) {
      advanceMs(600);
      const st = 2018.0 + (k + 1) * 0.6;
      const ct = (st - 1998.0) + gradualDrift[k];
      vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, smoothAdjusting: true, currentTime: st, duration: 14400, isAdPlaying: false } });
      vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, smoothAdjusting: false, currentTime: ct, duration: 1440, isAdPlaying: false } });
    }
    assert.strictEqual(vMock.sentMessagesToTab.filter((m) => m.msg.type === 'player:command').length, 0, 'Archive mode must NOT fire duplicate nudge while Streamer smoothAdjusting is true');
  }

  // 25. MV3 Service Worker Restart Persistence: Preserves episodeChangedNotice + cumulativeNudge across intermission sleep
  {
    const { vMock, vCtx, advanceMs } = createVirtualBackgroundEnv();
    vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', url: 'https://www.youtube.com/watch?v=epStream', paused: false, buffering: false, currentTime: 1800, duration: 7200, isAdPlaying: false }
    });
    vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', title: 'Ep 1', paused: false, buffering: false, currentTime: 1400, duration: 1440, isAdPlaying: false }
    });
    vMock.dispatchFromTab(302, { type: 'master:setNudge', value: 1.2 });
    vMock.dispatchFromTab(301, { type: 'master:lockCurrentOffset' });

    // Episode 2 transition starts intermission wait (episodeChangedNotice = true)
    advanceMs(200);
    vMock.dispatchFromTab(302, {
      type: 'tab:reportState',
      state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep2', title: 'Ep 2', paused: true, buffering: false, currentTime: 0, duration: 1440, isAdPlaying: false }
    });
    assert.strictEqual(vm.runInContext('sessionState.episodeChangedNotice', vCtx), true);
    assert.strictEqual(vMock.storageData.wps_persisted.episodeChangedNotice, true, 'persistSessionState must save episodeChangedNotice');

    // Simulate MV3 Service Worker cold restart from persisted storageData
    const swMock2 = createChromeMock([
      { id: 301, windowId: 1, url: 'https://www.youtube.com/watch?v=epStream' },
      { id: 302, windowId: 1, url: 'https://www.amazon.co.jp/gp/video/detail/ep2' }
    ]);
    swMock2.storageData.wps_enabled = vMock.storageData.wps_enabled;
    swMock2.storageData.wps_persisted = JSON.parse(JSON.stringify(vMock.storageData.wps_persisted));
    const swCtx2 = vm.createContext({
      chrome: swMock2.chrome,
      console,
      Date,
      Math,
      Number,
      Boolean,
      Array,
      Object,
      setTimeout,
      clearTimeout
    });
    vm.runInContext(bgCode, swCtx2);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(vm.runInContext('sessionState.episodeChangedNotice', swCtx2), true, 'Restarted SW must restore episodeChangedNotice');
    assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', swCtx2), 1.2, 'Restarted SW must restore cumulativeNudge');

    swMock2.dispatchFromTab(301, {
      type: 'tab:reportState',
      state: { hasVideo: true, platform: 'youtube', url: 'https://www.youtube.com/watch?v=epStream', paused: true, buffering: false, currentTime: 1850, duration: 7200, isAdPlaying: false }
    });
    swMock2.dispatchFromTab(302, {
      type: 'tab:reportState',
      state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep2', title: 'Ep 2', paused: true, buffering: false, currentTime: 0, duration: 1440, isAdPlaying: false }
    });
    swMock2.sentMessagesToTab.length = 0;
    swMock2.dispatchFromTab(302, { type: 'master:playPause' });
    const startEp2Cmd = swMock2.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay');
    assert.ok(startEp2Cmd && Math.abs(startEp2Cmd.msg.command.time - 1.2) < 0.05, 'After SW restart, starting Ep 2 must seekAndPlay to preserved +1.2s fixed nudge');
    assert.strictEqual(vm.runInContext('sessionState.cumulativeNudge', swCtx2), 1.2);
  }

  // 26. Episode 1 Ends Without Stopping Streamer + Enters Next-Episode Timer Wait (All 3 End Signals + autoFromWatcher Guard)
  {
    const { vMock, vCtx, advanceMs } = createVirtualBackgroundEnv();
    vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', isLive: false, url: 'https://www.youtube.com/watch?v=epEndTest', paused: false, buffering: false, currentTime: 1440, duration: 10800, isAdPlaying: false }
    });
    vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', title: 'Ep 1', paused: false, buffering: false, currentTime: 1435, duration: 1440, isAdPlaying: false }
    });
    vMock.dispatchFromTab(302, { type: 'master:setNudge', value: 1.0 });
    vMock.dispatchFromTab(301, { type: 'master:lockCurrentOffset' });
    vm.runInContext('sessionState.ignoreContentPauseUntilMs = 0;', vCtx);

    // 26A. Case 1: HTML5 ended=true + paused=true at end of Episode 1 -> MUST release sync for next episode WITHOUT pausing Streamer!
    advanceMs(5000);
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 1445, duration: 10800, isAdPlaying: false } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', title: 'Ep 1', paused: true, ended: true, buffering: false, currentTime: 1440, duration: 1440, isAdPlaying: false } });
    const streamerPausedOnEnd1 = vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && m.msg.command.action === 'pause');
    const ep1Rewound = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && (m.msg.command.action === 'pauseAndSeek' || m.msg.command.action === 'seek'));
    assert.strictEqual(streamerPausedOnEnd1, undefined, 'Ep 1 ending (ended=true) must NEVER pause Streamer!');
    assert.strictEqual(ep1Rewound, undefined, 'Ep 1 ending must NOT rewind Ep 1 back to 0:00');
    assert.strictEqual(vm.runInContext('sessionState.syncLocked', vCtx), false);
    assert.strictEqual(vm.runInContext('sessionState.episodeChangedNotice', vCtx), true);

    // While still on Ep 1 end screen, next-episode OCR watcher detects 00:00:00 and sends autoFromWatcher: true -> MUST NOT seek Ep 1 back to 0:00!
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(301, { type: 'master:armZeroTimerWait', autoFromWatcher: true });
    assert.strictEqual(vm.runInContext('sessionState.ocrWaitingForStart', vCtx), true);
    const rewoundOldEndScreen = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'pauseAndSeek');
    assert.strictEqual(rewoundOldEndScreen, undefined, 'autoFromWatcher armZeroTimerWait while still on Ep 1 end screen must NOT jump Ep 1 back to 0:00');

    // Now Prime auto-advances to Ep 2 at 0:00 -> MUST preserve ocrWaitingForStart AND pause Ep 2 at fixedNudge (+1.0s)!
    advanceMs(1500);
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep2', title: 'Ep 2', paused: false, ended: false, buffering: false, currentTime: 0.2, duration: 1440, isAdPlaying: false } });
    assert.strictEqual(vm.runInContext('sessionState.ocrWaitingForStart', vCtx), true, 'Ep 2 load while timer waiting at 00:00:00 must keep ocrWaitingForStart active');
    const ep2Parked = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'pauseAndSeek' && Math.abs(m.msg.command.time - 1.0) < 0.05);
    assert.ok(ep2Parked, 'Ep 2 load during 00:00 wait must pause Ep 2 at preserved +1.0s fixed nudge');

    // 26B. Case 2: paused=true at duration - 2.0s (ended=false, e.g. Prime Next Episode overlay before native ended fires) -> MUST NOT pause Streamer!
    vMock.dispatchFromTab(301, { type: 'master:startFromOcrTrigger', seconds: 1, capturedAtMs: vm.runInContext('Date.now()', vCtx), streamerTimeAtCapture: 1446.5 });
    for (let ch = 0; ch < 10; ch++) {
      advanceMs(143700);
      vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 1446.5 + (ch + 1) * 143.7, duration: 10800, isAdPlaying: false } });
      vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep2', title: 'Ep 2', paused: false, ended: false, buffering: false, currentTime: 2.0 + (ch + 1) * 143.6, duration: 1440, isAdPlaying: false } });
    }
    advanceMs(300);
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep2', title: 'Ep 2', paused: true, ended: false, buffering: false, currentTime: 1438.2, duration: 1440, isAdPlaying: false } });
    const streamerPausedOnEnd2 = vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && m.msg.command.action === 'pause');
    assert.strictEqual(streamerPausedOnEnd2, undefined, 'Auto-pause at duration - 1.8s (Ep 2 end card) must NEVER pause Streamer!');
    assert.strictEqual(vm.runInContext('sessionState.syncLocked', vCtx), false);
    assert.strictEqual(vm.runInContext('sessionState.episodeChangedNotice', vCtx), true);

    // 26C. Case 3: Temporary <video> unmount (hasVideo=false) right at end of Episode 3 -> MUST unlock and NEVER pause Streamer!
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep3', title: 'Ep 3', paused: false, ended: false, buffering: false, currentTime: 1430, duration: 1440, isAdPlaying: false } });
    vMock.dispatchFromTab(301, { type: 'master:lockCurrentOffset' });
    advanceMs(2000);
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep3', title: 'Ep 3', paused: false, ended: false, buffering: false, currentTime: 1432, duration: 1440, isAdPlaying: false } });
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: false, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep3', title: 'Ep 3', isAdPlaying: false } });
    const streamerPausedOnUnmount = vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && m.msg.command.action === 'pause');
    assert.strictEqual(streamerPausedOnUnmount, undefined, 'Temporary <video> unmount near end of episode must NEVER pause Streamer');
    assert.strictEqual(vm.runInContext('sessionState.episodeChangedNotice', vCtx), true);
  }

  // 27. Archive vs Live Drift/Resync/Ad-Recovery Direction Switch
  {
    const { vMock, advanceMs } = createVirtualBackgroundEnv();
    vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', isLive: false, url: 'https://www.youtube.com/watch?v=dirTest', paused: false, buffering: false, currentTime: 500, duration: 10800, isAdPlaying: false }
    });
    vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', paused: false, buffering: false, currentTime: 100, duration: 1440, isAdPlaying: false }
    });
    vMock.dispatchFromTab(301, { type: 'master:lockCurrentOffset' }); // offset = -400

    // 27A. Archive manual resync (master:resyncToLockedOffset mid-episode): MUST seek Streamer (301) to match Content (302), leaving Content untouched!
    advanceMs(2000);
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 505, duration: 10800, isAdPlaying: false } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 102, duration: 1440, isAdPlaying: false } }); // expected streamer = 102 - (-400) = 502 (diff = -3s)
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(302, { type: 'master:resyncToLockedOffset' });
    const archResyncStreamer = vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 502) < 0.2);
    const archResyncContentSeek = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && (m.msg.command.action === 'seek' || m.msg.command.action === 'seekAndPlay'));
    assert.ok(archResyncStreamer, 'Archive manual resync must align Streamer (301) to 502s matching Content');
    assert.strictEqual(archResyncContentSeek, undefined, 'Archive manual resync must NEVER seek Content (302)');

    // 27B. Archive Streamer Ad Recovery: Streamer finishes ad -> aligns Streamer back to Content without seeking Content!
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 502, duration: 10800, isAdPlaying: true } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: true, buffering: false, currentTime: 102, duration: 1440, isAdPlaying: false } });
    advanceMs(2000);
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 505, duration: 10800, isAdPlaying: false } }); // drifted during ad
    advanceMs(2100);
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 507, duration: 10800, isAdPlaying: false } });
    const adRecStreamer = vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 502) < 0.2);
    const adRecContentSeek = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay');
    assert.ok(adRecStreamer, 'Archive post-streamer-ad recovery must align Streamer (301) back to Content');
    assert.strictEqual(adRecContentSeek, undefined, 'Archive post-streamer-ad recovery must NOT seek Content');

    // 27C. Live Stream manual resync (isLive: true): MUST align Content (302) -> Streamer (301), never seeking Live Streamer!
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: true, paused: false, buffering: false, currentTime: 600, duration: 10800, isAdPlaying: false } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 195, duration: 1440, isAdPlaying: false } }); // expected content = 200
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(302, { type: 'master:resyncToLockedOffset' });
    const liveResyncContent = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 200) < 0.2);
    const liveResyncStreamer = vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && (m.msg.command.action === 'seek' || m.msg.command.action === 'seekAndPlay'));
    assert.ok(liveResyncContent, 'Live mode resync must align Content (302) to Streamer (200s)');
    assert.strictEqual(liveResyncStreamer, undefined, 'Live mode resync must NEVER seek Live Streamer');
  }

  // 28. Bidirectional Manual Seek in Archive Mode (Streamer Scrub -> Content Follows; Content Scrub -> Streamer Follows; Zero Bounce-Back)
  {
    const { vMock, vCtx, advanceMs } = createVirtualBackgroundEnv();
    vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', isLive: false, url: 'https://www.youtube.com/watch?v=archiveSeek', paused: false, buffering: false, currentTime: 500, duration: 10800, isAdPlaying: false }
    });
    vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', paused: false, buffering: false, currentTime: 100, duration: 1440, isAdPlaying: false }
    });
    vMock.dispatchFromTab(301, { type: 'master:lockCurrentOffset' }); // offset = -400
    advanceMs(2500);
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 502.5, duration: 10800, isAdPlaying: false } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 102.5, duration: 1440, isAdPlaying: false } });

    // 28A. User manually scrubs STREAMER forward (+30s: 502.5 -> 532.5) -> Content (302) MUST follow to 132.5s and Streamer MUST NOT bounce back!
    advanceMs(200);
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 532.5, duration: 10800, isAdPlaying: false } });
    const contentFollow = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 132.5) < 0.2);
    assert.ok(contentFollow, 'Manual forward scrub on Archive Streamer must mirror seekAndPlay onto Content (132.5s)');
    // Even if Content hasn't completed its seek yet 100ms later, Streamer MUST NOT be bounced back by Content's old time!
    advanceMs(100);
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 102.7, duration: 1440, isAdPlaying: false } });
    const streamerBouncedBack = vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command');
    assert.strictEqual(streamerBouncedBack, undefined, 'Content lag right after Streamer scrub must NEVER bounce Streamer back');

    // Content completes seek to 132.6s -> now user manually scrubs CONTENT forward (+60s: 132.6 -> 192.6) -> Streamer (301) follows to 592.6s!
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 132.6, duration: 1440, isAdPlaying: false } });
    advanceMs(1500);
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 192.6, duration: 1440, isAdPlaying: false } });
    const streamerFollow = vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 592.6) < 0.2);
    assert.ok(streamerFollow, 'Manual forward scrub on Content must mirror seekAndPlay onto Archive Streamer (592.6s)');
    // Streamer settles at 592.6s without bouncing Content back!
    advanceMs(100);
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 592.6, duration: 10800, isAdPlaying: false } });
    const contentBouncedBack = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command');
    assert.strictEqual(contentBouncedBack, undefined, 'Streamer confirming mirrored seek must NEVER bounce Content back');

    // 28B. User scrubs Streamer backwards before Content 0:00 (380s -> expected -20s < 0) -> arms waitingForPositiveContentStart (Content paused at 0:00), does not pause Streamer!
    advanceMs(1500);
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 380.0, duration: 10800, isAdPlaying: false } });
    assert.strictEqual(vm.runInContext('sessionState.waitingForPositiveContentStart', vCtx), true);
    const holdZeroCmd = vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'pauseAndSeek' && m.msg.command.time === 0);
    assert.ok(holdZeroCmd, 'Scrubbing Streamer before Content 0:00 must hold Content paused at 0:00');
  }

  // 29. Real content-script.js Streamer VM: Episode 1 End Triggers Next-Episode Timer Watcher & Auto-Starts on 00:00:00 -> 00:00:01
  {
    const csCode = fs.readFileSync(path.join(__dirname, '..', 'chrome-extension', 'content-script.js'), 'utf-8');
    const ocrCode = fs.readFileSync(path.join(__dirname, '..', 'chrome-extension', 'ocr-engine.js'), 'utf-8');

    let clockMs = 1700001000000;
    let perfMs = 1000;
    class VDate2 extends Date {
      constructor(...a) { if (a.length === 0) super(clockMs); else super(...a); }
      static now() { return clockMs; }
    }
    const csIntervals = new Map();
    const csTimeouts = new Map();
    let tSeq = 1;
    const vSetInterval = (fn, ms = 100) => { const id = tSeq++; csIntervals.set(id, { interval: Math.max(10, ms), nextAt: clockMs + Math.max(10, ms), fn }); return id; };
    const vClearInterval = (id) => { csIntervals.delete(id); };
    const vSetTimeout = (fn, ms = 0) => { const id = tSeq++; csTimeouts.set(id, { at: clockMs + Math.max(0, ms), fn }); return id; };
    const vClearTimeout = (id) => { csTimeouts.delete(id); };

    const makeEl2 = (tag = 'div', id = '') => {
      const classes = new Set();
      return {
        tagName: tag.toUpperCase(),
        id,
        style: {},
        value: '',
        textContent: '',
        children: [],
        childNodes: [],
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          toggle: (c, force) => { if (typeof force === 'boolean') { if (force) classes.add(c); else classes.delete(c); } else if (classes.has(c)) classes.delete(c); else classes.add(c); },
          contains: (c) => classes.has(c)
        },
        setAttribute: () => {},
        getAttribute: () => null,
        removeAttribute: () => {},
        hasAttribute: () => false,
        addEventListener: () => {},
        removeEventListener: () => {},
        appendChild: (c) => c,
        remove: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => null,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
        getContext: () => ({ fillStyle: '', fillRect: () => {}, fillText: () => {}, drawImage: () => {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }) }),
        toDataURL: () => 'data:image/png;base64,STR',
        play: () => Promise.resolve(),
        pause: () => {},
        click: () => {}
      };
    };

    const elMap = new Map();
    const mockVid = makeEl2('video', 'yt-vid');
    mockVid.duration = 10800;
    mockVid.currentTime = 1800;
    mockVid.paused = false;
    mockVid.ended = false;
    mockVid.readyState = 4;
    mockVid.playbackRate = 1.0;
    mockVid.volume = 1.0;
    mockVid.muted = false;
    mockVid.videoWidth = 1280;
    mockVid.videoHeight = 720;

    const csMsgs = [];
    const csListeners = [];
    let mockOcrSeconds = 1440;
    let activeSessionSnapshot = {
      extensionEnabled: true,
      syncLocked: true,
      episodeChangedNotice: false,
      ocrWaitingForStart: false,
      ocrNormalizedRect: { vx: 0.1, vy: 0.1, vw: 0.2, vh: 0.1, target: 'viewport' },
      streamer: { hasVideo: true, platform: 'youtube', paused: false, currentTime: 1800 },
      content: { hasVideo: true, platform: 'prime', paused: false, ended: false, currentTime: 1435, duration: 1440 }
    };

    const csWin = {
      innerWidth: 1280,
      innerHeight: 720,
      location: { hostname: 'www.youtube.com', href: 'https://www.youtube.com/watch?v=stream1', pathname: '/watch', protocol: 'https:', search: '' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      addEventListener: () => {},
      removeEventListener: () => {}
    };
    const mockDoc = {
      documentElement: makeEl2('html'),
      body: makeEl2('body'),
      title: 'WatchAlong Stream',
      getElementById: (id) => {
        if (id === 'wps-root-container' && !elMap.has(id)) return null;
        if (!elMap.has(id)) elMap.set(id, makeEl2('div', id));
        return elMap.get(id);
      },
      createElement: (tag) => {
        const el = makeEl2(tag);
        if (tag === 'div') {
          let _ih = '';
          Object.defineProperty(el, 'innerHTML', { get: () => _ih, set: (v) => { _ih = v; elMap.set('wps-root-container', el); } });
        }
        return el;
      },
      querySelectorAll: (sel) => (sel === 'video' ? [mockVid] : []),
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {}
    };

    const csCtx = vm.createContext({
      window: csWin,
      self: csWin,
      document: mockDoc,
      location: csWin.location,
      navigator: { userActivation: { hasBeenActive: true } },
      sessionStorage: { getItem: () => 'streamer', setItem: () => {}, removeItem: () => {} },
      chrome: {
        runtime: {
          id: 'test-ext',
          lastError: null,
          onMessage: { addListener: (fn) => csListeners.push(fn) },
          sendMessage: (msg, cb) => {
            csMsgs.push({ ...msg });
            if (msg.type === 'session:get') {
              if (cb) cb({ ok: true, myRole: 'streamer', session: activeSessionSnapshot });
            } else if (msg.type === 'tab:reportState') {
              if (cb) cb({ ok: true, myRole: 'streamer', session: activeSessionSnapshot });
            } else if (msg.type === 'master:armZeroTimerWait') {
              activeSessionSnapshot = { ...activeSessionSnapshot, episodeChangedNotice: false, ocrWaitingForStart: true };
              if (cb) cb({ ok: true, session: activeSessionSnapshot });
            } else if (msg.type === 'ocr:captureVisibleTab') {
              if (cb) cb({ ok: true, dataUrl: 'data:image/png;base64,AAA', capturedAtMs: clockMs });
            } else if (cb) {
              cb({ ok: true });
            }
          }
        },
        storage: { local: { get: (_k, cb) => cb && cb({}), set: (_v, cb) => cb && cb() } }
      },
      performance: { now: () => perfMs },
      requestAnimationFrame: (cb) => vSetTimeout(() => cb(perfMs), 16),
      Image: class { set src(_v) { vSetTimeout(() => this.onload && this.onload(), 4); } get width() { return 1280; } get height() { return 720; } },
      Date: VDate2,
      Math, Number, Boolean, Array, Object, WeakSet, Set, Map, URLSearchParams,
      setTimeout: vSetTimeout, clearTimeout: vClearTimeout, setInterval: vSetInterval, clearInterval: vClearInterval,
      console
    });
    csWin.window = csWin;
    csWin.document = mockDoc;
    vm.runInContext(ocrCode, csCtx);
    vm.runInContext(csCode, csCtx);

    csWin.WatchPartyOCR.recognizeTimerFromDataUrl = async () => ({
      ok: true,
      seconds: mockOcrSeconds,
      formatted: mockOcrSeconds === 0 ? '00:00:00' : `00:00:${String(mockOcrSeconds).padStart(2, '0')}`,
      isNegative: false
    });

    const stepStreamerSim = async (ms) => {
      const target = clockMs + ms;
      while (clockMs < target) {
        const dt = Math.min(50, target - clockMs);
        clockMs += dt;
        perfMs += dt;
        mockVid.currentTime += dt / 1000;
        for (const [id, t] of Array.from(csTimeouts.entries())) {
          if (t.at <= clockMs) { csTimeouts.delete(id); t.fn(); }
        }
        for (const [, iv] of Array.from(csIntervals.entries())) {
          while (iv.nextAt <= clockMs) {
            iv.nextAt += iv.interval;
            iv.fn();
          }
        }
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      }
    };

    // Ep 1 ends -> Streamer receives session:update with syncLocked=false, episodeChangedNotice=true
    activeSessionSnapshot = {
      ...activeSessionSnapshot,
      syncLocked: false,
      episodeChangedNotice: true,
      content: { hasVideo: true, platform: 'prime', paused: true, ended: true, currentTime: 1440, duration: 1440 }
    };
    csListeners.forEach((fn) => fn({ type: 'session:update', session: activeSessionSnapshot }, {}, () => {}));
    assert.ok(elMap.get('wps-time-readout').textContent.includes('配信再生のまま次話タイマー待機中'), 'HUD readout must indicate streamer continues playing while waiting for next episode timer');
    assert.ok(elMap.get('wps-ocr-msg').textContent.includes('次話タイマー待機中'), 'OCR status must automatically show next-episode timer standby');

    // Run watcher tick at 1440s, then reset OCR timer to 00:00:00 -> emits master:armZeroTimerWait with autoFromWatcher=true!
    await stepStreamerSim(900);
    mockOcrSeconds = 0;
    csMsgs.length = 0;
    await stepStreamerSim(900);
    const armWatcherMsg = csMsgs.find((m) => m.type === 'master:armZeroTimerWait');
    assert.ok(armWatcherMsg && armWatcherMsg.autoFromWatcher === true, 'Next-episode watcher detecting 00:00:00 must arm zero-wait with autoFromWatcher=true');

    // Streamer counts 00:00:01 -> emits master:startFromOcrTrigger automatically!
    mockOcrSeconds = 1;
    csMsgs.length = 0;
    await stepStreamerSim(500);
    const trigMsg = csMsgs.find((m) => m.type === 'master:startFromOcrTrigger' && m.seconds === 1);
    assert.ok(trigMsg, 'Zero-wait watcher must emit master:startFromOcrTrigger when timer hits 00:00:01');

    csWin.__watchPartySyncCleanup();
  }

  // 30. Slow MSE Seek Echo Guard (1.8s buffering before seek completes) & End-Card Auto-Pause at duration - 4.2s
  {
    const { vMock, vCtx, advanceMs } = createVirtualBackgroundEnv();
    vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', isLive: false, url: 'https://www.youtube.com/watch?v=slowMse', paused: false, buffering: false, currentTime: 500, duration: 10800, isAdPlaying: false }
    });
    vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep1', paused: false, buffering: false, currentTime: 100, duration: 1440, isAdPlaying: false }
    });
    vMock.dispatchFromTab(301, { type: 'master:lockCurrentOffset' }); // offset = -400
    advanceMs(2000);
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 502, duration: 10800, isAdPlaying: false } });
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 102, duration: 1440, isAdPlaying: false } });

    // Streamer manually scrubs +120s (502 -> 622); Content gets seekAndPlay(222)
    advanceMs(200);
    vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 622, duration: 10800, isAdPlaying: false } });
    // Content buffers at old time 102s for 1800ms, then finally completes seek to 222.5s (> 1200ms after command!)
    for (let i = 0; i < 4; i++) {
      advanceMs(450);
      vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 622 + (i + 1) * 0.45, duration: 10800, isAdPlaying: false } });
      vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: true, currentTime: 102, duration: 1440, isAdPlaying: false } });
    }
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 222.5, duration: 1440, isAdPlaying: false } });
    const slowEchoBounce = vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay');
    assert.strictEqual(slowEchoBounce, undefined, 'Slow 1.8s MSE seek completion near auto-seek target must NOT bounce Streamer back');

    // End-card auto-pause at duration - 4.2s MUST unlock without pausing Streamer
    advanceMs(1213000 / 10);
    for (let ch = 1; ch < 10; ch++) {
      advanceMs(121300);
      vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 623.8 + ch * 121.3, duration: 10800, isAdPlaying: false } });
      vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, ended: false, buffering: false, currentTime: 222.5 + ch * 121.3, duration: 1440, isAdPlaying: false } });
    }
    vMock.sentMessagesToTab.length = 0;
    vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: true, ended: false, buffering: false, currentTime: 1435.8, duration: 1440, isAdPlaying: false } });
    const pausedStreamerEarlyCard = vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && m.msg.command.action === 'pause');
    assert.strictEqual(pausedStreamerEarlyCard, undefined, 'End-card pause at duration - 4.2s must NOT pause Streamer');
    assert.strictEqual(vm.runInContext('sessionState.episodeChangedNotice', vCtx), true);
  }

  // 31. In-Flight Auto-Seek Guard (Fix A), Long-Movie In-Episode >15m Scrub (Fix B), & Content-Scrub Settle on Streamer (Fix C)
  {
    // 31A: Archive mode -> Streamer scrubs 502->622, Content reports stale 102.5s (buffering:false) at +1400ms
    const envA = createVirtualBackgroundEnv();
    envA.vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', isLive: false, url: 'https://www.youtube.com/watch?v=fixA', paused: false, buffering: false, currentTime: 500, duration: 10800, isAdPlaying: false }
    });
    envA.vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/fixA', paused: false, buffering: false, currentTime: 100, duration: 1440, isAdPlaying: false }
    });
    envA.vMock.dispatchFromTab(301, { type: 'master:lockCurrentOffset' }); // offset = -400
    envA.advanceMs(2000);
    envA.vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 502, duration: 10800, isAdPlaying: false } });
    envA.vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 102, duration: 1440, isAdPlaying: false } });

    envA.advanceMs(200);
    envA.vMock.sentMessagesToTab.length = 0;
    envA.vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 622, duration: 10800, isAdPlaying: false } });
    const seekContentA = envA.vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 222) < 0.5);
    assert.ok(seekContentA, '31A: Streamer manual scrub 502->622 must seek Content to 222');

    // +700ms and +1400ms: Content still reports stale pre-seek time 102.5s without buffering=true -> Streamer must NOT be snapped back!
    envA.vMock.sentMessagesToTab.length = 0;
    envA.advanceMs(700);
    envA.vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 622.7, duration: 10800, isAdPlaying: false } });
    envA.vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 102.5, duration: 1440, isAdPlaying: false } });
    envA.advanceMs(700);
    envA.vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 623.4, duration: 10800, isAdPlaying: false } });
    envA.vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 102.5, duration: 1440, isAdPlaying: false } });
    const falseSnapBackStreamer = envA.vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && (m.msg.command.action === 'seek' || m.msg.command.action === 'nudge' || m.msg.command.action === 'seekAndPlay'));
    assert.strictEqual(falseSnapBackStreamer, undefined, '31A: In-flight Content seek must block Archive settle from snapping Streamer back to stale Content time');

    // +400ms (1800ms total): Content lands at 222.2s -> must NOT bounce Streamer back via seekAndPlay and stay locked
    envA.vMock.sentMessagesToTab.length = 0;
    envA.advanceMs(400);
    envA.vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 623.8, duration: 10800, isAdPlaying: false } });
    envA.vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 222.2, duration: 1440, isAdPlaying: false } });
    const slowLandBounce = envA.vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay');
    assert.strictEqual(slowLandBounce, undefined, '31A: Slow Content seek landing at 222.2s must NOT bounce Streamer back');
    assert.strictEqual(vm.runInContext('sessionState.syncLocked', envA.vCtx), true, '31A: syncLocked must remain true');

    // 31B: 2-hour movie (+1200s manual Streamer scrub inside movie stays locked) vs backward out-of-episode jump triggers episodeChangedNotice
    const envB = createVirtualBackgroundEnv();
    envB.vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', isLive: false, url: 'https://www.youtube.com/watch?v=movieB', paused: false, buffering: false, currentTime: 100, duration: 10800, isAdPlaying: false }
    });
    envB.vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/movieB', paused: false, buffering: false, currentTime: 100, duration: 7200, isAdPlaying: false }
    });
    envB.vMock.dispatchFromTab(301, { type: 'master:lockCurrentOffset' }); // offset = 0
    envB.advanceMs(3000);
    envB.vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 103, duration: 10800, isAdPlaying: false } });
    envB.vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 103, duration: 7200, isAdPlaying: false } });

    envB.advanceMs(200);
    envB.vMock.sentMessagesToTab.length = 0;
    envB.vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 1303, duration: 10800, isAdPlaying: false } });
    assert.strictEqual(vm.runInContext('sessionState.syncLocked', envB.vCtx), true, '31B: +1200s Streamer scrub inside 2-hour movie must keep syncLocked=true');
    assert.strictEqual(vm.runInContext('sessionState.episodeChangedNotice', envB.vCtx), false, '31B: +1200s Streamer scrub inside 2-hour movie must NOT trigger episodeChangedNotice');
    const movieFollow = envB.vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 1303) < 0.5);
    assert.ok(movieFollow, '31B: Content must receive seekAndPlay(1303) after +1200s in-movie Streamer scrub');

    const envB2 = createVirtualBackgroundEnv();
    envB2.vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', isLive: false, url: 'https://www.youtube.com/watch?v=ep2Back', paused: false, buffering: false, currentTime: 3000, duration: 10800, isAdPlaying: false }
    });
    envB2.vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/ep2Back', paused: false, buffering: false, currentTime: 600, duration: 1440, isAdPlaying: false }
    });
    envB2.vMock.dispatchFromTab(301, { type: 'master:lockCurrentOffset' }); // offset = -2400
    envB2.advanceMs(3000);
    envB2.vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 3003, duration: 10800, isAdPlaying: false } });
    envB2.vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 603, duration: 1440, isAdPlaying: false } });
    envB2.advanceMs(200);
    envB2.vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 1200, duration: 10800, isAdPlaying: false } });
    assert.strictEqual(vm.runInContext('sessionState.syncLocked', envB2.vCtx), false, '31B: Backward scrub out of Episode 2 into Episode 1 (expectedContent=-1200) must unlock sync');
    assert.strictEqual(vm.runInContext('sessionState.episodeChangedNotice', envB2.vCtx), true, '31B: Backward scrub out of Episode 2 must raise episodeChangedNotice');

    // 31C: Content manual scrub in Archive mode arms postSeekSettle -> settles lag on Streamer via smooth nudge, zero commands to Content
    const envC = createVirtualBackgroundEnv();
    envC.vMock.dispatchFromTab(301, {
      type: 'tab:assignRole',
      role: 'streamer',
      initialState: { hasVideo: true, platform: 'youtube', isLive: false, url: 'https://www.youtube.com/watch?v=fixC', paused: false, buffering: false, currentTime: 600, duration: 10800, isAdPlaying: false }
    });
    envC.vMock.dispatchFromTab(302, {
      type: 'tab:assignRole',
      role: 'content',
      initialState: { hasVideo: true, platform: 'prime', url: 'https://www.amazon.co.jp/gp/video/detail/fixC', paused: false, buffering: false, currentTime: 200, duration: 1440, isAdPlaying: false }
    });
    envC.vMock.dispatchFromTab(301, { type: 'master:lockCurrentOffset' }); // offset = -400
    envC.advanceMs(2000);
    envC.vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 602, duration: 10800, isAdPlaying: false } });
    envC.vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 202, duration: 1440, isAdPlaying: false } });

    envC.advanceMs(200);
    envC.vMock.sentMessagesToTab.length = 0;
    envC.vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 600, duration: 1440, isAdPlaying: false } });
    const seekStreamerC = envC.vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && m.msg.command.action === 'seekAndPlay' && Math.abs(m.msg.command.time - 1000) < 0.5);
    assert.ok(seekStreamerC, '31C: Content manual scrub 202->600 must seek Streamer to 1000');

    envC.vMock.sentMessagesToTab.length = 0;
    envC.advanceMs(1500);
    envC.vMock.dispatchFromTab(301, { type: 'tab:reportState', state: { hasVideo: true, platform: 'youtube', isLive: false, paused: false, buffering: false, currentTime: 1000.8, duration: 10800, isAdPlaying: false } });
    envC.vMock.dispatchFromTab(302, { type: 'tab:reportState', state: { hasVideo: true, platform: 'prime', paused: false, buffering: false, currentTime: 601.5, duration: 1440, isAdPlaying: false } });
    const streamerSettleNudge = envC.vMock.sentMessagesToTab.find((m) => m.tabId === 301 && m.msg.type === 'player:command' && m.msg.command.action === 'nudge' && m.msg.command.mode === 'smooth' && m.msg.command.delta > 0);
    const contentTouched = envC.vMock.sentMessagesToTab.find((m) => m.tabId === 302 && m.msg.type === 'player:command');
    assert.ok(streamerSettleNudge, '31C: Streamer must receive smooth positive settle nudge after Content scrub');
    assert.strictEqual(contentTouched, undefined, '31C: Content must receive ZERO commands during Streamer settle');
  }

  console.log('✅ All 31 integration scenarios passed successfully!');
})();
