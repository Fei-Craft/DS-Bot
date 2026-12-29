package io.github.fei2411.dsbot.system

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.util.concurrent.atomic.AtomicInteger

internal data class TransportFlags(
  val hasWifi: Boolean = false,
  val hasEthernet: Boolean = false,
  val hasCellular: Boolean = false,
  val hasVpn: Boolean = false,
  val hasInternet: Boolean = false,
  val metered: Boolean = false,
)

internal data class SnapshotFields(
  val online: Boolean,
  val hasWifi: Boolean,
  val hasEthernet: Boolean,
  val hasCellular: Boolean,
  val hasVpn: Boolean,
  val metered: Boolean,
)

/**
 * Aggregates transport presence across the active default network and all connected
 * networks so isolated/no-internet LAN Wi-Fi alongside Cellular data and split-tunnel
 * VPNs that omit TRANSPORT_WIFI on the VPN interface never falsely skip LAN channels.
 */
internal fun aggregateSnapshotFields(
  defaultFlags: TransportFlags?,
  allFlags: Collection<TransportFlags>,
  known: Boolean,
): SnapshotFields {
  if (!known) {
    return SnapshotFields(
      online = true,
      hasWifi = false,
      hasEthernet = false,
      hasCellular = false,
      hasVpn = false,
      metered = false,
    )
  }
  val hasWifi = defaultFlags?.hasWifi == true || allFlags.any { it.hasWifi }
  val hasEthernet = defaultFlags?.hasEthernet == true || allFlags.any { it.hasEthernet }
  val hasCellular = defaultFlags?.hasCellular == true || allFlags.any { it.hasCellular }
  val hasVpn = defaultFlags?.hasVpn == true || allFlags.any { it.hasVpn }
  val hasInternet = defaultFlags?.hasInternet == true || allFlags.any { it.hasInternet }
  // Require only NET_CAPABILITY_INTERNET or an active transport (not NET_CAPABILITY_VALIDATED)
  // so isolated LANs and networks blocking captive-portal probes stay dialable.
  val online = hasInternet || hasWifi || hasEthernet || hasCellular || hasVpn
  val metered = when {
    defaultFlags != null -> defaultFlags.metered
    allFlags.isNotEmpty() -> allFlags.all { it.metered }
    else -> false
  }
  return SnapshotFields(
    online = online,
    hasWifi = hasWifi,
    hasEthernet = hasEthernet,
    hasCellular = hasCellular,
    hasVpn = hasVpn,
    metered = metered,
  )
}

internal fun networkStateKeyFor(networkKey: String, fields: SnapshotFields): String =
  "$networkKey|${fields.online}|${fields.hasWifi}|${fields.hasEthernet}|${fields.hasCellular}|${fields.hasVpn}|${fields.metered}"

/**
 * Lightweight ConnectivityManager bridge for fallback pre-filtering and reconnect wakeups.
 * Inspects only transport capabilities (Wi-Fi / Ethernet / Cellular / VPN) — never requests
 * location permissions or reads Wi-Fi SSIDs — and always unregisters its callbacks in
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
  private var allNetworksCallback: ConnectivityManager.NetworkCallback? = null
  private val trackedNetworks = LinkedHashMap<String, TransportFlags>()
  private var defaultNetworkKey: String = "lost"
  private var defaultNetworkFlags: TransportFlags? = null
  private var listenerCount = 0
  private var lastStateKey: String? = null

  override fun getName(): String = NAME

  @ReactMethod
  fun getNetworkSnapshot(promise: Promise) {
    try {
      val cm = connectivityManager()
      if (cm == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
        promise.resolve(buildSnapshotMap(aggregateSnapshotFields(null, emptyList(), known = false), known = false, gen = generation.get()))
        return
      }
      val active = try {
        cm.activeNetwork
      } catch (_: Exception) {
        null
      }
      val activeFlags = readCapabilities(cm, active)
      val combined = LinkedHashMap<String, TransportFlags>()
      synchronized(lock) {
        combined.putAll(trackedNetworks)
      }
      combined.putAll(readAllNetworkFlags(cm))
      if (active != null && activeFlags != null) {
        combined[active.toString()] = activeFlags
      }
      val effectiveDefault = activeFlags ?: if (active != null) combined[active.toString()] else null
      val fields = aggregateSnapshotFields(effectiveDefault, combined.values, known = true)
      promise.resolve(buildSnapshotMap(fields, known = true, gen = generation.get()))
    } catch (_: Exception) {
      promise.resolve(buildSnapshotMap(aggregateSnapshotFields(null, emptyList(), known = false), known = false, gen = generation.get()))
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

  private fun extractTransportFlags(caps: NetworkCapabilities): TransportFlags =
    TransportFlags(
      hasWifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI),
      hasEthernet = caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET),
      hasCellular = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR),
      hasVpn = caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN),
      hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET),
      metered = !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED),
    )

  private fun readCapabilities(cm: ConnectivityManager, network: Network?): TransportFlags? {
    if (network == null) return null
    val caps = try {
      cm.getNetworkCapabilities(network)
    } catch (_: Exception) {
      null
    } ?: return null
    return extractTransportFlags(caps)
  }

  @Suppress("DEPRECATION")
  private fun readAllNetworkFlags(cm: ConnectivityManager): Map<String, TransportFlags> {
    val result = LinkedHashMap<String, TransportFlags>()
    val networks = try {
      cm.allNetworks
    } catch (_: Exception) {
      emptyArray()
    }
    for (network in networks) {
      val flags = readCapabilities(cm, network) ?: continue
      result[network.toString()] = flags
    }
    return result
  }

  private fun stateKeyFor(networkKey: String, fields: SnapshotFields): String =
    networkStateKeyFor(networkKey, fields)

  private fun registerCallbackLocked() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
    val cm = connectivityManager() ?: return
    // Seed tracked networks and lastStateKey from current networks before registering so
    // Android's immediate sticky onAvailable/onCapabilitiesChanged callbacks do not fire
    // spurious DsBotNetworkChanged events and defeat retry backoffs.
    trackedNetworks.clear()
    trackedNetworks.putAll(readAllNetworkFlags(cm))
    val initialActive = try {
      cm.activeNetwork
    } catch (_: Exception) {
      null
    }
    val initialFlags = readCapabilities(cm, initialActive)
    if (initialActive != null && initialFlags != null) {
      trackedNetworks[initialActive.toString()] = initialFlags
    }
    defaultNetworkKey = initialActive?.toString() ?: "lost"
    defaultNetworkFlags = initialFlags ?: if (initialActive != null) trackedNetworks[initialActive.toString()] else null
    lastStateKey = stateKeyFor(
      defaultNetworkKey,
      aggregateSnapshotFields(defaultNetworkFlags, trackedNetworks.values, known = true),
    )

    val defaultCallback = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        // Android warns getNetworkCapabilities() may return null inside onAvailable()
        // before onCapabilitiesChanged() arrives; skip null to avoid spurious online=false.
        val flags = readCapabilities(cm, network) ?: return
        updateDefaultAndEmit(this, network.toString(), flags, addNetwork = true)
      }

      override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
        val flags = extractTransportFlags(networkCapabilities)
        updateDefaultAndEmit(this, network.toString(), flags, addNetwork = true)
      }

      override fun onLost(network: Network) {
        val lostKey = network.toString()
        // defaultCallback.onLost fires when a network stops being the default network (e.g. an
        // isolated LAN Wi-Fi losing internet), not only on disconnect. Refresh its capabilities
        // before evicting it from trackedNetworks so a still-connected LAN stays visible.
        val remainingLostFlags = readCapabilities(cm, network)
        val active = try {
          cm.activeNetwork
        } catch (_: Exception) {
          null
        }
        val activeFlags = if (active != null && active != network) readCapabilities(cm, active) else null
        var emitPayload: Pair<SnapshotFields, Int>? = null
        synchronized(lock) {
          if (registeredCallback !== this) return
          if (remainingLostFlags != null) {
            trackedNetworks[lostKey] = remainingLostFlags
          } else {
            trackedNetworks.remove(lostKey)
          }
          if (active == null || active == network) {
            defaultNetworkKey = "lost"
            defaultNetworkFlags = null
          } else {
            val activeKey = active.toString()
            defaultNetworkKey = activeKey
            if (activeFlags != null) {
              trackedNetworks[activeKey] = activeFlags
              defaultNetworkFlags = activeFlags
            } else {
              defaultNetworkFlags = trackedNetworks[activeKey]
            }
          }
          emitPayload = nextEmitLocked()
        }
        emitPayload?.let { (fields, gen) -> emitEvent(fields, gen) }
      }
    }

    val allCallback = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        val flags = readCapabilities(cm, network) ?: return
        updateTrackedAndEmit(this, network.toString(), flags)
      }

      override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
        val flags = extractTransportFlags(networkCapabilities)
        updateTrackedAndEmit(this, network.toString(), flags)
      }

      override fun onLost(network: Network) {
        val lostKey = network.toString()
        var emitPayload: Pair<SnapshotFields, Int>? = null
        synchronized(lock) {
          if (allNetworksCallback !== this) return
          trackedNetworks.remove(lostKey)
          if (defaultNetworkKey == lostKey) {
            defaultNetworkKey = "lost"
            defaultNetworkFlags = null
          }
          emitPayload = nextEmitLocked()
        }
        emitPayload?.let { (fields, gen) -> emitEvent(fields, gen) }
      }
    }

    try {
      cm.registerDefaultNetworkCallback(defaultCallback)
      registeredCallback = defaultCallback
    } catch (_: Exception) {
      registeredCallback = null
      allNetworksCallback = null
      trackedNetworks.clear()
      defaultNetworkKey = "lost"
      defaultNetworkFlags = null
      lastStateKey = null
      return
    }

    // Track all connected Wi-Fi / Ethernet / Cellular / VPN networks without requiring
    // NET_CAPABILITY_INTERNET or NET_CAPABILITY_NOT_VPN so isolated LAN Wi-Fi and
    // non-default/split-tunnel VPN interfaces remain visible to FallbackDialer.
    try {
      val allRequest = NetworkRequest.Builder()
        .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
        .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
        .addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET)
        .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
        .addTransportType(NetworkCapabilities.TRANSPORT_VPN)
        .build()
      cm.registerNetworkCallback(allRequest, allCallback)
      allNetworksCallback = allCallback
    } catch (_: Exception) {
      allNetworksCallback = null
    }
  }

  private fun unregisterCallbackLocked() {
    val defaultCb = registeredCallback
    val allCb = allNetworksCallback
    registeredCallback = null
    allNetworksCallback = null
    trackedNetworks.clear()
    defaultNetworkKey = "lost"
    defaultNetworkFlags = null
    lastStateKey = null
    val cm = connectivityManager() ?: return
    if (defaultCb != null) {
      try {
        cm.unregisterNetworkCallback(defaultCb)
      } catch (_: Exception) {
        // Ignore if Android already released the callback during teardown.
      }
    }
    if (allCb != null) {
      try {
        cm.unregisterNetworkCallback(allCb)
      } catch (_: Exception) {
        // Ignore if Android already released the callback during teardown.
      }
    }
  }

  private fun updateDefaultAndEmit(
    source: ConnectivityManager.NetworkCallback,
    networkKey: String,
    flags: TransportFlags,
    addNetwork: Boolean,
  ) {
    val emitPayload: Pair<SnapshotFields, Int>?
    synchronized(lock) {
      if (registeredCallback !== source) return
      defaultNetworkKey = networkKey
      defaultNetworkFlags = flags
      if (addNetwork) trackedNetworks[networkKey] = flags
      emitPayload = nextEmitLocked()
    }
    emitPayload?.let { (fields, gen) -> emitEvent(fields, gen) }
  }

  private fun updateTrackedAndEmit(
    source: ConnectivityManager.NetworkCallback,
    networkKey: String,
    flags: TransportFlags,
  ) {
    val emitPayload: Pair<SnapshotFields, Int>?
    synchronized(lock) {
      if (allNetworksCallback !== source) return
      trackedNetworks[networkKey] = flags
      if (defaultNetworkKey == networkKey) {
        defaultNetworkFlags = flags
      }
      emitPayload = nextEmitLocked()
    }
    emitPayload?.let { (fields, gen) -> emitEvent(fields, gen) }
  }

  private fun nextEmitLocked(): Pair<SnapshotFields, Int>? {
    val fields = aggregateSnapshotFields(defaultNetworkFlags, trackedNetworks.values, known = true)
    val stateKey = stateKeyFor(defaultNetworkKey, fields)
    if (stateKey == lastStateKey) return null
    lastStateKey = stateKey
    return Pair(fields, generation.incrementAndGet())
  }

  private fun emitEvent(fields: SnapshotFields, gen: Int) {
    val ctx = reactApplicationContext
    if (!ctx.hasActiveReactInstance()) return
    val map = buildSnapshotMap(fields, known = true, gen = gen)
    try {
      ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit(EVENT_NETWORK_CHANGED, map)
    } catch (_: Exception) {
      // Ignore if JS bridge is tearing down.
    }
  }

  private fun buildSnapshotMap(fields: SnapshotFields, known: Boolean, gen: Int): WritableMap =
    Arguments.createMap().apply {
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
