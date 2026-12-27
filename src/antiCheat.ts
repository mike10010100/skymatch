/**
 * SkyMatch Multi-Layer Anti-Cheat Primitives
 *
 * Layer 2 (Authoritative Input Guard): Token-bucket tick rate limiter (defeats speedhacks)
 *   + Clamped Lag Compensation History (defeats lag-switching abuse)
 *   + Strict slot binding & finiteness guards.
 * Layer 3 (Rogue P2P Host Watchdog): Client-side physical envelope anomaly detector so guests
 *   detect a cheating P2P host (infinite speed/teleport/rapid-fire).
 */

/**
 * Per-peer token bucket limiting how many authoritative simulation inputs a guest may submit
 * per real wall-clock second. Neutralizes client speedhacks (accelerated rAF / performance.now).
 */
export class InputRateLimiter {
  private readonly maxTicksPerSec: number;
  private readonly maxBurst: number;
  private readonly buckets = new Map<
    number,
    { tokens: number; lastRefillMs: number; violations: number }
  >();

  constructor(opts?: { maxTicksPerSec?: number; maxBurst?: number }) {
    this.maxTicksPerSec = opts?.maxTicksPerSec ?? 63; // 60 Hz + 5% clock skew allowance
    this.maxBurst = opts?.maxBurst ?? 6;
  }

  allow(slot: number, nowMs: number, cost = 1): boolean {
    if (!Number.isFinite(nowMs) || cost <= 0) return false;
    let b = this.buckets.get(slot);
    if (!b) {
      b = { tokens: this.maxBurst, lastRefillMs: nowMs, violations: 0 };
      this.buckets.set(slot, b);
    }
    const elapsedSec = Math.max(0, (nowMs - b.lastRefillMs) / 1000);
    b.tokens = Math.min(this.maxBurst, b.tokens + elapsedSec * this.maxTicksPerSec);
    b.lastRefillMs = nowMs;

    if (b.tokens >= cost) {
      b.tokens -= cost;
      return true;
    }
    b.violations++;
    return false;
  }

  getViolations(slot: number): number {
    return this.buckets.get(slot)?.violations ?? 0;
  }

  removeSlot(slot: number): void {
    this.buckets.delete(slot);
  }
}

export interface PoseSample {
  timeMs: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
}

/**
 * 250 ms circular pose history buffer for Host/Server-side lag compensation with a strict
 * maximum rewind clamp (default 160 ms) so lag-switchers cannot land shots from deep in the past.
 */
export class LagCompHistory {
  private readonly maxHistoryMs: number;
  private readonly maxRewindMs: number;
  private readonly tracks = new Map<number, PoseSample[]>();

  constructor(opts?: { maxHistoryMs?: number; maxRewindMs?: number }) {
    this.maxHistoryMs = opts?.maxHistoryMs ?? 250;
    this.maxRewindMs = opts?.maxRewindMs ?? 160;
  }

  record(entityId: number, sample: PoseSample): void {
    let list = this.tracks.get(entityId);
    if (!list) {
      list = [];
      this.tracks.set(entityId, list);
    }
    list.push(sample);
    const cutoff = sample.timeMs - this.maxHistoryMs;
    while (list.length > 2 && list[0].timeMs < cutoff) {
      list.shift();
    }
  }

  /**
   * Sample entity pose at `nowMs - min(rewindMs, maxRewindMs)` with linear interpolation.
   */
  sampleRewound(entityId: number, nowMs: number, requestedRewindMs: number): PoseSample | null {
    const list = this.tracks.get(entityId);
    if (!list || list.length === 0) return null;
    const clampedRewind = Math.max(0, Math.min(this.maxRewindMs, requestedRewindMs));
    const targetTime = nowMs - clampedRewind;

    if (targetTime <= list[0].timeMs) return { ...list[0] };
    const last = list[list.length - 1];
    if (targetTime >= last.timeMs) return { ...last };

    for (let i = list.length - 1; i > 0; i--) {
      const b = list[i];
      const a = list[i - 1];
      if (a.timeMs <= targetTime && targetTime <= b.timeMs) {
        const span = Math.max(1e-6, b.timeMs - a.timeMs);
        const t = (targetTime - a.timeMs) / span;
        return {
          timeMs: targetTime,
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t,
          z: a.z + (b.z - a.z) * t,
          vx: a.vx + (b.vx - a.vx) * t,
          vy: a.vy + (b.vy - a.vy) * t,
          vz: a.vz + (b.vz - a.vz) * t,
        };
      }
    }
    return { ...last };
  }

  clearEntity(entityId: number): void {
    this.tracks.delete(entityId);
  }
}

export interface HostAnomalyReport {
  anomalies: number;
  flagged: boolean;
  reasons: string[];
}

/**
 * Layer 3 Defense: Guests verify the P2P Host's own streamed kinematic states & fire cadence
 * against the game's physical envelope, flagging impossible speed/teleport/rapid-fire tampering.
 */
export class HostPhysicsWatchdog {
  private readonly maxSpeedUnitsPerSec: number;
  private readonly maxTeleportJumpUnits: number;
  private readonly minFireIntervalMs: number;
  private readonly flagThreshold: number;

  private prevPose: { timeMs: number; x: number; y: number; z: number } | null = null;
  private lastFireMs: number | null = null;
  private anomalies = 0;
  private reasons: string[] = [];

  constructor(opts: {
    maxSpeedUnitsPerSec: number;
    maxTeleportJumpUnits?: number;
    minFireIntervalMs: number;
    flagThreshold?: number;
  }) {
    this.maxSpeedUnitsPerSec = opts.maxSpeedUnitsPerSec;
    this.maxTeleportJumpUnits = opts.maxTeleportJumpUnits ?? 40;
    this.minFireIntervalMs = opts.minFireIntervalMs;
    this.flagThreshold = opts.flagThreshold ?? 4;
  }

  observeHostPose(
    timeMs: number,
    x: number,
    y: number,
    z: number,
    respawned = false,
  ): HostAnomalyReport {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      this.recordAnomaly('Non-finite host coordinates');
      return this.getReport();
    }
    if (respawned || !this.prevPose) {
      this.prevPose = { timeMs, x, y, z };
      return this.getReport();
    }
    const dtSec = (timeMs - this.prevPose.timeMs) / 1000;
    if (dtSec > 0.005) {
      const dx = x - this.prevPose.x;
      const dy = y - this.prevPose.y;
      const dz = z - this.prevPose.z;
      const dist = Math.hypot(dx, dy, dz);
      const speed = dist / dtSec;
      if (dist > this.maxTeleportJumpUnits && dtSec < 0.25) {
        this.recordAnomaly(
          `Host teleport delta ${dist.toFixed(1)}m in ${(dtSec * 1000).toFixed(0)}ms`,
        );
      } else if (speed > this.maxSpeedUnitsPerSec) {
        this.recordAnomaly(
          `Host speed ${speed.toFixed(1)} exceeded physical envelope ${this.maxSpeedUnitsPerSec}`,
        );
      }
    }
    this.prevPose = { timeMs, x, y, z };
    return this.getReport();
  }

  observeHostFire(timeMs: number): HostAnomalyReport {
    if (this.lastFireMs !== null) {
      const gap = timeMs - this.lastFireMs;
      if (gap >= 0 && gap < this.minFireIntervalMs * 0.8) {
        this.recordAnomaly(
          `Host fire interval ${gap.toFixed(0)}ms < min ${this.minFireIntervalMs}ms`,
        );
      }
    }
    this.lastFireMs = timeMs;
    return this.getReport();
  }

  private recordAnomaly(reason: string): void {
    this.anomalies++;
    if (this.reasons.length < 10) {
      this.reasons.push(reason);
    }
  }

  getReport(): HostAnomalyReport {
    return {
      anomalies: this.anomalies,
      flagged: this.anomalies >= this.flagThreshold,
      reasons: [...this.reasons],
    };
  }

  reset(): void {
    this.prevPose = null;
    this.lastFireMs = null;
    this.anomalies = 0;
    this.reasons = [];
  }
}

export function allFinite(...nums: number[]): boolean {
  for (let i = 0; i < nums.length; i++) {
    if (!Number.isFinite(nums[i])) return false;
  }
  return true;
}
