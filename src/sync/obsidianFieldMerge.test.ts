/**
 * obsidianFieldMerge — pure unit tests: the per-key 3-way semantics, the
 * personal-key preservation, and the conflict surfacing.
 */
import { describe, it, expect } from "vitest";
import {
  isFieldMergeFile,
  fieldMergeFileForPath,
  projectSharedKeys,
  fieldMergeShared,
  mergeIntoLocal,
  parseSettingsObject,
  SHARED_KEYS,
} from "./obsidianFieldMerge";

const APP = "appearance.json" as const;

describe("isFieldMergeFile", () => {
  it("matches only .obsidian/{appearance,settings,app}.json, segment-exact", () => {
    expect(isFieldMergeFile(".obsidian/appearance.json")).toBe("appearance.json");
    expect(isFieldMergeFile(".obsidian/settings.json")).toBe("settings.json");
    expect(isFieldMergeFile(".obsidian/app.json")).toBe("app.json");
    // A plugin's own data file of the same leaf name is NOT the vault settings.
    expect(isFieldMergeFile(".obsidian/plugins/whatever/settings.json")).toBeUndefined();
    expect(isFieldMergeFile("appearance.json")).toBeUndefined();
    expect(isFieldMergeFile(".obsidian/workspace.json")).toBeUndefined();
    expect(isFieldMergeFile("/.obsidian/appearance.json")).toBe("appearance.json");
  });
});

describe("fieldMergeFileForPath", () => {
  it("detects by the .obsidian/<leaf> segment pair, prefix-independent", () => {
    // Vault-relative (no prefix).
    expect(fieldMergeFileForPath(".obsidian/app.json")).toBe("app.json");
    // A mapping with a remotePath prefix: the segment pair still matches.
    expect(fieldMergeFileForPath("team/.obsidian/app.json")).toBe("app.json");
    expect(fieldMergeFileForPath("a/b/.obsidian/appearance.json")).toBe("appearance.json");
    // A plugin's own data.json never matches (leaf must sit DIRECTLY under .obsidian).
    expect(fieldMergeFileForPath(".obsidian/plugins/whatever/data.json")).toBeUndefined();
    expect(fieldMergeFileForPath(".obsidian/plugins/whatever/app.json")).toBeUndefined();
    // A nested .obsidian/ deeper than one segment is not the vault settings root.
    expect(fieldMergeFileForPath(".obsidian/nested/app.json")).toBeUndefined();
    // Unrelated paths.
    expect(fieldMergeFileForPath("notes/app.json")).toBeUndefined();
    expect(fieldMergeFileForPath("app.json")).toBeUndefined();
  });
});

describe("projectSharedKeys", () => {
  it("projects only the shared keys, 2-space canonical", () => {
    const full = JSON.stringify({ baseFontSize: 17, theme: "system", cssTheme: "Minimal", accentColor: "#7f908e", other: 1 });
    expect(projectSharedKeys(APP, full)).toBe(JSON.stringify({ theme: "system", cssTheme: "Minimal", accentColor: "#7f908e" }, null, 2));
  });
  it("returns undefined for non-object / malformed / array content", () => {
    expect(projectSharedKeys(APP, undefined)).toBeUndefined();
    expect(projectSharedKeys(APP, "not json")).toBeUndefined();
    expect(projectSharedKeys(APP, "[1,2]")).toBeUndefined();
    expect(projectSharedKeys(APP, "42")).toBeUndefined();
    expect(projectSharedKeys(APP, "null")).toBeUndefined();
  });
  it("an object with no shared keys yet projects to an empty object", () => {
    expect(projectSharedKeys(APP, JSON.stringify({ baseFontSize: 15 }))).toBe("{}");
  });
});

describe("parseSettingsObject", () => {
  it("accepts only non-null JSON objects", () => {
    expect(parseSettingsObject("{}").ok).toBe(true);
    expect(parseSettingsObject("1").ok).toBe(false);
    expect(parseSettingsObject("[]").ok).toBe(false);
    expect(parseSettingsObject(undefined).ok).toBe(false);
  });
});

describe("fieldMergeShared", () => {
  it("identical sides -> that value (clean)", () => {
    const t = JSON.stringify({ theme: "dark", cssTheme: "X" });
    const r = fieldMergeShared(APP, t, t, t);
    expect(r).toEqual({ kind: "clean", merged: JSON.stringify({ theme: "dark", cssTheme: "X" }, null, 2) });
  });
  it("remote-only change wins when local is unchanged (theirs)", () => {
    const base = JSON.stringify({ theme: "light" });
    const ours = base; // unchanged
    const theirs = JSON.stringify({ theme: "dark", cssTheme: "Minimal" });
    const r = fieldMergeShared(APP, base, ours, theirs);
    expect(r).toMatchObject({ kind: "clean" });
    if (r.kind === "clean") expect(JSON.parse(r.merged)).toEqual({ theme: "dark", cssTheme: "Minimal" });
  });
  it("local-only change wins when remote is unchanged (ours)", () => {
    const base = JSON.stringify({ theme: "light" });
    const ours = JSON.stringify({ theme: "moonstone" });
    const theirs = base;
    const r = fieldMergeShared(APP, base, ours, theirs);
    if (r.kind !== "clean") throw new Error("expected clean");
    expect(JSON.parse(r.merged)).toEqual({ theme: "moonstone" });
  });
  it("both sides changed the SAME key differently -> conflict, never guessed", () => {
    const base = JSON.stringify({ theme: "light" });
    const ours = JSON.stringify({ theme: "dark" });
    const theirs = JSON.stringify({ theme: "moonstone" });
    const r = fieldMergeShared(APP, base, ours, theirs);
    expect(r).toEqual({ kind: "conflict", conflicting: ["theme"] });
  });
  it("independent keys changed on different sides merge cleanly", () => {
    const base = JSON.stringify({ theme: "light", accentColor: "#111" });
    const ours = JSON.stringify({ theme: "dark", accentColor: "#111" });
    const theirs = JSON.stringify({ theme: "light", accentColor: "#7f908e" });
    const r = fieldMergeShared(APP, base, ours, theirs);
    if (r.kind !== "clean") throw new Error("expected clean");
    expect(JSON.parse(r.merged)).toEqual({ theme: "dark", accentColor: "#7f908e" });
  });
  it("a key added on one side is carried, not a conflict", () => {
    const base = JSON.stringify({ theme: "light" });
    const ours = base;
    const theirs = JSON.stringify({ theme: "light", cssTheme: "Minimal" });
    const r = fieldMergeShared(APP, base, ours, theirs);
    if (r.kind !== "clean") throw new Error("expected clean");
    expect(JSON.parse(r.merged)).toEqual({ theme: "light", cssTheme: "Minimal" });
  });
  it("a non-object side is treated as having no shared keys (no false conflict)", () => {
    const base = JSON.stringify({ theme: "light" });
    const ours = "not-json";
    const theirs = JSON.stringify({ theme: "dark" });
    const r = fieldMergeShared(APP, base, ours, theirs);
    // ours is unusable -> treated as empty; remote's theme is taken.
    expect(r).toMatchObject({ kind: "clean" });
  });
  it("personal keys never appear in the merged projection", () => {
    const base = JSON.stringify({ theme: "light", baseFontSize: 14 });
    const ours = JSON.stringify({ theme: "dark", baseFontSize: 14 });
    const theirs = JSON.stringify({ theme: "light", baseFontSize: 20 });
    const r = fieldMergeShared(APP, base, ours, theirs);
    if (r.kind !== "clean") throw new Error("expected clean");
    expect(r.merged).not.toContain("baseFontSize");
  });
  it("remote deletion propagates when local is unchanged (no resurrection)", () => {
    // base + local both have cssTheme; remote removed it and is otherwise
    // unchanged -> the deletion propagates (cssTheme dropped, theme kept).
    const base = JSON.stringify({ theme: "light", cssTheme: "Minimal" });
    const ours = base; // local unchanged
    const theirs = JSON.stringify({ theme: "light" }); // remote dropped cssTheme
    const r = fieldMergeShared(APP, base, ours, theirs);
    if (r.kind !== "clean") throw new Error("expected clean");
    expect(JSON.parse(r.merged)).toEqual({ theme: "light" });
  });
  it("modify/delete keeps the side that actually changed the key", () => {
    // base has cssTheme; local CHANGED it, remote DELETED it -> local's change wins
    // (modify/delete is not a deletion; the survivor changed it).
    const base = JSON.stringify({ theme: "light", cssTheme: "Minimal" });
    const ours = JSON.stringify({ theme: "light", cssTheme: "Custom" }); // local modified
    const theirs = JSON.stringify({ theme: "light" }); // remote deleted
    const r = fieldMergeShared(APP, base, ours, theirs);
    if (r.kind !== "clean") throw new Error("expected clean");
    expect(JSON.parse(r.merged)).toEqual({ theme: "light", cssTheme: "Custom" });
  });
  it("local deletion propagates when remote is unchanged", () => {
    const base = JSON.stringify({ theme: "light", cssTheme: "Minimal" });
    const ours = JSON.stringify({ theme: "light" }); // local dropped cssTheme
    const theirs = base; // remote unchanged
    const r = fieldMergeShared(APP, base, ours, theirs);
    if (r.kind !== "clean") throw new Error("expected clean");
    expect(JSON.parse(r.merged)).toEqual({ theme: "light" });
  });
  it("a brand-new key (absent from base) on one side is carried", () => {
    const base = JSON.stringify({ theme: "light" });
    const ours = base;
    const theirs = JSON.stringify({ theme: "light", accentColor: "#7f908e" }); // new remote key
    const r = fieldMergeShared(APP, base, ours, theirs);
    if (r.kind !== "clean") throw new Error("expected clean");
    expect(JSON.parse(r.merged)).toEqual({ theme: "light", accentColor: "#7f908e" });
  });
  it("tieBreak resolves a same-key divergence deterministically instead of conflicting", () => {
    const base = JSON.stringify({ theme: "light" });
    const ours = JSON.stringify({ theme: "dark" });
    const theirs = JSON.stringify({ theme: "moonstone" });
    const o = fieldMergeShared(APP, base, ours, theirs, "ours");
    if (o.kind !== "clean") throw new Error("expected clean with tieBreak ours");
    expect(JSON.parse(o.merged)).toEqual({ theme: "dark" });
    const t = fieldMergeShared(APP, base, ours, theirs, "theirs");
    if (t.kind !== "clean") throw new Error("expected clean with tieBreak theirs");
    expect(JSON.parse(t.merged)).toEqual({ theme: "moonstone" });
  });
  it("app.json merges its own shared keys (link/trash behavior), personal prefs stay out", () => {
    const APPJSON = "app.json" as const;
    const base = JSON.stringify({ useMarkdownLinks: true, trashOption: "local", spellcheck: true });
    const ours = JSON.stringify({ useMarkdownLinks: false, trashOption: "local", spellcheck: true });
    const theirs = JSON.stringify({ useMarkdownLinks: true, trashOption: "trash", spellcheck: false });
    const r = fieldMergeShared(APPJSON, base, ours, theirs);
    if (r.kind !== "clean") throw new Error("expected clean");
    // useMarkdownLinks (local changed) + trashOption (remote changed) both win;
    // spellcheck is personal and never appears.
    expect(JSON.parse(r.merged)).toEqual({ useMarkdownLinks: false, trashOption: "trash" });
  });
});

describe("mergeIntoLocal", () => {
  it("applies shared keys onto the full local file, preserving personal keys", () => {
    const local = JSON.stringify({ baseFontSize: 17, theme: "light", cssTheme: "Minimal", showRibbon: false });
    const mergedShared = JSON.stringify({ theme: "dark", cssTheme: "Minimal" });
    const out = JSON.parse(mergeIntoLocal(APP, local, mergedShared));
    expect(out).toEqual({ baseFontSize: 17, theme: "dark", cssTheme: "Minimal", showRibbon: false });
  });
  it("a missing/unparsable local file yields the merged shared projection", () => {
    const mergedShared = JSON.stringify({ theme: "dark" });
    expect(mergeIntoLocal(APP, undefined, mergedShared)).toBe(mergedShared);
    expect(mergeIntoLocal(APP, "corrupt", mergedShared)).toBe(mergedShared);
  });
  it("removes a shared key the merge dropped (propagated deletion), keeping personal keys", () => {
    // Local has cssTheme (personal-adjacent shared key) but the merged projection
    // dropped it (remote deleted it, local unchanged) -> it must be REMOVED, not kept.
    const local = JSON.stringify({ baseFontSize: 17, theme: "light", cssTheme: "Minimal", showRibbon: false });
    const mergedShared = JSON.stringify({ theme: "dark" }); // cssTheme absent in merged
    const out = JSON.parse(mergeIntoLocal(APP, local, mergedShared));
    expect(out).toEqual({ baseFontSize: 17, theme: "dark", showRibbon: false });
    expect("cssTheme" in out).toBe(false);
  });
  it("round-trips: projectSharedKeys(mergeIntoLocal(...)) === mergedShared (canonical)", () => {
    // The engine verifies vault writes byte-exactly by re-projecting. `mergedShared`
    // here is always the CANONICAL 2-space output fieldMergeShared produces, so this
    // mirrors the real invariant: project(mergeIntoLocal(local, canonical)) === canonical.
    const C = (o: unknown) => JSON.stringify(o, null, 2);
    const cases: Array<[local: string | undefined, mergedShared: string]> = [
      [JSON.stringify({ baseFontSize: 17, theme: "light", cssTheme: "Minimal" }), C({ theme: "dark", cssTheme: "Minimal" })],
      [JSON.stringify({ baseFontSize: 17 }), C({ theme: "dark" })],
      [undefined, C({ theme: "system", cssTheme: "Minimal", accentColor: "#7f908e" })],
      [JSON.stringify({ theme: "light", accentColor: "#111", baseFontSize: 14 }), C({ theme: "light" })],
      ["corrupt", C({ theme: "dark" })],
    ];
    for (const [local, mergedShared] of cases) {
      const out = mergeIntoLocal(APP, local, mergedShared);
      expect(projectSharedKeys(APP, out)).toBe(mergedShared);
    }
  });
  it("SHARED_KEYS is a documented, non-empty set per file", () => {
    expect(SHARED_KEYS["appearance.json"].length).toBeGreaterThan(0);
    expect(SHARED_KEYS["settings.json"].length).toBeGreaterThan(0);
    expect(SHARED_KEYS["app.json"].length).toBeGreaterThan(0);
  });
});
