// Session objects own their observations. A reloaded session starts cold.
// Keep no messages, tool arguments or credentials in the estimator.
import { SessionEstimators, POLICY_PRIORS } from "./penro-estimators.js";

const banks = new WeakMap();
// After 10 effective windows the original trial has less than 0.01% weight.
const HISTORY = 10 * POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N;

function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > HISTORY) map.delete(map.keys().next().value);
}

class Feedback {
  estimator = new SessionEstimators();
  steps = 0;
  turn;
  step;
  reads = new Map();
  trials = new Map();
  offloads = 0;
  rereads = 0;
  cuts = 0;
  estimates = 0;
  lastCost;

  beginStep(turn, step) {
    if (this.steps && turn === this.turn && step === this.step) return;
    if (turn !== this.turn) this.estimator.onUserTurn();
    this.turn = turn;
    this.step = step;
    this.steps++;
    this.estimator.stageCalls++;
  }

  read(path) {
    const previous = this.reads.get(path);
    if (previous !== undefined) this.estimator.observeReuse(this.steps - previous);
    remember(this.reads, path, this.steps);
  }

  offload(seq, kind = "ingress") {
    if (this.trials.has(seq)) return false;
    remember(this.trials, seq, { step: this.steps, weightAt: this.estimator.registerOffload() });
    this.offloads++;
    if (kind === "cut") this.cuts++;
    return true;
  }

  reread(seq) {
    const trial = this.trials.get(seq);
    if (!trial || trial.read) return false;
    trial.read = true;
    this.rereads++;
    this.estimator.registerReread(trial.weightAt);
    this.estimator.observeReuse(this.steps - trial.step, true);
    return true;
  }

  estimate(cost) {
    this.estimates++;
    this.lastCost = { ...cost };
  }

  snapshot() {
    return {
      ...this.lastCost,
      tau_steps: this.estimator.tau,
      offload_q: this.estimator.getOffloadPrior(),
      offloads: this.offloads,
      rereads: this.rereads,
      cuts: this.cuts,
      estimates: this.estimates
    };
  }
}

export function feedbackFor(session) {
  if (!banks.has(session)) banks.set(session, new Feedback());
  return banks.get(session);
}

export function feedbackSnapshot(session) {
  return banks.get(session)?.snapshot() ?? null;
}
