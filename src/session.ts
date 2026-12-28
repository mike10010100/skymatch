import {
  decodeManualSignalCode,
  encodeManualSignalCode,
  sanitizeAvatarUrl,
  sanitizeHandle,
} from './codec';
import { fetchAtUriLobbyRecord } from './discovery';
import { AdaptiveJitterBuffer } from './jitterBuffer';
import {
  type AtprotoRecordAdapter,
  DEFAULT_ICE_SERVERS,
  DEFAULT_JETSTREAM_URL,
  type LobbyRecord,
  type LobbyTransport,
  type LobbyVisibility,
  type PeerSummary,
  type SessionRole,
  type SessionSnapshot,
  SKYMATCH_LOBBY_NSID,
  SKYMATCH_PROTOCOL_VERSION,
  SKYMATCH_SIGNAL_NSID,
  type SkyMatchEndpoints,
} from './types';

const MAX_PENDING_HANDSHAKES = 3;
const ZOMBIE_ICE_TIMEOUT_MS = 15_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const LOBBY_TTL_MS = 2 * 60 * 60 * 1000;

export interface SkyMatchCallbacks {
  onStateChange: (snapshot: SessionSnapshot) => void;
  onControlMessage: (fromSlot: number, payload: unknown, peer: PeerSummary) => void;
  onRealtimeBinary: (fromSlot: number, buffer: ArrayBuffer, peer: PeerSummary) => void;
  onPeerConnected?: (peer: PeerSummary) => void;
  onPeerDisconnected?: (peer: PeerSummary) => void;
  onHostMigrated?: (newHostDid: string, newLobbyUri: string) => void;
}

interface PeerLink {
  peerId: string;
  slot: number;
  did?: string;
  handle: string;
  avatar?: string;
  ready: boolean;
  isHost: boolean;
  meta?: Record<string, unknown>;
  pc: RTCPeerConnection;
  controlDc: RTCDataChannel | null;
  realtimeDc: RTCDataChannel | null;
  connected: boolean;
  jitter: AdaptiveJitterBuffer;
  pendingSignalRkey?: string;
  pendingTimeout?: ReturnType<typeof setTimeout>;
  lastPingT0?: number;
}

interface InternalEnvelope {
  __skymatch: true;
  kind: 'hello' | 'peer_update' | 'lobby_state' | 'ping' | 'pong' | 'host_migrate' | 'app';
  payload?: unknown;
}

function makeRoomId(prefix: string): string {
  const tag =
    prefix
      .replace(/[^A-Z0-9]/gi, '')
      .slice(0, 3)
      .toUpperCase() || 'SKM';
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `${tag}-${rand}`;
}

function makePeerId(): string {
  return `peer-${Math.random().toString(36).slice(2, 10)}`;
}

async function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 2800): Promise<void> {
  if (pc.iceGatheringState === 'complete') return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

export interface HostLobbyOptions {
  title?: string;
  visibility: LobbyVisibility;
  transport?: LobbyTransport;
  region?: string;
  mode: string;
  mapId: string;
  mapUri?: string;
  maxPlayers: number;
  botCount?: number;
  joinInProgress?: boolean;
  quickPlay?: boolean;
  meta?: Record<string, unknown>;
  inviteBaseUrl?: string;
  inviteHashParam?: string;
}

/**
 * Reusable zero-server ATProto PDS + Jetstream WebRTC multiplayer session manager.
 * Hardened with race-safe signal cleanup, DID anti-hijack, pending-slot DoS caps,
 * social visibility gates, adaptive jitter telemetry, and Join-in-Progress support.
 */
export class SkyMatchSession {
  private readonly gameId: string;
  private readonly protocolVersion: string;
  private readonly adapter: AtprotoRecordAdapter;
  private readonly callbacks: SkyMatchCallbacks;
  private readonly endpoints: SkyMatchEndpoints;
  private readonly iceServers: RTCIceServer[];
  private readonly webSocketCtor: typeof WebSocket | undefined;
  private readonly fetchImpl: typeof fetch;

  private role: SessionRole = 'idle';
  private localPeerId = makePeerId();
  private localSlot = 0;
  private localHandle = 'PLAYER';
  private localDid: string | undefined;
  private localAvatar: string | undefined;
  private localMeta: Record<string, unknown> | undefined;
  private localReady = true;

  private lobby: LobbyRecord | null = null;
  private lobbyUri: string | null = null;
  private lobbyRkey: string | null = null;
  private inviteUrl: string | null = null;
  private manualOfferCode: string | null = null;
  private manualAnswerCode: string | null = null;
  private signalingState = 'Idle';
  private iceWarning: string | null = null;

  private links = new Map<string, PeerLink>();
  private pendingManualLink: PeerLink | null = null;
  private guestRemotePeers: PeerSummary[] = [];
  private signalWs: WebSocket | null = null;
  private ownedSignalRkeys: string[] = [];
  private processedSignalUris = new Set<string>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastLobbyBroadcastMs = 0;
  private nextSlotCounter = 1;

  constructor(opts: {
    gameId: string;
    protocolVersion?: string;
    adapter: AtprotoRecordAdapter;
    callbacks: SkyMatchCallbacks;
    endpoints?: SkyMatchEndpoints;
    webSocketCtor?: typeof WebSocket;
    fetchImpl?: typeof fetch;
  }) {
    this.gameId = opts.gameId;
    this.protocolVersion = opts.protocolVersion ?? SKYMATCH_PROTOCOL_VERSION;
    this.adapter = opts.adapter;
    this.callbacks = opts.callbacks;
    this.endpoints = opts.endpoints ?? {};
    this.iceServers = opts.endpoints?.iceServers ?? DEFAULT_ICE_SERVERS;
    this.webSocketCtor =
      opts.webSocketCtor ?? (typeof WebSocket !== 'undefined' ? WebSocket : undefined);
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  getRole(): SessionRole {
    return this.role;
  }

  getLocalSlot(): number {
    return this.localSlot;
  }

  getSnapshot(): SessionSnapshot {
    const peers = this.buildPeerList();
    const remoteConnected = peers.filter((p) => p.slot !== this.localSlot && p.connected);
    const myEntry = peers.find((p) => p.slot === this.localSlot);
    const avgRtt =
      this.role === 'guest' && myEntry && myEntry.rttMs > 0
        ? myEntry.rttMs
        : remoteConnected.length > 0
          ? Math.round(remoteConnected.reduce((s, p) => s + p.rttMs, 0) / remoteConnected.length)
          : 0;
    return {
      role: this.role,
      gameId: this.gameId,
      roomId: this.lobby?.roomId ?? '',
      lobbyUri: this.lobbyUri,
      inviteUrl: this.inviteUrl,
      manualOfferCode: this.manualOfferCode,
      manualAnswerCode: this.manualAnswerCode,
      localSlot: this.localSlot,
      peers,
      lobby: this.lobby ? { ...this.lobby } : null,
      signalingState: this.signalingState,
      iceWarning: this.iceWarning,
      connectedPeerCount: remoteConnected.length,
      averageRttMs: avgRtt,
    };
  }

  private emitState(): void {
    this.callbacks.onStateChange(this.getSnapshot());
  }

  private refreshIdentity(handleFallback = 'PLAYER', meta?: Record<string, unknown>): void {
    const id = this.adapter.getIdentity();
    this.localHandle = sanitizeHandle(id?.handle ?? handleFallback, 48) || 'PLAYER';
    this.localDid = id?.did;
    this.localAvatar = sanitizeAvatarUrl(id?.avatar);
    if (meta) this.localMeta = meta;
  }

  private buildPeerList(): PeerSummary[] {
    if (this.role === 'guest' && this.guestRemotePeers.length > 0) {
      return this.guestRemotePeers.map((p) => ({ ...p }));
    }
    const list: PeerSummary[] = [
      {
        peerId: this.localPeerId,
        slot: this.localSlot,
        handle: this.localHandle,
        did: this.localDid,
        avatar: this.localAvatar,
        ready: this.localReady,
        rttMs: 0,
        jitterMs: 0,
        packetLoss: 0,
        isHost: this.role === 'host',
        connected: true,
        meta: this.localMeta,
      },
    ];
    for (const link of this.links.values()) {
      const tel = link.jitter.getTelemetry();
      list.push({
        peerId: link.peerId,
        slot: link.slot,
        handle: link.handle,
        did: link.did,
        avatar: link.avatar,
        ready: link.ready,
        rttMs: tel.rttMs,
        jitterMs: tel.jitterMs,
        packetLoss: tel.packetLoss,
        isHost: link.isHost,
        connected: link.connected,
        meta: link.meta,
      });
    }
    list.sort((a, b) => a.slot - b.slot);
    return list;
  }

  private allocateFreeSlot(): number {
    const maxSlots = Math.max(2, this.lobby?.maxPlayers ?? 16);
    const used = new Set<number>([0]);
    for (const link of this.links.values()) {
      used.add(link.slot);
    }
    if (this.pendingManualLink) {
      used.add(this.pendingManualLink.slot);
    }
    for (let slot = 1; slot < maxSlots; slot++) {
      if (!used.has(slot)) return slot;
    }
    return this.nextSlotCounter++;
  }

  // ==================== HOSTING ====================

  async hostAtprotoLobby(
    opts: HostLobbyOptions,
    handleFallback = 'HOST',
  ): Promise<SessionSnapshot> {
    await this.leave();
    this.refreshIdentity(handleFallback, opts.meta);
    const id = this.adapter.getIdentity();
    if (!id) {
      throw new Error('Sign in with Bluesky/ATProto to host a live SkyMatch room');
    }

    this.role = 'host';
    this.localSlot = 0;
    this.nextSlotCounter = 1;
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const record: LobbyRecord = {
      gameId: this.gameId,
      protocolVersion: this.protocolVersion,
      roomId: makeRoomId(this.gameId),
      title: opts.title ? sanitizeHandle(opts.title, 80) : undefined,
      hostHandle: id.handle,
      visibility: opts.visibility,
      transport: opts.transport ?? 'webrtc-star',
      region: opts.region ?? 'global',
      mode: opts.mode,
      mapId: opts.mapId,
      mapUri: opts.mapUri,
      playerCount: 1,
      maxPlayers: Math.max(2, Math.min(128, opts.maxPlayers)),
      botCount: opts.botCount,
      joinInProgress: opts.joinInProgress ?? true,
      status: 'waiting',
      quickPlay: opts.quickPlay,
      meta: opts.meta,
      createdAt: nowIso,
      heartbeatAt: nowIso,
      expiresAt: new Date(now + LOBBY_TTL_MS).toISOString(),
    };

    this.lobby = record;
    this.signalingState = 'Publishing live lobby to ATProto PDS...';
    this.emitState();

    const created = await this.adapter.createRecord(
      SKYMATCH_LOBBY_NSID,
      record as unknown as Record<string, unknown>,
    );
    this.lobbyUri = created.uri;
    this.lobbyRkey = created.rkey;
    const base =
      opts.inviteBaseUrl ??
      (typeof window !== 'undefined'
        ? window.location.origin + window.location.pathname
        : 'https://example.com/');
    const hashParam = opts.inviteHashParam ?? 'match';
    this.inviteUrl = `${base}#${hashParam}=${encodeURIComponent(created.uri)}`;
    this.signalingState = 'Live on ATProto Jetstream — accepting peers';

    await this.openSignalingJetstream();
    this.startPingLoop();
    this.startHeartbeatLoop();
    this.emitState();
    return this.getSnapshot();
  }

  async updateLobbyStatus(
    patch: Partial<
      Pick<
        LobbyRecord,
        | 'status'
        | 'mapId'
        | 'mapUri'
        | 'mode'
        | 'botCount'
        | 'meta'
        | 'visibility'
        | 'title'
        | 'region'
        | 'joinInProgress'
        | 'maxPlayers'
      >
    >,
  ): Promise<void> {
    if (this.role !== 'host' || !this.lobby) return;
    const connectedHumans = 1 + Array.from(this.links.values()).filter((l) => l.connected).length;
    this.lobby = {
      ...this.lobby,
      ...patch,
      playerCount: connectedHumans,
      heartbeatAt: new Date().toISOString(),
    };
    this.broadcastLobbyState(true);
    this.emitState();
    if (this.lobbyRkey && this.adapter.putRecord) {
      await this.adapter
        .putRecord(
          SKYMATCH_LOBBY_NSID,
          this.lobbyRkey,
          this.lobby as unknown as Record<string, unknown>,
        )
        .catch(() => {});
    }
  }

  updateLocalMeta(meta: Record<string, unknown>): void {
    this.localMeta = { ...this.localMeta, ...meta };
    if (this.role === 'host') {
      this.broadcastLobbyState(true);
    } else if (this.role === 'guest') {
      this.sendPeerUpdateToHost();
    }
    this.emitState();
  }

  setLocalReady(ready: boolean): void {
    this.localReady = ready;
    if (this.role === 'host') {
      this.broadcastLobbyState(true);
    } else if (this.role === 'guest') {
      this.sendPeerUpdateToHost();
    }
    this.emitState();
  }

  private sendPeerUpdateToHost(): void {
    for (const link of this.links.values()) {
      if (link.isHost) {
        this.sendInternalControl(link, {
          __skymatch: true,
          kind: 'peer_update',
          payload: {
            handle: this.localHandle,
            ready: this.localReady,
            meta: this.localMeta,
          },
        });
      }
    }
  }

  async createManualOfferCode(opts: {
    mode: string;
    mapId: string;
    maxPlayers?: number;
    handleFallback?: string;
    meta?: Record<string, unknown>;
  }): Promise<string> {
    if (this.role !== 'host') {
      await this.leave();
      this.refreshIdentity(opts.handleFallback ?? 'HOST', opts.meta);
      this.role = 'host';
      this.localSlot = 0;
      this.nextSlotCounter = 1;
      const nowIso = new Date().toISOString();
      this.lobby = {
        gameId: this.gameId,
        protocolVersion: this.protocolVersion,
        roomId: makeRoomId(this.gameId),
        hostHandle: this.localHandle,
        visibility: 'unlisted',
        transport: 'webrtc-star',
        mode: opts.mode,
        mapId: opts.mapId,
        playerCount: 1,
        maxPlayers: opts.maxPlayers ?? 10,
        joinInProgress: true,
        status: 'waiting',
        meta: opts.meta,
        createdAt: nowIso,
        heartbeatAt: nowIso,
        expiresAt: new Date(Date.now() + LOBBY_TTL_MS).toISOString(),
      };
      this.startPingLoop();
    }

    if (this.pendingManualLink && !this.pendingManualLink.connected) {
      try {
        this.pendingManualLink.pc.close();
      } catch {
        // ignore
      }
      this.pendingManualLink = null;
    }

    const slot = this.allocateFreeSlot();
    const peerId = makePeerId();
    const pc = this.createPeerConnection(peerId);
    const controlDc = pc.createDataChannel('control', { ordered: true });
    const realtimeDc = pc.createDataChannel('realtime', { ordered: false, maxRetransmits: 0 });
    const link = this.makeLink(peerId, slot, `GUEST ${slot}`, false, pc, controlDc, realtimeDc);
    this.wireChannels(link, controlDc, realtimeDc);
    this.pendingManualLink = link;

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc);

    const code = await encodeManualSignalCode({
      v: 1,
      kind: 'offer',
      gameId: this.gameId,
      protocolVersion: this.protocolVersion,
      roomId: this.lobby?.roomId ?? 'MANUAL',
      handle: this.localHandle,
      did: this.localDid,
      avatar: this.localAvatar,
      mode: opts.mode,
      mapId: opts.mapId,
      meta: opts.meta,
      sdp: pc.localDescription?.sdp ?? offer.sdp ?? '',
    });
    this.manualOfferCode = code;
    this.signalingState =
      'Manual invite offer ready — share SKM1: code and paste guest SKMA1: answer';
    this.emitState();
    return code;
  }

  async acceptManualAnswerCode(rawCode: string): Promise<void> {
    if (this.role !== 'host' || !this.pendingManualLink) {
      throw new Error('Create a manual offer before pasting an answer code');
    }
    const env = await decodeManualSignalCode(rawCode);
    if (env.kind !== 'answer') throw new Error('Expected SKMA1: answer code');
    if (env.gameId !== this.gameId) throw new Error(`Game mismatch (${env.gameId})`);
    if (this.lobby && env.roomId !== this.lobby.roomId) throw new Error('Room ID mismatch');

    const link = this.pendingManualLink;
    link.handle = env.handle;
    link.did = env.did;
    link.avatar = env.avatar;
    link.meta = env.meta;
    this.links.set(link.peerId, link);
    this.pendingManualLink = null;
    this.manualOfferCode = null;
    await link.pc.setRemoteDescription({ type: 'answer', sdp: env.sdp });
    this.emitState();
  }

  // ==================== JOINING ====================

  async joinAtprotoLobby(
    lobbyUri: string,
    opts?: { handleFallback?: string; meta?: Record<string, unknown> },
  ): Promise<SessionSnapshot> {
    await this.leave();
    this.refreshIdentity(opts?.handleFallback ?? 'GUEST', opts?.meta);
    const id = this.adapter.getIdentity();
    if (!id) {
      throw new Error('Sign in with Bluesky/ATProto to join an ATProto lobby');
    }

    this.role = 'guest';
    this.localSlot = 1;
    this.lobbyUri = lobbyUri;
    this.signalingState = 'Fetching live lobby record...';
    this.emitState();

    const fetched = await fetchAtUriLobbyRecord(lobbyUri, this.endpoints, this.fetchImpl);
    if (!fetched) {
      throw new Error('Lobby record not found or invalid');
    }
    if (fetched.record.gameId !== this.gameId) {
      throw new Error(
        `Lobby belongs to game "${fetched.record.gameId}", expected "${this.gameId}"`,
      );
    }
    if (Date.parse(fetched.record.expiresAt) <= Date.now()) {
      throw new Error('This live lobby has expired');
    }
    this.lobby = fetched.record;

    const hostPeerId = `host-${fetched.did}`;
    const pc = this.createPeerConnection(hostPeerId);
    const controlDc = pc.createDataChannel('control', { ordered: true });
    const realtimeDc = pc.createDataChannel('realtime', { ordered: false, maxRetransmits: 0 });
    const hostLink = this.makeLink(
      hostPeerId,
      0,
      fetched.record.hostHandle,
      true,
      pc,
      controlDc,
      realtimeDc,
      fetched.did,
    );
    this.wireChannels(hostLink, controlDc, realtimeDc);
    this.links.set(hostPeerId, hostLink);

    // Subscribe to Jetstream BEFORE creating our join_offer so we never miss a fast host answer
    await this.openSignalingJetstream();

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc);

    const sig = await this.adapter.createRecord(SKYMATCH_SIGNAL_NSID, {
      gameId: this.gameId,
      lobbyUri,
      targetDid: fetched.did,
      kind: 'join_offer',
      senderHandle: id.handle,
      sdp: pc.localDescription?.sdp ?? offer.sdp ?? '',
      meta: this.localMeta,
      createdAt: new Date().toISOString(),
    });
    this.trackOrDeleteSignalRkey(hostLink, sig.rkey);

    this.signalingState = `Waiting for @${fetched.record.hostHandle} WebRTC answer over Jetstream...`;
    this.emitState();
    return this.getSnapshot();
  }

  async joinManualOfferCode(
    rawCode: string,
    opts?: { handleFallback?: string; meta?: Record<string, unknown> },
  ): Promise<string> {
    await this.leave();
    this.refreshIdentity(opts?.handleFallback ?? 'GUEST', opts?.meta);
    const env = await decodeManualSignalCode(rawCode);
    if (env.kind !== 'offer') throw new Error('Expected SKM1: offer code');
    if (env.gameId !== this.gameId) throw new Error(`Game mismatch (${env.gameId})`);

    this.role = 'guest';
    this.localSlot = 1;
    const nowIso = new Date().toISOString();
    this.lobby = {
      gameId: env.gameId,
      protocolVersion: env.protocolVersion,
      roomId: env.roomId,
      hostHandle: env.handle,
      visibility: 'unlisted',
      transport: 'webrtc-star',
      mode: env.mode ?? 'default',
      mapId: env.mapId ?? 'default',
      playerCount: 1,
      maxPlayers: 8,
      joinInProgress: true,
      status: 'waiting',
      meta: env.meta,
      createdAt: nowIso,
      heartbeatAt: nowIso,
      expiresAt: new Date(Date.now() + LOBBY_TTL_MS).toISOString(),
    };
    const hostPeerId = `host-${env.roomId}`;
    const pc = this.createPeerConnection(hostPeerId);
    const hostLink = this.makeLink(hostPeerId, 0, env.handle, true, pc, null, null, env.did);
    pc.addEventListener('datachannel', (ev) => {
      if (ev.channel.label === 'control') {
        hostLink.controlDc = ev.channel;
        this.bindControlChannel(hostLink, ev.channel);
      } else if (ev.channel.label === 'realtime') {
        hostLink.realtimeDc = ev.channel;
        this.bindRealtimeChannel(hostLink, ev.channel);
      }
    });
    this.links.set(hostPeerId, hostLink);

    await pc.setRemoteDescription({ type: 'offer', sdp: env.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIceGathering(pc);

    const code = await encodeManualSignalCode({
      v: 1,
      kind: 'answer',
      gameId: this.gameId,
      protocolVersion: this.protocolVersion,
      roomId: env.roomId,
      handle: this.localHandle,
      did: this.localDid,
      avatar: this.localAvatar,
      meta: this.localMeta,
      sdp: pc.localDescription?.sdp ?? answer.sdp ?? '',
    });
    this.manualAnswerCode = code;
    this.signalingState = `Send SKMA1: answer code back to ${env.handle}`;
    this.emitState();
    return code;
  }

  // ==================== DATA TRANSMISSION ====================

  sendAppControl(payload: unknown, targetSlot?: number): void {
    const env: InternalEnvelope = { __skymatch: true, kind: 'app', payload };
    for (const link of this.links.values()) {
      if (targetSlot !== undefined && link.slot !== targetSlot) continue;
      this.sendInternalControl(link, env);
    }
  }

  broadcastAppControlExcept(payload: unknown, excludeSlot: number): void {
    const env: InternalEnvelope = { __skymatch: true, kind: 'app', payload };
    for (const link of this.links.values()) {
      if (link.slot === excludeSlot) continue;
      this.sendInternalControl(link, env);
    }
  }

  sendRealtimeBinary(buffer: ArrayBuffer, targetSlot?: number): void {
    for (const link of this.links.values()) {
      if (targetSlot !== undefined && link.slot !== targetSlot) continue;
      if (link.realtimeDc && link.realtimeDc.readyState === 'open') {
        try {
          link.realtimeDc.send(buffer);
        } catch {
          // Drop cleanly on SCTP backpressure
        }
      }
    }
  }

  broadcastRealtimeBinaryExcept(buffer: ArrayBuffer, excludeSlot: number): void {
    for (const link of this.links.values()) {
      if (link.slot === excludeSlot) continue;
      if (link.realtimeDc && link.realtimeDc.readyState === 'open') {
        try {
          link.realtimeDc.send(buffer);
        } catch {
          // Drop cleanly on SCTP backpressure
        }
      }
    }
  }

  async leave(): Promise<void> {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.signalWs) {
      try {
        this.signalWs.close();
      } catch {
        // ignore
      }
      this.signalWs = null;
    }
    if (this.pendingManualLink) {
      try {
        this.pendingManualLink.pc.close();
      } catch {
        // ignore
      }
      this.pendingManualLink = null;
    }
    for (const link of this.links.values()) {
      if (link.pendingTimeout !== undefined) clearTimeout(link.pendingTimeout);
      try {
        link.controlDc?.close();
        link.realtimeDc?.close();
        link.pc.close();
      } catch {
        // ignore
      }
    }
    this.links.clear();
    this.guestRemotePeers = [];
    this.processedSignalUris.clear();

    const rkeysToDelete = [...this.ownedSignalRkeys];
    this.ownedSignalRkeys = [];
    const lobbyKey = this.lobbyRkey;
    this.lobbyRkey = null;

    this.role = 'idle';
    this.lobby = null;
    this.lobbyUri = null;
    this.inviteUrl = null;
    this.manualOfferCode = null;
    this.manualAnswerCode = null;
    this.iceWarning = null;
    this.signalingState = 'Idle';
    this.emitState();

    if (lobbyKey) {
      void this.adapter.deleteRecord(SKYMATCH_LOBBY_NSID, lobbyKey).catch(() => {});
    }
    for (const rk of rkeysToDelete) {
      void this.adapter.deleteRecord(SKYMATCH_SIGNAL_NSID, rk).catch(() => {});
    }
  }

  // ==================== INTERNALS ====================

  private makeLink(
    peerId: string,
    slot: number,
    handle: string,
    isHost: boolean,
    pc: RTCPeerConnection,
    controlDc: RTCDataChannel | null,
    realtimeDc: RTCDataChannel | null,
    did?: string,
  ): PeerLink {
    return {
      peerId,
      slot,
      did,
      handle: sanitizeHandle(handle, 48) || 'PEER',
      ready: true,
      isHost,
      pc,
      controlDc,
      realtimeDc,
      connected: false,
      jitter: new AdaptiveJitterBuffer({ snapshotIntervalMs: 25 }),
    };
  }

  private createPeerConnection(peerId: string): RTCPeerConnection {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    pc.addEventListener('iceconnectionstatechange', () => {
      const state = pc.iceConnectionState;
      const link = this.links.get(peerId);
      if (state === 'failed') {
        this.iceWarning =
          'WebRTC ICE connection failed (strict symmetric NAT may require a TURN relay or dedicated server).';
        this.emitState();
      } else if ((state === 'disconnected' || state === 'closed') && link?.connected) {
        this.handleLinkClosed(link);
      }
    });
    return pc;
  }

  private wireChannels(
    link: PeerLink,
    controlDc: RTCDataChannel,
    realtimeDc: RTCDataChannel,
  ): void {
    this.bindControlChannel(link, controlDc);
    this.bindRealtimeChannel(link, realtimeDc);
  }

  private bindControlChannel(link: PeerLink, ch: RTCDataChannel): void {
    ch.addEventListener('open', () => {
      if (link.pendingTimeout !== undefined) {
        clearTimeout(link.pendingTimeout);
        link.pendingTimeout = undefined;
      }
      link.connected = true;
      this.iceWarning = null;

      // Immediately delete temporary PDS SDP signal record on connect
      if (link.pendingSignalRkey) {
        const rk = link.pendingSignalRkey;
        link.pendingSignalRkey = undefined;
        this.ownedSignalRkeys = this.ownedSignalRkeys.filter((k) => k !== rk);
        void this.adapter.deleteRecord(SKYMATCH_SIGNAL_NSID, rk).catch(() => {});
      }

      if (this.role === 'guest') {
        this.sendInternalControl(link, {
          __skymatch: true,
          kind: 'hello',
          payload: {
            handle: this.localHandle,
            did: this.localDid,
            avatar: this.localAvatar,
            meta: this.localMeta,
          },
        });
      } else {
        this.broadcastLobbyState();
      }

      this.callbacks.onPeerConnected?.(this.toSummary(link));
      this.emitState();
    });

    ch.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;
      const env = parsed as Partial<InternalEnvelope>;
      if (env.__skymatch !== true || typeof env.kind !== 'string') return;

      switch (env.kind) {
        case 'hello':
          if (this.role === 'host' && env.payload && typeof env.payload === 'object') {
            const p = env.payload as Record<string, unknown>;
            if (typeof p.handle === 'string')
              link.handle = sanitizeHandle(p.handle, 48) || link.handle;
            if (typeof p.did === 'string' && p.did.startsWith('did:'))
              link.did = p.did.slice(0, 128);
            if (typeof p.avatar === 'string')
              link.avatar = sanitizeAvatarUrl(p.avatar) ?? link.avatar;
            if (p.meta && typeof p.meta === 'object') link.meta = p.meta as Record<string, unknown>;
            this.broadcastLobbyState(true);
            this.emitState();
          }
          return;
        case 'peer_update':
          if (this.role === 'host' && env.payload && typeof env.payload === 'object') {
            const p = env.payload as Record<string, unknown>;
            if (typeof p.handle === 'string')
              link.handle = sanitizeHandle(p.handle, 48) || link.handle;
            if (typeof p.ready === 'boolean') link.ready = p.ready;
            if (p.meta && typeof p.meta === 'object') {
              link.meta = { ...link.meta, ...(p.meta as Record<string, unknown>) };
            }
            this.broadcastLobbyState(true);
            this.emitState();
          }
          return;
        case 'lobby_state':
          if (
            this.role === 'guest' &&
            link.isHost &&
            env.payload &&
            typeof env.payload === 'object'
          ) {
            const p = env.payload as {
              yourSlot?: number;
              peers?: PeerSummary[];
              lobby?: LobbyRecord;
            };
            if (typeof p.yourSlot === 'number' && Number.isInteger(p.yourSlot)) {
              this.localSlot = p.yourSlot;
            }
            if (Array.isArray(p.peers)) {
              this.guestRemotePeers = p.peers.slice(0, 64);
            }
            if (p.lobby && typeof p.lobby === 'object') {
              this.lobby = { ...p.lobby };
            }
            this.emitState();
          }
          return;
        case 'ping':
          if (env.payload && typeof (env.payload as { t0?: number }).t0 === 'number') {
            this.sendInternalControl(link, {
              __skymatch: true,
              kind: 'pong',
              payload: { t0: (env.payload as { t0: number }).t0 },
            });
          }
          return;
        case 'pong':
          if (env.payload && typeof (env.payload as { t0?: number }).t0 === 'number') {
            const t0 = (env.payload as { t0: number }).t0;
            if (link.lastPingT0 === t0) {
              link.lastPingT0 = undefined;
              link.jitter.recordRttSample(performance.now() - t0);
              if (this.role === 'host') {
                this.broadcastLobbyState(false);
              }
              this.emitState();
            }
          }
          return;
        case 'host_migrate':
          if (
            this.role === 'guest' &&
            link.isHost &&
            env.payload &&
            typeof env.payload === 'object'
          ) {
            const p = env.payload as { newHostDid?: string; newLobbyUri?: string };
            if (typeof p.newHostDid === 'string' && typeof p.newLobbyUri === 'string') {
              this.callbacks.onHostMigrated?.(p.newHostDid, p.newLobbyUri);
            }
          }
          return;
        case 'app':
          this.callbacks.onControlMessage(link.slot, env.payload, this.toSummary(link));
          return;
      }
    });

    ch.addEventListener('close', () => {
      if (link.connected) this.handleLinkClosed(link);
    });
  }

  private bindRealtimeChannel(link: PeerLink, ch: RTCDataChannel): void {
    ch.binaryType = 'arraybuffer';
    ch.addEventListener('message', (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      // Strict sender-slot binding: callback receives authenticated `link.slot`
      this.callbacks.onRealtimeBinary(link.slot, ev.data, this.toSummary(link));
    });
  }

  private handleLinkClosed(link: PeerLink): void {
    link.connected = false;
    this.links.delete(link.peerId);
    this.callbacks.onPeerDisconnected?.(this.toSummary(link));
    if (this.role === 'host') {
      this.broadcastLobbyState();
    }
    this.emitState();
  }

  private toSummary(link: PeerLink): PeerSummary {
    const tel = link.jitter.getTelemetry();
    return {
      peerId: link.peerId,
      slot: link.slot,
      handle: link.handle,
      did: link.did,
      avatar: link.avatar,
      ready: link.ready,
      rttMs: tel.rttMs,
      jitterMs: tel.jitterMs,
      packetLoss: tel.packetLoss,
      isHost: link.isHost,
      connected: link.connected,
      meta: link.meta,
    };
  }

  private sendInternalControl(link: PeerLink, env: InternalEnvelope): void {
    if (link.controlDc?.readyState !== 'open') return;
    try {
      link.controlDc.send(JSON.stringify(env));
    } catch {
      // ignore closed channel race
    }
  }

  private broadcastLobbyState(immediate = true): void {
    if (this.role !== 'host') return;
    const now = Date.now();
    if (!immediate && now - this.lastLobbyBroadcastMs < 1000) return;
    this.lastLobbyBroadcastMs = now;
    const peers = this.buildPeerList();
    if (this.lobby) {
      this.lobby.playerCount = peers.filter((p) => p.connected).length;
    }
    for (const link of this.links.values()) {
      this.sendInternalControl(link, {
        __skymatch: true,
        kind: 'lobby_state',
        payload: { yourSlot: link.slot, peers, lobby: this.lobby },
      });
    }
  }

  private trackOrDeleteSignalRkey(link: PeerLink, rkey: string): void {
    if (link.connected) {
      void this.adapter.deleteRecord(SKYMATCH_SIGNAL_NSID, rkey).catch(() => {});
      return;
    }
    this.ownedSignalRkeys.push(rkey);
    link.pendingSignalRkey = rkey;
  }

  private startPingLoop(): void {
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      const t0 = performance.now();
      for (const link of this.links.values()) {
        if (link.connected) {
          link.lastPingT0 = t0;
          this.sendInternalControl(link, { __skymatch: true, kind: 'ping', payload: { t0 } });
        }
      }
    }, 1000);
  }

  private startHeartbeatLoop(): void {
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.role === 'host') {
        void this.updateLobbyStatus({});
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  // ==================== JETSTREAM SDP SIGNALING ====================

  private openSignalingJetstream(): Promise<void> {
    if (!this.webSocketCtor) return Promise.resolve();
    if (this.signalWs) {
      try {
        this.signalWs.close();
      } catch {
        // ignore
      }
      this.signalWs = null;
    }
    const base = this.endpoints.jetstreamUrl ?? DEFAULT_JETSTREAM_URL;
    if (!base) return Promise.resolve();
    const sep = base.includes('?') ? '&' : '?';
    const ws = new this.webSocketCtor(
      `${base}${sep}wantedCollections=${encodeURIComponent(SKYMATCH_SIGNAL_NSID)}`,
    );
    this.signalWs = ws;
    ws.addEventListener('message', (ev) => {
      void this.handleSignalingFrame(String(ev.data));
    });
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 2500);
      ws.addEventListener('open', done, { once: true });
      ws.addEventListener('error', done, { once: true });
      ws.addEventListener('close', done, { once: true });
    });
  }

  async handleSignalingFrame(rawText: string): Promise<void> {
    let frame: {
      did?: string;
      kind?: string;
      commit?: {
        collection?: string;
        rkey?: string;
        operation?: string;
        record?: Record<string, unknown>;
      };
    };
    try {
      frame = JSON.parse(rawText);
    } catch {
      return;
    }
    if (frame.kind !== 'commit' || !frame.did || !frame.commit) return;
    const { collection, rkey, operation, record } = frame.commit;
    if (collection !== SKYMATCH_SIGNAL_NSID || operation !== 'create' || !rkey || !record) return;

    const signalUri = `at://${frame.did}/${collection}/${rkey}`;
    if (this.processedSignalUris.has(signalUri)) return;
    if (record.gameId !== this.gameId) return;
    if (!this.lobbyUri || record.lobbyUri !== this.lobbyUri) return;
    if (!this.localDid || record.targetDid !== this.localDid) return;
    const sdp = typeof record.sdp === 'string' ? record.sdp : '';
    if (!sdp.includes('v=0')) return;
    this.processedSignalUris.add(signalUri);

    const kind = record.kind;
    if (this.role === 'host' && kind === 'join_offer' && this.lobby) {
      const guestDid = frame.did;
      // Blocklist & social-graph access enforcement BEFORE answering SDP
      if (this.adapter.getBlockedDids) {
        const blocked = await this.adapter.getBlockedDids().catch(() => new Set<string>());
        if (blocked.has(guestDid)) return;
      }
      if (this.lobby.visibility === 'followers' || this.lobby.visibility === 'mutuals') {
        const followers = this.adapter.getFollowerDids
          ? await this.adapter.getFollowerDids().catch(() => new Set<string>())
          : new Set<string>();
        if (!followers.has(guestDid)) return;
        if (this.lobby.visibility === 'mutuals') {
          const follows = this.adapter.getFollowDids
            ? await this.adapter.getFollowDids().catch(() => new Set<string>())
            : new Set<string>();
          if (!follows.has(guestDid)) return;
        }
      }

      if (this.links.size + 1 >= this.lobby.maxPlayers) return;
      const pending = Array.from(this.links.values()).filter((l) => !l.connected).length;
      if (pending >= MAX_PENDING_HANDSHAKES) return;

      const peerId = `guest-${guestDid}`;
      if (this.links.has(peerId)) return;

      const slot = this.allocateFreeSlot();
      const pc = this.createPeerConnection(peerId);
      const senderHandle = typeof record.senderHandle === 'string' ? record.senderHandle : guestDid;
      const link = this.makeLink(peerId, slot, senderHandle, false, pc, null, null, guestDid);
      if (record.meta && typeof record.meta === 'object') {
        link.meta = record.meta as Record<string, unknown>;
      }
      link.pendingTimeout = setTimeout(() => {
        if (!link.connected && this.links.get(peerId) === link) {
          this.links.delete(peerId);
          try {
            link.pc.close();
          } catch {
            // ignore
          }
          if (link.pendingSignalRkey) {
            void this.adapter
              .deleteRecord(SKYMATCH_SIGNAL_NSID, link.pendingSignalRkey)
              .catch(() => {});
          }
          this.emitState();
        }
      }, ZOMBIE_ICE_TIMEOUT_MS);

      pc.addEventListener('datachannel', (ev) => {
        if (ev.channel.label === 'control') {
          link.controlDc = ev.channel;
          this.bindControlChannel(link, ev.channel);
        } else if (ev.channel.label === 'realtime') {
          link.realtimeDc = ev.channel;
          this.bindRealtimeChannel(link, ev.channel);
        }
      });
      this.links.set(peerId, link);

      try {
        await pc.setRemoteDescription({ type: 'offer', sdp });
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await waitForIceGathering(pc);
        const ans = await this.adapter.createRecord(SKYMATCH_SIGNAL_NSID, {
          gameId: this.gameId,
          lobbyUri: this.lobbyUri,
          targetDid: guestDid,
          kind: 'host_answer',
          senderHandle: this.localHandle,
          sdp: pc.localDescription?.sdp ?? answer.sdp ?? '',
          createdAt: new Date().toISOString(),
        });
        this.trackOrDeleteSignalRkey(link, ans.rkey);
      } catch {
        if (link.pendingTimeout !== undefined) clearTimeout(link.pendingTimeout);
        this.links.delete(peerId);
        try {
          pc.close();
        } catch {
          // ignore
        }
      }
      return;
    }

    // Guest receives Host's answer — CRITICAL: verify frame.did === hostLink.did!
    if (this.role === 'guest' && kind === 'host_answer') {
      const hostLink = Array.from(this.links.values()).find((l) => l.isHost);
      if (hostLink?.pc.signalingState !== 'have-local-offer') return;
      if (!hostLink.did || frame.did !== hostLink.did) return;
      await hostLink.pc.setRemoteDescription({ type: 'answer', sdp }).catch(() => {});
    }
  }
}
