use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

const MAX_AGE_SECS: u64 = 3 * 24 * 60 * 60; // 3 days, matching desktop/linkfetch.js

#[derive(Serialize, Clone)]
pub struct LinkProgressPayload {
    pub msg: String,
    pub p: Option<f64>,
}

#[derive(Serialize)]
pub struct FetchLinkResult {
    pub ok: bool,
    pub title: Option<String>,
    pub file: Option<String>,
    pub filename: Option<String>,
    pub url: Option<String>,
    pub error: Option<String>,
}

#[derive(Serialize)]
pub struct DownloadEntry {
    pub filename: String,
    pub size_bytes: u64,
    pub url: String,
}

#[derive(Deserialize)]
struct CobaltResp {
    status: Option<String>,
    url: Option<String>,
    filename: Option<String>,
    error: Option<serde_json::Value>,
}

fn emit_progress(app: &AppHandle, msg: impl Into<String>, p: Option<f64>) {
    let _ = app.emit(
        "cm:linkProgress",
        LinkProgressPayload {
            msg: msg.into(),
            p,
        },
    );
}

/// Remove downloads older than 3 days (exact port of desktop/linkfetch.js `cleanOld`).
pub fn clean_old(dl_dir: &Path) {
    let entries = match fs::read_dir(dl_dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let p = entry.path();
        if let Ok(meta) = fs::metadata(&p) {
            if let Ok(modified) = meta.modified() {
                if let Ok(age) = now.duration_since(modified) {
                    if age > Duration::from_secs(MAX_AGE_SECS) {
                        let _ = fs::remove_file(&p);
                    }
                }
            }
        }
    }
}

pub fn list_downloads(dl_dir: &Path, server_port: u16) -> Vec<DownloadEntry> {
    let _ = fs::create_dir_all(dl_dir);
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(dl_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if name.ends_with(".part") {
                        continue;
                    }
                    let size_bytes = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                    let url = format!(
                        "http://127.0.0.1:{server_port}/downloads/{}",
                        urlencoding::encode(name)
                    );
                    out.push(DownloadEntry {
                        filename: name.to_string(),
                        size_bytes,
                        url,
                    });
                }
            }
        }
    }
    out.sort_by(|a, b| a.filename.cmp(&b.filename));
    out
}

fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    let base = if trimmed.is_empty() {
        "clipmint-video.mp4"
    } else {
        trimmed
    };
    let lower = base.to_ascii_lowercase();
    if lower.ends_with(".mp4")
        || lower.ends_with(".mov")
        || lower.ends_with(".webm")
        || lower.ends_with(".mkv")
    {
        base.to_string()
    } else {
        format!("{base}.mp4")
    }
}

fn looks_like_direct_media(url: &str) -> bool {
    let path = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
    path.ends_with(".mp4")
        || path.ends_with(".mov")
        || path.ends_with(".webm")
        || path.ends_with(".mkv")
        || path.ends_with(".m4v")
}

async fn resolve_via_cobalt(
    client: &reqwest::Client,
    endpoint: &str,
    url: &str,
    quality: &str,
) -> Result<(String, Option<String>), String> {
    let q = match quality {
        "720" => "720",
        "best" => "max",
        _ => "1080",
    };
    let payload = serde_json::json!({
        "url": url,
        "videoQuality": q,
        "filenameStyle": "basic",
        "youtubeVideoCodec": "h264"
    });
    let resp = client
        .post(endpoint)
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .header("User-Agent", "ClipmintMobile/0.2")
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Could not reach link resolver ({endpoint}): {e}"))?;

    let status_code = resp.status();
    let body_text = resp
        .text()
        .await
        .map_err(|e| format!("Failed reading resolver response: {e}"))?;

    if !status_code.is_success() {
        return Err(format!(
            "Resolver returned HTTP {status_code}. Paste a direct .mp4 URL or set your own Cobalt/yt-dlp endpoint."
        ));
    }

    let data: CobaltResp = serde_json::from_str(&body_text)
        .map_err(|_| "Resolver returned unexpected JSON.".to_string())?;

    if let Some(dl_url) = data.url {
        return Ok((dl_url, data.filename));
    }
    let err_detail = data
        .error
        .map(|v| v.to_string())
        .or(data.status)
        .unwrap_or_else(|| "Unknown resolver error".to_string());
    Err(format!("Resolver could not extract video: {err_detail}"))
}

fn format_speed(bytes_per_sec: f64) -> String {
    if bytes_per_sec >= 1_048_576.0 {
        format!("{:.1} MB/s", bytes_per_sec / 1_048_576.0)
    } else if bytes_per_sec >= 1024.0 {
        format!("{:.0} KB/s", bytes_per_sec / 1024.0)
    } else {
        format!("{:.0} B/s", bytes_per_sec)
    }
}

pub async fn fetch_link(
    app: &AppHandle,
    dl_dir: &Path,
    server_port: u16,
    cancel_flag: Arc<AtomicBool>,
    url: String,
    quality: String,
    resolver_url: Option<String>,
) -> FetchLinkResult {
    let trimmed = url.trim().to_string();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return FetchLinkResult {
            ok: false,
            title: None,
            file: None,
            filename: None,
            url: None,
            error: Some("Paste a full link starting with https://".to_string()),
        };
    }

    cancel_flag.store(false, Ordering::SeqCst);
    let _ = fs::create_dir_all(dl_dir);
    clean_old(dl_dir);

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return FetchLinkResult {
                ok: false,
                title: None,
                file: None,
                filename: None,
                url: None,
                error: Some(format!("HTTP client error: {e}")),
            }
        }
    };

    let (download_url, suggested_name) = if looks_like_direct_media(&trimmed) {
        let name = trimmed
            .split('?')
            .next()
            .and_then(|s| s.rsplit('/').next())
            .map(sanitize_filename)
            .unwrap_or_else(|| "clipmint-video.mp4".to_string());
        (trimmed.clone(), name)
    } else if let Some(vid) = crate::youtube::extract_video_id(&trimmed) {
        emit_progress(app, "Extracting YouTube video…", Some(0.05));
        let custom = resolver_url
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        match crate::youtube::resolve_youtube(&vid, &quality).await {
            Ok(v) => {
                let name = sanitize_filename(&format!("{}.{}", v.title, v.ext));
                (v.url, name)
            }
            Err(yt_err) => {
                if let Some(ep) = custom {
                    emit_progress(app, "Trying Resolver URL fallback…", Some(0.08));
                    match resolve_via_cobalt(&client, &ep, &trimmed, &quality).await {
                        Ok((u, fname)) => {
                            let n = fname
                                .as_deref()
                                .map(sanitize_filename)
                                .unwrap_or_else(|| "clipmint-video.mp4".to_string());
                            (u, n)
                        }
                        Err(cb_err) => {
                            return FetchLinkResult {
                                ok: false,
                                title: None,
                                file: None,
                                filename: None,
                                url: None,
                                error: Some(format!("{yt_err} | Fallback: {cb_err}")),
                            }
                        }
                    }
                } else {
                    return FetchLinkResult {
                        ok: false,
                        title: None,
                        file: None,
                        filename: None,
                        url: None,
                        error: Some(yt_err),
                    };
                }
            }
        }
    } else {
        emit_progress(app, "Resolving video link…", Some(0.05));
        let custom = resolver_url
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let endpoint = match custom {
            Some(ep) => ep,
            None => {
                return FetchLinkResult {
                    ok: false,
                    title: None,
                    file: None,
                    filename: None,
                    url: None,
                    error: Some(
                        "Direct .mp4/.mov/.webm links work out of the box. For YouTube/Twitch links on Android, tap “Resolver URL” and enter your Cobalt API endpoint (e.g. https://your-cobalt.example/api/json), or pick a downloaded video file."
                            .to_string(),
                    ),
                };
            }
        };
        match resolve_via_cobalt(&client, &endpoint, &trimmed, &quality).await {
            Ok((u, fname)) => {
                let n = fname
                    .as_deref()
                    .map(sanitize_filename)
                    .unwrap_or_else(|| "clipmint-video.mp4".to_string());
                (u, n)
            }
            Err(err) => {
                return FetchLinkResult {
                    ok: false,
                    title: None,
                    file: None,
                    filename: None,
                    url: None,
                    error: Some(err),
                }
            }
        }
    };

    emit_progress(app, "Starting download…", Some(0.0));
    let resp = match client
        .get(&download_url)
        .header("User-Agent", "ClipmintMobile/0.2")
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            return FetchLinkResult {
                ok: false,
                title: None,
                file: None,
                filename: None,
                url: None,
                error: Some(format!("Download failed (HTTP {})", r.status().as_u16())),
            }
        }
        Err(e) => {
            return FetchLinkResult {
                ok: false,
                title: None,
                file: None,
                filename: None,
                url: None,
                error: Some(format!("Download failed: {e}")),
            }
        }
    };

    let total = resp.content_length().unwrap_or(0);
    let final_path: PathBuf = dl_dir.join(&suggested_name);
    let part_path: PathBuf = dl_dir.join(format!("{suggested_name}.part"));

    let mut out = match tokio::fs::File::create(&part_path).await {
        Ok(f) => f,
        Err(e) => {
            return FetchLinkResult {
                ok: false,
                title: None,
                file: None,
                filename: None,
                url: None,
                error: Some(format!("Could not create download file: {e}")),
            }
        }
    };

    let mut stream = resp.bytes_stream();
    let mut got: u64 = 0;
    let start = Instant::now();
    let mut last_emit = Instant::now();

    while let Some(item) = stream.next().await {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = tokio::fs::remove_file(&part_path).await;
            return FetchLinkResult {
                ok: false,
                title: None,
                file: None,
                filename: None,
                url: None,
                error: Some("Download cancelled.".to_string()),
            };
        }
        match item {
            Ok(chunk) => {
                if let Err(e) = out.write_all(&chunk).await {
                    let _ = tokio::fs::remove_file(&part_path).await;
                    return FetchLinkResult {
                        ok: false,
                        title: None,
                        file: None,
                        filename: None,
                        url: None,
                        error: Some(format!("Write error: {e}")),
                    };
                }
                got += chunk.len() as u64;
                if last_emit.elapsed() >= Duration::from_millis(200) {
                    let elapsed = start.elapsed().as_secs_f64().max(0.001);
                    let speed = format_speed(got as f64 / elapsed);
                    if total > 0 {
                        let p = (got as f64 / total as f64).min(0.99);
                        emit_progress(
                            app,
                            format!("Downloading · {}% · {speed}", (p * 100.0).round() as u32),
                            Some(p),
                        );
                    } else {
                        emit_progress(
                            app,
                            format!("Downloading · {:.1} MB · {speed}", got as f64 / 1_048_576.0),
                            None,
                        );
                    }
                    last_emit = Instant::now();
                }
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&part_path).await;
                return FetchLinkResult {
                    ok: false,
                    title: None,
                    file: None,
                    filename: None,
                    url: None,
                    error: Some(format!("Network error while downloading: {e}")),
                };
            }
        }
    }

    let _ = out.flush().await;
    drop(out);
    if let Err(e) = fs::rename(&part_path, &final_path) {
        return FetchLinkResult {
            ok: false,
            title: None,
            file: None,
            filename: None,
            url: None,
            error: Some(format!("Could not finalize downloaded file: {e}")),
        };
    }

    let local_url = format!(
        "http://127.0.0.1:{server_port}/downloads/{}",
        urlencoding::encode(&suggested_name)
    );
    emit_progress(app, "Downloaded · loading video…", Some(1.0));

    FetchLinkResult {
        ok: true,
        title: Some(suggested_name.clone()),
        file: Some(final_path.to_string_lossy().to_string()),
        filename: Some(suggested_name),
        url: Some(local_url),
        error: None,
    }
}
