package app.weiban.shell

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.ListenableWorker.Result
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import app.weiban.contracts.NotificationEnvelope
import java.time.OffsetDateTime
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

internal object ShellNotices {
    const val PERIODIC = "weiban-shell-notices-periodic"
    const val ONCE = "weiban-shell-notices-once"
    const val TAG = "weiban-shell-notices"
    const val CHANNEL_SOUND = "weiban_messages"
    const val CHANNEL_QUIET = "weiban_messages_quiet"
    const val LOCAL_TEST_TAG = "weiban_local_test"
    const val LOCAL_TEST_ID = 2
    const val MAX_LOCAL_TEST_DELAY_SECONDS = 15

    private val localTestLock = Any()
    private var pendingLocalTest: ScheduledFuture<*>? = null
    private val localTestScheduler =
        Executors.newSingleThreadScheduledExecutor { runnable ->
            Thread(runnable, "weiban-shell-local-test").apply { isDaemon = true }
        }

    fun permitted(context: Context): Boolean =
        NotificationManagerCompat.from(context).areNotificationsEnabled() &&
            (
                Build.VERSION.SDK_INT < 33 ||
                    ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
            )

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CHANNEL_SOUND) == null) {
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_SOUND,
                    "新消息通知",
                    NotificationManager.IMPORTANCE_HIGH,
                ).apply {
                    description = "微伴新消息提醒，支持提示音、横幅与锁屏显示"
                    enableVibration(true)
                    lockscreenVisibility = Notification.VISIBILITY_PRIVATE
                    setShowBadge(true)
                },
            )
        }
        if (manager.getNotificationChannel(CHANNEL_QUIET) == null) {
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_QUIET,
                    "静音消息通知",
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

    fun schedule(context: Context) {
        ensureChannels(context)
        val constraints = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            PERIODIC,
            ExistingPeriodicWorkPolicy.UPDATE,
            PeriodicWorkRequestBuilder<ShellNoticeWorker>(15, TimeUnit.MINUTES).setConstraints(constraints).addTag(TAG).build(),
        )
        checkSoon(context)
    }

    fun checkSoon(
        context: Context,
        delaySeconds: Long = 0,
    ) {
        WorkManager.getInstance(context).enqueueUniqueWork(
            ONCE,
            ExistingWorkPolicy.KEEP,
            OneTimeWorkRequestBuilder<ShellNoticeWorker>()
                .setInitialDelay(
                    delaySeconds,
                    TimeUnit.SECONDS,
                ).setConstraints(
                    Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
                ).setBackoffCriteria(BackoffPolicy.LINEAR, 20, TimeUnit.SECONDS)
                .addTag(TAG)
                .build(),
        )
    }

    fun stop(context: Context) {
        cancelLocalTest(context)
        WorkManager.getInstance(context).cancelAllWorkByTag(TAG)
        NotificationManagerCompat.from(context).cancelAll()
    }

    fun owned(
        item: NotificationEnvelope,
        state: ShellNoticeState,
        now: Long,
    ): Boolean =
        runCatching {
            val sent = OffsetDateTime.parse(item.sentAt).toInstant().toEpochMilli()
            state.enabled && item.recipientUserId == state.auth.user.userId && item.recipientSessionId == state.auth.session.sessionId &&
                sent <= now + 60000 &&
                now - sent <= 600000 &&
                item.kind != "admin_alert" && route(item.deepLink, item.conversationId) != null
        }.getOrDefault(false)

    fun route(
        path: String,
        conversationId: String? = null,
    ): String? {
        val fixed = path in setOf("/chat", "/wallet", "/models", "/services", "/moments")
        val match =
            Regex("^/(chat|moments/posts|play/letters|imports|support/tickets|calls|role-requests)/([0-9a-fA-F-]{36})$")
                .matchEntire(path)
        return when {
            fixed -> path
            match != null -> {
                val id = match.groupValues[2]
                val valid =
                    runCatching {
                        java.util.UUID
                            .fromString(id)
                            .toString()
                            .equals(id, true)
                    }.getOrDefault(false)
                val matchingConversation = match.groupValues[1] != "chat" || conversationId == null || conversationId == id
                path.takeIf { valid && matchingConversation }
            }
            else -> null
        }
    }

    private fun publicVersion(
        context: Context,
        channel: String,
        title: String = "微伴",
        body: String = "你收到一条新消息",
    ): Notification =
        NotificationCompat
            .Builder(context, channel)
            .setSmallIcon(R.drawable.shell_notice)
            .setContentTitle(title)
            .setContentText(body)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .build()

    @Suppress("MissingPermission")
    fun show(
        context: Context,
        item: NotificationEnvelope,
        state: ShellNoticeState,
    ) {
        check(permitted(context))
        ensureChannels(context)
        val manager = context.getSystemService(NotificationManager::class.java)
        val channel = if (item.sound) CHANNEL_SOUND else CHANNEL_QUIET
        val intent =
            Intent(
                context,
                ShellActivity::class.java,
            ).addFlags(
                Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP,
            ).putExtra("noticeOwner", state.owner)
                .putExtra("noticeRoute", item.deepLink)
        val pending =
            PendingIntent.getActivity(
                context,
                item.collapseKey.hashCode(),
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        val notice =
            NotificationCompat
                .Builder(
                    context,
                    channel,
                ).setSmallIcon(
                    R.drawable.shell_notice,
                ).setContentTitle(
                    item.title,
                ).setContentText(
                    item.body,
                ).setStyle(
                    NotificationCompat.BigTextStyle().bigText(item.body),
                ).setCategory(
                    NotificationCompat.CATEGORY_MESSAGE,
                ).setPriority(
                    if (item.sound) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_LOW,
                ).setDefaults(
                    if (item.sound) NotificationCompat.DEFAULT_ALL else 0,
                ).setContentIntent(
                    pending,
                ).setAutoCancel(
                    true,
                ).setOnlyAlertOnce(true)
                .setSilent(!item.sound)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(publicVersion(context, channel))
                .setNumber(item.count.coerceAtMost(Int.MAX_VALUE.toLong()).toInt())
                .build()
        manager.notify(item.collapseKey, 1, notice)
    }

    @Suppress("MissingPermission")
    private fun postLocalTest(
        context: Context,
        withSound: Boolean,
    ): Boolean {
        if (!permitted(context)) return false
        ensureChannels(context)
        val manager = context.getSystemService(NotificationManager::class.java)
        val channel = if (withSound) CHANNEL_SOUND else CHANNEL_QUIET
        val body =
            if (withSound) {
                "本机模拟提醒（非服务器推送）。若锁屏与通知栏可见且有提示音，说明系统已放行提醒。"
            } else {
                "本机静音模拟提醒（非服务器推送）。若锁屏与通知栏可见，说明系统已放行显示。"
            }
        val intent =
            Intent(context, ShellActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val pending =
            PendingIntent.getActivity(
                context,
                LOCAL_TEST_ID,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        val notice =
            NotificationCompat
                .Builder(context, channel)
                .setSmallIcon(R.drawable.shell_notice)
                .setContentTitle("微伴本机测试通知")
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setPriority(if (withSound) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_LOW)
                .setDefaults(if (withSound) NotificationCompat.DEFAULT_ALL else 0)
                .setContentIntent(pending)
                .setAutoCancel(true)
                .setOnlyAlertOnce(false)
                .setSilent(!withSound)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(
                    publicVersion(
                        context,
                        channel,
                        title = "微伴本机测试通知",
                        body = "锁屏已收到本机模拟提醒（非服务器推送）",
                    ),
                ).build()
        manager.notify(LOCAL_TEST_TAG, LOCAL_TEST_ID, notice)
        return true
    }

    fun scheduleLocalTest(
        context: Context,
        delaySeconds: Int = 0,
        withSound: Boolean = true,
        onPosted: ((Boolean) -> Unit)? = null,
    ): Int? {
        val appContext = context.applicationContext
        if (!permitted(appContext)) return null
        ensureChannels(appContext)
        val clamped = delaySeconds.coerceIn(0, MAX_LOCAL_TEST_DELAY_SECONDS)
        synchronized(localTestLock) {
            pendingLocalTest?.cancel(false)
            pendingLocalTest = null
            if (clamped == 0) {
                val posted = postLocalTest(appContext, withSound)
                onPosted?.invoke(posted)
            } else {
                pendingLocalTest =
                    localTestScheduler.schedule(
                        {
                            val posted = runCatching { postLocalTest(appContext, withSound) }.getOrDefault(false)
                            onPosted?.invoke(posted)
                        },
                        clamped.toLong(),
                        TimeUnit.SECONDS,
                    )
            }
        }
        return clamped
    }

    fun cancelLocalTest(context: Context) {
        synchronized(localTestLock) {
            pendingLocalTest?.cancel(false)
            pendingLocalTest = null
        }
        context.getSystemService(NotificationManager::class.java).cancel(LOCAL_TEST_TAG, LOCAL_TEST_ID)
    }
}

/** The OS may postpone this work in battery saving or force-stop; no persistent foreground service. */
class ShellNoticeWorker(
    context: Context,
    parameters: WorkerParameters,
) : Worker(context, parameters) {
    override fun doWork(): Result =
        ShellNoticeDelivery(applicationContext, ShellNoticeStore(applicationContext), ShellNoticeHttp()).run(runAttemptCount) {
            isStopped
        }
}

private class NoticeOwnerChanged : Exception()

internal class ShellNoticeDelivery(
    private val applicationContext: Context,
    private val store: ShellNoticeStore,
    private val http: ShellNoticeHttp,
) {
    fun run(
        attempt: Int = 0,
        stopped: () -> Boolean = { false },
    ): Result {
        val state =
            runCatching { store.read() }.getOrNull()?.takeIf {
                it.enabled && ShellNotices.permitted(applicationContext)
            } ?: return Result.success()
        return try {
            val items = http.poll(state)
            val acknowledged = items.filter { publish(it, state, stopped) }.map { it.notificationId }
            if (acknowledged.isNotEmpty()) http.acknowledge(state, acknowledged)
            if (items.isEmpty() && attempt < 3) Result.retry() else Result.success()
        } catch (
            _: NoticeOwnerChanged,
        ) {
            Result.success()
        } catch (error: NoticeHttpFailure) {
            httpFailure(state, error.status)
        } catch (_: Exception) {
            Result.retry()
        }
    }

    private fun publish(
        item: NotificationEnvelope,
        expected: ShellNoticeState,
        stopped: () -> Boolean,
    ): Boolean =
        synchronized(ShellNoticeStore.lock) {
            val current = store.read()?.takeIf { it.owner == expected.owner && it.enabled } ?: throw NoticeOwnerChanged()
            if (stopped() || !ShellNotices.permitted(applicationContext)) throw NoticeOwnerChanged()
            val allowed = ShellNotices.owned(item, current, System.currentTimeMillis())
            if (allowed && item.notificationId !in current.seen) {
                ShellNotices.show(applicationContext, item, current)
                store.write(current.copy(seen = (current.seen + item.notificationId).takeLast(128)))
            }
            // The authenticated server validates the rolling session expiry. A rejected/unsupported
            // notice for this owner is consumed too, so it cannot block the next batch forever.
            item.recipientUserId == current.auth.user.userId && item.recipientSessionId == current.auth.session.sessionId
        }

    private fun httpFailure(
        expected: ShellNoticeState,
        status: Int,
    ): Result =
        if (status in setOf(401, 403, 404)) {
            synchronized(ShellNoticeStore.lock) {
                if (store.read()?.owner == expected.owner) {
                    store.clear()
                    ShellNotices.stop(applicationContext)
                }
            }
            Result.success()
        } else {
            Result.retry()
        }
}
