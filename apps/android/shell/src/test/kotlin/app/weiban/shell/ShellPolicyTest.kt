package app.weiban.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShellPolicyTest {
    @Test
    fun onlyTheCurrentBuildHttpsOriginIsTrusted() {
        val preview = BuildConfig.DEBUG && BuildConfig.PREVIEW_SITE
        val host = if (preview) "test.weiban.online" else "app.weiban.online"
        val otherHost = if (preview) "app.weiban.online" else "test.weiban.online"
        assertFalse(ShellPolicy.trusted("https://$otherHost/chat/123"))
        assertFalse(ShellPolicy.trusted("https://$otherHost:443/"))
        assertTrue(ShellPolicy.trusted("https://$host/chat/123?from=list#end"))
        assertTrue(ShellPolicy.trusted("https://$host:443/"))
        for (url in listOf(
            "http://$host/",
            "https://$host:444/",
            "https://$host.evil.example/",
            "https://$host@evil.example/",
            "https://evil.example@$host/",
            "https://admin.weiban.online/",
            "file:///data/data/com.weiban.webshell/",
            "content://provider/private",
            "javascript:alert(1)",
            "https://$host\\@evil.example/",
            "https://$host/\nother",
            "//$host/",
        )) {
            assertFalse(url, ShellPolicy.trusted(url))
        }
        assertFalse(ShellPolicy.trusted(null))
    }

    @Test
    fun externalNavigationCannotDispatchArbitraryAndroidIntentsOrCredentials() {
        assertTrue(ShellPolicy.external("https://example.com/help?q=1"))
        for (url in listOf(
            "intent://example/#Intent;end",
            "file:///sdcard/a",
            "https://name:secret@example.com/",
            "data:text/html,hello",
        )) {
            assertFalse(ShellPolicy.external(url))
        }
    }

    @Test
    fun imageNamesCannotEscapeTheChosenDestinationOrMasqueradeAsApps() {
        assertEquals("______payload.jpg", ShellPolicy.fileName("../../payload.apk", "image/jpeg"))
        assertEquals("微伴分享.png", ShellPolicy.fileName("微伴分享.exe", "image/png"))
        assertTrue(ShellPolicy.fileName("a".repeat(200), "image/webp").length <= 85)
        assertEquals("weiban.gif", ShellPolicy.fileName("", "image/gif"))
    }
}
