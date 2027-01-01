package app.weiban.shell

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Message
import android.view.Gravity
import android.view.View
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.graphics.Insets
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

private const val SAVED_SHELL_BUILD = "weiban:shell-build"
private const val BOOT_GREEN = 0xff07c160.toInt()
private const val LIGHT_PAGE_BG = 0xffededed.toInt()
private const val DARK_PAGE_BG = 0xff111111.toInt()
private const val LIGHT_TEXT_PRIMARY = 0xff191919.toInt()
private const val DARK_TEXT_PRIMARY = 0xffe6e6e6.toInt()
private const val DARK_BUTTON_BG = 0xff2c2c2e.toInt()

private fun Configuration.isNightMode(): Boolean = (uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

class ShellActivity : ComponentActivity() {
    private lateinit var webView: WebView
    private lateinit var errorPanel: LinearLayout
    private lateinit var errorExplanation: TextView
    private lateinit var errorRetry: Button
    private lateinit var progress: ProgressBar
    private val microphone = ShellPermissions(this) { currentUrl() }
    private val files = ShellFilePicker(this, ::currentUrl)
    private val downloads = ShellDownloads(this) { currentUrl() }
    private val appUpdates = ShellAppUpdates(this) { currentUrl() }
    private val notices = ShellNoticeBridge(this) { currentUrl() }
    private lateinit var root: FrameLayout
    private val device by lazy { ShellDeviceBridge(this, { currentUrl() }, ::applySystemTheme) }
    private var lastPage = ShellPolicy.START_URL
    private var systemInsets = Insets.NONE
    private var keyboardBottom = 0
    private var webOwnsTopInset = false
    private var publishedTopInset: Float? = null
    private var initialBoot = true

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        webView = WebView(this)
        root = createLayout()
        setContentView(root)
        applySystemTheme(dark = false, surface = "boot")
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            systemInsets = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            keyboardBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            applyLayoutInsets()
            // Only the Moments top inset is handed to CSS. The WebView must not apply any inset twice.
            WindowInsetsCompat
                .Builder(insets)
                .setInsets(
                    WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime(),
                    Insets.NONE,
                ).setInsetsIgnoringVisibility(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(), Insets.NONE)
                .build()
        }
        configureWebView()
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (webView.canGoBack()) webView.goBack() else moveTaskToBack(true)
                }
            },
        )
        val restoredUrl = savedInstanceState?.let { webView.restoreState(it) }?.currentItem?.url
        if (restoredUrl == null || !ShellPolicy.trusted(restoredUrl)) {
            loadEntry(ShellPolicy.START_URL)
        } else if (savedInstanceState.getInt(SAVED_SHELL_BUILD) != BuildConfig.VERSION_CODE) {
            loadEntry(restoredUrl)
        }
    }

    // Revalidate the document on open/retry. Hashed assets and the offline worker keep their own cache rules.
    private fun loadEntry(url: String) = webView.loadUrl(url, mapOf("Cache-Control" to "no-cache"))

    private fun createLayout(): FrameLayout {
        val root = FrameLayout(this)
        root.setBackgroundColor(BOOT_GREEN)
        root.addView(webView, FrameLayout.LayoutParams(-1, -1))
        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal)
        progress.visibility = View.GONE
        root.addView(progress, FrameLayout.LayoutParams(-1, (3 * resources.displayMetrics.density).toInt(), Gravity.TOP))
        errorPanel = LinearLayout(this)
        errorPanel.orientation = LinearLayout.VERTICAL
        errorPanel.gravity = Gravity.CENTER
        errorPanel.setPadding(32, 32, 32, 32)
        errorExplanation = TextView(this)
        errorExplanation.setText(R.string.shell_connection_error)
        errorExplanation.gravity = Gravity.CENTER
        errorExplanation.textSize = 17f
        errorPanel.addView(errorExplanation)
        errorRetry = Button(this)
        errorRetry.text = "重新连接"
        errorRetry.setOnClickListener { loadEntry(lastPage) }
        errorPanel.addView(errorRetry)
        applyErrorPanelTheme()
        errorPanel.visibility = View.GONE
        root.addView(errorPanel, FrameLayout.LayoutParams(-1, -1))
        return root
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG && !ShellPolicy.preview)
        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(true)
            mediaPlaybackRequiresUserGesture = true
            userAgentString += " WeibanShell/${BuildConfig.VERSION_NAME} WeibanBuild/${BuildConfig.VERSION_CODE} WeibanPublicPhotos/1"
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)
        downloads.attach(webView)
        if (!ShellPolicy.preview) appUpdates.attach(webView)
        notices.attach(webView)
        device.attach(webView)
        webView.webViewClient = navigationClient()
        webView.webChromeClient = chromeClient()
        webView.setDownloadListener { _, _, _, _, _ ->
            Toast.makeText(this, "请使用页面里的保存图片按钮，暂不支持此类下载。", Toast.LENGTH_LONG).show()
        }
    }

    private fun navigationClient(): WebViewClient =
        object : WebViewClient() {
            private val photos by lazy { ShellPublicPhotos() }

            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? {
                val address = request.url.toString()
                if (request.isForMainFrame || request.method != "GET" || !ShellPublicPhotos.eligible(address)) return null
                return photos.read(address)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                if (ShellPolicy.trusted(request.url.toString())) return false
                if (request.isForMainFrame && request.hasGesture()) openExternal(request.url.toString())
                return true
            }

            override fun onPageStarted(
                view: WebView,
                url: String?,
                favicon: Bitmap?,
            ) {
                microphone.cancel()
                files.cancel()
                downloads.cancel()
                appUpdates.cancel()
                device.reset(if (initialBoot) "boot" else "page")
                if (!ShellPolicy.trusted(url)) {
                    view.stopLoading()
                    return
                }
                lastPage = checkNotNull(url)
                errorPanel.visibility = View.GONE
                progress.visibility = if (initialBoot) View.GONE else View.VISIBLE
            }

            override fun onPageFinished(
                view: WebView,
                url: String?,
            ) {
                initialBoot = false
                progress.visibility = View.GONE
                CookieManager.getInstance().flush()
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError,
            ) {
                if (request.isForMainFrame) showErrorPanel()
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                response: WebResourceResponse,
            ) {
                if (request.isForMainFrame && response.statusCode >= 400 &&
                    !ShellPolicy.entrance(request.url.toString(), response.statusCode)
                ) {
                    showErrorPanel()
                }
            }

            override fun onReceivedSslError(
                view: WebView,
                handler: SslErrorHandler,
                error: SslError,
            ) {
                handler.cancel()
                showErrorPanel()
            }
        }

    private fun chromeClient(): WebChromeClient =
        object : WebChromeClient() {
            override fun onProgressChanged(
                view: WebView,
                newProgress: Int,
            ) {
                progress.progress = newProgress
            }

            override fun onPermissionRequest(request: PermissionRequest) = microphone.request(request)

            override fun onPermissionRequestCanceled(request: PermissionRequest) = microphone.canceled(request)

            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean = files.open(callback, params)

            override fun onCreateWindow(
                view: WebView,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message,
            ): Boolean {
                if (!isUserGesture) return false
                // A one-use view discovers the target without exposing the authenticated view or any bridge.
                val target = WebView(this@ShellActivity)
                target.settings.allowFileAccess = false
                target.settings.allowContentAccess = false
                target.webViewClient =
                    object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(
                            view: WebView,
                            request: WebResourceRequest,
                        ): Boolean {
                            val url = request.url.toString()
                            if (ShellPolicy.trusted(url)) webView.loadUrl(url) else openExternal(url)
                            target.destroy()
                            return true
                        }
                    }
                (resultMsg.obj as WebView.WebViewTransport).webView = target
                resultMsg.sendToTarget()
                return true
            }
        }

    private fun openExternal(url: String) {
        if (!ShellPolicy.external(url)) return
        AlertDialog
            .Builder(this)
            .setTitle("打开外部网页")
            .setMessage("将用浏览器打开 ${url.toUri().host}，可用返回键回到微伴。")
            .setNegativeButton("取消", null)
            .setPositiveButton("打开") { _, _ ->
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, url.toUri()).addCategory(Intent.CATEGORY_BROWSABLE))
                } catch (_: ActivityNotFoundException) {
                    Toast.makeText(this, "请先安装可用的浏览器", Toast.LENGTH_LONG).show()
                }
            }.show()
    }

    private fun currentUrl(): String? = if (::webView.isInitialized) webView.url else null

    private fun applyLayoutInsets() {
        root.setPadding(
            systemInsets.left,
            if (webOwnsTopInset) 0 else systemInsets.top,
            systemInsets.right,
            maxOf(systemInsets.bottom, keyboardBottom),
        )
        val cssTop = if (webOwnsTopInset) systemInsets.top / resources.displayMetrics.density else null
        if (publishedTopInset == cssTop) return
        publishedTopInset = cssTop
        if (ShellPolicy.trusted(currentUrl())) {
            val style = "document.documentElement.style"
            webView.evaluateJavascript(
                if (cssTop == null) {
                    "$style.removeProperty('--wb-shell-status-inset')"
                } else {
                    "$style.setProperty('--wb-shell-status-inset','${cssTop}px')"
                },
                null,
            )
        }
    }

    private fun applyErrorPanelTheme(dark: Boolean = resources.configuration.isNightMode()) {
        if (!::errorPanel.isInitialized) return
        errorPanel.setBackgroundColor(if (dark) DARK_PAGE_BG else LIGHT_PAGE_BG)
        errorExplanation.setTextColor(if (dark) DARK_TEXT_PRIMARY else LIGHT_TEXT_PRIMARY)
        errorRetry.setTextColor(if (dark) Color.WHITE else LIGHT_TEXT_PRIMARY)
        errorRetry.backgroundTintList = ColorStateList.valueOf(if (dark) DARK_BUTTON_BG else Color.WHITE)
    }

    private fun showErrorPanel() {
        initialBoot = false
        progress.visibility = View.GONE
        val dark = resources.configuration.isNightMode()
        applyErrorPanelTheme(dark)
        applySystemTheme(dark, "page")
        errorPanel.visibility = View.VISIBLE
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val dark = newConfig.isNightMode()
        applyErrorPanelTheme(dark)
        if (::errorPanel.isInitialized && errorPanel.visibility == View.VISIBLE) {
            applySystemTheme(dark, "page")
        }
    }

    @Suppress("DEPRECATION") // Before enforced edge-to-edge, clear the default system scrim too.
    internal fun applySystemTheme(dark: Boolean, surface: String = "page", darkCoverIcons: Boolean? = null) {
        if (!::root.isInitialized) return
        val bootSurface = surface == "boot"
        if (!bootSurface) initialBoot = false
        webOwnsTopInset = surface == "moments"
        applyLayoutInsets()
        root.setBackgroundColor(
            when (surface) {
                "boot" -> BOOT_GREEN
                "call" -> 0xff252a30.toInt()
                "white" -> if (dark) 0xff191919.toInt() else Color.WHITE
                else -> if (dark) 0xff202020.toInt() else LIGHT_PAGE_BG
            },
        )
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= 29) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
        WindowCompat.getInsetsController(window, root).apply {
            isAppearanceLightStatusBars = if (bootSurface) false else (darkCoverIcons ?: !dark)
            isAppearanceLightNavigationBars = if (bootSurface) false else !dark
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        webView.saveState(outState)
        outState.putInt(SAVED_SHELL_BUILD, BuildConfig.VERSION_CODE)
        super.onSaveInstanceState(outState)
    }

    override fun onPause() {
        webView.onPause()
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) webView.onResume()
    }

    override fun onDestroy() {
        notices.close()
        microphone.cancel()
        files.cancel()
        downloads.close()
        appUpdates.cancel()
        device.reset()
        (webView.parent as? FrameLayout)?.removeView(webView)
        webView.destroy()
        super.onDestroy()
    }

    override fun onStop() {
        notices.background()
        super.onStop()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (ShellPolicy.trusted(
                currentUrl(),
            )
        ) {
            webView.evaluateJavascript("window.dispatchEvent(new Event('weiban:native-notice-open'))", null)
        }
    }
}
