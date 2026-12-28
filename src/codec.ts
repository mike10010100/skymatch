import type { LobbyRecord, ManualSignalEnvelope } from './types';

export const MANUAL_OFFER_PREFIX = 'SKM1:';
export const MANUAL_ANSWER_PREFIX = 'SKMA1:';
const MAX_INVITE_CODE_LEN = 24_000;
const MAX_INFLATE_BYTES = 64 * 1024;
const MAX_JSON_BYTES = 512 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const bin = atob(padded + '='.repeat(padLen));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export async function deflateRaw(
  input: Uint8Array,
): Promise<{ bytes: Uint8Array; compressed: boolean }> {
  if (typeof CompressionStream === 'undefined') {
    return { bytes: input, compressed: false };
  }
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  // Start draining readable BEFORE writing so Chromium's CompressionStream never backpressure-deadlocks!
  const readPromise = new Response(cs.readable).arrayBuffer();
  const writePromise = writer.write(copy).then(() => writer.close());
  const [ab] = await Promise.all([readPromise, writePromise]);
  return { bytes: new Uint8Array(ab), compressed: true };
}

export async function inflateRawBounded(
  input: Uint8Array,
  maxBytes = MAX_INFLATE_BYTES,
  errorMsg = 'Compressed payload exceeded safety cap',
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream unavailable in this runtime');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const writePromise = writer.write(copy).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          throw new Error(errorMsg);
        }
        chunks.push(value);
      }
    }
    await writePromise;
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    out.set(chunk, off);
    off += chunk.byteLength;
  }
  return out;
}

export function sanitizeHandle(raw: string, maxLen = 64): string {
  const s = String(raw);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) {
      continue;
    }
    out += s[i];
  }
  return out.trim().slice(0, maxLen);
}

export function sanitizeAvatarUrl(url?: string | null): string | undefined {
  if (!url || typeof url !== 'string') return undefined;
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && u.hostname === 'cdn.bsky.app') {
      return u.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function isSafePublicUrl(rawUrl: string, allowLocal = false): boolean {
  try {
    const u = new URL(rawUrl);
    if (
      allowLocal &&
      (u.protocol === 'http:' ||
        u.protocol === 'https:' ||
        u.protocol === 'ws:' ||
        u.protocol === 'wss:')
    ) {
      return true;
    }
    if (u.protocol !== 'https:' && u.protocol !== 'wss:') return false;
    const h = u.hostname.toLowerCase();
    if (
      h === 'localhost' ||
      h === '::1' ||
      h === '[::1]' ||
      h.startsWith('127.') ||
      h.startsWith('10.') ||
      h.startsWith('192.168.') ||
      h.startsWith('169.254.') ||
      h.startsWith('0.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      h.endsWith('.local') ||
      h.endsWith('.internal')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function readBoundedJson<T>(res: Response, maxBytes = MAX_JSON_BYTES): Promise<T> {
  if (!res.body) {
    return (await res.json()) as T;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          throw new Error(`Response exceeded ${maxBytes} byte safety cap`);
        }
        chunks.push(value);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(merged)) as T;
}

export function parseAtUri(uri: string): { did: string; collection: string; rkey: string } | null {
  const m =
    /^at:\/\/(did:[a-z0-9]+:[a-zA-Z0-9._:%-]+)\/([a-zA-Z0-9.-]+)\/([a-zA-Z0-9._~:-]+)$/.exec(
      uri.trim(),
    );
  if (!m) return null;
  return { did: m[1], collection: m[2], rkey: m[3] };
}

const SLUG_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const VALID_VISIBILITIES = new Set(['public', 'followers', 'mutuals', 'unlisted']);
const VALID_TRANSPORTS = new Set(['webrtc-star', 'webrtc-mesh', 'dedicated-ws', 'dedicated-wt']);
const VALID_STATUSES = new Set(['waiting', 'in_match', 'ending']);

export function validateLobbyRecord(raw: unknown, allowLocalServerUrl = false): LobbyRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.gameId !== 'string' ||
    !SLUG_RE.test(r.gameId) ||
    typeof r.protocolVersion !== 'string' ||
    r.protocolVersion.length === 0 ||
    r.protocolVersion.length > 16 ||
    typeof r.roomId !== 'string' ||
    r.roomId.length === 0 ||
    r.roomId.length > 32 ||
    typeof r.hostHandle !== 'string' ||
    typeof r.visibility !== 'string' ||
    !VALID_VISIBILITIES.has(r.visibility) ||
    typeof r.transport !== 'string' ||
    !VALID_TRANSPORTS.has(r.transport) ||
    typeof r.mode !== 'string' ||
    !SLUG_RE.test(r.mode) ||
    typeof r.mapId !== 'string' ||
    !SLUG_RE.test(r.mapId) ||
    typeof r.playerCount !== 'number' ||
    !Number.isInteger(r.playerCount) ||
    r.playerCount < 0 ||
    r.playerCount > 128 ||
    typeof r.maxPlayers !== 'number' ||
    !Number.isInteger(r.maxPlayers) ||
    r.maxPlayers < 2 ||
    r.maxPlayers > 128 ||
    typeof r.joinInProgress !== 'boolean' ||
    typeof r.status !== 'string' ||
    !VALID_STATUSES.has(r.status) ||
    typeof r.createdAt !== 'string' ||
    typeof r.heartbeatAt !== 'string' ||
    typeof r.expiresAt !== 'string'
  ) {
    return null;
  }

  let serverUrl: string | undefined;
  if (typeof r.serverUrl === 'string' && r.serverUrl.length > 0) {
    if (r.serverUrl.length > 256 || !isSafePublicUrl(r.serverUrl, allowLocalServerUrl)) {
      return null;
    }
    serverUrl = r.serverUrl;
  }

  const mapUri =
    typeof r.mapUri === 'string' && parseAtUri(r.mapUri) ? r.mapUri.slice(0, 256) : undefined;

  return {
    gameId: r.gameId,
    protocolVersion: r.protocolVersion,
    roomId: sanitizeHandle(r.roomId, 32),
    title: typeof r.title === 'string' ? sanitizeHandle(r.title, 80) : undefined,
    hostHandle: sanitizeHandle(r.hostHandle, 64),
    visibility: r.visibility as LobbyRecord['visibility'],
    transport: r.transport as LobbyRecord['transport'],
    serverUrl,
    region:
      typeof r.region === 'string' && SLUG_RE.test(r.region) ? r.region.slice(0, 24) : 'global',
    mode: r.mode,
    mapId: r.mapId,
    mapUri,
    playerCount: r.playerCount,
    maxPlayers: r.maxPlayers,
    botCount:
      typeof r.botCount === 'number' && Number.isInteger(r.botCount) && r.botCount >= 0
        ? Math.min(64, r.botCount)
        : undefined,
    joinInProgress: r.joinInProgress,
    status: r.status as LobbyRecord['status'],
    quickPlay: typeof r.quickPlay === 'boolean' ? r.quickPlay : undefined,
    ranked: typeof r.ranked === 'boolean' ? r.ranked : undefined,
    meta: r.meta && typeof r.meta === 'object' ? (r.meta as Record<string, unknown>) : undefined,
    createdAt: r.createdAt,
    heartbeatAt: r.heartbeatAt,
    expiresAt: r.expiresAt,
  };
}

export async function encodeManualSignalCode(envelope: ManualSignalEnvelope): Promise<string> {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(envelope));
  const { bytes: payload, compressed } = await deflateRaw(jsonBytes);
  const full = new Uint8Array(1 + payload.byteLength + 4);
  full[0] = compressed ? 1 : 0;
  full.set(payload, 1);
  const view = new DataView(full.buffer);
  view.setUint32(1 + payload.byteLength, crc32(full.subarray(0, 1 + payload.byteLength)), true);
  const prefix = envelope.kind === 'offer' ? MANUAL_OFFER_PREFIX : MANUAL_ANSWER_PREFIX;
  return `${prefix}${toBase64Url(full)}`;
}

export async function decodeManualSignalCode(rawInput: string): Promise<ManualSignalEnvelope> {
  if (rawInput.length > MAX_INVITE_CODE_LEN) {
    throw new Error('Invite code exceeds maximum allowed length');
  }
  let cleaned = rawInput.trim();
  const hashMatch = cleaned.match(/#?(?:match|race)=((?:SKM1:|SKMA1:)[A-Za-z0-9_-]+)/i);
  if (hashMatch) cleaned = hashMatch[1];

  const isOffer = cleaned.startsWith(MANUAL_OFFER_PREFIX);
  const isAnswer = cleaned.startsWith(MANUAL_ANSWER_PREFIX);
  if (!isOffer && !isAnswer) {
    throw new Error(
      `Expected invite code starting with "${MANUAL_OFFER_PREFIX}" or "${MANUAL_ANSWER_PREFIX}"`,
    );
  }
  const prefixLen = isOffer ? MANUAL_OFFER_PREFIX.length : MANUAL_ANSWER_PREFIX.length;
  const full = fromBase64Url(cleaned.slice(prefixLen));
  if (full.byteLength < 8) {
    throw new Error('Invite code is truncated or too short');
  }
  const bodyLen = full.byteLength - 4;
  const view = new DataView(full.buffer, full.byteOffset, full.byteLength);
  if (view.getUint32(bodyLen, true) !== crc32(full.subarray(0, bodyLen))) {
    throw new Error('Invite code checksum failed (corrupted or incomplete paste)');
  }

  const payload = full.subarray(1, bodyLen);
  const rawJson = full[0] === 1 ? await inflateRawBounded(payload) : payload;
  let parsed: Partial<ManualSignalEnvelope>;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawJson)) as Partial<ManualSignalEnvelope>;
  } catch {
    throw new Error('Invite code JSON is malformed');
  }

  if (
    parsed.v !== 1 ||
    (parsed.kind !== 'offer' && parsed.kind !== 'answer') ||
    typeof parsed.gameId !== 'string' ||
    !SLUG_RE.test(parsed.gameId) ||
    typeof parsed.protocolVersion !== 'string' ||
    typeof parsed.roomId !== 'string' ||
    typeof parsed.sdp !== 'string' ||
    !parsed.sdp.includes('v=0')
  ) {
    throw new Error('Invite code failed WebRTC SDP schema validation');
  }
  if ((isOffer && parsed.kind !== 'offer') || (isAnswer && parsed.kind !== 'answer')) {
    throw new Error('Invite code prefix does not match SDP kind');
  }

  return {
    v: 1,
    kind: parsed.kind,
    gameId: parsed.gameId,
    protocolVersion: parsed.protocolVersion.slice(0, 16),
    roomId: sanitizeHandle(parsed.roomId, 32),
    handle: sanitizeHandle(parsed.handle ?? 'GUEST', 48) || 'GUEST',
    did:
      typeof parsed.did === 'string' && parsed.did.startsWith('did:')
        ? parsed.did.slice(0, 128)
        : undefined,
    avatar: sanitizeAvatarUrl(parsed.avatar),
    mode: typeof parsed.mode === 'string' && SLUG_RE.test(parsed.mode) ? parsed.mode : undefined,
    mapId:
      typeof parsed.mapId === 'string' && SLUG_RE.test(parsed.mapId) ? parsed.mapId : undefined,
    meta: parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : undefined,
    sdp: parsed.sdp,
  };
}
