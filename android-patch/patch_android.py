#!/usr/bin/env python3
"""
Patches the Tauri v2 generated Android project (src-tauri/gen/android) to bundle
and expose `youtubedl-android` (real yt-dlp + Python + ffmpeg for ARM64 Android).
"""
import os
import re
import glob

ROOT = "src-tauri/gen/android"
APP_GRADLE = os.path.join(ROOT, "app", "build.gradle.kts")
MANIFEST = os.path.join(ROOT, "app", "src", "main", "AndroidManifest.xml")

# 1. Patch app/build.gradle.kts
with open(APP_GRADLE, "r", encoding="utf-8") as f:
    gradle = f.read()

if "useLegacyPackaging" not in gradle:
    # Add packaging { jniLibs { useLegacyPackaging = true } } inside android { ... }
    gradle = re.sub(
        r"(android\s*\{)",
        r"""\1
    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }""",
        gradle,
        count=1,
    )

if "youtubedl-android" not in gradle:
    deps_block = """
    implementation("io.github.junkfood02.youtubedl-android:library:0.18.1")
    implementation("io.github.junkfood02.youtubedl-android:ffmpeg:0.18.1")
"""
    gradle = re.sub(
        r"(dependencies\s*\{)",
        r"\1" + deps_block,
        gradle,
        count=1,
    )

# Ensure minSdk is at least 24 for youtubedl-android
gradle = re.sub(r"minSdk\s*=\s*(?:2[0-3]|1\d|\d)", "minSdk = 24", gradle)

with open(APP_GRADLE, "w", encoding="utf-8") as f:
    f.write(gradle)
print("Patched", APP_GRADLE)

# 2. Patch AndroidManifest.xml to enable extractNativeLibs="true"
with open(MANIFEST, "r", encoding="utf-8") as f:
    manifest = f.read()

if "android:extractNativeLibs" not in manifest:
    manifest = manifest.replace(
        "<application",
        '<application android:extractNativeLibs="true"',
        1,
    )
else:
    manifest = re.sub(
        r'android:extractNativeLibs="false"',
        'android:extractNativeLibs="true"',
        manifest,
    )

with open(MANIFEST, "w", encoding="utf-8") as f:
    f.write(manifest)
print("Patched", MANIFEST)

# 3. Locate and overwrite MainActivity.kt with YtDlpBridge @JavascriptInterface
matches = glob.glob(os.path.join(ROOT, "app", "src", "main", "java", "**", "MainActivity.kt"), recursive=True)
assert matches, "MainActivity.kt not found!"
main_kt_path = matches[0]

with open(main_kt_path, "r", encoding="utf-8") as f:
    orig_kt = f.read()

pkg_match = re.search(r"^package\s+([\w.]+)", orig_kt, re.MULTILINE)
pkg = pkg_match.group(1) if pkg_match else "com.clipmint.mobile"

main_kt = f"""package {pkg}

import android.content.Context
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import com.yausername.ffmpeg.FFmpeg
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDL.UpdateChannel
import com.yausername.youtubedl_android.YoutubeDLRequest
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : TauriActivity() {{
    private var appWebView: WebView? = null
    private val executor = Executors.newSingleThreadExecutor()
    private val initDone = AtomicBoolean(false)
    private val processId = "clipmint-ytdlp-dl"

    override fun onCreate(savedInstanceState: Bundle?) {{
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
    }}

    override fun onWebViewCreate(webView: WebView) {{
        super.onWebViewCreate(webView)
        appWebView = webView
        webView.addJavascriptInterface(YtDlpBridge(this), "ClipmintYtDlp")
    }}

    private fun jsString(value: String): String = JSONObject.quote(value)

    private fun sendProgress(msg: String, p: Double?) {{
        val wv = appWebView ?: return
        val pJs = p?.toString() ?: "null"
        val code = "window.__cmYtDlpProgress && window.__cmYtDlpProgress(${{jsString(msg)}}, $pJs);"
        wv.post {{ wv.evaluateJavascript(code, null) }}
    }}

    private fun sendDone(ok: Boolean, title: String?, filename: String?, error: String?) {{
        val wv = appWebView ?: return
        val tJs = title?.let {{ jsString(it) }} ?: "null"
        val fJs = filename?.let {{ jsString(it) }} ?: "null"
        val eJs = error?.let {{ jsString(it) }} ?: "null"
        val code = "window.__cmYtDlpDone && window.__cmYtDlpDone($ok, $tJs, $fJs, $eJs);"
        wv.post {{ wv.evaluateJavascript(code, null) }}
    }}

    private fun ensureYtDlp(ctx: Context) {{
        if (!initDone.get()) {{
            sendProgress("Setting up yt-dlp & ffmpeg (first time only)…", 0.02)
            YoutubeDL.getInstance().init(ctx)
            FFmpeg.getInstance().init(ctx)
            initDone.set(true)
        }}
        // Keep yt-dlp up to date at most once a day (just like desktop/linkfetch.js)
        val stampFile = File(ctx.filesDir, "ytdlp-last-update")
        val last = if (stampFile.exists()) stampFile.readText().trim().toLongOrNull() ?: 0L else 0L
        val now = System.currentTimeMillis()
        if (now - last > 24L * 3600L * 1000L) {{
            try {{
                sendProgress("Checking yt-dlp updates…", 0.05)
                YoutubeDL.getInstance().updateYoutubeDL(ctx, UpdateChannel.STABLE)
                stampFile.writeText(now.toString())
            }} catch (_: Exception) {{
                // Ignore update failures (e.g. offline/rate-limit) and proceed with bundled yt-dlp
            }}
        }}
    }}

    inner class YtDlpBridge(private val ctx: Context) {{
        @JavascriptInterface
        fun isAvailable(): Boolean = true

        @JavascriptInterface
        fun fetchLink(url: String, quality: String, downloadsDir: String) {{
            executor.execute {{
                try {{
                    val cleanUrl = url.trim()
                    if (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://")) {{
                        sendDone(false, null, null, "Paste a full link starting with https://")
                        return@execute
                    }}
                    ensureYtDlp(ctx)

                    val dlDir = if (downloadsDir.isNotBlank()) File(downloadsDir) else File(ctx.filesDir, "downloads")
                    dlDir.mkdirs()

                    // Snapshot existing files to detect the newly downloaded file reliably
                    val beforeNames = dlDir.listFiles()?.map {{ it.name }}?.toSet() ?: emptySet()

                    val req = YoutubeDLRequest(cleanUrl)
                    req.addOption("--no-playlist")
                    req.addOption("--no-mtime")
                    req.addOption("--restrict-filenames")
                    when (quality) {{
                        "720" -> {{
                            req.addOption("-S", "res:720,vcodec:avc1,acodec:m4a")
                            req.addOption("-f", "bv*[height<=720]+ba/b[height<=720]/bv*+ba/b")
                        }}
                        "best" -> {{
                            req.addOption("-S", "res,fps,vcodec:avc1,acodec:m4a")
                            req.addOption("-f", "bv*+ba/b")
                        }}
                        else -> {{
                            req.addOption("-S", "res:1080,vcodec:avc1,acodec:m4a")
                            req.addOption("-f", "bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b")
                        }}
                    }}
                    req.addOption("--merge-output-format", "mp4")
                    req.addOption("--remux-video", "mp4")
                    req.addOption("-o", File(dlDir, "%(title).70B [%(id)s].%(ext)s").absolutePath)

                    sendProgress("Starting yt-dlp download…", 0.08)

                    YoutubeDL.getInstance().execute(req, processId) {{ progress, etaInSeconds, line ->
                        val pVal = if (progress >= 0f) (progress / 100.0).coerceIn(0.0, 0.99) else null
                        val pctText = if (progress >= 0f) "${{progress.toInt()}}%" else "…"
                        val etaText = if (etaInSeconds > 0) " · ${{etaInSeconds}}s left" else ""
                        val msg = if (line.contains("[Merger]") || line.contains("[VideoRemuxer]")) {{
                            "Joining video and audio…"
                        }} else {{
                            "Downloading with yt-dlp · $pctText$etaText"
                        }}
                        sendProgress(msg, pVal)
                    }}

                    val candidates = dlDir.listFiles()
                        ?.filter {{ it.isFile && !it.name.endsWith(".part") && !it.name.endsWith(".ytdl") }}
                        ?.sortedByDescending {{ it.lastModified() }}
                        ?: emptyList()
                    val picked = candidates.firstOrNull {{ it.name !in beforeNames }} ?: candidates.firstOrNull()

                    if (picked != null && picked.exists()) {{
                        sendProgress("Downloaded · loading video…", 1.0)
                        sendDone(true, picked.nameWithoutExtension, picked.name, null)
                    }} else {{
                        sendDone(false, null, null, "yt-dlp finished but no output file was found.")
                    }}
                }} catch (e: Exception) {{
                    val raw = e.message ?: "yt-dlp download failed."
                    val msg = when {{
                        raw.contains("canceled", ignoreCase = true) || raw.contains("cancelled", ignoreCase = true) || raw.contains("destroyed", ignoreCase = true) ->
                            "Download cancelled."
                        else -> raw.take(360)
                    }}
                    sendDone(false, null, null, msg)
                }}
            }}
        }}

        @JavascriptInterface
        fun cancelLink(): Boolean {{
            return try {{
                YoutubeDL.getInstance().destroyProcessById(processId)
                true
            }} catch (_: Exception) {{
                false
            }}
        }}
    }}
}}
"""

with open(main_kt_path, "w", encoding="utf-8") as f:
    f.write(main_kt)
print("Patched", main_kt_path)
