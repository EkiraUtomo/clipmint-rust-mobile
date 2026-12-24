use std::path::{Component, Path, PathBuf};
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, SeekFrom};
use tokio::net::{TcpListener, TcpStream};

fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("mp4") | Some("m4v") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("mkv") => "video/x-matroska",
        Some("mp3") => "audio/mpeg",
        Some("m4a") => "audio/mp4",
        Some("wav") => "audio/wav",
        Some("srt") => "text/plain; charset=utf-8",
        Some("json") => "application/json",
        _ => "application/octet-stream",
    }
}

fn safe_join(root: &Path, req_path: &str) -> Option<PathBuf> {
    let decoded = urlencoding::decode(req_path).ok()?;
    let rel = decoded.strip_prefix('/').unwrap_or(&decoded);
    let rel = rel.strip_prefix("downloads/").unwrap_or(rel);
    let mut out = root.to_path_buf();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(p) => out.push(p),
            _ => return None,
        }
    }
    Some(out)
}

fn parse_range(header_val: &str, total: u64) -> Option<(u64, u64)> {
    let s = header_val.trim().strip_prefix("bytes=")?;
    let (start_s, end_s) = s.split_once('-')?;
    let start: u64 = start_s.parse().ok()?;
    let end: u64 = if end_s.is_empty() {
        total.saturating_sub(1)
    } else {
        end_s.parse::<u64>().ok()?.min(total.saturating_sub(1))
    };
    if start > end || start >= total {
        return None;
    }
    Some((start, end))
}

async fn handle_conn(mut stream: TcpStream, downloads_dir: PathBuf) {
    let mut buf = vec![0u8; 8192];
    let n = match stream.read(&mut buf).await {
        Ok(n) if n > 0 => n,
        _ => return,
    };
    let req_text = String::from_utf8_lossy(&buf[..n]);
    let mut lines = req_text.lines();
    let request_line = match lines.next() {
        Some(l) => l,
        None => return,
    };
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("/");
    let path_only = raw_target.split('?').next().unwrap_or("/");

    if method == "OPTIONS" {
        let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range\r\nCross-Origin-Resource-Policy: cross-origin\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes()).await;
        return;
    }

    if method != "GET" && method != "HEAD" {
        let _ = stream
            .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n")
            .await;
        return;
    }

    let range_header = lines
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            if k.eq_ignore_ascii_case("range") {
                Some(v.trim().to_string())
            } else {
                None
            }
        });

    let target_file = match safe_join(&downloads_dir, path_only) {
        Some(p) if p.is_file() => p,
        _ => {
            let _ = stream
                .write_all(b"HTTP/1.1 404 Not Found\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 9\r\n\r\nNot found")
                .await;
            return;
        }
    };

    let mut file = match File::open(&target_file).await {
        Ok(f) => f,
        Err(_) => return,
    };
    let total = match file.metadata().await {
        Ok(m) => m.len(),
        Err(_) => return,
    };
    let mime = mime_for(&target_file);

    let (status_line, start, end, extra_range_header) = if let Some(rh) = range_header {
        if let Some((s, e)) = parse_range(&rh, total) {
            (
                "HTTP/1.1 206 Partial Content",
                s,
                e,
                format!("Content-Range: bytes {s}-{e}/{total}\r\n"),
            )
        } else {
            let _ = stream
                .write_all(
                    format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\n\r\n")
                        .as_bytes(),
                )
                .await;
            return;
        }
    } else {
        ("HTTP/1.1 200 OK", 0, total.saturating_sub(1), String::new())
    };

    let content_len = if total == 0 { 0 } else { end - start + 1 };
    let header = format!(
        "{status_line}\r\n\
         Content-Type: {mime}\r\n\
         Content-Length: {content_len}\r\n\
         Accept-Ranges: bytes\r\n\
         {extra_range_header}\
         Access-Control-Allow-Origin: *\r\n\
         Cross-Origin-Resource-Policy: cross-origin\r\n\
         Cache-Control: no-cache\r\n\
         Connection: close\r\n\r\n"
    );

    if stream.write_all(header.as_bytes()).await.is_err() {
        return;
    }
    if method == "HEAD" || content_len == 0 {
        return;
    }

    if file.seek(SeekFrom::Start(start)).await.is_err() {
        return;
    }
    let mut remaining = content_len;
    let mut chunk = vec![0u8; 64 * 1024];
    while remaining > 0 {
        let to_read = (remaining as usize).min(chunk.len());
        match file.read(&mut chunk[..to_read]).await {
            Ok(0) => break,
            Ok(read_n) => {
                if stream.write_all(&chunk[..read_n]).await.is_err() {
                    break;
                }
                remaining -= read_n as u64;
            }
            Err(_) => break,
        }
    }
}

/// Start a lightweight localhost HTTP server (equivalent to desktop/main.js `serve()`)
/// for streaming downloaded videos with byte-range support into the WebView.
pub async fn start_downloads_server(downloads_dir: PathBuf) -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind local media server: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read local server port: {e}"))?
        .port();

    tokio::spawn(async move {
        loop {
            if let Ok((stream, _)) = listener.accept().await {
                let dir = downloads_dir.clone();
                tokio::spawn(handle_conn(stream, dir));
            }
        }
    });

    Ok(port)
}
