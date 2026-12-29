package app.weiban.platform

import android.app.Notification
import android.app.NotificationManager
import android.provider.Settings
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [31], application = PushTestApplication::class)
class NotificationGuideTest {
    private lateinit var fixture: PushFixture

    @Before fun setup() {
        fixture = PushFixture()
    }

    @After fun close() {
        fixture.close()
    }

    @Test fun detectsMajorBrandsAndSuppliesFourGuidanceStepsEach() {
        assertEquals(DeviceBrand.XIAOMI, AndroidNotificationGuide.detectBrand("Xiaomi", "Redmi"))
        assertEquals(DeviceBrand.HONOR, AndroidNotificationGuide.detectBrand("HUAWEI", "HONOR"))
        assertEquals(DeviceBrand.HUAWEI, AndroidNotificationGuide.detectBrand("HUAWEI", "HUAWEI"))
        assertEquals(DeviceBrand.OPPO, AndroidNotificationGuide.detectBrand("OPPO", "realme"))
        assertEquals(DeviceBrand.VIVO, AndroidNotificationGuide.detectBrand("vivo", "vivo"))
        assertEquals(DeviceBrand.SAMSUNG, AndroidNotificationGuide.detectBrand("samsung", "samsung"))
        assertEquals(DeviceBrand.MEIZU, AndroidNotificationGuide.detectBrand("meizu", "meizu"))
        assertEquals(DeviceBrand.GENERIC, AndroidNotificationGuide.detectBrand("Generic", "AOSP"))

        val expectedKeys = listOf("autostart", "battery", "sound", "lockscreen")
        for (brand in DeviceBrand.entries) {
            val steps = AndroidNotificationGuide.guideFor(brand)
            assertEquals(expectedKeys, steps.map { it.key })
            assertTrue(steps.all { it.steps.length > 10 })
        }
    }

    @Test fun diagnosticsAndLocalTestWorkWithoutBackendAndRespectPermission() {
        with(fixture) {
            val diag = AndroidNotificationGuide.inspect(context, runtime.permitted())
            assertTrue(diag.notificationsPermitted)
            assertFalse(diag.channelBlocked)
            assertEquals(4, diag.guide.size)

            val soundChannel = manager.getNotificationChannel(NativeNotices.CHANNEL_SOUND)
            assertNotNull(soundChannel)
            assertEquals(NotificationManager.IMPORTANCE_HIGH, soundChannel.importance)
            assertEquals(Notification.VISIBILITY_PRIVATE, soundChannel.lockscreenVisibility)

            assertEquals(0, runtime.scheduleLocalTest(delaySeconds = 0, withSound = true))
            val active =
                manager.activeNotifications.single {
                    it.tag == NativeNotices.LOCAL_TEST_TAG && it.id == NativeNotices.LOCAL_TEST_ID
                }
            assertEquals(NativeNotices.CHANNEL_SOUND, active.notification.channelId)
            assertTrue(
                active.notification.extras
                    .getString(Notification.EXTRA_TEXT)
                    .orEmpty()
                    .contains("非服务器推送"),
            )
            assertNotNull(active.notification.publicVersion)
            assertEquals(0, server.requestCount)

            manager.getNotificationChannel(NativeNotices.CHANNEL_SOUND)!!.apply {
                importance = NotificationManager.IMPORTANCE_NONE
                setSound(null, null)
                lockscreenVisibility = Notification.VISIBILITY_SECRET
            }
            val updated = AndroidNotificationGuide.inspect(context, runtime.permitted())
            assertTrue(updated.channelBlocked)
            assertTrue(updated.channelLockscreenHidden)
            assertTrue(updated.summary().contains("消息渠道已关闭"))

            Shadows.shadowOf(manager).setNotificationsEnabled(false)
            assertNull(runtime.scheduleLocalTest(delaySeconds = 0, withSound = true))
        }
    }

    @Test fun settingsIntentFallsBackToAppDetailsWhenOemTargetUnavailable() {
        val fallback =
            AndroidNotificationGuide.resolveSettingsIntent(
                fixture.context,
                AndroidNotificationGuide.SettingsTarget.AUTOSTART,
                DeviceBrand.VIVO,
            )
        assertEquals(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, fallback.action)
    }
}
