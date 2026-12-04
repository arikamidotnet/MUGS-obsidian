/**
 * MUGS — semantic field-merge for Obsidian settings files (pure).
 *
 * Some `.obsidian/` config files mix TEAM state (which theme is active, accent
 * color) with PERSONAL state (the user's chosen base font size, their font
 * families). Syncing the whole file leaks personal prefs to teammates and lets
 * one device's pull clobber another's. So these files sync only a small set of
 * shared KEYS:
 *   - the REPO stores only the shared keys (personal keys never leave the vault);
 *   - the merge is a per-key three-way (base/ours/theirs), not a text diff — a
 *     text diff3 on JSON is fragile (key order, indentation) and unsafe;
 *   - on write-back the shared keys are merged into the LOCAL file, which keeps
 *     every personal key intact.
 *
 * A per-key conflict (both sides changed the same key to different values) is
 * surfaced, never guessed. Fully pure — no Obsidian/git imports.
 */

export type FieldMergeFile = "appearance.json" | "settings.json" | "app.json";

/** The per-key shared sets. A key NOT listed here is PERSONAL (stays local, is
 *  never pushed, and is never clobbered by a pull). Keep this minimal and
 *  clearly team-level; add a key only when it is genuinely shared team state. */
export const SHARED_KEYS: Record<FieldMergeFile, readonly string[]> = {
  // The active theme + its css theme override + accent color are the "theme
  // state" a team wants to share. `baseFontSize`, font families, and per-view
  // UI prefs are personal and stay local.
  "appearance.json": ["theme", "cssTheme", "accentColor"],
  // Legacy Obsidian kept the theme fields in settings.json; share the same set.
  "settings.json": ["theme", "cssTheme", "accentColor"],
  // App behavior a team standardizes on: link style, auto-update of links, the
  // trash convention (must agree for .trash/ sync to be consistent across
  // devices), and where attachments go. Everything else — language, spellcheck,
  // export settings, line length (per screen), prompt/open behavior — stays
  // personal.
  "app.json": ["useMarkdownLinks", "alwaysUpdateLinks", "trashOption", "attachmentFolderPath"],
};

/** True when `vaultRel` is a settings file this module field-merges. Matches the
 *  vault-relative path (`.obsidian/appearance.json` etc.), segment-exact. */
export function isFieldMergeFile(vaultRel: string): FieldMergeFile | undefined {
  const norm = vaultRel.replace(/^\//, "");
  const leaf = norm.split("/").pop();
  if (leaf === "appearance.json" || leaf === "settings.json" || leaf === "app.json") {
    // Must live directly under .obsidian/ (not a namespaced plugin data.json).
    const segs = norm.split("/");
    if (segs.length === 2 && segs[0] === ".obsidian") return leaf;
  }
  return undefined;
}

/** Detect a field-merge settings file from ANY repo/vault path by its `.obsidian/
 *  <leaf>` segment pair (prefix-independent, so it works for mappings with a
 *  remotePath prefix and for vault-relative paths alike). A plugin's own
 *  `.obsidian/plugins/<id>/data.json` never matches — the leaf must sit DIRECTLY
 *  under the `.obsidian` segment. */
export function fieldMergeFileForPath(path: string): FieldMergeFile | undefined {
  const segs = path.replace(/^\//, "").split("/");
  for (let i = 0; i + 1 < segs.length; i++) {
    if (segs[i] === ".obsidian") {
      const leaf = segs[i + 1];
      if ((leaf === "appearance.json" || leaf === "settings.json" || leaf === "app.json") && i + 2 === segs.length) return leaf;
      return undefined;
    }
  }
  return undefined;
}

export type Parsed = { ok: true; obj: Record<string, unknown> } | { ok: false };

/** Parse a settings file as a flat JSON object. Anything that is not a
 *  non-null JSON object (an array, a scalar, malformed JSON, empty) is NOT
 *  field-mergeable — the caller falls back to whole-file / personal handling. */
export function parseSettingsObject(text: string | undefined): Parsed {
  if (text === undefined) return { ok: false };
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v !== "object" || v === null || Array.isArray(v)) return { ok: false };
    return { ok: true, obj: v as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

/** The canonical shared-key projection of a settings file: a JSON object holding
 *  ONLY the shared keys present in `text`, serialized 2-space (Obsidian style).
 *  This is what the REPO stores and what the merge sees as each side. Returns
 *  undefined when the file is not field-mergeable (not an object) — the caller
 *  treats it as personal/whole-file. */
export function projectSharedKeys(file: FieldMergeFile, text: string | undefined): string | undefined {
  const parsed = parseSettingsObject(text);
  if (!parsed.ok) return undefined;
  const shared: Record<string, unknown> = {};
  for (const k of SHARED_KEYS[file]) {
    if (k in parsed.obj) shared[k] = parsed.obj[k];
  }
  // Empty projection (no shared key present yet) is a valid (empty) object.
  return JSON.stringify(shared, null, 2);
}

/** Deep-equality for JSON-able values (the field-merge's conflict test). */
function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export type FieldMergeResult =
  /** Clean per-key merge; `merged` is the canonical shared projection to push. */
  | { kind: "clean"; merged: string }
  /** At least one shared key was changed differently on both sides — surface,
   *  never guess. `conflicting` names them for the conflict record. */
  | { kind: "conflict"; conflicting: string[] };

/** Per-key three-way merge of the shared keys of `file`. Each side is the full
 *  settings text (personal keys are ignored); only the shared keys participate.
 *  A side that is absent/undefined (file deleted that side) or not an object is
 *  treated as "no shared keys".
 *
 *   - key same on ours & theirs            -> that value
 *   - key unchanged locally (ours==base)   -> take theirs (remote wins)
 *   - key unchanged remotely (theirs==base)-> keep ours  (local wins)
 *  - key changed differently on both      -> CONFLICT (surfaced), UNLESS a
 *    `tieBreak` side is supplied, in which case that side's value wins. The
 *    conflict resolver passes the user's "ours" / "theirs" choice as a tie-break
 *    so a forced winner never line-concatenates two JSON objects (which would
 *    be invalid and corrupt the file).
 *  A key present on one side but not the other (added/removed) is a change on
 *  that side, not a conflict, and resolves to whichever side changed it.
 */
export function fieldMergeShared(
  file: FieldMergeFile,
  base: string | undefined,
  ours: string | undefined,
  theirs: string | undefined,
  tieBreak?: "ours" | "theirs",
): FieldMergeResult {
  const keys = SHARED_KEYS[file];
  const b = parseSettingsObject(base);
  const o = parseSettingsObject(ours);
  const t = parseSettingsObject(theirs);
  const bObj = b.ok ? b.obj : {};
  const oObj = o.ok ? o.obj : {};
  const tObj = t.ok ? t.obj : {};

  const merged: Record<string, unknown> = {};
  const conflicting: string[] = [];
  for (const k of keys) {
    const inB = k in bObj;
    const inO = k in oObj;
    const inT = k in tObj;
    const bV = bObj[k];
    const oV = oObj[k];
    const tV = tObj[k];

    // No side has the key -> nothing to carry.
    if (!inO && !inT) continue;
    // One side lacks the key. Mirrors the engine's FILE-LEVEL delete rule:
    // a deletion propagates when the other side is UNCHANGED (it didn't fight
    // it); a modify/delete keeps the side that actually changed. Without the
    // base check, a key one side removed would resurrect from the other side
    // every pass (flip-flop).
    if (inO && !inT) {
      if (!inB) { merged[k] = oV; continue; } // brand-new local key
      if (sameValue(oV, bV)) continue;        // local unchanged -> remote deletion propagates
      merged[k] = oV; continue;               // local modified -> modify/delete keeps local
    }
    if (inT && !inO) {
      if (!inB) { merged[k] = tV; continue; } // brand-new remote key
      if (sameValue(tV, bV)) continue;        // remote unchanged -> local deletion propagates
      merged[k] = tV; continue;               // remote modified -> modify/delete keeps remote
    }

    // Both sides have it.
    if (sameValue(oV, tV)) { merged[k] = tV; continue; }
    const localUnchanged = inB ? sameValue(oV, bV) : !inB; // ours == base
    const remoteUnchanged = inB ? sameValue(tV, bV) : !inB; // theirs == base
    if (remoteUnchanged) { merged[k] = oV; continue; } // local changed, remote didn't
    if (localUnchanged) { merged[k] = tV; continue; }  // remote changed, local didn't
    // Both changed the same key to different values.
    if (tieBreak === "ours") { merged[k] = oV; continue; }
    if (tieBreak === "theirs") { merged[k] = tV; continue; }
    conflicting.push(k);
  }

  if (conflicting.length > 0) return { kind: "conflict", conflicting };
  // Deterministic key order: the shared-key list order, so the projection is
  // canonical and byte-stable across devices (the engine verifies write-back).
  const ordered: Record<string, unknown> = {};
  for (const k of keys) if (k in merged) ordered[k] = merged[k];
  return { kind: "clean", merged: JSON.stringify(ordered, null, 2) };
}

/** Merge `mergedShared` (the canonical shared projection produced by
 *  {@link fieldMergeShared}) INTO the full local settings text, preserving every
 *  personal key. Returns the full text to write to the vault. Falls back to
 *  `mergedShared` when the local file is missing or not an object (nothing local
 *  to preserve). */
export function mergeIntoLocal(file: FieldMergeFile, localText: string | undefined, mergedShared: string): string {
  const merged = parseSettingsObject(mergedShared);
  if (!merged.ok) return mergedShared;
  // Nothing local to preserve (missing or not an object) -> the shared projection
  // IS the file (a fresh device starts with just the shared keys; Obsidian fills
  // the rest with defaults).
  const local = parseSettingsObject(localText);
  if (!local.ok) return mergedShared;
  const out: Record<string, unknown> = {};
  // Preserve local key order for personal keys; shared keys take the merged value.
  for (const k of Object.keys(local.obj)) out[k] = local.obj[k];
  for (const k of SHARED_KEYS[file]) {
    if (k in merged.obj) out[k] = merged.obj[k];
    else delete out[k]; // dropped by the merge (propagated deletion) -> remove
  }
  return JSON.stringify(out, null, 2);
}
