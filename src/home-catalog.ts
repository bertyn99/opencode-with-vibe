import { readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * Vibe's default compaction constants (`mistralai_vibe_local_harness/vibe/completion_profile/bounds.py`,
 * verified against vibe 3.2.2): without an explicit threshold a model compacts at
 * `min(256_000, window - 60_000)`, clamped to `[max(min(50_000, floor(window / 2)), 10_000),
 * window - min(24_000, ceil(window / 4))]`. ACP `usage_update.size` and the Vibe CLI both show
 * context use against this threshold, not against the model's full window.
 */
const DEFAULT_THRESHOLD_CAP = 256_000
const DEFAULT_THRESHOLD_GAP = 60_000
const THRESHOLD_MIN_CAP = 50_000
const THRESHOLD_FLOOR = 10_000
const SUMMARY_HEADROOM_CAP = 24_000

/** The limit Vibe itself shows context use against for a model with the given full window. */
export function compactionThreshold(window: number): number {
  if (!Number.isFinite(window) || window <= 0) return 0
  const minimum = Math.max(Math.min(THRESHOLD_MIN_CAP, Math.floor(window / 2)), THRESHOLD_FLOOR)
  const headroom = Math.min(SUMMARY_HEADROOM_CAP, Math.ceil(window / 4))
  const maximum = window - headroom
  const preferred = Math.min(DEFAULT_THRESHOLD_CAP, window - DEFAULT_THRESHOLD_GAP)
  return Math.max(minimum, Math.min(maximum, preferred))
}

interface CatalogueCacheModel {
  id?: unknown
  max_context_length?: unknown
  parameters?: { auto_compact_threshold?: unknown }
}

/**
 * Reads Vibe's model catalogue cache (`$VIBE_HOME/model_catalog_cache.json`, hashed entries with a
 * `payload.models` list) and returns each model's effective context limit: the explicit
 * `auto_compact_threshold` when the catalogue sets one, otherwise the default compaction threshold
 * of its `max_context_length`. This is the number the Vibe CLI shows, so the plugin uses it for
 * OpenCode's `limit.context`. Returns undefined when the cache is missing or unreadable; models
 * absent from the map keep whatever the catalog already knows.
 */
export function readCatalogueLimits(home: string): Map<string, number> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(home, "model_catalog_cache.json"), "utf8"))
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== "object") return undefined
  const limits = new Map<string, number>()
  for (const entry of Object.values(parsed as Record<string, unknown>)) {
    const models = (entry as { payload?: { models?: unknown } } | null)?.payload?.models
    if (!Array.isArray(models)) continue
    for (const item of models as CatalogueCacheModel[]) {
      if (!item || typeof item !== "object" || typeof item.id !== "string") continue
      const explicit = (item.parameters as CatalogueCacheModel["parameters"])?.auto_compact_threshold
      const window = item.max_context_length
      const limit =
        typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0
          ? explicit
          : typeof window === "number"
            ? compactionThreshold(window)
            : 0
      if (limit > 0) limits.set(item.id, limit)
    }
  }
  return limits.size > 0 ? limits : undefined
}

/**
 * Reads the model ids the user's Vibe filters out of its own picker (`vibe_cli_model_catalog_filter`,
 * written into `$VIBE_HOME/experiment_eval_cache.json` / `experiment_held_eval_cache.json`) and returns
 * them. Held-out variants of the same feature set can disagree, so the newest stored snapshot wins.
 * Returns undefined when no experiment state was readable, which means "do not filter".
 */
export function readHiddenModels(home: string): string[] | undefined {
  let hidden: string[] | undefined
  let newest: string | undefined
  for (const file of ["experiment_eval_cache.json", "experiment_held_eval_cache.json"]) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(join(home, file), "utf8"))
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== "object") continue
    for (const entry of Object.values(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue
      const features = (entry as { payload?: { features?: unknown } }).payload?.features
      const filter = (features as Record<string, { defaultValue?: { hide?: unknown } }> | undefined)?.["vibe_cli_model_catalog_filter"]
      const hide = filter?.defaultValue?.hide
      if (!Array.isArray(hide)) continue
      // Snapshots come as an unordered set; the lexicographically greatest timestamp is the newest state.
      const stamp = String((entry as { stored_at_timestamp?: unknown }).stored_at_timestamp ?? "")
      if (hidden === undefined || stamp > newest!) {
        newest = stamp
        hidden = []
      }
      if (stamp === newest) for (const id of hide) if (typeof id === "string" && id !== "") hidden.push(id)
    }
  }
  return hidden
}
