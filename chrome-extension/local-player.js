(function () {
  const fileInput = document.getElementById('file-input');
  const btnPick = document.getElementById('btn-pick-file');
  const video = document.getElementById('local-video');
  const dropHint = document.getElementById('drop-hint');
  const fileNameLabel = document.getElementById('file-name-label');

  const ALLOWED_VIDEO_EXT_RE = /\.(mp4|mkv|webm|mov|avi|m4v|ogv|ts)$/i;
  let currentObjectUrl = null;

  function revokeCurrentObjectUrl() {
    if (currentObjectUrl) {
      try {
        URL.revokeObjectURL(currentObjectUrl);
      } catch (_) {}
      currentObjectUrl = null;
    }
  }

  function setDropHintMessage(titleText, subtitleText, subtitleColor) {
    if (!dropHint) return;
    dropHint.textContent = '';
    const h3 = document.createElement('h3');
    h3.textContent = titleText;
    const p = document.createElement('p');
    p.style.color = subtitleColor || '#9aa5b8';
    p.style.fontSize = '12px';
    p.textContent = subtitleText;
    dropHint.appendChild(h3);
    dropHint.appendChild(p);
  }

  function loadFile(file) {
    if (!file) return;
    revokeCurrentObjectUrl();
    const url = URL.createObjectURL(file);
    currentObjectUrl = url;
    video.src = url;
    video.load();
    dropHint.style.display = 'none';
    fileNameLabel.textContent = file.name;
    document.title = `${file.name} - SynchroWing`;
  }

  window.addEventListener('pagehide', revokeCurrentObjectUrl);
  window.addEventListener('beforeunload', revokeCurrentObjectUrl);

  btnPick.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files[0]) {
      loadFile(fileInput.files[0]);
    }
  });

  window.addEventListener('dragover', (e) => {
    e.preventDefault();
  });

  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
      loadFile(e.dataTransfer.files[0]);
    }
  });

  // Auto-load local video file passed from file:// tab dialog (?src=file:///...&t=123)
  (async function autoLoadFromQuery() {
    try {
      const params = new URLSearchParams(location.search);
      const src = params.get('src');
      const startTime = parseFloat(params.get('t') || '0');
      if (!src || !/^file:\/\/\//i.test(src)) return;

      const decodedPath = decodeURIComponent(src);
      const fileName = decodedPath.split(/[\\/]/).pop() || 'ローカル動画';
      if (!ALLOWED_VIDEO_EXT_RE.test(fileName)) {
        fileNameLabel.textContent = '⚠ 動画ファイルのみ自動読込に対応しています';
        setDropHintMessage(
          '🎬 対応外のファイル形式です',
          '動画ファイル（mp4 / mkv / webm / mov 等）を直接ドラッグ＆ドロップしてください',
          '#ffd166'
        );
        return;
      }

      fileNameLabel.textContent = `⏳ 読み込み中: ${fileName}`;
      setDropHintMessage('⏳ ローカル動画を自動読み込み中...', fileName, '#9aa5b8');

      const resp = await fetch(src);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      revokeCurrentObjectUrl();
      const blobUrl = URL.createObjectURL(blob);
      currentObjectUrl = blobUrl;
      video.src = blobUrl;
      if (Number.isFinite(startTime) && startTime > 0) {
        video.addEventListener(
          'loadedmetadata',
          () => {
            video.currentTime = startTime;
          },
          { once: true }
        );
      }
      video.load();
      dropHint.style.display = 'none';
      fileNameLabel.textContent = fileName;
      document.title = `${fileName} - SynchroWing`;
    } catch (_) {
      fileNameLabel.textContent = '⚠ 自動読込失敗（ドラッグ＆ドロップしてください）';
      setDropHintMessage(
        '🎬 自動読み込みできませんでした',
        '動画ファイルをこの画面へ直接ドラッグ＆ドロップするか、右上のボタンから選択してください',
        '#ffd166'
      );
    }
  })();
})();
