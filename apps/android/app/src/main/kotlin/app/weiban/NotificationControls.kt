package app.weiban

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.*
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import app.weiban.data.DeviceNotificationControls
import app.weiban.data.NotificationGuideItem
import app.weiban.data.OwnerRecord
import app.weiban.platform.AndroidNotificationGuide
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

private class NotificationControlState(
    private val runtime: WeibanApplication,
    private val owner: OwnerRecord,
    private val scope: CoroutineScope,
) {
    var enabled by mutableStateOf(false)
    var busy by mutableStateOf(false)
    var status by mutableStateOf("正在读取通知状态")
    var brandLabel by mutableStateOf<String?>(null)
    var diagnosticsSummary by mutableStateOf<String?>(null)
    var guideItems by mutableStateOf<List<NotificationGuideItem>>(emptyList())
    var testNoticeStatus by mutableStateOf<String?>(null)
    val available get() = runtime.push.available

    fun owned(): Boolean {
        val auth = runtime.repository.auth.value
        return auth?.user?.userId == owner.userId && auth.session.sessionId == owner.sessionId
    }

    private suspend fun refresh() {
        if (!owned()) return
        val diag = AndroidNotificationGuide.inspect(runtime, runtime.push.permitted())
        brandLabel = diag.brand.label
        diagnosticsSummary = diag.summary()
        guideItems = diag.guide
        enabled = runtime.repository.notifications.enabled(owner)
        status =
            when {
                !available -> "此设备暂不支持消息通知"
                !diag.notificationsPermitted -> "系统通知未开启"
                !enabled -> "未开启"
                runtime.repository.notifications.deviceId(owner) == null -> "正在连接通知通道"
                else -> "已开启"
            }
    }

    @Suppress("TooGenericExceptionCaught") // Show transport errors only for the captured session.
    fun perform(work: suspend () -> Unit = {}) {
        if (!owned() || busy) return
        busy = true
        scope.launch {
            try {
                work()
                refresh()
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                if (owned()) status = "暂时无法完成，请重试"
            } finally {
                if (owned()) busy = false
            }
        }
    }

    fun enable(requestPermission: () -> Unit) {
        if (!available || !owned() || busy) return
        if (needsPostNotificationsPermission()) {
            requestPermission()
        } else {
            allowed()
        }
    }

    fun triggerLocalTest(
        delaySeconds: Int,
        requestPermission: () -> Unit,
    ) {
        if (!owned()) return
        if (needsPostNotificationsPermission()) {
            requestPermission()
        } else {
            runLocalTest(delaySeconds)
        }
    }

    fun runLocalTest(delaySeconds: Int) {
        val scheduled = runtime.push.scheduleLocalTest(delaySeconds = delaySeconds, withSound = true)
        testNoticeStatus =
            when (scheduled) {
                null -> "系统通知未开启，请先在系统通知设置中允许微伴发送通知"
                0 -> "已发送本机模拟通知（非服务器推送），请查看顶部横幅与提示音"
                else -> "已预约 $scheduled 秒后发送本机模拟通知，请现在按电源键锁屏观察显示与提示音"
            }
        perform()
    }

    fun openSettings(target: AndroidNotificationGuide.SettingsTarget) {
        AndroidNotificationGuide.openSettings(runtime, target)
    }

    fun allowed() = perform { runtime.push.enable(owner) }

    fun disable() = perform { runtime.push.disable(owner) }

    private fun needsPostNotificationsPermission(): Boolean =
        Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(runtime, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
}

private enum class PendingPermissionAction {
    ENABLE,
    TEST_NOW,
    TEST_DELAYED,
}

@Composable internal fun notificationControls(
    runtime: WeibanApplication,
    owner: OwnerRecord,
): DeviceNotificationControls {
    val scope = rememberCoroutineScope()
    val actions = remember(runtime, owner) { NotificationControlState(runtime, owner, scope) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var requested by remember(owner) { mutableStateOf<Pair<OwnerRecord, PendingPermissionAction>?>(null) }
    val permission =
        rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
            val captured = requested
            requested = null
            if (captured != null && captured.first == owner && actions.owned()) {
                when {
                    !allowed && captured.second == PendingPermissionAction.ENABLE -> actions.status = "系统通知未开启"
                    !allowed -> actions.testNoticeStatus = "系统通知未开启，请先允许通知权限后再测试"
                    captured.second == PendingPermissionAction.ENABLE -> actions.allowed()
                    captured.second == PendingPermissionAction.TEST_NOW -> actions.runLocalTest(0)
                    captured.second == PendingPermissionAction.TEST_DELAYED -> actions.runLocalTest(5)
                }
            }
        }
    LaunchedEffect(actions) { actions.perform() }
    DisposableEffect(lifecycle, actions) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_RESUME) actions.perform() }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    return DeviceNotificationControls(
        status = actions.status,
        available = actions.available,
        enabled = actions.enabled,
        busy = actions.busy,
        enable = {
            actions.enable {
                requested = owner to PendingPermissionAction.ENABLE
                permission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        },
        disable = actions::disable,
        systemSettings = { actions.openSettings(AndroidNotificationGuide.SettingsTarget.APP) },
        brandLabel = actions.brandLabel,
        diagnosticsSummary = actions.diagnosticsSummary,
        guideItems = actions.guideItems,
        channelSettings = { actions.openSettings(AndroidNotificationGuide.SettingsTarget.CHANNEL) },
        batterySettings = { actions.openSettings(AndroidNotificationGuide.SettingsTarget.BATTERY) },
        autoStartSettings = { actions.openSettings(AndroidNotificationGuide.SettingsTarget.AUTOSTART) },
        sendLocalTestNow = {
            actions.triggerLocalTest(0) {
                requested = owner to PendingPermissionAction.TEST_NOW
                permission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        },
        sendLocalTestDelayed = {
            actions.triggerLocalTest(5) {
                requested = owner to PendingPermissionAction.TEST_DELAYED
                permission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        },
        testNoticeStatus = actions.testNoticeStatus,
    )
}
