# SkyMatch Protocol Specification (v1.0)

**NSIDs:** `com.mike10010100.skymatch.lobby`, `com.mike10010100.skymatch.signal`

## 1. Design Philosophy

SkyMatch separates the **decentralized ATProto control plane** (identity, discovery, social graph access control, and WebRTC SDP signaling) from the **real-time gameplay data plane** (unreliable UDP-like WebRTC DataChannels or optional dedicated WebSocket/WebTransport game servers).

No real-time tick, input, projectile, or telemetry frame ever touches ATProto, PDSes, or Jetstream.

## 2. Three-Tier Scale Graduation

1. **Tier 0 — Zero-Server Static (0–50 concurrent lobbies, $0 hosting):**
   - Hosts write an ephemeral `com.mike10010100.skymatch.lobby` record to their own PDS and refresh `heartbeatAt` every ~30 s.
   - Browsers discover active lobbies via Bluesky Relay (`com.atproto.sync.listReposByCollection`) and stream live creates/updates/deletes over Bluesky Jetstream.
   - Peers exchange WebRTC SDP offers/answers via ephemeral `com.mike10010100.skymatch.signal` records, deleted immediately once DataChannels open.
2. **Tier 1 — Optional Micro-AppView (50–10,000+ concurrent lobbies):**
   - Supplying `appViewUrl` (e.g., a `skybase` instance indexing `skymatch.lobby` in SQLite WAL) accelerates filtered Server Browser queries (`gameId`, `region`, `mode`, `hasSlots`). Clients automatically fall back to Tier 0 if unreachable.
3. **Tier 2 — Hybrid Dedicated Servers (10–128 players, competitive ranked, strict NATs):**
   - Headless dedicated servers authenticate with an ATProto DID and publish the exact same `skymatch.lobby` record with `transport: "dedicated-ws"` or `"dedicated-wt"` and `serverUrl`. Dedicated servers and P2P rooms appear unified inside the same browser.

## 3. Leaderless Quick Play (DID-Ordered Auto-Merge)

When two players simultaneously press Quick Play with no open lobbies:
1. Each opens a `public`, `quickPlay: true` lobby and watches Jetstream for a `mergeWindowMs` window (default 3,000 ms).
2. If another compatible `quickPlay: true` lobby (matching `gameId`, `protocolVersion`, `mode`, `region`, `playerCount < maxPlayers`) appears during the window, the peer with the **lexicographically higher DID** (`localDid > remoteDid`) tears down its own lobby and sends a `join_offer` to the lower-DID peer.
3. Deterministic total ordering guarantees convergence with zero central coordinator.

## 4. Security & Anti-Abuse Invariants

- **Handshake Hijack Prevention:** Guests MUST verify `jetstreamEvent.did === expectedHostDid` before applying a `host_answer` SDP.
- **Race-Safe Ephemeral Cleanup:** Signal records track deletion even if the WebRTC DataChannel opens before `createRecord` resolves (`trackOrDeleteSignalRkey`).
- **Slot Exhaustion Defense:** Hosts cap concurrent uncompleted ICE handshakes (`maxPendingPeers = 3`) and evict zombie pending peers after `15,000 ms`.
- **Social Access Control:** Hosts enforcing `visibility: "followers" | "mutuals"` or blocklists/community moderation lists verify `guestDid` BEFORE generating an SDP answer.
- **Stale Room Eviction:** Discovery ignores any lobby whose `expiresAt < now` or `heartbeatAt` is older than `90,000 ms`, ensuring crashed browser tabs never pollute the server browser.
- **Gameplay Anti-Cheat Primitives:** Built-in `InputRateLimiter` (defeats speedhacks), `LagCompHistory` (clamped <= 160 ms hitbox rewind), `HostPhysicsWatchdog` (detects rogue P2P hosts), and `AdaptiveJitterBuffer` (low-latency smooth remote rendering).
