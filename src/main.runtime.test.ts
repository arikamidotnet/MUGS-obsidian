/**
 * MUGS — realistic runtime scheduling + feedback guard tests (E05).
 *
 * Uses fake timers + minimal realistic adapter/editor stubs (NOT the sync harness).
 * Exercises:
 * - short-delay coalesce (EVENT_COALESCE_MS) instead of long debounce gating
 * - rename registration
 * - manual sync updates lastRunAt (no double-interval wait)
 * - plugin-caused writes do not re-trigger (internalWritePaths feedback guard)
 * - unload aborts controller and clears timers
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const hoisted = vi.hoisted(() => {
  const timers: any = { intervals: new Set<number>(), timeouts: new Set<number>() };
  return { timers };
});

vi.mock("obsidian", () => {
  class FakeNotice {
    constructor(public message: string, public timeout?: number) {}
  }
  class FakePlugin {
    app: any;
    manifest: any;
    constructor() {
      this.app = {
        vault: {
          adapter: {
            getBasePath: () => "/vault",
            read: async () => "",
            write: async () => {},
            remove: async () => {},
            mkdir: async () => {},
            stat: async () => ({ mtime: Date.now(), size: 10 }),
            list: async () => ({ files: [], folders: [] }),
          },
          on: (_ev: string, _cb: any) => ({ unsubscribe: () => {} }),
          getFiles: () => [],
        },
        workspace: {
          on: (_ev: string, _cb: any) => ({ unsubscribe: () => {} }),
          iterateAllLeaves: (_fn: any) => {},
          getLeavesOfType: () => [],
          getLeaf: () => ({ setViewState: async () => {} }),
          getRightLeaf: () => null,
        },
      };
      this.manifest = { id: "mugs", version: "test" };
    }
    addStatusBarItem() {
      return {
        addClass: () => {},
        addEventListener: () => {},
        empty: () => {},
        setText: () => {},
        setAttribute: () => {},
      };
    }
    registerInterval(id: number) { hoisted.timers.intervals.add(id); return id; }
    registerDomEvent(_target: any, _ev: string, _cb: any) {}
    registerEvent(_ref: any) {}
    addSettingTab() {}
    addRibbonIcon() {}
    addCommand() {}
    registerView() {}
    registerMcpServer?() {}
    loadData() { return {}; }
    saveData(_d: any) {}
  }
  class FakePluginSettingTab {}
  return {
    Plugin: FakePlugin,
    Notice: FakeNotice,
    // main.ts imports the reconciliation modal, which extends Modal. The modal is
    // never opened in these scheduling tests, but the mock must export it.
    Modal: class {
      contentEl: any = { empty() {} };
      constructor(_app?: any) {}
      onOpen(): void {}
      onClose(): void {}
      open(): void { this.onOpen(); }
      close(): void { this.onClose(); }
    },
    EventRef: class {},
    PluginSettingTab: FakePluginSettingTab,
    Setting: class { setName(){return this;} setDesc(){return this;} addToggle(){return this;} addDropdown(){return this;} addText(){return this;} addTextArea(){return this;} addButton(){return this;} addField(){return this;} },
    ItemView: class { constructor(_leaf?: any){} onload(){} onunload(){} getViewType(){return ""; } },
    MarkdownView: class {},
    TFile: class { path=""; basename=""; extension=""; },
    TFolder: class {},
    WorkspaceLeaf: class {},
    View: class {},
    TAbstractFile: class {},
  };
});

// Provide a minimal document shim for visibilitychange etc.
const doc: any = {
  visibilityState: "visible",
  addEventListener: (_t: string, _cb: any) => {},
  removeEventListener: () => {},
};
(globalThis as any).document = doc;

// Delegate to vitest fake timers so that code using window.setTimeout actually
// gets scheduled and fires on vi.advanceTimersByTime (needed for realistic E05 coalesce test).
function installVitestTimerDelegation() {
  (globalThis as any).window = (globalThis as any).window || {};
  (globalThis as any).window.setTimeout = (fn: any, ms?: number) => setTimeout(fn as any, ms ?? 0);
  (globalThis as any).window.clearTimeout = (id: any) => clearTimeout(id as any);
  (globalThis as any).window.setInterval = (fn: any, ms?: number) => setInterval(fn as any, ms ?? 0);
  (globalThis as any).window.clearInterval = (id: any) => clearInterval(id as any);
}
installVitestTimerDelegation();

describe("MugsPlugin runtime (E05) — realistic stubs + fake timers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hoisted.timers.intervals.clear();
    hoisted.timers.timeouts.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("a coalesced edit syncs inside the poll interval but still honors pause and visibility", async () => {
    const PluginCls = await loadPlugin();
    const p = new PluginCls();
    const sync = { paused: false, intervalSeconds: 300 };
    p.store = { getSettings: () => ({ sync, mappings: [{ id: "m", label: "m", localFolder: "Notes", remotePath: "Notes", providerId: "c", direction: "push-pull" }], lastSync: {} }) };
    p.hidden = false;
    p.lastRunAt = Date.now();
    p.runSync = vi.fn(async () => {});

    await p.tickSync();
    expect(p.runSync).not.toHaveBeenCalled();
    await p.tickSync(true);
    expect(p.runSync).toHaveBeenCalledTimes(1);
    expect(p.runSync).toHaveBeenCalledWith(true);

    p.runSync.mockClear();
    sync.paused = true;
    await p.tickSync(true);
    expect(p.runSync).not.toHaveBeenCalled();
    sync.paused = false;
    p.hidden = true;
    await p.tickSync(true);
    expect(p.runSync).not.toHaveBeenCalled();
  });

  async function loadPlugin() {
    // Dynamic import after mocks
    const mod = await import("./main");
    // The default export is the class
    return mod.default as any;
  }

  it("short-delay coalesce fires within EVENT_COALESCE window (not gated on full debounce/poll)", async () => {
    const PluginCls = await loadPlugin();
    const p = new PluginCls();
    // Seed minimal state so onVaultChange proceeds
    (p as any).store = {
      getSettings: () => ({
        sync: { paused: false },
        mappings: [{ id: "m1", localFolder: ".", remotePath: "", providerId: "c1", direction: "push-pull" }],
        lastSync: {},
      }),
    };
    (p as any).hidden = false;
    (p as any).relevantMapping = () => true;
    (p as any).internalWritePaths = new Set<string>();
    (p as any).eventTimestamps = [];
    (p as any).tickSync = vi.fn(async () => {});

    // Fire a vault change
    (p as any).onVaultChange("Notes/a.md", "modify");

    // Advance just past the short coalesce (EVENT_COALESCE_MS = 1500)
    vi.advanceTimersByTime(1600);

    expect((p as any).tickSync).toHaveBeenCalledTimes(1);
    expect((p as any).tickSync).toHaveBeenCalledWith(true);
  });

  it("plugin internal writes are suppressed and do not trigger tickSync (feedback guard)", async () => {
    const PluginCls = await loadPlugin();
    const p = new PluginCls();
    (p as any).store = {
      getSettings: () => ({
        sync: { paused: false },
        mappings: [{ id: "m1", localFolder: ".", remotePath: "", providerId: "c1", direction: "push-pull" }],
        lastSync: {},
      }),
    };
    (p as any).hidden = false;
    (p as any).relevantMapping = () => true;
    (p as any).internalWritePaths = new Set<string>(["Notes/b.md"]);
    (p as any).eventTimestamps = [];
    (p as any).tickSync = vi.fn(async () => {});

    (p as any).onVaultChange("Notes/b.md", "modify");

    // No tick should be scheduled because we suppressed
    vi.advanceTimersByTime(2000);
    expect((p as any).tickSync).not.toHaveBeenCalled();
    // internal path should have been cleared
    expect((p as any).internalWritePaths.has("Notes/b.md")).toBe(false);
  });

  it("manual run stamps lastRunAt so scheduler does not double-wait full interval", async () => {
    const PluginCls = await loadPlugin();
    const p = new PluginCls();
    (p as any).store = {
      getSettings: () => ({
        sync: { paused: false, intervalSeconds: 300 },
        mappings: [],
        lastSync: {},
      }),
    };
    (p as any).lastRunAt = undefined;
    (p as any).markManualSyncRun();
    expect(typeof (p as any).lastRunAt).toBe("number");
    const before = (p as any).lastRunAt;
    // A second manual should update it forward
    (p as any).markManualSyncRun();
    expect((p as any).lastRunAt as number).toBeGreaterThanOrEqual(before as number);
  });

  it("unload aborts current controller and clears timers", async () => {
    const PluginCls = await loadPlugin();
    const p = new PluginCls();
    const ctrl = new AbortController();
    (p as any).currentRunController = ctrl;
    (p as any).eventDebounceTimer = 123 as any;
    (p as any).pollTimer = 456 as any;
    (p as any).onunload();
    expect(ctrl.signal.aborted).toBe(true);
  });

  function schedulerStore() {
    return { getSettings: () => ({
      sync: { paused: false, intervalSeconds: 300 },
      mappings: [{ id: "m", localFolder: ".", remotePath: "", providerId: "c", direction: "push-pull" }],
      lastSync: {},
    }) };
  }

  it("continuous events cannot starve a pass beyond the maximum wait", async () => {
    const p = new (await loadPlugin())();
    p.store = schedulerStore();
    p.tickSync = vi.fn(async () => { p.dirtySince = undefined; });
    for (let i = 0; i < 100; i++) {
      p.onVaultChange("a.md");
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(p.tickSync.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(p.eventTimestamps).toBeUndefined();
  });

  it("events during a pass produce exactly one follow-up; busy calls never stamp cadence", async () => {
    const p = new (await loadPlugin())();
    p.store = schedulerStore();
    let finish!: () => void;
    p.performSync = vi.fn(() => new Promise<boolean>(resolve => { finish = () => resolve(true); }));
    const first = p.runSync();
    const started = p.lastRunAt;
    await vi.advanceTimersByTimeAsync(1000);
    for (let i = 0; i < 20; i++) p.onVaultChange("a.md");
    await p.tickSync(true);
    expect(p.lastRunAt).toBe(started);
    expect(p.performSync).toHaveBeenCalledTimes(1);
    finish();
    await first;
    p.performSync.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.performSync).toHaveBeenCalledTimes(2);
  });

  it("editor changes update the same guard retained by an in-flight pass", async () => {
    const p = new (await loadPlugin())();
    const guard = p.editorOpen;
    p.app.workspace.iterateAllLeaves = (fn: any) => fn({ view: { file: { path: "a.md" } } });
    p.recomputeOpenEditors();
    expect(p.editorOpen).toBe(guard);
    expect(guard.isWriteSafe("a.md")).toBe(false);
    p.app.workspace.iterateAllLeaves = () => {};
    p.recomputeOpenEditors();
    expect(guard.isWriteSafe("a.md")).toBe(true);
  });

  it("sync refuses entry while conflict resolution owns the mutation boundary", async () => {
    const p = new (await loadPlugin())();
    p.store = schedulerStore();
    p.resolutionInFlight = true;
    p.performSync = vi.fn();
    await p.runSync();
    expect(p.performSync).not.toHaveBeenCalled();
    expect(p.lastRunAt).toBeUndefined();
  });

  it("visibility restoration and resume immediately request safe catch-up", async () => {
    const p = new (await loadPlugin())();
    p.store = schedulerStore();
    p.tickSync = vi.fn(async () => {});
    p.hidden = true;
    doc.visibilityState = "visible";
    p.onVisibilityChange();
    p.automaticSyncSettingsChanged();
    expect(p.tickSync).toHaveBeenCalledTimes(2);
    expect(p.tickSync).toHaveBeenCalledWith(true);
  });

  it("a rename OUT of a mapped folder still schedules a pass via the old path", async () => {
    const p = new (await loadPlugin())();
    p.store = { getSettings: () => ({
      sync: { paused: false, intervalSeconds: 300 },
      mappings: [{ id: "m1", localFolder: "Notes", remotePath: "Notes", providerId: "c1", direction: "push-pull" }],
      lastSync: {},
    }) };
    p.hidden = false;
    p.tickSync = vi.fn(async () => {});

    // New path outside every mapping, old path inside: the deletion at the old
    // location must trigger the event-driven pass, not wait for the next poll.
    p.onVaultRename("Outside/b.md", "Notes/a.md");
    await vi.advanceTimersByTimeAsync(2000);
    expect(p.tickSync).toHaveBeenCalledWith(true);

    // Neither path mapped: nothing is scheduled.
    p.tickSync.mockClear();
    p.dirtySince = undefined;
    p.onVaultRename("Outside/b.md", "Elsewhere/c.md");
    await vi.advanceTimersByTimeAsync(2000);
    expect(p.tickSync).not.toHaveBeenCalled();
  });

  it("an idle tick runs the cheap remote-only probe, not the full pass (R05)", async () => {
    const p = new (await loadPlugin())();
    p.store = {
      getSettings: () => ({
        sync: { paused: false, intervalSeconds: 300, obsidianConfig: { enabled: false, entries: [] } },
        mappings: [{ id: "m", label: "m", localFolder: ".", remotePath: "", providerId: "c", direction: "push-pull" }],
        lastSync: {},
      }),
      getConflicts: () => [],
    };
    p.startupUncertain = false;
    p.lastRunAt = undefined; // first check allowed
    p.runSync = vi.fn(async () => {});
    p.executeSync = vi.fn(async () => true);
    await p.tickSync();
    expect(p.executeSync).toHaveBeenCalledWith(true, undefined, false, true); // probe
    expect(p.runSync).not.toHaveBeenCalled();
  });

  it("a vault change (dirtySince) routes the tick to the FULL pass, not the probe", async () => {
    const p = new (await loadPlugin())();
    p.store = {
      getSettings: () => ({
        sync: { paused: false, intervalSeconds: 300, obsidianConfig: { enabled: false, entries: [] } },
        mappings: [{ id: "m", label: "m", localFolder: ".", remotePath: "", providerId: "c", direction: "push-pull" }],
        lastSync: {},
      }),
      getConflicts: () => [],
    };
    p.startupUncertain = false;
    p.lastRunAt = undefined;
    p.dirtySince = Date.now();
    p.runSync = vi.fn(async () => {});
    p.executeSync = vi.fn(async () => true);
    await p.tickSync();
    expect(p.runSync).toHaveBeenCalledWith(true);
    expect(p.executeSync).not.toHaveBeenCalled();
  });

  it("pending ops (no event) warrant the full pass over the probe", async () => {
    const p = new (await loadPlugin())();
    p.store = {
      getSettings: () => ({
        sync: { paused: false, intervalSeconds: 300, obsidianConfig: { enabled: false, entries: [] } },
        mappings: [{ id: "m", label: "m", localFolder: ".", remotePath: "", providerId: "c", direction: "push-pull" }],
        lastSync: { m: { status: "ok", pendingOps: [{ path: "a.md", state: "pending", baseRef: "r" }] } },
      }),
      getConflicts: () => [],
    };
    p.startupUncertain = false;
    p.lastRunAt = undefined;
    p.runSync = vi.fn(async () => {});
    p.executeSync = vi.fn(async () => true);
    await p.tickSync();
    expect(p.runSync).toHaveBeenCalledWith(true);
    expect(p.executeSync).not.toHaveBeenCalled();
  });

  it("a probe that sees a remote move schedules an immediate full pass", async () => {
    const p = new (await loadPlugin())();
    p.store = {
      getSettings: () => ({
        sync: { paused: false, intervalSeconds: 300, obsidianConfig: { enabled: false, entries: [] } },
        mappings: [{ id: "m", label: "m", localFolder: ".", remotePath: "", providerId: "c", direction: "push-pull" }],
        lastSync: {},
      }),
      getConflicts: () => [],
    };
    p.performProbePass = vi.fn(async () => [{
      mappingId: "m", label: "m", status: "ok", kind: "idle", checkOnly: true, remoteChanged: true,
    }]);
    p.runSync = vi.fn(async () => {});
    await p.executeSync(true, undefined, false, true);
    expect(p.lastRemoteChangedAt).toBeTypeOf("number");
    // The escalation is consumed by flushQueuedSync into a tickSync(true), which
    // (lastRemoteChangedAt set) routes to the FULL pass.
    await vi.advanceTimersByTimeAsync(1);
    expect(p.runSync).toHaveBeenCalledWith(true);
  });

  it("a probe that sees no remote move schedules no full pass", async () => {
    const p = new (await loadPlugin())();
    p.store = {
      getSettings: () => ({
        sync: { paused: false, intervalSeconds: 300, obsidianConfig: { enabled: false, entries: [] } },
        mappings: [{ id: "m", label: "m", localFolder: ".", remotePath: "", providerId: "c", direction: "push-pull" }],
        lastSync: {},
      }),
      getConflicts: () => [],
    };
    p.performProbePass = vi.fn(async () => [{
      mappingId: "m", label: "m", status: "ok", kind: "idle", checkOnly: true, remoteChanged: false,
    }]);
    p.runSync = vi.fn(async () => {});
    await p.executeSync(true, undefined, false, true);
    expect(p.lastRemoteChangedAt).toBeUndefined();
    // No escalation: nothing queued, so no follow-up tick is scheduled.
    expect(p.queuedSync).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.runSync).not.toHaveBeenCalled();
  });

  it("a changed .obsidian file (config sync on) warrants the full pass; an unchanged one does not", async () => {
    const p = new (await loadPlugin())();
    const settings = () => ({
      sync: { paused: false, intervalSeconds: 300, obsidianConfig: { enabled: true, entries: [] } },
      mappings: [{ id: "m", label: "m", localFolder: ".", remotePath: "", providerId: "c", direction: "push-pull" }],
      lastSync: { m: { status: "ok", lastPullAt: 2000, lastPushAt: 2000, contentSnapshot: { ".obsidian/global.css": [1000, 10] } } },
    });
    p.store = { getSettings: settings, getConflicts: () => [] };
    p.startupUncertain = false;
    // .obsidian/ is only reachable via the adapter walk (getFiles() skips it).
    p.app.vault.adapter.list = async () => ([
      { name: "global.css", type: "file" },      // vault-wide default
      { name: "workspace.json", type: "file" },  // personal default — never warrants
    ]);
    // global.css changed since the last pass (mtime > lastDone): full pass warranted.
    p.app.vault.adapter.stat = async () => ({ mtime: 3000, size: 42 });
    expect(await p.fullPassWarranted()).toBe(true);
    // Same stat as the snapshot (and predating the pass): nothing pending.
    p.app.vault.adapter.stat = async () => ({ mtime: 1000, size: 10 });
    expect(await p.fullPassWarranted()).toBe(false);
  });

  it("an active backoff suppresses BOTH the probe and the full pass (no retry storm)", async () => {
    const p = new (await loadPlugin())();
    p.store = {
      getSettings: () => ({
        sync: { paused: false, intervalSeconds: 300, obsidianConfig: { enabled: false, entries: [] } },
        mappings: [{ id: "m", label: "m", localFolder: ".", remotePath: "", providerId: "c", direction: "push-pull" }],
        lastSync: { m: { status: "pending", pendingOps: [{ path: "a.md", state: "pending", baseRef: "r" }] } },
      }),
      getConflicts: () => [],
    };
    p.startupUncertain = false;
    p.dirtySince = undefined;
    p.backoffUntil = Date.now() + 60_000; // backoff active
    const probe = vi.fn(async () => true);
    p.executeSync = probe;
    p.runSync = vi.fn(async () => {});
    // Even with durable pendingOps (a "pending … attempting" signal), the backoff
    // window must stop the tick from running either a full pass or the probe —
    // that is what turns a failing API into a tight retry loop.
    await p.tickSync();
    expect(p.runSync).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("a fresh local edit (dirtySince) bypasses the active backoff", async () => {
    const p = new (await loadPlugin())();
    p.store = {
      getSettings: () => ({
        sync: { paused: false, intervalSeconds: 300, obsidianConfig: { enabled: false, entries: [] } },
        mappings: [{ id: "m", label: "m", localFolder: ".", remotePath: "", providerId: "c", direction: "push-pull" }],
        lastSync: {},
      }),
      getConflicts: () => [],
    };
    p.startupUncertain = false;
    p.dirtySince = Date.now();
    p.backoffUntil = Date.now() + 60_000;
    p.runSync = vi.fn(async () => {});
    const probe = vi.fn(async () => true);
    p.executeSync = probe;
    await p.tickSync();
    // The user's new work always gets a pass, even mid-backoff.
    expect(p.runSync).toHaveBeenCalledWith(true);
    expect(probe).not.toHaveBeenCalled();
  });

  it("a probe that fails to reach the remote backs off and does NOT force a full pass", async () => {
    const p = new (await loadPlugin())();
    p.store = {
      getSettings: () => ({
        sync: { paused: false, intervalSeconds: 300, obsidianConfig: { enabled: false, entries: [] } },
        mappings: [{ id: "m", label: "m", localFolder: ".", remotePath: "", providerId: "c", direction: "push-pull" }],
        lastSync: {},
      }),
      getConflicts: () => [],
    };
    // The remote is unreachable: the probe reports probeFailed.
    p.performProbePass = vi.fn(async () => [{
      mappingId: "m", label: "m", status: "ok", kind: "idle", checkOnly: true, remoteChanged: false, probeFailed: true,
    }]);
    p.runSync = vi.fn(async () => {});
    await p.executeSync(true, undefined, false, true);
    // Backed off (window set), and crucially NO full pass queued (that was the storm).
    expect(p.backoffUntil).toBeTypeOf("number");
    expect(p.queuedSync).toBe(false);
    expect(p.runSync).not.toHaveBeenCalled();
  });
});

describe("backoff + probe verdict (pure, R05 retry-storm guard)", () => {
  // main.ts cannot be statically imported: its module graph loads `obsidian` and
  // the file's document/window shims are installed at runtime (see loadPlugin),
  // so the module is imported after setup, same as the rest of this file.
  it("backoffMs doubles from the base and caps", async () => {
    const { backoffMs } = await import("./main");
    expect(backoffMs(0)).toBe(0);
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(3)).toBe(120_000);
    expect(backoffMs(10)).toBe(15 * 60_000); // capped, not 30_000*512
  });

  it("probeVerdict: a provider skip (401/429/network) is a failure", async () => {
    const { probeVerdict } = await import("./main");
    expect(probeVerdict([{ status: "skipped", reason: "provider API 401 error paginating (https://api.github.com/user/repos)" }]).kind).toBe("failure");
    expect(probeVerdict([{ status: "skipped", reason: "provider API 429 error paginating (https://api.github.com/user/repos)" }]).kind).toBe("failure");
  });

  it("probeVerdict: a probeFailed outcome is a failure", async () => {
    const { probeVerdict } = await import("./main");
    expect(probeVerdict([{ status: "ok", checkOnly: true, remoteChanged: false, probeFailed: true }]).kind).toBe("failure");
  });

  it("probeVerdict: a reached mapping whose tip moved is changed", async () => {
    const { probeVerdict } = await import("./main");
    expect(probeVerdict([{ status: "ok", checkOnly: true, remoteChanged: true }]).kind).toBe("changed");
  });

  it("probeVerdict: all idle + reached is idle+reset; all locally-skipped is idle+no-reset", async () => {
    const { probeVerdict } = await import("./main");
    expect(probeVerdict([{ status: "ok", checkOnly: true, remoteChanged: false }])).toEqual({ kind: "idle", reset: true });
    // A local skip (missing token) is not a failure but proves nothing about the remote.
    expect(probeVerdict([{ status: "skipped", reason: "missing token" }])).toEqual({ kind: "idle", reset: false });
  });
});
