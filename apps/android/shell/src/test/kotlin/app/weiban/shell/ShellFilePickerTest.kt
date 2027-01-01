package app.weiban.shell

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.provider.MediaStore
import android.webkit.WebChromeClient
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadows.ShadowToast
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], shadows = [WebViewFileResultShadow::class])
class ShellFilePickerTest {
    private val first = Uri.parse("content://test.gallery/first.jpg")
    private val second = Uri.parse("content://test.gallery/second.png")

    private class FileRequest(
        private val multiple: Boolean,
        private val capture: Boolean = false,
        private val mime: String = "image/*",
    ) : WebChromeClient.FileChooserParams() {
        override fun getMode(): Int = if (multiple) MODE_OPEN_MULTIPLE else MODE_OPEN

        override fun getAcceptTypes(): Array<String> = arrayOf(mime)

        override fun isCaptureEnabled(): Boolean = capture

        override fun getTitle(): CharSequence? = null

        override fun getFilenameHint(): String? = null

        override fun createIntent(): Intent = Intent(Intent.ACTION_GET_CONTENT)
    }

    private fun deliver(
        intent: Intent,
        multiple: Boolean,
        currentPage: String = ShellPolicy.START_URL,
        mime: String = "image/*",
    ): List<Uri>? {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).create()
        val activity = controller.get()
        var page = ShellPolicy.START_URL
        val picker = ShellFilePicker(activity, { page })
        controller.start().resume()
        val values = mutableListOf<List<Uri>?>()
        try {
            assertTrue(picker.open({ values.add(it?.toList()) }, FileRequest(multiple, mime = mime)))
            val request = shadowOf(activity).nextStartedActivityForResult
            assertEquals(Intent.ACTION_GET_CONTENT, request.intent.action)
            assertEquals(mime, request.intent.type)
            assertEquals(multiple, request.intent.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false))
            page = currentPage
            assertTrue(activity.activityResultRegistry.dispatchResult(request.requestCode, Activity.RESULT_OK, intent))
            return values.single()
        } finally {
            controller.pause().stop().destroy()
        }
    }

    private fun selection(vararg images: Uri): ClipData =
        ClipData.newRawUri("Selected images", images.first()).apply {
            images.drop(1).forEach { addItem(ClipData.Item(it)) }
        }

    @Test
    fun personalVoiceUsesAudioPickerAndOnlyReturnsOneRecordingToTheOriginalSite() {
        val wav = Uri.parse("content://test.audio/one.wav")
        val mp3 = Uri.parse("content://test.audio/two.mp3")
        val result = Intent().apply { clipData = selection(wav, mp3) }
        assertEquals(listOf(wav), deliver(result, multiple = false, mime = "audio/*"))
        assertNull(deliver(result, multiple = false, currentPage = "https://example.invalid/", mime = "audio/*"))
    }

    @Test
    fun returnsAllSelectedImagesWhenOnlyClipDataIsPresent() {
        assertEquals(listOf(first, second), deliver(Intent().apply { clipData = selection(first, second) }, true))
    }

    @Test
    fun acceptsClipDataForSingleImageSelection() {
        assertEquals(listOf(first), deliver(Intent().apply { clipData = selection(first, second) }, false))
    }

    @Test
    fun retainsSingleUriAndDeduplicatesTheList() {
        assertEquals(listOf(first), deliver(Intent().setData(first), false))
        assertEquals(
            listOf(first, second),
            deliver(Intent().setData(first).apply { clipData = selection(first, second) }, true),
        )
    }

    @Test
    fun explainsWhenNoReadableFileAddressWasReturned() {
        assertNull(deliver(Intent().setData(Uri.parse("file:///unusable.jpg")), false))
        assertEquals("无法读取所选文件，请重新选择", ShadowToast.getTextOfLatestToast())
    }

    @Test
    fun discardsSelectionAfterLeavingTheTrustedPage() {
        assertNull(deliver(Intent().apply { clipData = selection(first) }, false, "https://example.invalid/"))
    }

    @Test
    fun delegatesCaptureEnabledRequestToSystemCameraWithoutCameraPermission() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).create()
        val activity = controller.get()
        var createdFile: File? = null
        val capturedUri = Uri.parse("content://com.weiban.weiban.updates/captures/photo.jpg")
        val picker =
            ShellFilePicker(activity, { ShellPolicy.START_URL }) { file ->
                createdFile = file
                capturedUri
            }
        controller.start().resume()
        val values = mutableListOf<List<Uri>?>()
        try {
            assertTrue(picker.open({ values.add(it?.toList()) }, FileRequest(multiple = false, capture = true)))
            val request = shadowOf(activity).nextStartedActivityForResult
            assertEquals(MediaStore.ACTION_IMAGE_CAPTURE, request.intent.action)
            @Suppress("DEPRECATION")
            val output = request.intent.getParcelableExtra<Uri>(MediaStore.EXTRA_OUTPUT)
            assertEquals(capturedUri, output)
            assertNotNull(createdFile)
            createdFile!!.writeBytes(byteArrayOf(1, 2, 3, 4))
            assertTrue(activity.activityResultRegistry.dispatchResult(request.requestCode, Activity.RESULT_OK, null))
            assertEquals(listOf(capturedUri), values.single())
        } finally {
            createdFile?.delete()
            controller.pause().stop().destroy()
        }
    }

    @Test
    fun fallsBackToDocumentPickerWhenCameraCaptureCannotBePrepared() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).create()
        val activity = controller.get()
        val picker =
            ShellFilePicker(activity, { ShellPolicy.START_URL }) {
                throw ActivityNotFoundException("no camera")
            }
        controller.start().resume()
        val values = mutableListOf<List<Uri>?>()
        try {
            assertTrue(picker.open({ values.add(it?.toList()) }, FileRequest(multiple = false, capture = true)))
            val request = shadowOf(activity).nextStartedActivityForResult
            assertEquals(Intent.ACTION_GET_CONTENT, request.intent.action)
            assertTrue(
                activity.activityResultRegistry.dispatchResult(
                    request.requestCode,
                    Activity.RESULT_OK,
                    Intent().setData(first),
                ),
            )
            assertEquals(listOf(first), values.single())
        } finally {
            controller.pause().stop().destroy()
        }
    }
}

// Robolectric has no Chromium provider. Model its data-only parser for the regression case.
@Suppress("UtilityClassWithPublicConstructor")
@Implements(WebChromeClient.FileChooserParams::class)
class WebViewFileResultShadow {
    companion object {
        @JvmStatic
        @Implementation
        fun parseResult(
            resultCode: Int,
            intent: Intent?,
        ): Array<Uri>? = if (resultCode == Activity.RESULT_OK) intent?.data?.let { arrayOf(it) } else null
    }
}
