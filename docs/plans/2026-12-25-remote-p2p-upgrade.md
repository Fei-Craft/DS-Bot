# Optional Public-Network P2P Data Channel Upgrade (Android ↔ Desktop)

- Date: 2026-12-25
- Related: [Mobile App](2026-10-24-mobile-app.md), [Remote Media Performance](2026-12-04-remote-media-performance.md), [Remote Transports](2026-12-05-remote-transports.md)

## Why

Paired Android devices connecting through a single Relay Server (`official` or `custom-relay`) currently send all Noise-encrypted RPC traffic, binary media sidecars, and live feed events through the Relay. For users who explicitly accept direct peer IP visibility in exchange for lower latency and lower Relay bandwidth, DS Bot provides an **optional, disabled-by-default** post-authentication upgrade to a direct public-network WebRTC DataChannel.

## Design

### 1. Post-Authentication Capability Negotiation

- **Disabled by default on both ends:** Desktop (`phone.json` `p2p.enabled = false`) and Android (`prefs.p2pDirect = 'off'`) both default to off.
- **Encrypted negotiation inside Noise IK:** After the existing single-Relay Noise IK handshake runs, each side includes `p2p-webrtc` in `HandshakeHello.features` only when:
  - **Host (`ds-bot` / `HostLink`):** `p2p.enabled === true`, the optional pure-JS WebRTC runtime (`werift`) loads cleanly, the connection is an already-paired session (no `pairingCode`), and live `DeviceRegistry` confirms `device.kind === 'phone'` with a matching X25519 identity key (paired browsers are always excluded).
  - **Client (`mobile` / `SecureTransport`):** `Platform.OS === 'android'`, `p2pDirect === 'on'`, the native `react-native-webrtc` module is linked and available, and the connection is already paired (no `pairingCode`).
- **Zero Relay protocol changes:** The Relay Server (`link/server/gateway.ts`) continues forwarding opaque Noise ciphertext without inspecting signaling payloads.

### 2. Session-Scoped Signaling & Re-Authenticated DataChannel

- **Non-blocking background upgrade:** `SecureTransport.connect()` resolves as soon as the Relay Noise IK handshake succeeds. Only when both peers negotiated `p2p-webrtc` does the Android client start an asynchronous background upgrade attempt without stalling or blocking existing Relay RPCs or feed events.
- **Encrypted in-tunnel signaling (`p2p.signal`):** Offer/answer SDP, ICE candidates, reject, and close notifications ride inside the authenticated Relay Noise tunnel as `RemoteMessage` frames of type `p2p.signal`, each bound to a fresh `upgradeId`.
- **Standard WebRTC ordered reliable DataChannel + ICE/STUN:**
  - Desktop host uses pure-TypeScript `werift` (optional dependency, externalized from `ds-bot/link.js` so hosts without it degrade safely).
  - Android client uses `react-native-webrtc` (ordered reliable DataChannel labeled `dsbot-link`; unused `MediaProjectionService` stripped from the merged Android manifest).
  - ICE server configuration accepts strictly `stun:<host>[:<port>]` URIs (max 4, zero credentials; `turn:` and `turns:` are rejected).
- **Independent Noise IK bound to device identity & signaling session:**
  - Once the ordered reliable DataChannel opens, client and host perform a fresh Noise IK handshake over the DataChannel using the paired X25519 static keys and a session-bound prologue:
    `DS-BOT-P2P\0v=1\0connection=<relayConnectionId>\0upgrade=<upgradeId>\0host=<hostDeviceId>\0client=<clientDeviceId>`.
  - Before accepting the DataChannel handshake, the host re-checks `DeviceRegistry` (`admits` and `canUpgrade`) so a device revoked after Relay connect or a non-phone device is immediately refused and disconnected.
  - Because the DataChannel has its own Noise cipher state and `SecureMessageCodec`, Relay and P2P never conflict on Noise nonces and both reuse identical JSON RPC, `DSBB` binary sidecar, and event semantics.

### 3. Chunking, Backpressure, Deduplication & Safe Fallback

- **SCTP-safe chunking & bounded reassembly:** Encrypted Noise frames are split into chunks of at most 16 KiB (`P2P_CHUNK_BYTES`) with strict reassembly caps (`P2P_MAX_FRAME_BYTES = 65,551`).
- **Bounded backpressure:** Outbound DataChannel writes wait for `bufferedAmount <= 512 KiB` (`bufferedAmountLowThreshold = 128 KiB`, 10 s hard deadline) before sending; stalled channels tear down and fall back to Relay.
- **Candidate & dial bounds:** At most 64 ICE candidates per side per upgrade attempt; candidate buffers, timers, listeners, PeerConnections, and Noise keys are cleaned up deterministically on timeout (15 s default), superseding offer, close, or error.
- **No replay of non-idempotent writes:**
  - Each `rpc.request` is sent on strictly one path (`relay` or `p2p`) and tracked by `RpcClient`.
  - On P2P timeout, ICE disconnect/failure, keepalive timeout, send error, or user disable, the client tears down P2P, notifies the host via `p2p.signal { kind: 'close' }`, keeps the Relay link alive, rejects only in-flight P2P RPCs with `TRANSPORT_FALLBACK` (never replaying them), and triggers an idempotent `state` poll to reconcile missed feed events.
  - Both host (`recentRequestIds`, bounded 512) and client (`seenEvents`, bounded 512) deduplicate message IDs to prevent double execution or double event delivery.

### 4. Security & Privacy Boundaries

- **Explicit peer IP disclosure:** Both desktop (`Settings → Connect → Phone`) and Android (`Settings → Direct P2P upgrade`) clearly warn that enabling P2P reveals the computer's and phone's IP addresses to each other and to the configured STUN server.
- **No secret/address logging or token leakage:** SDP, ICE candidates, peer IP addresses, relay access tokens, and cloud account tokens are never logged and never injected into ICE server configs or signaling candidates.
- **Host local config stripped remotely:** `remoteState()` strips `phone.p2p` (including custom STUN URLs) from state snapshots sent over remote links.
- **Revocation tears down both paths:** `phone-remove` / `HostLink.disconnect(deviceId)` drops the Relay tunnel and immediately closes any pending or active P2P PeerConnection, DataChannel, and Noise session.
- **Safe degradation:** Legacy clients/hosts, browser remote (`/web/`), iOS, hosts without `werift`, and Android builds without native `react-native-webrtc` never advertise `p2p-webrtc` and stay on Relay transparently.

## Non-Goals

- Multi-Relay routing or Relay failover.
- Local-network (LAN) discovery or direct LAN pairing.
- TURN relay deployment or credentialed ICE servers.
- Cold-starting a P2P connection when the single Relay Server is completely unreachable.
- Cross-machine Bot execution or changes to DSH.

## Known Limitations

- **Single Relay required for signaling:** Because SDP and ICE candidates travel through the authenticated Relay tunnel, P2P cannot cold-start when the Relay Server is completely unreachable.
- **Symmetric NAT / UDP-blocked networks:** Without TURN, peers behind symmetric NATs or strict UDP firewalls will time out during ICE negotiation and automatically remain on the existing Relay link.
- **Environment verification boundaries:** Automated tests verify real UDP ICE + DTLS + SCTP WebRTC DataChannels locally on Node (`werift` ↔ `werift`) plus full protocol/fallback/revocation matrices; real cross-NAT carrier links, Android Gradle APK compilation, and physical Android device interoperability require dedicated network/device runs outside headless CI.

## Changes

- 2026-12-25: Initial design and implementation for optional post-auth Android ↔ desktop WebRTC DataChannel P2P upgrade.
