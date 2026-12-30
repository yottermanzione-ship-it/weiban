package app.weiban.platform

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.weiban.contracts.NotificationEnvelope
import app.weiban.data.OwnerRecord
import kotlinx.serialization.json.Json
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

internal class NativeNotices(
    private val context: Context,
    private val activity: Class<*>,
    private val json: Json,
) {
    private val manager get() = context.getSystemService(NotificationManager::class.java)
    private val localTestLock = Any()
    private var pendingLocalTest: ScheduledFuture<*>? = null

    fun permitted() =
        (
            Build.VERSION.SDK_INT < 33 ||
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        ) &&
            NotificationManagerCompat.from(context).areNotificationsEnabled()

    fun ensureChannels() = Companion.ensureChannels(context)

    private fun publicVersion(
        channelId: String,
        title: String = "微伴",
        body: String = "你收到一条新消息",
    ): Notification =
        NotificationCompat
            .Builder(context, channelId)
            .setSmallIcon(android.R.drawable.ic_dialog_email)
            .setContentTitle(title)
            .setContentText(body)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .build()

    fun show(
        owner: OwnerRecord,
        envelope: NotificationEnvelope,
        icon: Bitmap,
    ) {
        ensureChannels()
        val sound = envelope.sound
        val channelId = if (sound) CHANNEL_SOUND else CHANNEL_SILENT
        val tap = envelope.copy(title = "微伴", body = "", count = 1)
        val intent =
            Intent(context, activity).apply {
                action = ACTION
                data = Uri.parse("weiban-notice:${owner.sessionId}:${envelope.notificationId}")
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA, json.encodeToString(NotificationEnvelope.serializer(), tap))
            }
        val pending = PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notification =
            NotificationCompat
                .Builder(context, channelId)
                .setSmallIcon(android.R.drawable.ic_dialog_email)
                // The Notification owns its pixels after the temporary avatar bitmap is recycled.
                .setLargeIcon(icon.copy(Bitmap.Config.ARGB_8888, false))
                .setContentTitle(envelope.title)
                .setContentText(envelope.body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(envelope.body))
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setPriority(if (sound) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_LOW)
                .setNumber(envelope.count.coerceAtMost(Int.MAX_VALUE.toLong()).toInt())
                .setContentIntent(pending)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setDefaults(if (sound) Notification.DEFAULT_SOUND or Notification.DEFAULT_VIBRATE else 0)
                .setSilent(!sound)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(publicVersion(channelId))
                .build()
        manager.notify(prefix(owner) + envelope.collapseKey, 1, notification)
    }

    private fun postLocalTest(withSound: Boolean): Boolean {
        if (!permitted()) return false
        ensureChannels()
        val channelId = if (withSound) CHANNEL_SOUND else CHANNEL_SILENT
        val body =
            if (withSound) {
                "本机模拟提醒（非服务器推送）。若锁屏与通知栏可见且有提示音，说明系统已放行提醒。"
            } else {
                "本机静音模拟提醒（非服务器推送）。若锁屏与通知栏可见，说明系统已放行显示。"
            }
        val intent =
            Intent(context, activity).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
        val pending =
            PendingIntent.getActivity(
                context,
                LOCAL_TEST_ID,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        val notification =
            NotificationCompat
                .Builder(context, channelId)
                .setSmallIcon(android.R.drawable.ic_dialog_email)
                .setContentTitle("微伴本机测试通知")
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setPriority(if (withSound) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_LOW)
                .setContentIntent(pending)
                .setAutoCancel(true)
                .setOnlyAlertOnce(false)
                .setDefaults(if (withSound) Notification.DEFAULT_SOUND or Notification.DEFAULT_VIBRATE else 0)
                .setSilent(!withSound)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(
                    publicVersion(
                        channelId,
                        title = "微伴本机测试通知",
                        body = "锁屏已收到本机模拟提醒（非服务器推送）",
                    ),
                ).build()
        manager.notify(LOCAL_TEST_TAG, LOCAL_TEST_ID, notification)
        return true
    }

    fun scheduleLocalTest(
        delaySeconds: Int = 0,
        withSound: Boolean = true,
        onPosted: ((Boolean) -> Unit)? = null,
    ): Int? {
        if (!permitted()) return null
        ensureChannels()
        val clamped = delaySeconds.coerceIn(0, MAX_LOCAL_TEST_DELAY_SECONDS)
        synchronized(localTestLock) {
            pendingLocalTest?.cancel(false)
            pendingLocalTest = null
            if (clamped == 0) {
                val posted = postLocalTest(withSound)
                onPosted?.invoke(posted)
            } else {
                pendingLocalTest =
                    localTestScheduler.schedule(
                        {
                            val posted = runCatching { postLocalTest(withSound) }.getOrDefault(false)
                            onPosted?.invoke(posted)
                        },
                        clamped.toLong(),
                        TimeUnit.SECONDS,
                    )
            }
        }
        return clamped
    }

    fun cancelLocalTest() {
        synchronized(localTestLock) {
            pendingLocalTest?.cancel(false)
            pendingLocalTest = null
        }
        manager.cancel(LOCAL_TEST_TAG, LOCAL_TEST_ID)
    }

    fun cancel(owner: OwnerRecord) {
        for (notice in manager.activeNotifications) {
            if (notice.tag?.startsWith(prefix(owner)) == true) manager.cancel(notice.tag, notice.id)
        }
    }

    private fun prefix(owner: OwnerRecord) = "weiban.push:${owner.userId}:${owner.sessionId}:"

    companion object {
        const val ACTION = "app.weiban.OPEN_NOTIFICATION"
        const val EXTRA = "weibanNotificationTarget"
        const val CHANNEL_SOUND = "weiban.messages.sound"
        const val CHANNEL_SILENT = "weiban.messages.silent"
        const val LOCAL_TEST_TAG = "weiban.local.test"
        const val LOCAL_TEST_ID = 2
        const val MAX_LOCAL_TEST_DELAY_SECONDS = 15

        private val localTestScheduler =
            Executors.newSingleThreadScheduledExecutor { runnable ->
                Thread(runnable, "weiban-native-local-test").apply { isDaemon = true }
            }

        fun ensureChannels(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val manager = context.getSystemService(NotificationManager::class.java)
            if (manager.getNotificationChannel(CHANNEL_SOUND) == null) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_SOUND,
                        "新消息",
                        NotificationManager.IMPORTANCE_HIGH,
                    ).apply {
                        description = "微伴新消息提醒，支持提示音、横幅与锁屏显示"
                        enableVibration(true)
                        lockscreenVisibility = Notification.VISIBILITY_PRIVATE
                        setShowBadge(true)
                    },
                )
            }
            if (manager.getNotificationChannel(CHANNEL_SILENT) == null) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_SILENT,
                        "静默消息",
                        NotificationManager.IMPORTANCE_LOW,
                    ).apply {
                        description = "静默提醒，不响铃不震动"
                        setSound(null, null)
                        enableVibration(false)
                        lockscreenVisibility = Notification.VISIBILITY_PRIVATE
                        setShowBadge(true)
                    },
                )
            }
        }
    }
}
