package app.weiban.designsystem

import androidx.compose.ui.graphics.toArgb
import app.weiban.designsystem.tokens.WbColorSets
import app.weiban.designsystem.tokens.WbSupportPalette
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class AvatarDefaultsTest {
    private val samples =
        Json
            .parseToJsonElement(
                javaClass.getResourceAsStream("/avatars.json")!!.bufferedReader().use {
                    it.readText()
                },
            ).jsonObject

    @Test fun namesAndUnsignedHashMatchTheWebSharedSamples() {
        for (sample in samples.getValue("names").jsonArray) {
            val row = sample.jsonObject
            assertEquals(
                row.getValue("text").jsonPrimitive.content,
                AvatarDefaults.letters(row.getValue("name").jsonPrimitive.content, row.getValue("override").jsonPrimitive.contentOrNull),
            )
            assertEquals(
                row.getValue("paletteIndex").jsonPrimitive.int,
                AvatarDefaults.paletteIndex(row.getValue("characterId").jsonPrimitive.content),
            )
        }
    }

    @Test fun suppliedColorContrastMatchesWebAndRejectsMalformedColor() {
        for (sample in samples.getValue("colors").jsonArray) {
            val row = sample.jsonObject
            assertEquals(
                row.getValue("foreground").jsonPrimitive.content,
                AvatarDefaults.foreground(row.getValue("background").jsonPrimitive.content),
            )
        }
        assertTrue(runCatching { AvatarDefaults.foreground("red") }.isFailure)
    }

    @Test fun generatedNumberedPaletteStartsAtSupport01AndEndsAtSupport12() {
        assertEquals(12, WbSupportPalette.all.size)
        assertEquals(
            0xFFE8608C.toInt(),
            WbSupportPalette.all
                .first()
                .bg
                .toArgb(),
        )
        assertEquals(
            0xFF8E6A58.toInt(),
            WbSupportPalette.all
                .last()
                .bg
                .toArgb(),
        )
    }

    @Test fun generatedUserColorsUseTheApprovedNeutralForEachMode() {
        val expected =
            listOf(
                Triple(WbColorSets.GreenLight, 0xFFDCDCDC, 0xFF595959),
                Triple(WbColorSets.GreenDark, 0xFF2E2E30, 0xFFBBBBBB),
            )
        for ((colors, background, foreground) in expected) {
            assertEquals(background.toInt(), colors.bgUserAvatar.toArgb())
            assertEquals(foreground.toInt(), colors.textUserAvatar.toArgb())
        }
    }
}
