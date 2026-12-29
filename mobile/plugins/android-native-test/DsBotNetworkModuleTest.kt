package io.github.fei2411.dsbot.system

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DsBotNetworkModuleTest {
  @Test
  fun unknownSnapshotFailsOpen() {
    val fields = aggregateSnapshotFields(defaultFlags = null, allFlags = emptyList(), known = false)
    assertTrue(fields.online)
    assertFalse(fields.hasWifi)
    assertFalse(fields.hasEthernet)
    assertFalse(fields.hasCellular)
    assertFalse(fields.hasVpn)
  }

  @Test
  fun isolatedLanWifiWithCellularDefaultPreservesWifiTransport() {
    val cellular = TransportFlags(hasCellular = true, hasInternet = true, metered = true)
    val isolatedWifi = TransportFlags(hasWifi = true, hasInternet = false, metered = false)
    val fields = aggregateSnapshotFields(defaultFlags = cellular, allFlags = listOf(cellular, isolatedWifi), known = true)
    assertTrue(fields.online)
    assertTrue("isolated Wi-Fi must stay visible alongside cellular default", fields.hasWifi)
    assertTrue(fields.hasCellular)
    assertFalse(fields.hasEthernet)
    assertFalse(fields.hasVpn)
    assertTrue(fields.metered)
  }

  @Test
  fun splitTunnelVpnOmittingWifiTransportPreservesUnderlyingWifi() {
    val vpnOnly = TransportFlags(hasVpn = true, hasInternet = true, metered = false)
    val underlyingWifi = TransportFlags(hasWifi = true, hasInternet = true, metered = false)
    val fields = aggregateSnapshotFields(defaultFlags = vpnOnly, allFlags = listOf(vpnOnly, underlyingWifi), known = true)
    assertTrue(fields.online)
    assertTrue(fields.hasVpn)
    assertTrue("underlying Wi-Fi must stay visible behind split-tunnel VPN", fields.hasWifi)
    assertFalse(fields.hasCellular)
  }

  @Test
  fun isolatedLanWifiWithoutDefaultNetworkStillCountsAsOnline() {
    val isolatedWifi = TransportFlags(hasWifi = true, hasInternet = false, metered = false)
    val fields = aggregateSnapshotFields(defaultFlags = null, allFlags = listOf(isolatedWifi), known = true)
    assertTrue(fields.online)
    assertTrue(fields.hasWifi)
    assertFalse(fields.metered)
  }

  @Test
  fun noConnectedNetworksReportsOffline() {
    val fields = aggregateSnapshotFields(defaultFlags = null, allFlags = emptyList(), known = true)
    assertFalse(fields.online)
    assertFalse(fields.hasWifi)
    assertFalse(fields.hasEthernet)
    assertFalse(fields.hasCellular)
    assertFalse(fields.hasVpn)
  }

  @Test
  fun stateKeyChangesOnWifiToCellularHandover() {
    val wifiFields = aggregateSnapshotFields(
      defaultFlags = TransportFlags(hasWifi = true, hasInternet = true, metered = false),
      allFlags = listOf(TransportFlags(hasWifi = true, hasInternet = true, metered = false)),
      known = true,
    )
    val cellFields = aggregateSnapshotFields(
      defaultFlags = TransportFlags(hasCellular = true, hasInternet = true, metered = true),
      allFlags = listOf(TransportFlags(hasCellular = true, hasInternet = true, metered = true)),
      known = true,
    )
    val wifiKey = networkStateKeyFor("100", wifiFields)
    val cellKey = networkStateKeyFor("101", cellFields)
    assertNotEquals(wifiKey, cellKey)
    assertEquals(wifiKey, networkStateKeyFor("100", wifiFields))
  }
}
