// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
// LCM keeps the experimental late-read accounting and reuse estimator only.
// Trimmed from dsh-live-compact 1.3.0, penro-estimators.js.

export const POLICY_PRIORS = {
  // --- [Empirical Cold-Start Prior & Anti-Oscillation Bounds] ---
  INIT_REUSE_TAU: 10, // cold-start reuse horizon in steps (p50=6-7 => exp(-7/10)=0.5)
  TAU_MIN: 4, // lower bound on reuse horizon (prevents collapsing on tiny bursts)
  TAU_MAX: 40, // upper bound on reuse horizon (prevents outlier lockup)
  TAU_MAX_STEP_DELTA: 8, // max single-update step change in tau (anti-oscillation damping)
  EWMA_TAU_ALPHA: 0.25, // smooth online adaptation rate for tau
  ARCHIVE_FEEDBACK_DECAY: 0.9,
  ARCHIVE_MISS_BOOST: 1.35, // upward tau nudge when model reads back a compressed archive entry
  INIT_OFFLOAD_ALPHA: 1, // Beta-Binomial cold-start alpha (q0 = 1/(1+9) = 0.10; measured Coding 1.2%, Conversation-Discount 14.6%)
  INIT_OFFLOAD_BETA: 9, // Beta-Binomial cold-start beta
  OFFLOAD_MAX_EFFECTIVE_N: 20, // sliding effective sample cap (prevents late-session freeze)
  PREVIEW_METADATA_FLOOR_TOKENS: 90,
  OFFLOAD_Q_MAX: 0.85, // upper bound on offload re-read probability
  ROUNDTRIP_IN_TOKENS: 400, // tool-call input overhead for one re-read round trip
  ROUNDTRIP_OUT_TOKENS: 350, // tool-call output+reasoning overhead (measured median 262-611 across Coding/Conversation)
};

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export class SessionEstimators {
  tau = POLICY_PRIORS.INIT_REUSE_TAU;
  baseTau = POLICY_PRIORS.INIT_REUSE_TAU;
  offloadAlpha = POLICY_PRIORS.INIT_OFFLOAD_ALPHA;
  offloadBeta = POLICY_PRIORS.INIT_OFFLOAD_BETA;
  stageCalls = 0;
  missedThisTurn = false;
  offloadDiscounts = 0;

  // Each offload contributes one trial. A late success changes its outcome in place.
  registerOffload() {
    this.observeOffload(false);
    return this.offloadDiscounts;
  }
  registerReread(registeredAt = this.offloadDiscounts) {
    // Transfer only the original trial's remaining weight after intervening discounts.
    const cap = POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N;
    if (!Number.isFinite(registeredAt) || registeredAt > this.offloadDiscounts) return;
    const weight = Math.min(this.offloadBeta, ((cap - 1) / cap) ** (this.offloadDiscounts - registeredAt));
    this.offloadBeta -= weight;
    this.offloadAlpha += weight;
  }

  getOffloadPrior() {
    const total = this.offloadAlpha + this.offloadBeta;
    const raw = this.offloadAlpha / total;
    const uncertaintyFloor = 1 / (Math.min(POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N, total) + 2);
    return clamp(Math.max(raw, uncertaintyFloor), uncertaintyFloor, POLICY_PRIORS.OFFLOAD_Q_MAX);
  }

  onUserTurn() {
    this.stageCalls = 0;
    if (!this.missedThisTurn) this.tau = this.baseTau + (this.tau - this.baseTau) * POLICY_PRIORS.ARCHIVE_FEEDBACK_DECAY;
    this.missedThisTurn = false;
  }

  /** Online adaptation of reuse horizon tau with Winsorization, rate damping, and [TAU_MIN, TAU_MAX] clamp. */
  observeReuse(distanceSteps, isArchiveMiss = false) {
    if (isArchiveMiss) {
      if (this.missedThisTurn) return false;
      this.missedThisTurn = true;
    }
    if (distanceSteps <= 0) return;
    const stageBounded =
      !isArchiveMiss && this.stageCalls > 0 ? Math.min(distanceSteps, this.stageCalls) : distanceSteps;
    // Winsorize single-sample outlier before mapping to tau
    const winsorized = Math.min(POLICY_PRIORS.TAU_MAX, stageBounded);
    const mapped = winsorized / Math.LN2;
    const target = isArchiveMiss ? this.tau * POLICY_PRIORS.ARCHIVE_MISS_BOOST : mapped;
    const rawNext = POLICY_PRIORS.EWMA_TAU_ALPHA * target + (1 - POLICY_PRIORS.EWMA_TAU_ALPHA) * this.tau;
    const dampedDelta = clamp(
      rawNext - this.tau,
      -POLICY_PRIORS.TAU_MAX_STEP_DELTA,
      POLICY_PRIORS.TAU_MAX_STEP_DELTA,
    );
    this.tau = clamp(this.tau + dampedDelta, POLICY_PRIORS.TAU_MIN, POLICY_PRIORS.TAU_MAX);
    if (!isArchiveMiss) {
      const rawBase = POLICY_PRIORS.EWMA_TAU_ALPHA * mapped + (1 - POLICY_PRIORS.EWMA_TAU_ALPHA) * this.baseTau;
      const baseDelta = clamp(
        rawBase - this.baseTau,
        -POLICY_PRIORS.TAU_MAX_STEP_DELTA,
        POLICY_PRIORS.TAU_MAX_STEP_DELTA,
      );
      this.baseTau = clamp(this.baseTau + baseDelta, POLICY_PRIORS.TAU_MIN, POLICY_PRIORS.TAU_MAX);
    }
  }

  /** Beta-Binomial update with strict effective sample cap <= OFFLOAD_MAX_EFFECTIVE_N (20). */
  observeOffload(reread) {
    const total = this.offloadAlpha + this.offloadBeta;
    if (total + 1 > POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N) {
      const scale = (POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N - 1) / total;
      this.offloadDiscounts++;
      this.offloadAlpha *= scale;
      this.offloadBeta *= scale;
    }
    if (reread) this.offloadAlpha += 1;
    else this.offloadBeta += 1;
  }
}
