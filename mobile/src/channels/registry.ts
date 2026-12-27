import { ClientChannelRegistry, type ClientChannelDriver } from '../../../link/src/index.ts'
import { wsLinkDriver } from './ws-link.ts'

export const clientChannelRegistry = new ClientChannelRegistry()
clientChannelRegistry.register(wsLinkDriver)

/** Extension point for Tier 3A Expo native channel drivers (e.g. mDNS, BLE, USB, QUIC). */
export function registerClientChannelDriver(driver: ClientChannelDriver): () => void {
  return clientChannelRegistry.register(driver)
}
