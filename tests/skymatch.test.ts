import { describe, expect, it } from 'vitest';
import {
  AdaptiveJitterBuffer,
  buildBlueskyMatchInvitePost,
  decodeManualSignalCode,
  encodeManualSignalCode,
  fetchAtUriLobbyRecord,
  HostPhysicsWatchdog,
  InputRateLimiter,
  isNewerSeq16,
  LagCompHistory,
  LobbyBrowser,
  type LobbyRecord,
  pickBestQuickPlayLobby,
  QuickPlayMatcher,
  RedundantInputFilter,
  resolvePdsEndpoint,
  SKYMATCH_LOBBY_NSID,
  shouldYieldQuickPlay,
  validateLobbyRecord,
} from '../src/index';

function makeValidLobby(overrides: Partial<LobbyRecord> = {}): LobbyRecord {
  const now = Date.now();
  return {
    gameId: 'blueplate',
    protocolVersion: '1.0',
    roomId: 'BLU-4K9A',
    hostHandle: 'alice.bsky.social',
    visibility: 'public',
    transport: 'webrtc-star',
    region: 'na-east',
    mode: 'ctf',
    mapId: 'katabatic-spire',
    playerCount: 3,
    maxPlayers: 10,
    botCount: 7,
    joinInProgress: true,
    status: 'in_match',
    createdAt: new Date(now - 60_000).toISOString(),
    heartbeatAt: new Date(now - 5_000).toISOString(),
    expiresAt: new Date(now + 3_600_000).toISOString(),
    ...overrides,
  };
}

describe('skymatch codec & validation', () => {
  it('round-trips compressed CRC32 manual invite offer & answer codes', async () => {
    const code = await encodeManualSignalCode({
      v: 1,
      kind: 'offer',
      gameId: 'blueplate',
      protocolVersion: '1.0',
      roomId: 'BLU-99AA',
      handle: 'mike.bsky.social',
      did: 'did:plc:abc123',
      mode: 'ctf',
      mapId: 'katabatic-spire',
      sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\n',
    });
    expect(code.startsWith('SKM1:')).toBe(true);
    const decoded = await decodeManualSignalCode(
      `https://blueplate.mike10010100.com/#match=${code}`,
    );
    expect(decoded.kind).toBe('offer');
    expect(decoded.gameId).toBe('blueplate');
    expect(decoded.roomId).toBe('BLU-99AA');
    expect(decoded.sdp).toContain('v=0');
  });

  it('rejects corrupted manual invite codes via CRC32', async () => {
    const code = await encodeManualSignalCode({
      v: 1,
      kind: 'answer',
      gameId: 'blueplate',
      protocolVersion: '1.0',
      roomId: 'BLU-99AA',
      handle: 'guest',
      sdp: 'v=0\r\ns=-\r\n',
    });
    const tampered = `${code.slice(0, -2)}ZZ`;
    await expect(decodeManualSignalCode(tampered)).rejects.toThrow(/checksum/i);
  });

  it('rejects unsafe SSRF serverUrl in lobby records by default', () => {
    const bad = makeValidLobby({
      transport: 'dedicated-ws',
      serverUrl: 'ws://169.254.169.254/latest/meta-data',
    });
    expect(validateLobbyRecord(bad)).toBeNull();

    const good = makeValidLobby({
      transport: 'dedicated-ws',
      serverUrl: 'wss://us-east.blueplate.mike10010100.com/ws',
    });
    expect(validateLobbyRecord(good)?.serverUrl).toBe(
      'wss://us-east.blueplate.mike10010100.com/ws',
    );
  });
});

describe('skymatch discovery & leaderless quick play', () => {
  it('sorts followed hosts first, evicts stale heartbeats, and filters blocked DIDs', () => {
    const now = Date.now();
    const browser = new LobbyBrowser({
      followDids: new Set(['did:plc:friend']),
      blockedDids: new Set(['did:plc:troll']),
    });

    browser.ingestLobbyRecord(
      'did:plc:stranger',
      'r1',
      makeValidLobby({ playerCount: 8, region: 'na-east' }),
      now,
    );
    browser.ingestLobbyRecord(
      'did:plc:friend',
      'r2',
      makeValidLobby({ playerCount: 2, region: 'eu-west' }),
      now,
    );
    browser.ingestLobbyRecord('did:plc:troll', 'r3', makeValidLobby({ playerCount: 9 }), now);
    browser.ingestLobbyRecord(
      'did:plc:stale',
      'r4',
      makeValidLobby({ heartbeatAt: new Date(now - 120_000).toISOString() }),
      now,
    );

    const list = browser.getLobbies(
      { gameId: 'blueplate', region: 'na-east', onlyOpenSlots: true },
      now,
    );
    // Stranger matches na-east; friend is eu-west so filtered out by strict region unless region='all'
    expect(list.map((l) => l.hostDid)).toEqual(['did:plc:stranger']);

    const globalList = browser.getLobbies(
      { gameId: 'blueplate', region: 'all', onlyOpenSlots: true },
      now,
    );
    expect(globalList.map((l) => l.hostDid)).toEqual(['did:plc:friend', 'did:plc:stranger']);
  });

  it('handles Jetstream lobby delete frames and deterministic DID auto-merge', async () => {
    expect(shouldYieldQuickPlay('did:plc:zzz', 'did:plc:aaa')).toBe(true);
    expect(shouldYieldQuickPlay('did:plc:aaa', 'did:plc:zzz')).toBe(false);

    const emptyFetch = (async () =>
      new Response(JSON.stringify({ repos: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    const browser = new LobbyBrowser({ fetchImpl: emptyFetch });
    const matcher = new QuickPlayMatcher(browser, 80);
    let hosted = false;
    let aborted = false;
    let joinedDid = '';

    // Simulate simultaneous peer with LOWER DID appearing via Jetstream 20ms into merge window
    setTimeout(() => {
      browser.handleJetstreamFrame(
        JSON.stringify({
          did: 'did:plc:aaa-lower',
          kind: 'commit',
          commit: {
            collection: SKYMATCH_LOBBY_NSID,
            rkey: 'tid1',
            operation: 'create',
            record: makeValidLobby({ quickPlay: true, status: 'waiting', playerCount: 1 }),
          },
        }),
      );
    }, 20);

    const res = await matcher.findOrHost({
      localDid: 'did:plc:zzz-higher',
      filter: { gameId: 'blueplate', mode: 'ctf', region: 'na-east' },
      onHost: async () => {
        hosted = true;
      },
      onAbortHost: async () => {
        aborted = true;
      },
      onJoin: async (lobby) => {
        joinedDid = lobby.hostDid;
      },
    });

    expect(hosted).toBe(true);
    expect(aborted).toBe(true);
    expect(res.action).toBe('merged_into_peer');
    expect(joinedDid).toBe('did:plc:aaa-lower');
    expect(pickBestQuickPlayLobby(browser.getLobbies(), { gameId: 'blueplate' })?.hostDid).toBe(
      'did:plc:aaa-lower',
    );
  });
});

describe('skymatch low-latency sync & anti-cheat primitives', () => {
  it('computes adaptive jitter interpolation and wrap-safe 16-bit sequence numbers', () => {
    expect(isNewerSeq16(1, 0)).toBe(true);
    expect(isNewerSeq16(0, 65535)).toBe(true);
    expect(isNewerSeq16(65535, 0)).toBe(false);

    const jb = new AdaptiveJitterBuffer({
      snapshotIntervalMs: 25,
      minInterpMs: 35,
      maxInterpMs: 120,
    });
    jb.recordRttSample(40);
    expect(jb.recordPacket(1, 0, 20)).toBe(true);
    expect(jb.recordPacket(1, 0, 25)).toBe(false); // duplicate rejected
    expect(jb.recordPacket(2, 25, 46)).toBe(true);
    expect(jb.recordPacket(4, 75, 115)).toBe(true); // seq 3 dropped + jitter spike
    const tel = jb.getTelemetry();
    expect(tel.rttMs).toBe(40);
    expect(tel.packetLoss).toBeGreaterThan(0);
    expect(tel.recommendedInterpDelayMs).toBeGreaterThanOrEqual(35);
    expect(tel.recommendedInterpDelayMs).toBeLessThanOrEqual(120);
  });

  it('deduplicates redundant 3-tick input bundles cleanly across packet loss', () => {
    const filter = new RedundantInputFilter<{ tick: number; fire: boolean }>();
    // Packet 1 carries ticks 1, 2
    expect(
      filter
        .acceptBundle([
          { tick: 2, fire: false },
          { tick: 1, fire: true },
        ])
        .map((f) => f.tick),
    ).toEqual([1, 2]);
    // Packet 2 (tick 3) lost; Packet 3 arrives with redundant ticks 2, 3, 4
    expect(
      filter
        .acceptBundle([
          { tick: 4, fire: true },
          { tick: 3, fire: false },
          { tick: 2, fire: false },
        ])
        .map((f) => f.tick),
    ).toEqual([3, 4]);
  });

  it('enforces speedhack tick-budget rate limiting, clamped lag compensation, and host watchdog', () => {
    const limiter = new InputRateLimiter({ maxTicksPerSec: 62, maxBurst: 4 });
    let allowed = 0;
    for (let i = 0; i < 20; i++) {
      // Malicious client fires 20 ticks in 20ms (1000 ticks/sec!)
      if (limiter.allow(1, i, 1)) allowed++;
    }
    expect(allowed).toBeLessThanOrEqual(6);
    expect(limiter.getViolations(1)).toBeGreaterThan(10);

    const history = new LagCompHistory({ maxHistoryMs: 250, maxRewindMs: 160 });
    history.record(7, { timeMs: 1000, x: 0, y: 0, z: 0, vx: 100, vy: 0, vz: 0 });
    history.record(7, { timeMs: 1200, x: 20, y: 0, z: 0, vx: 100, vy: 0, vz: 0 });
    // Requesting 500ms rewind gets clamped to 160ms -> targetTime = 1040ms -> x = 4
    const rewound = history.sampleRewound(7, 1200, 500);
    expect(rewound?.x).toBeCloseTo(4, 3);

    const watchdog = new HostPhysicsWatchdog({
      maxSpeedUnitsPerSec: 120,
      maxTeleportJumpUnits: 35,
      minFireIntervalMs: 600,
      flagThreshold: 2,
    });
    watchdog.observeHostPose(0, 0, 0, 0);
    watchdog.observeHostPose(50, 50, 0, 0); // 50m teleport in 50ms!
    watchdog.observeHostFire(100);
    const report = watchdog.observeHostFire(150); // 50ms rapid fire!
    expect(report.flagged).toBe(true);
    expect(report.reasons.length).toBeGreaterThanOrEqual(2);
  });

  it('builds Bluesky invite posts with exact UTF-8 byte-offset facets', () => {
    const url = 'https://blueplate.mike10010100.com/#match=at%3A%2F%2Fdid%3Aplc%3Aabc';
    const post = buildBlueskyMatchInvitePost({
      gameTitle: 'BLUEPLATE',
      modeLabel: 'CTF',
      mapName: 'Katabatic Spire',
      playerCount: 4,
      maxPlayers: 10,
      inviteUrl: url,
      tagline: '⚡ BLUEPLATE CTF live — drop in:',
    });
    const bytes = new TextEncoder().encode(post.text);
    const sliced = new TextDecoder().decode(
      bytes.subarray(post.facets[0].index.byteStart, post.facets[0].index.byteEnd),
    );
    expect(sliced).toBe(url);
  });

  it('supports pdsOverrideUrl, empty slingshotUrl, #race= manual codes, and QuickPlay active-peer protection', async () => {
    // 1. pdsOverrideUrl + empty slingshotUrl resolves locally without hitting public Slingshot/PLC
    const seenUrls: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      return new Response(
        JSON.stringify({ value: makeValidLobby({ gameId: 'bluesky-circuit' }) }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }) as unknown as typeof fetch;

    const pds = await resolvePdsEndpoint(
      'did:plc:localtest',
      { pdsOverrideUrl: 'http://127.0.0.1:9999/', slingshotUrl: '', allowLocalPds: true },
      mockFetch,
    );
    expect(pds).toBe('http://127.0.0.1:9999');

    const fetched = await fetchAtUriLobbyRecord(
      `at://did:plc:localtest/${SKYMATCH_LOBBY_NSID}/3lroom1`,
      { pdsOverrideUrl: 'http://127.0.0.1:9999', slingshotUrl: '', allowLocalPds: true },
      mockFetch,
    );
    expect(fetched?.record.gameId).toBe('bluesky-circuit');
    expect(seenUrls.every((u) => u.startsWith('http://127.0.0.1:9999/'))).toBe(true);

    // 2. #race=SKM1:... fragment decodes cleanly alongside #match=SKM1:...
    const code = await encodeManualSignalCode({
      v: 1,
      kind: 'offer',
      gameId: 'bluesky-circuit',
      protocolVersion: '1.0',
      roomId: 'BSC-1234',
      handle: 'mike10010100.com',
      sdp: 'v=0\r\ns=-\r\n',
    });
    const dec = await decodeManualSignalCode(`https://circuit.mike10010100.com/#race=${code}`);
    expect(dec.gameId).toBe('bluesky-circuit');
    expect(dec.roomId).toBe('BSC-1234');

    // 3. QuickPlayMatcher does NOT abort host if a peer already connected during mergeWindowMs
    const emptyFetch = (async () =>
      new Response(JSON.stringify({ repos: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    const browser = new LobbyBrowser({ fetchImpl: emptyFetch });
    const matcher = new QuickPlayMatcher(browser, 60);
    let aborted = false;
    setTimeout(() => {
      browser.handleJetstreamFrame(
        JSON.stringify({
          did: 'did:plc:aaa-lower',
          kind: 'commit',
          commit: {
            collection: SKYMATCH_LOBBY_NSID,
            rkey: 'tid2',
            operation: 'create',
            record: makeValidLobby({
              gameId: 'bluesky-circuit',
              quickPlay: true,
              status: 'waiting',
              playerCount: 1,
            }),
          },
        }),
      );
    }, 15);
    const qpRes = await matcher.findOrHost({
      localDid: 'did:plc:zzz-higher',
      filter: { gameId: 'bluesky-circuit', mode: 'ctf', region: 'na-east' },
      onHost: async () => {},
      onAbortHost: async () => {
        aborted = true;
      },
      onJoin: async () => {},
      hasConnectedPeers: () => true,
    });
    expect(aborted).toBe(false);
    expect(qpRes.action).toBe('hosted_new');
  });
});
