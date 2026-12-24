// Bridge antara UI web Clipmint dan backend Rust Tauri v2.
(function () {
  const isTauri = () =>
    Boolean(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);

  const invoke = (cmd, args = {}) => {
    if (!isTauri()) {
      return Promise.reject(new Error('Rust backend hanya tersedia di dalam aplikasi Tauri.'));
    }
    return window.__TAURI_INTERNALS__.invoke(cmd, args);
  };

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
  };

  // Safe-area CSS tweak untuk layar Android (notch & status bar).
  if (isTauri()) {
    const style = document.createElement('style');
    style.textContent = `
      body {
        padding-top: env(safe-area-inset-top, 0px);
        padding-bottom: env(safe-area-inset-bottom, 0px);
      }
    `;
    document.head.appendChild(style);
  }
})();
