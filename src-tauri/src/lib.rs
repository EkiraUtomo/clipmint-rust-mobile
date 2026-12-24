use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use tauri::Manager;

#[derive(Serialize)]
pub struct AppInfo {
    name: String,
    version: String,
    os: String,
    arch: String,
    export_dir: String,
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

fn resolve_export_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Gagal membaca direktori aplikasi: {e}"))?;
    let export_dir = base.join("exports");
    fs::create_dir_all(&export_dir)
        .map_err(|e| format!("Gagal membuat folder export: {e}"))?;
    Ok(export_dir)
}

#[tauri::command]
fn app_info(app: tauri::AppHandle) -> Result<AppInfo, String> {
    let export_dir = resolve_export_dir(&app)?;
    Ok(AppInfo {
        name: "Clipmint Mobile".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        export_dir: export_dir.to_string_lossy().to_string(),
    })
}

/// Native HTTP client via Rust (reqwest + rustls) so AI API calls
/// (Groq, Gemini, OpenAI, Anthropic, OpenRouter) bypass WebView CORS issues.
#[tauri::command]
async fn ai_http_request(args: HttpRequestArgs) -> Result<HttpResponseData, String> {
    let client = reqwest::Client::new();
    let method_str = args.method.unwrap_or_else(|| "GET".to_string()).to_uppercase();
    let method = reqwest::Method::from_bytes(method_str.as_bytes())
        .map_err(|e| format!("HTTP method tidak valid: {e}"))?;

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
        .map_err(|e| format!("Gagal menghubungi server: {e}"))?;

    let status = resp.status().as_u16();
    let ok = resp.status().is_success();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Gagal membaca respons: {e}"))?;

    Ok(HttpResponseData {
        status,
        ok,
        body: text,
    })
}

/// Save exported files (SRT subtitles, JSON transcripts, or rendered video clips)
/// inside the app's Android export folder.
#[tauri::command]
fn save_export_file(
    app: tauri::AppHandle,
    filename: String,
    base64_data: String,
) -> Result<String, String> {
    let safe_name = PathBuf::from(&filename)
        .file_name()
        .ok_or_else(|| "Nama file tidak valid".to_string())?
        .to_string_lossy()
        .to_string();

    let decoded = base64::engine::general_purpose::STANDARD
        .decode(base64_data)
        .map_err(|e| format!("Data base64 tidak valid: {e}"))?;

    let export_dir = resolve_export_dir(&app)?;
    let target = export_dir.join(safe_name);
    fs::write(&target, decoded).map_err(|e| format!("Gagal menyimpan file: {e}"))?;

    Ok(target.to_string_lossy().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            app_info,
            ai_http_request,
            save_export_file
        ])
        .run(tauri::generate_context!())
        .expect("error while running clipmint mobile");
}
