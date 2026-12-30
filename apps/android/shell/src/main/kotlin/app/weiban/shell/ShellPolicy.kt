package app.weiban.shell

import java.net.URI

internal object ShellPolicy {
    val preview = BuildConfig.DEBUG && BuildConfig.PREVIEW_SITE
    private val host = if (preview) "test.weiban.online" else "app.weiban.online"
    val ORIGIN = "https://$host"
    val START_URL = "$ORIGIN/"
    const val MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024
    val imageTypes = setOf("image/png", "image/jpeg", "image/gif", "image/webp")

    fun trusted(url: String?): Boolean {
        val parsed = parse(url) ?: return false
        return parsed.scheme == "https" && parsed.host == host &&
            parsed.port in setOf(-1, 443) && parsed.rawUserInfo == null
    }

    // The test gateway returns a real HTML access page with HTTP 401.
    fun entrance(
        url: String?,
        status: Int,
    ): Boolean = preview && status == 401 && trusted(url)

    private val appUpdatePath = Regex("/download-assets/weiban-[a-zA-Z0-9.-]{1,96}\\.apk")

    fun appUpdate(url: String?): Boolean {
        if (preview) return false
        val parsed = parse(url) ?: return false
        return parsed.scheme == "https" && parsed.host in setOf("app.weiban.online", "weiban.online") &&
            parsed.port in setOf(-1, 443) && parsed.rawUserInfo == null &&
            parsed.rawQuery == null && parsed.rawFragment == null && appUpdatePath.matches(parsed.rawPath.orEmpty())
    }

    fun external(url: String?): Boolean {
        val parsed = parse(url) ?: return false
        return parsed.scheme in setOf("https", "http") && !parsed.host.isNullOrEmpty() && parsed.rawUserInfo == null
    }

    fun fileName(
        name: String,
        mimeType: String,
    ): String {
        val extension =
            when (mimeType) {
                "image/jpeg" -> "jpg"
                "image/gif" -> "gif"
                "image/webp" -> "webp"
                else -> "png"
            }
        val base = name.substringBeforeLast('.', name).replace(Regex("[^\\p{L}\\p{N}_-]"), "_").take(80)
        return "${base.ifBlank { "weiban" }}.$extension"
    }

    private fun parse(url: String?): URI? =
        try {
            url?.takeIf { it.length <= 8192 && it.none { character -> character.code < 32 } }?.let(::URI)
        } catch (_: IllegalArgumentException) {
            null
        } catch (_: java.net.URISyntaxException) {
            null
        }
}
