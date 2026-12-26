package io.github.akaagiao1.confgen

import android.Manifest
import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import java.io.File
import java.io.FileNotFoundException

/**
 * Single-activity shell: the confgen web UI runs from packaged assets under a
 * fake https origin (secure context, so localStorage/clipboard work), and the
 * ConfgenAndroid JS bridge drives the embedded sing-box core via BoxCore.
 */
class MainActivity : Activity() {
    companion object {
        private const val TAG = "MainActivity"
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val REQUEST_VPN = 1
        private const val REQUEST_NOTIFICATIONS = 2
        private const val REQUEST_FILE_CHOOSER = 3
    }

    private lateinit var webView: WebView
    private var pendingConfig: String? = null
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        webView = WebView(this)
        // Android 15+ forces edge-to-edge; keep the page clear of the status
        // and navigation bars (WebView env(safe-area-inset-*) reports 0).
        webView.setBackgroundColor(0xFF0A0C11.toInt())
        androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
            val bars = insets.getInsets(
                androidx.core.view.WindowInsetsCompat.Type.systemBars() or
                    androidx.core.view.WindowInsetsCompat.Type.displayCutout(),
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            // Fixed-position UI ignores WebView padding; hand the page the
            // real insets as CSS variables (env(safe-area-*) reports 0).
            val density = resources.displayMetrics.density
            val top = (bars.top / density).toInt()
            val bottom = (bars.bottom / density).toInt()
            webView.evaluateJavascript(
                "document.documentElement.style.setProperty('--safe-top','${top}px');" +
                    "document.documentElement.style.setProperty('--safe-bottom','${bottom}px')",
                null,
            )
            insets
        }
        setContentView(webView)
        // Dark UI: force light status/navigation bar icons.
        val controller = androidx.core.view.WindowCompat.getInsetsController(window, webView)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false
        setupWebView()
        BoxCore.statusListener = { pushStatus() }
        webView.loadUrl("https://$ASSET_HOST/index.html")
    }

    override fun onDestroy() {
        BoxCore.statusListener = null
        webView.destroy()
        super.onDestroy()
    }

    private fun setupWebView() {
        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.mediaPlaybackRequiresUserGesture = true
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? {
                val url = request.url
                if (url.scheme != "https" || url.host != ASSET_HOST) return null
                return serveAsset(url.path.orEmpty())
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                val url = request.url
                if (url.host == ASSET_HOST) return false
                // External links (GitHub, client downloads) go to the browser.
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, url))
                    true
                } catch (e: Exception) {
                    Log.w(TAG, "open external $url", e)
                    true
                }
            }

            override fun onPageFinished(view: WebView, url: String) {
                pushStatus()
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = callback
                return try {
                    startActivityForResult(params.createIntent(), REQUEST_FILE_CHOOSER)
                    true
                } catch (e: Exception) {
                    fileChooserCallback = null
                    false
                }
            }
        }

        webView.addJavascriptInterface(AndroidBridge(), "ConfgenAndroid")
    }

    private fun serveAsset(rawPath: String): WebResourceResponse {
        val path = Uri.decode(rawPath).trimStart('/').ifBlank { "index.html" }
        // Never escape the www asset root.
        val safePath = path.split('/').filter { it.isNotBlank() && it != "." && it != ".." }
            .joinToString("/")
            .ifBlank { "index.html" }
        return try {
            val stream = assets.open("www/$safePath")
            WebResourceResponse(mimeType(safePath), encoding(safePath), stream)
        } catch (e: FileNotFoundException) {
            if (!safePath.contains('.')) {
                // SPA-style fallback for extensionless paths.
                try {
                    val stream = assets.open("www/index.html")
                    return WebResourceResponse("text/html", "UTF-8", stream)
                } catch (_: FileNotFoundException) {
                    // fall through to 404
                }
            }
            Log.w(TAG, "asset not found: $safePath")
            WebResourceResponse(
                "text/plain",
                "UTF-8",
                404,
                "Not Found",
                emptyMap(),
                "not found".byteInputStream(),
            )
        }
    }

    private fun mimeType(path: String): String = when (path.substringAfterLast('.', "").lowercase()) {
        "html" -> "text/html"
        "js", "mjs" -> "text/javascript"
        "css" -> "text/css"
        "json" -> "application/json"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "gif" -> "image/gif"
        "webp" -> "image/webp"
        "ico" -> "image/x-icon"
        "woff2" -> "font/woff2"
        "woff" -> "font/woff"
        "ttf" -> "font/ttf"
        "txt" -> "text/plain"
        "xml" -> "application/xml"
        "map" -> "application/json"
        else -> "application/octet-stream"
    }

    private fun encoding(path: String): String? =
        when (path.substringAfterLast('.', "").lowercase()) {
            "html", "js", "mjs", "css", "json", "svg", "txt", "xml", "map" -> "UTF-8"
            else -> null
        }

    private fun pushStatus() {
        runOnUiThread {
            if (!::webView.isInitialized) return@runOnUiThread
            val json = BoxCore.statusJson()
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('confgen-status', { detail: $json }));",
                null,
            )
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        // First close any open web dialog (Escape), then web history, then exit.
        webView.evaluateJavascript(
            """
            (function () {
              var open = document.querySelector(
                '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]'
              );
              if (!open) return false;
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              return true;
            })()
            """.trimIndent(),
        ) { result ->
            if (result == "true") return@evaluateJavascript
            if (webView.canGoBack()) {
                webView.goBack()
            } else {
                @Suppress("DEPRECATION")
                super.onBackPressed()
            }
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            REQUEST_VPN -> {
                val config = pendingConfig
                pendingConfig = null
                if (resultCode == RESULT_OK && config != null) {
                    BoxCore.applyOrStart(this, config)
                } else {
                    Toast.makeText(this, "未授予 VPN 权限，无法启动", Toast.LENGTH_LONG).show()
                    pushStatus()
                }
            }
            REQUEST_FILE_CHOOSER -> {
                val callback = fileChooserCallback
                fileChooserCallback = null
                callback?.onReceiveValue(
                    WebChromeClient.FileChooserParams.parseResult(resultCode, data),
                )
            }
        }
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                REQUEST_NOTIFICATIONS,
            )
        }
    }

    /** Methods callable from the web UI as window.ConfgenAndroid.* */
    inner class AndroidBridge {
        @JavascriptInterface
        fun start(configJson: String): String {
            return try {
                // Persist first so the config survives the permission flow
                // and service reloads/restarts.
                BoxCore.saveConfig(this@MainActivity, configJson)
                runOnUiThread {
                    requestNotificationPermission()
                    val prepareIntent = VpnService.prepare(this@MainActivity)
                    if (prepareIntent != null) {
                        pendingConfig = configJson
                        startActivityForResult(prepareIntent, REQUEST_VPN)
                    } else {
                        BoxCore.applyOrStart(this@MainActivity, configJson)
                    }
                }
                "ok"
            } catch (e: Exception) {
                Log.e(TAG, "bridge start", e)
                e.message ?: "启动失败"
            }
        }

        @JavascriptInterface
        fun stop(): String {
            BoxCore.stop()
            return "ok"
        }

        @JavascriptInterface
        fun getStatus(): String = BoxCore.statusJson()

        @JavascriptInterface
        fun getLogs(): String = BoxCore.logsJson()

        @JavascriptInterface
        fun urlTest(tag: String): String = BoxCore.urlTest(tag)

        @JavascriptInterface
        fun selectOutbound(groupTag: String, itemTag: String): String =
            BoxCore.selectOutbound(groupTag, itemTag)

        @JavascriptInterface
        fun coreVersion(): String = BoxCore.coreVersion()

        @JavascriptInterface
        fun saveConfig(name: String, text: String): String {
            return try {
                val fileName = File(name).name.ifBlank { "config.json" }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    saveToDownloads(fileName, text)
                } else {
                    val dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
                        ?: filesDir
                    dir.mkdirs()
                    val file = File(dir, fileName)
                    file.writeText(text)
                    "ok:${file.absolutePath}"
                }
            } catch (e: Exception) {
                Log.e(TAG, "bridge saveConfig", e)
                e.message ?: "保存失败"
            }
        }

        @androidx.annotation.RequiresApi(Build.VERSION_CODES.Q)
        private fun saveToDownloads(fileName: String, text: String): String {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, fileName)
                put(MediaStore.Downloads.MIME_TYPE, "application/json")
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: return "保存失败：无法创建文件"
            contentResolver.openOutputStream(uri)?.use { it.write(text.toByteArray()) }
                ?: return "保存失败：无法写入文件"
            values.clear()
            values.put(MediaStore.Downloads.IS_PENDING, 0)
            contentResolver.update(uri, values, null, null)
            return "ok:Downloads/$fileName"
        }
    }
}
