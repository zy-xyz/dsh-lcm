import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The gate may reload while the previous live.js is still in the ESM cache.
/** Where the panel's edits are persisted. */
export function overlayPath() {
  const home = process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh");
  return path.join(home, "lcm-live.json");
}

export function readOverlayFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(overlayPath(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function validPresetIds(value) {
  return value === null || (Array.isArray(value) && value.every((id) => typeof id === "string" && id.trim() !== ""));
}

export function normalizePresetIds(value) {
  if (!validPresetIds(value)) {
    throw new Error("lcm live config: enabledPresetIds must be null or an array of non-empty preset IDs");
  }
  return value === null ? null : [...new Set(value)];
}

/** null enables all presets. An empty list disables all presets. */
export function enabledPresetIds(overlay = readOverlayFile()) {
  const value = overlay.presets?.enabledPresetIds;
  return validPresetIds(value) ? normalizePresetIds(value) : null;
}

export function presetUsesLcm(id, selection = enabledPresetIds()) {
  return selection === null || (typeof id === "string" && selection.includes(id));
}
