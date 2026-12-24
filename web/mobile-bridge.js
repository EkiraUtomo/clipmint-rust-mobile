// Bridge lengkap untuk memporting fitur desktop Clipmint (window.clipmintDesktop)
// ke backend Rust + Tauri v2 di Android.
(function () {
  const isTauri = () =>
    Boolean(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);

  const invoke = (cmd, args = {}) => {
    if (!isTauri()) {
      return Promise.reject(new Error('Rust backend hanya tersedia di dalam aplikasi Tauri.'));
    }
    return window.__TAURI_INTERNALS__.invoke(cmd, args);
  };

  // Subscribe ke Tauri event (cm:linkProgress) jika tersedia di global Tauri.
  const listen = (eventName, cb) => {
    try {
      const ev = window.__TAURI__ && window.__TAURI__.event;
      if (ev && typeof ev.listen === 'function') {
        let unlisten = null;
        ev.listen(eventName, (event) => cb(event.payload)).then((fn) => {
          unlisten = fn;
        });
        return () => { if (unlisten) unlisten(); };
      }
    } catch (_) {}
    return () => {};
  };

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

  // Masukkan file hasil download Rust ke <input id="file"> (ekuivalen DOM.setFileInputFiles di Electron)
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

  // API native Rust untuk dipakai langsung dari app.js atau DevTools
  window.ClipmintRust = {
    isAvailable: isTauri,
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

  // Port kontrak desktop/preload.js → langsung mengaktifkan UI "Paste a link" di web/app.js!
  if (isTauri()) {
    window.clipmintDesktop = {
      links: true,
      fetchLink: async (url, quality) => {
        try {
          const r = await invoke('fetch_link', {
            url: String(url),
            quality: String(quality || '1080'),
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
      cancelLink: () => invoke('cancel_link'),
      openDownloads: () => showDownloadsModal(),
      onLinkProgress: (cb) => listen('cm:linkProgress', cb),
    };

    // Safe-area CSS & tombol kecil mobile (Downloads / Resolver URL)
    const style = document.createElement('style');
    style.textContent = `
      /* Android edge-to-edge status bar clearance */
      header {
        padding-top: max(env(safe-area-inset-top, 0px), 36px) !important;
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
        padding-bottom: max(env(safe-area-inset-bottom, 0px), 16px);
      }
      #cmMobTools {
        display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px;
      }
      #cmMobTools button {
        font-size: 12px; padding: 7px 13px; border-radius: 999px;
        border: 1px solid var(--line, #2a332d);
        background: var(--card, #171c19);
        color: var(--ink, #e5e9e6);
        cursor: pointer;
      }
      #cmDlModal {
        position: fixed; inset: 0; z-index: 99999; background: rgba(0,0,0,.45);
        display: flex; align-items: center; justify-content: center; padding: 16px;
      }
      #cmDlModal .cmDlCard {
        background: #fff; color: #111; border-radius: 16px; padding: 16px;
        width: min(420px, 100%); max-height: 75vh; overflow: auto;
        box-shadow: 0 18px 48px rgba(0,0,0,.25); font-family: system-ui, sans-serif;
      }
      #cmDlModal .cmDlItem {
        display: flex; align-items: center; justify-content: space-between;
        gap: 8px; padding: 10px 0; border-bottom: 1px solid #ecece7;
      }
    `;
    document.head.appendChild(style);

    function fmtSize(b) {
      if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
      if (b >= 1024) return Math.round(b / 1024) + ' KB';
      return b + ' B';
    }

    async function showDownloadsModal() {
      document.getElementById('cmDlModal')?.remove();
      const items = await invoke('list_downloads').catch(() => []);
      const wrap = document.createElement('div');
      wrap.id = 'cmDlModal';
      const card = document.createElement('div');
      card.className = 'cmDlCard';
      card.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <strong>Cached Downloads (3 days)</strong>
        <button id="cmDlClose" style="border:0;background:none;font-size:18px;cursor:pointer;">✕</button>
      </div>`;
      if (!items.length) {
        const p = document.createElement('p');
        p.style.cssText = 'color:#666;font-size:13px;margin:12px 0;';
        p.textContent = 'No downloaded videos cached yet.';
        card.appendChild(p);
      } else {
        items.forEach((it) => {
          const row = document.createElement('div');
          row.className = 'cmDlItem';
          const meta = document.createElement('div');
          meta.style.cssText = 'min-width:0;flex:1;';
          meta.innerHTML = `<div style="font-size:13px;font-weight:600;word-break:break-all;"></div>
            <div style="font-size:11px;color:#666;">${fmtSize(it.size_bytes)}</div>`;
          meta.firstChild.textContent = it.filename;
          const loadBtn = document.createElement('button');
          loadBtn.textContent = 'Load';
          loadBtn.style.cssText = 'padding:5px 10px;border-radius:8px;border:0;background:#10231b;color:#fff;font-size:12px;';
          loadBtn.onclick = async () => {
            wrap.remove();
            try { await loadDownloadedUrlIntoPage(it.url, it.filename); } catch (e) { alert(String(e)); }
          };
          const delBtn = document.createElement('button');
          delBtn.textContent = '✕';
          delBtn.style.cssText = 'padding:5px 8px;border-radius:8px;border:1px solid #ddd;background:#fff;color:#b00;font-size:12px;';
          delBtn.onclick = async () => {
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

    // Tambahkan tombol Downloads & Resolver URL tepat di bawah #linkRow setelah DOM siap
    document.addEventListener('DOMContentLoaded', () => {
      const linkRow = document.getElementById('linkRow');
      if (linkRow && !document.getElementById('cmMobTools')) {
        const bar = document.createElement('div');
        bar.id = 'cmMobTools';
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.textContent = 'Downloads';
        dlBtn.onclick = () => showDownloadsModal();

        const resBtn = document.createElement('button');
        resBtn.type = 'button';
        resBtn.textContent = 'Resolver URL';
        resBtn.onclick = () => {
          const cur = getResolverUrl();
          const next = prompt(
            'Optional Cobalt API endpoint for YouTube/Twitch links (leave empty for direct .mp4/.mov/.webm links):',
            cur
          );
          if (next !== null) setResolverUrl(next);
        };
        bar.append(dlBtn, resBtn);
        linkRow.insertAdjacentElement('afterend', bar);
      }

      // Desktop port: update check banner against GitHub Releases
      setTimeout(async () => {
        try {
          const info = await invoke('check_update');
          if (!info || !info.available || !info.latest) return;
          document.getElementById('cmUpdate')?.remove();
          const d = document.createElement('div');
          d.id = 'cmUpdate';
          d.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:99999;display:flex;gap:10px;align-items:center;padding:11px 14px;border-radius:14px;background:#10231b;color:#fff;font:500 13px/1.3 system-ui,sans-serif;box-shadow:0 12px 36px rgba(0,0,0,.3);max-width:calc(100vw - 28px)';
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
