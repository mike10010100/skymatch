# `@mike10010100/skymatch`

Zero-server decentralized **ATProto (Bluesky)** matchmaking, Public Server Browser, leaderless Quick-Play auto-merge, and WebRTC signaling SDK — plus low-latency synchronization and multi-layer anti-cheat primitives for browser shooters and racers.

Built for **BLUEPLATE**, **Blue Sky Circuit**, **Iron Horses**, and any ATProto-backed multiplayer game.

## Features

- **Unified ATProto Lexicons:** `com.mike10010100.skymatch.lobby` & `com.mike10010100.skymatch.signal` (supporting P2P WebRTC star/mesh AND self-hosted dedicated servers in one server browser).
- **Zero-Server Discovery + Optional AppView:** Relay `listReposByCollection` + live Jetstream stream + Follows-first sorting + Bluesky blocklist/mod-list filtering + optional `skybase` AppView fast path.
- **Leaderless Quick Play:** Automatically joins matching open rooms or creates one with deterministic DID-ordered auto-merge to prevent simultaneous split-brain lobbies.
- **Zero-Login Fallback:** Compact deflate-raw CRC32 manual invite codes (`SKM1:` / `SKMA1:`) for friends without Bluesky accounts.
- **FPS & Racing Netcode Primitives:**
  - `AdaptiveJitterBuffer` — RFC 3550 jitter estimator, packet-loss tracker, adaptive interpolation delay, wrap-safe 16-bit sequence checking.
  - `InputRateLimiter` — Per-peer tick-budget token bucket defeating speedhacks.
  - `LagCompHistory<T>` — 250 ms circular history buffer with clamped <= 160 ms hitbox rewind.
  - `HostPhysicsWatchdog` — Client-side kinematic anomaly detector catching rogue P2P hosts.

## Verification

```bash
npm install
npm run check
```
