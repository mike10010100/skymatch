import type { BlueskyFacet } from './types';

/**
 * Construct a Bluesky rich-text post with exact UTF-8 byte-offset link facets
 * so mutuals can click straight into a live SkyMatch WebRTC or dedicated lobby!
 */
export function buildBlueskyMatchInvitePost(params: {
  gameTitle: string;
  modeLabel: string;
  mapName: string;
  playerCount: number;
  maxPlayers: number;
  inviteUrl: string;
  tagline?: string;
}): { text: string; facets: BlueskyFacet[] } {
  const headline =
    params.tagline ??
    `${params.gameTitle} live ${params.modeLabel} on ${params.mapName} (${params.playerCount}/${params.maxPlayers}) — click to drop in:`;
  const prefix = `${headline}\n`;
  const text = `${prefix}${params.inviteUrl}`;

  const encoder = new TextEncoder();
  const byteStart = encoder.encode(prefix).byteLength;
  const byteEnd = byteStart + encoder.encode(params.inviteUrl).byteLength;

  return {
    text,
    facets: [
      {
        index: { byteStart, byteEnd },
        features: [{ $type: 'app.bsky.richtext.facet#link', uri: params.inviteUrl }],
      },
    ],
  };
}
