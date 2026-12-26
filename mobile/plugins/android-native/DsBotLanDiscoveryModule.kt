package io.github.fei2411.dsbot.system

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.nio.charset.StandardCharsets
import java.util.ArrayDeque
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Local-network helper for Android Trusted LAN Direct:
 *  - `getLocalLanSubnets()` inspects active non-VPN Wi-Fi/Ethernet RFC 1918 IPv4 interfaces
 *    so JS strictly enforces same-private-subnet verification before dialing any LAN hint.
 *  - `discoverLanServices()` runs a bounded NsdManager mDNS/DNS-SD lookup with a scoped
 *    MulticastLock and returns only private RFC 1918 IPv4 hints + opaque `v`/`h` TXT tags.
 */
class DsBotLanDiscoveryModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
  companion object {
    const val NAME = "DsBotLanDiscovery"
    private const val DEFAULT_SERVICE_TYPE = "_dsbot-link._tcp."
    private const val MIN_TIMEOUT_MS = 100
    private const val MAX_TIMEOUT_MS = 3_000
    internal const val MAX_RESOLVE_CALLBACKS = 16
    private val EXCLUDED_IFACE = Regex("^(?:lo\\d*|tun\\d*|tap\\d*|wg\\d*|tailscale\\d*|(?:v4-)?rmnet.*|(?:v4-)?ccmni.*|wwan.*|seth_lte.*|pdp.*|epdg.*|ipsec.*|ppp.*|swlan.*|ap0|rndis.*|docker\\d*|veth.*|br-.*|dummy\\d*)$", RegexOption.IGNORE_CASE)

    internal fun shouldUseInterfaceFallback(hasConnectivityManager: Boolean, connectivityManagerFailed: Boolean): Boolean {
      return !hasConnectivityManager || connectivityManagerFailed
    }

    internal fun isExcludedInterface(name: String): Boolean = EXCLUDED_IFACE.matches(name)
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val resolveExecutor = Executors.newSingleThreadExecutor()
  private val activeCleanups = mutableSetOf<() -> Unit>()

  override fun getName(): String = NAME

  override fun invalidate() {
    val cleanups = synchronized(activeCleanups) {
      val copy = activeCleanups.toList()
      activeCleanups.clear()
      copy
    }
    for (cleanup in cleanups) {
      runCatching { cleanup() }
    }
    super.invalidate()
  }

  private fun privateLanMinPrefix(hostAddress: String): Int? {
    val parts = hostAddress.split(".")
    if (parts.size != 4) return null
    val a = parts[0].toIntOrNull() ?: return null
    val b = parts[1].toIntOrNull() ?: return null
    val c = parts[2].toIntOrNull() ?: return null
    val d = parts[3].toIntOrNull() ?: return null
    if (a !in 0..255 || b !in 0..255 || c !in 0..255 || d !in 0..255) return null
    return when {
      a == 10 -> 8
      a == 172 && b in 16..31 -> 12
      a == 192 && b == 168 -> 16
      else -> null
    }
  }

  private fun isValidPrivateSubnet(hostAddress: String, prefixLength: Int): Boolean {
    val minPrefix = privateLanMinPrefix(hostAddress) ?: return false
    return prefixLength in minPrefix..30
  }

  @ReactMethod
  fun getLocalLanSubnets(promise: Promise) {
    try {
      val seen = LinkedHashMap<String, Int>()
      val cm = reactApplicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      var connectivityManagerFailed = false
      if (cm != null) {
        try {
          val networks = LinkedHashSet<android.net.Network>()
          cm.activeNetwork?.let { networks.add(it) }
          @Suppress("DEPRECATION")
          cm.allNetworks?.forEach { networks.add(it) }
          for (network in networks) {
            val caps = runCatching { cm.getNetworkCapabilities(network) }.getOrNull() ?: continue
            val isLan = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
              caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
            if (!isLan || caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue
            val props = runCatching { cm.getLinkProperties(network) }.getOrNull() ?: continue
            for (linkAddr in props.linkAddresses) {
              val addr = linkAddr.address as? Inet4Address ?: continue
              if (addr.isLoopbackAddress || addr.isLinkLocalAddress) continue
              val ip = addr.hostAddress ?: continue
              val prefix = linkAddr.prefixLength
              if (isValidPrivateSubnet(ip, prefix) && !seen.containsKey(ip)) {
                seen[ip] = prefix
              }
            }
          }
        } catch (_: Exception) {
          connectivityManagerFailed = true
        }
      }

      if (shouldUseInterfaceFallback(cm != null, connectivityManagerFailed)) {
        val interfaces = runCatching { NetworkInterface.getNetworkInterfaces() }.getOrNull()
        while (interfaces != null && interfaces.hasMoreElements()) {
          val nif = interfaces.nextElement()
          val name = nif.name ?: ""
          if (!nif.isUp || nif.isLoopback || nif.isVirtual || isExcludedInterface(name)) continue
          for (ifaceAddr in nif.interfaceAddresses) {
            val addr = ifaceAddr.address as? Inet4Address ?: continue
            if (addr.isLoopbackAddress || addr.isLinkLocalAddress) continue
            val ip = addr.hostAddress ?: continue
            val prefix = ifaceAddr.networkPrefixLength.toInt()
            if (isValidPrivateSubnet(ip, prefix) && !seen.containsKey(ip)) {
              seen[ip] = prefix
            }
          }
        }
      }

      val result = Arguments.createArray()
      for ((ip, prefix) in seen) {
        val item = Arguments.createMap()
        item.putString("ip", ip)
        item.putInt("prefixLength", prefix)
        result.pushMap(item)
      }
      promise.resolve(result)
    } catch (error: Exception) {
      promise.resolve(Arguments.createArray())
    }
  }

  private fun normalizeServiceType(raw: String?): String {
    val trimmed = (raw ?: "").trim()
    if (trimmed.isEmpty() || trimmed.length > 64 || !trimmed.startsWith("_")) return DEFAULT_SERVICE_TYPE
    return if (trimmed.endsWith(".")) trimmed else "$trimmed."
  }

  private fun extractPrivateIpv4(info: NsdServiceInfo): String? {
    val addresses = mutableListOf<InetAddress>()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      addresses.addAll(info.hostAddresses)
    } else {
      @Suppress("DEPRECATION")
      info.host?.let { addresses.add(it) }
    }
    for (addr in addresses) {
      val v4 = addr as? Inet4Address ?: continue
      if (v4.isLoopbackAddress || v4.isLinkLocalAddress) continue
      val ip = v4.hostAddress ?: continue
      if (privateLanMinPrefix(ip) != null) return ip
    }
    return null
  }

  private fun readTxtAttr(info: NsdServiceInfo, key: String, maxLen: Int): String? {
    val bytes = info.attributes?.get(key) ?: return null
    if (bytes.isEmpty() || bytes.size > maxLen) return null
    return String(bytes, StandardCharsets.UTF_8).trim().takeIf { it.isNotEmpty() && it.length <= maxLen }
  }

  @ReactMethod
  fun discoverLanServices(serviceType: String?, timeoutMs: Int, promise: Promise) {
    val nsd = reactApplicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
    if (nsd == null) {
      promise.resolve(Arguments.createArray())
      return
    }
    val normalizedType = normalizeServiceType(serviceType)
    val clampedTimeout = timeoutMs.coerceIn(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS).toLong()
    val finished = AtomicBoolean(false)
    val lock = Any()
    val found = LinkedHashMap<String, Triple<String, Int, Pair<String?, String?>>>()
    val legacyQueue = ArrayDeque<NsdServiceInfo>()
    var legacyResolving = false
    val api34Callbacks = mutableListOf<NsdManager.ServiceInfoCallback>()
    var discoveryListener: NsdManager.DiscoveryListener? = null
    var timeoutRunnable: Runnable? = null

    val multicastLock: WifiManager.MulticastLock? = runCatching {
      val wifi = reactApplicationContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      wifi?.createMulticastLock("dsbot-lan-nsd")?.apply {
        setReferenceCounted(false)
        acquire()
      }
    }.getOrNull()

    fun recordResolved(info: NsdServiceInfo) {
      val host = extractPrivateIpv4(info) ?: return
      val port = info.port
      if (port !in 1..65535) return
      val v = readTxtAttr(info, "v", 16)
      val h = readTxtAttr(info, "h", 32)?.lowercase(Locale.US)
      synchronized(lock) {
        found["$host:$port"] = Triple(host, port, Pair(v, h))
      }
    }

    var finishRef: (() -> Unit)? = null
    val finish = {
      if (finished.compareAndSet(false, true)) {
        timeoutRunnable?.let { mainHandler.removeCallbacks(it) }
        synchronized(activeCleanups) {
          finishRef?.let { activeCleanups.remove(it) }
        }
        val listener = discoveryListener
        discoveryListener = null
        if (listener != null) {
          runCatching { nsd.stopServiceDiscovery(listener) }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
          val callbacks = synchronized(lock) {
            val copy = api34Callbacks.toList()
            api34Callbacks.clear()
            copy
          }
          for (cb in callbacks) {
            runCatching { nsd.unregisterServiceInfoCallback(cb) }
          }
        }
        runCatching {
          if (multicastLock?.isHeld == true) multicastLock.release()
        }
        val out = Arguments.createArray()
        val snapshot = synchronized(lock) { found.values.toList() }
        for ((host, port, txt) in snapshot) {
          val item = Arguments.createMap()
          item.putString("host", host)
          item.putInt("port", port)
          txt.first?.let { item.putString("v", it) }
          txt.second?.let { item.putString("tag", it) }
          out.pushMap(item)
        }
        promise.resolve(out)
      }
    }
    finishRef = finish
    synchronized(activeCleanups) {
      activeCleanups.add(finish)
    }

    fun pumpLegacyResolve() {
      val nextInfo: NsdServiceInfo = synchronized(lock) {
        if (finished.get() || legacyResolving || legacyQueue.isEmpty()) return
        legacyResolving = true
        legacyQueue.removeFirst()
      }
      @Suppress("DEPRECATION")
      runCatching {
        nsd.resolveService(nextInfo, object : NsdManager.ResolveListener {
          override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
            synchronized(lock) { legacyResolving = false }
            pumpLegacyResolve()
          }

          override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
            recordResolved(serviceInfo)
            synchronized(lock) { legacyResolving = false }
            pumpLegacyResolve()
          }
        })
      }.onFailure {
        synchronized(lock) { legacyResolving = false }
        pumpLegacyResolve()
      }
    }

    val listener = object : NsdManager.DiscoveryListener {
      override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) = finish()
      override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
      override fun onDiscoveryStarted(regType: String) {}
      override fun onDiscoveryStopped(serviceType: String) {}
      override fun onServiceLost(service: NsdServiceInfo) {}

      override fun onServiceFound(service: NsdServiceInfo) {
        if (finished.get()) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
          val callback = object : NsdManager.ServiceInfoCallback {
            override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {}
            override fun onServiceUpdated(serviceInfo: NsdServiceInfo) {
              recordResolved(serviceInfo)
            }
            override fun onServiceLost() {}
            override fun onServiceInfoCallbackUnregistered() {}
          }
          // Register while holding `lock` so finish() cannot drain api34Callbacks in between
          // registration and tracking; if finish() already ran, it unregisters after us.
          synchronized(lock) {
            if (finished.get() || api34Callbacks.size >= MAX_RESOLVE_CALLBACKS) return
            runCatching {
              nsd.registerServiceInfoCallback(service, resolveExecutor, callback)
              api34Callbacks.add(callback)
            }
          }
        } else {
          synchronized(lock) {
            if (finished.get()) return
            if (legacyQueue.size < MAX_RESOLVE_CALLBACKS) legacyQueue.addLast(service)
          }
          pumpLegacyResolve()
        }
      }
    }
    discoveryListener = listener

    val timer = Runnable { finish() }
    timeoutRunnable = timer
    mainHandler.postDelayed(timer, clampedTimeout)

    runCatching {
      nsd.discoverServices(normalizedType, NsdManager.PROTOCOL_DNS_SD, listener)
    }.onFailure {
      finish()
    }
  }
}
