/**
 * MUGS — Multi-User Git Sync
 * Plugin entry point. Wires the store to Obsidian's loadData/saveData, registers
 * the settings tab, ribbon entries and palette commands (Phase 0/1), plus the
 * Map/Diff/Review views and their data sources (Phase 4/8). Phase 8 adds an
 * automatic scheduler: a gated poll interval that pauses while hidden / paused and
 * debounces file-change events into syncs. The scheduling *policy* is pure
 * (`sync/schedule.ts`); everything here is thin Obsidian glue.
 */
import { Plugin, Notice } from "obsidian";
import { rmSync } from "node:fs";
import { MugsStore, type SaveResult, type SecretStore } from "./store";
import { MugsSettingTab } from "./settingsTab";
import { MapView } from "./ui/mapView";
import { DiffView } from "./ui/diffView";
import { MugsConflictsPanel, MUGS_CONFLICTS_VIEW_TYPE } from "./ui/diffPanel";
import { ReviewQueueView } from "./ui/reviewQueueView";
import { ReconciliationView, MUGS_RECONCILIATION_VIEW_TYPE } from "./ui/reconciliationView";
import type { ReconciliationReviewDeps, ReconciliationReviewRow } from "./ui/reconciliationReview";
import { setMugsContext } from "./ui/dataSources";
import {
  StoreMapDataSource,
  StoreDiffDataSource,
  StoreConflictDataSource,
  DEFAULT_CLONE_DIRNAME,
  resolveCloneDir,
} from "./ui/defaultDataSources";
import type { MugsSettings, FolderMapping, Agent, ObsidianConfigPolicy } from "./types";
import { analyzeReview, decideReviewBatch, reviewConfig } from "./runtime/reconciliationBulk";
import { gitBlobId } from "./sync/reconciliation";
import { checkRelPath } from "./git/safePath";
import { buildProvider } from "./providers/factory";
import {
  DEFAULT_OAUTH_REDIRECT_URI,
  buildGitLabAuthorizeUrl,
  exchangeGitLabCode,
  fetchGitLabUsername,
  generatePkcePair,
  gitlabOriginFromBaseUrl,
  refreshGitLabToken,
  type OAuthTokenBundle,
} from "./providers/gitlabOAuth";
import { runLoopbackOAuth } from "./runtime/oauthLoopback";
import { OAuthTokenManager } from "./runtime/oauthRefresh";
import { ChildProcessRunner } from "./git/runner";
import { GitClient } from "./git/client";
import { syncAllMappings, storeWritableAccessor, storeConflictAccessor, storeHeldAccessor, type SyncOutcome } from "./sync/driver";
import { BINARY_EXTENSIONS, isInScope, resolveMappingForPath, normalizePath } from "./sync/exclusion";
import { decideRun } from "./sync/schedule";
import type { VaultMirror, WorkingTreeWriter } from "./sync/cloneManager";
import { cloneDir, isSnapshotStale } from "./sync/cloneManager";
import { repoToVaultPath } from "./sync/mirror";
import { isProtectedMugsPath, shouldSyncObsidianPath } from "./sync/obsidianScope";
import { fieldMergeFileForPath, projectSharedKeys, mergeIntoLocal, parseSettingsObject } from "./sync/obsidianFieldMerge";
import { normalizeVaultPath } from "./schema";
import { EditorOpenGuard } from "./sync/editorOpen";
import { FileSystemTrashStore } from "./sync/trash";
import { toAdapterPath } from "./sync/adapterPath";
import { createConflictResolver } from "./runtime/conflictResolver";
import { acquireCloneLock } from "./runtime/cloneLock";
import { assertSafeAdapterPath, isMissingFile } from "./runtime/pathSafety";
import { advisoryNotices, buildStatusReport, isProviderLevelFailure } from "./runtime/statusReport";
import type { PendingOperation, FileConflict } from "./types";
import type { ConflictDataSource, ConflictQuery, ConflictResolutionQuery, ConflictResolutionResult } from "./ui/dataSources";
import { MCP_SERVER_NAME } from "./mcp/server";

// Injected at build time by esbuild (define) from styles.css so the plugin's
// Map/Diff/settings UI is self-contained in main.js — no separate file to copy.
declare const __MUGS_CSS__: string;
// Optional built-in GitLab OAuth Application ID (set from MUGS_GITLAB_CLIENT_ID
// at build time). Empty -> users enter their own Application ID (self-hosted).
declare const __MUGS_GITLAB_CLIENT_ID__: string;

// The shipped obsidian typings don't declare addStyleTag, but it's a real Plugin
// runtime method that injects a <style> tag into the document head. Augment the
// module so this.addStyleTag(...) typechecks against the base Plugin class.
declare module "obsidian" {
  interface Plugin {
    addStyleTag(css: string): void;
    /** Obsidian's MCP host hook (newer builds). Augmented here because the shipped typings
     * predate MCP support; guarded by `typeof` at the call site so older builds are fine. */
    registerMcpServer?(definition: { name: string; version: string; tools?: unknown[] }): EventRef;
  }

}

/** How often the gated poll ticks (decideRun enforces the real interval). */
const POLL_TICK_MS = 15_000;
/** File-change events coalesce into a single sync this long after the last one. */
const EVENT_DEBOUNCE_MS = 20_000;
/** Short coalesce window so bursts coalesce but a sync triggers within a short delay,
 *  not gated behind the full long debounce or the poll interval (per contract E05). */
const EVENT_COALESCE_MS = 1500;

// Exponential backoff for provider-LEVEL failures (auth / offline / rate-limit):
// without it a persistent API failure retries at the full check cadence — a tight
// "failed on api … pending … attempting" storm that hammers the backend (and the
// user's rate limit) forever. Base 30s, x2 per consecutive failure, capped at
// 15min. A successful pass resets the streak. Manual syncs and FRESH local edits
// bypass it (the user's explicit action / new work always gets a chance).
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 15 * 60_000;

/** Backoff duration for `consecutive` consecutive provider-level failures:
 *  0 while healthy, doubling from the base, capped. Pure (unit-tested). */
export function backoffMs(consecutive: number): number {
  if (consecutive <= 0) return 0;
  const ms = BACKOFF_BASE_MS * 2 ** (consecutive - 1);
  return Math.min(ms, BACKOFF_MAX_MS);
}

/** Verdict of one check-only (remote-tip probe) pass — pure (unit-tested).
 *  A probe pass has at most three meaningful shapes:
 *  - "failure": some mapping could not REACH the remote — either its git
 *    ls-remote threw (`probeFailed`) or its repo resolution failed with a
 *    provider-level skip (auth 401/403/token-rejected, offline 429/5xx/network).
 *    The endpoint is broken: the scheduler backs off and does NOT run a full
 *    pass (which would just re-hit the failing endpoint).
 *  - "changed": some reached mapping's tip moved past its baseline — a FULL pass
 *    is required to consume it.
 *  - "idle": every reached mapping's tip is unchanged. `reset` is true only when
 *    at least one mapping actually reached the remote (a healthy, quiet signal
 *    that clears any failure streak). If NO mapping reached the remote (all
 *    skipped for a local reason — missing token, repo not found, no credential),
 *    `reset` is false: nothing was proven, so a prior streak is neither cleared
 *    nor extended. */
export function probeVerdict(outcomes: Array<{
  status: "ok" | "conflict" | "skipped" | "blocked";
  reason?: string;
  checkOnly?: boolean;
  remoteChanged?: boolean;
  probeFailed?: boolean;
}>): { kind: "failure" } | { kind: "changed" } | { kind: "idle"; reset: boolean } {
  const providerFail = (o: { status: string; reason?: string }): boolean =>
    o.status === "skipped" && isProviderLevelFailure(o.reason);
  if (outcomes.some((o) => o.probeFailed || providerFail(o))) return { kind: "failure" };
  if (outcomes.some((o) => o.checkOnly && o.remoteChanged)) return { kind: "changed" };
  const reached = outcomes.some((o) => o.checkOnly && !o.probeFailed);
  return { kind: "idle", reset: reached };
}

/** Pure: is a set of (path, current stat) dirty against the snapshot recorded at the
 *  last completed pass? A file is "dirty" when it CANNOT be treated as unchanged —
 *  i.e. when {@link isSnapshotStale} says false (unreadable stat, missing snapshot
 *  entry, or a changed mtime/size pair after the last pass). This is the exact
 *  inverse of the steady-state skip, so the scheduler's dirtiness signal and the
 *  merge engine's per-file skip can never disagree about whether work is pending. */
export function dirtyAgainstSnapshot(
  stats: Array<{ path: string; fp: [number, number] | undefined }>,
  snapshot: Record<string, [number, number]> | undefined,
  lastCompletedAt: number,
): boolean {
  for (const { path, fp } of stats) {
    if (!isSnapshotStale(fp, snapshot?.[path], lastCompletedAt)) return true;
  }
  return false;
}

/** Status-bar states the plugin cycles through. */
type BarState = "idle" | "syncing" | "synced" | "conflict" | "skipped" | "error" | "paused" | "hidden";

export default class MugsPlugin extends Plugin {
  store: MugsStore = new MugsStore();

  /** Status-bar element (created in onload). */
  private statusEl?: HTMLElement;
  /** True while the app/window is hidden — suppresses automatic syncs. */
  private hidden = false;
  /** Wall-clock time of the last automatic/manual run, for interval gating. */
  private lastRunAt?: number;
  /** Interval handle for the gated poll (auto-cleared by registerInterval). */
  private pollTimer?: number;
  /** Pending debounced-sync timer handle. */
  private eventDebounceTimer?: number;
  /** Constant-space dirty state, bounded by the maximum event wait. */
  private dirtySince?: number;
  private queuedSync = false;
  /** Tracks vault paths currently open with unsaved changes so sync writes never clobber an edit (Area 5). */
  private editorOpen = new EditorOpenGuard();
  /** True while a sync pass is running — the guard that keeps scheduler ticks, file
   *  events and manual Sync clicks from stacking parallel passes (and parallel
   *  clones) on top of each other. */
  private syncInFlight = false;
  private reviewInFlight = false;
  private resolutionInFlight = false;
  private unloaded = false;
  private readonly uiListeners = new Set<() => void>();
  /** Paths we (the plugin) just wrote via adapters. Used to suppress the resulting
   *  vault "modify"/"create" events so plugin-caused writes do not re-trigger sync
   *  (feedback loop guard, E05). Cleared on first observation. */
  private internalWritePaths = new Set<string>();
  /** Per-run AbortController. Unload aborts in-flight work. The signal is threaded
   *  into GitRunOpts when the driver surface accepts it (contract seam; currently
   *  prepared here, wired at integration when sync-core lands the cancellation param). */
  private currentRunController?: AbortController;
  /** Single-flight OAuth 2.0 token refresh manager bound to `this.store`. */
  private oauth?: OAuthTokenManager;
  /** Active loopback OAuth sign-in controller, aborted on plugin unload. */
  private activeOAuthController?: AbortController;
  /** Epoch ms of the newest successful sync — renders the "✓ synced HH:MM" state. */
  private lastSyncedAt?: number;
  /** Epoch ms of the last remote-tip move observed by the cheap check-only poll
   *  (R05). The full pass that consumes it clears the flag via localWorkPending. */
  private lastRemoteChangedAt?: number;
  /** Consecutive provider-level failures (auth/offline/rate-limit) — drives the
   *  automatic backoff. Reset to 0 by any successful pass. */
  private consecutiveProviderFailures = 0;
  /** Epoch ms until which automatic full passes are suppressed by backoff after a
   *  provider failure (undefined/absent = no backoff). */
  private backoffUntil?: number;
  /** Last terminal status-bar state (synced/conflict/skipped/error/paused/idle) —
   *  what the bar restores to when the window becomes visible again. */
  private lastTerminalBarState?: BarState;

  async onload(): Promise<void> {
    this.unloaded = false;
    // In Obsidian, IO is backed by loadData/saveData; MemoryIO covers tests.
    // Tokens live in Obsidian's SecretStorage (the OS keychain) when the build
    // provides it, so data.json holds no plaintext secret.
    this.store = new MugsStore({
      read: () => this.loadData(),
      write: (data) => this.saveData(data as unknown),
    }, this.secretStore());
    this.oauth = new OAuthTokenManager(this.store, (input) => refreshGitLabToken(input));

    await this.store.load();
    // One-shot, idempotent: move any stored tokens into the OS keychain. Only
    // persists once the keychain write succeeded (the store guarantees that).
    if (!this.store.loadError && await this.store.migrateTokensToSecretStorage() > 0) {
      const migrated = await this.store.save();
      if (!migrated.ok) {
        new Notice("MUGS: could not persist the move of account tokens to the system keychain — they remain readable this session; retry on the next start.", 10000);
      }
    }
    // Guided nudge for a fresh install: nothing configured yet.
    if (!this.store.loadError && this.store.getSettings().credentials.length === 0 && this.store.getSettings().mappings.length === 0) {
      new Notice("MUGS: open Settings → MUGS to connect your first Git account and folder.", 10000);
    }
    if (this.store.loadError) {
      // Corrupt/unreadable data.json: the store refuses to save (it will not be
      // overwritten with fresh defaults). Sync is disabled until the file is fixed
      // or restored and the plugin reloaded — a sticky Notice says exactly that.
      new Notice(
        `MUGS: settings could not be read (${this.store.loadError}) — starting with defaults and NOT saving over data.json. ` +
        "Fix or restore the file, then reload the plugin. Sync is disabled until then.",
        0,
      );
    }
    // A passphrase-encrypted vault starts locked every session: until the user
    // unlocks (Settings → MUGS → Security), every credential resolves to the visible
    // "missing token" state and syncs would skip. Say so up front, once, sticky.
    if (this.store.isLocked() && this.store.getSettings().credentials.some((c) => c.token)) {
      new Notice(
        "MUGS: credentials are locked — open Settings → MUGS → Security and unlock with your passphrase to enable syncing.",
        0,
      );
    }
    // Seed the status bar from the persisted sync bookkeeping so a reload shows the
    // real last-synced time instead of a blank "idle".
    const lastSync = this.store.getSettings().lastSync;
    const newest = Math.max(0, ...Object.values(lastSync).map((s) => Math.max(s.lastPullAt ?? 0, s.lastPushAt ?? 0)));
    this.lastSyncedAt = newest > 0 ? newest : undefined;
    console.log("MUGS — Multi-User Git Sync loaded");

    // Inject the plugin stylesheet (Map/Diff/settings UI). Hot reloads accumulate
    // <style> tags from previous builds and same-build reloads — outdated
    // selectors keep applying and identical duplicates pile up. Remove every
    // prior MUGS injection before adding exactly one current tag.
    const __css = __MUGS_CSS__;
    if (typeof document !== "undefined") {
      for (const tag of Array.from(document.querySelectorAll("style"))) {
        if ((tag.textContent ?? "").includes(".mugs-")) tag.remove();
      }
    }
    const withStyleTag = this as unknown as { addStyleTag?: (css: string) => void };
    if (typeof withStyleTag.addStyleTag === "function") {
      withStyleTag.addStyleTag(__css);
    } else if (typeof document !== "undefined") {
      const __styleEl = document.createElement("style");
      __styleEl.type = "text/css";
      __styleEl.textContent = __css;
      (document.head || document.documentElement).appendChild(__styleEl);
    }

    // --- Phase 4: view data sources + registered views ---------------------
    // Clones live under <vault>/.mugs-clones; the data sources resolve each
    // mapping's clone dir from its providerId/id (see sync/cloneManager).
    // getBasePath lives on the desktop adapter; cast so this typechecks against
    // the abstract DataAdapter shape declared in obsidian.d.ts. Resolve it
    // defensively — a missing adapter method must not abort plugin load.
    let cloneRoot = "";
    let vaultBase = "";
    try {
      const basePath = (this.app.vault.adapter as unknown as { getBasePath(): string }).getBasePath();
      vaultBase = basePath;
      cloneRoot = `${basePath}/${DEFAULT_CLONE_DIRNAME}`;
    } catch (err) {
      console.warn("MUGS: could not resolve vault base path — using empty clone root.", err);
    }
    // S07 (contract §5): the manual-resolution TRANSACTION is owned by app-runtime.
    // The checkpoint StoreConflictDataSource is wrapped so every resolution routes
    // through the contract transaction (identity check → op lock → originals-first →
    // clone → vault → state clear → save). Seam to flag: diff-ui will consume the
    // resolver directly at integration; until then the panel keeps calling the
    // context's resolveConflict and sees failures as thrown errors (which it renders).
    const checkpointConflicts = new StoreConflictDataSource(this.store, cloneRoot, this.workingTreeWriter(), {
      // Manual resolutions must land in the VAULT too, or the next sync reads the
      // stale vault copy as "ours" and the conflict resurfaces every pass.
      vault: this.workingTreeWriter(),
      vaultRoot: vaultBase,
      // EditorOpenGuard keys on vault-root-relative paths; translate before checking.
      writeSafe: (abs) =>
        this.editorOpen.isWriteSafe(vaultBase !== "" && abs.startsWith(`${vaultBase}/`) ? abs.slice(vaultBase.length + 1) : abs),
    });
    const resolverFactory = this.conflictResolverFactory();
    const conflictsSource: ConflictDataSource = {
      getConflicts: (q: ConflictQuery) => checkpointConflicts.getConflicts(q),
      resolveConflict: async (q: ConflictResolutionQuery): Promise<ConflictResolutionResult> => {
        const stored = this.store.getConflicts(q.mappingId).find((c) => c.path === q.path);
        if (!stored) return { remaining: 0 };
        const outcome = await resolverFactory.forMapping(q.mappingId)(stored, q.choice);
        if (!outcome.ok) throw new Error(outcome.error); // panel renders per-path + Notice
        const remaining = this.store.getConflicts(q.mappingId).filter((c) => !c.resolved).length;
        return { remaining };
      },
    };
    setMugsContext({
      map: new StoreMapDataSource(this.store, cloneRoot),
      diff: new StoreDiffDataSource(this.store, cloneRoot),
      conflicts: conflictsSource,
      actions: {
        openView: (type) => type === MUGS_CONFLICTS_VIEW_TYPE ? this.openConflictsPanel() : void this.openView(type),
        syncNow: async () => { this.markManualSyncRun(); await this.runSync(); },
        subscribe: (listener) => {
          this.uiListeners.add(listener);
          return () => { this.uiListeners.delete(listener); };
        },
        openReview: () => void this.openView(MUGS_RECONCILIATION_VIEW_TYPE),
        openSettings: () => this.openSettings(),
        getState: () => ({
          paused: this.store.getSettings().sync.paused,
          syncing: this.syncInFlight,
          reviewCount: this.reconciliationRows().length,
        }),
      },
    });
    this.registerView("mugs-map", (leaf) => new MapView(leaf));
    this.registerView("mugs-diff", (leaf) => new DiffView(leaf));
    this.registerView(MUGS_CONFLICTS_VIEW_TYPE, (leaf) => new MugsConflictsPanel(leaf));
    this.registerView(MUGS_RECONCILIATION_VIEW_TYPE, (leaf) => new ReconciliationView(this, leaf));
    this.registerView("mugs-review", (leaf) => new ReviewQueueView(this, leaf));

    // --- Phase 8: status bar + automatic scheduler -------------------------
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("mod-clickable");
    // Clicking the status routes to the surface that needs attention: the
    // Conflicts panel when something needs a manual merge, then the Review tab
    // when entries are queued, otherwise the Overview.
    this.statusEl.addEventListener("click", () => this.onStatusBarClick());
    this.updateStatusBar(this.lastSyncedAt ? "synced" : "idle");
    this.startScheduler();
    this.registerDomEvent(document, "visibilitychange", () => this.onVisibilityChange());
    this.registerDomEvent(window, "online", () => { this.startupUncertain = true; void this.tickSync(true); });
    // Vault file events live on the VAULT (registering "modify"/"create"/"delete" on
    // workspace — the old wiring — was silently dead, so the 20s debounced
    // event-driven sync never fired and passes ran poll-only).
    // E05: register rename events; pass kind for feedback guard.
    this.registerEvent(this.app.vault.on("modify", (file) => this.onVaultChange(file.path, "modify")));
    this.registerEvent(this.app.vault.on("create", (file) => this.onVaultChange(file.path, "create")));
    this.registerEvent(this.app.vault.on("delete", (file) => this.onVaultChange(file.path, "delete")));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      this.onVaultRename(file.path, oldPath);
    }));
    // Rebuild the editor-open set from REAL events so the write-back guard can
    // actually hold paths. The old wiring used a nonexistent "open-changed" event
    // plus equally fictional getOpenLeaves()/TFile.isDirty — the guard was
    // permanently empty and every sync write could clobber an open editor.
    this.registerEvent(this.app.workspace.on("layout-change", () => this.recomputeOpenEditors()));
    this.registerEvent(this.app.workspace.on("editor-change", () => this.recomputeOpenEditors()));
    this.recomputeOpenEditors(); // seed immediately
    // Register the MUGS agents MCP server when this Obsidian build hosts MCP (Area 10).
    this.registerMcpServerIfSupported();

    this.addSettingTab(new MugsSettingTab(this));

    this.addRibbonIcon("git-branch", "MUGS: Overview", () => void this.openView("mugs-map"));
    // NOTE: the Review Queue has no producer yet (nothing ever creates staging
    // entries), so its ribbon/command entry points are hidden until it is wired —
    // an always-empty queue advertised in the UI erodes trust.
    // Reconciliation review IS produced: the engine's path-level verification
    // queues unknown remote-only files per mapping, so its surface is exposed.

    this.addCommand({
      id: "show-settings",
      name: "Open MUGS settings",
      callback: () => this.openSettings(),
    });

    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => { this.markManualSyncRun(); void this.runSync(); },
    });

    this.addCommand({
      id: "show-map",
      name: "Open overview",
      callback: () => void this.openView("mugs-map"),
    });

    this.addCommand({
      id: "show-diff",
      name: "Show diff",
      callback: () => void this.openView("mugs-diff"),
    });

    this.addCommand({
      id: "show-conflicts",
      name: "Show conflicts",
      callback: () => this.openConflictsPanel(),
    });

    this.addCommand({
      id: "reconcile-remote-only",
      name: "Review repository files",
      callback: () => void this.openView(MUGS_RECONCILIATION_VIEW_TYPE),
    });

  }

  /** Obsidian's SecretStorage (1.11.4+) as a MUGS {@link SecretStore} seam.
   *  Returns undefined on builds without it — and when Obsidian explicitly
   *  reports NO storage backend (`adapter === null`, e.g. Linux without any
   *  keyring daemon) — where tokens fall back to the existing (optionally
   *  passphrase-encrypted) data.json storage. This seam is still treated as
   *  untrusted: every write is verified by read-back in the store. */
  private secretStore(): SecretStore | undefined {
    const ss = (this.app as unknown as {
      secretStorage?: {
        adapter?: unknown;
        isEncryptionAvailable?(): boolean;
        getSecret?(id: string): string | null;
        setSecret?(id: string, value: string): void;
        deleteSecret?(id: string): void;
      };
    }).secretStorage;
    if (
      !ss ||
      ss.adapter === null ||
      typeof ss.getSecret !== "function" ||
      typeof ss.setSecret !== "function"
    ) {
      return undefined;
    }
    const get = ss.getSecret.bind(ss);
    const set = ss.setSecret.bind(ss);
    const isEnc = typeof ss.isEncryptionAvailable === "function" ? ss.isEncryptionAvailable.bind(ss) : undefined;
    return {
      available: () => true,
      canWrite: () => {
        if (!isEnc) return true;
        try { return Boolean(isEnc()); } catch { return false; }
      },
      get: (id) => { try { return get(id) ?? null; } catch { return null; } },
      set: (id, value) => { set(id, value); },
      delete: (id) => { try { ss.deleteSecret?.(id); } catch { /* ignore */ } },
    };
  }

  private openSettings(): void {
    const app = this.app as unknown as { setting?: { open?: () => void; openToTab: (id: string) => void } };
    try {
      if (app.setting?.openToTab) {
        app.setting.open?.();
        app.setting.openToTab(this.manifest.id);
        return;
      }
    } catch {
      // Fall through when the host does not expose its settings registry.
    }
    new Notice("MUGS: open settings via the gear icon next to MUGS in Community plugins.");
  }

  /** E02/§8: true until the first sync pass completes after load — the startup
   *  pass re-verifies content instead of trusting the steady-state stat shortcut. */
  private startupUncertain = true;

  /** Resolve a live token for a credential, automatically refreshing expiring OAuth grants. */
  async resolveToken(credentialId: string): Promise<string | undefined> {
    if (this.oauth) return this.oauth.resolveAccessToken(credentialId);
    return this.store.getToken(credentialId);
  }

  /** The built-in GitLab OAuth Application ID baked in at build time (gitlab.com
   *  distribution app). Empty string means none — the user supplies their own
   *  Application ID (always the case for self-hosted instances). Guarded so a
   *  test bundle without the define degrades to "" instead of throwing. */
  gitlabDefaultClientId(): string {
    try {
      return typeof __MUGS_GITLAB_CLIENT_ID__ === "string" ? __MUGS_GITLAB_CLIENT_ID__.trim() : "";
    } catch {
      return "";
    }
  }

  /** Run an interactive GitLab OAuth 2.0 (PKCE + 127.0.0.1 loopback) sign-in flow.
   *  Opens the user's browser, receives the callback code, exchanges it for tokens,
   *  and resolves the authenticated GitLab username. Aborted cleanly on plugin unload. */
  async startGitLabOAuth(opts: {
    baseUrl?: string;
    clientId: string;
    redirectUri?: string;
    signal?: AbortSignal;
  }): Promise<{ bundle: OAuthTokenBundle; username?: string; redirectUri: string }> {
    const clientId = opts.clientId?.trim() || this.gitlabDefaultClientId();
    if (!clientId) {
      throw new Error("no GitLab OAuth Application ID configured — enter one or set MUGS_GITLAB_CLIENT_ID at build time");
    }
    const redirectUri = opts.redirectUri?.trim() || DEFAULT_OAUTH_REDIRECT_URI;
    const origin = gitlabOriginFromBaseUrl(opts.baseUrl);
    const { codeVerifier, codeChallenge, state } = generatePkcePair();
    const authorizeUrl = buildGitLabAuthorizeUrl({
      origin,
      clientId,
      redirectUri,
      codeChallenge,
      state,
    });

    this.activeOAuthController?.abort();
    const controller = new AbortController();
    this.activeOAuthController = controller;
    const onExternalAbort = () => controller.abort();
    opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const { code } = await runLoopbackOAuth({
        authorizeUrl,
        redirectUri,
        expectedState: state,
        signal: controller.signal,
        openBrowser: (url) => {
          if (typeof window !== "undefined" && typeof window.open === "function") {
            window.open(url, "_blank");
          }
        },
      });
      const bundle = await exchangeGitLabCode({
        origin,
        clientId,
        redirectUri,
        code,
        codeVerifier,
      });
      const username = await fetchGitLabUsername({
        baseUrl: opts.baseUrl || `${origin}/api/v4`,
        accessToken: bundle.accessToken,
      });
      return { bundle, username, redirectUri };
    } finally {
      opts.signal?.removeEventListener("abort", onExternalAbort);
      if (this.activeOAuthController === controller) {
        this.activeOAuthController = undefined;
      }
    }
  }

  /** Run one sync pass over every mapping (push + pull), reporting each outcome as a Notice.
   *  Guarded: while a pass is in flight, further calls (scheduler ticks, file events,
   *  repeated Sync clicks) return immediately — passes can never stack.
   *
   *  Contract (E04): ONE operation owns discovery → execution → persistence → reporting.
   *  syncInFlight is released ONLY after store.save() resolves AND Notices are issued.
   *  SaveResult {ok:false} → error Notice + terminal error state; status bar must
   *  NEVER show "synced" after a refused/failed save.
   */
  async runSync(quiet = false): Promise<void> {
    await this.executeSync(quiet);
  }

  /** Subscribe to UI refresh notifications; returns an unsubscribe function. */
  onUiUpdate(listener: () => void): () => void {
    this.uiListeners.add(listener);
    return () => { this.uiListeners.delete(listener); };
  }

  private async executeSync(quiet = false, mappingId?: string, reviewOwned = false, remoteCheckOnly = false): Promise<boolean> {
    if (this.unloaded) return false;
    if (this.store.loadError) {
      // Unreadable data.json: never sync (nothing would be persistable) — the
      // corrupt-file Notice from onload explains why.
      this.updateStatusBar("error");
      return false;
    }
    if (this.syncInFlight || this.resolutionInFlight || (this.reviewInFlight && !reviewOwned)) return false;
    this.syncInFlight = true;
    this.lastRunAt = Date.now();
    if (remoteCheckOnly) {
      // The cheap probe runs while local work may still be pending — the
      // dirtySince watermark must survive so the full pass it can trigger
      // (and the next tick) still knows a full run is warranted.
      this.notifyUi();
      const checkOutcomes = await this.performProbePass();
      this.syncInFlight = false;
      this.currentRunController = undefined;
      const verdict = probeVerdict(checkOutcomes);
      if (verdict.kind === "failure") {
        // The endpoint is unreachable (ls-remote threw, or repo resolution got a
        // 401/403/429/5xx/network). Do NOT run a full pass — it would just
        // re-hit the failing endpoint. Back off so the cadence widens instead of
        // looping every tick.
        this.noteProviderFailure();
      } else if (verdict.kind === "changed") {
        // The remote tip actually moved: a full pass is required to consume it.
        // Stamped + queued BEFORE the flush below so the follow-up runs
        // immediately.
        this.lastRemoteChangedAt = Date.now();
        this.queuedSync = true;
      } else if (verdict.reset) {
        // Every reached mapping's tip is unchanged — the remote is reachable and
        // idle: a clean outcome resets any failure streak.
        this.noteProviderSuccess();
      }
      // (idle + !reset: nothing reached the remote — neither a reset nor a
      // failure; leave the streak/window untouched.)
      this.notifyUi();
      this.flushQueuedSync();
      return true;
    }
    // A FULL pass consumes the "remote moved" flag the check-only poll set:
    // after this pass (fetch + merge) the tip it saw is synced to again.
    this.lastRemoteChangedAt = undefined;
    this.dirtySince = undefined;
    try {
      return await this.performSync(quiet, mappingId);
    } finally {
      this.syncInFlight = false;
      this.currentRunController = undefined;
      this.notifyUi();
      this.flushQueuedSync();
    }
  }

  /** R05: the cheap remote-tip probe — runs the driver over every mapping in
   *  `remoteCheckOnly` mode (one ls-remote per mapping; no fetch/merge/push,
   *  nothing recorded). Returns the check-only outcomes so the caller can decide
   *  whether a full pass follows. */
  private async performProbePass(): Promise<SyncOutcome[]> {
    const controller = new AbortController();
    this.currentRunController = controller;
    const settings = this.store.getSettings();
    try {
      return await syncAllMappings({
        mappings: settings.mappings,
        credentials: settings.credentials,
        getToken: (id) => this.resolveToken(id),
        buildProvider,
        cloneRoot: this.cloneRoot(),
        runner: new ChildProcessRunner(),
        lastSync: storeWritableAccessor(this.store),
        workingTree: this.workingTreeWriter(),
        conflicts: storeConflictAccessor(this.store),
        policy: settings.sync,
        obsidianConfig: settings.sync.obsidianConfig,
        editorOpen: this.editorOpen,
        trash: this.trashStore(),
        heldPaths: storeHeldAccessor(this.store).heldPaths,
        pickAgent: this.pickAgent,
        vaultMirror: this.vaultMirror(),
        firstSyncDirection: settings.sync.firstSyncDirection,
        onStatus: (message) => this.updateStatusBar("syncing", message),
      }, {
        signal: controller.signal,
        remoteCheckOnly: true,
      });
    } catch {
      // The probe must never crash the scheduler. A crash here means the probe
      // path itself blew up (unexpected shape) — treat it as "remote unreachable"
      // (back off), NOT as "remote moved" (which would force a full pass on the
      // next tick and re-hit whatever is failing).
      return settings.mappings.map((m) => ({
        mappingId: m.id, label: m.label ?? m.id, status: "ok" as const,
        kind: "idle" as const, checkOnly: true, remoteChanged: false, probeFailed: true,
      }));
    } finally {
      this.currentRunController = undefined;
    }
  }

  private async performSync(quiet: boolean, mappingId?: string): Promise<boolean> {
    this.notifyUi();
    this.updateStatusBar("syncing", "syncing…");

    const runController = new AbortController();
    this.currentRunController = runController;

    const cloneRoot = this.cloneRoot();
    const settings = this.store.getSettings();
    const selected = mappingId ? settings.mappings.filter(m => m.id === mappingId) : settings.mappings;
    if (selected.length === 0) return false;
    // Mappings with no baseline yet — used to report first-sync completion.
    const firstTimers = new Set(settings.mappings.filter((m) => !settings.lastSync[m.id]).map((m) => m.id));

    let outcomes: SyncOutcome[] = [];
    let syncThrown: unknown = null;

    try {
      outcomes = await syncAllMappings({
        mappings: selected,
        credentials: settings.credentials,
        getToken: (id) => this.resolveToken(id),
        buildProvider,
        cloneRoot,
        runner: new ChildProcessRunner(),
        lastSync: storeWritableAccessor(this.store),
        workingTree: this.workingTreeWriter(),
        conflicts: storeConflictAccessor(this.store),
        // Conflict-handling policy (S06): autoMerge enables CLEAN three-way auto-merge,
        // plus auto-resolution of a genuine conflict when recency-wins is confident
        // (a clear winner). Near-equal/missing timestamps or recencyWins off surface
        // the conflict for an explicit human decision — the engine never guesses.
        policy: settings.sync,
        obsidianConfig: settings.sync.obsidianConfig,
        editorOpen: this.editorOpen,
        trash: this.trashStore(),
        heldPaths: storeHeldAccessor(this.store).heldPaths,
        pickAgent: this.pickAgent,
        vaultMirror: this.vaultMirror(),
        rmDir: (dir) => {
          try {
            rmSync(dir, { recursive: true, force: true });
          } catch (err) {
            console.warn("MUGS: could not clear partial clone dir", dir, err);
          }
        },
        firstSyncDirection: settings.sync.firstSyncDirection,
        onStatus: (message) => this.updateStatusBar("syncing", message),
        onRepoResolved: (mappingId, repoRef) => this.backfillRepoRef(mappingId, repoRef),
        // E02/§8: the startup pass (and any pass while watcher state is doubted)
        // must not trust the steady-state stat shortcut — content is re-verified.
        watcherUncertain: this.startupUncertain,
      }, {
        // Cancellation (contract §7): one controller per run; unload aborts it and
        // the runner kills the child git process tree.
        signal: runController.signal,
      });
    } catch (err) {
      syncThrown = err;
    }
    // A completed (non-thrown) pass has re-verified content: the startup
    // uncertainty window is over for subsequent passes.
    if (!syncThrown && !mappingId) this.startupUncertain = false;

    // Persist under ownership. Contract: syncInFlight releases only after save resolves.
    // Consume SaveResult: {ok:false} is failure — do not let status become "synced".
    let saveResult: SaveResult = { ok: true };
    try {
      const r = await this.store.save();
      saveResult = r;
      if (!r.ok) {
        new Notice(`MUGS: could not persist sync state — ${r.reason}`, 8000);
      }
    } catch (err) {
      saveResult = { ok: false, reason: "load-error" };
      new Notice(`MUGS: could not persist sync state — ${err instanceof Error ? err.message : String(err)}`, 8000);
    }
    // Backoff bookkeeping: a provider-level failure (auth/offline/rate-limit)
    // widens the automatic retry window so a persistent API failure stops
    // hammering the endpoint every tick; a clean outcome resets it.
    this.recordPassOutcome(outcomes, syncThrown, mappingId);
    // Reporting + terminal state. All under the in-flight guard.
    if (syncThrown) {
      const msg = syncThrown instanceof Error ? syncThrown.message : String(syncThrown);
      new Notice(`MUGS sync failed:\n${msg}`, 8000);
      if (!quiet) console.error("MUGS: runSync threw", syncThrown);
      this.updateStatusBar("error");
    } else {
      // Report outcomes as Notices. Manual runs get per-mapping detail; quiet
      // (automatic) runs announce only an aggregate — a per-mapping Notice every
      // 5 minutes would stack forever, and a 0-duration Notice in Obsidian NEVER
      // auto-dismisses (each quiet skip used to pin a permanent notice on screen).
      // The status bar carries the state either way and is clickable.
      if (!quiet) {
        for (const o of outcomes.filter((o) => o.status === "conflict")) {
          const n = o.conflicts?.length ?? 0;
          new Notice(`MUGS — ${o.label}: ${n} file${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} your review. Open Conflicts to choose what to keep.`, 8000);
        }
        for (const o of outcomes.filter((o) => o.status === "skipped")) {
          const reason = o.reason ? ` — ${o.reason}` : "";
          new Notice(`MUGS — ${o.label} skipped${reason}`, 8000);
        }
        // Advisory blocked files: the pass succeeded, but some files were retained
        // for an explicit decision (unknown remote-only, withheld deletions,
        // unverified content) or excluded as binary content. Binary blocks never
        // create review entries, so they say what happened instead of sending the
        // user to an empty Review queue (wording lives in statusReport, pure).
        for (const message of advisoryNotices(outcomes)) {
          new Notice(message, 8000);
        }
      } else {
        const skipped = outcomes.filter((o) => o.status === "skipped");
        if (skipped.length > 0) {
          const first = skipped[0];
          const reason = first.reason ? ` (e.g. ${first.label} — ${first.reason})` : "";
          new Notice(`MUGS: ${skipped.length} folder${skipped.length === 1 ? "" : "s"} skipped${reason}. Run Sync now for details.`, 10_000);
        }
      }
      const durable = this.store.getSettings();
      for (const o of outcomes.filter((o) => o.status === "ok" &&
        !(o.blocked?.length || o.counts?.deferred || o.pendingFailures ||
          durable.lastSync[o.mappingId]?.pendingOps?.length || o.kind === "retry-pending"))) {
        if (!saveResult.ok) continue;
        if (!quiet) new Notice(`MUGS — ${o.label}: synced`, 3000);
        if (firstTimers.has(o.mappingId)) {
          const direction = settings.sync.firstSyncDirection === "push" ? "files uploaded" : "files downloaded";
          new Notice(`MUGS — ${o.label}: first sync complete — ${direction}.`, quiet ? 4000 : 7000);
        }
      }

      // Terminal status-bar state from the DISTINCT report (contract §7):
      // offline/auth/conflict each surface their own message; counts only.
      // IMPORTANT (E04): never claim "synced" if the save refused or failed.
      const report = buildStatusReport({
        outcomes,
        pendingOps: Object.values(durable.lastSync).flatMap(s => s.pendingOps ?? []),
        saveResult,
        thrown: syncThrown,
      });
      switch (report.kind) {
        case "conflict":
          this.updateStatusBar("conflict");
          break;
        case "auth":
        case "offline":
        case "skipped":
        case "pending":
        case "blocked":
          this.updateStatusBar("skipped", report.message);
          break;
        case "error":
          this.updateStatusBar("error");
          break;
        case "synced":
          this.lastSyncedAt = Date.now();
          this.updateStatusBar("synced");
          break;
        default: {
          this.updateStatusBar("idle");
          if (!quiet) new Notice("MUGS: no folders connected. Add one in Settings to start syncing.", 5000);
        }
      }
      // One aggregate count-only notice per quiet pass (skip when a detailed
      // quiet skipped notice already fired above so notices don't stack).
      const quietSkippedAlreadyNoticed = quiet && outcomes.some((o) => o.status === "skipped");
      if (quiet && !quietSkippedAlreadyNoticed && (report.kind === "offline" || report.kind === "auth" || report.kind === "error")) {
        new Notice(report.message, 10_000);
      }
    }

    return saveResult.ok && !syncThrown;
  }

  private notifyUi(): void {
    for (const listener of this.uiListeners) {
      try { listener(); } catch (error) { console.warn("MUGS: view refresh failed", error); }
    }
  }

  /** Writes merged file content into a clone's working tree via the vault adapter.
   *  CRITICAL: the adapter speaks VAULT-RELATIVE paths — handed an absolute path it
   *  strips the leading slash and joins it onto the vault base, silently writing to
   *  <vault>/home/arikami/… instead of the clone. That was the silent push-skip bug:
   *  the clone never received its files, `git add` failed on pathspecs matching
   *  nothing, and every first-sync push skipped while junk directories grew inside
   *  the vault. Clones live inside the vault under .mugs-clones/, so absolute clone
   *  paths convert cleanly to the relative form the adapter expects.
   *
   *  E05/S01: mark internal writes for feedback suppression; propagate real I/O
   *  errors on delete instead of swallowing as "absent". Editor guard is enforced
   *  by the driver for requiresEditorCheck actions (writes+ deletes).
   */
  private workingTreeWriter(): WorkingTreeWriter {
    const adapter = this.app.vault.adapter as unknown as {
      read(p: string): Promise<string>;
      write(p: string, data: string | ArrayBuffer): Promise<void>;
      remove(p: string): Promise<void>;
      mkdir(p: string): Promise<void>;
      getBasePath(): string;
    };
    let basePath = "";
    try {
      basePath = adapter.getBasePath();
    } catch {
      // no base path resolvable (tests) — paths pass through unchanged
    }
    const markInternal = (rel: string) => {
      // Clone writes don't typically emit vault events, but keep for symmetry.
      if (rel) this.internalWritePaths.add(rel);
    };
    return {
      acquireLock: acquireCloneLock,
      writeFile: async (absPath, content) => {
        const rel = toAdapterPath(basePath, absPath);
        await assertSafeAdapterPath(basePath, rel);
        const parent = rel.slice(0, rel.lastIndexOf("/"));
        if (parent) {
          try {
            await adapter.mkdir(parent);
          } catch {
            // already exists
          }
        }
        markInternal(rel);
        await assertSafeAdapterPath(basePath, rel);
        await adapter.write(rel, content);
      },
      readFile: async (absPath) => {
        const rel = toAdapterPath(basePath, absPath);
        await assertSafeAdapterPath(basePath, rel);
        try {
          return await adapter.read(rel);
        } catch (error) {
          if (isMissingFile(error)) return undefined;
          throw error;
        }
      },
      deleteFile: async (absPath) => {
        const rel = toAdapterPath(basePath, absPath);
        await assertSafeAdapterPath(basePath, rel);
        try {
          await adapter.remove(rel);
        } catch (e) {
          if (isMissingFile(e)) {
            // legitimately absent — delete is a no-op
            return;
          }
          // Propagate real I/O errors (S01)
          throw e;
        }
      },
    };
  }

  /** Recursively list files (vault-relative paths) under a vault-relative folder
   *  via adapter.list. Obsidian's getFiles() NEVER sees dot-folders, so this is
   *  the only way `.obsidian/` content becomes reachable to the mirror. A `seen`
   *  set breaks symlinked directory loops; an unreadable folder lists nothing
   *  (safe — inScope gates every path the result feeds). */
  private async listVaultFilesUnder(base: string): Promise<string[]> {
    const adapter = this.app.vault.adapter as unknown as {
      list?(p: string): Promise<{ name: string; type: "file" | "folder" }[]>;
    };
    if (typeof adapter.list !== "function") return [];
    const list: (p: string) => Promise<{ name: string; type: "file" | "folder" }[]> = adapter.list;
    const out: string[] = [];
    const seen = new Set<string>();
    const visit = async (rel: string): Promise<void> => {
      if (seen.has(rel)) return;
      seen.add(rel);
      let entries: { name: string; type: "file" | "folder" }[];
      try {
        entries = await list(rel);
      } catch {
        return;
      }
      for (const e of entries) {
        const child = `${rel}/${e.name}`;
        if (e.type === "folder") await visit(child);
        else out.push(child);
      }
    };
    await visit(base);
    return out;
  }

  /** Filesystem view of mapping vault folders backed by the Obsidian vault: listing
   *  uses vault.getFiles() (dot-folders like .obsidian/ and .mugs-clones/ are
   *  excluded automatically) minus known binary extensions — the mirror moves text.
   *
   *  S01: checks open editors for BOTH writes and deletes (deletion guard);
   *  internal writes are stamped for feedback suppression (E05);
   *  adapter I/O errors on delete are propagated instead of swallowed as absent.
   */
  private vaultMirror(): VaultMirror {
    const adapter = this.app.vault.adapter as unknown as {
      read(p: string): Promise<string>;
      write(p: string, data: string | ArrayBuffer): Promise<void>;
      remove(p: string): Promise<void>;
      mkdir(p: string): Promise<void>;
      stat(p: string): Promise<{ mtime: number; size: number } | null>;
      exists(p: string): Promise<boolean>;
      getBasePath?(): string;
    };
    const rootOf = (folder: string): string => (folder === "." ? "" : normalizeVaultPath(folder));
    const vaultPath = (folder: string, rel: string): string => {
      const root = rootOf(folder);
      return root ? `${root}/${rel}` : rel;
    };
    const markInternal = (p: string) => { if (p) this.internalWritePaths.add(p); };
    const isDeleteSafe = (p: string): boolean => {
      // S01: deletion guard — treat open editors as unsafe for delete too.
      // The EditorOpenGuard is the source of truth; isWriteSafe is conservative for both.
      try {
        return this.editorOpen ? this.editorOpen.isWriteSafe(p) : true;
      } catch {
        return false;
      }
    };
    /** Raw vault read (adapter), no projection — the field-merge wrapper reads the
     *  full local file so it can preserve personal keys. */
    const rawRead = async (folder: string, rel: string): Promise<string> => {
      const p = vaultPath(folder, rel);
      await assertSafeAdapterPath(adapter.getBasePath?.() ?? "", p);
      return adapter.read(p);
    };
    return {
      list: async (folder) => {
        const root = rootOf(folder);
        const files = this.app.vault.getFiles();
        const rels = files
          .filter((f) => !BINARY_EXTENSIONS.has(f.extension.toLowerCase()))
          .filter((f) => (root === "" ? true : f.path.startsWith(`${root}/`)))
          .map((f) => (root === "" ? f.path : f.path.slice(root.length + 1)));
        // .obsidian/ content is invisible to getFiles() (Obsidian skips dot-folders).
        // When config sync is enabled, list it explicitly so the mirror can move
        // the vault-wide entries — the vault-wide/personal classification
        // (shouldSyncObsidianPath via inScope) still decides WHICH of them sync;
        // this only makes them reachable. Without this the feature could never
        // see a local config change (and a remote-deleted config file could not
        // be detected as a local deletion).
        if (root === "" && this.store?.getSettings()?.sync?.obsidianConfig?.enabled) {
          const dotFiles = await this.listVaultFilesUnder(".obsidian");
          for (const p of dotFiles) rels.push(p);
        }
        return rels;
      },
      read: async (folder, rel) => {
        const fm = fieldMergeFileForPath(rel);
        const raw = await rawRead(folder, rel);
        // Field-merge files expose only their shared keys to the engine (personal
        // keys never enter the merge or the repo). A file that is valid JSON but NOT
        // an object (e.g. an array) has no shared keys -> empty projection (it still
        // merges cleanly, local content preserved). A file that is UNPARSEABLE (or
        // unreadable) has no valid projection -> throw so the engine BLOCKS that file
        // (fail-safe: never publish from a corrupt file, never clobber it).
        if (fm) {
          const parsed = parseSettingsObject(raw);
          if (!parsed.ok) throw new Error(`settings file is not parseable: ${rel}`);
          const projection = projectSharedKeys(fm, raw);
          return projection ?? "{}";
        }
        return raw;
      },
      exists: async (folder, rel) => adapter.exists(vaultPath(folder, rel)),
      write: async (folder, rel, content) => {
        const p = vaultPath(folder, rel);
        const fm = fieldMergeFileForPath(rel);
        await assertSafeAdapterPath(adapter.getBasePath?.() ?? "", p);
        const parent = p.slice(0, p.lastIndexOf("/"));
        if (parent) {
          try {
            await adapter.mkdir(parent);
          } catch {
            // already exists
          }
        }
        markInternal(p);
        await assertSafeAdapterPath(adapter.getBasePath?.() ?? "", p);
        if (!this.editorOpen.isWriteSafe(p)) throw new Error("file opened during sync; write deferred");
        // Field-merge files: `content` is the shared projection; merge it into the
        // FULL local file so personal keys survive. read() re-projects (same shared
        // keys) so the engine's byte-exact read-back still sees `content`.
        if (fm) {
          let local: string | undefined;
          try { local = await rawRead(folder, rel); } catch { local = undefined; }
          await adapter.write(p, mergeIntoLocal(fm, local, content));
          return;
        }
        await adapter.write(p, content);
      },
      remove: async (folder, rel) => {
        const p = vaultPath(folder, rel);
        await assertSafeAdapterPath(adapter.getBasePath?.() ?? "", p);
        if (!isDeleteSafe(p)) {
          // Defer: do not delete an open editor's file. The sync layer will
          // observe the file still present and record as deferred/pendingOp.
          // We intentionally do not throw here (the driver decides outcome);
          // but we avoid the mutation.
          return;
        }
        markInternal(p);
        try {
          await adapter.remove(p);
        } catch (e) {
          if (isMissingFile(e)) {
            return; // absent is fine for delete
          }
          // Propagate real errors (S01)
          throw e;
        }
      },
      mtime: async (folder, rel) => {
        try {
          const st = await adapter.stat(vaultPath(folder, rel));
          return st?.mtime;
        } catch {
          return undefined; // unreadable/absent -> recency falls back to defaultResolution
        }
      },
      stat: async (folder, rel) => {
        try {
          const st = await adapter.stat(vaultPath(folder, rel));
          return st ? { mtime: st.mtime, size: st.size } : undefined;
        } catch {
          return undefined; // unreadable/absent -> the steady-state shortcut never skips
        }
      },
      // Must agree with list(): getFiles() skips dot-folders and list() drops
      // BINARY_EXTENSIONS — a path failing this predicate could never appear in
      // a vault listing, so the sync engine must never treat its remote twin as
      // a vault-side deletion (the binary-corruption guard).
      listable: (p) => {
        const segs = p.split("/");
        // .obsidian/ is the ONLY dot-folder list() can surface — and only while
        // config sync is enabled (list() walks it explicitly in that case). With
        // the feature off, no .obsidian path can appear in a vault listing, so
        // its remote twin must never read as a vault-side deletion. Other
        // dot-folders (.mugs-clones, .git) are never listed and stay unlistable.
        if (segs[0] === ".obsidian") {
          if (this.store?.getSettings()?.sync?.obsidianConfig?.enabled !== true) return false;
        } else if (segs.some((s) => s.startsWith("."))) {
          return false;
        }
        const last = segs[segs.length - 1];
        const ext = last.includes(".") ? last.slice(last.lastIndexOf(".") + 1).toLowerCase() : "";
        return !BINARY_EXTENSIONS.has(ext);
      },
    };
  }

  /** Pin a legacy mapping (no repoRef) to its resolved repo so the shared per-repo
   *  clone dir — and the UI's clone-dir resolution — stick across sessions. */
  private backfillRepoRef(mappingId: string, repoRef: string): void {
    const m = this.store.getSettings().mappings.find((x) => x.id === mappingId);
    if (!m || m.repoRef) return;
    try {
      this.store.upsertMapping({ ...m, repoRef });
    } catch (err) {
      console.warn("MUGS: could not backfill repoRef for", mappingId, err);
    }
  }

  /** The on-disk clones directory, resolved defensively like getBasePath. */
  private cloneRoot(): string {
    try {
      const basePath = (this.app.vault.adapter as unknown as { getBasePath(): string }).getBasePath();
      return `${basePath}/${DEFAULT_CLONE_DIRNAME}`;
    } catch {
      return `./${DEFAULT_CLONE_DIRNAME}`;
    }
  }

  /** Filesystem-backed recoverable-deletion log rooted at `<cloneRoot>/.mugs-trash`.
   *  Records each both-sides-deleted file's prior content before it is removed (Area 3). */
  private trashStore(): FileSystemTrashStore {
    return new FileSystemTrashStore(`${this.cloneRoot()}/.mugs-trash`);
  }

  /** Rows for the reconciliation modal: one per unknown remote-only review entry,
   *  across every mapping carrying reconciliation state. */
  private reconciliationRows(): ReconciliationReviewRow[] {
    const settings = this.store.getSettings();
    const rows: ReconciliationReviewRow[] = [];
    for (const m of settings.mappings) {
      const state = settings.lastSync[m.id]?.reconciliation;
      if (!state) continue;
      for (const [path, entry] of Object.entries(state.review)) {
        rows.push({
          mappingId: m.id,
          mappingLabel: m.label ?? m.id,
          path,
          ref: entry.ref,
          blob: entry.blob,
          fingerprint: state.fingerprint,
          direction: m.direction,
          reason: entry.reason,
        });
      }
    }
    return rows;
  }

  /** Deps for the repository-file review tab: rows from the engine's current
   *  review queue (frozen at render); preview reads the reviewed blob from the
   *  mapping's clone; decide records a revision-bound decision and runs a pass
   *  that executes it under full preconditions (re-queuing the path when any
   *  check fails). */
  reconciliationDeps(): ReconciliationReviewDeps {
    const snapshot = this.store.getSettings();
    const configs = new Map(snapshot.mappings.map(m => [m.id, reviewConfig(snapshot, m.id)]));
    const decideBatch: NonNullable<ReconciliationReviewDeps["decideBatch"]> = (rows, action) =>
      decideReviewBatch({
        getSettings: () => this.store.getSettings(),
        setLastSync: state => this.store.setLastSync(state),
        save: () => this.store.save(),
        acquire: () => {
          if (this.unloaded || this.store.loadError) throw new Error("plugin is unloaded or settings could not be loaded");
          if (this.syncInFlight || this.reviewInFlight || this.resolutionInFlight) throw new Error("another sync, review or resolution is running — wait and retry");
          this.reviewInFlight = true;
          return () => { this.reviewInFlight = false; this.notifyUi(); this.flushQueuedSync(); };
        },
        sync: id => this.executeSync(true, id, true),
        verify: async (rows, action) => {
          const settings = this.store.getSettings();
          const mapping = settings.mappings.find(m => m.id === rows[0].mappingId);
          const ref = settings.lastSync[rows[0].mappingId]?.lastRemoteSha;
          if (!mapping || !ref) return new Set();
          if (action === "delete") {
            const dir = resolveCloneDir(this.store, this.cloneRoot(), mapping);
            const tree = await new GitClient(new ChildProcessRunner()).at(dir).run(["ls-tree", "-r", "--name-only", "-z", "--full-tree", ref, "--"]);
            if (tree.code !== 0) return new Set();
            const paths = new Set(tree.stdout.split("\0").filter(Boolean));
            return new Set(rows.filter(row => !paths.has(row.path)).map(row => row.path));
          }
          const verified = new Set<string>();
          const mirror = this.vaultMirror();
          for (const row of rows) {
            const rel = repoToVaultPath(mapping, row.path);
            if (rel === null) continue;
            try {
              if (gitBlobId(await mirror.read(mapping.localFolder, rel), row.blob.length) === row.blob) verified.add(row.path);
            } catch { /* Missing/unreadable is not an applied recovery. */ }
          }
          return verified;
        },
      }, rows, action, configs.get(rows[0]?.mappingId) ?? "");
    return {
      rows: this.reconciliationRows(),
      analyze: async (signal) => {
        const mirror = this.vaultMirror();
        const files = this.app.vault.getFiles()
          .filter(file => mirror.listable?.(file.path))
          .map(file => ({ path: file.path, size: file.stat.size }));
        return analyzeReview(this.reconciliationRows(), files, path => this.app.vault.adapter.read(path), signal);
      },
      compare: async (row, vaultPath) => {
        const current = this.reconciliationRows().find(item => item.mappingId === row.mappingId && item.path === row.path);
        if (!current || current.ref !== row.ref || current.blob !== row.blob || current.fingerprint !== row.fingerprint) {
          throw new Error("review entry changed; refresh and analyze again");
        }
        if (!checkRelPath(vaultPath).ok || !this.vaultMirror().listable?.(vaultPath) ||
            !this.app.vault.getFiles().some(file => file.path === vaultPath)) {
          throw new Error("vault candidate is no longer available");
        }
        const mapping = this.store.getSettings().mappings.find(m => m.id === row.mappingId);
        if (!mapping) throw new Error("the mapping no longer exists");
        const dir = resolveCloneDir(this.store, this.cloneRoot(), mapping);
        const [remote, local] = await Promise.all([
          new GitClient(new ChildProcessRunner()).at(dir).showTyped(row.ref, row.path),
          this.app.vault.adapter.read(vaultPath),
        ]);
        if (remote.kind !== "content") throw new Error("repository preview is no longer available");
        if (gitBlobId(remote.content, row.blob.length) !== row.blob) {
          throw new Error("repository content no longer matches the reviewed blob");
        }
        return { remote: remote.content, local };
      },
      decideBatch,
      preview: async (row) => {
        const mapping = this.store.getSettings().mappings.find((m) => m.id === row.mappingId);
        if (!mapping) throw new Error("the mapping no longer exists");
        const dir = resolveCloneDir(this.store, this.cloneRoot(), mapping);
        const read = await new GitClient(new ChildProcessRunner()).at(dir).showTyped(row.ref, row.path);
        if (read.kind === "content") return read.content;
        if (read.kind === "absent") throw new Error("the file is no longer on the remote at the reviewed commit");
        throw new Error(read.error.message);
      },
      decide: async (row, action) => {
        const result = await decideBatch([row], action);
        if (!result.persisted) throw new Error("sync state was not persisted — refresh review before retrying");
        if (result.rows[0].status !== "applied") throw new Error(`decision ${result.rows[0].status} — refresh review after sync`);
      },
    };
  }

  /** Vault-side WorkingTreeWriter speaking ABSOLUTE paths (resolver transaction input).
   *  Distinct from workingTreeWriter() (clone-side): routes through the same adapter
   *  but marks writes as plugin-internal for the E05 feedback guard. */
  private vaultWriter(): WorkingTreeWriter {
    const adapter = this.app.vault.adapter as unknown as {
      read(p: string): Promise<string>;
      write(p: string, data: string | ArrayBuffer): Promise<void>;
      remove(p: string): Promise<void>;
      mkdir(p: string): Promise<void>;
      getBasePath(): string;
    };
    let basePath = "";
    try { basePath = adapter.getBasePath(); } catch { /* tests: pass-through */ }
    const rel = (abs: string): string => toAdapterPath(basePath, abs);
    return {
      writeFile: async (absPath, content) => {
        const p = rel(absPath);
        await assertSafeAdapterPath(basePath, p);
        const parent = p.slice(0, p.lastIndexOf("/"));
        if (parent) { try { await adapter.mkdir(parent); } catch { /* exists */ } }
        this.internalWritePaths.add(p);
        await assertSafeAdapterPath(basePath, p);
        if (!this.editorOpen.isWriteSafe(p)) throw new Error("file is open — close it and resolve again");
        // A resolved field-merge winner is a shared projection; merge it into the
        // FULL local file so personal keys survive (a raw write would clobber them).
        const fm = fieldMergeFileForPath(p);
        if (fm) {
          let local: string | undefined;
          try { local = await adapter.read(p); } catch { local = undefined; }
          await adapter.write(p, mergeIntoLocal(fm, local, content));
          return;
        }
        await adapter.write(p, content);
      },
      readFile: async (absPath) => {
        const p = rel(absPath);
        await assertSafeAdapterPath(basePath, p);
        try { return await adapter.read(p); } catch (error) { if (isMissingFile(error)) return undefined; throw error; }
      },
      deleteFile: async (absPath) => {
        const p = rel(absPath);
        await assertSafeAdapterPath(basePath, p);
        if (!this.editorOpen.isWriteSafe(p)) {
          throw new Error(`${p} is open with unsaved changes — close it and resolve again`);
        }
        try {
          this.internalWritePaths.add(p);
          await adapter.remove(p);
        } catch (e) {
          if (isMissingFile(e)) return;
          throw e;
        }
      },
    };
  }

  /** Durable retry record (contract §1): failed operations land in the mapping's
   *  lastSync.pendingOps so they surface in counts and block correspondence advance
   *  (the engine replans and re-verifies pendingOps on every pass — see
   *  cloneManager.recoverPendingOps). */
  private recordPendingOp(mappingId: string, op: PendingOperation): void {
    try {
      const cur = this.store.getSettings().lastSync[mappingId] ?? { mappingId };
      const ops = [...(cur.pendingOps ?? []).filter((o) => o.opId !== op.opId), op];
      this.store.setLastSync({ ...cur, mappingId, pendingOps: ops });
      void this.store.save().then((r) => {
        if (!r.ok) new Notice(`MUGS: could not persist the retry record for ${mappingId} — ${r.reason}`, 8000);
      });
    } catch (err) {
      console.warn("MUGS: could not record pending operation", mappingId, err);
    }
  }

  /** The S07 resolution transaction factory, bound to the real store/writers/trash.
   *  Single-flight and ordering live inside runtime/conflictResolver.ts. */
  private conflictResolverFactory() {
    return createConflictResolver({
      acquire: () => {
        if (this.unloaded || this.store.loadError || this.syncInFlight || this.reviewInFlight || this.resolutionInFlight) {
          throw new Error("another operation is running or the plugin is unavailable — wait and retry");
        }
        this.resolutionInFlight = true;
        return () => { this.resolutionInFlight = false; this.notifyUi(); this.flushQueuedSync(); };
      },
      getConflicts: (id) => this.store.getConflicts(id),
      getMapping: (id) => this.store.getSettings().mappings.find((m) => m.id === id),
      cloneDirFor: (id) => {
        const m = this.store.getSettings().mappings.find((x) => x.id === id);
        // Prefer the identity clone dir recorded at the last sync pass; the
        // legacy layout is only a fallback for never-synced mappings.
        const recorded = this.store.getSettings().lastSync[id]?.cloneDir;
        if (recorded) return recorded;
        return cloneDir({ root: this.cloneRoot() }, m?.providerId ?? "", m?.repoRef ?? id);
      },
      cloneTree: this.workingTreeWriter(),
      vaultTree: this.vaultWriter(),
      vaultAbsPath: (id, relPath) => {
        const m = this.store.getSettings().mappings.find((x) => x.id === id);
        if (!m) return undefined;
        const vrel = repoToVaultPath(m, relPath);
        if (vrel === null) return undefined;
        let base = "";
        try { base = (this.app.vault.adapter as unknown as { getBasePath(): string }).getBasePath(); } catch { /* tests */ }
        const folder = m.localFolder === "." ? "" : normalizeVaultPath(m.localFolder);
        return [base, folder, vrel].filter((s) => s.length > 0).join("/");
      },
      trash: this.trashStore(),
      save: () => this.store.save(),
      setConflicts: (id, list: FileConflict[]) => this.store.setConflicts(id, list),
      recordRetry: (mappingId, op) => this.recordPendingOp(mappingId, op),
    });
  }

  /** Resolve the agent sub-user acting on a mapping's push (Area 10) via its pinned agentId. */
  private pickAgent = (mapping: FolderMapping): Agent | undefined => {
    return mapping.agentId ? this.store.getAgents().find((a) => a.id === mapping.agentId) : undefined;
  }

  /** Open (or activate) a registered custom view — reusing an existing leaf of
   *  that type when one is open, otherwise splitting a new one. The old
   *  getLeaf(false) REPLACED whatever the user was editing on every click. */
  private async openView(type: string): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(type);
    const leaf = existing.length > 0 ? existing[0] : this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type, active: true });
  }

  // --- Phase 8: scheduler + pause gate ------------------------------------

  /** Start the gated poll (decideRun enforces interval/pause/hidden) and run once. */
  private startScheduler(): void {
    // registerInterval takes a setInterval id so Obsidian cancels it on unload.
    this.pollTimer = this.registerInterval(window.setInterval(() => void this.tickSync(), POLL_TICK_MS));
    // An initial pass shortly after load picks up remote changes on startup.
    void this.tickSync();
  }

  /** Mark that a manual sync occurred (updates scheduling timestamp coherently). */
  private markManualSyncRun(): void {
    if (!this.syncInFlight && !this.reviewInFlight && !this.resolutionInFlight) this.lastRunAt = Date.now();
  }

  /** One gated poll tick: run only when the pause gate allows it.
   *  Manual runSync callers should call markManualSyncRun() so scheduling
   *  timestamps are coherent (no double-interval waits after a manual click).
   *
   *  R05 split: the interval gate now measures the last CHECK (cheap remote-tip
   *  poll), not the last heavy run — so a frequent check costs one ls-remote per
   *  mapping (battery-friendly) and the FULL pass (fetch + merge + commit/push)
   *  runs only when there is work: local vault changes since the last completed
   *  pass, pending operations, open conflicts, a remote tip move the poll saw,
   *  or startup uncertainty (first full pass after load re-verifies everything). */
  private async tickSync(eventTriggered = false): Promise<void> {
    if (this.unloaded) return;
    const settings = this.automaticSettings();
    if (settings.mappings.length === 0) return;
    const decision = decideRun({
      now: Date.now(),
      intervalMs: Math.max(1_000, settings.sync.intervalSeconds * 1000),
      lastRunAt: eventTriggered || this.dirtySince !== undefined ? undefined : this.lastRunAt,
      pausedByUser: settings.sync.paused,
      hidden: this.hidden,
    });
    if (!decision.allow) {
      // Only persistent gate states change the bar; "interval"/"too-soon" are
      // transient and must not overwrite the last terminal state (the old bug
      // that kept the bar stuck on "idle").
      if (decision.reason === "paused-user") this.updateStatusBar("paused");
      else if (decision.reason === "hidden") this.updateStatusBar("hidden");
      return;
    }
    if (this.syncInFlight || this.reviewInFlight || this.resolutionInFlight) {
      if (eventTriggered || this.dirtySince !== undefined) this.queuedSync = true;
      return;
    }
    this.queuedSync = false;
    // A FRESH local edit (dirtySince) or an explicit event (manual "Sync now",
    // network back online, settings changed) always gets a pass — backoff must
    // never swallow the user's own action. Otherwise, while the provider-backoff
    // window is active, skip BOTH the full pass and the cheap probe: the probe
    // also talks to the endpoint (listRepos + ls-remote), so it would re-trigger
    // the very failure we're backing off from, on every tick.
    const backoffActive = this.backoffUntil !== undefined && Date.now() < this.backoffUntil;
    const bypassBackoff = eventTriggered || this.dirtySince !== undefined;
    if (backoffActive && !bypassBackoff) {
      this.updateStatusBar("error");
      return;
    }
    if (eventTriggered || bypassBackoff || (await this.fullPassWarranted())) {
      await this.runSync(true); // full pass: fetch + merge + commit/push
    } else {
      // Idle: the cheap remote-tip probe. It may escalate — a remote move stamps
      // lastRemoteChangedAt, and the queued follow-up runs the full pass.
      await this.executeSync(true, undefined, false, true);
    }
  }

  /** True when a FULL sync pass is warranted right now — a cheap probe would
   *  leave real work undone:
   *  - a vault file changed under a mapping since the last pass (dirtySince);
   *  - a remote tip move was observed by the last check-only poll;
   *  - durable pending operations or open conflicts await re-verification;
   *  - startup uncertainty (first full pass after load must re-verify content);
   *  - a local `.obsidian/` file the config feature syncs changed since the
   *    last completed pass (Obsidian fires NO vault events for `.obsidian/`,
   *    so this stat check is the only way a config edit reaches a pass).
   *
   *  Backoff interplay: after provider-level failures (auth/offline/rate-limit)
   *  the automatic cadence backs off, and while it's active the durable signals
   *  (pendingOps, conflicts, the remote-move flag, startup uncertainty, the
   *  .obsidian stat check) no longer force a full pass — they already lost
   *  against the same failing endpoint and would only restart the retry storm.
   *  A FRESH vault edit (dirtySince) still bypasses backoff: the user's new
   *  work always gets a chance, and a manual "Sync now" bypasses it entirely
   *  (markManualSyncRun clears the window). */
  private async fullPassWarranted(): Promise<boolean> {
    const backoffActive = this.backoffUntil !== undefined && Date.now() < this.backoffUntil;
    if (this.dirtySince !== undefined) return true; // fresh local work always runs
    if (backoffActive) return false;
    if (this.lastRemoteChangedAt !== undefined) return true;
    if (this.startupUncertain) return true;
    const settings = this.store.getSettings();
    for (const m of settings.mappings) {
      const ls = settings.lastSync[m.id];
      if (ls?.pendingOps?.length) return true;
      if (this.store.getConflicts(m.id).length > 0) return true;
    }
    return this.obsidianLocalPending(settings);
  }

  /** True when a local `.obsidian/` file that the enabled config feature syncs
   *  changed (or disappeared) since the last completed pass. Obsidian never fires
   *  vault events for `.obsidian/`, so without this a local config edit would
   *  wait for the next remote change to piggyback on. Mirrors the merge engine's
   *  steady-state skip (same isSnapshotStale + contentSnapshot + lastCompletedAt
   *  inputs) — unreadable stat or a changed mtime/size pair reads as pending.
   *  Unlistable paths (binary, disabled feature, protected) are ignored: the
   *  engine could never list them, so they can't be local work. */
  private async obsidianLocalPending(settings: MugsSettings): Promise<boolean> {
    const cfg = settings.sync.obsidianConfig;
    if (!cfg?.enabled) return false;
    const adapter = this.app.vault.adapter as unknown as {
      stat?(p: string): Promise<{ mtime: number; size: number } | null>;
    };
    if (typeof adapter.stat !== "function") return false;
    for (const m of settings.mappings) {
      const rels = await this.obsidianSyncableRels(m, cfg);
      if (rels.length === 0) continue;
      const ls = settings.lastSync[m.id];
      const snap = ls?.contentSnapshot;
      const lastDone = ls ? Math.max(ls.lastPullAt ?? 0, ls.lastPushAt ?? 0) : 0;
      for (const rel of rels) {
        const fp: [number, number] | undefined = await this.obsidianStat(rel);
        if (!dirtyAgainstSnapshot([{ path: rel, fp }], snap, lastDone)) continue;
        // Changed (or missing) since the last pass:
        return true;
      }
    }
    return false;
  }

  /** The vault-relative `.obsidian/` files the config feature actually syncs for a
   *  mapping (vault-wide, non-binary, non-protected, in-scope). MUST walk
   *  `.obsidian/` via adapter.list — getFiles() never lists dot-folders, so
   *  filtering it would always yield nothing and a local config edit could never
   *  be detected. For a non-root mapping `.obsidian/` is outside its localFolder,
   *  so only root mappings yield anything. */
  private async obsidianSyncableRels(m: FolderMapping, cfg: ObsidianConfigPolicy): Promise<string[]> {
    const lf = normalizePath(m.localFolder);
    if (lf !== ".") return [];
    const prefix = m.remotePath ? normalizePath(m.remotePath) + "/" : "";
    const out: string[] = [];
    for (const p of await this.listVaultFilesUnder(".obsidian")) {
      if (isProtectedMugsPath(p)) continue;
      if (!shouldSyncObsidianPath(p, cfg)) continue;
      const last = p.slice(p.lastIndexOf("/") + 1);
      const ext = last.includes(".") ? last.slice(last.lastIndexOf(".") + 1).toLowerCase() : "";
      if (BINARY_EXTENSIONS.has(ext)) continue;
      if (!isInScope(m, prefix + p)) continue;
      out.push(p);
    }
    return out;
  }

  /** Stat a vault-relative path. Uses the SAME vault-relative convention the
   *  vaultMirror's own stat/read/write use (adapter.stat(vaultPath(...))) — NOT an
   *  absolute path, which the real Obsidian adapter resolves inconsistently and
   *  which would make fp undefined (every .obsidian file reads "dirty" forever). */
  private async obsidianStat(rel: string): Promise<[number, number] | undefined> {
    const adapter = this.app.vault.adapter as unknown as {
      stat?(p: string): Promise<{ mtime: number; size: number } | null>;
    };
    if (typeof adapter.stat !== "function") return undefined;
    try {
      const st = await adapter.stat(rel);
      return st ? [st.mtime, st.size] : undefined;
    } catch {
      return undefined;
    }
  }

  private flushQueuedSync(): void {
    if (!this.queuedSync || this.unloaded || this.syncInFlight || this.reviewInFlight || this.resolutionInFlight) return;
    if (this.store.getSettings().sync.paused || this.hidden) return;
    this.queuedSync = false;
    if (this.eventDebounceTimer !== undefined) clearTimeout(this.eventDebounceTimer);
    this.eventDebounceTimer = window.setTimeout(() => {
      this.eventDebounceTimer = undefined;
      void this.tickSync(true);
    }, 0);
  }

  /** Increment the consecutive provider-failure streak and extend the backoff
   *  window. A failure during an active window lengthens it (floored at the
   *  window end) rather than resetting — a still-broken endpoint must not get a
   *  fresh short retry. */
  private noteProviderFailure(): void {
    this.consecutiveProviderFailures += 1;
    const now = Date.now();
    const floor = this.backoffUntil !== undefined && this.backoffUntil > now ? this.backoffUntil : now;
    this.backoffUntil = floor + backoffMs(this.consecutiveProviderFailures);
  }

  /** A clean outcome (reachable remote, or a successful pass) resets the streak
   *  and clears the backoff window. */
  private noteProviderSuccess(): void {
    this.consecutiveProviderFailures = 0;
    this.backoffUntil = undefined;
  }

  /** Classify a FULL pass's outcomes as a provider-level failure (→ back off) or
   *  a clean outcome (→ reset). A pass is provider-failed when it threw, or when
   *  EVERY mapped outcome is a provider skip of a retryable/auth kind (offline
   *  429/5xx/network, or 401/403/token). Local-only problems (conflicts, blocked,
   *  skipped "no credential"/"repo not found") do NOT count — they never hit the
   *  network, so there is nothing to back off from. Per-mapping passes don't drive
   *  the global cadence. */
  private recordPassOutcome(outcomes: SyncOutcome[], syncThrown: unknown, mappingId?: string): void {
    if (mappingId) return;
    const skipped = outcomes.filter((o) => o.status === "skipped");
    const providerFail = (o: SyncOutcome): boolean => isProviderLevelFailure(o.reason);
    const failed = syncThrown !== null || (outcomes.length > 0 && skipped.length === outcomes.length && skipped.every(providerFail));
    if (failed) this.noteProviderFailure();
    else this.noteProviderSuccess();
  }

  /** Call after applying runtime settings; resume catches up without waiting for the poll. */
  automaticSyncSettingsChanged(): void {
    void this.tickSync(true);
  }

  /** A vault file changed under a mapped path — debounce it into one sync.
   *  E05: coalesces bursts but triggers within a SHORT delay (EVENT_COALESCE_MS),
   *  not gated behind the long EVENT_DEBOUNCE_MS or the full poll interval.
   *  Renames are registered ("rename" event). Manual syncs update lastRunAt.
   *  Plugin-caused writes (internalWritePaths) are suppressed (feedback guard).
   */
  private onVaultChange(path: string, kind: "modify" | "create" | "delete" | "rename" = "modify"): void {
    const settings = this.automaticSettings();
    if (!settings.mappings.length || !this.relevantMapping(path)) return;

    // Feedback guard: suppress our own adapter writes.
    if ((kind === "modify" || kind === "create") && this.internalWritePaths.has(path)) {
      this.internalWritePaths.delete(path);
      return;
    }

    const now = Date.now();
    this.dirtySince ??= now;
    if (settings.sync.paused || this.hidden) return;
    if (this.syncInFlight || this.reviewInFlight || this.resolutionInFlight) {
      this.queuedSync = true;
      return;
    }
    if (this.eventDebounceTimer !== undefined) clearTimeout(this.eventDebounceTimer);
    this.eventDebounceTimer = window.setTimeout(() => {
      this.eventDebounceTimer = undefined;
      void this.tickSync(true);
    }, Math.max(0, Math.min(EVENT_COALESCE_MS, EVENT_DEBOUNCE_MS - (now - this.dirtySince))));
  }

  /** A vault file was renamed. The new path schedules a pass like any change;
   *  the OLD path is checked too, because a rename OUT of a mapped folder is a
   *  deletion INSIDE it — without this the removal waits for the next poll
   *  instead of the event-driven pass. */
  private onVaultRename(path: string, oldPath: string): void {
    this.onVaultChange(path, "rename");
    if (oldPath && oldPath !== path) this.onVaultChange(oldPath, "rename");
  }

  /** Rebuild the editor-open set from every file currently open in a view.
   *  Conservative rule: ANY open file is treated as write-unsafe (mirrorPull skips
   *  it; the next pass catches up once closed) — real dirtiness detection does not
   *  exist on TFile, and over-blocking is the safe failure mode. */
  private recomputeOpenEditors(): void {
    const open = new Set<string>();
    try {
      this.app.workspace.iterateAllLeaves((leaf) => {
        const view = (leaf as unknown as { view?: { file?: { path?: string } } }).view;
        if (view?.file?.path) open.add(view.file.path);
      });
    } catch {
      // Defensive: a missing workspace method must not abort event handling.
    }
    this.editorOpen.replace(open);
  }

  /** Register the MUGS agents MCP server when this Obsidian build hosts MCP (Area 10). */
  private registerMcpServerIfSupported(): void {
    const reg = (this as unknown as { registerMcpServer?: (def: { name: string; version: string; tools?: unknown[] }) => unknown }).registerMcpServer;
    if (typeof reg !== "function") return; // build predates MCP support — degrade gracefully
    try {
      // Register the server name/version only: the tool surface is advertised
      // once a dispatch transport exists (listAgentTools describes the intended
      // tools, but no handler routes calls yet — advertising them would be dead).
      reg.call(this, { name: MCP_SERVER_NAME, version: this.manifest.version });
    } catch (e) {
      console.warn("MUGS: could not register MCP server", e);
    }
  }

  /** The mapping a changed path belongs to — by remote scope or local folder. */
  private automaticSettings(): Pick<MugsSettings, "sync" | "mappings"> {
    return this.store.getAutomaticSettings?.() ?? this.store.getSettings();
  }

  private relevantMapping(path: string, mappings = this.automaticSettings().mappings): FolderMapping | undefined {
    const byRemote = resolveMappingForPath(mappings, path);
    if (byRemote) return byRemote;
    const norm = normalizePath(path);
    return mappings.find((m) => {
      const lf = normalizePath(m.localFolder);
      if (lf === ".") return true; // whole-vault mapping — every path is relevant
      return norm === lf || norm.startsWith(`${lf}/`);
    });
  }

  /** The app became visible/hidden — update the gate and status bar. Becoming
   *  visible again restores the last TERMINAL state (synced/conflict/skipped/error)
   *  instead of snapping to "synced" and masking pending conflicts. */
  private onVisibilityChange(): void {
    this.hidden = typeof document !== "undefined" && document.visibilityState !== "visible";
    if (!this.hidden && this.eventDebounceTimer) {
      clearTimeout(this.eventDebounceTimer);
      this.eventDebounceTimer = undefined;
    }
    if (this.hidden) {
      this.updateStatusBar("hidden");
    } else {
      // Re-render the persistent state (a pass in flight keeps its phase text).
      this.updateStatusBar(this.syncInFlight ? "syncing" : this.lastTerminalBarState ?? (this.lastSyncedAt ? "synced" : "idle"));
      this.startupUncertain = true;
      void this.tickSync(true);
    }
  }

  /** Clicking the status item routes to the surface that needs attention: the
   *  Conflicts panel when any mapping has unresolved conflicts, else the Review
   *  tab when entries are queued, else the Overview (per-mapping state). */
  private onStatusBarClick(): void {
    const s = this.store.getSettings();
    const hasConflicts = Object.values(s.conflicts).some((list) => list.some((c) => !c.resolved));
    if (hasConflicts) {
      this.openConflictsPanel();
      return;
    }
    if (this.reconciliationRows().length) {
      void this.openView(MUGS_RECONCILIATION_VIEW_TYPE);
      return;
    }
    void this.openView("mugs-map");
  }

  /** Open the conflicts view in the right sidebar, reusing an open panel. The
   *  previous createPanelTab call targeted a workspace method that does not
   *  exist in Obsidian and always threw. */
  private openConflictsPanel(): void {
    const existing = this.app.workspace.getLeavesOfType(MUGS_CONFLICTS_VIEW_TYPE);
    const leaf = existing[0] ?? this.app.workspace.getRightLeaf(false);
    if (!leaf) {
      new Notice("MUGS: could not open the Conflicts panel.", 8000);
      return;
    }
    void leaf.setViewState({ type: MUGS_CONFLICTS_VIEW_TYPE, active: true });
  }

  /** Render the status-bar label for a plugin state, with optional live detail
   *  (sync phase text). A user pause always wins over everything else. */
  private updateStatusBar(state: BarState, detail?: string): void {
    if (!this.statusEl) return;
    if (state !== "syncing") this.lastTerminalBarState = state; // remembered for visibility restore
    const paused = this.store.getSettings().sync.paused && state !== "paused";
    let text: string;
    if (paused) text = "MUGS ⏸ paused";
    else
      switch (state) {
        case "syncing":
          text = `MUGS ⟳ ${detail ?? "syncing…"}`;
          break;
        case "synced":
          text = `MUGS ✓ synced ${this.lastSyncedAt ? formatClock(this.lastSyncedAt) : ""}`.trimEnd();
          break;
        case "conflict":
          text = "MUGS ⚠ needs review";
          break;
        case "skipped":
          text = "MUGS ✗ sync issues";
          break;
        case "error":
          text = "MUGS ✗ failed";
          break;
        case "paused":
          text = "MUGS ⏸ paused";
          break;
        case "hidden":
          text = "MUGS 👁 hidden";
          break;
        default:
          text = "MUGS ● idle";
      }
    // Tooltip mirrors the click target so hover explains what clicking does.
    const tooltip =
      detail && state !== "syncing" ? detail
      : state === "conflict" ? "MUGS — conflicts need your review. Click to open Conflicts."
      : state === "skipped" ? "MUGS — some folders were skipped. Run Sync now for details."
      : state === "error" ? "MUGS — last sync failed. Click for details."
      : state === "syncing" ? `MUGS — syncing now: ${detail ?? "working…"}`
      : "MUGS sync status — click to view saved changes.";
    this.statusEl.empty();
    this.statusEl.setText(text);
    this.statusEl.setAttribute("aria-label", tooltip);
  }

  onunload(): void {
    this.unloaded = true;
    if (this.eventDebounceTimer) clearTimeout(this.eventDebounceTimer);
    if (this.pollTimer) {
      try { window.clearInterval(this.pollTimer); } catch {}
    }
    // Abort in-flight work on unload (E05). The driver seam for signal will pick this up at integration.
    if (this.currentRunController) {
      try { this.currentRunController.abort(); } catch {}
    }
    if (this.activeOAuthController) {
      try { this.activeOAuthController.abort(); } catch {}
    }
    console.log("MUGS unloaded");
  }
}

/** Format an epoch-ms timestamp as a local HH:MM clock string. */
function formatClock(at: number): string {
  return new Date(at).toTimeString().slice(0, 5);
}

// Re-exported so settingsTab can `import type MugsPlugin from "./main"`.
export type { MugsSettings };
