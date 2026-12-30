package app.weiban.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PreviewPolicyTest {
    @Test
    fun appAndPortalAreIsolated() {
        val preview = BuildConfig.DEBUG && BuildConfig.PREVIEW_SITE
        val portal = "https://test.weiban.online/"
        val normal = "https://app.weiban.online/"
        assertEquals(if (preview) portal else normal, ShellPolicy.START_URL)
        assertEquals(preview, ShellPolicy.trusted(portal))
        assertEquals(!preview, ShellPolicy.trusted(normal))
        assertEquals(preview, ShellPolicy.entrance(portal, 401))
        assertFalse(ShellPolicy.entrance(normal, 401))
        assertFalse(ShellPolicy.entrance(portal, 403))
        assertFalse(ShellPolicy.entrance("https://test.weiban.online.example/", 401))
        assertFalse(ShellPolicy.entrance("https://other@test.weiban.online/", 401))
        assertFalse(ShellPolicy.trusted("http://test.weiban.online/"))
        assertFalse(ShellPolicy.trusted("https://test.weiban.online:8443/"))
        assertTrue(ShellPolicy.trusted(ShellPolicy.START_URL + "settings/security"))
        if (preview) {
            assertTrue(BuildConfig.APPLICATION_ID.endsWith(".preview"))
            assertFalse(ShellPolicy.appUpdate(normal + "download-assets/weiban-3.apk"))
        }
    }
}
