use serde_json::Value;
use std::time::Duration;

pub struct ExtractedVideo {
    pub title: String,
    pub url: String,
    pub ext: String,
}

/// Extract an 11-character YouTube video ID from watch, live, shorts, embed, or youtu.be URLs.
pub fn extract_video_id(raw_url: &str) -> Option<String> {
    let url = raw_url.trim();
    let lower = url.to_ascii_lowercase();
    if !lower.contains("youtube.com") && !lower.contains("youtu.be") {
        return None;
    }

    // youtu.be/<id>
    if let Some(idx) = lower.find("youtu.be/") {
        let rest = &url[idx + 9..];
        let id: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
        if id.len() == 11 {
            return Some(id);
        }
    }

    // ?v=<id> or &v=<id>
    for key in ["?v=", "&v="] {
        if let Some(idx) = lower.find(key) {
            let rest = &url[idx + key.len()..];
            let id: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
            if id.len() == 11 {
                return Some(id);
            }
        }
    }

    // /live/<id>, /shorts/<id>, /embed/<id>
    for seg in ["/live/", "/shorts/", "/embed/"] {
        if let Some(idx) = lower.find(seg) {
            let rest = &url[idx + seg.len()..];
            let id: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
            if id.len() == 11 {
                return Some(id);
            }
        }
    }

    None
}

fn pick_best_mp4_format(streaming_data: &Value, quality: &str) -> Option<(String, String)> {
    let max_h: i64 = match quality {
        "720" => 720,
        "best" => 4320,
        _ => 1080,
    };

    // Prefer muxed progressive MP4 (video + audio together) so no ffmpeg muxing is needed on Android.
    let mut best: Option<(i64, i64, String, String)> = None;
    if let Some(formats) = streaming_data.get("formats").and_then(|v| v.as_array()) {
        for f in formats {
            let Some(url) = f.get("url").and_then(|v| v.as_str()) else {
                continue;
            };
            let mime = f.get("mimeType").and_then(|v| v.as_str()).unwrap_or("");
            let is_mp4 = mime.contains("video/mp4");
            let is_webm = mime.contains("video/webm");
            if !is_mp4 && !is_webm {
                continue;
            }
            let h = f.get("height").and_then(|v| v.as_i64()).unwrap_or(0);
            let br = f.get("bitrate").and_then(|v| v.as_i64()).unwrap_or(0);
            let score_h = if h <= max_h { h } else { max_h - (h - max_h) };
            let mp4_bonus = if is_mp4 { 1_000_000_000 } else { 0 };
            let key = (mp4_bonus + score_h, br);
            if best
                .as_ref()
                .map(|(bh, bbr, _, _)| key > (*bh, *bbr))
                .unwrap_or(true)
            {
                let ext = if is_mp4 { "mp4" } else { "webm" }.to_string();
                best = Some((mp4_bonus + score_h, br, url.to_string(), ext));
            }
        }
    }

    best.map(|(_, _, u, ext)| (u, ext))
}

/// Resolve a YouTube URL directly via YouTube's InnerTube Player API in pure Rust.
pub async fn resolve_youtube(video_id: &str, quality: &str) -> Result<ExtractedVideo, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let clients: Vec<(&str, &str, Value)> = vec![
        (
            "ANDROID_VR",
            "com.google.android.apps.youtube.vr.oculus/1.62.27 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
            serde_json::json!({
                "clientName": "ANDROID_VR",
                "clientVersion": "1.62.27",
                "deviceMake": "Oculus",
                "deviceModel": "Quest 3",
                "osName": "Android",
                "osVersion": "12L",
                "androidSdkVersion": 32,
                "hl": "en",
                "gl": "US"
            }),
        ),
        (
            "ANDROID_VR_LEGACY",
            "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; eureka-user Build/SQ3A.220605.009.A1) gzip",
            serde_json::json!({
                "clientName": "ANDROID_VR",
                "clientVersion": "1.60.19",
                "deviceMake": "Oculus",
                "deviceModel": "Quest 3",
                "osName": "Android",
                "osVersion": "12",
                "androidSdkVersion": 32,
                "hl": "en",
                "gl": "US"
            }),
        ),
        (
            "IOS",
            "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
            serde_json::json!({
                "clientName": "IOS",
                "clientVersion": "20.10.4",
                "deviceMake": "Apple",
                "deviceModel": "iPhone16,2",
                "osName": "iPhone",
                "osVersion": "18.3.2.22D82",
                "hl": "en",
                "gl": "US"
            }),
        ),
        (
            "TV_EMBEDDED",
            "Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36",
            serde_json::json!({
                "clientName": "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
                "clientVersion": "2.0",
                "hl": "en",
                "gl": "US"
            }),
        ),
    ];

    let mut last_reason = String::new();
    for (label, ua, ctx) in clients {
        let payload = serde_json::json!({
            "videoId": video_id,
            "context": { "client": ctx },
            "contentCheckOk": true,
            "racyCheckOk": true
        });
        let resp = client
            .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
            .header("Content-Type", "application/json")
            .header("User-Agent", ua)
            .json(&payload)
            .send()
            .await;

        let Ok(r) = resp else {
            last_reason = format!("{label}: network error");
            continue;
        };
        if !r.status().is_success() {
            last_reason = format!("{label}: HTTP {}", r.status().as_u16());
            continue;
        }
        let Ok(data) = r.json::<Value>().await else {
            last_reason = format!("{label}: invalid JSON");
            continue;
        };

        let status = data
            .get("playabilityStatus")
            .and_then(|p| p.get("status"))
            .and_then(|s| s.as_str())
            .unwrap_or("");
        let reason = data
            .get("playabilityStatus")
            .and_then(|p| p.get("reason"))
            .and_then(|s| s.as_str())
            .unwrap_or("");

        if status == "OK" {
            if let Some(sd) = data.get("streamingData") {
                if let Some((url, ext)) = pick_best_mp4_format(sd, quality) {
                    let title = data
                        .get("videoDetails")
                        .and_then(|v| v.get("title"))
                        .and_then(|s| s.as_str())
                        .unwrap_or("youtube-video")
                        .to_string();
                    return Ok(ExtractedVideo { title, url, ext });
                }
            }
            last_reason = format!("{label}: no direct MP4 stream (may be active livestream or DRM)");
        } else if !reason.is_empty() {
            last_reason = reason.to_string();
        } else {
            last_reason = format!("{label}: status {status}");
        }
    }

    Err(format!(
        "YouTube could not return a direct stream ({last_reason}). If this is an active livestream or bot-blocked on your network, tap “Resolver URL” to use a Cobalt endpoint, or pick a downloaded video file."
    ))
}
