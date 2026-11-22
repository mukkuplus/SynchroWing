function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

let isExtensionEnabled = true;

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

async function refreshPopup() {
  const activeTab = await getActiveTab();
  chrome.runtime.sendMessage({ type: 'session:get' }, (res) => {
    if (!res || !res.session) return;
    const sess = res.session;
    isExtensionEnabled = sess.extensionEnabled !== false;

    const powerBtn = document.getElementById('pop-power-toggle');
    const mainControls = document.getElementById('pop-main-controls');
    if (isExtensionEnabled) {
      powerBtn.textContent = '🟢 ON (有効 — クリックでOFF)';
      powerBtn.classList.remove('off');
      mainControls.style.opacity = '1';
      mainControls.style.pointerEvents = 'auto';
    } else {
      powerBtn.textContent = '⚪ OFF (停止中 — クリックでON)';
      powerBtn.classList.add('off');
      mainControls.style.opacity = '0.45';
      mainControls.style.pointerEvents = 'none';
    }

    const isStreamer = activeTab && activeTab.id === sess.streamerTabId;
    const isContent = activeTab && activeTab.id === sess.contentTabId;

    document.getElementById('pop-role-streamer').classList.toggle('active', Boolean(isStreamer));
    document.getElementById('pop-role-content').classList.toggle('active', Boolean(isContent));

    const sTime = formatTime(sess.streamer.currentTime);
    const cTime = formatTime(sess.content.currentTime);
    const drift = (sess.driftSeconds || 0).toFixed(2);
    document.getElementById('pop-status').textContent =
      `🎙配信: ${sTime} | 🎬本編: ${cTime} (誤差: ${drift}s)`;
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  refreshPopup();
  setInterval(refreshPopup, 400);

  document.getElementById('pop-power-toggle').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'extension:setEnabled', enabled: !isExtensionEnabled }, refreshPopup);
  });

  document.getElementById('pop-role-streamer').addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!tab) return;
    if (tab.url && tab.url.startsWith('file://')) {
      try {
        await chrome.tabs.sendMessage(tab.id, {
          type: 'player:command',
          command: { action: 'promptFileStreamerWarning' }
        });
      } catch (_) {
        const targetUrl =
          chrome.runtime.getURL('local-player.html') +
          `?autoRole=streamer&src=${encodeURIComponent(tab.url)}`;
        await chrome.tabs.update(tab.id, { url: targetUrl });
      }
      window.close();
      return;
    }
    chrome.runtime.sendMessage({ type: 'tab:assignRole', tabId: tab.id, role: 'streamer' }, refreshPopup);
  });

  document.getElementById('pop-role-content').addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!tab) return;
    chrome.runtime.sendMessage({ type: 'tab:assignRole', tabId: tab.id, role: 'content' }, refreshPopup);
  });

  document.getElementById('pop-side-by-side').addEventListener('click', () => {
    const screenBounds = {
      availLeft: window.screen.availLeft || 0,
      availTop: window.screen.availTop || 0,
      availWidth: window.screen.availWidth || 1920,
      availHeight: window.screen.availHeight || 1040
    };
    chrome.runtime.sendMessage({ type: 'layout:sideBySide', ratio: 0.45, screenBounds }, (res) => {
      if (res && !res.ok && res.error) alert(res.error);
    });
  });

  document.getElementById('pop-overlay').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'layout:togglePipOverlay', mode: 'inpage-overlay' }, (res) => {
      if (res && !res.ok && res.error) alert(res.error);
    });
  });

  document.getElementById('pop-pip').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'layout:togglePipOverlay', mode: 'pip' });
  });

  document.querySelectorAll('.open-site').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetUrl = btn.getAttribute('data-url') || '';
      if (/^https:\/\//i.test(targetUrl)) {
        chrome.tabs.create({ url: targetUrl });
      }
    });
  });

  document.getElementById('pop-open-local').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('local-player.html') });
  });

  const popOpenManual = document.getElementById('pop-open-manual');
  if (popOpenManual) {
    popOpenManual.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('manual.html') });
    });
  }

  document.getElementById('pop-play-pause').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'master:playPause' });
  });

  document.getElementById('pop-back-5').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'master:seekRelative', delta: -5 });
  });

  document.getElementById('pop-fwd-5').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'master:seekRelative', delta: 5 });
  });

  document.querySelectorAll('.pop-nudge').forEach((btn) => {
    btn.addEventListener('click', () => {
      const delta = parseFloat(btn.getAttribute('data-delta'));
      chrome.runtime.sendMessage({ type: 'master:nudge', delta }, refreshPopup);
    });
  });

  document.getElementById('pop-timer-sync').addEventListener('click', () => {
    const val = document.getElementById('pop-timer-input').value.trim();
    const parsed = window.WatchPartyOCR.parseTimestampToSeconds(val);
    if (!parsed) return alert('12:34 または 01:05:20 の形式で入力してください');
    chrome.runtime.sendMessage({ type: 'master:syncToTimerSeconds', seconds: parsed.seconds }, refreshPopup);
  });
});
