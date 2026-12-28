import { isSafePublicUrl, parseAtUri, readBoundedJson, validateLobbyRecord } from './codec';
import {
  DEFAULT_JETSTREAM_URL,
  DEFAULT_PLC_DIRECTORY,
  DEFAULT_RELAY_URL,
  DEFAULT_SLINGSHOT_URL,
  type DiscoveredLobby,
  type LobbyRecord,
  type MatchmakingFilter,
  SKYMATCH_LOBBY_NSID,
  type SkyMatchEndpoints,
} from './types';

export const DEFAULT_HEARTBEAT_STALE_MS = 90_000;
const PDS_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_CONCURRENT_PDS_FETCHES = 6;

export interface LobbyBrowserOptions {
  endpoints?: SkyMatchEndpoints;
  heartbeatStaleMs?: number;
  followDids?: Set<string>;
  blockedDids?: Set<string>;
  fetchImpl?: typeof fetch;
  webSocketCtor?: typeof WebSocket;
}

export function isLobbyFresh(
  record: LobbyRecord,
  nowMs = Date.now(),
  staleMs = DEFAULT_HEARTBEAT_STALE_MS,
): boolean {
  const expMs = Date.parse(record.expiresAt);
  if (Number.isFinite(expMs) && expMs <= nowMs) return false;
  const hbMs = Date.parse(record.heartbeatAt);
  if (!Number.isFinite(hbMs) || nowMs - hbMs > staleMs) return false;
  return true;
}

export function matchesFilter(lobby: DiscoveredLobby, filter: MatchmakingFilter): boolean {
  const r = lobby.record;
  if (r.gameId !== filter.gameId) return false;
  if (filter.protocolVersion && r.protocolVersion !== filter.protocolVersion) return false;
  if (filter.mode && r.mode !== filter.mode) return false;
  if (filter.mapId && r.mapId !== filter.mapId) return false;
  if (
    filter.region &&
    filter.region !== 'all' &&
    r.region &&
    r.region !== 'global' &&
    r.region !== filter.region
  ) {
    return false;
  }
  if (filter.onlyOpenSlots && r.playerCount >= r.maxPlayers) return false;
  if (filter.allowInProgress === false && r.status === 'in_match') return false;
  if (r.status === 'in_match' && !r.joinInProgress) return false;
  if (r.status === 'ending') return false;
  if (filter.onlyFollowed && !lobby.isFollowedHost) return false;
  if (filter.includeDedicated === false && lobby.isDedicated) return false;
  if (filter.includeP2p === false && !lobby.isDedicated) return false;
  return true;
}

export function sortDiscoveredLobbies(
  lobbies: DiscoveredLobby[],
  preferredRegion?: string,
): DiscoveredLobby[] {
  return [...lobbies].sort((a, b) => {
    // 1. Followed Bluesky hosts first
    if (a.isFollowedHost !== b.isFollowedHost) return a.isFollowedHost ? -1 : 1;
    // 2. Preferred geographic region next
    if (preferredRegion) {
      const aReg = a.record.region === preferredRegion ? 1 : 0;
      const bReg = b.record.region === preferredRegion ? 1 : 0;
      if (aReg !== bReg) return bReg - aReg;
    }
    // 3. Dedicated servers & rooms with open slots and active players
    const aHasOpen = a.record.playerCount < a.record.maxPlayers ? 1 : 0;
    const bHasOpen = b.record.playerCount < b.record.maxPlayers ? 1 : 0;
    if (aHasOpen !== bHasOpen) return bHasOpen - aHasOpen;
    if (a.record.playerCount !== b.record.playerCount) {
      return b.record.playerCount - a.record.playerCount;
    }
    return b.lastSeenMs - a.lastSeenMs;
  });
}

const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export async function resolvePdsEndpoint(
  did: string,
  endpoints: SkyMatchEndpoints = {},
  fetchImpl: typeof fetch = defaultFetch,
): Promise<string | null> {
  if (
    endpoints.pdsOverrideUrl &&
    isSafePublicUrl(endpoints.pdsOverrideUrl, Boolean(endpoints.allowLocalPds))
  ) {
    return endpoints.pdsOverrideUrl.replace(/\/+$/, '');
  }

  const slingshot = (endpoints.slingshotUrl ?? DEFAULT_SLINGSHOT_URL).replace(/\/+$/, '');
  if (slingshot) {
    try {
      const res = await fetchImpl(
        `${slingshot}/xrpc/com.bad-example.identity.resolveMiniDoc?identifier=${encodeURIComponent(did)}`,
        { signal: AbortSignal.timeout(4500) },
      );
      if (res.ok) {
        const doc = await readBoundedJson<{ pds?: string }>(res, 32 * 1024);
        if (doc.pds && isSafePublicUrl(doc.pds, Boolean(endpoints.allowLocalPds))) {
          return doc.pds.replace(/\/+$/, '');
        }
      }
    } catch {
      // Fall through to PLC / did:web
    }
  }

  if (did.startsWith('did:plc:')) {
    const plc = (endpoints.plcDirectoryUrl ?? DEFAULT_PLC_DIRECTORY).replace(/\/+$/, '');
    if (!plc) return null;
    try {
      const res = await fetchImpl(`${plc}/${encodeURIComponent(did)}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const doc = await readBoundedJson<{
          service?: Array<{ id?: string; type?: string; serviceEndpoint?: string }>;
        }>(res, 64 * 1024);
        const svc = doc.service?.find(
          (s) => s.id === '#atproto_pds' || s.type === 'AtprotoPersonalDataServer',
        );
        if (
          svc?.serviceEndpoint &&
          isSafePublicUrl(svc.serviceEndpoint, Boolean(endpoints.allowLocalPds))
        ) {
          return svc.serviceEndpoint.replace(/\/+$/, '');
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function fetchAtUriLobbyRecord(
  atUri: string,
  endpoints: SkyMatchEndpoints = {},
  fetchImpl: typeof fetch = defaultFetch,
): Promise<{ did: string; rkey: string; record: LobbyRecord } | null> {
  const parsed = parseAtUri(atUri);
  if (!parsed || parsed.collection !== SKYMATCH_LOBBY_NSID) return null;

  const qs = new URLSearchParams({
    repo: parsed.did,
    collection: parsed.collection,
    rkey: parsed.rkey,
  });

  // Fast edge cache via Slingshot first
  const slingshot = (endpoints.slingshotUrl ?? DEFAULT_SLINGSHOT_URL).replace(/\/+$/, '');
  if (slingshot) {
    try {
      const res = await fetchImpl(`${slingshot}/xrpc/com.atproto.repo.getRecord?${qs.toString()}`, {
        signal: AbortSignal.timeout(4500),
      });
      if (res.ok) {
        const data = await readBoundedJson<{ value?: unknown }>(res, 64 * 1024);
        const valid = validateLobbyRecord(data.value, Boolean(endpoints.allowLocalPds));
        if (valid) return { did: parsed.did, rkey: parsed.rkey, record: valid };
      }
    } catch {
      // Fall back to direct PDS
    }
  }

  const pds = await resolvePdsEndpoint(parsed.did, endpoints, fetchImpl);
  if (!pds) return null;
  const res = await fetchImpl(`${pds}/xrpc/com.atproto.repo.getRecord?${qs.toString()}`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return null;
  const data = await readBoundedJson<{ value?: unknown }>(res, 64 * 1024);
  const valid = validateLobbyRecord(data.value, Boolean(endpoints.allowLocalPds));
  return valid ? { did: parsed.did, rkey: parsed.rkey, record: valid } : null;
}

/**
 * Decentralized ATProto Public Server Browser:
 * - Tier 0: Relay `listReposByCollection` + bounded PDS worker pool + live Jetstream stream.
 * - Tier 1: Optional `skybase` Micro-AppView (`endpoints.appViewUrl`) with automatic Tier 0 fallback.
 */
export class LobbyBrowser {
  private readonly endpoints: SkyMatchEndpoints;
  private readonly heartbeatStaleMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketCtor: typeof WebSocket | undefined;

  private followDids: Set<string>;
  private blockedDids: Set<string>;
  private lobbies = new Map<string, DiscoveredLobby>();
  private pdsCooldowns = new Map<string, number>();
  private ws: WebSocket | null = null;
  private listeners = new Set<(lobbies: DiscoveredLobby[]) => void>();

  constructor(opts?: LobbyBrowserOptions) {
    this.endpoints = opts?.endpoints ?? {};
    this.heartbeatStaleMs = opts?.heartbeatStaleMs ?? DEFAULT_HEARTBEAT_STALE_MS;
    this.followDids = opts?.followDids ?? new Set<string>();
    this.blockedDids = opts?.blockedDids ?? new Set<string>();
    this.fetchImpl = opts?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.webSocketCtor =
      opts?.webSocketCtor ?? (typeof WebSocket !== 'undefined' ? WebSocket : undefined);
  }

  setSocialSets(followDids: Set<string>, blockedDids: Set<string>): void {
    this.followDids = followDids;
    this.blockedDids = blockedDids;
    for (const [uri, entry] of this.lobbies) {
      if (this.blockedDids.has(entry.hostDid)) {
        this.lobbies.delete(uri);
      } else {
        entry.isFollowedHost = this.followDids.has(entry.hostDid);
      }
    }
    this.notify();
  }

  subscribe(listener: (lobbies: DiscoveredLobby[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getLobbies(filter?: MatchmakingFilter, nowMs = Date.now()): DiscoveredLobby[] {
    this.pruneStale(nowMs);
    const all = Array.from(this.lobbies.values());
    const filtered = filter ? all.filter((l) => matchesFilter(l, filter)) : all;
    return sortDiscoveredLobbies(filtered, filter?.region);
  }

  pruneStale(nowMs = Date.now()): number {
    let removed = 0;
    for (const [uri, entry] of this.lobbies) {
      if (
        this.blockedDids.has(entry.hostDid) ||
        !isLobbyFresh(entry.record, nowMs, this.heartbeatStaleMs)
      ) {
        this.lobbies.delete(uri);
        removed++;
      }
    }
    return removed;
  }

  ingestLobbyRecord(
    hostDid: string,
    rkey: string,
    rawRecord: unknown,
    nowMs = Date.now(),
  ): DiscoveredLobby | null {
    if (this.blockedDids.has(hostDid)) return null;
    const valid = validateLobbyRecord(rawRecord, Boolean(this.endpoints.allowLocalPds));
    if (!valid || !isLobbyFresh(valid, nowMs, this.heartbeatStaleMs)) return null;
    if (valid.visibility === 'unlisted') return null;

    const uri = `at://${hostDid}/${SKYMATCH_LOBBY_NSID}/${rkey}`;
    const entry: DiscoveredLobby = {
      uri,
      hostDid,
      rkey,
      record: valid,
      isFollowedHost: this.followDids.has(hostDid),
      isDedicated: valid.transport === 'dedicated-ws' || valid.transport === 'dedicated-wt',
      lastSeenMs: nowMs,
    };
    this.lobbies.set(uri, entry);
    this.notify();
    return entry;
  }

  removeLobbyUri(uri: string): void {
    if (this.lobbies.delete(uri)) {
      this.notify();
    }
  }

  /**
   * Perform a bounded discovery refresh (Tier 1 AppView if configured, else Tier 0 Relay + PDS pool).
   */
  async refresh(filter: MatchmakingFilter, maxRepos = 36): Promise<DiscoveredLobby[]> {
    // Tier 1 fast path (optional skybase Micro-AppView)
    if (this.endpoints.appViewUrl) {
      try {
        const base = this.endpoints.appViewUrl.replace(/\/+$/, '');
        const qs = new URLSearchParams({ gameId: filter.gameId });
        if (filter.region) qs.set('region', filter.region);
        if (filter.mode) qs.set('mode', filter.mode);
        const res = await this.fetchImpl(`${base}/v1/skymatch/lobbies?${qs.toString()}`, {
          signal: AbortSignal.timeout(4000),
        });
        if (res.ok) {
          const data = await readBoundedJson<{
            lobbies?: Array<{ did: string; rkey: string; record: unknown }>;
          }>(res);
          const now = Date.now();
          for (const item of data.lobbies ?? []) {
            this.ingestLobbyRecord(item.did, item.rkey, item.record, now);
          }
          return this.getLobbies(filter, now);
        }
      } catch {
        // Transparently fall back to Tier 0 zero-server discovery
      }
    }

    // Tier 0: Pure client-side Bluesky Relay + bounded PDS fetch pool
    const relayBase = (this.endpoints.relayUrl ?? DEFAULT_RELAY_URL).replace(/\/+$/, '');
    const qs = new URLSearchParams({
      collection: SKYMATCH_LOBBY_NSID,
      limit: String(Math.max(10, Math.min(200, maxRepos * 2))),
    });
    const res = await this.fetchImpl(
      `${relayBase}/xrpc/com.atproto.sync.listReposByCollection?${qs.toString()}`,
      { signal: AbortSignal.timeout(6000) },
    );
    if (!res.ok) {
      throw new Error(`Relay listReposByCollection returned HTTP ${res.status}`);
    }
    const body = await readBoundedJson<{ repos?: Array<{ did?: string }> }>(res);
    const dids = (body.repos ?? [])
      .map((r) => r.did)
      .filter(
        (d): d is string =>
          typeof d === 'string' && d.startsWith('did:') && !this.blockedDids.has(d),
      );

    // Prioritize followed DIDs first
    dids.sort((a, b) => {
      const af = this.followDids.has(a) ? 1 : 0;
      const bf = this.followDids.has(b) ? 1 : 0;
      return bf - af;
    });

    const queue = dids.slice(0, maxRepos);
    let idx = 0;
    const worker = async () => {
      while (idx < queue.length) {
        const did = queue[idx++];
        await this.syncHostRepo(did);
      }
    };
    const workers = Array.from({ length: Math.min(MAX_CONCURRENT_PDS_FETCHES, queue.length) }, () =>
      worker(),
    );
    await Promise.all(workers);

    return this.getLobbies(filter);
  }

  private async syncHostRepo(did: string): Promise<void> {
    const pds = await resolvePdsEndpoint(did, this.endpoints, this.fetchImpl);
    if (!pds) return;
    const now = Date.now();
    const cooledUntil = this.pdsCooldowns.get(pds) ?? 0;
    if (cooledUntil > now) return;

    const qs = new URLSearchParams({
      repo: did,
      collection: SKYMATCH_LOBBY_NSID,
      limit: '5',
    });
    try {
      const res = await this.fetchImpl(
        `${pds}/xrpc/com.atproto.repo.listRecords?${qs.toString()}`,
        {
          signal: AbortSignal.timeout(5000),
        },
      );
      if (res.status === 429) {
        this.pdsCooldowns.set(pds, now + PDS_COOLDOWN_MS);
        return;
      }
      if (!res.ok) return;
      const body = await readBoundedJson<{
        records?: Array<{ uri?: string; value?: unknown }>;
      }>(res);
      for (const rec of body.records ?? []) {
        if (!rec.uri) continue;
        const parsed = parseAtUri(rec.uri);
        if (!parsed) continue;
        this.ingestLobbyRecord(parsed.did, parsed.rkey, rec.value, now);
      }
    } catch {
      // Skip unreachable PDS without failing discovery
    }
  }

  isLiveStreaming(): boolean {
    return (
      this.ws !== null &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    );
  }

  startLiveStream(): void {
    if (!this.webSocketCtor) return;
    if (this.isLiveStreaming()) return;
    this.stopLiveStream();
    const base = this.endpoints.jetstreamUrl ?? DEFAULT_JETSTREAM_URL;
    if (!base) return;
    const sep = base.includes('?') ? '&' : '?';
    const url = `${base}${sep}wantedCollections=${encodeURIComponent(SKYMATCH_LOBBY_NSID)}`;
    const ws = new this.webSocketCtor(url);
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      this.handleJetstreamFrame(String(ev.data));
    });
    ws.addEventListener('close', () => {
      if (this.ws === ws) this.ws = null;
    });
  }

  handleJetstreamFrame(rawText: string, nowMs = Date.now()): void {
    let frame: {
      did?: string;
      kind?: string;
      commit?: {
        collection?: string;
        rkey?: string;
        operation?: string;
        record?: unknown;
      };
    };
    try {
      frame = JSON.parse(rawText);
    } catch {
      return;
    }
    if (frame.kind !== 'commit' || !frame.did || !frame.commit) return;
    const { collection, rkey, operation, record } = frame.commit;
    if (collection !== SKYMATCH_LOBBY_NSID || !rkey) return;
    const uri = `at://${frame.did}/${collection}/${rkey}`;
    if (operation === 'delete') {
      this.removeLobbyUri(uri);
    } else if (operation === 'create' || operation === 'update') {
      this.ingestLobbyRecord(frame.did, rkey, record, nowMs);
    }
  }

  stopLiveStream(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private notify(): void {
    const snap = Array.from(this.lobbies.values());
    for (const fn of this.listeners) {
      fn(snap);
    }
  }
}
