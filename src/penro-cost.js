// Extracted from DSH Live Compact 1.3.0, penro-policy.js (Apache-2.0).
// Penro Loop v1.2.0, Xiangjin Xie. See LICENSE-PENRO and NOTICE.
import { POLICY_PRIORS } from "./penro-estimators.js";

// Scenario only, in units of a single cached input token.
export const SCENARIO_RATES = [50, 1, 200];

/** [Exact Price Accounting] Cache-equivalent cost of 1 compaction turn + suffix KV cache rewrite. */
export function computeFixedCompactionCost(
  rates,
  cacheWriteMultiplier,
  inputAfter,
  compactOutputTokens,
  suffixRewriteTokens,
) {
  const [rIn, rCached, rOut] = rates;
  const rC = Math.max(1e-9, rCached);
  const kOut = rOut / rC;
  const kRewrite = Math.max(0, (rIn * cacheWriteMultiplier - rCached) / rC);
  return Math.max(
    1,
    Math.round(Math.max(0, inputAfter) + kOut * compactOutputTokens + kRewrite * suffixRewriteTokens),
  );
}

/** [Exact Price Accounting] Cache-equivalent cost of 1 re-read round trip (plus reloading itemTokens). */
export function computeReworkCost(rates, cacheWriteMultiplier, latestTokens, itemTokens = 0) {
  const [rIn, rCached, rOut] = rates;
  const rC = Math.max(1e-9, rCached);
  const kOut = rOut / rC;
  const kIn = (rIn * cacheWriteMultiplier) / rC;
  const kRewrite = Math.max(0, kIn - 1);
  return Math.max(
    1,
    Math.round(
      Math.max(0, latestTokens) +
        kOut * POLICY_PRIORS.ROUNDTRIP_OUT_TOKENS +
        kRewrite * POLICY_PRIORS.ROUNDTRIP_IN_TOKENS +
        kIn * Math.max(0, itemTokens),
    ),
  );
}

export function measuredPreviewFloorBase(actualPreviewTokens, contentPreviewTokens) {
  return contentPreviewTokens !== undefined
    ? Math.max(actualPreviewTokens, contentPreviewTokens + POLICY_PRIORS.PREVIEW_METADATA_FLOOR_TOKENS)
    : actualPreviewTokens;
}

/** [Exact Price Accounting] Optimal bash ingress offload threshold with exact carryFactor = rIn*cw/rC + carryCalls. */
export function shouldOffloadMeasuredIngress(
  rates,
  cacheWriteMultiplier,
  latestTokens,
  carryCalls,
  totalTokens,
  actualPreviewTokens,
  qOffload,
  readHardCap,
  contentPreviewTokens,
) {
  const D = totalTokens - actualPreviewTokens;
  if (D <= 0) return false;
  const floorBase = measuredPreviewFloorBase(actualPreviewTokens, contentPreviewTokens);
  if (totalTokens < 2 * floorBase) return false;
  const kRt = computeReworkCost(rates, cacheWriteMultiplier, latestTokens, Math.min(totalTokens, readHardCap));
  const rC = Math.max(1e-9, rates[1]);
  const carryFactor = (rates[0] * cacheWriteMultiplier) / rC + Math.max(0, carryCalls);
  return D * carryFactor > Math.max(0, Math.min(1, qOffload)) * kRt;
}
