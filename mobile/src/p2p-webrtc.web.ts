import type { P2pWebRtcRuntime } from '../../link/src/index.ts'

/**
 * Web remote intentionally stays on Relay so browser sessions preserve their
 * strict CSP and never expose peer IP addresses via WebRTC.
 */
export function loadAndroidWebRtcRuntime(): P2pWebRtcRuntime | null {
  return null
}

export function isAndroidWebRtcAvailable(): boolean {
  return false
}
