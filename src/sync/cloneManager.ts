/**
 * MUGS — per-mapping clone manager.
 *
 * Orchestrates a single mapping's sync against its local git clone: ensure the
 * clone exists, fetch, read the commit topology, decide pull/push via the pure
 * `planSync` (which reuses decideSyncAction from the sync contract), then execute
 * it through the GitClient. On divergence (rebase pull over unpushed local work)
 * file-level 3-way content merge is layered on top of this topology decision: clean
 * changes are merged into the working tree and only genuine conflicts are surfaced.
 *
 * The driver depends on injected seams (GitClient, a last-sync accessor, optional
 * WorkingTreeWriter + ConflictStore) so the pure decision logic stays unit-testable
 * and the runtime path compiles/bundles.
 */
import { GitClient, FALLBACK_IDENTITY, type GitAuth, type Author } from "../git/client";
import type { ReadResult } from "../git/types";
import type { FolderMapping, FileConflict, SyncPolicy, ObsidianConfigPolicy, Agent } from "../types";
import { authorRefForAgent } from "./attribution";
import type { RepoSummary } from "../providers/types";
import { decideSyncAction, type SyncAction } from "./rebase-policy";
import { formatCommitMessage } from "./commit-message";
import { applyMerge, resolveConflict, type AppliedChange, type AppliedFile, type FileVersions } from "./conflict";
import { confidentAutoResolution } from "./policy";
import type { SyncPlanKind, PendingOperation, RepoIdentity, ReconciliationState } from "../types";
import { emptyReconciliation, gitBlobId, parseReconciliationTree, reconciliationFingerprint } from "./reconciliation";
import { checkRelPath } from "../git/safePath";
import { identityCloneDir, identityKey, canonicalizeRemote, withIdentityLock } from "./repoIdentity";
import { isInScope, detectRenames, type Rename } from "./exclusion";
import { isProtectedMugsPath, isUnderObsidianRoot, shouldSyncObsidianPath } from "./obsidianScope";
import { orderApplyOps, type ApplyOp } from "./applier";
import { planMirrorPull, vaultToRepoPath, repoToVaultPath } from "./mirror";
import type { TrashStore } from "./trash";
import { EditorOpenGuard } from "./editorOpen";

/** Pull action, mirrored from the sync contract. */
export type SyncPull = SyncAction;

/** A file whose content could not be read this pass (S02): surfaced per-file with a
 *  redacted reason, NEVER treated as absence/deletion. ADDITIVE (Wave B). */
export interface BlockedFile {
  path: string;
  reason: string;
}

/** The full push/pull decision for one sync pass. */
export interface SyncDecision {
  /** What to do on pull (from decideSyncAction). */
  pull: SyncPull;
  /** Whether local changes should be pushed. */
  push: boolean;
  /** True when a diverged pull would need manual conflict resolution. */
  needsConflictResolution: boolean;
}

/** Inputs to the pure sync decision (topology + direction + unpushed state). */
export interface PlanInput {
  direction: FolderMapping["direction"];
  base: string;
  localSha: string;
  remoteSha: string;
  isAncestor: (maybeAncestor: string, descendants: string[]) => boolean;
  /** True when the local HEAD differs from the last-synced baseline. */
  localHasUnpushed: boolean;
}

/** Pure push/pull decision — reused by the driver and pinned by tests. */
export function planSync(p: PlanInput): SyncDecision {
  const pull = decideSyncAction({ base: p.base, localSha: p.localSha, remoteSha: p.remoteSha, isAncestor: p.isAncestor });
  const push = (p.direction === "push-pull" || p.direction === "push-only") && p.localHasUnpushed;
  // A diverged pull on top of unpushed local work needs a rebase that may conflict.
  const needsConflictResolution = pull === "rebase" && p.localHasUnpushed;
  return { pull, push, needsConflictResolution };
}

/**
 * Resolve the remote branch ref name for a mapping's sync pass.
 *
 * Prefers an explicit mapping branch, then the repo default branch. Falls back to
 * "HEAD" when neither is known — e.g. a synthesized allowed-repo entry whose
 * branches could not be resolved (a scoped token that couldn't list them). An empty
 * name would otherwise break `origin/<branch>` refs; `origin/HEAD` is created on
 * clone and keeps tracking the remote's default branch.
 */
export function resolveSyncBranch(mapping: { branch?: string }, repo: { defaultBranch: string }): string {
  return (mapping.branch ?? repo.defaultBranch) || "HEAD";
}

/** Narrow view of the persisted last-sync state the manager needs. */
export interface LastSyncAccessor {
  /** Persisted remote SHA this mapping was last synced to ("" when never). */
  lastRemoteSha(mappingId: string): string | undefined;
  recordPull(mappingId: string, remoteSha: string): void;
  /** `by` is the push's acting identity (credential username or pinned agent),
   *  recorded for UI attribution. Optional — implementers may ignore it. */
  recordPush(mappingId: string, localSha: string, by?: { name: string; email?: string }): void;
/** Optional: mark a mapping's persisted status as needing conflict resolution. */
  recordConflict?(mappingId: string): void;
  /** Optional: mark a mapping's persisted status as not-in-sync with a reason
   *  (driver-level skip/blocked outcome) so stale "ok" never reads as in sync. */
  recordSkipped?(mappingId: string, reason: string): void;
  /** Optional: true once a mirror-pull has populated the mapping's vault folder.
   *  Gates vault-deletion propagation: absent when unknown/never populated, in
   *  which case a vault-absent file must NOT be treated as a user deletion. */
  vaultPopulated?(mappingId: string): boolean | undefined;
  /** Optional: mark the mapping's vault folder as populated by a mirror-pull. */
  recordVaultSync?(mappingId: string): void;
  /** Optional: epoch ms of the mapping's most recent completed pull or push —
   *  the steady-state shortcut's mtime reference point. */
  lastCompletedAt?(mappingId: string): number | undefined;
  /** Optional: per-file (mtimeMs, size) snapshot recorded at the last completed
   *  push-only pass. Without it the shortcut never skips files (full read). */
  contentSnapshot?(mappingId: string): Record<string, [number, number]> | undefined;
  /** Optional: persist a fresh per-file snapshot after a completed pass. */
  recordContentSnapshot?(mappingId: string, snap: Record<string, [number, number]>): void;
  /** ADDITIVE (S01): durable operations not yet applied+verified. Non-empty BLOCKS
   *  correspondence advance and forces replan/verify before new reconciliation. */
  pendingOps?(mappingId: string): PendingOperation[] | undefined;
  /** ADDITIVE (S01): replace the mapping's durable pendingOps list. */
  recordPendingOps?(mappingId: string, ops: PendingOperation[]): void;
  /** ADDITIVE (S01): record the PROVEN correspondence SHA — called only after every
   *  planned vault application completed AND state persisted. */
  recordCorrespondence?(mappingId: string, sha: string): void;
  /** ADDITIVE (integration): persist the resolved identity clone dir so the UI
   *  (Map/Diff/conflicts) and tests resolve the clone without recomputing the
   *  RepoIdentity or hardcoding the layout. */
  recordCloneDir?(mappingId: string, dir: string): void;
  reconciliation?(mappingId: string): ReconciliationState | undefined;
  recordReconciliation?(mappingId: string, state: ReconciliationState): void;
  clearCorrespondence?(mappingId: string): void;
}

/** Writes merged file content (and removes deleted files) into a clone's working tree. */
export interface WorkingTreeWriter {
  /** Exclusive cross-process lock; production uses atomic create, never read/write. */
  acquireLock?(absPath: string): Promise<() => Promise<void>>;
  writeFile(absPath: string, content: string): Promise<void>;
  /** Optional: remove a file from the working tree when both sides deleted it. */
  deleteFile?(absPath: string): Promise<void> | void;
  /** Optional: read a clone working-tree file (returns undefined when absent).
   *  Used by the vault mirror to copy clone content and to trash deletions. */
  readFile?(absPath: string): Promise<string | undefined>;
}

/**
 * Filesystem view of a mapping's vault folder, wired in main.ts from the Obsidian
 * vault adapter. Paths are relative to the mapping's `localFolder` ("." = whole
 * vault). This is the seam that makes the vault the authoritative local side of
 * every sync: vault files mirror into clones on push, clone content mirrors back
 * into the vault on pull.
 */
export interface VaultMirror {
  /** List syncable text files under the folder (folder-relative paths). */
  list(localFolder: string): Promise<string[]>;
  /** Live target check for review batches; errors must propagate, never mean absent. */
  exists?(localFolder: string, relPath: string): Promise<boolean>;
  /** Read one file (folder-relative). */
  read(localFolder: string, relPath: string): Promise<string>;
  /** Write one file (folder-relative), creating parent folders as needed. */
  write(localFolder: string, relPath: string, content: string): Promise<void>;
  /** Remove one file (folder-relative). */
  remove(localFolder: string, relPath: string): Promise<void>;
  /** Optional: last-modified time (ms epoch) of one file — the "ours" recency
   *  input for automatic conflict resolution. Absent/undefined leaves the policy
   *  to fall back to defaultResolution. */
  mtime?(localFolder: string, relPath: string): Promise<number | undefined>;
  /** Optional: mtime + size of one file — the steady-state shortcut's change
   *  detector. The skip rule needs BOTH fields (mtime alone lied: a file restored
   *  from a backup has an old mtime but new content). Absent -> the shortcut
   *  never engages and every pass takes the full safe path. */
  stat?(localFolder: string, relPath: string): Promise<{ mtime: number; size: number } | undefined>;
  /** Optional: true when a path could ever appear in list() (not a binary
   *  extension, not under a dot-folder). Repo paths the mirror can never list
   *  are excluded from merge/mirror scope entirely so filtered-out remote files
   *  (a teammate's PNG, a dot-folder entry) are never treated as vault deletions
   *  — the binary-corruption guard. Default true. */
  listable?(path: string): boolean;
}

/** Durable per-mapping conflict store. Optional; when omitted conflicts are computed but not persisted. */
export interface ConflictStore {
  getConflicts(mappingId: string): FileConflict[];
  setConflicts(mappingId: string, conflicts: FileConflict[]): void;
}

/** Where on-disk clones live and how to slugify ids into folder names. */
export interface CloneLayout {
  root: string;
  slug?: (s: string) => string;
}

const defaultSlug = (s: string): string => s.replace(/[^a-zA-Z0-9_-]/g, "_");

/** Steady-state skip rule (pure): a file may be skipped as unchanged only when BOTH
 *  the current (mtime, size) pair matches the snapshot recorded at the last completed
 *  pass AND its mtime predates that pass. A missing snapshot entry (first run after
 *  upgrade, brand-new file) or an unavailable stat never skips — the safe direction. */
export function isSnapshotStale(fp: [number, number] | undefined, prev: [number, number] | undefined, lastDone: number): boolean {
  return fp !== undefined && prev !== undefined && fp[0] === prev[0] && fp[1] === prev[1] && fp[0] <= lastDone;
}

/** Stable on-disk path for a mapping's clone, grouped by provider. */
export function cloneDir(layout: CloneLayout, providerId: string, id: string): string {
  const slug = layout.slug ?? defaultSlug;
  return `${layout.root}/${slug(providerId)}/${slug(id)}`;
}

/** Options for one mapping's sync pass. */
export interface SyncOpts {
  /** Which side wins when this mapping has never synced (no lastSync baseline):
   *  "pull" populates the vault from the remote (default); "push" uploads the
   *  vault onto the remote without downloading its history. */
  firstSync?: "pull" | "push";
  /** Optional progress reporter — receives human-readable phase text (rendered
   *  live in the status bar) while the pass runs. */
  onStatus?: (message: string) => void;
  /** ADDITIVE (contract §2): when true the pass performs discovery + planning ONLY
   *  and returns before any mutation (no clone writes, no vault writes/deletes,
   *  no add/commit/push). The result carries the plan kind/counts. */
  dryRun?: boolean;
  /** ADDITIVE (contract §7): cancellation signal threaded into every GitRunOpts. */
  signal?: AbortSignal;
  /** ADDITIVE (contract §8 / E02): watcher uncertainty (startup, lost events, changed
   *  configFingerprint). When true the steady-state stat shortcut is disabled for the
   *  pass — every file is re-verified so a same-size/same-mtime replacement can never
   *  report a false success. */
  uncertain?: boolean;
  /** ADDITIVE: the human username to attribute commits to. For GitLab OAuth the git
   *  auth username is forced to `oauth2` (GitLab's git-over-HTTPS requirement), so the
   *  real acting user comes from the credential — without this, every commit would
   *  show `oauth2` instead of the person who signed in. When absent, the git auth
   *  username (or git config on local providers) is used as before. */
  committerName?: string;
  /** ADDITIVE: run only the cheap remote-tip probe, never the merge/commit/push pass.
   *  The probe is one network call (ls-remote on the mapped branch) compared against
   *  the recorded baseline — no fetch, no vault reads, no vault writes, no git work.
   *  Remote tip moved → `newRemoteSha` is set and the caller must run the FULL pass
   *  (which does fetch + merge + commit/push as normal). Tip unchanged → `pull:
   *  "unchanged"`, `push: false`, nothing recorded. Any anomaly (missing clone,
   *  missing branch, probe error) falls back to the full pass, which self-heals.
   *  Battery: a frequent idle poll costs one HEAD-lookup HTTP round trip, not a
   *  fetch + per-file verification sweep. */
  remoteCheckOnly?: boolean;
}

/** Result of one sync pass for a mapping. */
export interface SyncResult {
  mappingId: string;
  pull: SyncPull;
  push: boolean;
  needsConflictResolution: boolean;
  newRemoteSha?: string;
  /** Files that diverged and need manual resolution (empty when none). */
  conflicts: FileConflict[];
  /** Files moved by content identity between local and remote (empty when none). */
  renames?: Rename[];
  /** ADDITIVE (contract §2): the plan kind for this pass — "idle" for a verified no-op. */
  kind?: SyncPlanKind;
  /** ADDITIVE (contract §2): per-outcome plan counts. */
  counts?: { publish: number; apply: number; deferred: number; conflicted: number };
  /** ADDITIVE (S02/§9): per-file blocked outcomes (unreadable content, unsafe path,
   *  binary) with redacted reasons — never treated as absence/deletion. */
  blocked?: BlockedFile[];
  /** ADDITIVE (S01): count of pendingOps stuck in "failed" state after recovery. */
  pendingFailures?: number;
  /** ADDITIVE (S03): reason when kind is "blocked" (dirty/unpushed legacy clone,
   *  cross-process lock). Recoverable — never auto-reset. */
  blockedReason?: string;
  /** ADDITIVE (R05): true when this result came from the cheap remote-only probe
   *  (no fetch/merge/commit/push ran). The caller must NOT record pull state from
   *  it; only `remoteChanged` is meaningful. */
  checkOnly?: boolean;
  /** ADDITIVE (R05): for a `checkOnly` result — true when the remote tip differs
   *  from the recorded baseline (or the probe couldn't be made), so the caller
   *  should run the FULL pass; false = remote tip unchanged since last sync. */
  remoteChanged?: boolean;
  /** ADDITIVE (R05): for a `checkOnly` result — true when the probe itself failed
   *  (network/auth/not-cloned). The remote is UNREACHABLE, not moved: the caller
   *  must NOT run a full pass (it would re-hit the failing endpoint), and should
   *  back off instead. */
  probeFailed?: boolean;
}

export class CloneManager {
  constructor(
    private client: GitClient,
    private layout: CloneLayout,
    private syncs: LastSyncAccessor,
    private readonly seams: {
      /** Owned by one syncAllMappings call; absent for reusable standalone managers. */
      fetchedDirs?: Set<string>;
      workingTree?: WorkingTreeWriter;
      conflicts?: ConflictStore;
      /** Conflict-handling policy (S06): autoMerge enables CLEAN three-way auto-merge,
       *  plus auto-resolution of a genuine conflict when recency-wins is confident
       *  (a clear winner). Near-equal/missing timestamps or recencyWins off surface
       *  the conflict for an explicit human decision — the engine never guesses. */
      policy?: SyncPolicy;
      /** Tracks paths open with unsaved changes so writes never clobber an in-progress edit. */
      editorOpen?: EditorOpenGuard;
      /** Opt-in `.obsidian/` config sync scope (Area 9). When enabled, per-path
       *  personal/vault-wide classification gates which `.obsidian/` files are pulled/pushed. */
      obsidianConfig?: ObsidianConfigPolicy;
      /** Optional: resolve the agent sub-user acting on a mapping's push. When it returns
       *  an agent, the commit is attributed to that agent and carries an "On-behalf-of"
       *  trailer for its owner (Area 10). Absent -> plain sync attribution (unchanged). */
      pickAgent?: (mapping: FolderMapping) => Agent | undefined;
      /** Records a file's content before it is removed from the working tree during sync,
       *  so both-sides-deletions are recoverable via `.mugs-trash` (Area 3). Optional. */
      trash?: TrashStore;
      /** Optional: set of paths explicitly held back for review (Area 8). Held paths are
       *  excluded from the push stage so they never leave the machine. Absent -> nothing held. */
      heldPaths?: (mappingId: string) => ReadonlySet<string> | undefined;
      /** Optional: filesystem view of the mapping's vault folder. When present the
       *  vault is the authoritative local side (mirrored into clones on push, populated
       *  from clones on pull); when absent sync is clone↔remote only (legacy behavior). */
      vaultMirror?: VaultMirror;
      /** Optional: recursively remove a directory — used to clear the half-baked .git an
       *  interrupted clone leaves behind (git refuses to clone into a non-empty dir). */
      rmDir?: (dir: string) => void;
    } = {},
  ) {}

  get workingTree(): WorkingTreeWriter | undefined {
    return this.seams.workingTree;
  }

  get conflicts(): ConflictStore | undefined {
    return this.seams.conflicts;
  }

  private get policy(): SyncPolicy | undefined {
    return this.seams.policy;
  }

  private get editorOpen(): EditorOpenGuard | undefined {
    return this.seams.editorOpen;
  }

  private get obsidianConfig(): ObsidianConfigPolicy | undefined {
    return this.seams.obsidianConfig;
  }

  private get pickAgent(): ((mapping: FolderMapping) => Agent | undefined) | undefined {
    return this.seams.pickAgent;
  }

  private get trash(): TrashStore | undefined {
    return this.seams.trash;
  }

  private get heldPaths(): (mappingId: string) => ReadonlySet<string> | undefined {
    return this.seams.heldPaths ?? (() => undefined);
  }

  private get vaultMirror(): VaultMirror | undefined {
    return this.seams.vaultMirror;
  }

  private async reconciliationTree(mapping: FolderMapping, c: GitClient, ref: string): Promise<Map<string, string>> {
    const result = await c.run(["ls-tree", "-r", "-z", "--full-tree", ref, "--"]);
    if (result.code !== 0) throw new Error("cannot verify remote tree for reconciliation");
    return new Map([...parseReconciliationTree(result.stdout)].filter(([path]) => this.inScope(mapping, path) && this.mirrorListable(path)));
  }

  /**
   * Only exact published blobs can acquire ownership. Existing immutable evidence
   * may be reused on a verified unchanged path, never on startup/uncertainty.
   * Unknown remote-only paths remain visible without preventing known-file sync.
   */
  private async verifyReconciliation(
    mapping: FolderMapping,
    c: GitClient,
    ref: string,
    previous: ReconciliationState,
    priorBlocked: BlockedFile[] = [],
    unchanged = new Set<string>(),
  ): Promise<{ state: ReconciliationState; blocked: BlockedFile[] }> {
    const tree = await this.reconciliationTree(mapping, c, ref);
    const names = new Set((await this.vaultMirror!.list(mapping.localFolder))
      .map((rel) => vaultToRepoPath(mapping, rel))
      .filter((path) => checkRelPath(path).ok && this.inScope(mapping, path) && this.mirrorListable(path)));
    const state = emptyReconciliation(previous.fingerprint);
    // An interrupted/refused decision remains actionable. Only verified effects
    // consume it; a stale decision never grants permission on a new remote tip.
    state.decisions = structuredClone(previous.decisions);
    const blocked = [...priorBlocked];
    const fail = (path: string, reason: string) => {
      if (!blocked.some((b) => b.path === path)) blocked.push({ path, reason });
    };
    const pending = new Set((this.syncs.pendingOps?.(mapping.id) ?? []).map((op) => vaultToRepoPath(mapping, op.path)));
    const held = this.heldPaths?.(mapping.id);
    for (const [path, blob] of tree) {
      const proof = previous.proven[path];
      // Retain earlier proof for recovery/base purposes, but never upgrade it
      // through unreadable, pending, held, or mismatching content.
      if (proof) state.proven[path] = proof;
      if (held?.has(path)) { fail(path, "held for review"); continue; }
      if (pending.has(path)) continue;
      if (!names.has(path)) {
        // A path the vault has never received (no per-path proof) is a NEW remote
        // file for a download-permitted mapping: the merge applies it and the mirror
        // lands it, so it is not queued for review. It still withholds proven
        // completion (fail below) until the vault actually holds it, keeping
        // correspondence/vaultPopulated honest. A path the vault HAD proven and then
        // lost is ambiguous (a local deletion or a delete/modify race) and stays
        // reviewable. Push-only mappings never download, so their remote-only files
        // remain reviewable.
        const reviewable = proof !== undefined || mapping.direction === "push-only";
        const reason = proof && proof.blob !== blob
          ? "remote changed after the local file was deleted"
          : "remote-only file has not been verified in this vault";
        if (reviewable) state.review[path] = { ref, blob, reason };
        fail(path, reason);
        continue;
      }
      if (priorBlocked.some((b) => b.path === path)) continue;
      let matched = unchanged.has(path) && proof?.blob === blob;
      if (!matched) {
        const rel = repoToVaultPath(mapping, path)!;
        try {
          const content = await this.vaultMirror!.read(mapping.localFolder, rel);
          if (content.includes("\0")) { fail(path, "binary content excluded from text merge"); continue; }
          matched = gitBlobId(content, blob.length) === blob;
        } catch {
          fail(path, "vault file could not be verified");
          continue;
        }
      }
      if (matched) {
        state.proven[path] = { ref, blob };
        if (state.decisions[path]?.action === "recover") delete state.decisions[path];
      } else {
        fail(path, "vault content differs from the published snapshot");
      }
    }
    // Unpublished/held vault-only notes must not produce a complete-synced claim.
    for (const path of names) {
      if (!tree.has(path)) fail(path, held?.has(path) ? "held for review" : "vault file has not reached the remote");
    }
    for (const [path, decision] of Object.entries(state.decisions)) {
      if (decision.action === "delete" && !tree.has(path) && !names.has(path)) delete state.decisions[path];
      else fail(path, "reviewed decision remains pending; reopen reconciliation if the remote changed");
    }
    // A remote deletion must not erase the old merge base while its vault
    // application is still deferred. Otherwise the survivor looks like a new
    // local addition on restart and can resurrect a deleted remote file.
    for (const [path, proof] of Object.entries(previous.proven)) {
      if (!tree.has(path) && (pending.has(path) || held?.has(path) || blocked.some(b => b.path === path))) {
        state.proven[path] = proof;
      }
    }
    return { state, blocked };
  }

  /** Runs inside the normal repository lock and plugin single-flight operation.
   * Decisions are revision-bound USER INTENT, not permission: when any precondition
   * fails (remote moved since review, path left the mapping's scope, the vault file
   * reappeared, an editor holds it, the blob can no longer be verified), the
   * decision is DROPPED with an advisory and the path re-queues for review on the
   * fresh tip — a stale decision never executes, and never wedges the mapping's
   * pass with a thrown error the review surface cannot clear. */
  private async applyReconciliationDecisions(
    mapping: FolderMapping,
    c: GitClient,
    remoteSha: string,
    state: ReconciliationState,
    signal?: AbortSignal,
  ): Promise<{ deletes: Set<string>; blocked: BlockedFile[] }> {
    const deletes = new Set<string>();
    const blocked: BlockedFile[] = [];
    const drop = (path: string, reason: string): void => {
      delete state.decisions[path];
      blocked.push({ path, reason });
    };
    for (const [path, decision] of Object.entries(state.decisions)) {
      signal?.throwIfAborted();
      if (!checkRelPath(path).ok || !this.inScope(mapping, path) || !this.mirrorListable(path)) {
        drop(path, "reviewed path left the mapping's scope — reopen reconciliation");
        continue;
      }
      if (decision.ref !== remoteSha) {
        drop(path, "remote changed since review — reopen reconciliation on the new tip");
        continue;
      }
      if (this.heldPaths?.(mapping.id)?.has(path)) {
        drop(path, "reviewed file is held; release the hold before reconciliation");
        continue;
      }
      const rel = repoToVaultPath(mapping, path);
      if (rel === null) {
        drop(path, "reviewed path is outside the mapping — reopen reconciliation");
        continue;
      }
      const exists = this.vaultMirror!.exists
        ? await this.vaultMirror!.exists(mapping.localFolder, rel)
        : (await this.vaultMirror!.list(mapping.localFolder)).includes(rel);
      if (exists) {
        drop(path, "vault file appeared since review — reopen reconciliation");
        continue;
      }
      if (this.editorOpen && !this.editorOpen.isWriteSafe(vaultRootPath(mapping.localFolder, rel))) {
        drop(path, "reviewed file is open in an editor — close it and reopen reconciliation");
        continue;
      }
      const read = await c.showTyped(remoteSha, path);
      if (read.kind === "absent") {
        drop(path, "reviewed file is no longer on the remote — reopen reconciliation");
        continue;
      }
      if (read.kind === "error" || read.content.includes("\0") ||
          gitBlobId(read.content, decision.blob.length) !== decision.blob) {
        drop(path, "reviewed remote content cannot be verified — reopen reconciliation");
        continue;
      }
      signal?.throwIfAborted();
      if (decision.action === "delete") {
        if (mapping.direction === "pull-only") {
          drop(path, "pull-only mappings cannot delete remote files");
          continue;
        }
        if (!this.trash) {
          drop(path, "remote deletion requires a recovery store — none is configured");
          continue;
        }
        // Record and verify recoverable bytes before any effect.
        this.trash.trash(mapping.id, path, read.content);
        deletes.add(path);
      } else {
        // Explicit user import, not automatic push-only remote application.
        try {
          await this.vaultMirror!.write(mapping.localFolder, rel, read.content);
          if (await this.vaultMirror!.read(mapping.localFolder, rel) !== read.content) throw new Error("verify");
        } catch {
          drop(path, "recovered vault content could not be verified — reopen reconciliation");
          continue;
        }
      }
    }
    return { deletes, blocked };
  }

  /**
   * Whether a repo path is in the mapping's scope. Composes the folder-scope check
   * (`isInScope`) with `.obsidian/` personal-vs-vault-wide gating: when obsidian config
   * sync is enabled, `.obsidian/` paths are pulled/pushed only if {@link shouldSyncObsidianPath}
   * says they are vault-wide. With obsidian disabled (default) this is exactly `isInScope`,
   * so existing behavior is unchanged.
   */
  private inScope(mapping: FolderMapping, path: string): boolean {
    // HARD BLOCK: MUGS's own runtime state (its clone store, git metadata, the
    // plugin's data.json and lockfiles) is never in scope — not for push, not for
    // pull, not even against a remote that accidentally carries a committed copy of
    // `.obsidian/plugins/mugs-obsidian/data.json` (which would overwrite this
    // user's credentials with another machine's keychain references). This guard
    // runs BEFORE every other scope rule and cannot be overridden by mapping or
    // obsidianConfig settings.
    if (isProtectedMugsPath(path)) return false;
    if (!isInScope(mapping, path)) return false;
    const config = this.obsidianConfig;
    if (isUnderObsidianRoot(path)) {
      // .obsidian content syncs ONLY via the opt-in config feature. The gate used
      // to run only when the feature was enabled, so with it OFF repo-side
      // .obsidian paths were pulled into every teammate's config — now they are
      // always out of scope unless the feature is on and classifies them
      // vault-wide (the contract obsidianScope documents).
      return config?.enabled === true && shouldSyncObsidianPath(path, config);
    }
    // Opt-out gate for the vault `.trash/` folder: excluded when this mapping opts out.
    if (mapping.syncTrashFolder === false && isTrashPath(path)) return false;
    return true;
  }

  /** True when the vault mirror could ever list this path (not a binary
   *  extension, not inside a dot-folder). Repo-side paths the mirror can never
   *  list are excluded from merges and mirror ops entirely — otherwise a remote
   *  file the vault cannot represent (a teammate-uploaded PNG, a dot-folder
   *  entry) would read as "ours deleted" and get corrupted or deleted. Defaults
   *  true without the optional seam (legacy/test mirrors). */
  private mirrorListable(path: string): boolean {
    return this.vaultMirror?.listable?.(path) ?? true;
  }

  /** Committer identity for MUGS commits: the pinned agent when set, else the
   *  credential's username with a noreply email on the git host. Never the
   *  machine's global git config — unset on a fresh teammate machine, where
   *  every push would fail with "tell me who you are". */
  private committerFor(mapping: FolderMapping, auth: GitAuth | undefined, repo: RepoSummary, committerName?: string): Author | undefined {
    const agent = this.pickAgent?.(mapping);
    const ref = agent ? authorRefForAgent(agent) : undefined;
    if (ref?.email) return { name: ref.name, email: ref.email };
    // For GitLab OAuth the git auth username is forced to `oauth2` (GitLab's
    // git-over-HTTPS requirement). The real acting user is the credential's
    // username, supplied via committerName — prefer it so commits are attributed
    // to the person who signed in, not the literal `oauth2`.
    const name = committerName || auth?.username;
    if (!name) return undefined; // local provider — falls back to git config (tests set it)
    let host = "mugs.local";
    try {
      host = new URL(repo.httpUrlToRepo).host || host;
    } catch {
      // non-URL remote — keep the fallback host
    }
    return { name, email: `${name}@noreply.${host}` };
  }

  /** True when `dir` is a git work tree with a resolvable HEAD. The HEAD check
   *  matters: a clone interrupted mid-transfer leaves a .git whose HEAD dangles at
   *  `.invalid` with no refs — `--is-inside-work-tree` alone would accept it, and
   *  every later sync would fail on rev-parse. Requiring HEAD makes failed clones
   *  self-heal by re-cloning. (A clone of an empty repo also fails this check —
   *  re-cloning an empty repo is free.) */
  async isCloned(dir: string): Promise<boolean> {
    return this.isClonedWith(dir, this.client);
  }

  /** isCloned using an explicit client (for run-options bound clients carrying
   *  cancellation). Public isCloned delegates to this.client for backward compat. */
  private async isClonedWith(dir: string, client: GitClient): Promise<boolean> {
    const wt = await client.run(["rev-parse", "--is-inside-work-tree"], { cwd: dir });
    if (!(wt.code === 0 && wt.stdout.trim() === "true")) return false;
    const head = await client.run(["rev-parse", "HEAD"], { cwd: dir });
    return head.code === 0;
  }

  /** Clone the mapping's repo if not already present. All mappings pointing at the
   *  same repo share ONE clone — the dir is keyed by the resolved repo
   *  (`repoRef ?? repo.id`), so ten folder-scoped legacy links over one repo cost
   *  one clone, not ten. `auth` supplies HTTP(S) credentials. `noCheckout` skips the
   *  working-tree checkout for a push-first init (the vault content is written in
   *  before anything is committed). Both modes fetch blobless over http(s) so the
   *  first sync downloads refs + a snapshot instead of the full pack history. */
  async ensureClone(mapping: FolderMapping, repo: RepoSummary, auth?: GitAuth, mode: "checkout" | "no-checkout" = "checkout"): Promise<string> {
    const dir = cloneDir(this.layout, mapping.providerId, mapping.repoRef ?? repo.id);
    if (await this.isCloned(dir)) return dir;
    // Clear any half-cloned remains — git refuses to clone into a non-empty dir.
    this.seams.rmDir?.(dir);
    await this.client.withAuth(auth).clone(repo.httpUrlToRepo, dir, { filter: "blob:none", noCheckout: mode === "no-checkout" });
    return dir;
  }

  /** Run a full sync pass for one mapping against its resolved repo. `auth`
   *  supplies HTTP(S) credentials; `opts.firstSync` picks the winner on a
   *  never-synced mapping ("pull" populates the vault from the remote — the
   *  default; "push" uploads the vault onto the remote without downloading its
   *  history); `opts.onStatus` receives human-readable phase text for live UI. */
  async syncMapping(mapping: FolderMapping, repo: RepoSummary, auth?: GitAuth, opts: SyncOpts = {}): Promise<SyncResult> {
    const branch = resolveSyncBranch(mapping, repo);
    const base = this.syncs.lastRemoteSha(mapping.id) ?? "";
    const status = opts.onStatus;

    // S03 (contract §3): the clone dir is keyed by the RESOLVED RepoIdentity —
    // provider + repo + concrete branch — never by display slugs.
    const identity: RepoIdentity = {
      providerId: mapping.providerId,
      repoId: mapping.repoRef ?? repo.id,
      branch,
      canonicalRemote: canonicalizeRemote(repo.httpUrlToRepo),
    };
    let dir: string;
    try {
      dir = identityCloneDir(this.layout.root, identity);
    } catch (err) {
      return this.blockedResult(mapping.id, `unsafe clone identity: ${String(err).slice(0, 160)}`);
    }

    // Contract §7 / cancellation: bind the abort signal into an immutable GitClient
    // BEFORE any isCloned, lock, or clone. The resulting client (and its withAuth/at
    // descendants) carry the signal for all git ops in this mapping's pass.
    const bound = this.client.withRunOptions({ signal: opts.signal });

    // S03 legacy inventory: a pre-identity clone (provider/repoSlug layout) with ANY
    // local state — dirty worktree, staged index, or unpushed commits — BLOCKS the
    // mapping with a recoverable explanation. It is NEVER reset to migrate. Only an
    // ACTUAL on-disk legacy clone is inventoried (the .git/HEAD probe), so synthetic
    // runners without a filesystem are unaffected.
    const legacyDir = cloneDir(this.layout, mapping.providerId, mapping.repoRef ?? repo.id);
    const legacyOnDisk = await this.seams.workingTree?.readFile?.(`${legacyDir}/.git/HEAD`) !== undefined;
    if (legacyDir !== dir && legacyOnDisk && (await this.isClonedWith(legacyDir, bound.withAuth(auth)))) {
      // These probes MUST carry auth: a blobless legacy clone lazily fetches missing
      // objects on otherwise-local commands (status/log), and an unauthenticated
      // fallback helper (e.g. an empty glab/GCM helper) answers with no password —
      // the probe then fails and `unpushed` would read false, misclassifying a
      // legacy clone with unpushed commits as clean (client.ts fullArgs rationale).
      const legacyClient = bound.withAuth(auth).at(legacyDir);
      const dirty = await legacyClient.workingTreePaths();
      let unpushed = false;
      if (branch !== "HEAD") {
        const r = await legacyClient.run(["log", "--oneline", `origin/${branch}..HEAD`]);
        unpushed = r.code === 0 && r.stdout.trim().length > 0;
      }
      if (dirty.length > 0 || unpushed) {
        return this.blockedResult(
          mapping.id,
          `legacy clone at ${legacyDir} holds ${dirty.length} uncommitted change(s)${unpushed ? " and unpushed commits" : ""} — review and push or clean it manually; MUGS will not reset it`,
        );
      }
      status?.("migrating clean legacy clone to the shared per-identity layout");
    }

    // S03 isolation: operations on one identity serialize through the in-process
    // keyed mutex + an advisory lock file (pid+timestamp) guarding cross-process.
    return withIdentityLock(identityKey(identity), () => this.syncMappingLocked(mapping, repo, auth, opts, identity, dir, branch, base, status, bound));
  }

  /** The sync pass proper, run under the identity lock. */
  private async syncMappingLocked(
    mapping: FolderMapping,
    repo: RepoSummary,
    auth: GitAuth | undefined,
    opts: SyncOpts,
    identity: RepoIdentity,
    dir: string,
    branch: string,
    base: string,
    status?: (m: string) => void,
    boundClient?: GitClient,
  ): Promise<SyncResult> {
    // Record the resolved identity clone dir (the UI and tests read it from lastSync).
    this.syncs.recordCloneDir?.(mapping.id, dir);
    // The lock lives OUTSIDE the clone dir (a sibling file): a lock inside the
    // dir makes `git clone` fail with "already exists and is not an empty
    // directory" on a first sync whenever the rmDir seam is absent (and the
    // pre-clone cleanup would delete an inside-dir lock anyway).
    const lockFile = `${dir}.mugs-sync.lock`;
    if (this.workingTree?.acquireLock) {
      let release: () => Promise<void>;
      try {
        release = await this.workingTree.acquireLock(lockFile);
      } catch {
        return this.blockedResult(mapping.id, "clone lock unavailable — another owner or explicit stale-lock recovery requires attention");
      }
      try {
        opts.signal?.throwIfAborted();
        return await this.runSyncPass(mapping, repo, auth, opts, dir, branch, base, status, boundClient);
      } finally {
        await release();
      }
    }
    const lockContents = `${process.pid}:${Date.now()}`;
    if (this.seams.workingTree?.readFile) {
      const existing = await this.seams.workingTree.readFile(lockFile);
      if (existing) {
        const existingPid = Number.parseInt(existing.split(":")[0] ?? "", 10);
        if (Number.isFinite(existingPid) && existingPid !== process.pid) {
          // Cross-process contention: a test process must never compete with the
          // running plugin (contract §3). Blocked, recoverable — never stolen.
          return this.blockedResult(mapping.id, `clone for ${identity.repoId}@${identity.branch} is locked by another process (pid ${existingPid}) — retry after it finishes`);
        }
      }
      await this.seams.workingTree.writeFile(lockFile, lockContents);
    }
    try {
      return await this.runSyncPass(mapping, repo, auth, opts, dir, branch, base, status, boundClient);
    } finally {
      try {
        await this.seams.workingTree?.deleteFile?.(lockFile);
      } catch {
        // a stale lock of OUR OWN pid is reclaimed on the next pass
      }
    }
  }

  /** A blocked result: recoverable, surfaced with a reason, never an auto-reset. */
  private blockedResult(mappingId: string, reason: string): SyncResult {
    return {
      mappingId,
      pull: "none",
      push: false,
      needsConflictResolution: false,
      conflicts: [],
      renames: [],
      kind: "blocked",
      counts: { publish: 0, apply: 0, deferred: 0, conflicted: 0 },
      blocked: [],
      blockedReason: reason,
    };
  }

  private async runSyncPass(
    mapping: FolderMapping,
    repo: RepoSummary,
    auth: GitAuth | undefined,
    opts: SyncOpts,
    dir: string,
    branch: string,
    base: string,
    status?: (m: string) => void,
    boundClient?: GitClient,
  ): Promise<SyncResult> {
    // Bind git ops to the clone dir; without a cwd they would run in process.cwd().
    // Use the pass-bound client (which carries withRunOptions signal) if supplied.
    const baseForDir = (boundClient ?? this.client).withAuth(auth);
    const c = baseForDir.at(dir);
    const fingerprint = reconciliationFingerprint(mapping, {
      providerId: mapping.providerId, repoId: mapping.repoRef ?? repo.id, branch,
      canonicalRemote: canonicalizeRemote(repo.httpUrlToRepo),
    }, this.obsidianConfig);
    // R05: remote-only probe — the frequent idle poll's job is to know whether the
    // REMOTE moved. One network call (ls-remote, the same shape the empty-remote
    // first-sync check already uses) against the mapped branch; compared to the
    // recorded baseline (what the last full pass last synced to). No fetch, no
    // clone, no vault I/O — battery stays flat while the check runs every tick.
    // The FULL pass then does the actual work (fetch + merge + commit/push), and
    // only when local work is pending OR the remote moved.
    if (opts.remoteCheckOnly) {
      if (base === "") {
        // No baseline yet (never synced): the probe has nothing to compare —
        // let the full pass handle it (first sync).
        return {
          mappingId: mapping.id, pull: "none", push: false, needsConflictResolution: false,
          conflicts: [], renames: [], kind: "idle",
          counts: { publish: 0, apply: 0, deferred: 0, conflicted: 0 },
          checkOnly: true, remoteChanged: true,
        };
      }
      // A missing or dangling clone can't be probed, but that is NOT "remote
      // unreachable" — it means the local state is gone (user cleared
      // .mugs-clones, disk hiccup, interrupted clone). The full pass re-clones
      // (isClonedWith is false → clone). Escalate so it self-heals; reporting
      // probeFailed here would back off forever and never rebuild the clone.
      // isClonedWith is two local rev-parse calls — no network.
      if (!(await this.isClonedWith(dir, baseForDir))) {
        return {
          mappingId: mapping.id, pull: "none", push: false, needsConflictResolution: false,
          conflicts: [], renames: [], kind: "idle",
          counts: { publish: 0, apply: 0, deferred: 0, conflicted: 0 },
          checkOnly: true, remoteChanged: true,
        };
      }
      try {
        const heads = await c.lsRemoteHeads();
        const wanted = `refs/heads/${branch}`;
        const line = heads.find((h) => h.endsWith(`\t${wanted}`));
        if (!line) {
          // Branch missing on the remote (deleted/renamed upstream?): the full
          // pass reports it precisely (and self-heals the first-sync path).
          return {
            mappingId: mapping.id, pull: "none", push: false, needsConflictResolution: false,
            conflicts: [], renames: [], kind: "idle",
            counts: { publish: 0, apply: 0, deferred: 0, conflicted: 0 },
            checkOnly: true, remoteChanged: true,
          };
        }
        const remoteSha = line.split("\t")[0]?.trim();
        const changed = !!remoteSha && remoteSha !== base;
        return {
          mappingId: mapping.id, pull: "none", push: false, needsConflictResolution: false,
          conflicts: [], renames: [], kind: "idle",
          counts: { publish: 0, apply: 0, deferred: 0, conflicted: 0 },
          checkOnly: true, remoteChanged: changed,
          newRemoteSha: changed ? remoteSha : undefined,
        };
      } catch {
        // Clone exists but the remote is unreachable (network blip, 401/429,
        // auth hiccup). This is "remote UNREACHABLE", NOT "remote moved" —
        // escalating to a full pass here would just re-hit the same failing
        // endpoint on every tick (a retry storm). Report probeFailed instead:
        // the scheduler backs off, and a full pass still runs whenever there is
        // local work (dirtySince) or a fresh event bypasses the window.
        return {
          mappingId: mapping.id, pull: "none", push: false, needsConflictResolution: false,
          conflicts: [], renames: [], kind: "idle",
          counts: { publish: 0, apply: 0, deferred: 0, conflicted: 0 },
          checkOnly: true, remoteChanged: false, probeFailed: true,
        };
      }
    }
    const previous = this.syncs.reconciliation?.(mapping.id);
    const identityChanged = previous !== undefined && previous.fingerprint !== fingerprint;
    const reconciliation = this.vaultMirror && this.syncs.recordReconciliation
      ? previous?.fingerprint === fingerprint ? structuredClone(previous) : emptyReconciliation(fingerprint)
      : undefined;
    if (reconciliation && !previous && !opts.dryRun) this.syncs.clearCorrespondence?.(mapping.id);
    if (identityChanged) {
      base = "";
      opts = { ...opts, uncertain: true };
      if (!opts.dryRun) this.syncs.clearCorrespondence?.(mapping.id);
    }

    // Committer identity for every push this pass (fresh-machine safe).
    const committer = this.committerFor(mapping, auth, repo, opts.committerName);
    const firstPush = base === "" && (opts.firstSync ?? "pull") === "push" && mapping.direction !== "pull-only" &&
      (this.syncs.pendingOps?.(mapping.id)?.length ?? 0) === 0;
    let freshClone = false;
    if (!(await this.isClonedWith(dir, baseForDir))) {
      status?.(firstPush ? "first sync: cloning repository (refs only, no history download)" : "first sync: cloning repository");
      // Clear any half-cloned remains — git refuses to clone into a non-empty dir.
      this.seams.rmDir?.(dir);
      await baseForDir.clone(repo.httpUrlToRepo, dir, { filter: "blob:none", noCheckout: firstPush });
      freshClone = true;
    }
    // A remote with NO branches at all is empty (unborn HEAD): the first sync must
    // PUSH to create the branch, whatever the configured first-sync direction — a
    // pull-first first sync against an empty remote has nothing to pull, and the
    // branch-not-found guard below would misreport it as "deleted or renamed".
    // Only checked on a fresh first sync (base === ""); a non-empty remote's
    // missing branch still falls through to the error path.
    if (!firstPush && base === "" && mapping.direction !== "pull-only") {
      let remoteHasBranches = true;
      try {
        remoteHasBranches = (await c.lsRemoteHeads()).length > 0;
      } catch {
        remoteHasBranches = true; // can't tell — fall through to the normal path
      }
      if (!remoteHasBranches) {
        status?.("first sync: remote is empty — pushing to create the branch");
        // Name the local branch after the mapping's branch (works on an unborn
        // HEAD) so the first commit lands on it and `push origin <branch>` works.
        if (branch !== "HEAD") await c.run(["checkout", "-B", branch]);
        return this.finishFirstPush(mapping, branch, c, dir, status, committer, reconciliation);
      }
    }
    // S03: a branch-keyed worktree must actually BE that branch — a fresh clone
    // defaults to the remote's HEAD branch, so re-point it at the mapping's branch.
    if (freshClone && !firstPush && branch !== "HEAD") {
      await c.run(["checkout", "-B", branch, `origin/${branch}`]);
    }
    if (firstPush) {
      return this.finishFirstPush(mapping, branch, c, dir, status, committer, reconciliation);
    }

    // Push-only mappings still fetch — the remote tip is what a push must build
    // on to stay fast-forward — but the label should say why, not imply pulling.
    status?.(
      base === ""
        ? "first sync: fetching remote"
        : mapping.direction === "push-only"
          ? "checking remote tip"
          : "fetching remote changes",
    );
    if (!this.seams.fetchedDirs?.has(dir)) {
      await c.fetch();
      this.seams.fetchedDirs?.add(dir);
    }
    const localSha = await c.currentHead();
    const remoteRef = `origin/${branch}`;
    let remoteSha: string;
    try {
      remoteSha = await c.revParse(remoteRef);
    } catch {
      throw new Error(`branch "${branch}" was not found on the remote (deleted or renamed upstream?) — check the mapping's branch setting`);
    }
    // Effective 3-way base: the recorded baseline, else the true merge-base of the
    // local and remote tips (a clone whose baseline was lost — settings reset —
    // must not treat every file as brand-new).
    const baseSha = await this.effectiveBase(base, c, localSha, remoteRef);

    // decideSyncAction consults the ancestry oracle at most once (with
    // localSha, [remoteSha]); precompute it so the pure contract stays synchronous.
    const localContainsRemote = await c.isAncestor(localSha, [remoteSha]);

    // Force-reset detection: the recorded baseline (base) no longer descends into
    // the current remote tip. In normal operation the remote tip always descends
    // from base (a fast-forward, or a divergence where both sides built on base).
    // When it does NOT, the remote history was force-reset (or rewound) underneath
    // us — the 3-way merge would read every vault file as "remote deleted it" and
    // block the whole mapping (the "changes blocked" / not-syncing state). Recover
    // by re-initializing: push the vault content onto the new remote tip
    // (additive — keeps remote-only files, never deletes), exactly like a first
    // sync. The vault is the source of truth; the reset remote is the new base.
    // Push-capable mappings only — a pull-only mapping must never push; for those
    // the reset is rare and the (safe, no-data-loss) block stands.
    // A reset CHANGES the remote tip, so when the tip is unchanged since the last
    // sync no reset could have happened — skip the ancestry check (keeps the
    // verified-idle pass within its strict git-call cost bound).
    if (base !== "" && mapping.direction !== "pull-only" && !opts.dryRun &&
        this.syncs.lastRemoteSha(mapping.id) !== remoteSha &&
        !(await c.isAncestor(base, [remoteSha]))) {
      status?.("remote history was reset — re-initializing from the vault");
      // The recorded reconciliation/correspondence points at the old (now-gone)
      // history; clear it so the re-init verifies against the new tip instead of
      // blocking on stale proven entries.
      this.syncs.clearCorrespondence?.(mapping.id);
      const freshRecon = this.vaultMirror && this.syncs.recordReconciliation
        ? emptyReconciliation(fingerprint)
        : undefined;
      // Re-point the local branch at the new remote tip so the additive push
      // builds on it (the local branch still sits on the old, now-orphaned line).
      if (branch !== "HEAD") await c.run(["checkout", "-B", branch, `origin/${branch}`]);
      return this.finishFirstPush(mapping, branch, c, dir, status, committer, freshRecon);
    }

    const decision = planSync({
      direction: mapping.direction,
      base,
      localSha,
      remoteSha,
      isAncestor: () => localContainsRemote,
      localHasUnpushed: localSha !== base,
    });

    // Planning phase (contract §2): derive the SyncPlan from topology + direction.
    // Idle is PROVISIONAL here — it is verified only after mergeSides' stat-scan
    // proves trustworthy unchanged-vault evidence (contract §8). The dryRun gate
    // lives at plan time: planning is read-only, so a dry run returns immediately
    // with the plan and never reaches mergeSides/execute (zero mutations).
    const plannedKind: SyncPlanKind =
      decision.pull === "none" && !decision.push
        ? "idle"
        : decision.pull === "rebase" && decision.push
          ? "merge-clean"
          : decision.pull === "rebase"
            ? "apply-remote"
            : decision.push
              ? "publish-local"
              : "apply-remote";
    const plannedCounts = { publish: decision.push ? 1 : 0, apply: decision.pull === "none" ? 0 : 1, deferred: 0, conflicted: 0 };
    if (opts.dryRun) {
      // Zero mutations from here on: no merge/apply/commit/push.
      return {
        mappingId: mapping.id,
        pull: decision.pull,
        push: decision.push,
        needsConflictResolution: false,
        conflicts: [],
        renames: [],
        kind: plannedKind,
        counts: plannedCounts,
      };
    }

    // S01 recovery: pendingOps from a previous pass (deferred by the editor guard or
    // interrupted) are verified against actual vault bytes FIRST — completed entries
    // drop, incomplete ones re-apply (the editor may have closed since). Never
    // silently dropped; failures surface with attempts+lastError.
    const recovery = await this.recoverPendingOps(mapping, c, fingerprint, reconciliation, opts.signal);
    const remainingPending = recovery.pending;
    let approvedDeletes = new Set<string>();
    let decisionBlocked: BlockedFile[] = [];
    if (reconciliation) {
      const decisions = await this.applyReconciliationDecisions(mapping, c, remoteSha, reconciliation, opts.signal);
      approvedDeletes = decisions.deletes;
      decisionBlocked = decisions.blocked;
    }

    // 3-way merge the local side in as "ours": base = the last-synced tree, theirs =
    // the remote tip, ours = the mapping's vault folder (via the mirror) or, without
    // a mirror, the clone's own HEAD (legacy clone↔remote semantics). Clean results
    // land in the clone's working tree; genuine conflicts are surfaced below.
    const merged = await this.mergeSides(mapping, c, dir, baseSha, localSha, remoteRef, remoteSha, status, {
      uncertain: opts.uncertain || remainingPending.length > 0,
      signal: opts.signal,
      reconciliation,
      approvedDeletes,
      pendingBlocked: recovery.blocked,
    });

    if (merged.conflicts.length > 0) {
      // Replace-by-path, not append: a fresh divergence supersedes the stored record
      // for the same file. The old append duplicated every still-divergent file's full
      // base/ours/theirs contents on every pass (~5 min) — with autoMerge off that
      // grew data.json without bound and showed N copies per file in the panel.
      const prior = new Map((this.conflicts?.getConflicts(mapping.id) ?? []).map((c) => [c.path, c]));
      for (const c of merged.conflicts) prior.set(c.path, c);
      this.conflicts?.setConflicts(mapping.id, [...prior.values()]);
      return {
        mappingId: mapping.id,
        pull: decision.pull,
        push: false,
        needsConflictResolution: true,
        conflicts: merged.conflicts,
        renames: merged.renames,
        kind: "conflict",
        counts: { ...plannedCounts, conflicted: merged.conflicts.length },
        blocked: merged.blocked,
      };
    }

    // Clean merge is now in the working tree. Re-point the branch at the remote tip
    // (mixed reset keeps the working tree) so the merged content commits on top of
    // the tip and the push fast-forwards — committing on the old diverged HEAD would
    // leave the push non-fast-forward and git would reject it. Skipped when the
    // branch already sits at the tip.
    if (localSha !== remoteSha) {
      await c.reset(remoteRef);
    }

    // Pull side: land the clone's now-current content back into the vault folder
    // (skipped for push-only mappings — they must never take remote content).
    // E01: on a VERIFIED-idle pass (remote unchanged, correspondence proven, and the
    // merge produced nothing to apply) mirrorPull would be pure no-op re-reading —
    // skip it. First-sync/never-populated mappings always take the full path.
    if (mapping.direction !== "push-only") {
      const alreadyPopulated = this.syncs.vaultPopulated?.(mapping.id) ?? false;
      const verifiedIdle = decision.pull === "none" && alreadyPopulated && merged.applied.length === 0;
      let deferred: PendingOperation[] = [];
      if (!verifiedIdle) {
        deferred = await this.mirrorPull(mapping, dir, c, baseSha, remoteSha, status, opts.signal,
          new Set(merged.blocked.map((b) => b.path)), merged.unchanged, merged.deleted,
          new Set(merged.applied.filter(a => "content" in a).map(a => a.path)), merged.preimages, fingerprint, reconciliation);
      }
      // S01: deferred vault operations (editor-open guard) become DURABLE pendingOps.
      // They ride in persisted state until applied+verified; correspondence never
      // advances past unapplied work.
      this.syncs.recordPendingOps?.(mapping.id, [
        ...remainingPending.filter(op => op.state === "failed" || recovery.blocked.some(b => b.path === vaultToRepoPath(mapping, op.path))),
        ...deferred,
      ]);
      if (deferred.length > 0) status?.(`deferred ${deferred.length} vault change(s) — files open with unsaved edits`);
    } else {
      this.syncs.recordPendingOps?.(mapping.id, this.syncs.pendingOps?.(mapping.id) ?? []);
    }

    // Push side: stage, commit and push the in-scope merged changes. Without a
    // vault mirror, uncommitted clone working-tree changes also stage (legacy
    // clone-side semantics). Held paths (Area 8 review queue) never leave the machine.
    let pushed = false;
    if (mapping.direction !== "pull-only") {
      const held = this.heldPaths?.(mapping.id);
      const legacyChanges = this.vaultMirror ? [] : await c.workingTreePaths();
      const stagedPaths = [...new Set([...merged.applied.map((a) => a.path), ...legacyChanges])].filter(
        (path) => this.inScope(mapping, path) && !(held?.has(path) ?? false),
      );
      if (stagedPaths.length > 0) {
        status?.(base === "" ? `first sync: committing vault content (${stagedPaths.length} files)` : `committing (${stagedPaths.length} files)`);
        // Stage adds AND merge-driven removals; `add -A -- <paths>` never errors on
        // a path the merge deleted from the working tree.
        await this.stageScoped(c, stagedPaths);
        // S04: commit eligibility is STAGED-ONLY and SCOPED. The gate is a pathspec-
        // scoped `git diff --cached --name-only -- <stagedPaths>`; the commit itself
        // is built from a TEMPORARY index seeded with ONLY this mapping's staged
        // entries, so unrelated index state in the shared clone (another mapping's
        // or the user's) can never enter the commit nor trip an empty one.
        const agent = this.pickAgent?.(mapping);
        const authorRef = agent ? authorRefForAgent(agent) : undefined;
        const author: Author | undefined = authorRef?.email ? { name: authorRef.name, email: authorRef.email } : undefined;
        const message = formatCommitMessage({ op: "push", label: mapping.label, remotePath: mapping.remotePath, ownerHuman: authorRef?.ownerHuman });
        const committed = await this.scopedCommit(c, dir, branch, stagedPaths, message, author, committer);
        if (committed) {
          status?.("pushing to remote");
          await c.push("origin", branch);
          this.syncs.recordPush(mapping.id, await c.currentHead(), committer);
          pushed = true;
        } else if (decision.push) {
          // Nothing new to commit, but the branch carries unpushed commits.
          await c.push("origin", branch);
          pushed = true;
        }
      } else if (decision.push) {
        await c.push("origin", branch);
        this.syncs.recordPush(mapping.id, localSha, committer);
        pushed = true;
      }
    }

    // A fully clean pass supersedes any previously recorded conflicts: the merge
    // re-evaluates every in-scope file each pass, so stale records (from an older
    // divergent state, since resolved or overwritten) would only clutter the UI.
    if (this.conflicts) this.conflicts.setConflicts(mapping.id, []);
    // Persist the per-file fingerprints gathered during THIS pass so the next
    // steady-state check compares against a snapshot of the last COMPLETED pass.
    this.syncs.recordContentSnapshot?.(mapping.id, merged.fingerprints);
    // Record the post-push tip when this pass pushed: the pre-push remoteSha would
    // leave the 3-way base one commit stale, surfacing spurious conflicts (and
    // content duplication under the default "both" resolution) on the next pass.
    const finalRemoteSha = pushed ? await c.currentHead() : remoteSha;
    this.syncs.recordPull(mapping.id, finalRemoteSha);
    // S01: correspondence (the PROVEN vault↔repo point) advances ONLY when every
    // planned vault application completed — no deferred writes/deletes and no
    // pending ops left. Otherwise correspondence stays at the last proven point and
    // the pendingOps list forces replan/verify on the next pass.
    const pendingNow = this.syncs.pendingOps?.(mapping.id) ?? [];
    const blockedNow = pendingNow.filter((p) => p.state === "failed");
    let proofBlocked: BlockedFile[] = [];
    if (reconciliation) {
      // Dropped decisions ride as advisories alongside the merge's blocked files.
      const verified = await this.verifyReconciliation(mapping, c, finalRemoteSha, reconciliation, [...merged.blocked, ...decisionBlocked], merged.unchanged);
      this.syncs.recordReconciliation?.(mapping.id, verified.state);
      proofBlocked = verified.blocked;
      if (proofBlocked.length === 0 && pendingNow.length === 0) this.syncs.recordVaultSync?.(mapping.id);
    }
    if (pendingNow.length === 0 && merged.blocked.length === 0 && proofBlocked.length === 0) {
      this.syncs.recordCorrespondence?.(mapping.id, finalRemoteSha);
    }
    const deferredNow = pendingNow.filter((p) => p.state !== "failed").length;
    const verifiedIdlePass = decision.pull === "none" && !pushed && pendingNow.length === 0 && merged.applied.length === 0;
    return {
      mappingId: mapping.id,
      pull: decision.pull,
      push: pushed,
      needsConflictResolution: false,
      newRemoteSha: finalRemoteSha,
      conflicts: [],
      renames: [],
      kind: proofBlocked.length > 0 ? "retry-pending" : verifiedIdlePass ? "idle" : pushed ? "publish-local" : decision.pull !== "none" ? "apply-remote" : "idle",
      counts: {
        publish: pushed ? merged.applied.length : 0,
        apply: decision.pull !== "none" ? merged.applied.length : 0,
        deferred: deferredNow,
        conflicted: 0,
      },
      blocked: [...merged.blocked, ...proofBlocked.filter((b) => !merged.blocked.some((m) => m.path === b.path))],
      ...(blockedNow.length > 0 ? { pendingFailures: blockedNow.length } : {}),
    };
  }

  /**
   * Push-first initialization: upload the vault folder onto the remote without
   * downloading its history. The clone is blobless + no-checkout (refs and trees
   * only); the index is populated from the remote tip via a mixed reset so the
   * commit builds ON the tip tree; vault content is written over it (additive —
   * remote-only files are kept, never deleted) and pushed as a fast-forward. On
   * an empty remote (unborn HEAD) this creates the branch's first commit.
   */
  private async firstSyncPush(mapping: FolderMapping, branch: string, c: GitClient, dir: string, status?: (m: string) => void, committer?: Author): Promise<SyncResult> {
    const head = await c.currentHead(); // "" when the remote is empty (unborn HEAD)
    if (head) {
      // A --no-checkout clone leaves the index EMPTY; a commit from an empty index
      // would read as "delete every tip file not re-added". Populate the index from
      // the tip first (mixed reset keeps the — empty — working tree).
      await c.reset("HEAD");
    }
    // NAMES-ONLY vault scan: the pre-streaming version preloaded every vault file's
    // content into memory to plan the push — a multi-thousand-file first sync OOMed
    // the process before writing a byte. Content is read file-by-file at write time.
    const vaultNames = this.vaultMirror ? await this.vaultMirror.list(mapping.localFolder) : [];
    if (vaultNames.length === 0) {
      throw new Error(
        `first-sync push refused: vault folder "${mapping.localFolder}" has no files — switch first-sync direction to pull, or add files to the folder first`,
      );
    }
    const held = this.heldPaths?.(mapping.id);
    // §9: every path is safePath-validated BEFORE use; rejected paths are blocked
    // (skipped + surfaced), never sanitized.
    const uploads = vaultNames
      .map((rel) => ({ rel, repoPath: vaultToRepoPath(mapping, rel) }))
      .filter(({ repoPath }) => this.inScope(mapping, repoPath) && this.mirrorListable(repoPath) && checkRelPath(repoPath).ok)
      .filter(({ repoPath }) => !(held?.has(repoPath) ?? false));
    status?.(`first sync: uploading vault (${uploads.length} files)`);
    // Additive: remote-only files are kept — no deletions during a push-first init.
    // Record each uploaded file's (mtime,size) fingerprint so the steady-state
    // scheduler has a baseline for THIS init. Without it every listed file reads
    // as "dirty" on the next tick (a missing snapshot entry is the safe direction
    // for the engine's skip rule, but it makes fullPassWarranted() true forever
    // after a push-first init — the "pending … attempting" loop).
    const fingerprints: Record<string, [number, number]> = {};
    let skippedUploads = 0;
    const mirror = this.vaultMirror; // local: property narrowing is lost across await
    for (const { rel, repoPath } of uploads) {
      let content: string;
      try {
        content = await mirror!.read(mapping.localFolder, rel);
      } catch (err) {
        // One unreadable file must not abort the whole init — skip it.
        console.warn("MUGS: skipping unreadable vault file during first-sync push:", rel, err);
        skippedUploads++;
        continue;
      }
      const absPath = `${dir}/${repoPath}`;
      await this.workingTree?.writeFile(absPath, content);
      if (this.workingTree?.readFile && !await this.verifyCloneWrite(c, absPath, content)) {
        throw new Error("first-sync clone write could not be verified");
      }
      const stat = mirror?.stat;
      if (stat) {
        try {
          const st = await stat(mapping.localFolder, rel);
          if (st) fingerprints[rel] = [st.mtime, st.size];
        } catch {
          // unreadable -> no baseline (the safe direction: re-verify next pass)
        }
      }
    }

    const writePaths = uploads.map(({ repoPath }) => repoPath);
    let pushed = false;
    if (writePaths.length > 0) {
      await c.add(writePaths);
      // Commit eligibility is STAGED-ONLY (the S04 gate): the --no-checkout clone's
      // worktree deliberately lacks remote-only files (additive init keeps them), so
      // full porcelain also lists their EXPECTED unstaged deletions — and when the
      // vault content already matches the remote tip, `git commit` would then fail
      // with nothing staged. Only staged changes prove a commit exists to make.
      if (await this.hasScopedStagedChanges(c, writePaths)) {
        const agent = this.pickAgent?.(mapping);
        const author = agent ? authorRefForAgent(agent) : undefined;
        await c.commit(
          formatCommitMessage({ op: "push", label: mapping.label, remotePath: mapping.remotePath, ownerHuman: author?.ownerHuman }),
          author?.email ? { name: author.name, email: author.email } : undefined,
          committer,
        );
        status?.("first sync: pushing to remote");
        await c.push("origin", branch);
        pushed = true;
      }
    }
    const newHead = await c.currentHead();
    this.syncs.recordPush(mapping.id, newHead, committer);
    this.syncs.recordPull(mapping.id, newHead);
    // Baseline the per-file fingerprint snapshot (see the loop above).
    this.syncs.recordContentSnapshot?.(mapping.id, fingerprints);
    // E03: populated is set ONLY on real correspondence — every in-scope vault file
    // actually reached the remote. Skipped (unreadable/held) uploads leave the vault
    // and remote divergent, so the flag stays unset and deletions stay disabled.
    if (skippedUploads === 0 && !this.syncs.recordReconciliation) {
      this.syncs.recordVaultSync?.(mapping.id);
    } else {
      status?.(`first sync: ${skippedUploads} file(s) could not be read — deletions stay disabled for this mapping`);
    }
    // A completed init supersedes any previously recorded conflicts for the mapping.
    if (this.conflicts) this.conflicts.setConflicts(mapping.id, []);
    return { mappingId: mapping.id, pull: "none", push: pushed, needsConflictResolution: false, newRemoteSha: newHead, conflicts: [], renames: [] };
  }

  /** Run the first-sync push and record reconciliation/correspondence for the new
   *  remote tip. Shared by the explicit push-first path and the empty-remote
   *  fallback (a remote with no branches must be initialized by a push, whatever
   *  the configured first-sync direction). */
  private async finishFirstPush(
    mapping: FolderMapping,
    branch: string,
    c: GitClient,
    dir: string,
    status?: (m: string) => void,
    committer?: Author,
    reconciliation?: ReconciliationState,
  ): Promise<SyncResult> {
    const result = await this.firstSyncPush(mapping, branch, c, dir, status, committer);
    if (reconciliation && result.newRemoteSha) {
      const verified = await this.verifyReconciliation(mapping, c, result.newRemoteSha, reconciliation);
      this.syncs.recordReconciliation?.(mapping.id, verified.state);
      if (verified.blocked.length === 0) {
        this.syncs.recordVaultSync?.(mapping.id);
        this.syncs.recordCorrespondence?.(mapping.id, result.newRemoteSha);
      } else {
        this.syncs.clearCorrespondence?.(mapping.id);
      }
      result.blocked = verified.blocked;
      if (verified.blocked.length > 0) result.kind = "retry-pending";
    }
    return result;
  }

  /** The recorded last-sync SHA when present, else the true merge-base of the two
   *  tips; "" when there is no local history or no common ancestor at all.
   *  Mirror-mode note: a missing baseline IS the first sync — no merge-base
   *  fallback there, or the empty vault would read as "ours deleted everything"
   *  against base==theirs, and differing files would silently resolve as ours-only
   *  edits instead of surfacing as add/add conflicts. The fallback exists for the
   *  legacy no-mirror mode, where the clone's own history is the local side. */
  private async effectiveBase(base: string, c: GitClient, localSha: string, remoteRef: string): Promise<string> {
    if (base) return base;
    if (!localSha) return "";
    if (this.vaultMirror) return "";
    try {
      return await c.mergeBase(localSha, remoteRef);
    } catch {
      return "";
    }
  }

  private async mergeSides(
    mapping: FolderMapping,
    c: GitClient,
    dir: string,
    baseSha: string,
    localSha: string,
    remoteRef: string,
    remoteSha: string,
    status?: (m: string) => void,
    o?: { uncertain?: boolean; signal?: AbortSignal; reconciliation?: ReconciliationState; approvedDeletes?: Set<string>; pendingBlocked?: BlockedFile[] },
  ): Promise<{ applied: AppliedChange[]; conflicts: FileConflict[]; renames: Rename[]; fingerprints: Record<string, [number, number]>; blocked: BlockedFile[]; unchanged?: Set<string>; deleted?: Set<string>; preimages?: Map<string, string | undefined> }> {
    // S07 follow-through: a conflict the user explicitly resolved stays on record
    // (resolved:true + resolvedContent) as engine evidence. While the remote side
    // is byte-identical to the reviewed one, the file is an ours-only change
    // (base := theirs) and the local content publishes on THIS pass — including
    // later local edits, which are simply the newest local intent. A remote that
    // moved on does not match and takes the normal conflict path: the decision is
    // bound to the reviewed remote bytes, so a stale decision never wins silently.
    const resolvedEvidence = new Map<string, FileConflict>();
    for (const cf of this.conflicts?.getConflicts(mapping.id) ?? []) {
      if (cf.resolved === true && cf.resolvedContent !== undefined) resolvedEvidence.set(cf.path, cf);
    }
    // Steady-state shortcut (ALL directions, contract §8/E01): when the remote tip
    // equals the recorded baseline and a vault file's (mtime, size) pair matches the
    // snapshot recorded at the last completed pass (mtime predating it), ours ==
    // theirs == base is PROVEN — the per-file vault read AND both `git show`s are
    // skipped. mtime ALONE was not safe: a file restored from a backup (old mtime,
    // new content) was skipped as unchanged; the exact pair + mtime-ordering rule
    // closes that. Uncertainty (startup, watcher doubt, changed fingerprint,
    // pending work) disables the skip entirely — verify, never report false success.
    let remoteUnchanged = baseSha !== "" && remoteSha === baseSha;
    // A shared repository tip can advance because ANOTHER mapping changed.
    // Equal immutable subtree IDs prove this mapping's remote bytes are unchanged;
    // uncertain watcher evidence and pending operations still disable the shortcut.
    const scope = mapping.remotePath.replace(/^\/+|\/+$/g, "");
    if (!remoteUnchanged && baseSha && scope && checkRelPath(scope).ok) {
      const treeAt = async (ref: string): Promise<string | undefined> => {
        const result = await c.run(["rev-parse", "--verify", "--quiet", `${ref}:${scope}`]);
        return result.code === 0 && /^[0-9a-f]{40,64}$/i.test(result.stdout.trim()) ? result.stdout.trim() : undefined;
      };
      const oldTree = await treeAt(baseSha);
      const newTree = await treeAt(remoteSha);
      remoteUnchanged = oldTree !== undefined && oldTree === newTree;
    }
    const statAvailable = this.vaultMirror?.stat !== undefined;
    const steadyState = statAvailable;
    const remoteTree = !remoteUnchanged && o?.reconciliation
      ? await this.reconciliationTree(mapping, c, remoteSha) : undefined;
    const lastDone = this.syncs.lastCompletedAt?.(mapping.id) ?? 0;
    const prevSnap = !o?.uncertain ? (this.syncs.contentSnapshot?.(mapping.id) ?? {}) : {};
    const staleRels = new Set<string>();
    const fingerprints: Record<string, [number, number]> = {};
    const listedVaultNames = this.vaultMirror ? await this.vaultMirror.list(mapping.localFolder) : [];
    if (steadyState) {
      for (const rel of listedVaultNames) {
        const repoPath = vaultToRepoPath(mapping, rel);
        if (!this.inScope(mapping, repoPath) || !this.mirrorListable(repoPath)) continue;
        let fp: [number, number] | undefined;
        try {
          const st = await this.vaultMirror!.stat!(mapping.localFolder, rel);
          fp = st ? [st.mtime, st.size] : undefined;
        } catch {
          fp = undefined; // unreadable -> treat as fresh (safe direction)
        }
        if (fp) fingerprints[rel] = fp;
        const proof = o?.reconciliation?.proven[repoPath];
        const sameRemoteBlob = proof !== undefined && remoteTree?.get(repoPath) === proof.blob;
        const held = this.heldPaths(mapping.id)?.has(repoPath);
        const unresolved = this.conflicts?.getConflicts(mapping.id).some(cf => cf.path === repoPath);
        if ((remoteUnchanged || sameRemoteBlob) && !o?.uncertain && !held && !unresolved &&
            !o?.reconciliation?.decisions[repoPath] && isSnapshotStale(fp, prevSnap[rel], lastDone)) staleRels.add(rel);
      }
    }
    // E01 proven no-op: an EMPTY vault whose deletions are disabled (never populated)
    // against an UNCHANGED remote is idle BY CONSTRUCTION — every clone path would
    // resolve to ours = base == theirs (act-as-unchanged), so the per-file shows are
    // pure waste. (When deletions ARE enabled the empty-vault guard below still
    // refuses the pass — that protection runs first.)
    const vaultNamesEarly = new Set(listedVaultNames);
    if (
      remoteUnchanged &&
      this.vaultMirror &&
      vaultNamesEarly.size === 0 &&
      !(this.syncs.vaultPopulated?.(mapping.id) ?? false) &&
      Object.keys(o?.reconciliation?.proven ?? {}).length === 0
    ) {
      return { applied: [], conflicts: [], renames: [], fingerprints: {}, blocked: [] };
    }
    const isStale = (repoPath: string): boolean => {
      const rel = repoToVaultPath(mapping, repoPath);
      return rel !== null && staleRels.has(rel);
    };
    const allClonePaths = (await c.lsFiles()).filter((p) => this.inScope(mapping, p) && this.mirrorListable(p) && checkRelPath(p).ok);
    const clonePaths = allClonePaths.filter((p) => !isStale(p));
    // NAMES-ONLY vault scan: the pre-streaming version preloaded EVERY vault file's
    // content here, then held base+ours+theirs for the whole tree simultaneously —
    // a 900-file folder ran the process out of heap during a full pass. Content is
    // now read per bounded batch (see below) and released after each batch applies.
    const vaultNames = vaultNamesEarly;
    // Without a mirror the vault side is absent, so the changed-path diffs are the
    // merge universe (legacy clone↔remote semantics: ours = the clone's HEAD).
    const diffPaths = this.vaultMirror
      ? []
      : baseSha
        ? [
            ...(await c.changedPaths(`${baseSha}...${localSha}`)),
            ...(await c.changedPaths(`${baseSha}...${remoteRef}`)),
          ].filter((p) => this.inScope(mapping, p) && this.mirrorListable(p))
        : [];
    const allPaths = new Set<string>([...clonePaths, ...diffPaths,
      ...[...(remoteTree?.keys() ?? [])].filter(path => !isStale(path))]);
    if (this.vaultMirror) {
      // Vault-only paths (brand-new local files the clone has never seen) join the
      // merge universe too — names are cheap, content is read per batch.
      for (const rel of vaultNames) {
        const repoPath = vaultToRepoPath(mapping, rel);
        if (this.inScope(mapping, repoPath) && this.mirrorListable(repoPath) && !staleRels.has(rel)) allPaths.add(repoPath);
      }
    }

    // Legacy-state reconciliation (fail-safe, one-time per mapping): without the
    // vaultPopulated flag a vault-absent file is NEVER treated as a deletion, so a
    // genuinely deleted file would never leave the remote. When the vault folder
    // contains EVERY in-scope remote file, correspondence is proven and the flag can
    // be set; when it does not, keep deletions disabled and say why — never guess.
    if (!o?.reconciliation && this.vaultMirror && mapping.direction !== "pull-only" && !(this.syncs.vaultPopulated?.(mapping.id) ?? false)) {
      const missing = allClonePaths.filter((p) => {
        const rel = repoToVaultPath(mapping, p);
        return rel === null || !vaultNames.has(rel);
      });
      if (allClonePaths.length > 0 && missing.length === 0) {
        this.syncs.recordVaultSync?.(mapping.id);
      } else if (missing.length > 0) {
        status?.(`reconciliation: ${missing.length} remote file(s) not in the vault — deletions stay disabled for this mapping`);
      }
    }
    // A vault-absent in-scope file is a genuine user deletion ONLY once a sync has
    // established vault↔remote correspondence (vaultPopulated — set by a mirror-pull,
    // a completed first-sync push, or the coverage reconciliation above). Before that
    // the file is simply one the vault has not seen yet, and treating it as deleted
    // would wipe remote content. Pull-only mappings never push deletions.
    const deletable = mapping.direction !== "pull-only" && (o?.reconciliation
      ? Object.keys(o.reconciliation.proven).length > 0
      : (this.syncs.vaultPopulated?.(mapping.id) ?? false));
    // Empty-vault guard: a populated mapping whose vault folder went empty (rename,
    // move, typo) must refuse the pass rather than mirror-delete the entire remote
    // subtree for every teammate. Names-based — an empty/unreadable folder has no
    // in-scope entries to merge, and mirroring would mean mass deletion.
    if (this.vaultMirror && deletable && vaultNames.size === 0 && clonePaths.length > 0) {
      throw new Error(
        `vault folder "${mapping.localFolder}" is empty but the remote still has ${clonePaths.length} in-scope file(s) — refusing to sync (was the folder renamed, moved, or misconfigured?). Restore the folder or remove the mapping.`,
      );
    }

    status?.(`merging (${allPaths.size} files)`);

    // Bounded-batch streaming merge: read -> merge -> (auto-)resolve -> apply, one
    // batch at a time. Content for at most MERGE_BATCH paths is alive at once, so
    // memory scales with the batch size instead of the tree size. Per-batch
    // orderApplyOps keeps writes-before-deletes/parents-before-children inside the
    // batch (cross-batch path swaps were already near-impossible in the old
    // whole-tree apply and remain guarded by the applier's own ordering).
    const MERGE_BATCH = 32;
    const paths = [...allPaths];
    const appliedPaths: string[] = [];
    const deleted = new Set<string>();
    const surfacedConflicts: FileConflict[] = [];
    const blocked: BlockedFile[] = [...(o?.pendingBlocked ?? [])];
    const preimages = new Map<string, string | undefined>();
    const pendingByPath = new Map((this.syncs.pendingOps?.(mapping.id) ?? [])
      .filter(op => op.state !== "failed")
      .map(op => [vaultToRepoPath(mapping, op.path), op]));
    const renames: Rename[] = [];
    // Typed reads (S02): an ERROR result blocks the file for this pass with a
    // redacted reason — it must NEVER be treated as absence (which would plan a
    // deletion or push one). Only {kind:"absent"} is a true deletion on that side.
    let batchReads = new Map<string, ReadResult>();
    const readTyped = async (ref: string, path: string): Promise<string | undefined | null> => {
      const res = batchReads.get(`${ref}:${path}`) ?? await c.showTyped(ref, path);
      if (res.kind === "content") return res.content;
      if (res.kind === "absent") return undefined;
      blocked.push({ path, reason: res.error.message });
      return null; // blocked marker
    };
    for (let i = 0; i < paths.length; i += MERGE_BATCH) {
      const batch = paths.slice(i, i + MERGE_BATCH);
      o?.signal?.throwIfAborted();
      const requests: Array<{ ref: string; path: string }> = [];
      for (const path of batch) {
        if (o?.pendingBlocked?.some(b => b.path === path) || this.heldPaths(mapping.id)?.has(path)) continue;
        const pathBase = o?.reconciliation?.proven[path]?.ref ?? pendingByPath.get(path)?.baseRef ?? baseSha;
        if (pathBase) requests.push({ ref: pathBase, path });
        if (!this.vaultMirror && !(baseSha && localSha === baseSha)) requests.push({ ref: "HEAD", path });
        if (remoteSha !== pathBase || !pathBase) requests.push({ ref: remoteRef, path });
      }
      batchReads = requests.length > 1 ? await c.showManyTyped(requests) : new Map();
      const entries: FileVersions[] = [];
      for (const path of batch) {
        o?.signal?.throwIfAborted();
        if (o?.pendingBlocked?.some(b => b.path === path)) continue;
        if (this.heldPaths?.(mapping.id)?.has(path)) {
          blocked.push({ path, reason: "held for review" });
          continue;
        }
        const evidence = o?.reconciliation?.proven[path];
        // Preserve undefined so a deleted side is treated as a deletion (jj None), not an empty file.
        let base: string | undefined;
        const pathBase = evidence?.ref ?? pendingByPath.get(path)?.baseRef ?? baseSha;
        if (pathBase) {
          const b = await readTyped(pathBase, path);
          if (b === null) continue; // blocked — surfaced per-file, never a deletion
          base = b;
        }
        // Theirs (the remote side) is independent of ours, so compute it BEFORE the
        // ours branch: the "never received -> treat as a new add" path below drops
        // `base`, and `theirs` reuses `base` when the remote tip IS the baseline tree
        // (E01 idle cost: 600 → 0 shows). Computing it first keeps the real remote
        // content for that reuse.
        let theirs: string | undefined;
        if (remoteSha === pathBase && pathBase) {
          theirs = base;
        } else {
          const t = await readTyped(remoteRef, path);
          if (t === null) continue;
          theirs = t;
        }
        let ours: string | undefined;
        if (!this.vaultMirror) {
          // When the clone HEAD is exactly the baseline tree, ours == base by
          // construction — reuse instead of a second show (E01 idle cost).
          if (baseSha && localSha === baseSha) {
            ours = base;
          } else {
            const r = await readTyped("HEAD", path);
            if (r === null) continue;
            ours = r;
          }
        } else {
          const rel = repoToVaultPath(mapping, path);
          if (rel !== null && vaultNames.has(rel)) {
            // A LISTED file whose read FAILS skips only that file for this pass —
            // it must not read as a deletion (which would push one).
            try {
              ours = await this.vaultMirror!.read(mapping.localFolder, rel);
            } catch (err) {
              blocked.push({ path, reason: `vault file unreadable: ${String(err).slice(0, 160)}` });
              continue;
            }
          } else if (mapping.direction !== "pull-only" && (o?.approvedDeletes?.has(path) || (o?.reconciliation ? evidence !== undefined : deletable))) {
            ours = undefined; // vault had it (populated) and no longer does -> deletion
          } else if (mapping.direction !== "push-only") {
            // The vault never received this path and downloads are permitted, so it
            // is a NEW (or not-yet-taken) remote file: treat it as a pure add so the
            // merge applies it and mirrorPull lands it. The old `ours = base`
            // "act as unchanged" left a teammate's new file un-downloaded and flagged
            // it for review instead of syncing it. Deletion safety is intact — a file
            // the vault HAD and deleted carries per-path proof and takes the deletion
            // branch above — and push-only mappings (which never download) keep the
            // old act-as-unchanged behavior.
            base = undefined;
            ours = undefined;
          } else if (baseSha) {
            // push-only: never download; leave the remote-only file for review.
            ours = base;
          } else {
            ours = undefined;
          }
        }
        if (this.vaultMirror) {
          const rel = repoToVaultPath(mapping, path);
          preimages.set(path, rel !== null && vaultNames.has(rel) && ours !== undefined ? gitBlobId(ours) : undefined);
        }
        // A delete/modify race is not a clean deletion and must never resurrect
        // or discard content implicitly. Review binds a decision to this blob.
        if (this.vaultMirror && ours === undefined && evidence && theirs !== undefined &&
            gitBlobId(theirs, evidence.blob.length) !== evidence.blob && !o?.approvedDeletes?.has(path)) {
          blocked.push({ path, reason: "remote changed after the local file was deleted — reconcile explicitly" });
          continue;
        }
        if (o?.approvedDeletes?.has(path)) base = theirs;
        else {
          // Manual-resolution evidence (S07): an explicit ours/both winner against
          // the SAME remote bytes the decision was made on publishes instead of
          // re-conflicting (the local side is whatever the vault holds now).
          const marker = resolvedEvidence.get(path);
          if (marker && theirs !== undefined && ours !== undefined && marker.theirs === theirs) {
            base = theirs;
          }
        }
        // S06: binary content must never enter text concatenation — a NUL byte in
        // any side marks the file binary; blocked with a distinct reason.
        if ([base, ours, theirs].some((s) => s !== undefined && s.includes("\0"))) {
          blocked.push({ path, reason: "binary content excluded from text merge" });
          continue;
        }
        entries.push({ path, base, ours, theirs });
      }
      const resolved = await Promise.all(entries);

      // Recognize cross-device moves by content identity so a rename surfaces as a
      // move rather than a delete + add pair (per batch — a move whose two halves
      // land in different batches surfaces as delete + add, never as content loss).
      renames.push(
        ...detectRenames(
          Object.fromEntries(resolved.filter((r) => r.base !== undefined).map((r) => [r.path, r.base as string])),
          Object.fromEntries(resolved.filter((r) => r.theirs !== undefined).map((r) => [r.path, r.theirs as string])),
        ),
      );

      const { applied, conflicts } = applyMerge(resolved);

      // Recency inputs (Area 2): attach each side's last-modified time so the policy's
      // recency-wins rule can actually pick a winner. Vault side: the file's mtime
      // (mirror seam). Remote side: the last commit that touched the path — commit
      // metadata only, so blobless partial clones never lazy-fetch a blob for this.
      if (conflicts.length > 0 && this.policy?.recencyWins) {
        for (const cf of conflicts) {
          if (!cf.oursAbsent) {
            const vaultRel = repoToVaultPath(mapping, cf.path);
            if (vaultRel !== null) {
              try {
                cf.oursSavedAt = await this.vaultMirror?.mtime?.(mapping.localFolder, vaultRel);
              } catch {
                // stat unavailable -> leave undefined
              }
            }
          }
          try {
            const secs = await c.lastModifiedAt(remoteRef, cf.path);
            if (secs !== undefined) cf.theirsModifiedAt = secs * 1000;
          } catch {
            // log unavailable -> leave undefined
          }
        }
      }

      // S06 (contract §4): autoMerge means CLEAN three-way auto-merge, PLUS
      // auto-resolution of a genuine conflict when the engine is CONFIDENT —
      // recency-wins has a clear winner (the two saves differ by more than the
      // near-equal margin). A confident winner is applied as a clean change
      // (written to the working tree, pushed, mirrored) exactly like a clean
      // merge, so it converges on every client. Near-equal or missing
      // timestamps, or recencyWins off, are NOT confident: those conflicts are
      // RECORDED and SURFACED for an explicit human ours/theirs/both decision —
      // the engine never guesses which side is newer when it cannot tell.
      const batchAutoResolved: AppliedFile[] = [];
      const batchSurfaced: FileConflict[] = [];
      for (const cf of conflicts) {
        const auto = this.policy ? confidentAutoResolution(cf, this.policy) : undefined;
        if (auto) {
          batchAutoResolved.push({ path: cf.path, content: resolveConflict(cf, auto.choice) });
        } else {
          batchSurfaced.push(cf);
        }
      }
      // Best-effort recoverable content for deletes: the clone's current (theirs) content,
      // so a deletion is recorded in `.mugs-trash` before the working-tree removal.
      const priorByPath = new Map(resolved.map((e) => [e.path, e.theirs]));
      const toApply: Array<ApplyOp & { content?: string; priorContent?: string }> = [
        ...applied.map((a) => {
          const op: ApplyOp & { content?: string; priorContent?: string } = toWriteOp(a);
          if (op.kind === "delete") op.priorContent = priorByPath.get(a.path);
          return op;
        }),
        ...batchAutoResolved.map((a) => ({ path: a.path, kind: "write" as const, content: a.content })),
      ];

      // Safe applier ordering: writes before deletes, parents before children.
      await this.applyOrdered(dir, orderApplyOps(toApply), mapping.id, c);
      for (const op of toApply) if (op.kind === "delete") deleted.add(op.path);
      for (const a of applied) appliedPaths.push(a.path);
      for (const a of batchAutoResolved) appliedPaths.push(a.path);
      surfacedConflicts.push(...batchSurfaced);
      // Batch contents are unreachable from here — memory stays bounded.
    }
    return {
      applied: appliedPaths.map((path) => deleted.has(path) ? { path } : { path, content: "" }),
      deleted,
      conflicts: surfacedConflicts,
      renames,
      fingerprints,
      blocked,
      unchanged: new Set([...staleRels].map((rel) => vaultToRepoPath(mapping, rel))),
      preimages,
    };
  }

  /** Read failure is not absence. In particular, a failed delete verification
   *  cannot acknowledge a removed file just because its read was denied. */
  private async readVault(mapping: FolderMapping, rel: string): Promise<
    { kind: "content"; content: string } | { kind: "absent" } | { kind: "error" }
  > {
    try {
      if (this.vaultMirror!.exists && !await this.vaultMirror!.exists(mapping.localFolder, rel)) return { kind: "absent" };
      return { kind: "content", content: await this.vaultMirror!.read(mapping.localFolder, rel) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "absent" };
      return { kind: "error" };
    }
  }

  /** Pending records are evidence to replan, NEVER executable cached commands.
   * Current local edits enter the normal three-way merge against the original
   * immutable base. Invalid/legacy intent is quarantined without touching bytes. */
  private async recoverPendingOps(
    mapping: FolderMapping,
    c: GitClient,
    fingerprint: string,
    reconciliation?: ReconciliationState,
    signal?: AbortSignal,
  ): Promise<{ pending: PendingOperation[]; blocked: BlockedFile[] }> {
    const pending = this.syncs.pendingOps?.(mapping.id) ?? [];
    if (pending.length === 0 || !this.vaultMirror) return { pending, blocked: [] };
    const remaining: PendingOperation[] = [];
    const blocked: BlockedFile[] = [];
    for (const op of pending) {
      signal?.throwIfAborted();
      const path = vaultToRepoPath(mapping, op.path);
      const quarantine = (reason: string) => {
        remaining.push({ ...op, state: "failed", lastError: reason });
        blocked.push({ path, reason });
      };
      if (op.state === "failed" || !checkRelPath(op.path).ok || !checkRelPath(path).ok ||
          !this.inScope(mapping, path) || !this.mirrorListable(path) ||
          mapping.direction === "push-only" || op.fingerprint !== fingerprint ||
          !op.refSha || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(op.refSha) ||
          (op.kind !== "vault-write" && op.kind !== "vault-delete") ||
          (op.kind === "vault-write" && op.content === undefined) ||
          (op.preimage === undefined && op.preimageAbsent !== true) ||
          (op.baseRef !== undefined && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(op.baseRef))) {
        quarantine("pending operation requires review: missing or incompatible recovery provenance");
        continue;
      }
      if (this.heldPaths?.(mapping.id)?.has(path)) {
        remaining.push(op);
        blocked.push({ path, reason: "held for review" });
        continue;
      }
      const current = await this.readVault(mapping, op.path);
      if (current.kind === "error") {
        remaining.push({ ...op, attempts: op.attempts + 1, lastError: "vault file could not be read for recovery" });
        blocked.push({ path, reason: "vault file could not be read for recovery" });
        continue;
      }
      if (op.kind === "vault-delete" && current.kind === "absent") continue;
      if (op.kind === "vault-write" && current.kind === "content" && current.content === op.content) {
        // Advance only a verified remote preimage, not unpublished merged bytes.
        const published = await c.showTyped(op.refSha, path);
        if (published.kind === "content" && published.content === current.content && reconciliation) {
          reconciliation.proven[path] = { ref: op.refSha, blob: gitBlobId(current.content) };
        }
      } else {
        remaining.push(op);
      }
    }
    this.syncs.recordPendingOps?.(mapping.id, remaining);
    return { pending: remaining, blocked };
  }

  /** S04: commit eligibility — STAGED-ONLY and SCOPED. Runs
   *  `git diff --cached --name-only -z -- <paths>` and requires a non-empty result,
   *  so pre-existing index entries outside this mapping's pathspec can neither enter
   *  the commit nor trigger an empty one. Full porcelain is discovery-only. */
  private async hasScopedStagedChanges(c: GitClient, paths: string[]): Promise<boolean> {
    if (paths.length === 0) return false;
    const CHUNK = 500;
    for (let i = 0; i < paths.length; i += CHUNK) {
      const scope = paths.slice(i, i + CHUNK);
      const r = await c.run(["-c", "core.quotePath=false", "diff", "--cached", "--name-only", "-z", "--", ...scope]);
      if (r.code !== 0) return false; // cannot prove eligibility -> no commit (safe)
      if (r.stdout.split("\u0000").some((s) => s.length > 0)) return true;
    }
    return false;
  }

  /** Stage adds AND merge-driven removals for exactly this mapping's paths.
   *  `add -A -- <paths>` never errors on a path the merge deleted from the tree. */
  private async stageScoped(c: GitClient, paths: string[]): Promise<void> {
    const CHUNK = 500;
    for (let i = 0; i < paths.length; i += CHUNK) {
      await c.run(["-c", "core.autocrlf=false", "add", "-A", "--", ...paths.slice(i, i + CHUNK)]);
    }
  }

  /**
   * S04 scoped commit: build the commit from a TEMPORARY index seeded with ONLY this
   * mapping's staged entries, so unrelated index state in a shared clone (another
   * mapping's in-flight staging, a user's manual add) can never enter the commit.
   * The shared index itself is left untouched. Returns false when the scoped tree
   * equals HEAD (nothing to commit) — the caller then falls back to an unpushed-only
   * push. Never creates an empty commit.
   */
  private async scopedCommit(
    c: GitClient,
    dir: string,
    branch: string,
    paths: string[],
    message: string,
    author?: Author,
    committer?: Author,
  ): Promise<boolean> {
    if (!(await this.hasScopedStagedChanges(c, paths))) return false;
    const tmpIndex = `${dir}/.git/mugs-scoped-index`;
    const ix = { env: { GIT_INDEX_FILE: tmpIndex } } as const;
    const a = author ?? committer ?? FALLBACK_IDENTITY;
    const cm = committer ?? author ?? FALLBACK_IDENTITY;
    const identEnv = {
      env: {
        GIT_INDEX_FILE: tmpIndex,
        GIT_AUTHOR_NAME: a.name,
        GIT_AUTHOR_EMAIL: a.email,
        GIT_COMMITTER_NAME: cm.name,
        GIT_COMMITTER_EMAIL: cm.email,
      },
    } as const;
    // 1) Seed the temp index from HEAD.
    if ((await c.run(["read-tree", "HEAD"], ix)).code !== 0) return false;
    // 2) Copy THIS mapping's staged entries from the shared index (mode/sha/stage).
    const CHUNK = 500;
    const listed: string[] = [];
    for (let i = 0; i < paths.length; i += CHUNK) {
      const scope = paths.slice(i, i + CHUNK);
      const r = await c.run(["-c", "core.quotePath=false", "ls-files", "-s", "-z", "--", ...scope]);
      if (r.code !== 0) return false;
      for (const rec of r.stdout.split("\u0000").filter((s) => s.length > 0)) {
        const sp = rec.indexOf(" ");
        const tab = rec.indexOf("\t");
        if (sp < 0 || tab < 0) continue;
        const mode = rec.slice(0, sp);
        const rest = rec.slice(sp + 1);
        const sha = rest.slice(0, rest.indexOf(" "));
        const path = rec.slice(tab + 1);
        if (!mode || !sha || !path) continue;
        listed.push(path);
        if ((await c.run(["update-index", "--add", "--cacheinfo", `${mode},${sha},${path}`], ix)).code !== 0) return false;
      }
    }
    // 3) Staged DELETIONS (a path absent from the shared index) are removed from the
    //    temp index so the commit records the removal.
    const deletions = paths.filter((p) => !listed.includes(p));
    for (const p of deletions) {
      await c.run(["update-index", "--force-remove", "--", p], ix);
    }
    // 4) Write the scoped tree; skip the commit when it equals HEAD (empty change).
    const wt = await c.run(["write-tree"], ix);
    if (wt.code !== 0) return false;
    const tree = wt.stdout.trim();
    const headTree = await c.run(["rev-parse", "HEAD^{tree}"]);
    if (headTree.code === 0 && headTree.stdout.trim() === tree) return false;
    // 5) commit-tree + move the branch. The shared index/worktree stay as they were.
    const ct = await c.run(["commit-tree", tree, "-p", "HEAD", "-m", message], identEnv);
    if (ct.code !== 0) return false;
    const commitSha = ct.stdout.trim();
    const ref = branch === "HEAD" ? "HEAD" : `refs/heads/${branch}`;
    const ur = await c.run(["update-ref", ref, commitSha, "HEAD"].slice(0, ref === "HEAD" ? 3 : 4), identEnv);
    if (ur.code !== 0) return false;
    return true;
  }

  /** Pull the clone's current in-scope content into the vault folder: writes for
   *  every in-scope clone file (skipping no-ops the vault already has), deletions
   *  only for paths git says the remote side removed since the last sync — never
   *  for vault files the remote simply has never seen. Writes AND deletes are
   *  editor-protected: a path open with unsaved changes is DEFERRED into a durable
   *  pendingOp (returned to the caller for persistence) instead of silently
   *  skipped — correspondence never advances past unapplied work (S01). STREAMING:
   *  plan ops are name-only; clone content is read one file at a time in the apply
   *  loop, so memory stays flat on huge trees. Returns the deferred pendingOps. */
  private async mirrorPull(
    mapping: FolderMapping,
    dir: string,
    c: GitClient,
    baseSha: string,
    /** The remote tip SHA this pass fetched. Deferred ops record it as refSha —
     *  recoverPendingOps requires the bare-SHA form, so this must never be a ref name. */
    remoteSha: string,
    status?: (m: string) => void,
    signal?: AbortSignal,
    blockedPaths: Set<string> = new Set(),
    unchangedPaths: ReadonlySet<string> = new Set(),
    mergedDeletes: ReadonlySet<string> = new Set(),
    mergedWrites: ReadonlySet<string> = new Set(),
    preimages: ReadonlyMap<string, string | undefined> = new Map(),
    fingerprint = "",
    reconciliation?: ReconciliationState,
  ): Promise<PendingOperation[]> {
    if (!this.vaultMirror) return [];
    const passOpId = Date.now().toString(36);
    const deferred: PendingOperation[] = [];
    const defer = (path: string, kind: "vault-write" | "vault-delete", content?: string, reason?: string): void => {
      const repoPath = vaultToRepoPath(mapping, path);
      const preimage = preimages.get(repoPath);
      deferred.push({
        opId: `${mapping.id}:${passOpId}:${kind}:${path}`,
        kind, path, ...(content === undefined ? {} : { content }),
        fingerprint, refSha: remoteSha,
        baseRef: reconciliation?.proven[repoPath]?.ref ?? (baseSha || undefined),
        ...(preimage === undefined ? { preimageAbsent: true } : { preimage }),
        state: kind === "vault-write" && content === undefined ? "failed" : "pending",
        createdAt: Date.now(), attempts: reason ? 1 : 0,
        ...(reason ? { lastError: reason } : {}),
      });
    };
    // Names only — contents are read per op below. §9: every path from the index
    // listing passes checkRelPath before use; rejected paths are blocked, never
    // sanitized.
    const clonePaths = (await c.lsFiles()).filter((p) => this.inScope(mapping, p) && this.mirrorListable(p) && checkRelPath(p).ok);
    const historicalDeletes = baseSha
      ? (await c.deletedPaths(`${baseSha}..${remoteSha}`)).filter((p) => this.inScope(mapping, p) && this.mirrorListable(p) && checkRelPath(p).ok)
      : [];
    const deletedRepoPaths = [...new Set([...historicalDeletes, ...mergedDeletes])];
    // Reuse the pure pull planner for ordering + scoping; placeholder contents are
    // replaced with the real (lazily read) clone content in the apply loop below.
    const plan = planMirrorPull({
      mapping,
      cloneFiles: clonePaths.map((p) => ({ path: p, content: "" })),
      deletedRepoPaths,
    });
    status?.(baseSha === "" ? `first sync: populating vault (${clonePaths.length} files)` : `updating vault (${plan.ops.length} changes)`);

    for (const op of plan.ops) {
      if (signal?.aborted) throw new Error("sync cancelled");
      const repoPath = vaultToRepoPath(mapping, op.path);
      // The index still names merge-deleted files until staging. Never fall back
      // to their old remote blob and recreate them in the vault before publishing.
      if (op.kind === "write" && mergedDeletes.has(repoPath)) continue;
      if (op.kind === "write" && unchangedPaths.has(repoPath)) continue;
      // The resolved merge, not historical remote topology, owns this path.
      // A remote delete/local modify winner is already present in the vault
      // and must not be deleted just because reset removed it from the index.
      if (op.kind === "delete" && mergedWrites.has(repoPath)) continue;
      if (blockedPaths.has(repoPath) || this.heldPaths?.(mapping.id)?.has(repoPath)) {
        // Advisory exclusions contain no executable payload. In particular,
        // never manufacture a contentless pending write for a held/binary file.
        continue;
      }
      const current = await this.readVault(mapping, op.path);
      const observed = current.kind === "content" ? gitBlobId(current.content) : undefined;
      const vaultPath = vaultRootPath(mapping.localFolder, op.path);
      if (op.kind === "delete") {
        if (current.kind === "absent") continue;
        if (current.kind === "error" || observed !== preimages.get(repoPath)) {
          defer(op.path, "vault-delete", undefined, "vault deletion preimage could not be verified; replan");
          continue;
        }
        if (this.editorOpen && !this.editorOpen.isWriteSafe(vaultPath)) {
          defer(op.path, "vault-delete");
          continue;
        }
        signal?.throwIfAborted();
        if (this.heldPaths?.(mapping.id)?.has(repoPath)) continue;
        // REPO-relative key — the canonical trash namespace shared with clone-side
        // deletes (applyOrdered), reconciliation deletes, and the conflict resolver.
        // A vault-root-relative key here would collide with a DIFFERENT file's record
        // whenever a repo folder shares the mapping's localFolder name.
        this.trash?.trash(mapping.id, repoPath, current.content);
        try {
          await this.vaultMirror.remove(mapping.localFolder, op.path);
          if ((await this.readVault(mapping, op.path)).kind !== "absent") {
            defer(op.path, "vault-delete", undefined, "vault deletion was not verified");
          }
        } catch {
          defer(op.path, "vault-delete", undefined, "vault deletion failed; replan");
        }
        continue;
      }
      // Prefer the working-tree content (it carries uncommitted merged results);
      // fall back to the committed tip for files not yet materialized on disk —
      // e.g. fetched-since-last-checkout files (a mixed reset never writes them).
      let content = mergedWrites.has(repoPath) ? await this.readCloneFile(dir, repoPath) : undefined;
      if (content === undefined) {
        // S02 typed read: an ERROR blocks the file (per-file blocked outcome) —
        // it must never read as absence (which would skip the write and strand
        // the vault stale while correspondence advanced).
        const res = await c.showTyped(remoteSha, repoPath);
        if (res.kind === "content") {
          // A fallback must prove the actual merged working-tree bytes, not
          // silently substitute remote bytes for a different local merge.
          if (mergedWrites.has(repoPath) && !await this.verifyCloneWrite(c, `${dir}/${repoPath}`, res.content)) {
            defer(op.path, "vault-write", undefined, "merged clone content could not be verified");
            continue;
          }
          content = res.content;
        }
        else if (res.kind === "error") {
          defer(op.path, "vault-write", undefined, res.error.message);
          continue;
        } else continue; // genuinely absent at the ref — nothing to write
      }
      if (content === undefined) {
        defer(op.path, "vault-write", undefined, "merged clone content could not be verified");
        continue;
      }
      if (current.kind === "content" && current.content === content) continue;
      if (current.kind === "error" || observed !== preimages.get(repoPath)) {
        defer(op.path, "vault-write", content, "vault write preimage changed or could not be read; replan");
        continue;
      }
      // S01: never clobber a file that is open with unsaved changes (Area 5) —
      // the write defers into a durable pendingOp and is retried/verified next pass.
      if (this.editorOpen && !this.editorOpen.isWriteSafe(vaultPath)) {
        defer(op.path, "vault-write", content);
        continue;
      }
      signal?.throwIfAborted();
      if (this.heldPaths?.(mapping.id)?.has(repoPath)) continue;
      // REPO-relative key (see the delete branch above): an overwritten vault file's
      // prior content stays recoverable under the same key the rest of the engine uses.
      if (current.kind === "content") this.trash?.trash(mapping.id, repoPath, current.content);
      try {
        await this.vaultMirror.write(mapping.localFolder, op.path, content);
        const after = await this.readVault(mapping, op.path);
        if (after.kind !== "content" || after.content !== content) {
          defer(op.path, "vault-write", content, "vault write was not verified");
        }
      } catch {
        defer(op.path, "vault-write", content, "vault write failed; replan");
      }
    }
    // The vault folder now mirrors the clone's in-scope content — from here on, a
    // vault-absent in-scope file is a real deletion (see mergeSides' `deletable`).
    // With deferred work the claim is only partial: the caller persists pendingOps
    // and leaves correspondence at its previous proven point.
    if (!this.syncs.recordReconciliation && deferred.length === 0) this.syncs.recordVaultSync?.(mapping.id);
    return deferred;
  }


  /** Read a clone working-tree file (undefined when absent or unreadable). */
  private async readCloneFile(dir: string, repoPath: string): Promise<string | undefined> {
    try {
      return await this.workingTree?.readFile?.(`${dir}/${repoPath}`);
    } catch {
      return undefined;
    }
  }

  /** Verify a clone write landed byte-exactly: prefer the read seam; fall back to
   *  `git hash-object` compared against the expected blob id (covers files the read
   *  seam cannot see). */
  private async verifyCloneWrite(c: GitClient, absPath: string, content: string): Promise<boolean> {
    const observed = await this.workingTree?.readFile?.(absPath);
    if (observed !== undefined) return observed === content;
    const hashed = await c.run(["hash-object", "--no-filters", "--", absPath]);
    const blob = hashed.stdout.trim();
    return hashed.code === 0 && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(blob) && gitBlobId(content, blob.length) === blob;
  }

  /**
   * Apply ordered write/delete operations to the CLONE working tree (ordered by
   * orderApplyOps: writes before deletes, parents before children). Deletes record the
   * prior content in `.mugs-trash` (repo-relative key) before removal so a sync-driven
   * deletion is recoverable. Clone space only — the vault-side editor-open guard lives
   * in mirrorPull.
   */
  private async applyOrdered(dir: string, ops: Array<ApplyOp & { content?: string; priorContent?: string }>, mappingId: string, c: GitClient): Promise<void> {
    for (const op of ops) {
      const absPath = `${dir}/${op.path}`;
      if (op.kind === "delete") {
        // Record the file's prior content before removing it so a sync-driven deletion is
        // recoverable via `.mugs-trash` (Area 3). Runs synchronously ahead of deleteFile.
        this.trash?.trash(mappingId, op.path, op.priorContent);
        await this.workingTree?.deleteFile?.(absPath);
        if (this.vaultMirror && this.workingTree?.readFile && await this.workingTree.readFile(absPath) !== undefined) {
          throw new Error("clone deletion could not be verified");
        }
        continue;
      }
      // NOTE: no editor-open guard here — these are CLONE working-tree writes
      // (staging material), not vault writes; the vault-side guard lives in
      // mirrorPull where paths are in vault space. The old repo-space check never
      // matched and was dead.
      await this.workingTree?.writeFile(absPath, op.content ?? "");
      if (this.vaultMirror && this.workingTree?.readFile && !await this.verifyCloneWrite(c, absPath, op.content ?? "")) {
        throw new Error("clone write could not be verified");
      }
    }
  }
}

/** True when `path` is inside the vault `.trash/` folder (a top-level dotfolder). */
function isTrashPath(path: string): boolean {
  return path === ".trash" || path.startsWith(".trash/");
}

/** Map an applied change to a write/delete op for the applier ordering. */
function toWriteOp(a: AppliedChange): ApplyOp & { content?: string } {
  return "content" in a ? { path: a.path, kind: "write", content: a.content } : { path: a.path, kind: "delete" };
}

/** Join a mapping's vault folder with a folder-relative path into a vault-root-relative
 *  path ("."/"" folder = the vault root). Used for editor-open checks (trash records
 *  use REPO-relative keys instead). */
function vaultRootPath(localFolder: string, rel: string): string {
  const folder = localFolder === "." ? "" : localFolder.replace(/\/+$/, "");
  return folder ? `${folder}/${rel}` : rel;
}
