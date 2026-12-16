package app.weiban.shell

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.provider.MediaStore
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import java.io.File

private const val CAPTURE_CACHE = "weiban-captures"
private const val CAPTURE_EXPIRY_MS = 24L * 60 * 60 * 1000

internal class ShellFilePicker(
    private val activity: ComponentActivity,
    private val currentUrl: () -> String?,
    private val captureUriForFile: (File) -> Uri = { file ->
        FileProvider.getUriForFile(activity, "${activity.packageName}.updates", file)
    },
) {
    private var callback: ValueCallback<Array<Uri>>? = null
    private var multiple = false
    private var types = emptyList<String>()
    private var captureUri: Uri? = null
    private var captureFile: File? = null
    private val selectedFiles = ActivityResultContracts.GetMultipleContents()
    private val launcher =
        activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val pending = callback ?: return@registerForActivityResult
            val pendingCaptureUri = captureUri
            val pendingCaptureFile = captureFile
            callback = null
            captureUri = null
            captureFile = null
            if (result.resultCode != Activity.RESULT_OK || !ShellPolicy.trusted(currentUrl())) {
                pendingCaptureFile?.delete()
                pending.onReceiveValue(null)
                return@registerForActivityResult
            }
            if (pendingCaptureUri != null) {
                deliverCapture(pending, pendingCaptureUri, pendingCaptureFile)
                return@registerForActivityResult
            }
            deliverSelection(pending, result.resultCode, result.data)
        }

    fun open(
        result: ValueCallback<Array<Uri>>,
        params: WebChromeClient.FileChooserParams,
    ): Boolean {
        cancel()
        if (!ShellPolicy.trusted(currentUrl())) {
            result.onReceiveValue(null)
            return true
        }
        callback = result
        multiple = params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
        types = params.acceptTypes.filter { it.matches(Regex("[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+*-]+")) }
        val acceptsImage = types.isEmpty() || types.any { it.startsWith("image/") || it == "*/*" }
        if (!params.isCaptureEnabled || !acceptsImage || !launchCameraCapture()) {
            launchDocumentPicker()
        }
        return true
    }

    /** Delegate camera capture to the system camera app via FileProvider without declaring CAMERA permission. */
    private fun launchCameraCapture(): Boolean {
        val output = createCaptureOutput() ?: return false
        val (file, uri) = output
        captureFile = file
        captureUri = uri
        val captureIntent =
            Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, uri)
                clipData = ClipData.newRawUri("capture", uri)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        return try {
            launcher.launch(captureIntent)
            true
        } catch (_: RuntimeException) {
            clearCapture()
            false
        }
    }

    private fun createCaptureOutput(): Pair<File, Uri>? =
        runCatching {
            val directory = File(activity.cacheDir, CAPTURE_CACHE)
            check(directory.isDirectory || directory.mkdirs())
            // WebView may still be reading a previous photo when a new capture starts.
            val expired = System.currentTimeMillis() - CAPTURE_EXPIRY_MS
            directory.listFiles()?.filter { it.name.startsWith("weiban-capture-") && it.lastModified() < expired }?.forEach { it.delete() }
            val file = File.createTempFile("weiban-capture-", ".jpg", directory)
            runCatching {
                val uri = captureUriForFile(file)
                check(uri.scheme == "content" && !uri.authority.isNullOrEmpty())
                file to uri
            }.onFailure { file.delete() }.getOrThrow()
        }.getOrNull()

    private fun launchDocumentPicker() {
        val intent =
            Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = types.singleOrNull() ?: "*/*"
                if (types.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        try {
            launcher.launch(intent)
        } catch (_: ActivityNotFoundException) {
            cancel()
            Toast.makeText(activity, "手机没有可用的文件选择器", Toast.LENGTH_LONG).show()
        }
    }

    private fun deliverCapture(
        pending: ValueCallback<Array<Uri>>,
        uri: Uri,
        file: File?,
    ) {
        if (file == null || !file.isFile || file.length() == 0L) {
            file?.delete()
            callback = pending
            launchDocumentPicker()
            return
        }
        pending.onReceiveValue(arrayOf(uri))
    }

    private fun deliverSelection(
        pending: ValueCallback<Array<Uri>>,
        resultCode: Int,
        data: Intent?,
    ) {
        // WebView's parser only reads Intent.data. Android pickers also return URI lists in ClipData.
        val selected =
            selectedFiles
                .parseResult(resultCode, data)
                .filter { it.scheme == "content" && !it.authority.isNullOrEmpty() }
                .take(if (multiple) 10 else 1)
                .toTypedArray()
        if (selected.isEmpty()) {
            Toast.makeText(activity, "无法读取所选文件，请重新选择", Toast.LENGTH_LONG).show()
        }
        pending.onReceiveValue(selected.takeIf { it.isNotEmpty() })
    }

    private fun clearCapture() {
        captureFile?.delete()
        captureFile = null
        captureUri = null
    }

    fun cancel() {
        clearCapture()
        callback?.onReceiveValue(null)
        callback = null
    }
}
