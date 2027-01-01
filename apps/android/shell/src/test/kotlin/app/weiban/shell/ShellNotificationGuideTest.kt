package app.weiban.shell

import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.IntentFilter
import android.content.pm.ActivityInfo
import android.content.pm.ApplicationInfo
import android.provider.Settings
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [31])
class ShellNotificationGuideTest {
    private lateinit var context: Context

    @Before fun setup() {
        context = RuntimeEnvironment.getApplication()
    }

    @Test fun detectsMajorAndroidBrandsIncludingSubBrands() {
        assertEquals(DeviceBrand.XIAOMI, ShellNotificationGuide.detectBrand("Xiaomi", "Redmi"))
        assertEquals(DeviceBrand.XIAOMI, ShellNotificationGuide.detectBrand("Xiaomi", "POCO"))
        assertEquals(DeviceBrand.HONOR, ShellNotificationGuide.detectBrand("HUAWEI", "HONOR"))
        assertEquals(DeviceBrand.HUAWEI, ShellNotificationGuide.detectBrand("HUAWEI", "HUAWEI"))
        assertEquals(DeviceBrand.OPPO, ShellNotificationGuide.detectBrand("OnePlus", "OnePlus"))
        assertEquals(DeviceBrand.OPPO, ShellNotificationGuide.detectBrand("realme", "realme"))
        assertEquals(DeviceBrand.VIVO, ShellNotificationGuide.detectBrand("vivo", "iQOO"))
        assertEquals(DeviceBrand.SAMSUNG, ShellNotificationGuide.detectBrand("samsung", "samsung"))
        assertEquals(DeviceBrand.MEIZU, ShellNotificationGuide.detectBrand("Meizu", "Meizu"))
        assertEquals(DeviceBrand.GENERIC, ShellNotificationGuide.detectBrand("Google", "google"))
    }

    @Test fun providesAllFourGuidanceStepsForEveryBrand() {
        val expectedKeys = listOf("autostart", "battery", "sound", "lockscreen")
        for (brand in DeviceBrand.entries) {
            val steps = ShellNotificationGuide.guideFor(brand)
            assertEquals(expectedKeys, steps.map { it.key })
            assertTrue(steps.all { it.title.isNotBlank() && it.steps.length > 10 })
        }
    }

    @Test fun inspectCreatesChannelsAndReportsChannelBlockOrHiddenLockscreenState() {
        val initial = ShellNotificationGuide.inspect(context)
        assertTrue(initial.notificationsPermitted)
        assertFalse(initial.channelBlocked)
        assertFalse(initial.channelLockscreenHidden)
        val json = initial.toJson()
        assertEquals(initial.brand.key, json.getString("brandKey"))
        assertEquals(4, json.getJSONArray("guide").length())

        val manager = context.getSystemService(NotificationManager::class.java)
        manager.getNotificationChannel(ShellNotices.CHANNEL_SOUND)!!.apply {
            importance = NotificationManager.IMPORTANCE_NONE
            setSound(null, null)
            lockscreenVisibility = Notification.VISIBILITY_SECRET
        }
        val blocked = ShellNotificationGuide.inspect(context)
        assertTrue(blocked.channelBlocked)
        assertFalse(blocked.channelSoundEnabled)
        assertTrue(blocked.channelLockscreenHidden)
    }

    @Test fun resolveSettingsIntentFallsBackSafelyWhenTargetIsMissingOrUnexported() {
        val fallback =
            ShellNotificationGuide.resolveSettingsIntent(
                context,
                ShellNotificationGuide.SettingsTarget.AUTOSTART,
                DeviceBrand.XIAOMI,
            )
        assertEquals(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, fallback.action)
        assertEquals("package:${context.packageName}", fallback.dataString)

        val shadowPm = shadowOf(context.packageManager)
        val component = ComponentName("com.android.settings", "com.android.settings.ChannelSettings")
        val exportedActivity =
            ActivityInfo().apply {
                packageName = component.packageName
                name = component.className
                exported = true
                applicationInfo = ApplicationInfo().apply { packageName = component.packageName }
            }
        shadowPm.addOrUpdateActivity(exportedActivity)
        shadowPm.addIntentFilterForActivity(
            component,
            IntentFilter(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS),
        )
        val channelIntent =
            ShellNotificationGuide.resolveSettingsIntent(
                context,
                ShellNotificationGuide.SettingsTarget.CHANNEL,
                DeviceBrand.GENERIC,
            )
        assertEquals(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS, channelIntent.action)
        assertEquals(ShellNotices.CHANNEL_SOUND, channelIntent.getStringExtra(Settings.EXTRA_CHANNEL_ID))
    }
}
