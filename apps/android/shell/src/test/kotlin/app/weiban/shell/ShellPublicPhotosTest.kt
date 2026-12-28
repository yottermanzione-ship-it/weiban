package app.weiban.shell

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.security.MessageDigest

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [31])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ShellPublicPhotosTest {
    private val signed = "https://app.weiban.online/api/v1/media/019b0000-0000-7000-8000-000000000001/content?token=localOnly"
    private val asset = "https://wx2.sinaimg.cn/mw2000/sample.jpg"
    private val requests = mutableListOf<Request>()
    private val photo by lazy {
        val bitmap = Bitmap.createBitmap(90, 180, Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(Color.BLUE)
        ByteArrayOutputStream()
            .apply {
                bitmap.compress(Bitmap.CompressFormat.JPEG, 90, this)
                bitmap.recycle()
            }.toByteArray()
    }
    private val sha by lazy { MessageDigest.getInstance("SHA-256").digest(photo).joinToString("") { "%02x".format(it) } }

    private fun service(
        url: String = asset,
        expected: String = sha,
        status: Int = 200,
        variant: String = "o",
        read: () -> ByteArray = { photo },
    ): ShellPublicPhotos {
        val client =
            OkHttpClient
                .Builder()
                .addInterceptor { chain ->
                    val req = chain.request()
                    requests.add(req)
                    val result =
                        Response
                            .Builder()
                            .protocol(Protocol.HTTP_1_1)
                            .request(req)
                            .message("sample")
                    if (req.method == "HEAD") {
                        result
                            .code(200)
                            .header("X-Weiban-Photo-Source", url)
                            .header("X-Weiban-Photo-SHA256", expected)
                            .header("X-Weiban-Photo-Variant", variant)
                            .body(byteArrayOf().toResponseBody())
                            .build()
                    } else {
                        result
                            .code(status)
                            .header("Location", "https://blocked.invalid/")
                            .body(read().toResponseBody("image/jpeg".toMediaType()))
                            .build()
                    }
                }.build()
        return ShellPublicPhotos(client)
    }

    @Test
    fun onlyExplicitSignedFirstPartyPublicImageRequests() {
        assertTrue(ShellPublicPhotos.eligible("$signed&wb=1#expires=101"))
        for (input in listOf(signed, "$signed&wb=10", "$signed&wb=1&path=other", signed.replace("app.", "admin.") + "&wb=1")) {
            assertFalse(ShellPublicPhotos.eligible(input))
        }
    }

    @Test
    fun previewNeverDownloadsTheOriginalEvenWhenMarkedForDirectLoading() {
        assertNull(service(variant = "t").read("$signed&wb=1"))
        assertEquals(listOf(signed), requests.map { it.url.toString() })
        assertEquals("HEAD", requests.single().method)
    }

    @Test
    fun neverSendsOurCredentialsToPublicSourceAndKeepsPortraitAspect() {
        val result = service().read("$signed&wb=1")
        assertEquals(listOf(signed, asset), requests.map { it.url.toString() })
        assertEquals("HEAD", requests.first().method)
        assertEquals("1", requests.first().header("X-Weiban-Public-Photo"))
        assertEquals("GET", requests.last().method)
        for (name in listOf("Referer", "Cookie", "Authorization", "X-Weiban-Public-Photo")) {
            assertNull(requests.last().header(name))
        }
        assertNotNull(result)
        val bitmap = BitmapFactory.decodeStream(result!!.data)!!
        assertEquals(2 * bitmap.width, bitmap.height)
        assertEquals("private, no-store", result.responseHeaders["Cache-Control"])
        bitmap.recycle()
    }

    @Test
    fun malformedOrUnexpectedSourceNeverLeavesWeiban() {
        for (url in listOf(
            asset.replace("wx2.", "wx5."),
            asset.replace("wx2.", "u@wx2."),
            asset.replace("https:", "http:"),
            asset.replace("mw2000", ".."),
            asset.replace(".cn/", ".cn.evil.test/"),
            "$asset?key=no",
            "$asset#fragment",
            "https://127.0.0.1/mw2000/image.jpg",
        )) {
            requests.clear()
            assertNull(service(url).read("$signed&wb=1"))
            assertEquals(listOf(signed), requests.map { it.url.toString() })
        }
    }

    @Test
    fun redirectMismatchErrorOrOversizedDataUseOriginalSignedRequestInstead() {
        val url = "$signed&wb=1"
        assertNull(service(expected = "0".repeat(64)).read(url))
        assertNull(service(status = 302).read(url))
        assertNull(service(status = 403).read(url))
        assertNull(service { throw IOException("offline") }.read(url))
        assertNull(service { ByteArray(5242881) }.read(url))
        assertEquals(5, requests.count { it.url.toString() == asset })
    }
}
