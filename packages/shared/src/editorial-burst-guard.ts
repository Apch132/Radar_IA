/**
 * Deterministic editorial burst guard (LLM-independent).
 * Caps Discord publish/enrich actions per pipeline cycle to stop flood anomalies.
 */

/** Default cap of Discord publish+enrich actions per cycle. */
export const DEFAULT_EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE = 5;

export type BurstGuardDecisionCode =
  | "burst_ok"
  | "editorial_burst_suspended";

export type EditorialBurstGuardState = {
  readonly maxPublicationsPerCycle: number;
  publicationsThisCycle: number;
  suspended: boolean;
};

export type BurstGuardDecision = {
  readonly ok: boolean;
  readonly code: BurstGuardDecisionCode;
  readonly publicationsThisCycle: number;
  readonly maxPublicationsPerCycle: number;
};

export function createEditorialBurstGuard(
  maxPublicationsPerCycle: number = DEFAULT_EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE,
): EditorialBurstGuardState {
  const max = Number.isInteger(maxPublicationsPerCycle) && maxPublicationsPerCycle >= 1
    ? maxPublicationsPerCycle
    : DEFAULT_EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE;
  return {
    maxPublicationsPerCycle: max,
    publicationsThisCycle: 0,
    suspended: false,
  };
}

export function evaluateBurstGuard(
  state: EditorialBurstGuardState,
): BurstGuardDecision {
  if (
    state.suspended ||
    state.publicationsThisCycle >= state.maxPublicationsPerCycle
  ) {
    return {
      ok: false,
      code: "editorial_burst_suspended",
      publicationsThisCycle: state.publicationsThisCycle,
      maxPublicationsPerCycle: state.maxPublicationsPerCycle,
    };
  }
  return {
    ok: true,
    code: "burst_ok",
    publicationsThisCycle: state.publicationsThisCycle,
    maxPublicationsPerCycle: state.maxPublicationsPerCycle,
  };
}

/** Reserve one publication slot; returns false when the cycle is suspended. */
export function tryConsumeBurstSlot(
  state: EditorialBurstGuardState,
): BurstGuardDecision {
  const decision = evaluateBurstGuard(state);
  if (!decision.ok) {
    state.suspended = true;
    return decision;
  }
  recordSuccessfulPublication(state);
  return {
    ok: true,
    code: "burst_ok",
    publicationsThisCycle: state.publicationsThisCycle,
    maxPublicationsPerCycle: state.maxPublicationsPerCycle,
  };
}

/** Count a successful Discord publish/enrich toward the cycle burst cap. */
export function recordSuccessfulPublication(
  state: EditorialBurstGuardState,
): void {
  state.publicationsThisCycle += 1;
  if (state.publicationsThisCycle >= state.maxPublicationsPerCycle) {
    state.suspended = true;
  }
}

/**
 * Reset the per-cycle budget. Must be called at the start of every true
 * pipeline cycle so a long-lived orchestrator does not stay saturated forever.
 */
export function resetEditorialBurstGuard(
  state: EditorialBurstGuardState,
): void {
  state.publicationsThisCycle = 0;
  state.suspended = false;
}

/**
 * Seed the cycle counter from durable recent activity (e.g. DB count since
 * the last window). Prevents restart storms from resetting the in-memory
 * budget while recent Discord emissions already filled the window.
 */
export function seedEditorialBurstGuard(
  state: EditorialBurstGuardState,
  recentSuccessfulPublications: number,
): void {
  const n = Number.isFinite(recentSuccessfulPublications)
    ? Math.max(0, Math.floor(recentSuccessfulPublications))
    : 0;
  state.publicationsThisCycle = Math.min(n, state.maxPublicationsPerCycle);
  state.suspended =
    state.publicationsThisCycle >= state.maxPublicationsPerCycle;
}
