package app.weiban.shell

import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [31])
class ShellInsetsTest {
    @Test
    fun onlyMomentsOwnsTheTopInsetAndProfileRestoresTheWhiteStatusBar() {
        val controller = Robolectric.buildActivity(ShellActivity::class.java).setup()
        try {
            val activity = controller.get()
            val root = activity.findViewById<ViewGroup>(android.R.id.content).getChildAt(0)
            val barController = WindowCompat.getInsetsController(activity.window, root)
            val insets =
                WindowInsetsCompat
                    .Builder()
                    .setInsets(WindowInsetsCompat.Type.systemBars(), Insets.of(3, 32, 4, 17))
                    .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, 280))
                    .build()
            ViewCompat.dispatchApplyWindowInsets(root, insets)
            activity.applySystemTheme(false, "moments", false)
            assertEquals(0, root.paddingTop)
            assertEquals(3, root.paddingLeft)
            assertEquals(4, root.paddingRight)
            assertEquals(280, root.paddingBottom)
            assertEquals(false, barController.isAppearanceLightStatusBars)
            activity.applySystemTheme(false, "moments", true)
            assertEquals(0, root.paddingTop)
            assertEquals(true, barController.isAppearanceLightStatusBars)
            activity.applySystemTheme(true, "moments")
            assertEquals(false, barController.isAppearanceLightStatusBars)
            activity.applySystemTheme(false, "white")
            assertEquals(32, root.paddingTop)
            assertEquals(Color.WHITE, (root.background as ColorDrawable).color)
            assertEquals(true, barController.isAppearanceLightStatusBars)
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test
    fun nativePaddingIsAppliedOnceAndWebContentReceivesZeroesAfterKeyboardChanges() {
        val controller = Robolectric.buildActivity(ShellActivity::class.java).setup()
        try {
            val root = controller.get().findViewById<ViewGroup>(android.R.id.content).getChildAt(0)
            val bars = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            for (keyboard in listOf(0, 320, 0)) {
                val insets =
                    WindowInsetsCompat
                        .Builder()
                        .setInsets(bars, Insets.of(0, 32, 0, 24))
                        .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, keyboard))
                        .build()
                val forwarded = ViewCompat.dispatchApplyWindowInsets(root, insets)
                assertEquals(32, root.paddingTop)
                assertEquals(maxOf(24, keyboard), root.paddingBottom)
                assertEquals(Insets.NONE, forwarded.getInsets(bars or WindowInsetsCompat.Type.ime()))
            }
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test
    fun coldStartUsesBrandGreenBootSurfaceAndErrorPanelAdaptsToDarkMode() {
        val controller = Robolectric.buildActivity(ShellActivity::class.java).setup()
        try {
            val activity = controller.get()
            val root = activity.findViewById<ViewGroup>(android.R.id.content).getChildAt(0) as ViewGroup
            val barController = WindowCompat.getInsetsController(activity.window, root)
            assertEquals(0xff07c160.toInt(), (root.background as ColorDrawable).color)
            assertEquals(false, barController.isAppearanceLightStatusBars)
            val errorPanel = (0 until root.childCount).map { root.getChildAt(it) }.filterIsInstance<LinearLayout>().single()
            val explanation = (0 until errorPanel.childCount).map { errorPanel.getChildAt(it) }.filterIsInstance<TextView>().first()

            val lightConfig =
                Configuration(activity.resources.configuration).apply {
                    uiMode = (uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or Configuration.UI_MODE_NIGHT_NO
                }
            activity.onConfigurationChanged(lightConfig)
            assertEquals(0xffededed.toInt(), (errorPanel.background as ColorDrawable).color)
            assertEquals(0xff191919.toInt(), explanation.currentTextColor)

            val darkConfig =
                Configuration(activity.resources.configuration).apply {
                    uiMode = (uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or Configuration.UI_MODE_NIGHT_YES
                }
            activity.onConfigurationChanged(darkConfig)
            assertEquals(0xff111111.toInt(), (errorPanel.background as ColorDrawable).color)
            assertEquals(0xffe6e6e6.toInt(), explanation.currentTextColor)
        } finally {
            controller.pause().stop().destroy()
        }
    }
}
