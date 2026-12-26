package io.github.fei2411.dsbot.system

import android.os.Build
import androidx.core.view.WindowCompat
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * Updates Android navigation bar button contrast when the user overrides the
 * in-app theme independently of the system light/dark setting.
 */
class DsBotSystemBarsModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
  companion object {
    const val NAME = "DsBotSystemBars"
  }

  override fun getName(): String = NAME

  @ReactMethod
  fun setNavigationBarStyle(lightButtons: Boolean) {
    val activity = reactApplicationContext.currentActivity ?: return
    activity.runOnUiThread {
      val window = activity.window ?: return@runOnUiThread
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        window.isNavigationBarContrastEnforced = false
      }
      WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightNavigationBars = lightButtons
    }
  }
}
