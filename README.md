# Clipmint Rust Mobile (Tauri v2 + Android)

Kerangka proyek untuk menjalankan **Clipmint** (`bennettc1213/clipmint-app`, lisensi MIT) sebagai aplikasi Android menggunakan **Rust + Tauri v2**.

## Isi Proyek

- `web/` — Aset inti frontend Clipmint (HTML, CSS, JS, fonts, icons, vendor JS) + `mobile-bridge.js` sebagai jembatan ke Rust.
- `src-tauri/` — Backend **Rust** (`src/lib.rs`) dengan 3 command awal:
  - `app_info` — Mengambil info platform, versi, dan folder export Android.
  - `ai_http_request` — HTTP client native Rust (`reqwest` + `rustls-tls`) agar request API AI (Groq, Gemini, OpenAI, Anthropic, OpenRouter) bebas masalah CORS WebView.
  - `save_export_file` — Menyimpan file hasil export (`.srt`, JSON, atau video klip) ke folder export aplikasi.
- `.github/workflows/build-android.yml` — Workflow **GitHub Actions** untuk meng-compile APK Android (ARM64) otomatis di cloud.

> **Catatan ukuran ZIP:** Folder berat seperti `web/face`, `web/ort`, `web/models`, dan `web/packs` (~74 MB) sengaja tidak dimasukkan ke dalam ZIP supaya ringan di-upload. Saat GitHub Actions berjalan, workflow otomatis mengambilnya dari repositori asli `bennettc1213/clipmint-app`.

## Cara Build APK (Tanpa Install Rust/Android SDK di HP/PC)

1. Buat repositori GitHub baru (public atau private).
2. Ekstrak ZIP ini, lalu upload semua file & folder (termasuk folder `.github/`) ke branch `main`.
3. Buka tab **Actions** di repositori GitHub kamu → workflow **Build Android APK (Tauri v2 + Rust)** akan jalan otomatis.
4. Setelah selesai (sekitar 8–15 menit di build pertama), download artifact **`clipmint-rust-mobile-apk`** lalu install APK-nya di HP Android.

## Langkah Pengembangan Berikutnya (Belajar Rust Bertahap)

- Sambungkan request AI di `web/app.js` agar lewat `window.ClipmintRust.aiFetch(...)`.
- Tambahkan integrasi tombol export di `web/app.js` ke `window.ClipmintRust.saveExport(...)`.
- Kalau sudah nyaman dengan Rust, mulai pindahkan fitur berat seperti ekstraksi audio / transkripsi (`whisper-rs` atau Groq Whisper API) dan pemrosesan video ke `src-tauri/src/`.
