package app.weiban.shell

import android.app.Activity
import android.app.KeyguardManager
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.util.Log
import org.json.JSONObject
import java.io.File

/**
 * Debug-only offline probe activity for local emulator verification.
 * Never compiled into release builds, never opens WebView/network, and inspects only this debug package's local test notice.
 */
class ShellLockscreenProbeActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val action = intent?.getStringExtra(EXTRA_ACTION) ?: "inspect"
        val delaySeconds = intent?.getIntExtra(EXTRA_DELAY_SECONDS, 5) ?: 5
        val withSound = intent?.getBooleanExtra(EXTRA_SOUND, true) ?: true
        val appContext = applicationContext
        when (action) {
            "test_now" -> {
                val scheduled = ShellNotices.scheduleLocalTest(appContext, 0, withSound)
                writeSnapshot(appContext, "test_now", scheduled != null, scheduled)
            }
            "test_delayed" -> {
                val scheduled =
                    ShellNotices.scheduleLocalTest(appContext, delaySeconds, withSound) { posted ->
                        writeSnapshot(appContext, "test_delayed_fired", posted, delaySeconds)
                    }
                writeSnapshot(appContext, "test_delayed_scheduled", scheduled != null, scheduled)
            }
            "cancel_test" -> {
                ShellNotices.cancelLocalTest(appContext)
                writeSnapshot(appContext, "cancel_test", true, null)
            }
            "check_active" -> writeSnapshot(appContext, "check_active", true, null)
            else -> writeSnapshot(appContext, "inspect", true, null)
        }
        finish()
    }

    companion object {
        private const val TAG = "WeibanLockProbe"
        private const val RESULT_FILE = "lockscreen-probe-result.json"
        const val EXTRA_ACTION = "action"
        const val EXTRA_DELAY_SECONDS = "delaySeconds"
        const val EXTRA_SOUND = "sound"

        private fun writeSnapshot(
            context: Context,
            phase: String,
            ok: Boolean,
            scheduledSeconds: Int?,
        ) {
            val diagnostics = ShellNotificationGuide.inspect(context)
            val manager = context.getSystemService(NotificationManager::class.java)
            val keyguard = context.getSystemService(KeyguardManager::class.java)
            val power = context.getSystemService(PowerManager::class.java)
            val ownLocalTest =
                manager.activeNotifications.firstOrNull {
                    it.tag == ShellNotices.LOCAL_TEST_TAG && it.id == ShellNotices.LOCAL_TEST_ID
                }
            val soundChannelImportance: Any =
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    manager.getNotificationChannel(ShellNotices.CHANNEL_SOUND)?.importance ?: JSONObject.NULL
                } else {
                    JSONObject.NULL
                }
            val soundChannelHasSound: Any =
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    manager.getNotificationChannel(ShellNotices.CHANNEL_SOUND)?.sound != null
                } else {
                    JSONObject.NULL
                }
            val soundChannelLockscreenVisibility: Any =
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    manager.getNotificationChannel(ShellNotices.CHANNEL_SOUND)?.lockscreenVisibility ?: JSONObject.NULL
                } else {
                    JSONObject.NULL
                }
            val payload =
                JSONObject()
                    .put("phase", phase)
                    .put("ok", ok)
                    .put("timestampMs", System.currentTimeMillis())
                    .put("scheduledSeconds", scheduledSeconds ?: JSONObject.NULL)
                    .put("packageName", context.packageName)
                    .put("interactive", power?.isInteractive ?: JSONObject.NULL)
                    .put("keyguardLocked", keyguard?.isKeyguardLocked ?: JSONObject.NULL)
                    .put("deviceLocked", keyguard?.isDeviceLocked ?: JSONObject.NULL)
                    .put("localTestActive", ownLocalTest != null)
                    .put("localTestVisibility", ownLocalTest?.notification?.visibility ?: JSONObject.NULL)
                    .put("localTestHasPublicVersion", ownLocalTest?.notification?.publicVersion != null)
                    .put(
                        "localTestChannelId",
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            ownLocalTest?.notification?.channelId ?: JSONObject.NULL
                        } else {
                            JSONObject.NULL
                        },
                    ).put(
                        "soundChannelImportance",
                        soundChannelImportance,
                    ).put(
                        "soundChannelHasSound",
                        soundChannelHasSound,
                    ).put(
                        "soundChannelLockscreenVisibility",
                        soundChannelLockscreenVisibility,
                    ).put("diagnostics", diagnostics.toJson())
            File(context.filesDir, RESULT_FILE).writeText(payload.toString(2))
            Log.i(TAG, payload.toString())
        }
    }
}
