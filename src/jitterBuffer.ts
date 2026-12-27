/**
 * SkyMatch Low-Latency Synchronization & Sequence Primitives
 * Reusable across FPS-Z shooters (BLUEPLATE) and arcade racers (Blue Sky Circuit).
 */

/**
 * Wrap-safe 16-bit sequence comparison: returns true if `nextSeq` is strictly newer than `prevSeq`.
 */
export function isNewerSeq16(nextSeq: number, prevSeq: number): boolean {
  const diff = (nextSeq - prevSeq) & 0xffff;
  return diff > 0 && diff < 0x8000;
}

export interface JitterTelemetry {
  rttMs: number;
  jitterMs: number;
  packetLoss: number;
  recommendedInterpDelayMs: number;
}

/**
 * Tracks continuous EMA RTT, RFC 3550 interarrival jitter, and 64-packet sliding window loss
 * to compute an adaptive interpolation delay that stays crisp on LAN (~35 ms) and smooth on Wi-Fi.
 */
export class AdaptiveJitterBuffer {
  private readonly snapshotIntervalMs: number;
  private readonly minInterpMs: number;
  private readonly maxInterpMs: number;

  private rttMs = 0;
  private jitterMs = 0;
  private lastTransitMs: number | null = null;
  private highestSeq: number | null = null;
  private recvWindow = new Uint8Array(64);
  private recvCount = 0;
  private expectedCount = 0;

  constructor(opts?: {
    snapshotIntervalMs?: number;
    minInterpMs?: number;
    maxInterpMs?: number;
  }) {
    this.snapshotIntervalMs = opts?.snapshotIntervalMs ?? 25; // 40 Hz default
    this.minInterpMs = opts?.minInterpMs ?? 35;
    this.maxInterpMs = opts?.maxInterpMs ?? 120;
  }

  recordRttSample(sampleMs: number): void {
    if (!Number.isFinite(sampleMs) || sampleMs <= 0) return;
    const clamped = Math.min(5000, Math.max(1, sampleMs));
    this.rttMs = this.rttMs === 0 ? clamped : this.rttMs * 0.75 + clamped * 0.25;
  }

  /**
   * Record arrival of a sequenced unreliable snapshot packet.
   * Returns `false` if the packet is out-of-order / duplicate and should be dropped.
   */
  recordPacket(seq: number, senderTimeMs: number, localArrivalMs: number): boolean {
    const seq16 = seq & 0xffff;
    if (this.highestSeq === null) {
      this.highestSeq = seq16;
      this.recvWindow.fill(0);
      this.recvWindow[seq16 & 63] = 1;
      this.recvCount = 1;
      this.expectedCount = 1;
      this.lastTransitMs = localArrivalMs - senderTimeMs;
      return true;
    }

    if (!isNewerSeq16(seq16, this.highestSeq)) {
      return false;
    }

    const step = (seq16 - this.highestSeq) & 0xffff;
    const boundedStep = Math.min(step, 64);
    for (let i = 1; i < boundedStep; i++) {
      const missedIdx = (this.highestSeq + i) & 63;
      this.recvWindow[missedIdx] = 0;
    }
    this.recvWindow[seq16 & 63] = 1;
    this.highestSeq = seq16;
    this.expectedCount = Math.min(64, this.expectedCount + boundedStep);

    let present = 0;
    for (let i = 0; i < this.expectedCount; i++) {
      present += this.recvWindow[(seq16 - i) & 63];
    }
    this.recvCount = present;

    // RFC 3550 smoothed interarrival jitter
    const transit = localArrivalMs - senderTimeMs;
    if (this.lastTransitMs !== null) {
      const d = Math.abs(transit - this.lastTransitMs);
      this.jitterMs += (d - this.jitterMs) / 16;
    }
    this.lastTransitMs = transit;
    return true;
  }

  getPacketLoss(): number {
    if (this.expectedCount <= 0) return 0;
    return Math.max(0, Math.min(1, 1 - this.recvCount / this.expectedCount));
  }

  getRecommendedInterpDelayMs(): number {
    const lossBoost = this.getPacketLoss() > 0.03 ? this.snapshotIntervalMs : 0;
    const raw = this.snapshotIntervalMs * 1.6 + this.jitterMs * 2.5 + lossBoost;
    return Math.round(Math.max(this.minInterpMs, Math.min(this.maxInterpMs, raw)));
  }

  getTelemetry(): JitterTelemetry {
    return {
      rttMs: Math.round(this.rttMs),
      jitterMs: Math.round(this.jitterMs * 10) / 10,
      packetLoss: Math.round(this.getPacketLoss() * 1000) / 1000,
      recommendedInterpDelayMs: this.getRecommendedInterpDelayMs(),
    };
  }

  reset(): void {
    this.rttMs = 0;
    this.jitterMs = 0;
    this.lastTransitMs = null;
    this.highestSeq = null;
    this.recvWindow.fill(0);
    this.recvCount = 0;
    this.expectedCount = 0;
  }
}

/**
 * Tracks redundant input bundles (e.g. each packet carries [tick, tick-1, tick-2])
 * and yields only strictly new ticks in chronological order so 5-10% UDP loss causes 0 dropped inputs.
 */
export class RedundantInputFilter<T extends { tick: number }> {
  private lastProcessedTick = -1;

  acceptBundle(frames: readonly T[]): T[] {
    const fresh: T[] = [];
    for (const f of frames) {
      if (Number.isInteger(f.tick) && f.tick > this.lastProcessedTick) {
        fresh.push(f);
      }
    }
    fresh.sort((a, b) => a.tick - b.tick);
    const deduped: T[] = [];
    for (const f of fresh) {
      if (f.tick > this.lastProcessedTick) {
        this.lastProcessedTick = f.tick;
        deduped.push(f);
      }
    }
    return deduped;
  }

  reset(startTick = -1): void {
    this.lastProcessedTick = startTick;
  }
}
