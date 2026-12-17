import { describe, expect, it } from "vitest";

import {
  createEditorialBurstGuard,
  evaluateBurstGuard,
  tryConsumeBurstSlot,
} from "./editorial-burst-guard.js";

describe("editorial burst guard", () => {
  it("allows publications under the cap", () => {
    const state = createEditorialBurstGuard(3);
    expect(tryConsumeBurstSlot(state).ok).toBe(true);
    expect(tryConsumeBurstSlot(state).ok).toBe(true);
    expect(state.publicationsThisCycle).toBe(2);
    expect(evaluateBurstGuard(state).ok).toBe(true);
  });

  it("suspends after an abnormal burst", () => {
    const state = createEditorialBurstGuard(2);
    expect(tryConsumeBurstSlot(state).ok).toBe(true);
    expect(tryConsumeBurstSlot(state).ok).toBe(true);
    expect(state.suspended).toBe(true);
    const blocked = tryConsumeBurstSlot(state);
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("editorial_burst_suspended");
    expect(state.publicationsThisCycle).toBe(2);
  });

  it("does not mutate counts when already suspended", () => {
    const state = createEditorialBurstGuard(1);
    tryConsumeBurstSlot(state);
    tryConsumeBurstSlot(state);
    expect(state.publicationsThisCycle).toBe(1);
  });
});
