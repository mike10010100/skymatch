import { type LobbyBrowser, matchesFilter, sortDiscoveredLobbies } from './discovery';
import type { DiscoveredLobby, MatchmakingFilter } from './types';

/**
 * Deterministic leaderless tie-breaker for simultaneous Quick Play hosts:
 * the peer with the lexicographically HIGHER DID yields and joins the LOWER DID's room.
 * Total ordering guarantees convergence with zero central matchmaker.
 */
export function shouldYieldQuickPlay(localDid: string, remoteDid: string): boolean {
  if (localDid === remoteDid) return false;
  return localDid > remoteDid;
}

/**
 * Pick the highest-priority compatible open lobby from a discovered list.
 */
export function pickBestQuickPlayLobby(
  lobbies: DiscoveredLobby[],
  filter: MatchmakingFilter,
): DiscoveredLobby | null {
  const strictFilter: MatchmakingFilter = {
    ...filter,
    onlyOpenSlots: true,
    allowInProgress: filter.allowInProgress ?? true,
  };
  const candidates = sortDiscoveredLobbies(
    lobbies.filter((l) => matchesFilter(l, strictFilter)),
    filter.region,
  );
  return candidates[0] ?? null;
}

export interface QuickPlayResult {
  action: 'joined_existing' | 'hosted_new' | 'merged_into_peer';
  lobby?: DiscoveredLobby;
}

/**
 * Leaderless Decentralized Quick Play Coordinator:
 * 1. Scans active ATProto lobbies matching the player's filter.
 * 2. Joins immediately if an open room exists.
 * 3. Otherwise hosts a new `quickPlay: true` room and watches for `mergeWindowMs` (default 3s):
 *    if another simultaneous Quick-Play host with a lexicographically lower DID appears,
 *    automatically tears down our empty room and merges into theirs!
 */
export class QuickPlayMatcher {
  private readonly browser: LobbyBrowser;
  private readonly mergeWindowMs: number;

  constructor(browser: LobbyBrowser, mergeWindowMs = 3000) {
    this.browser = browser;
    this.mergeWindowMs = mergeWindowMs;
  }

  async findOrHost(params: {
    localDid: string;
    filter: MatchmakingFilter;
    onJoin: (lobby: DiscoveredLobby) => Promise<void>;
    onHost: () => Promise<void>;
    onAbortHost: () => Promise<void>;
    hasConnectedPeers?: () => boolean;
  }): Promise<QuickPlayResult> {
    const existing = await this.browser
      .refresh(params.filter)
      .catch(() => this.browser.getLobbies(params.filter));
    const best = pickBestQuickPlayLobby(existing, params.filter);
    if (best && best.hostDid !== params.localDid) {
      await params.onJoin(best);
      return { action: 'joined_existing', lobby: best };
    }

    await params.onHost();

    // Watch live browser updates during mergeWindowMs for simultaneous Quick-Play split-brain
    const mergeTarget = await new Promise<DiscoveredLobby | null>((resolve) => {
      let settled = false;
      const finish = (target: DiscoveredLobby | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsub();
        resolve(target);
      };
      const check = (lobbies: DiscoveredLobby[]) => {
        if (params.hasConnectedPeers?.()) {
          finish(null);
          return;
        }
        const rival = lobbies.find(
          (l) =>
            l.hostDid !== params.localDid &&
            l.record.quickPlay === true &&
            matchesFilter(l, { ...params.filter, onlyOpenSlots: true }) &&
            shouldYieldQuickPlay(params.localDid, l.hostDid),
        );
        if (rival) finish(rival);
      };
      const unsub = this.browser.subscribe(check);
      const timer = setTimeout(() => finish(null), this.mergeWindowMs);
      check(this.browser.getLobbies(params.filter));
    });

    if (mergeTarget && !params.hasConnectedPeers?.()) {
      await params.onAbortHost();
      await params.onJoin(mergeTarget);
      return { action: 'merged_into_peer', lobby: mergeTarget };
    }

    return { action: 'hosted_new' };
  }
}
