package io.github.fei2411.dsbot.system

import android.os.Build
import androidx.core.view.WindowCompat
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * Updates Android navigation bar button contrast when the user overrides the
 * in-app theme independently of the system light/dark setting.
 */
class DsBotSystemBarsModule(reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext),
  LifecycleEventListener {
  companion object {
    const val NAME = "DsBotSystemBars"
  }

  @Volatile
  private var lastLightBar: Boolean? = null

  init {
    reactContext.addLifecycleEventListener(this)
  }

  override fun getName(): String = NAME

  override fun invalidate() {
    reactApplicationContext.removeLifecycleEventListener(this)
    super.invalidate()
  }

  override fun onHostResume() {
    lastLightBar?.let { applyNavigationBarStyle(it) }
  }

  override fun onHostPause() {}

  override fun onHostDestroy() {}

  /**
   * @param lightBar true for a light navigation bar (dark icons),
   *   false for a dark navigation bar (light icons), matching
   *   WindowInsetsControllerCompat.isAppearanceLightNavigationBars.
   */
  @ReactMethod
  fun setNavigationBarStyle(lightBar: Boolean) {
    lastLightBar = lightBar
    applyNavigationBarStyle(lightBar)
  }

  private fun applyNavigationBarStyle(lightBar: Boolean) {
    val activity = reactApplicationContext.currentActivity ?: return
    activity.runOnUiThread {
      if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
      val window = activity.window ?: return@runOnUiThread
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        window.isNavigationBarContrastEnforced = false
      }
      WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightNavigationBars = lightBar
    }
  }
}
