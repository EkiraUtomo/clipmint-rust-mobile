mod linkfetch;
mod server;
mod youtube;

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State};

const UPDATE_REPO: &str = "EkiraUtomo/clipmint-rust-mobile";

struct AppState {
    downloads_dir: PathBuf,
    server_port: Mutex<u16>,
    cancel_flag: Arc<AtomicBool>,
}

#[derive(Serialize)]
pub struct AppInfo {
    name: String,
    version: String,
    os: String,
    arch: String,
    export_dir: String,
    downloads_dir: String,
    local_server_port: u16,
}

#[derive(Deserialize)]
pub struct HttpRequestArgs {
    url: String,
    method: Option<String>,
    headers: Option<HashMap<String, String>>,
    body: Option<String>,
}

#[derive(Serialize)]
pub struct HttpResponseData {
    status: u16,
    ok: bool,
    body: String,
}

#[derive(Serialize)]
pub struct UpdateInfo {
    available: bool,
    current: String,
    latest: Option<String>,
    notes_url: Option<String>,
}

fn resolve_dir(app: &AppHandle, sub: &str) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {e}"))?;
    let dir = base.join(sub);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create {sub} dir: {e}"))?;
    Ok(dir)
}

fn is_newer_semver(latest: &str, current: &str) -> bool {
    let parse = |s: &str| -> Vec<u32> {
        s.trim_start_matches('v')
            .split('.')
            .take(3)
            .map(|p| p.parse::<u32>().unwrap_or(0))
            .collect()
    };
    let a = parse(latest);
    let b = parse(current);
    for i in 0..3 {
        let av = *a.get(i).unwrap_or(&0);
        let bv = *b.get(i).unwrap_or(&0);
        if av != bv {
            return av > bv;
        }
    }
    false
}

#[tauri::command]
fn app_info(app: AppHandle, state: State<'_, AppState>) -> Result<AppInfo, String> {
    let export_dir = resolve_dir(&app, "exports")?;
    let port = *state.server_port.lock().unwrap_or_else(|e| e.into_inner());
    Ok(AppInfo {
        name: "Clipmint Mobile".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        export_dir: export_dir.to_string_lossy().to_string(),
        downloads_dir: state.downloads_dir.to_string_lossy().to_string(),
        local_server_port: port,
    })
}

/// Native HTTP client via Rust (reqwest + rustls) so AI API calls
/// (Groq, Gemini, OpenAI, Anthropic, OpenRouter) bypass WebView CORS issues.
#[tauri::command]
async fn ai_http_request(args: HttpRequestArgs) -> Result<HttpResponseData, String> {
    let client = reqwest::Client::new();
    let method_str = args.method.unwrap_or_else(|| "GET".to_string()).to_uppercase();
    let method = reqwest::Method::from_bytes(method_str.as_bytes())
        .map_err(|e| format!("Invalid HTTP method: {e}"))?;

    let mut req = client.request(method, &args.url);
    if let Some(headers) = args.headers {
        for (k, v) in headers {
            req = req.header(k, v);
        }
    }
    if let Some(body) = args.body {
        req = req.body(body);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("Request failed: {e}"))?;
    let status = resp.status().as_u16();
    let ok = resp.status().is_success();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Failed reading response: {e}"))?;
    Ok(HttpResponseData { status, ok, body })
}

/// Save exported files (SRT captions, JSON transcripts, or rendered video clips).
#[tauri::command]
fn save_export_file(
    app: AppHandle,
    filename: String,
    base64_data: String,
) -> Result<String, String> {
    let safe_name = PathBuf::from(&filename)
        .file_name()
        .ok_or_else(|| "Invalid filename".to_string())?
        .to_string_lossy()
        .to_string();
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(base64_data)
        .map_err(|e| format!("Invalid base64 data: {e}"))?;
    let export_dir = resolve_dir(&app, "exports")?;
    let target = export_dir.join(safe_name);
    fs::write(&target, decoded).map_err(|e| format!("Failed saving file: {e}"))?;
    Ok(target.to_string_lossy().to_string())
}

/// Desktop port: `cm:fetchLink`
#[tauri::command]
async fn fetch_link(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    quality: String,
    resolver_url: Option<String>,
) -> Result<linkfetch::FetchLinkResult, String> {
    let port = *state.server_port.lock().unwrap_or_else(|e| e.into_inner());
    let dl_dir = state.downloads_dir.clone();
    let cancel_flag = state.cancel_flag.clone();
    Ok(linkfetch::fetch_link(&app, &dl_dir, port, cancel_flag, url, quality, resolver_url).await)
}

/// Desktop port: `cm:cancelLink`
#[tauri::command]
fn cancel_link(state: State<'_, AppState>) -> bool {
    state.cancel_flag.store(true, Ordering::SeqCst);
    true
}

/// Desktop port: `cm:openDownloads` (returns cached downloads list + local URLs on Android)
#[tauri::command]
fn list_downloads(state: State<'_, AppState>) -> Vec<linkfetch::DownloadEntry> {
    let port = *state.server_port.lock().unwrap_or_else(|e| e.into_inner());
    linkfetch::list_downloads(&state.downloads_dir, port)
}

#[tauri::command]
fn delete_download(state: State<'_, AppState>, filename: String) -> Result<bool, String> {
    let safe_name = PathBuf::from(&filename)
        .file_name()
        .ok_or_else(|| "Invalid filename".to_string())?
        .to_string_lossy()
        .to_string();
    let target = state.downloads_dir.join(safe_name);
    if target.exists() {
        fs::remove_file(&target).map_err(|e| format!("Failed deleting file: {e}"))?;
    }
    Ok(true)
}

/// Desktop port: `checkForUpdate` against GitHub Releases.
#[tauri::command]
async fn check_update() -> UpdateInfo {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let client = reqwest::Client::new();
    let api_url = format!("https://api.github.com/repos/{UPDATE_REPO}/releases/latest");
    let resp = client
        .get(api_url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "ClipmintMobile")
        .send()
        .await;

    if let Ok(r) = resp {
        if r.status().is_success() {
            if let Ok(val) = r.json::<serde_json::Value>().await {
                let tag = val
                    .get("tag_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim_start_matches('v')
                    .to_string();
                let html_url = val
                    .get("html_url")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                if !tag.is_empty() && is_newer_semver(&tag, &current) {
                    return UpdateInfo {
                        available: true,
                        current,
                        latest: Some(tag),
                        notes_url: html_url,
                    };
                }
            }
        }
    }

    UpdateInfo {
        available: false,
        current,
        latest: None,
        notes_url: None,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let dl_dir = resolve_dir(app.handle(), "downloads")
                .unwrap_or_else(|_| std::env::temp_dir().join("clipmint-downloads"));
            let _ = fs::create_dir_all(&dl_dir);
            linkfetch::clean_old(&dl_dir);

            let state = AppState {
                downloads_dir: dl_dir.clone(),
                server_port: Mutex::new(0),
                cancel_flag: Arc::new(AtomicBool::new(false)),
            };
            app.manage(state);

            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                match server::start_downloads_server(dl_dir).await {
                    Ok(port) => {
                        let st = app_handle.state::<AppState>();
                        if let Ok(mut guard) = st.server_port.lock() {
                            *guard = port;
                        };
                    }
                    Err(err) => {
                        eprintln!("Clipmint local server error: {err}");
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            ai_http_request,
            save_export_file,
            fetch_link,
            cancel_link,
            list_downloads,
            delete_download,
            check_update
        ])
        .run(tauri::generate_context!())
        .expect("error while running clipmint mobile");
}
