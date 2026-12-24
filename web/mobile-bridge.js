// Bridge lengkap untuk Clipmint Rust Mobile v0.5.0:
// - Background Foreground Service yt-dlp + ffmpeg (youtubedl-android) dengan notifikasi & WakeLock
// - Backend Rust Tauri v2 (Range media server, AI HTTP proxy, exports, update check)
// - Mobile polish: Keep Awake toggle, floating live progress pill, haptic feedback & glassmorphic dark UI
(function () {
  const isTauri = () =>
    Boolean(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);

  const hasYtDlp = () =>
    Boolean(window.ClipmintYtDlp && typeof window.ClipmintYtDlp.isAvailable === 'function' && window.ClipmintYtDlp.isAvailable());

  const invoke = (cmd, args = {}) => {
    if (!isTauri()) {
      return Promise.reject(new Error('Rust backend hanya tersedia di dalam aplikasi Tauri.'));
    }
    return window.__TAURI_INTERNALS__.invoke(cmd, args);
  };

  const buzz = (pattern = 12) => {
    try {
      if (window.ClipmintYtDlp && typeof window.ClipmintYtDlp.haptic === 'function') {
        window.ClipmintYtDlp.haptic();
      } else if (navigator.vibrate) {
        navigator.vibrate(pattern);
      }
    } catch (_) {}
  };

  const progressListeners = new Set();
  const emitProgress = (payload) => {
    updateFloatPill(payload.msg, payload.p, false);
    progressListeners.forEach((cb) => {
      try { cb(payload); } catch (_) {}
    });
  };

  let pendingResolve = null;
  window.__cmYtDlpProgress = (msg, p) => emitProgress({ msg, p });
  window.__cmYtDlpDone = (ok, title, filename, error) => {
    if (ok) {
      buzz([20, 40, 20]);
      updateFloatPill(`Ready · ${title || filename}`, 1, true);
      setTimeout(() => hideFloatPill(), 4500);
    } else {
      updateFloatPill(error || 'Download stopped', 0, false, true);
      setTimeout(() => hideFloatPill(), 3500);
    }
    if (pendingResolve) {
      const r = pendingResolve;
      pendingResolve = null;
      r({ ok, title, filename, error });
    }
  };

  // Floating live progress pill (stays visible while navigating between tabs)
  function ensureFloatPill() {
    let el = document.getElementById('cmFloatPill');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'cmFloatPill';
    el.innerHTML = `
      <div class="cmFpTop">
        <span class="cmFpDot"></span>
        <span class="cmFpTxt">Starting…</span>
        <button id="cmFpCancel" type="button">✕</button>
      </div>
      <div class="cmFpTrack"><div class="cmFpBar"></div></div>
    `;
    el.querySelector('#cmFpCancel').onclick = () => {
      buzz();
      window.clipmintDesktop && window.clipmintDesktop.cancelLink();
      hideFloatPill();
    };
    document.body.appendChild(el);
    return el;
  }

  function updateFloatPill(msg, p, done, err) {
    if (!isTauri()) return;
    const el = ensureFloatPill();
    el.classList.add('show');
    el.classList.toggle('done', !!done);
    el.classList.toggle('err', !!err);
    el.querySelector('.cmFpTxt').textContent = msg || 'Working in background…';
    if (p != null && isFinite(p)) {
      el.querySelector('.cmFpBar').style.width = `${Math.round(p * 100)}%`;
    }
    el.querySelector('#cmFpCancel').style.display = done || err ? 'none' : 'inline-flex';
  }

  function hideFloatPill() {
    const el = document.getElementById('cmFloatPill');
    if (el) el.classList.remove('show');
  }

  try {
    const ev = window.__TAURI__ && window.__TAURI__.event;
    if (ev && typeof ev.listen === 'function') {
      ev.listen('cm:linkProgress', (event) => emitProgress(event.payload));
    }
  } catch (_) {}

  const RESOLVER_KEY = 'clipmint-mobile-resolver-url';
  const getResolverUrl = () => {
    try { return localStorage.getItem(RESOLVER_KEY) || ''; } catch (_) { return ''; }
  };
  const setResolverUrl = (val) => {
    try {
      if (val && val.trim()) localStorage.setItem(RESOLVER_KEY, val.trim());
      else localStorage.removeItem(RESOLVER_KEY);
    } catch (_) {}
  };

  async function loadDownloadedUrlIntoPage(localUrl, filename) {
    const res = await fetch(localUrl);
    if (!res.ok) throw new Error(`Gagal memuat file lokal (HTTP ${res.status})`);
    const blob = await res.blob();
    const mime = blob.type || 'video/mp4';
    const file = new File([blob], filename || 'clipmint-video.mp4', { type: mime });
    const input = document.getElementById('file');
    if (input) {
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  // If a download finished while the app was backgrounded, pick it up automatically!
  async function checkPendingBgDownload() {
    if (!hasYtDlp() || typeof window.ClipmintYtDlp.consumePendingDownload !== 'function') return;
    if (pendingResolve) return; // foreground await is already handling it
    try {
      const raw = window.ClipmintYtDlp.consumePendingDownload();
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data && data.filename) {
        const info = await invoke('app_info').catch(() => null);
        const port = info && info.local_server_port ? info.local_server_port : 0;
        const localUrl = `http://127.0.0.1:${port}/downloads/${encodeURIComponent(data.filename)}`;
        updateFloatPill(`Loaded · ${data.title || data.filename}`, 1, true);
        setTimeout(() => hideFloatPill(), 4000);
        await loadDownloadedUrlIntoPage(localUrl, data.filename);
      }
    } catch (_) {}
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      checkPendingBgDownload();
    }
  });

  window.ClipmintRust = {
    isAvailable: isTauri,
    hasYtDlp,
    appInfo: () => invoke('app_info'),
    aiFetch: (url, options = {}) =>
      invoke('ai_http_request', {
        args: {
          url,
          method: options.method || 'GET',
          headers: options.headers || {},
          body: options.body || null,
        },
      }),
    saveExport: (filename, base64Data) =>
      invoke('save_export_file', { filename, base64Data }),
    listDownloads: () => invoke('list_downloads'),
    deleteDownload: (filename) => invoke('delete_download', { filename }),
    checkUpdate: () => invoke('check_update'),
    getResolverUrl,
    setResolverUrl,
  };

  if (isTauri()) {
    window.clipmintDesktop = {
      links: true,
      fetchLink: async (url, quality) => {
        buzz();
        const cleanUrl = String(url || '').trim();
        const q = String(quality || '1080');
        const info = await invoke('app_info').catch(() => null);
        const downloadsDir = info && info.downloads_dir ? info.downloads_dir : '';
        const port = info && info.local_server_port ? info.local_server_port : 0;

        if (hasYtDlp()) {
          updateFloatPill('Launching background yt-dlp…', 0.02);
          try {
            const res = await new Promise((resolve) => {
              pendingResolve = resolve;
              window.ClipmintYtDlp.fetchLink(cleanUrl, q, downloadsDir);
            });
            if (res && res.ok && res.filename) {
              // Consume marker so visibilitychange doesn't reload twice
              try { window.ClipmintYtDlp.consumePendingDownload(); } catch (_) {}
              const localUrl = `http://127.0.0.1:${port}/downloads/${encodeURIComponent(res.filename)}`;
              await loadDownloadedUrlIntoPage(localUrl, res.filename);
              return { ok: true, title: res.title || res.filename, file: res.filename };
            }
            return { ok: false, error: (res && res.error) || 'yt-dlp download failed.' };
          } catch (err) {
            return { ok: false, error: String((err && err.message) || err) };
          }
        }

        try {
          const r = await invoke('fetch_link', {
            url: cleanUrl,
            quality: q,
            resolverUrl: getResolverUrl() || null,
          });
          if (r && r.ok && r.url) {
            await loadDownloadedUrlIntoPage(r.url, r.filename || r.title);
          }
          return r;
        } catch (err) {
          return { ok: false, error: String((err && err.message) || err) };
        }
      },
      cancelLink: () => {
        if (hasYtDlp()) {
          try { window.ClipmintYtDlp.cancelLink(); } catch (_) {}
        }
        return invoke('cancel_link').catch(() => true);
      },
      openDownloads: () => showDownloadsModal(),
      onLinkProgress: (cb) => {
        progressListeners.add(cb);
        return () => progressListeners.delete(cb);
      },
    };

    const style = document.createElement('style');
    style.textContent = `
      /* Android edge-to-edge status bar clearance + subtle emerald glow */
      header {
        padding-top: max(env(safe-area-inset-top, 0px), 36px) !important;
        box-shadow: 0 10px 34px -18px rgba(61, 220, 151, 0.35);
      }
      header .wrap {
        flex-wrap: wrap !important;
        gap: 8px !important;
        padding-top: 8px !important;
        padding-bottom: 10px !important;
      }
      #mainNav.mainnav {
        order: 3;
        width: 100%;
        display: flex !important;
        flex-wrap: nowrap !important;
        overflow-x: auto !important;
        -webkit-overflow-scrolling: touch;
        scrollbar-width: none;
        gap: 6px !important;
        padding: 4px 0 2px !important;
      }
      #mainNav.mainnav::-webkit-scrollbar { display: none; }
      #mainNav.mainnav button {
        flex: 0 0 auto !important;
        white-space: nowrap !important;
        padding: 7px 12px !important;
        font-size: 13px !important;
      }
      body {
        padding-bottom: max(env(safe-area-inset-bottom, 0px), 24px);
        background-image: radial-gradient(circle at 80% -5%, rgba(61, 220, 151, 0.08), transparent 42%);
      }
      #cmMobTools {
        display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; align-items: center;
      }
      #cmMobTools button {
        font-size: 12px; font-weight: 500; padding: 7px 13px; border-radius: 999px;
        border: 1px solid var(--line, #2a332d);
        background: rgba(23, 28, 25, 0.85);
        backdrop-filter: blur(8px);
        color: var(--ink, #e5e9e6);
        cursor: pointer;
        transition: transform .15s ease, border-color .2s ease, background .2s ease;
      }
      #cmMobTools button:active { transform: scale(0.95); }
      #cmMobTools button.on {
        border-color: rgba(61, 220, 151, 0.65);
        background: rgba(61, 220, 151, 0.14);
        color: var(--mint, #3ddc97);
      }
      #cmYtBadge {
        font-size: 11.5px; font-weight: 500; color: var(--mint, #3ddc97);
        padding: 4px 10px; border-radius: 999px;
        background: rgba(61, 220, 151, 0.1);
        border: 1px solid rgba(61, 220, 151, 0.25);
        display: inline-flex; align-items: center; gap: 6px;
      }
      #cmYtBadge::before {
        content: ""; width: 6px; height: 6px; border-radius: 50%;
        background: var(--mint, #3ddc97);
        box-shadow: 0 0 8px var(--mint, #3ddc97);
        animation: cmPulse 1.8s ease-in-out infinite;
      }
      @keyframes cmPulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.45; transform: scale(0.8); }
      }
      @keyframes cmPopIn {
        from { opacity: 0; transform: translateY(18px) scale(0.96); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      #cmFloatPill {
        position: fixed; left: 14px; right: 14px; bottom: max(env(safe-area-inset-bottom, 0px), 16px);
        z-index: 99990; padding: 12px 14px; border-radius: 16px;
        background: rgba(14, 21, 17, 0.94);
        backdrop-filter: blur(14px);
        border: 1px solid rgba(61, 220, 151, 0.35);
        box-shadow: 0 18px 46px rgba(0,0,0,.5), 0 0 24px -10px rgba(61, 220, 151, 0.45);
        color: #eef5f0; font: 500 13px/1.3 system-ui, sans-serif;
        opacity: 0; transform: translateY(24px); pointer-events: none;
        transition: opacity .25s ease, transform .3s cubic-bezier(.22,1,.36,1);
      }
      #cmFloatPill.show { opacity: 1; transform: translateY(0); pointer-events: auto; }
      #cmFloatPill.done { border-color: rgba(61, 220, 151, 0.85); }
      #cmFloatPill.err { border-color: rgba(229, 72, 77, 0.75); }
      #cmFloatPill .cmFpTop { display: flex; align-items: center; gap: 9px; margin-bottom: 8px; }
      #cmFloatPill .cmFpDot {
        width: 8px; height: 8px; border-radius: 50%; background: #3ddc97;
        box-shadow: 0 0 10px #3ddc97; animation: cmPulse 1.2s ease-in-out infinite; flex: none;
      }
      #cmFloatPill.err .cmFpDot { background: #e5484d; box-shadow: 0 0 10px #e5484d; animation: none; }
      #cmFloatPill.done .cmFpDot { animation: none; }
      #cmFloatPill .cmFpTxt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      #cmFloatPill #cmFpCancel {
        border: 0; background: rgba(255,255,255,.1); color: #fff;
        width: 24px; height: 24px; border-radius: 50%; cursor: pointer;
        align-items: center; justify-content: center; font-size: 12px;
      }
      #cmFloatPill .cmFpTrack { height: 4px; border-radius: 999px; background: rgba(255,255,255,.1); overflow: hidden; }
      #cmFloatPill .cmFpBar {
        height: 100%; width: 4%; border-radius: 999px;
        background: linear-gradient(90deg, #1ea870, #3ddc97, #98ffd1);
        transition: width .2s ease;
      }
      #cmDlModal {
        position: fixed; inset: 0; z-index: 99999; background: rgba(0,0,0,.62);
        backdrop-filter: blur(6px);
        display: flex; align-items: center; justify-content: center; padding: 16px;
      }
      #cmDlModal .cmDlCard {
        background: var(--card, #171c19); color: var(--ink, #e5e9e6);
        border: 1px solid rgba(61, 220, 151, 0.25);
        border-radius: 18px; padding: 16px;
        width: min(420px, 100%); max-height: 75vh; overflow: auto;
        box-shadow: 0 24px 60px rgba(0,0,0,.55); font-family: system-ui, sans-serif;
        animation: cmPopIn .28s cubic-bezier(.22,1,.36,1);
      }
      #cmDlModal .cmDlItem {
        display: flex; align-items: center; justify-content: space-between;
        gap: 8px; padding: 10px 0; border-bottom: 1px solid var(--line, #2a332d);
      }
    `;
    document.head.appendChild(style);

    function fmtSize(b) {
      if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
      if (b >= 1024) return Math.round(b / 1024) + ' KB';
      return b + ' B';
    }

    async function showDownloadsModal() {
      buzz();
      document.getElementById('cmDlModal')?.remove();
      const items = await invoke('list_downloads').catch(() => []);
      const wrap = document.createElement('div');
      wrap.id = 'cmDlModal';
      const card = document.createElement('div');
      card.className = 'cmDlCard';
      card.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <strong>Cached Downloads (3 days)</strong>
        <button id="cmDlClose" style="border:0;background:none;color:var(--ink,#e5e9e6);font-size:18px;cursor:pointer;">✕</button>
      </div>`;
      if (!items.length) {
        const p = document.createElement('p');
        p.style.cssText = 'color:var(--soft,#99a39c);font-size:13px;margin:12px 0;';
        p.textContent = 'No downloaded videos cached yet.';
        card.appendChild(p);
      } else {
        items.forEach((it) => {
          const row = document.createElement('div');
          row.className = 'cmDlItem';
          const meta = document.createElement('div');
          meta.style.cssText = 'min-width:0;flex:1;';
          meta.innerHTML = `<div style="font-size:13px;font-weight:600;word-break:break-all;"></div>
            <div style="font-size:11px;color:var(--soft,#99a39c);">${fmtSize(it.size_bytes)}</div>`;
          meta.firstChild.textContent = it.filename;
          const loadBtn = document.createElement('button');
          loadBtn.textContent = 'Load';
          loadBtn.style.cssText = 'padding:6px 12px;border-radius:8px;border:0;background:var(--mint,#3ddc97);color:#03140b;font-weight:600;font-size:12px;';
          loadBtn.onclick = async () => {
            buzz();
            wrap.remove();
            try { await loadDownloadedUrlIntoPage(it.url, it.filename); } catch (e) { alert(String(e)); }
          };
          const delBtn = document.createElement('button');
          delBtn.textContent = '✕';
          delBtn.style.cssText = 'padding:6px 9px;border-radius:8px;border:1px solid var(--line,#2a332d);background:transparent;color:#e5484d;font-size:12px;';
          delBtn.onclick = async () => {
            buzz();
            await invoke('delete_download', { filename: it.filename });
            showDownloadsModal();
          };
          row.append(meta, loadBtn, delBtn);
          card.appendChild(row);
        });
      }
      wrap.appendChild(card);
      wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
      document.body.appendChild(wrap);
      document.getElementById('cmDlClose').onclick = () => wrap.remove();
    }

    document.addEventListener('DOMContentLoaded', () => {
      const linkRow = document.getElementById('linkRow');
      if (linkRow && !document.getElementById('cmMobTools')) {
        const bar = document.createElement('div');
        bar.id = 'cmMobTools';

        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.textContent = 'Downloads';
        dlBtn.onclick = () => showDownloadsModal();
        bar.appendChild(dlBtn);

        if (hasYtDlp()) {
          const awakeBtn = document.createElement('button');
          awakeBtn.type = 'button';
          let awake = false;
          awakeBtn.textContent = 'Keep Awake';
          awakeBtn.onclick = () => {
            buzz();
            awake = !awake;
            awakeBtn.classList.toggle('on', awake);
            awakeBtn.textContent = awake ? 'Awake ON' : 'Keep Awake';
            try { window.ClipmintYtDlp.setKeepAwake(awake); } catch (_) {}
          };
          bar.appendChild(awakeBtn);

          const badge = document.createElement('span');
          badge.id = 'cmYtBadge';
          badge.textContent = 'yt-dlp + ffmpeg · BG';
          bar.appendChild(badge);
        } else {
          const resBtn = document.createElement('button');
          resBtn.type = 'button';
          resBtn.textContent = 'Resolver URL';
          resBtn.onclick = () => {
            const cur = getResolverUrl();
            const next = prompt('Optional Cobalt API endpoint:', cur);
            if (next !== null) setResolverUrl(next);
          };
          bar.appendChild(resBtn);
        }

        linkRow.insertAdjacentElement('afterend', bar);
      }

      checkPendingBgDownload();

      setTimeout(async () => {
        try {
          const info = await invoke('check_update');
          if (!info || !info.available || !info.latest) return;
          document.getElementById('cmUpdate')?.remove();
          const d = document.createElement('div');
          d.id = 'cmUpdate';
          d.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:99999;display:flex;gap:10px;align-items:center;padding:11px 14px;border-radius:14px;background:#10231b;color:#fff;font:500 13px/1.3 system-ui,sans-serif;box-shadow:0 12px 36px rgba(0,0,0,.35);border:1px solid rgba(61,220,151,.35);max-width:calc(100vw - 28px);animation:cmPopIn .28s ease';
          const t = document.createElement('span');
          t.textContent = `Clipmint ${info.latest} available (current ${info.current}).`;
          const a = document.createElement('a');
          a.href = info.notes_url || '#';
          a.target = '_blank';
          a.textContent = 'View';
          a.style.cssText = 'background:#3ddc97;color:#062;padding:6px 10px;border-radius:999px;text-decoration:none;font-weight:600;white-space:nowrap';
          const x = document.createElement('button');
          x.textContent = '✕';
          x.style.cssText = 'background:none;border:0;color:#fff9;font-size:15px;cursor:pointer;padding:2px;';
          x.onclick = () => d.remove();
          d.append(t, a, x);
          document.body.appendChild(d);
        } catch (_) {}
      }, 3000);
    });
  }
})();
