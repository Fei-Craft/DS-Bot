package io.github.fei2411.dsbot.system

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.util.concurrent.atomic.AtomicInteger

/**
 * Lightweight ConnectivityManager bridge for fallback pre-filtering and reconnect wakeups.
 * Inspects only transport capabilities (Wi-Fi / Ethernet / Cellular / VPN) — never requests
 * location permissions or reads Wi-Fi SSIDs — and always unregisters its callback in
 * invalidate() so headless restarts cannot exhaust Android's per-UID callback quota.
 */
class DsBotNetworkModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
  companion object {
    const val NAME = "DsBotNetwork"
    const val EVENT_NETWORK_CHANGED = "DsBotNetworkChanged"
  }

  private val generation = AtomicInteger(0)
  private val lock = Any()
  private var registeredCallback: ConnectivityManager.NetworkCallback? = null
  private var listenerCount = 0
  private var lastStateKey: String? = null

  override fun getName(): String = NAME

  @ReactMethod
  fun getNetworkSnapshot(promise: Promise) {
    try {
      val cm = connectivityManager()
      if (cm == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
        promise.resolve(buildSnapshotMap(null, known = false, gen = generation.get()))
        return
      }
      val caps = cm.getNetworkCapabilities(cm.activeNetwork)
      promise.resolve(buildSnapshotMap(caps, known = true, gen = generation.get()))
    } catch (_: Exception) {
      promise.resolve(buildSnapshotMap(null, known = false, gen = generation.get()))
    }
  }

  @ReactMethod
  fun addListener(eventName: String) {
    if (eventName != EVENT_NETWORK_CHANGED) return
    synchronized(lock) {
      listenerCount += 1
      if (registeredCallback == null) {
        registerCallbackLocked()
      }
    }
  }

  @ReactMethod
  fun removeListeners(count: Int) {
    synchronized(lock) {
      listenerCount = (listenerCount - count).coerceAtLeast(0)
      if (listenerCount == 0) {
        unregisterCallbackLocked()
      }
    }
  }

  override fun invalidate() {
    synchronized(lock) {
      listenerCount = 0
      unregisterCallbackLocked()
    }
    super.invalidate()
  }

  private fun connectivityManager(): ConnectivityManager? =
    reactApplicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

  private data class SnapshotFields(
    val online: Boolean,
    val hasWifi: Boolean,
    val hasEthernet: Boolean,
    val hasCellular: Boolean,
    val hasVpn: Boolean,
    val metered: Boolean,
  )

  private fun extractSnapshotFields(caps: NetworkCapabilities?, known: Boolean): SnapshotFields {
    val hasWifi = caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
    val hasEthernet = caps?.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) == true
    val hasCellular = caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true
    val hasVpn = caps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
    val hasInternet = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
    // Require only NET_CAPABILITY_INTERNET or an active transport (not NET_CAPABILITY_VALIDATED)
    // so isolated LANs and networks blocking captive-portal probes stay dialable.
    val online = if (!known) true else (caps != null && (hasInternet || hasWifi || hasEthernet || hasCellular || hasVpn))
    val metered = caps != null && !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
    return SnapshotFields(
      online = online,
      hasWifi = hasWifi,
      hasEthernet = hasEthernet,
      hasCellular = hasCellular,
      hasVpn = hasVpn,
      metered = metered,
    )
  }

  private fun stateKeyFor(networkKey: String, fields: SnapshotFields): String =
    "$networkKey|${fields.online}|${fields.hasWifi}|${fields.hasEthernet}|${fields.hasCellular}|${fields.hasVpn}|${fields.metered}"

  private fun registerCallbackLocked() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
    val cm = connectivityManager() ?: return
    // Seed lastStateKey from the current default network before registering so Android's
    // immediate sticky onAvailable/onCapabilitiesChanged callback for the already-active
    // network does not fire a spurious DsBotNetworkChanged event and defeat retry backoffs.
    val initialActive = try {
      cm.activeNetwork
    } catch (_: Exception) {
      null
    }
    val initialCaps = if (initialActive != null) {
      try {
        cm.getNetworkCapabilities(initialActive)
      } catch (_: Exception) {
        null
      }
    } else {
      null
    }
    val initialKey = initialActive?.toString() ?: "lost"
    lastStateKey = stateKeyFor(initialKey, extractSnapshotFields(initialCaps, known = true))

    val callback = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        val caps = try {
          cm.getNetworkCapabilities(network)
        } catch (_: Exception) {
          null
        }
        emitIfChanged(this, network.toString(), caps)
      }

      override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
        emitIfChanged(this, network.toString(), networkCapabilities)
      }

      override fun onLost(network: Network) {
        val active = try {
          cm.activeNetwork
        } catch (_: Exception) {
          null
        }
        if (active == null || active == network) {
          emitIfChanged(this, "lost", null)
        } else {
          val caps = try {
            cm.getNetworkCapabilities(active)
          } catch (_: Exception) {
            null
          }
          emitIfChanged(this, active.toString(), caps)
        }
      }
    }
    try {
      cm.registerDefaultNetworkCallback(callback)
      registeredCallback = callback
    } catch (_: Exception) {
      registeredCallback = null
      lastStateKey = null
    }
  }

  private fun unregisterCallbackLocked() {
    val callback = registeredCallback ?: return
    registeredCallback = null
    lastStateKey = null
    val cm = connectivityManager() ?: return
    try {
      cm.unregisterNetworkCallback(callback)
    } catch (_: Exception) {
      // Ignore if Android already released the callback during teardown.
    }
  }

  private fun emitIfChanged(
    source: ConnectivityManager.NetworkCallback,
    networkKey: String,
    caps: NetworkCapabilities?,
  ) {
    val fields = extractSnapshotFields(caps, known = true)
    val stateKey = stateKeyFor(networkKey, fields)
    val gen: Int
    synchronized(lock) {
      if (registeredCallback !== source || stateKey == lastStateKey) return
      lastStateKey = stateKey
      gen = generation.incrementAndGet()
    }
    val ctx = reactApplicationContext
    if (!ctx.hasActiveReactInstance()) return
    val map = Arguments.createMap().apply {
      putBoolean("known", true)
      putBoolean("online", fields.online)
      putBoolean("hasWifi", fields.hasWifi)
      putBoolean("hasEthernet", fields.hasEthernet)
      putBoolean("hasCellular", fields.hasCellular)
      putBoolean("hasVpn", fields.hasVpn)
      putBoolean("metered", fields.metered)
      putInt("generation", gen)
    }
    try {
      ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit(EVENT_NETWORK_CHANGED, map)
    } catch (_: Exception) {
      // Ignore if JS bridge is tearing down.
    }
  }

  private fun buildSnapshotMap(caps: NetworkCapabilities?, known: Boolean, gen: Int): WritableMap {
    val fields = extractSnapshotFields(caps, known = known)
    return Arguments.createMap().apply {
      putBoolean("known", known)
      putBoolean("online", fields.online)
      putBoolean("hasWifi", fields.hasWifi)
      putBoolean("hasEthernet", fields.hasEthernet)
      putBoolean("hasCellular", fields.hasCellular)
      putBoolean("hasVpn", fields.hasVpn)
      putBoolean("metered", fields.metered)
      putInt("generation", gen)
    }
  }
}
