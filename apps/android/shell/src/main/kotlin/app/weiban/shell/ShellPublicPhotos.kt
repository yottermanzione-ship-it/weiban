package app.weiban.shell

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.ExifInterface
import android.webkit.WebResourceResponse
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit

/**
 * An optional fast path for signed public Weibo photos only. Returning null delegates to
 * WebView's normal signed image request. No WebView headers go to the public origin.
 */
internal class ShellPublicPhotos(
    client: OkHttpClient = OkHttpClient(),
) {
    private val http =
        client
            .newBuilder()
            .cookieJar(okhttp3.CookieJar.NO_COOKIES)
            .cache(null)
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .connectTimeout(1500, TimeUnit.MILLISECONDS)
            .callTimeout(4200, TimeUnit.MILLISECONDS)
            .build()

    private data class Source(
        val url: String,
        val sha: String,
        val thumbnail: Boolean,
    )

    fun read(address: String): WebResourceResponse? {
        if (!eligible(address) || !slots.tryAcquire()) return null
        return try {
            val source = lookup(address.substringBefore("&wb=1"))
            val bytes = liveBytes(source)
            render(bytes, source.thumbnail)
        } catch (_: IOException) {
            null
        } catch (_: IllegalArgumentException) {
            null
        } catch (_: IllegalStateException) {
            null
        } finally {
            slots.release()
        }
    }

    private fun lookup(address: String): Source {
        val request =
            Request
                .Builder()
                .url(address)
                .head()
                .header("X-Weiban-Public-Photo", "1")
                .build()
        return http.newCall(request).execute().use { res ->
            require(res.code == 200)
            val publicUrl = requireNotNull(res.header("X-Weiban-Photo-Source"))
            val sha = requireNotNull(res.header("X-Weiban-Photo-SHA256"))
            val variant = requireNotNull(res.header("X-Weiban-Photo-Variant"))
            require(asset.matches(publicUrl) && digest.matches(sha) && variant in setOf("o", "t"))
            Source(publicUrl, sha, variant == "t")
        }
    }

    private fun liveBytes(source: Source): ByteArray {
        // Build a separate, credential-free HTTPS request. Never use the signed URL as Referer.
        val request =
            Request
                .Builder()
                .url(source.url)
                .header("Accept", "image/jpeg")
                .header("Accept-Encoding", "identity")
                .get()
                .build()
        return http.newCall(request).execute().use { res ->
            require(res.code == 200)
            val mime = requireNotNull(res.body?.contentType())
            require(mime.type == "image" && mime.subtype == "jpeg")
            val bytes = bounded(res)
            val actual = MessageDigest.getInstance("SHA-256").digest(bytes)
            require(MessageDigest.isEqual(actual, decodeHex(source.sha)))
            bytes
        }
    }

    private fun bounded(response: Response): ByteArray {
        val body = requireNotNull(response.body)
        val size = body.contentLength()
        require(size in 1L..MAX_BYTES.toLong())
        val source = body.source()
        val bytes = source.readByteArray(size)
        require(source.exhausted())
        return bytes
    }

    private fun decodeHex(hash: String) = ByteArray(32) { i -> hash.substring(i * 2, i * 2 + 2).toInt(16).toByte() }

    private fun render(
        bytes: ByteArray,
        preview: Boolean,
    ): WebResourceResponse? {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
        val w = options.outWidth
        val h = options.outHeight
        require(options.outMimeType == "image/jpeg")
        require(w > 0 && h > 0 && w.toLong() * h <= MAX_PIXELS)
        val exif = ExifInterface(ByteArrayInputStream(bytes))
        require(exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, 1) in 0..1)
        options.inJustDecodeBounds = false
        options.inSampleSize = 1
        val limit = if (preview) 1024 else 4096
        while (maxOf(w, h) / options.inSampleSize > limit || w.toLong() * h / options.inSampleSize / options.inSampleSize > MAX_RENDER) {
            options.inSampleSize *= 2
        }
        val photo = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options) ?: return null
        val stream = ByteArrayOutputStream()
        try {
            // Only decoded pixels go to WebView. Discard source metadata, including location.
            check(photo.compress(Bitmap.CompressFormat.JPEG, if (preview) 82 else 91, stream))
        } finally {
            photo.recycle()
        }
        return WebResourceResponse(
            "image/jpeg",
            null,
            200,
            "OK",
            mapOf("Cache-Control" to "private, no-store", "X-Content-Type-Options" to "nosniff"),
            ByteArrayInputStream(stream.toByteArray()),
        )
    }

    companion object {
        private const val MAX_BYTES = 5 * 1024 * 1024
        private const val MAX_PIXELS = 40_000_000L
        private const val MAX_RENDER = 3_000_000L
        private val slots = Semaphore(2)
        private val grant =
            Regex(
                """https://app\.weiban\.online/api/v1/media/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}""" +
                    """/content\?token=[A-Za-z0-9_-]{1,1000}&wb=1(?:#expires=\d+)?""",
            )
        private val asset =
            Regex(
                """https://wx[1-4]\.sinaimg\.cn/(?:mw2000|large|orj360|orj480|orj960|mw690|bmiddle|thumbnail)""" +
                    """/[a-zA-Z0-9_-]{1,150}\.jpe?g""",
            )
        private val digest = Regex("[a-f0-9]{64}")

        fun eligible(address: String) = address.length < 1300 && grant.matches(address)
    }
}
