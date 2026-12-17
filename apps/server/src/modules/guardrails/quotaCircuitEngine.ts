import type {
  CircuitBreakerPolicy,
  CircuitBreakerState,
  GuardrailsRuntimeSnapshot,
  QuotaPolicy,
  QuotaRule,
  QuotaUsageItem,
} from '@platform/contracts';

const MINUTE_MS = 60_000;
const ALERT_COOLDOWN_MS = 5 * 60_000;

type QuotaCounter = {
  rule: QuotaRule;
  subject: string;
  minuteHits: number[];
  dayKey: string;
  dayCount: number;
};

type CircuitRecord = {
  ownerId: string;
  toolId: string;
  toolName: string;
  connectionName?: string;
  state: 'closed' | 'open' | 'half_open';
  consecutiveFailures: number;
  openedAt?: number;
  openedUntil?: number;
  probeInFlight: boolean;
  lastError?: string;
};

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function secondsUntilNextUtcDay(nowMs: number): number {
  const d = new Date(nowMs);
  const nextMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
  return Math.max(1, Math.ceil((nextMidnight - nowMs) / 1000));
}

/**
 * Deterministic linear/O(N*M) wildcard matcher supporting `*` and `?` (case-insensitive).
 * Avoids RegExp construction entirely so pathological patterns like `*a*a*a*a*b` can never trigger ReDoS.
 */
export function matchGlob(rawPattern: string, rawTarget: string): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) return false;
  const target = rawTarget.toLowerCase();
  let p = 0;
  let t = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (t < target.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === target[t])) {
      p += 1;
      t += 1;
    } else if (p < pattern.length && pattern[p] === '*') {
      starIdx = p;
      matchIdx = t;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      t = matchIdx;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p += 1;
  return p === pattern.length;
}

export type QuotaCheckResult =
  | { allowed: true }
  | {
      allowed: false;
      rule: QuotaRule;
      window: 'rpm' | 'daily';
      used: number;
      limit: number;
      retryAfterSeconds: number;
      shouldNotify: boolean;
    };

export type CircuitCheckResult =
  | { allowed: true; isProbe: boolean }
  | {
      allowed: false;
      remainingSeconds: number;
      consecutiveFailures: number;
      lastError?: string;
    };

export type CircuitOutcomeResult = {
  openedNow: boolean;
  shouldNotify: boolean;
  consecutiveFailures: number;
  cooldownSeconds: number;
};

/**
 * In-memory sliding-window RPM / UTC-day quota tracker and per-tool 3-state circuit breaker.
 * State is strictly isolated by `(ownerId, ruleId, subject)` for quotas and `(ownerId, toolId)` for circuits.
 */
export class QuotaCircuitEngine {
  private readonly quotas = new Map<string, QuotaCounter>();
  private readonly circuits = new Map<string, CircuitRecord>();
  private readonly alertCooldowns = new Map<string, number>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  private canAlert(key: string, nowMs: number): boolean {
    const last = this.alertCooldowns.get(key) ?? 0;
    if (nowMs - last < ALERT_COOLDOWN_MS) return false;
    this.alertCooldowns.set(key, nowMs);
    return true;
  }

  private circuitKey(ownerId: string, toolId: string): string {
    return `${ownerId}:${toolId}`;
  }

  private isCircuitIgnored(
    policy: CircuitBreakerPolicy,
    toolName: string,
    exposedName?: string,
  ): boolean {
    return policy.ignoreToolPatterns.some(
      (pat) => matchGlob(pat, toolName) || (exposedName ? matchGlob(pat, exposedName) : false),
    );
  }

  /**
   * Evaluates circuit breaker before dispatching upstream.
   * When cooldown expires on an `open` circuit, transitions to `half_open` and permits one probe call.
   */
  checkCircuit(input: {
    ownerId: string;
    toolId: string;
    toolName: string;
    exposedName?: string;
    policy: CircuitBreakerPolicy;
  }): CircuitCheckResult {
    if (!input.policy.enabled) return { allowed: true, isProbe: false };
    if (this.isCircuitIgnored(input.policy, input.toolName, input.exposedName)) {
      return { allowed: true, isProbe: false };
    }
    const key = this.circuitKey(input.ownerId, input.toolId);
    const rec = this.circuits.get(key);
    if (!rec || rec.state === 'closed') return { allowed: true, isProbe: false };

    const nowMs = this.now();
    if (rec.state === 'open') {
      const until = rec.openedUntil ?? 0;
      if (nowMs < until) {
        return {
          allowed: false,
          remainingSeconds: Math.max(1, Math.ceil((until - nowMs) / 1000)),
          consecutiveFailures: rec.consecutiveFailures,
          lastError: rec.lastError,
        };
      }
      // Cooldown expired: allow exactly one half-open probe.
      rec.state = 'half_open';
      rec.probeInFlight = true;
      return { allowed: true, isProbe: true };
    }

    // Half-open state: block concurrent callers while the single probe is in flight.
    if (rec.probeInFlight) {
      return {
        allowed: false,
        remainingSeconds: 5,
        consecutiveFailures: rec.consecutiveFailures,
        lastError: rec.lastError,
      };
    }
    rec.probeInFlight = true;
    return { allowed: true, isProbe: true };
  }

  /**
   * Releases a half-open probe slot without counting as an upstream failure
   * (e.g. when a probe was rejected by quota/approval before reaching upstream).
   */
  releaseProbe(ownerId: string, toolId: string) {
    const rec = this.circuits.get(this.circuitKey(ownerId, toolId));
    if (rec && rec.state === 'half_open') {
      rec.probeInFlight = false;
    }
  }

  /**
   * Records an upstream execution outcome and updates circuit breaker state.
   */
  recordOutcome(input: {
    ownerId: string;
    toolId: string;
    toolName: string;
    exposedName?: string;
    connectionName?: string;
    policy: CircuitBreakerPolicy;
    ok: boolean;
    isToolError: boolean;
    errorMessage?: string;
  }): CircuitOutcomeResult {
    const key = this.circuitKey(input.ownerId, input.toolId);
    if (!input.policy.enabled) {
      this.circuits.delete(key);
      return { openedNow: false, shouldNotify: false, consecutiveFailures: 0, cooldownSeconds: 0 };
    }
    if (this.isCircuitIgnored(input.policy, input.toolName, input.exposedName)) {
      return { openedNow: false, shouldNotify: false, consecutiveFailures: 0, cooldownSeconds: 0 };
    }

    const countedAsFailure = !input.ok || (input.isToolError && input.policy.countToolErrors);
    const existing = this.circuits.get(key);

    if (!countedAsFailure) {
      if (existing) {
        this.circuits.delete(key);
      }
      return {
        openedNow: false,
        shouldNotify: false,
        consecutiveFailures: 0,
        cooldownSeconds: input.policy.cooldownSeconds,
      };
    }

    const nowMs = this.now();
    const rec: CircuitRecord = existing ?? {
      ownerId: input.ownerId,
      toolId: input.toolId,
      toolName: input.exposedName ?? input.toolName,
      connectionName: input.connectionName,
      state: 'closed',
      consecutiveFailures: 0,
      probeInFlight: false,
    };

    rec.toolName = input.exposedName ?? input.toolName;
    if (input.connectionName) rec.connectionName = input.connectionName;
    rec.consecutiveFailures += 1;
    rec.lastError = input.errorMessage?.slice(0, 240);
    rec.probeInFlight = false;

    const shouldTrip =
      rec.state === 'half_open' || rec.consecutiveFailures >= input.policy.failureThreshold;
    let openedNow = false;
    if (shouldTrip) {
      openedNow = rec.state !== 'open';
      rec.state = 'open';
      rec.openedAt = nowMs;
      rec.openedUntil = nowMs + input.policy.cooldownSeconds * 1000;
    }

    this.circuits.set(key, rec);
    const shouldNotify = openedNow && this.canAlert(`circuit:${key}`, nowMs);
    return {
      openedNow,
      shouldNotify,
      consecutiveFailures: rec.consecutiveFailures,
      cooldownSeconds: input.policy.cooldownSeconds,
    };
  }

  resetCircuit(ownerId: string, toolId: string): boolean {
    const key = this.circuitKey(ownerId, toolId);
    const existed = this.circuits.delete(key);
    this.alertCooldowns.delete(`circuit:${key}`);
    return existed;
  }

  /**
   * Checks and consumes quota across all matching Agent & Tool rules atomically:
   * if any rule is exceeded, no counters are incremented for any rule.
   */
  checkAndConsumeQuota(input: {
    ownerId: string;
    profileId?: string;
    profileName?: string;
    toolName: string;
    exposedName?: string;
    policy: QuotaPolicy;
  }): QuotaCheckResult {
    if (!input.policy.enabled || input.policy.rules.length === 0) return { allowed: true };

    const nowMs = this.now();
    const today = utcDayKey(nowMs);
    const matched: { key: string; rule: QuotaRule; subject: string; counter: QuotaCounter }[] = [];

    for (const rule of input.policy.rules) {
      if (!rule.enabled) continue;
      let subject: string | null = null;

      if (rule.scope === 'agent') {
        if (!input.profileId) continue;
        if (rule.target === '*' || rule.target === input.profileId) {
          subject = input.profileName ? `${input.profileName} (${input.profileId})` : input.profileId;
        }
      } else {
        const hit =
          matchGlob(rule.target, input.toolName) ||
          (input.exposedName ? matchGlob(rule.target, input.exposedName) : false);
        if (hit) {
          subject = input.exposedName ?? input.toolName;
        }
      }

      if (!subject) continue;

      const subjectKey = rule.scope === 'agent' ? input.profileId! : (input.exposedName ?? input.toolName);
      const mapKey = `${input.ownerId}:${rule.id}:${subjectKey}`;
      let counter = this.quotas.get(mapKey);
      if (!counter) {
        counter = {
          rule,
          subject,
          minuteHits: [],
          dayKey: today,
          dayCount: 0,
        };
      } else {
        counter.rule = rule;
        counter.subject = subject;
      }

      // Prune sliding 60s window & roll UTC day
      const minuteCutoff = nowMs - MINUTE_MS;
      while (counter.minuteHits.length > 0 && counter.minuteHits[0]! <= minuteCutoff) {
        counter.minuteHits.shift();
      }
      if (counter.dayKey !== today) {
        counter.dayKey = today;
        counter.dayCount = 0;
      }

      if (rule.rpmLimit !== undefined && counter.minuteHits.length >= rule.rpmLimit) {
        const oldest = counter.minuteHits[0] ?? nowMs;
        const retryAfterSeconds = Math.max(1, Math.ceil((oldest + MINUTE_MS - nowMs) / 1000));
        return {
          allowed: false,
          rule,
          window: 'rpm',
          used: counter.minuteHits.length,
          limit: rule.rpmLimit,
          retryAfterSeconds,
          shouldNotify: this.canAlert(`quota:${mapKey}:rpm`, nowMs),
        };
      }

      if (rule.dailyLimit !== undefined && counter.dayCount >= rule.dailyLimit) {
        return {
          allowed: false,
          rule,
          window: 'daily',
          used: counter.dayCount,
          limit: rule.dailyLimit,
          retryAfterSeconds: secondsUntilNextUtcDay(nowMs),
          shouldNotify: this.canAlert(`quota:${mapKey}:daily`, nowMs),
        };
      }

      matched.push({ key: mapKey, rule, subject, counter });
    }

    // All matching rules allow: record consumption
    for (const item of matched) {
      item.counter.minuteHits.push(nowMs);
      item.counter.dayCount += 1;
      this.quotas.set(item.key, item.counter);
    }

    return { allowed: true };
  }

  runtimeSnapshot(ownerId: string, activeRuleIds: Set<string>): GuardrailsRuntimeSnapshot {
    const nowMs = this.now();
    const today = utcDayKey(nowMs);
    const minuteCutoff = nowMs - MINUTE_MS;

    const circuits: CircuitBreakerState[] = [];
    for (const rec of this.circuits.values()) {
      if (rec.ownerId !== ownerId) continue;
      if (rec.state === 'closed' && rec.consecutiveFailures === 0) continue;
      const remainingSeconds =
        rec.state === 'open' && rec.openedUntil
          ? Math.max(0, Math.ceil((rec.openedUntil - nowMs) / 1000))
          : 0;
      const effectiveState =
        rec.state === 'open' && remainingSeconds === 0 ? 'half_open' : rec.state;
      circuits.push({
        toolId: rec.toolId,
        toolName: rec.toolName,
        connectionName: rec.connectionName,
        state: effectiveState,
        consecutiveFailures: rec.consecutiveFailures,
        openedAt: rec.openedAt ? new Date(rec.openedAt).toISOString() : undefined,
        openedUntil: rec.openedUntil ? new Date(rec.openedUntil).toISOString() : undefined,
        remainingSeconds,
        lastError: rec.lastError,
      });
    }
    circuits.sort((a, b) => b.consecutiveFailures - a.consecutiveFailures);

    const quotaUsage: QuotaUsageItem[] = [];
    const ownerPrefix = `${ownerId}:`;
    for (const [mapKey, counter] of this.quotas.entries()) {
      if (!mapKey.startsWith(ownerPrefix)) continue;
      if (!activeRuleIds.has(counter.rule.id)) continue;
      while (counter.minuteHits.length > 0 && counter.minuteHits[0]! <= minuteCutoff) {
        counter.minuteHits.shift();
      }
      if (counter.dayKey !== today) {
        counter.dayKey = today;
        counter.dayCount = 0;
      }
      if (counter.minuteHits.length === 0 && counter.dayCount === 0) continue;
      quotaUsage.push({
        ruleId: counter.rule.id,
        ruleName: counter.rule.name,
        scope: counter.rule.scope,
        target: counter.rule.target,
        subject: counter.subject,
        rpmUsed: counter.minuteHits.length,
        rpmLimit: counter.rule.rpmLimit,
        dailyUsed: counter.dayCount,
        dailyLimit: counter.rule.dailyLimit,
      });
    }

    return { circuits, quotaUsage };
  }

  /** Total currently open/half-open circuits across all owners (for Prometheus `/metrics`). */
  openCircuitCount(): number {
    let count = 0;
    for (const rec of this.circuits.values()) {
      if (rec.state === 'open' || rec.state === 'half_open') count++;
    }
    return count;
  }

  openCircuitCountForOwner(ownerId: string): number {
    let count = 0;
    for (const rec of this.circuits.values()) {
      if (rec.ownerId === ownerId && (rec.state === 'open' || rec.state === 'half_open')) count++;
    }
    return count;
  }
}
