export const SKYMATCH_LOBBY_NSID = 'com.mike10010100.skymatch.lobby';
export const SKYMATCH_SIGNAL_NSID = 'com.mike10010100.skymatch.signal';
export const SKYMATCH_PROTOCOL_VERSION = '1.0';

export const DEFAULT_RELAY_URL = 'https://relay1.us-east.bsky.network';
export const DEFAULT_SLINGSHOT_URL = 'https://slingshot.microcosm.blue';
export const DEFAULT_JETSTREAM_URL = 'wss://jetstream2.us-east.bsky.network/subscribe';
export const DEFAULT_PUBLIC_APPVIEW = 'https://public.api.bsky.app';
export const DEFAULT_PLC_DIRECTORY = 'https://plc.directory';

export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export type LobbyVisibility = 'public' | 'followers' | 'mutuals' | 'unlisted';
export type LobbyTransport = 'webrtc-star' | 'webrtc-mesh' | 'dedicated-ws' | 'dedicated-wt';
export type LobbyStatus = 'waiting' | 'in_match' | 'ending';
export type SignalKind = 'join_offer' | 'host_answer';
export type SessionRole = 'idle' | 'host' | 'guest';

export interface SkyMatchEndpoints {
  relayUrl?: string;
  slingshotUrl?: string;
  jetstreamUrl?: string;
  publicAppViewUrl?: string;
  plcDirectoryUrl?: string;
  appViewUrl?: string;
  pdsOverrideUrl?: string;
  allowLocalPds?: boolean;
  iceServers?: RTCIceServer[];
}

export interface SkyMatchIdentity {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
  pdsUrl: string;
}

/**
 * Pluggable ATProto adapter so SkyMatch works with `@atproto/oauth-client-browser`,
 * app-password sessions, `skyauth` bots, or mock in-memory harnesses in tests.
 */
export interface AtprotoRecordAdapter {
  getIdentity(): SkyMatchIdentity | null;
  createRecord(
    collection: string,
    record: Record<string, unknown>,
  ): Promise<{ uri: string; cid: string; rkey: string }>;
  putRecord?(
    collection: string,
    rkey: string,
    record: Record<string, unknown>,
  ): Promise<{ uri: string; cid: string; rkey: string }>;
  deleteRecord(collection: string, rkey: string): Promise<void>;
  getFollowDids?(): Promise<Set<string>>;
  getFollowerDids?(): Promise<Set<string>>;
  getBlockedDids?(): Promise<Set<string>>;
}

export interface LobbyRecord {
  gameId: string;
  protocolVersion: string;
  roomId: string;
  title?: string;
  hostHandle: string;
  visibility: LobbyVisibility;
  transport: LobbyTransport;
  serverUrl?: string;
  region?: string;
  mode: string;
  mapId: string;
  mapUri?: string;
  playerCount: number;
  maxPlayers: number;
  botCount?: number;
  joinInProgress: boolean;
  status: LobbyStatus;
  quickPlay?: boolean;
  ranked?: boolean;
  meta?: Record<string, unknown>;
  createdAt: string;
  heartbeatAt: string;
  expiresAt: string;
}

export interface SignalRecord {
  gameId: string;
  lobbyUri: string;
  targetDid: string;
  kind: SignalKind;
  senderHandle: string;
  sdp: string;
  meta?: Record<string, unknown>;
  createdAt: string;
}

export interface DiscoveredLobby {
  uri: string;
  hostDid: string;
  rkey: string;
  record: LobbyRecord;
  isFollowedHost: boolean;
  isDedicated: boolean;
  lastSeenMs: number;
}

export interface MatchmakingFilter {
  gameId: string;
  protocolVersion?: string;
  region?: string;
  mode?: string;
  mapId?: string;
  onlyOpenSlots?: boolean;
  allowInProgress?: boolean;
  onlyFollowed?: boolean;
  includeDedicated?: boolean;
  includeP2p?: boolean;
}

export interface PeerSummary {
  peerId: string;
  slot: number;
  handle: string;
  did?: string;
  avatar?: string;
  ready: boolean;
  rttMs: number;
  jitterMs: number;
  packetLoss: number;
  isHost: boolean;
  connected: boolean;
  meta?: Record<string, unknown>;
}

export interface SessionSnapshot {
  role: SessionRole;
  gameId: string;
  roomId: string;
  lobbyUri: string | null;
  inviteUrl: string | null;
  manualOfferCode: string | null;
  manualAnswerCode: string | null;
  localSlot: number;
  peers: PeerSummary[];
  lobby: LobbyRecord | null;
  signalingState: string;
  iceWarning: string | null;
  connectedPeerCount: number;
  averageRttMs: number;
}

export interface ManualSignalEnvelope {
  v: 1;
  kind: 'offer' | 'answer';
  gameId: string;
  protocolVersion: string;
  roomId: string;
  handle: string;
  did?: string;
  avatar?: string;
  mode?: string;
  mapId?: string;
  meta?: Record<string, unknown>;
  sdp: string;
}

export interface BlueskyFacet {
  index: { byteStart: number; byteEnd: number };
  features: Array<{ $type: 'app.bsky.richtext.facet#link'; uri: string }>;
}
