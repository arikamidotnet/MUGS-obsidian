/**
 * MUGS — battle-test suite: drive the REAL plugin sync path end-to-end.
 *
 * Unlike the driver.*.e2e tests (which inject a hand-rolled VaultMirror), these
 * tests construct a REAL MugsPlugin and drive its REAL performSync / tickSync /
 * vaultMirror / workingTreeWriter / store against:
 *   - a faithful Obsidian filesystem adapter whose getFiles() SKIPS dot-folders
 *     (the production shape that exposed the .obsidian config-sync bug — the
 *     hand-rolled e2e mirrors listed dot-folders and so never caught it), and
 *   - real git (bare remote + real clones under the vault, hermetic identity).
 *
 * Purpose: catch what unit + hand-rolled-mirror tests miss — real mirror
 * list/listable agreement, config-file scoping through the ACTUAL engine,
 * bidirectional two-device sync, the scheduler's .obsidian dirtiness check
 * agreeing with the engine's snapshot (no false-positive "pending" loop),
 * remote-change detection without local edits, and the retry-storm guard on
 * the real tick path with a genuinely unreachable remote.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hoisted = vi.hoisted(() => ({ timers: { intervals: new Set<number>(), timeouts: new Set<number>() } }));

vi.mock("obsidian", () => {
  class FakeNotice { constructor(public message: string, public timeout?: number) {} }
  class FakePlugin {
    app: unknown; manifest: unknown;
    constructor() { this.app = {}; this.manifest = { id: "mugs", version: "test" }; }
    addStatusBarItem() { return { addClass() {}, addEventListener() {}, empty() {}, setText() {}, setAttribute() {} }; }
    registerInterval(id: number) { hoisted.timers.intervals.add(id); return id; }
    registerDomEvent() {}
    registerEvent() {}
    addSettingTab() {}
    addRibbonIcon() {}
    addCommand() {}
    registerView() {}
    registerMcpServer?() {}
    loadData() { return {}; }
    saveData(_d: unknown) {}
  }
  return {
    Plugin: FakePlugin,
    Notice: FakeNotice,
    Modal: class { contentEl: unknown = { empty() {} }; constructor(_app?: unknown) {} onOpen() {} onClose() {} open() { this.onOpen(); } close() { this.onClose(); } },
    EventRef: class {},
    PluginSettingTab: class {},
    Setting: class { setName() { return this; } setDesc() { return this; } addToggle() { return this; } addDropdown() { return this; } addText() { return this; } addTextArea() { return this; } addButton() { return this; } addField() { return this; } },
    ItemView: class { constructor(_leaf?: unknown) {} onload() {} onunload() {} getViewType() { return ""; } },
    MarkdownView: class {},
    TFile: class { path = ""; basename = ""; extension = ""; },
    TFolder: class {},
    WorkspaceLeaf: class {},
    View: class {},
    TAbstractFile: class {},
  };
});

const doc: unknown = { visibilityState: "visible", addEventListener: (_t: string, _cb: unknown) => {}, removeEventListener: () => {} };
(globalThis as Record<string, unknown>).document = doc;
function installTimerDelegation(): void {
  const g = globalThis as Record<string, unknown>;
  g.window = g.window ?? {};
  const w = g.window as Record<string, unknown>;
  w.setTimeout = (fn: unknown, ms?: number) => setTimeout(fn as () => void, ms ?? 0);
  w.clearTimeout = (id: unknown) => clearTimeout(id as number);
  w.setInterval = (fn: unknown, ms?: number) => setInterval(fn as () => void, ms ?? 0);
  w.clearInterval = (id: unknown) => clearInterval(id as number);
}
installTimerDelegation();

import { MugsStore, MemoryIO } from "./store";
import { DEFAULT_SETTINGS } from "./types";
import type { Credential, FolderMapping } from "./types";
import { installHermeticGitIdentity, hermeticExecSync, recordedCloneDir } from "./sync/testkit";

installHermeticGitIdentity();

/** The production Obsidian adapter shape: getFiles() returns only non-dot-folder
 *  files (Obsidian's registry never lists dot-folders), while adapter.list() walks
 *  ANY folder including .obsidian. The two seams disagree about dot-folders — that
 *  asymmetry is what the .obsidian config-sync bug exploited. */
function makeFsVault(vaultBase: string): {
  getFiles: () => Array<{ path: string; extension: string }>;
  adapter: {
    getBasePath: () => string;
    read: (p: string) => Promise<string>;
    write: (p: string, data: string | ArrayBuffer) => Promise<void>;
    remove: (p: string) => Promise<void>;
    mkdir: (p: string) => Promise<void>;
    stat: (p: string) => Promise<{ mtime: number; size: number } | null>;
    exists: (p: string) => Promise<boolean>;
    list: (p: string) => Promise<Array<{ name: string; type: "file" | "folder" }>>;
  };
} {
  const getFiles = (): Array<{ path: string; extension: string }> => {
    const out: Array<{ path: string; extension: string }> = [];
    const walk = (dir: string, rel: string): void => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir)) {
        if (e.startsWith(".")) continue; // Obsidian never registers dot-folders
        const abs = join(dir, e);
        const p = rel ? `${rel}/${e}` : e;
        if (statSync(abs).isDirectory()) walk(abs, p);
        else out.push({ path: p, extension: e.includes(".") ? e.slice(e.lastIndexOf(".") + 1) : "" });
      }
    };
    walk(vaultBase, "");
    return out;
  };
  const adapter = {
    getBasePath: () => vaultBase,
    read: async (p: string): Promise<string> => readFileSync(join(vaultBase, p), "utf8"),
    write: async (p: string, data: string | ArrayBuffer): Promise<void> => {
      const abs = join(vaultBase, p);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, typeof data === "string" ? data : new Uint8Array(data));
    },
    remove: async (p: string): Promise<void> => {
      const abs = join(vaultBase, p);
      if (existsSync(abs)) rmSync(abs);
    },
    mkdir: async (p: string): Promise<void> => { mkdirSync(join(vaultBase, p), { recursive: true }); },
    stat: async (p: string): Promise<{ mtime: number; size: number } | null> => {
      const abs = join(vaultBase, p);
      return existsSync(abs) ? { mtime: statSync(abs).mtimeMs, size: statSync(abs).size } : null;
    },
    exists: async (p: string): Promise<boolean> => existsSync(join(vaultBase, p)),
    list: async (p: string): Promise<Array<{ name: string; type: "file" | "folder" }>> => {
      const abs = join(vaultBase, p);
      if (!existsSync(abs) || !statSync(abs).isDirectory()) return [];
      return readdirSync(abs).map((name) => ({ name, type: (statSync(join(abs, name)).isDirectory() ? "folder" : "file") as "file" | "folder" }));
    },
  };
  return { getFiles, adapter };
}

/** A real plugin instance bound to a faithful fs vault + real store. The handle
 *  type names the (private) seams the tests drive; the class is cast through
 *  unknown because its private members make it nominally incompatible — this is
 *  the established pattern for reaching plugin internals from tests. */
interface PluginHandle {
  store: MugsStore;
  app: unknown;
  updateStatusBar: (state: string, detail?: string) => void;
  notifyUi: () => void;
  lastRunAt?: number;
  dirtySince?: number;
  startupUncertain: boolean;
  backoffUntil?: number;
  queuedSync: boolean;
  runSync: (quiet?: boolean) => Promise<void>;
  executeSync: (quiet?: boolean, mappingId?: string, reviewOwned?: boolean, remoteCheckOnly?: boolean) => Promise<boolean>;
  tickSync: (eventTriggered?: boolean) => Promise<void>;
  fullPassWarranted: () => Promise<boolean>;
  performSync: (quiet: boolean, mappingId?: string) => Promise<boolean>;
}

/** main.ts imports `obsidian` at module level, so it can only be imported after
 *  the mock above is installed — dynamic import is required here (same as
 *  main.runtime.test.ts). */
async function loadPluginHandle(vaultBase: string): Promise<PluginHandle> {
  const mod = await import("./main");
  const Ctor = mod.default as unknown as new () => PluginHandle;
  const p = new Ctor();
  const fs = makeFsVault(vaultBase);
  p.app = {
    vault: { getFiles: fs.getFiles, adapter: fs.adapter, on: () => ({ unsubscribe() {} }) },
    workspace: { on: () => ({ unsubscribe() {} }), iterateAllLeaves: () => {}, getLeavesOfType: () => [], getLeaf: () => ({ setViewState: async () => {} }), getRightLeaf: () => null },
  };
  // No Obsidian DOM in tests: silence the status surface (it would touch statusEl).
  p.updateStatusBar = () => {};
  p.notifyUi = () => {};
  return p;
}

function makeStore(cred: Credential, mapping: FolderMapping, opts: { configEnabled: boolean; intervalSeconds?: number }): MugsStore {
  const seed = structuredClone(DEFAULT_SETTINGS);
  seed.credentials = [cred];
  seed.mappings = [mapping];
  seed.sync.intervalSeconds = opts.intervalSeconds ?? 300;
  seed.sync.obsidianConfig = { enabled: opts.configEnabled, entries: [] };
  const store = new MugsStore(new MemoryIO(seed));
  // load() runs the REAL parseSettings validation over the seeded data.json shape.
  void store.load().catch(() => { /* load never throws; parse errors degrade to defaults */ });
  return store;
}

async function makeDevice(vaultBase: string, remotePlain: string, label: string, opts: { configEnabled: boolean; intervalSeconds?: number }): Promise<PluginHandle> {
  const p = await loadPluginHandle(vaultBase);
  const cred: Credential = { id: `cred-${label}`, label, kind: "local", token: "local", baseUrl: `file://${remotePlain}` };
  const mapping: FolderMapping = { id: `map-${label}`, label: `Vault ${label}`, localFolder: ".", remotePath: "", providerId: cred.id, direction: "push-pull" };
  p.store = makeStore(cred, mapping, opts);
  await p.store.load();
  return p;
}

/** One real FULL pass through the production sync (performSync, not the probe). */
async function fullSync(p: PluginHandle): Promise<boolean> {
  return p.performSync(true, undefined);
}

function repoTree(bareRemote: string, into: string): string {
  hermeticExecSync(`git clone -q "${bareRemote}" "${into}"`);
  return hermeticExecSync(`git -C "${into}" ls-tree -r --name-only HEAD`).toString();
}

describe("battle — real plugin sync path (real vaultMirror + real git)", () => {
  let base: string;
  let remotePlain: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "mugs-battle-"));
    remotePlain = join(base, "remote.git");
    hermeticExecSync(`git init -q --bare -b main "${remotePlain}"`);
  });
  afterEach(() => { rmSync(base, { recursive: true, force: true }); });

  it("two devices: notes push/pull bidirectionally with no loss", async () => {
    const vaultA = join(base, "vaultA");
    const vaultB = join(base, "vaultB");
    mkdirSync(join(vaultA, "Notes"), { recursive: true });
    writeFileSync(join(vaultA, "Notes", "shared.md"), "# shared\n");
    writeFileSync(join(vaultA, "Notes", "fromA.md"), "A note\n");
    mkdirSync(vaultB, { recursive: true });

    const A = await makeDevice(vaultA, remotePlain, "A", { configEnabled: false });
    await fullSync(A); // first sync: empty remote -> A's vault is uploaded

    // Device B (empty vault) pulls everything.
    const B = await makeDevice(vaultB, remotePlain, "B", { configEnabled: false });
    await fullSync(B);
    expect(readFileSync(join(vaultB, "Notes", "shared.md"), "utf8")).toBe("# shared\n");
    expect(readFileSync(join(vaultB, "Notes", "fromA.md"), "utf8")).toBe("A note\n");

    // B adds a note, syncs up; A syncs and receives it. Nothing lost either way.
    writeFileSync(join(vaultB, "Notes", "fromB.md"), "B note\n");
    await fullSync(B);
    await fullSync(A);
    expect(readFileSync(join(vaultA, "Notes", "fromB.md"), "utf8")).toBe("B note\n");
    expect(readFileSync(join(vaultB, "Notes", "fromA.md"), "utf8")).toBe("A note\n");
  });

  it("config sync through the REAL vaultMirror: vault-wide pushes+pulls; personal + plugin data.json stay local", async () => {
    const vaultA = join(base, "vaultA");
    const vaultB = join(base, "vaultB");
    mkdirSync(vaultA, { recursive: true });
    mkdirSync(vaultB, { recursive: true });
    mkdirSync(join(vaultA, "Notes"), { recursive: true });
    writeFileSync(join(vaultA, "Notes", "note.md"), "# note\n");
    // Vault-wide config: a shared snippet + the enabled community/core plugin lists.
    mkdirSync(join(vaultA, ".obsidian", "snippets"), { recursive: true });
    writeFileSync(join(vaultA, ".obsidian", "snippets", "theme.css"), "body { background: #111; }\n");
    writeFileSync(join(vaultA, ".obsidian", "community-plugins.json"), JSON.stringify(["templater", "dataview"]));
    writeFileSync(join(vaultA, ".obsidian", "core-plugins.json"), JSON.stringify({ "file-explorer": true, "daily-notes": true }));
    // Personal: workspace.json (per-device UI state) — must never leave A.
    writeFileSync(join(vaultA, ".obsidian", "workspace.json"), '{"personal":true}\n');
    // Protected: MUGS's own plugin data.json — must never leave A.
    mkdirSync(join(vaultA, ".obsidian", "plugins", "mugs-obsidian"), { recursive: true });
    writeFileSync(join(vaultA, ".obsidian", "plugins", "mugs-obsidian", "data.json"), '{"secret":"A"}');
    // A binary file in a shared config dir — listable() says it can never be
    // listed, so it must never push (list/listable/scheduler agreement).
    writeFileSync(join(vaultA, ".obsidian", "snippets", "pixel.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const A = await makeDevice(vaultA, remotePlain, "cfgA", { configEnabled: true });
    await fullSync(A);

    // B pulls: gets the shared config + note, never the personal/protected/binary.
    const B = await makeDevice(vaultB, remotePlain, "cfgB", { configEnabled: true });
    await fullSync(B);
    expect(readFileSync(join(vaultB, "Notes", "note.md"), "utf8")).toBe("# note\n");
    expect(readFileSync(join(vaultB, ".obsidian", "snippets", "theme.css"), "utf8")).toContain("background");
    expect(JSON.parse(readFileSync(join(vaultB, ".obsidian", "community-plugins.json"), "utf8"))).toEqual(["templater", "dataview"]);
    expect(JSON.parse(readFileSync(join(vaultB, ".obsidian", "core-plugins.json"), "utf8"))).toEqual({ "file-explorer": true, "daily-notes": true });
    expect(existsSync(join(vaultB, ".obsidian", "workspace.json"))).toBe(false);
    expect(existsSync(join(vaultB, ".obsidian", "plugins", "mugs-obsidian", "data.json"))).toBe(false);
    expect(existsSync(join(vaultB, ".obsidian", "snippets", "pixel.png"))).toBe(false);

    // The remote tree proves what actually left the machine.
    const tree = repoTree(remotePlain, join(base, "check"));
    expect(tree).toContain(".obsidian/snippets/theme.css");
    expect(tree).toContain(".obsidian/community-plugins.json");
    expect(tree).toContain(".obsidian/core-plugins.json");
    expect(tree).toContain("Notes/note.md");
    expect(tree).not.toContain("workspace.json");
    expect(tree).not.toContain("data.json");
    expect(tree).not.toContain("pixel.png");
  });

  it("field-merge: theme + shared app keys sync across devices, personal keys (baseFontSize) stay per-device, repo stores ONLY shared keys", async () => {
    const vaultA = join(base, "vaultA");
    const vaultB = join(base, "vaultB");
    mkdirSync(vaultA, { recursive: true });
    mkdirSync(vaultB, { recursive: true });
    // A and B share the same shared keys, but each has a DIFFERENT personal
    // baseFontSize. app.json likewise: shared behavior keys identical, personal
    // spellcheck differs.
    const appearanceA = { baseFontSize: 17, theme: "light", cssTheme: "Minimal" };
    const appearanceB = { baseFontSize: 22, theme: "light", cssTheme: "Minimal" };
    const appA = { useMarkdownLinks: true, trashOption: "local", spellcheck: true, readableLineLength: 70 };
    const appB = { useMarkdownLinks: true, trashOption: "local", spellcheck: false, readableLineLength: 90 };
    const obsA = join(vaultA, ".obsidian");
    const obsB = join(vaultB, ".obsidian");
    mkdirSync(obsA, { recursive: true });
    mkdirSync(obsB, { recursive: true });
    writeFileSync(join(obsA, "appearance.json"), JSON.stringify(appearanceA, null, 2));
    writeFileSync(join(obsA, "app.json"), JSON.stringify(appA, null, 2));
    writeFileSync(join(obsB, "appearance.json"), JSON.stringify(appearanceB, null, 2));
    writeFileSync(join(obsB, "app.json"), JSON.stringify(appB, null, 2));

    const A = await makeDevice(vaultA, remotePlain, "fmA", { configEnabled: true });
    await fullSync(A); // push-first: A's shared projection is the remote baseline

    // The remote holds ONLY the shared keys — the personal baseFontSize /
    // spellcheck / readableLineLength must never leave the machine.
    const showRemote = (path: string): unknown => {
      const scratch = join(base, `show-${Math.random().toString(36).slice(2)}`);
      hermeticExecSync(`git clone -q "${remotePlain}" "${scratch}"`);
      const content = hermeticExecSync(`git -C "${scratch}" show HEAD:${path}`).toString();
      rmSync(scratch, { recursive: true, force: true });
      return JSON.parse(content);
    };
    expect(showRemote(".obsidian/appearance.json")).toEqual({ theme: "light", cssTheme: "Minimal" });
    expect(showRemote(".obsidian/app.json")).toEqual({ useMarkdownLinks: true, trashOption: "local" });

    // B syncs: receives the shared projection, keeps its own personal keys.
    const B = await makeDevice(vaultB, remotePlain, "fmB", { configEnabled: true });
    await fullSync(B);
    const bAppearance = JSON.parse(readFileSync(join(obsB, "appearance.json"), "utf8"));
    const bApp = JSON.parse(readFileSync(join(obsB, "app.json"), "utf8"));
    expect(bAppearance.baseFontSize).toBe(22); // personal, preserved
    expect(bAppearance.theme).toBe("light");
    expect(bApp.spellcheck).toBe(false); // personal, preserved
    expect(bApp.readableLineLength).toBe(90); // personal (per screen), preserved
    expect(A.store.getConflicts("map-fmA")).toEqual([]);
    expect(B.store.getConflicts("map-fmB")).toEqual([]);

    // Steady state after convergence: nothing is pending on either device.
    expect(await A.fullPassWarranted()).toBe(false);
    expect(await B.fullPassWarranted()).toBe(false);

    // A switches the theme (a shared key). A's personal baseFontSize is untouched.
    const appearanceA2 = { ...appearanceA, theme: "dark" };
    writeFileSync(join(obsA, "appearance.json"), JSON.stringify(appearanceA2, null, 2));
    const lsNow = A.store.getSettings().lastSync["map-fmA"];
    const editMtime = (lsNow?.lastPullAt ?? Date.now()) + 1;
    utimesSync(join(obsA, "appearance.json"), new Date(editMtime), new Date(editMtime));
    await fullSync(A);

    // B receives the new theme; its personal keys are STILL intact.
    await fullSync(B);
    const bAppearance2 = JSON.parse(readFileSync(join(obsB, "appearance.json"), "utf8"));
    expect(bAppearance2.theme).toBe("dark"); // shared change propagated
    expect(bAppearance2.baseFontSize).toBe(22); // personal preserved
    expect(bAppearance2.cssTheme).toBe("Minimal");

    // A is unchanged by the round trip: personal key intact, theme is dark.
    const aAppearance2 = JSON.parse(readFileSync(join(obsA, "appearance.json"), "utf8"));
    expect(aAppearance2).toEqual({ baseFontSize: 17, theme: "dark", cssTheme: "Minimal" });

    // After the shared change lands on both sides, there is NO pending loop:
    // both devices converge to the same shared state and the scheduler is quiet.
    await fullSync(A);
    await fullSync(B);
    expect(await A.fullPassWarranted()).toBe(false);
    expect(await B.fullPassWarranted()).toBe(false);
    expect(showRemote(".obsidian/appearance.json")).toEqual({ theme: "dark", cssTheme: "Minimal" });
  });

  it("a local .obsidian edit (no vault events) is detected by the scheduler, pushed, and received by the peer — without a false-positive pending loop", async () => {
    const vaultA = join(base, "vaultA");
    const vaultB = join(base, "vaultB");
    mkdirSync(vaultA, { recursive: true });
    mkdirSync(vaultB, { recursive: true });
    mkdirSync(join(vaultA, "Notes"), { recursive: true });
    writeFileSync(join(vaultA, "Notes", "note.md"), "# note\n");
    mkdirSync(join(vaultA, ".obsidian", "snippets"), { recursive: true });
    writeFileSync(join(vaultA, ".obsidian", "snippets", "team.css"), "body { color: #333; }\n");

    const A = await makeDevice(vaultA, remotePlain, "obs", { configEnabled: true });
    await fullSync(A);

    // Steady state: NOTHING is pending. This is the false-positive regression
    // (scheduler's .obsidian stat check disagreeing with the engine's snapshot
    // would force a full pass every tick).
    expect(await A.fullPassWarranted()).toBe(false);

    // User edits a shared config file. Obsidian fires NO vault event for
    // .obsidian/, so ONLY the scheduler's stat check can surface this.
    writeFileSync(join(vaultA, ".obsidian", "snippets", "team.css"), "body { color: #444; }\n");
    // Deterministic mtime: just AFTER the last completed pass (lastPullAt) and
    // BEFORE "now" — the exact ordering the engine's mtime rule expects for a
    // genuine post-sync edit (a future mtime would itself trip the rule).
    const lsNow = A.store.getSettings().lastSync["map-obs"];
    const editMtime = (lsNow?.lastPullAt ?? Date.now()) + 1;
    utimesSync(join(vaultA, ".obsidian", "snippets", "team.css"), new Date(editMtime), new Date(editMtime));
    expect(await A.fullPassWarranted()).toBe(true);

    await fullSync(A);
    // The edit left the machine.
    expect(await A.fullPassWarranted()).toBe(false); // snapshot re-recorded: no pending loop
    const tree = repoTree(remotePlain, join(base, "check"));
    void tree; // (presence of theme content is proven via B below)

    // B's next pass receives the new config content.
    const B = await makeDevice(vaultB, remotePlain, "obsB", { configEnabled: true });
    await fullSync(B);
    expect(readFileSync(join(vaultB, ".obsidian", "snippets", "team.css"), "utf8")).toContain("#444");
  });

  it("a remote change is detected on the next pass even with no local edit", async () => {
    const vaultA = join(base, "vaultA");
    mkdirSync(join(vaultA, "Notes"), { recursive: true });
    writeFileSync(join(vaultA, "Notes", "x.md"), "v1\n");
    const A = await makeDevice(vaultA, remotePlain, "det", { configEnabled: false });
    await fullSync(A);

    // Another device edits the file and pushes directly to the remote.
    const scratch = join(base, "scratch");
    hermeticExecSync(`git clone -q "${remotePlain}" "${scratch}"`);
    writeFileSync(join(scratch, "Notes", "x.md"), "v2-remote\n");
    hermeticExecSync(`git -C "${scratch}" add -A && git -C "${scratch}" commit -q -m "remote edit" && git -C "${scratch}" push -q "${remotePlain}" main`);
    rmSync(scratch, { recursive: true, force: true });

    // A's next pass must pull the remote change (A made no local edit).
    await fullSync(A);
    expect(readFileSync(join(vaultA, "Notes", "x.md"), "utf8")).toBe("v2-remote\n");
  });

  it("a genuine both-sides edit of the same line surfaces a conflict (not a silent clobber)", async () => {
    const vaultA = join(base, "vaultA");
    const vaultB = join(base, "vaultB");
    mkdirSync(join(vaultA, "Notes"), { recursive: true });
    writeFileSync(join(vaultA, "Notes", "c.md"), "base\n");
    mkdirSync(vaultB, { recursive: true });
    const A = await makeDevice(vaultA, remotePlain, "cA", { configEnabled: false });
    await fullSync(A);
    const B = await makeDevice(vaultB, remotePlain, "cB", { configEnabled: false });
    await fullSync(B);

    // Both sides diverge on the same line.
    writeFileSync(join(vaultA, "Notes", "c.md"), "A-edit\n");
    await fullSync(A);
    writeFileSync(join(vaultB, "Notes", "c.md"), "B-edit\n");
    await fullSync(B);

    expect(B.store.getConflicts("map-cB").some((c) => c.path === "Notes/c.md")).toBe(true);
    // Neither side's content was silently dropped on B.
    expect(readFileSync(join(vaultB, "Notes", "c.md"), "utf8")).toBe("B-edit\n");
  });
});

describe("battle — retry-storm guard on the REAL tick path", () => {
  let base: string;
  let remotePlain: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "mugs-battle-storm-"));
    remotePlain = join(base, "remote.git");
    hermeticExecSync(`git init -q --bare -b main "${remotePlain}"`);
  });
  afterEach(() => { rmSync(base, { recursive: true, force: true }); vi.useRealTimers(); });

  it("an unreachable remote backs off instead of storming a full pass every tick", async () => {
    vi.useFakeTimers();
    const vaultA = join(base, "vaultA");
    mkdirSync(join(vaultA, "Notes"), { recursive: true });
    writeFileSync(join(vaultA, "Notes", "x.md"), "v1\n");
    // Short interval so ticks clear the (interval) gate quickly; the test isolates
    // the BACKOFF gate's behavior.
    const A = await makeDevice(vaultA, remotePlain, "storm", { configEnabled: false, intervalSeconds: 1 });
    await fullSync(A); // real first pass against the LIVE remote: clone + baseline
    const cloneDir = recordedCloneDir(A.store, "map-storm");
    expect(cloneDir).toBeTruthy();
    // Make the remote genuinely unreachable: the clone's origin points at a
    // nonexistent path, so every git network op (ls-remote/fetch) fails for real.
    hermeticExecSync(`git -C "${cloneDir}" remote set-url origin file://${join(base, "dead-remote")}`);

    const realExecute = A.executeSync.bind(A);
    const probes = { n: 0 };
    A.executeSync = async (quiet?: boolean, mappingId?: string, reviewOwned?: boolean, remoteCheckOnly?: boolean) => {
      if (remoteCheckOnly) probes.n++;
      return realExecute(quiet, mappingId, reviewOwned, remoteCheckOnly);
    };
    const fullPasses = { n: 0 };
    A.runSync = async () => { fullPasses.n++; };

    A.lastRunAt = undefined; // first tick clears the interval gate
    A.dirtySince = undefined;
    const t0 = Date.now();

    // Tick 1: idle, remote just died. The real probe fails to reach it ->
    // back off; NO full pass is queued (that was the 0.4.32 storm).
    await A.tickSync();
    expect(probes.n).toBe(1);
    expect(fullPasses.n).toBe(0);
    expect(A.backoffUntil).toBeTypeOf("number");
    expect(A.queuedSync).toBe(false);

    // Tick 2 (well inside the 30s backoff window): the gate suppresses BOTH the
    // probe and any full pass — nothing re-hits the dead endpoint.
    await vi.setSystemTime(t0 + 2_000);
    await A.tickSync();
    expect(probes.n).toBe(1);
    expect(fullPasses.n).toBe(0);

    // Tick 3 (backoff lapsed): the probe retries once — and re-backs off on failure.
    await vi.setSystemTime(t0 + 35_000);
    await A.tickSync();
    expect(probes.n).toBe(2);
    expect(fullPasses.n).toBe(0);
    expect((A.backoffUntil as number) >= t0 + 65_000).toBe(true);

    // A FRESH local edit bypasses the backoff: the user's work always gets a pass.
    await vi.setSystemTime(t0 + 70_000);
    A.dirtySince = Date.now();
    await A.tickSync(true);
    expect(fullPasses.n).toBe(1);
  });
});
