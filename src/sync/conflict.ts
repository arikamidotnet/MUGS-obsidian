/**
 * MUGS — file-level conflict records.
 *
 * A {@link FileConflict} captures the three versions of one diverged file (base +
 * ours + theirs) so it can be persisted durably and resolved later, even across
 * sessions or after a rebase moves the working tree. Resolution picks a winner
 * ("ours" / "theirs" / "both") and records the resulting content; once resolved
 * the mapping is no longer blocked on that file.
 *
 * Pure and dependency-free (like classifier.ts), so it is pinned by tests.
 */
import { type FileDiff } from "./classifier";
import { threeWayMerge, type MergeResult } from "./merge";
import { fieldMergeFileForPath, fieldMergeShared } from "./obsidianFieldMerge";
import type { FileConflict } from "../types";

/** Re-exported so consumers of this module get the record type alongside the helpers. */
export type { FileConflict };

/** How to resolve a conflicting file. */
export type ResolveChoice = "ours" | "theirs" | "both";

/**
 * Build conflict records for every file that genuinely diverges. Uses the same
 * {@link threeWayMerge} verdict as the sync driver, so a modify/delete or
 * delete/delete (which resolve cleanly) is NOT surfaced as a content conflict —
 * only overlapping add/add or edit/edit conflicts appear here.
 */
export function collectConflicts(diffs: FileDiff[]): FileConflict[] {
  const out: FileConflict[] = [];
  for (const d of diffs) {
    const m = threeWayMerge(d.base, d.local, d.remote);
    if (m.conflict) {
      out.push({
        path: d.path,
        base: d.base,
        ours: d.local ?? "",
        theirs: d.remote ?? "",
        ...(d.local === undefined ? { oursAbsent: true } : {}),
        ...(d.remote === undefined ? { theirsAbsent: true } : {}),
      });
    }
  }
  return out;
}

/** Compute the resolved text for a choice. "both" auto-merges when possible and
 * otherwise concatenates ours then theirs (so neither side's content is lost).
 * Field-merge settings files merge per-KEY (never line-concatenated): "ours"/
 * "theirs" take that side's shared projection as-is, "both" resolves each shared
 * key to the chosen side's value so the output stays valid JSON. */
export function resolveConflict(c: FileConflict, choice: ResolveChoice): string {
  const fm = fieldMergeFileForPath(c.path);
  if (fm) {
    // "ours" / "theirs" pick one side's (already-canonical) shared projection.
    if (choice === "ours") return c.ours;
    if (choice === "theirs") return c.theirs;
    // "both": resolve each shared key to the remote value (the side a teammate
    // last changed wins deterministically); a genuinely divergent pair is still
    // merged per-key rather than concatenated into invalid JSON.
    const merged = fieldMergeShared(fm, c.base, c.ours, c.theirs, "theirs");
    return merged.kind === "clean" ? merged.merged : c.theirs;
  }
  switch (choice) {
    case "ours":
      return c.ours;
    case "theirs":
      return c.theirs;
    case "both": {
      const merged = threeWayMerge(c.base ?? "", c.ours, c.theirs);
      return merged.conflict ? [c.ours, c.theirs].join("\n") : merged.content;
    }
  }
}

/** Return a copy of the conflict marked resolved with its resolved content recorded. */
export function applyResolution(c: FileConflict, choice: ResolveChoice): FileConflict {
  return { ...c, resolved: true, resolvedContent: resolveConflict(c, choice) };
}

/** True when the conflict has been resolved. */
export function isResolved(c: FileConflict): boolean {
  return c.resolved === true;
}

/** Only the conflicts that still need resolution. */
export function unresolvedConflicts(conflicts: FileConflict[]): FileConflict[] {
  return conflicts.filter((c) => !isResolved(c));
}

/**
 * Resolve one file's conflict and return the updated list with that entry removed,
 * plus its resolved content. Returns undefined when no conflict for `path` exists so
 * callers can treat an unknown path as a no-op. Pure — performs no I/O.
 */
export function resolveConflictFile(
  conflicts: FileConflict[],
  path: string,
  choice: ResolveChoice,
): { conflicts: FileConflict[]; resolvedContent: string } | undefined {
  const hit = conflicts.find((c) => c.path === path);
  if (!hit) return undefined;
  return {
    conflicts: conflicts.filter((c) => c.path !== path),
    resolvedContent: resolveConflict(hit, choice),
  };
}

/** The three versions of one file to merge. `undefined` ours/theirs is a deletion. */
export interface FileVersions {
  path: string;
  base?: string;
  /** Current local ("ours") content, or undefined if deleted locally. */
  ours?: string;
  /** Current remote ("theirs") content, or undefined if deleted remotely. */
  theirs?: string;
}

/** A clean (non-conflicting) merged file ready to write into the working tree. */
export interface AppliedFile {
  path: string;
  content: string;
}

/** A file that both sides deleted — recorded so the driver removes it from the working tree. */
export interface AppliedDelete {
  path: string;
}

/** The result of applying a merge set: files to write and/or deletions to perform. */
export type AppliedChange = AppliedFile | AppliedDelete;

/**
 * Merge a set of files at once: divergent files become {@link FileConflict}s, and
 * clean changes are returned as {@link AppliedFile}s to write into the working
 * tree. A file whose merged result equals BOTH sides is a true no-op and omitted;
 * a result that differs from either side must be written (an ours-only change
 * still needs writing wherever the older content lives — e.g. the clone, when
 * "ours" is the vault). A deletion by one side of a file the other side did NOT
 * touch propagates as a deletion; only modify/delete (the survivor actually
 * changed it) keeps the surviving content.
 */
export function applyMerge(entries: FileVersions[]): { applied: AppliedChange[]; conflicts: FileConflict[] } {
  const applied: AppliedChange[] = [];
  const conflicts: FileConflict[] = [];
  for (const e of entries) {
    // Settings files that field-merge (theme + shared app settings) merge per-KEY,
    // not by line-diff3: a line merge of two independently-edited JSON objects is
    // not canonical-stable and manufactures spurious conflicts. The vault mirror
    // projects these files to their shared keys, so base/ours/theirs here are
    // ALREADY shared-key projections — only the shared keys participate and
    // personal keys can never enter the result.
    const fm = fieldMergeFileForPath(e.path);
    let merged: MergeResult;
    if (fm) {
      const r = fieldMergeShared(fm, e.base, e.ours, e.theirs);
      const oursAbsent = e.ours === undefined;
      const theirsAbsent = e.theirs === undefined;
      merged = r.kind === "clean"
        ? { content: r.merged, conflict: false, oursAbsent, theirsAbsent }
        : { content: "", conflict: true, oursAbsent, theirsAbsent };
    } else {
      merged = threeWayMerge(e.base, e.ours, e.theirs);
    }
    if (merged.conflict) {
      // Genuine overlap conflict — capture absent flags so the diff view can render deletes.
      conflicts.push({
        path: e.path,
        base: e.base,
        ours: e.ours ?? "",
        theirs: e.theirs ?? "",
        ...(e.ours === undefined ? { oursAbsent: true } : {}),
        ...(e.theirs === undefined ? { theirsAbsent: true } : {}),
      });
    } else if (merged.oursAbsent && merged.theirsAbsent) {
      // Both sides deleted the file -> record a deletion to apply.
      applied.push({ path: e.path });
    } else if (merged.oursAbsent && e.theirs !== undefined && e.theirs === e.base) {
      // We deleted a file the remote did not touch -> the deletion propagates
      // (the generic modify/delete rule would keep theirs and resurrect it).
      applied.push({ path: e.path });
    } else if (merged.theirsAbsent && e.ours !== undefined && e.ours === e.base) {
      // The remote deleted a file we did not touch -> take the deletion instead
      // of writing our (unchanged) copy back over it.
      applied.push({ path: e.path });
    } else {
      // A write is needed unless the merged result already equals every side that
      // is PRESENT. An absent side (undefined) is not a "current state" — the file
      // must be created/propagated there, so it can never make the pass a no-op.
      // (The old `?? ""` here conflated an absent side with an empty file, silently
      // dropping brand-new empty files: merged "" === (undefined ?? "").)
      const oursUnchanged = e.ours !== undefined && merged.content === e.ours;
      const theirsUnchanged = e.theirs !== undefined && merged.content === e.theirs;
      if (!(oursUnchanged && theirsUnchanged)) {
        applied.push({ path: e.path, content: merged.content });
      }
    }
  }
  return { applied, conflicts };
}
