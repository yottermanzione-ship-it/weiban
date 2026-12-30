package app.weiban.shell

import android.app.Activity
import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject

internal enum class DeviceBrand(
    val key: String,
    val label: String,
) {
    XIAOMI("xiaomi", "小米 / 红米（MIUI / HyperOS）"),
    HUAWEI("huawei", "华为（HarmonyOS / EMUI）"),
    HONOR("honor", "荣耀（MagicOS）"),
    OPPO("oppo", "OPPO / 一加 / 真我（ColorOS）"),
    VIVO("vivo", "vivo / iQOO（OriginOS / FuntouchOS）"),
    SAMSUNG("samsung", "三星（One UI）"),
    MEIZU("meizu", "魅族（Flyme）"),
    GENERIC("generic", "其他安卓机型"),
}

internal data class NotificationGuideStep(
    val key: String,
    val title: String,
    val steps: String,
)

internal data class ShellNotificationDiagnostics(
    val brand: DeviceBrand,
    val model: String,
    val sdkInt: Int,
    val notificationsPermitted: Boolean,
    val channelBlocked: Boolean,
    val channelSoundEnabled: Boolean,
    val channelLockscreenHidden: Boolean,
    val batteryOptimizationIgnored: Boolean?,
    val guide: List<NotificationGuideStep>,
) {
    fun toJson(): JSONObject =
        JSONObject()
            .put("brandKey", brand.key)
            .put("brandLabel", brand.label)
            .put("model", model)
            .put("sdkInt", sdkInt)
            .put("notificationsPermitted", notificationsPermitted)
            .put("channelBlocked", channelBlocked)
            .put("channelSoundEnabled", channelSoundEnabled)
            .put("channelLockscreenHidden", channelLockscreenHidden)
            .put("batteryOptimizationIgnored", batteryOptimizationIgnored ?: JSONObject.NULL)
            .put(
                "guide",
                JSONArray().apply {
                    guide.forEach { step ->
                        put(
                            JSONObject()
                                .put("key", step.key)
                                .put("title", step.title)
                                .put("steps", step.steps),
                        )
                    }
                },
            )
}

internal object ShellNotificationGuide {
    enum class SettingsTarget {
        APP,
        CHANNEL,
        BATTERY,
        AUTOSTART,
    }

    fun detectBrand(
        manufacturer: String = Build.MANUFACTURER.orEmpty(),
        brand: String = Build.BRAND.orEmpty(),
    ): DeviceBrand {
        val raw = "$brand $manufacturer".lowercase()
        return when {
            raw.contains("honor") -> DeviceBrand.HONOR
            listOf("xiaomi", "redmi", "poco", "blackshark").any { raw.contains(it) } -> DeviceBrand.XIAOMI
            raw.contains("huawei") -> DeviceBrand.HUAWEI
            listOf("oppo", "oneplus", "realme").any { raw.contains(it) } -> DeviceBrand.OPPO
            listOf("vivo", "iqoo").any { raw.contains(it) } -> DeviceBrand.VIVO
            raw.contains("samsung") -> DeviceBrand.SAMSUNG
            raw.contains("meizu") -> DeviceBrand.MEIZU
            else -> DeviceBrand.GENERIC
        }
    }

    fun guideFor(brand: DeviceBrand): List<NotificationGuideStep> =
        when (brand) {
            DeviceBrand.XIAOMI ->
                steps(
                    autostart = "系统设置 › 应用设置 › 应用管理 › 微伴 › 开启「自启动」，并打开「其他权限 › 后台弹出界面」。",
                    battery = "微伴应用信息 › 省电策略 › 选择「无限制」，避免系统在锁屏后暂停后台补收。",
                    sound = "微伴通知管理 › 类别「新消息通知」› 开启允许通知与提示音，确认未开启勿扰且系统通知音量非静音。",
                    lockscreen = "微伴通知管理 › 开启「锁屏通知」与「悬浮通知」；再到系统「通知与控制中心 › 锁屏通知」确认未选不显示。",
                )
            DeviceBrand.HUAWEI ->
                steps(
                    autostart = "系统设置 › 应用和服务 › 应用启动管理 › 找到微伴，关闭「自动管理」，打开「允许自启动」「允许后台活动」。",
                    battery = "系统设置 › 电池 › 关闭省电模式；或在「应用和服务 › 权限管理 / 电池优化」中将微伴设为「不允许优化」。",
                    sound = "系统设置 › 通知和状态栏 › 微伴 › 「新消息通知」› 选择提示铃声，关闭静音通知并调高通知音量。",
                    lockscreen = "微伴通知设置 › 开启「锁屏通知」与「横幅」；在「通知和状态栏 › 锁屏通知」确认允许显示并可按需开启「通知亮屏提示」。",
                )
            DeviceBrand.HONOR ->
                steps(
                    autostart = "系统设置 › 应用 › 应用启动管理 › 关闭微伴「自动管理」，勾选「允许自启动」与「允许后台活动」。",
                    battery = "系统设置 › 电池 › 电池优化 / 耗电保护 › 将微伴设为「不允许优化」，并避免开启超级省电。",
                    sound = "系统设置 › 通知和状态栏 › 微伴 › 「新消息通知」› 开启响铃与震动，确认铃声音量未调至静音。",
                    lockscreen = "微伴通知设置 › 打开「锁屏通知」；并在系统「通知和状态栏 › 锁屏通知」确认未隐藏全部通知。",
                )
            DeviceBrand.OPPO ->
                steps(
                    autostart = "系统设置 › 应用 › 应用管理 › 微伴 › 耗电管理 › 打开「允许自启动」与「允许完全后台行为」。",
                    battery = "系统设置 › 电池 › 更多设置 › 耗电异常优化 › 将微伴设为「不优化」，省电模式下避免限制后台。",
                    sound = "微伴通知管理 › 「新消息通知」› 开启铃声与震动，检查系统「声音与振动」中的通知音量。",
                    lockscreen = "微伴通知管理 › 开启「锁屏通知」和「横幅通知」；到「通知与状态栏 › 锁屏」确认允许锁屏显示与来通知亮屏。",
                )
            DeviceBrand.VIVO ->
                steps(
                    autostart = "i 管家 › 应用管理 › 权限管理 › 自启动 › 开启微伴（或在系统设置 › 应用与权限 › 权限管理 › 自启动中开启）。",
                    battery = "系统设置 › 电池 › 后台耗电管理 › 找到微伴，选择「允许后台高耗电」。",
                    sound = "系统设置 › 通知与状态栏 › 应用通知管理 › 微伴 › 「新消息通知」› 开启提示音与震动，确认未静音。",
                    lockscreen = "微伴通知管理 › 开启「锁屏通知」与「悬浮通知」；在「通知与状态栏」确认开启「锁屏时显示通知」与「锁屏亮屏提醒」。",
                )
            DeviceBrand.SAMSUNG ->
                steps(
                    autostart = "系统设置 › 电池与设备维护 › 电池 › 后台使用限制 › 将微伴加入「永不休眠应用」。",
                    battery = "系统设置 › 应用程序 › 微伴 › 电池 › 选择「不受限制」。",
                    sound = "微伴通知 › 通知类别 › 「新消息通知」› 选择「提醒」并指定提示音，调高通知音量。",
                    lockscreen = "微伴通知 › 「新消息通知」› 锁定屏幕设为「显示内容」或「隐藏内容」（勿选不显示）；同时检查系统「锁定屏幕 › 通知」已开启。",
                )
            DeviceBrand.MEIZU ->
                steps(
                    autostart = "手机管家 › 权限管理 › 后台管理 › 微伴设为「允许后台运行」，并开启「允许自启动」。",
                    battery = "系统设置 › 电量管理 › 省电优化 › 将微伴加入不受省电限制的白名单。",
                    sound = "系统设置 › 通知和状态栏 › 应用通知管理 › 微伴 › 「新消息通知」› 开启声音和震动。",
                    lockscreen = "微伴通知管理 › 开启「锁屏通知」与「收到通知时亮屏」，避免被系统隐藏。",
                )
            DeviceBrand.GENERIC ->
                steps(
                    autostart = "系统设置 › 应用管理 › 微伴 › 权限 / 后台管理 › 允许应用自启动和后台运行。",
                    battery = "系统设置 › 应用管理 › 微伴 › 电池 › 选择「不受限制」或从电池优化名单中移除。",
                    sound = "系统设置 › 应用通知 › 微伴 › 「新消息通知」› 确认重要性不为静音、已选提示音，且手机通知音量开启。",
                    lockscreen = "系统设置 › 通知 › 锁屏通知设为允许显示，并在微伴「新消息通知」渠道内确认未隐藏锁屏通知。",
                )
        }

    fun inspect(context: Context): ShellNotificationDiagnostics {
        ShellNotices.ensureChannels(context)
        val brand = detectBrand()
        val permitted = ShellNotices.permitted(context)
        var channelBlocked = false
        var channelSoundEnabled = true
        var channelLockscreenHidden = false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel =
                context.getSystemService(NotificationManager::class.java).getNotificationChannel(ShellNotices.CHANNEL_SOUND)
            if (channel != null) {
                channelBlocked = channel.importance == NotificationManager.IMPORTANCE_NONE
                channelSoundEnabled = channel.importance >= NotificationManager.IMPORTANCE_DEFAULT && channel.sound != null
                channelLockscreenHidden = channel.lockscreenVisibility == Notification.VISIBILITY_SECRET
            }
        }
        val batteryIgnored =
            runCatching {
                context.getSystemService(PowerManager::class.java)?.isIgnoringBatteryOptimizations(context.packageName)
            }.getOrNull()
        return ShellNotificationDiagnostics(
            brand = brand,
            model = Build.MODEL.orEmpty(),
            sdkInt = Build.VERSION.SDK_INT,
            notificationsPermitted = permitted,
            channelBlocked = channelBlocked,
            channelSoundEnabled = channelSoundEnabled,
            channelLockscreenHidden = channelLockscreenHidden,
            batteryOptimizationIgnored = batteryIgnored,
            guide = guideFor(brand),
        )
    }

    fun resolveSettingsIntent(
        context: Context,
        target: SettingsTarget,
        brand: DeviceBrand = detectBrand(),
    ): Intent {
        val candidates =
            when (target) {
                SettingsTarget.APP -> listOfNotNull(appNotificationIntent(context))
                SettingsTarget.CHANNEL -> {
                    ShellNotices.ensureChannels(context)
                    listOfNotNull(channelNotificationIntent(context), appNotificationIntent(context))
                }
                SettingsTarget.BATTERY -> listOf(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                SettingsTarget.AUTOSTART -> autoStartCandidates(brand)
            }
        val matched = candidates.firstOrNull { resolveExported(context, it) }
        return matched ?: appDetailsIntent(context)
    }

    fun openSettings(
        context: Context,
        target: SettingsTarget,
    ): Boolean {
        val primary = resolveSettingsIntent(context, target)
        val fallback = appDetailsIntent(context)
        return launchSafely(context, primary) || launchSafely(context, fallback)
    }

    private fun steps(
        autostart: String,
        battery: String,
        sound: String,
        lockscreen: String,
    ): List<NotificationGuideStep> =
        listOf(
            NotificationGuideStep("autostart", "自启动", autostart),
            NotificationGuideStep("battery", "省电限制", battery),
            NotificationGuideStep("sound", "声音", sound),
            NotificationGuideStep("lockscreen", "锁屏通知", lockscreen),
        )

    private fun appNotificationIntent(context: Context): Intent? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
        } else {
            null
        }

    private fun channelNotificationIntent(context: Context): Intent? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                .putExtra(Settings.EXTRA_CHANNEL_ID, ShellNotices.CHANNEL_SOUND)
        } else {
            null
        }

    private fun appDetailsIntent(context: Context): Intent =
        Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", context.packageName, null),
        )

    private fun autoStartCandidates(brand: DeviceBrand): List<Intent> {
        val components =
            when (brand) {
                DeviceBrand.XIAOMI ->
                    listOf(
                        ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
                    )
                DeviceBrand.HUAWEI ->
                    listOf(
                        ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
                    )
                DeviceBrand.HONOR ->
                    listOf(
                        ComponentName("com.hihonor.systemmanager", "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
                        ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
                    )
                DeviceBrand.OPPO ->
                    listOf(
                        ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
                        ComponentName("com.oplus.battery", "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity"),
                    )
                DeviceBrand.VIVO ->
                    listOf(
                        ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager"),
                        ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
                    )
                DeviceBrand.MEIZU ->
                    listOf(
                        ComponentName("com.meizu.safe", "com.meizu.safe.permission.SmartBGActivity"),
                    )
                DeviceBrand.SAMSUNG, DeviceBrand.GENERIC -> emptyList()
            }
        return components.map { Intent().setComponent(it) }
    }

    private fun resolveExported(
        context: Context,
        intent: Intent,
    ): Boolean {
        val info = context.packageManager.resolveActivity(intent, 0) ?: return false
        return info.activityInfo?.exported == true
    }

    private fun launchSafely(
        context: Context,
        intent: Intent,
    ): Boolean =
        runCatching {
            val prepared = Intent(intent)
            if (context !is Activity) prepared.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(prepared)
            true
        }.getOrDefault(false)
}
