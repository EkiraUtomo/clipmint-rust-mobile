#!/usr/bin/env python3
"""
Patches the Tauri v2 generated Android project (src-tauri/gen/android) to bundle
and expose `youtubedl-android` (real yt-dlp + Python + ffmpeg for ARM64 Android)
running inside a real Android Foreground Service with live notification progress,
Cancel action, WakeLock, and Keep-Screen-On control.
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

gradle = re.sub(r"minSdk\s*=\s*(\d+)", lambda m: "minSdk = 24" if int(m.group(1)) < 24 else m.group(0), gradle)

with open(APP_GRADLE, "w", encoding="utf-8") as f:
    f.write(gradle)
print("Patched", APP_GRADLE)

# 2. Patch AndroidManifest.xml with extractNativeLibs + Foreground Service permissions
with open(MANIFEST, "r", encoding="utf-8") as f:
    manifest = f.read()

perms = [
    "android.permission.FOREGROUND_SERVICE",
    "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
    "android.permission.POST_NOTIFICATIONS",
    "android.permission.WAKE_LOCK",
]
for perm in perms:
    if perm not in manifest:
        manifest = manifest.replace(
            "<application",
            f'<uses-permission android:name="{perm}" />\n    <application',
            1,
        )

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

if "ClipmintBgService" not in manifest:
    svc_decl = """        <service
            android:name=".ClipmintBgService"
            android:exported="false"
            android:foregroundServiceType="dataSync" />
    </application>"""
    manifest = manifest.replace("</application>", svc_decl, 1)

with open(MANIFEST, "w", encoding="utf-8") as f:
    f.write(manifest)
print("Patched", MANIFEST)

# 3. Locate MainActivity.kt and determine package name
matches = glob.glob(os.path.join(ROOT, "app", "src", "main", "java", "**", "MainActivity.kt"), recursive=True)
assert matches, "MainActivity.kt not found!"
main_kt_path = matches[0]
pkg_dir = os.path.dirname(main_kt_path)

with open(main_kt_path, "r", encoding="utf-8") as f:
    orig_kt = f.read()

pkg_match = re.search(r"^package\s+([\w.]+)", orig_kt, re.MULTILINE)
pkg = pkg_match.group(1) if pkg_match else "com.clipmint.mobile"

# 4. Write ClipmintBgService.kt (Foreground Service with WakeLock + Live Notification)
bg_service_kt = f"""package {pkg}

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import com.yausername.ffmpeg.FFmpeg
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDL.UpdateChannel
import com.yausername.youtubedl_android.YoutubeDLRequest
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class ClipmintBgService : Service() {{
    companion object {{
        const val CHANNEL_ID = "clipmint_bg_downloads"
        const val NOTIF_ID = 7001
        const val DONE_NOTIF_ID = 7002
        const val ACTION_START = "{pkg}.ACTION_START_DL"
        const val ACTION_CANCEL = "{pkg}.ACTION_CANCEL_DL"
        const val EXTRA_URL = "url"
        const val EXTRA_QUALITY = "quality"
        const val EXTRA_DL_DIR = "downloads_dir"
        const val PROCESS_ID = "clipmint-ytdlp-dl"

        @Volatile var onProgress: ((String, Double?) -> Unit)? = null
        @Volatile var onDone: ((Boolean, String?, String?, String?) -> Unit)? = null
        @Volatile var pendingDoneTitle: String? = null
        @Volatile var pendingDoneFilename: String? = null
        @Volatile var isRunning: Boolean = false
        private val initDone = AtomicBoolean(false)
    }}

    private val executor = Executors.newSingleThreadExecutor()
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {{
        super.onCreate()
        createChannel()
    }}

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {{
        when (intent?.action) {{
            ACTION_CANCEL -> {{
                try {{ YoutubeDL.getInstance().destroyProcessById(PROCESS_ID) }} catch (_: Exception) {{}}
                onProgress?.invoke("Cancelling download…", null)
                releaseWakeLock()
                stopSelf()
                return START_NOT_STICKY
            }}
            ACTION_START -> {{
                val url = intent.getStringExtra(EXTRA_URL) ?: ""
                val quality = intent.getStringExtra(EXTRA_QUALITY) ?: "1080"
                val dlDir = intent.getStringExtra(EXTRA_DL_DIR) ?: ""
                startForegroundCompat(buildProgressNotif("Starting yt-dlp…", 0, true))
                acquireWakeLock()
                isRunning = true
                executor.execute {{ runDownload(url, quality, dlDir) }}
                return START_STICKY
            }}
        }}
        return START_NOT_STICKY
    }}

    private fun startForegroundCompat(notif: Notification) {{
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {{
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        }} else {{
            startForeground(NOTIF_ID, notif)
        }}
    }}

    private fun createChannel() {{
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {{
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val ch = NotificationChannel(
                CHANNEL_ID,
                "Clipmint Background Downloads",
                NotificationManager.IMPORTANCE_LOW
            ).apply {{
                description = "Shows live progress while yt-dlp downloads videos in the background"
                setShowBadge(false)
            }}
            nm.createNotificationChannel(ch)
        }}
    }}

    private fun openAppIntent(): PendingIntent {{
        val i = packageManager.getLaunchIntentForPackage(packageName)
            ?: Intent(this, MainActivity::class.java)
        i.flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getActivity(this, 0, i, flags)
    }}

    private fun cancelIntent(): PendingIntent {{
        val i = Intent(this, ClipmintBgService::class.java).apply {{ action = ACTION_CANCEL }}
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getService(this, 1, i, flags)
    }}

    private fun buildProgressNotif(text: String, progressPct: Int, indeterminate: Boolean): Notification {{
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle("Clipmint · Background Download")
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setProgress(100, progressPct.coerceIn(0, 100), indeterminate)
            .setContentIntent(openAppIntent())
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Cancel", cancelIntent())
            .build()
    }}

    private fun updateNotif(text: String, p: Double?) {{
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val pct = p?.let {{ (it * 100).toInt() }} ?: 0
        nm.notify(NOTIF_ID, buildProgressNotif(text, pct, p == null))
    }}

    private fun postDoneNotif(title: String, success: Boolean) {{
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val notif = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(if (success) android.R.drawable.stat_sys_download_done else android.R.drawable.stat_notify_error)
            .setContentTitle(if (success) "Clipmint · Video ready!" else "Clipmint · Download stopped")
            .setContentText(title)
            .setAutoCancel(true)
            .setContentIntent(openAppIntent())
            .build()
        nm.notify(DONE_NOTIF_ID, notif)
    }}

    private fun acquireWakeLock() {{
        try {{
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "clipmint:ytdlp_wakelock").apply {{
                acquire(60 * 60 * 1000L) // up to 60 min max safety timeout
            }}
        }} catch (_: Exception) {{}}
    }}

    private fun releaseWakeLock() {{
        try {{
            wakeLock?.let {{ if (it.isHeld) it.release() }}
        }} catch (_: Exception) {{}}
        wakeLock = null
    }}

    private fun ensureYtDlp() {{
        if (!initDone.get()) {{
            val msg = "Setting up yt-dlp & ffmpeg (first time only)…"
            updateNotif(msg, null)
            onProgress?.invoke(msg, 0.02)
            YoutubeDL.getInstance().init(this)
            FFmpeg.getInstance().init(this)
            initDone.set(true)
        }}
        val stampFile = File(filesDir, "ytdlp-last-update")
        val last = if (stampFile.exists()) stampFile.readText().trim().toLongOrNull() ?: 0L else 0L
        val now = System.currentTimeMillis()
        if (now - last > 24L * 3600L * 1000L) {{
            try {{
                val msg = "Checking yt-dlp updates…"
                updateNotif(msg, null)
                onProgress?.invoke(msg, 0.05)
                YoutubeDL.getInstance().updateYoutubeDL(this, UpdateChannel.STABLE)
                stampFile.writeText(now.toString())
            }} catch (_: Exception) {{}}
        }}
    }}

    private fun runDownload(url: String, quality: String, downloadsDir: String) {{
        try {{
            val cleanUrl = url.trim()
            if (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://")) {{
                finish(false, null, null, "Paste a full link starting with https://")
                return
            }}
            ensureYtDlp()

            val dlDir = if (downloadsDir.isNotBlank()) File(downloadsDir) else File(filesDir, "downloads")
            dlDir.mkdirs()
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

            onProgress?.invoke("Downloading in background…", 0.08)
            var lastNotifMs = 0L

            YoutubeDL.getInstance().execute(req, PROCESS_ID) {{ progress, etaInSeconds, line ->
                val pVal = if (progress >= 0f) (progress / 100.0).coerceIn(0.0, 0.99) else null
                val pctText = if (progress >= 0f) "${{progress.toInt()}}%" else "…"
                val etaText = if (etaInSeconds > 0) " · ${{etaInSeconds}}s left" else ""
                val msg = if (line.contains("[Merger]") || line.contains("[VideoRemuxer]")) {{
                    "Joining video and audio…"
                }} else {{
                    "yt-dlp · $pctText$etaText"
                }}
                onProgress?.invoke(msg, pVal)
                val now = System.currentTimeMillis()
                if (now - lastNotifMs > 450L) {{
                    updateNotif(msg, pVal)
                    lastNotifMs = now
                }}
            }}

            val candidates = dlDir.listFiles()
                ?.filter {{ it.isFile && !it.name.endsWith(".part") && !it.name.endsWith(".ytdl") }}
                ?.sortedByDescending {{ it.lastModified() }}
                ?: emptyList()
            val picked = candidates.firstOrNull {{ it.name !in beforeNames }} ?: candidates.firstOrNull()

            if (picked != null && picked.exists()) {{
                pendingDoneTitle = picked.nameWithoutExtension
                pendingDoneFilename = picked.name
                finish(true, picked.nameWithoutExtension, picked.name, null)
            }} else {{
                finish(false, null, null, "yt-dlp finished but no output file was found.")
            }}
        }} catch (e: Exception) {{
            val raw = e.message ?: "yt-dlp download failed."
            val msg = when {{
                raw.contains("canceled", ignoreCase = true) || raw.contains("cancelled", ignoreCase = true) || raw.contains("destroyed", ignoreCase = true) ->
                    "Download cancelled."
                else -> raw.take(360)
            }}
            finish(false, null, null, msg)
        }}
    }}

    private fun finish(ok: Boolean, title: String?, filename: String?, error: String?) {{
        isRunning = false
        releaseWakeLock()
        postDoneNotif(if (ok) (title ?: filename ?: "Ready to clip") else (error ?: "Failed"), ok)
        onDone?.invoke(ok, title, filename, error)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }}

    override fun onDestroy() {{
        isRunning = false
        releaseWakeLock()
        super.onDestroy()
    }}
}}
"""

bg_service_path = os.path.join(pkg_dir, "ClipmintBgService.kt")
with open(bg_service_path, "w", encoding="utf-8") as f:
    f.write(bg_service_kt)
print("Wrote", bg_service_path)

# 5. Update MainActivity.kt to launch ClipmintBgService, request POST_NOTIFICATIONS, and expose Keep-Awake + Haptics
main_kt = f"""package {pkg}

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.HapticFeedbackConstants
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

class MainActivity : TauriActivity() {{
    private var appWebView: WebView? = null

    override fun onCreate(savedInstanceState: Bundle?) {{
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {{
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {{
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 101)
            }}
        }}
    }}

    override fun onWebViewCreate(webView: WebView) {{
        super.onWebViewCreate(webView)
        appWebView = webView
        webView.addJavascriptInterface(YtDlpBridge(this), "ClipmintYtDlp")

        ClipmintBgService.onProgress = {{ msg, p -> sendProgress(msg, p) }}
        ClipmintBgService.onDone = {{ ok, title, filename, error -> sendDone(ok, title, filename, error) }}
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

    inner class YtDlpBridge(private val ctx: Context) {{
        @JavascriptInterface
        fun isAvailable(): Boolean = true

        @JavascriptInterface
        fun supportsBackground(): Boolean = true

        @JavascriptInterface
        fun isBgRunning(): Boolean = ClipmintBgService.isRunning

        @JavascriptInterface
        fun fetchLink(url: String, quality: String, downloadsDir: String) {{
            val intent = Intent(ctx, ClipmintBgService::class.java).apply {{
                action = ClipmintBgService.ACTION_START
                putExtra(ClipmintBgService.EXTRA_URL, url)
                putExtra(ClipmintBgService.EXTRA_QUALITY, quality)
                putExtra(ClipmintBgService.EXTRA_DL_DIR, downloadsDir)
            }}
            ContextCompat.startForegroundService(ctx, intent)
        }}

        @JavascriptInterface
        fun cancelLink(): Boolean {{
            val intent = Intent(ctx, ClipmintBgService::class.java).apply {{
                action = ClipmintBgService.ACTION_CANCEL
            }}
            ctx.startService(intent)
            return true
        }}

        @JavascriptInterface
        fun consumePendingDownload(): String? {{
            val fname = ClipmintBgService.pendingDoneFilename ?: return null
            val title = ClipmintBgService.pendingDoneTitle ?: fname
            ClipmintBgService.pendingDoneFilename = null
            ClipmintBgService.pendingDoneTitle = null
            return JSONObject().put("title", title).put("filename", fname).toString()
        }}

        @JavascriptInterface
        fun setKeepAwake(enabled: Boolean) {{
            runOnUiThread {{
                if (enabled) {{
                    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                }} else {{
                    window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                }}
            }}
        }}

        @JavascriptInterface
        fun haptic() {{
            appWebView?.post {{
                appWebView?.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
            }}
        }}
    }}
}}
"""

with open(main_kt_path, "w", encoding="utf-8") as f:
    f.write(main_kt)
print("Patched", main_kt_path)
