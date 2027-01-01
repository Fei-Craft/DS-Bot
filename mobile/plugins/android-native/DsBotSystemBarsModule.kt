package io.github.fei2411.dsbot.system

import android.os.Build
import android.view.Window
import androidx.core.view.WindowCompat
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.interfaces.ExtraWindowEventListener
import java.util.Collections
import java.util.WeakHashMap

/**
 * Updates Android navigation bar button contrast across the Activity window and
 * any React Native Modal Dialog windows when the user overrides the in-app
 * theme independently of the system light/dark setting.
 */
class DsBotSystemBarsModule(reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext),
  LifecycleEventListener,
  ExtraWindowEventListener {
  companion object {
    const val NAME = "DsBotSystemBars"
  }

  @Volatile
  private var lastLightBar: Boolean? = null

  private val extraWindows: MutableSet<Window> =
    Collections.newSetFromMap(WeakHashMap())

  init {
    reactContext.addLifecycleEventListener(this)
    reactContext.addExtraWindowEventListener(this)
  }

  override fun getName(): String = NAME

  override fun invalidate() {
    reactApplicationContext.removeLifecycleEventListener(this)
    reactApplicationContext.removeExtraWindowEventListener(this)
    synchronized(extraWindows) {
      extraWindows.clear()
    }
    super.invalidate()
  }

  override fun onHostResume() {
    lastLightBar?.let { applyNavigationBarStyle(it) }
  }

  override fun onHostPause() {}

  override fun onHostDestroy() {}

  override fun onExtraWindowCreate(window: Window) {
    synchronized(extraWindows) {
      extraWindows.add(window)
    }
    lastLightBar?.let { applyToWindow(window, it) }
  }

  override fun onExtraWindowDestroy(window: Window) {
    synchronized(extraWindows) {
      extraWindows.remove(window)
    }
  }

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
      activity.window?.let { applyToWindow(it, lightBar) }
      val windows = synchronized(extraWindows) { extraWindows.toList() }
      windows.forEach { applyToWindow(it, lightBar) }
    }
  }

  private fun applyToWindow(window: Window, lightBar: Boolean) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isNavigationBarContrastEnforced = false
    }
    WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightNavigationBars = lightBar
  }
}
