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

  function closeTab(tabId) {
    tabs.delete(tabId);
    for (const fn of removedListeners) {
      fn(tabId);
    }
  }

  return {
    chrome,
    dispatchFromTab,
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

  console.log('✅ All 17 integration scenarios passed successfully!');
})();
