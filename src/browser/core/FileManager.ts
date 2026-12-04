import { editor } from 'monaco-editor';
import type { ContextBridgeAPI } from '../interfaces/Bridge';
import type {
  AssistantViewState,
  SessionPayload,
  SessionRestoreEnvelope,
  SessionTab,
} from '../interfaces/Session';
import type { EditorDispatcher } from '../events/EditorDispatcher';
import { openPromptExternal } from '../react/contexts/PromptsContext';
import { debounce } from '../util';
import { t } from '../i18n';
import { sonnerToast } from '../notify';
import { cloudMessageKey } from '../cloudLabels';
import {
  isRemotePath,
  remoteDocumentPath,
  type RemoteDocument,
  type CloudWriteError,
  type CloudProviderId,
  type DriveItem,
} from '../../app/interfaces/Cloud';

export interface TabInfo {
  remoteRecovery?: {
    status: 'waiting' | 'checking' | 'blocked';
    error?: CloudWriteError;
  };
  path: string;
  name: string;
  /**
   * True when the tab's Monaco model has unsaved changes (current
   * alternative-version-id differs from the baseline captured at
   * load/save time). Flips back to false when the user undoes back
   * to baseline, and after a successful save. Always false for
   * `kind: 'diff'` tabs (no editable model).
   */
  dirty: boolean;
  /**
   * Discriminator. `'file'` (default, omitted in older snapshots) is
   * a real editable file or an untitled buffer. `'diff'` is the
   * read-only popped-out diff view from an assistant tool
   * confirmation — no backing model, no save semantics, not persisted
   * to the session file.
   */
  kind?: 'file' | 'diff';
  remote?: Omit<RemoteDocument, 'content'>;
  remoteSave?: RemoteSaveStatus;
}

export interface RemoteSaveStatus {
  phase: 'saving' | 'saved' | 'conflict' | 'failed' | 'unconfirmed';
  error?: CloudWriteError;
}
interface RemoteSaveSnapshot {
  epoch?: string;
  sequence?: number;
  document: RemoteDocument;
  content: string;
  version: number;
  operationId: string;
  model: editor.ITextModel;
}
interface RemoteFileOperations {
  discard?(
    document: Omit<RemoteDocument, 'content'>,
    operationIds: string[],
  ): Promise<void>;
  acknowledge?(operationId: string): void;
  canCheck?(document: Omit<RemoteDocument, 'content'>): boolean;
  check?(document: Omit<RemoteDocument, 'content'>): Promise<RemoteDocument>;
  canEdit(document: Omit<RemoteDocument, 'content'>): boolean;
  save(snapshot: RemoteSaveSnapshot): Promise<RemoteDocument>;
  reconcile(snapshot: RemoteSaveSnapshot): Promise<RemoteDocument>;
}

/**
 * Read-only side-by-side payload behind a `kind: 'diff'` tab. The
 * pop-out button on `<InlineDiffPreview>` writes one of these into
 * `FileManager.diffTabs` and creates a matching TabInfo; the editor
 * pane then renders a full Monaco diff editor on top of the regular
 * editor surface when the diff tab is active.
 */
export interface DiffTabPayload {
  /** Original (left / "before") content. */
  original: string;
  /** Modified (right / "after") content. */
  modified: string;
  /** Monaco language id; defaults to 'markdown' when omitted. */
  language?: string;
  /** Source file path the diff refers to. Optional — display only. */
  sourcePath?: string;
}

export interface FileSaveResult {
  requestId: string;
  ok: boolean;
  path?: string;
  cancelled?: boolean;
  error?: string;
}

interface PendingSave {
  path: string;
  model: editor.ITextModel;
  content: string;
  version: number;
  promise: Promise<boolean>;
  resolve: (ok: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface FilesSnapshot {
  tabs: TabInfo[];
  activeFile: string | null;
}

/**
 * Handle editor files, models and tabs.
 *
 * The DOM-mutation surface that previously lived here (creating <li> tab
 * elements, drag listeners, classList toggles for active state) has moved
 * to <TabBar> + <Navbar> + <Sidebar> in the React tree. FileManager keeps
 * the file/model/baseline data and exposes an observable surface:
 *
 *   - tabs:        Map<path, { path, name }> (insertion-ordered)
 *   - activeFile:  current active path or null
 *   - getSnapshot: stable snapshot for useSyncExternalStore
 *   - on:          subscribe to change events
 *
 * React contexts (FilesContext) subscribe via on('change', listener) and
 * read getSnapshot() for the latest tabs + activeFile.
 */
export class FileManager {
  /** The current active file */
  public activeFile: string | null = null;

  /**
   * The most recently active *editable* (non-diff, non-untitled) tab
   * path. Diff tabs cover the Monaco surface with a read-only overlay
   * but don't swap the underlying model — Monaco is still pointing at
   * whichever file tab was active before. Callsites that need to
   * operate on the editor's current backing file (selection-based
   * tools, save IPC, dirname lookups, the `mked://` link provider)
   * read this via `getActiveEditablePath()` instead of `activeFile`,
   * so they don't accidentally route a `diff://...` id into the file
   * system. `null` while only diff/untitled tabs have ever been
   * active in this session.
   */
  private lastEditableFile: string | null = null;

  private static nextSaveRequest = 1;
  private pendingSaves = new Map<string, PendingSave>();
  private modelSaves = new Map<editor.ITextModel, PendingSave>();
  private remoteOperations: RemoteFileOperations | null = null;
  private remoteDiscards = new Set<string>();
  private remoteWrites = new Map<string, Promise<boolean>>();
  private remoteUnconfirmed = new Map<string, RemoteSaveSnapshot>();
  private remoteSaveSnapshots = new Map<string, RemoteSaveSnapshot>();
  private remoteChecks = new Map<string, Promise<boolean>>();
  private cloudAcknowledgements = new Set<string>();
  private readonly recoveryEpoch = `recovery-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  private editSequences = new Map<string, number>();
  private remoteCheckpointTimer?: ReturnType<typeof setTimeout>;
  private checkpointAcknowledgements = false;
  private checkpointInFlight = false;
  private checkpointQueued = false;
  private sessionClearToken?: string;
  private resumeAfterClear = false;
  public onSessionCleared(token: string): void {
    this.sessionClearToken = token;
    this.resumeAfterClear = false;
    this.checkpointQueued = false;
    if (this.remoteCheckpointTimer) clearTimeout(this.remoteCheckpointTimer);
    this.remoteCheckpointTimer = undefined;
  }
  private finalCheckpoints: {
    id?: string;
    copy?: import('../../app/interfaces/Session').SessionRecoveryCopy;
  }[] = [];

  public setCheckpointAcknowledgements(enabled: boolean): void {
    this.checkpointAcknowledgements = enabled;
  }

  public onSessionCheckpointSaved(): void {
    this.checkpointInFlight = false;
    if (this.finalCheckpoints.length || this.checkpointQueued)
      this.sendSessionCheckpoint();
  }

  public flushSessionCheckpoint(
    id?: string,
    copy?: import('../../app/interfaces/Session').SessionRecoveryCopy,
  ): void {
    this.finalCheckpoints.push({ id, copy });
    this.sendSessionCheckpoint();
  }

  private sendSessionCheckpoint(): void {
    if (this.checkpointAcknowledgements && this.checkpointInFlight) {
      this.checkpointQueued = true;
      return;
    }
    const final = this.finalCheckpoints.shift();
    this.checkpointQueued = false;
    this.checkpointInFlight = this.checkpointAcknowledgements;
    this.bridge.send('to:session:save', {
      ...this.serializeSession(),
      ...(final?.id ? { flushId: final.id } : {}),
      ...(final?.copy ? { failureCopy: final.copy } : {}),
    });
  }
  private remoteMoveUnconfirmed = new Set<string>();
  private restoredMoveMarkers = new Set<string>();
  private static nextRemoteOperation = 1;

  /** Flag to determine whether the content has changed */
  public contentHasChanged = false;

  /** Map of open file models */
  public models: Map<string, editor.ITextModel> = new Map();

  /** Map of original contents (used for unsaved-change detection) */
  public originals: Map<string, string> = new Map();

  /** Insertion-ordered map of tab metadata. */
  public tabs: Map<string, TabInfo> = new Map();

  /**
   * Diff-tab payloads keyed by tab id. Holds the original/modified
   * content + language for tabs whose `kind === 'diff'` so the
   * editor pane can render the read-only Monaco diff editor. Kept
   * separate from `models` because diff tabs have no editable
   * ITextModel — the diff editor creates throwaway models from these
   * strings on activate.
   */
  public diffTabs: Map<string, DiffTabPayload> = new Map();

  /** Per-tab Monaco view state. */
  private viewStates: Map<string, editor.ICodeEditorViewState> = new Map();

  /**
   * Per-tab baseline alternative-version-id. Stored at load/save time;
   * dirty state is (current alt-version !== baseline). Monaco resets
   * the alt-version when the user undoes back to the saved revision,
   * so comparing IDs is correct even after redo chains.
   */
  private baselineVersions: Map<string, number> = new Map();

  /**
   * Per-tab `onDidChangeContent` disposables. Listener compares the
   * model's current alt-version against the stored baseline and emits
   * a change event only when the dirty flag actually flips.
   */
  private modelListeners: Map<string, { dispose: () => void }> = new Map();

  /** Per-tab dirty flag, surfaced via the snapshot. */
  private dirtyByPath: Map<string, boolean> = new Map();

  /** counter for untitled files */
  public untitledCounter = 1;

  /** Flag to indicate that a file is being opened */
  public openingFile = false;

  /** Is the app log */
  private isLogFile: boolean = false;

  /** Stable snapshot used by FilesContext (rebuilt only on emitChange). */
  private snapshot: FilesSnapshot = { tabs: [], activeFile: null };

  /** Active listeners for the 'change' event. */
  private listeners = new Set<() => void>();

  /**
   * Set once `restoreSession` has run for this manager instance. Guards
   * against double-replay if `from:session:restore` ever fires twice
   * (e.g. window reload + cached IPC).
   */
  private restored = false;

  /**
   * True while `restoreSession` is replaying tabs. Suppresses the
   * debounced save trigger so a freshly-restored session doesn't
   * immediately persist itself (each replayed tab event would call
   * scheduleSessionSave otherwise).
   */
  private restoring = false;

  /**
   * Debounced trigger that serialises the current state and ships it
   * to main via `to:session:save`. Built lazily on first call so test
   * environments without `window.setTimeout` can still construct a
   * FileManager.
   */
  private debouncedSessionSave: (() => void) | null = null;

  /**
   * Optional callback that returns the currently-open workspace folder
   * path (or null). Injected by the composition root so
   * `serializeSession()` can include `workspaceRoot` without
   * FileManager having to know about FileTreeManager directly.
   */
  private workspaceRootGetter: (() => string | null) | null = null;

  /**
   * Optional callback that returns the current AI Assistant right-
   * sidebar view state (open + size). Injected by the composition root
   * so `serializeSession()` can include the `assistant` block without
   * FileManager taking a direct dependency on UIStateContext.
   * Returns `null` to opt out (FileManager omits the block in that
   * case, mirroring v1 payloads).
   */
  private assistantStateGetter: (() => AssistantViewState | null) | null = null;

  /**
   * Optional callback returning whether the user has session restore
   * enabled in their settings. Injected by the composition root so
   * `scheduleSessionSave()` and `restoreSession()` can short-circuit
   * without FileManager taking a direct dependency on SettingsProvider.
   * Defaults to "enabled" when no getter is set (first-launch ordering
   * has the bridge plumbing land before settings are pushed; failing
   * open is safer than silently dropping the very first save).
   */
  private sessionEnabledGetter: (() => boolean) | null = null;

  /**
   * When true, `scheduleSessionSave()` short-circuits. Set by the
   * composition root in web mode before `seedUntitled` so the seed's
   * debounced save can't fire ahead of `WebFileBridge.bootstrap()` and
   * overwrite the persisted session with the seeded-untitled-only
   * state. Cleared at the top of `restoreSession()` (success, null
   * session, or disabled — every path), so the very next user-driven
   * change kicks off normal persistence.
   */
  private sessionSaveSuspended = false;

  /**
   * Create a new file manager instance.
   *
   * @param bridge - the execution bridge
   * @param mkeditor - the editor instance
   * @param dispatcher - the event dispatcher
   */
  constructor(
    private bridge: ContextBridgeAPI,
    private mkeditor: editor.IStandaloneCodeEditor,
    private dispatcher: EditorDispatcher,
  ) {}

  // ---------------------------------------------------------------------
  // Observable surface (consumed by FilesContext)
  // ---------------------------------------------------------------------

  /**
   * Subscribe to change events. Fires on add/close/activate/rename/reorder.
   * Returns an unsubscribe function.
   */
  public on(event: 'change', listener: () => void): () => void {
    if (event !== 'change') {
      throw new Error(`FileManager.on: unsupported event "${event}"`);
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Stable snapshot of {tabs, activeFile}. Reference is preserved between
   * emits, so useSyncExternalStore consumers can `===` compare safely.
   */
  public getSnapshot(): FilesSnapshot {
    return this.snapshot;
  }

  /**
   * Resolve the path of the file currently visible in Monaco — the
   * "editable" file underneath whatever overlay (diff tab) may be
   * showing. Used by everything that needs a real filesystem path:
   * the AI tool catalog's selection-based tools, write previews,
   * `AssistantContextSource.getSelection`, `MkedLinkProvider`,
   * and any code about to send `to:file:save` with a path.
   *
   * Returns:
   *   - the active tab path when it backs a local file (not remote/untitled)
   *   - the most recent editable tab path when the active tab is a
   *     diff tab (Monaco's model is still pointing there)
   *   - `null` for a remote/untitled tab, or when no local editable tab
   *     has ever been active
   */
  public getActiveEditablePath(): string | null {
    const active = this.activeFile;
    if (active) {
      const tab = this.tabs.get(active);
      const kind = tab?.kind ?? 'file';
      if (kind === 'file') {
        return active.startsWith('untitled-') || isRemotePath(active)
          ? null
          : active;
      }
    }
    if (
      this.lastEditableFile &&
      this.tabs.has(this.lastEditableFile) &&
      !isRemotePath(this.lastEditableFile) &&
      (this.tabs.get(this.lastEditableFile)?.kind ?? 'file') === 'file'
    ) {
      return this.lastEditableFile;
    }
    return null;
  }

  /** Includes remote identities; never pass this value to local filesystem APIs. */
  public getActiveDocumentPath(): string | null {
    const activeModel = this.mkeditor.getModel();
    for (const [path, model] of this.models) {
      if (model === activeModel) return path;
    }
    return null;
  }

  /** Rebuild the snapshot and notify all subscribed listeners. */
  private emitChange() {
    this.snapshot = {
      tabs: Array.from(this.tabs.values()).map((info) => ({
        ...info,
        dirty:
          (this.dirtyByPath.get(info.path) ?? false) ||
          info.remoteSave?.phase === 'saving' ||
          info.remoteSave?.phase === 'unconfirmed',
      })),
      activeFile: this.activeFile,
    };
    // Window-close protection must include inactive dirty tabs as well.
    this.bridge.send('to:editor:state', this.hasDirtyTabs());
    this.listeners.forEach((l) => l());
  }

  private hasDirtyTabs(): boolean {
    return this.snapshot.tabs.some(
      (tab) => tab.dirty && !tab.name.endsWith('.log'),
    );
  }

  /** Named local tabs reopen from disk even after a successful checkpoint. */
  public hasUncheckpointedEdits(checkpointWritten: boolean): boolean {
    return this.snapshot.tabs.some(
      (tab) =>
        tab.dirty &&
        (!checkpointWritten ||
          (!tab.path.startsWith('untitled-') && !isRemotePath(tab.path))),
    );
  }

  /**
   * Start tracking dirty state for `path` against `model`. Captures the
   * model's current alternative-version-id as the baseline and attaches
   * a content listener that flips `dirtyByPath[path]` whenever the
   * current alt-version diverges from (or returns to) the baseline.
   *
   * Called by FileManager wherever a model is created/swapped, and
   * by BridgeListeners after its inline `models.set` in the
   * `from:file:opened` handler.
   */
  public trackTab(path: string, model: editor.ITextModel): void {
    this.modelListeners.get(path)?.dispose();
    this.baselineVersions.set(path, model.getAlternativeVersionId());
    const wasDirty = this.dirtyByPath.get(path) ?? false;
    this.dirtyByPath.set(path, false);
    const disposable = model.onDidChangeContent(() => {
      this.editSequences.set(path, (this.editSequences.get(path) ?? 0) + 1);
      if (this.tabs.get(path)?.remote) {
        this.scheduleSessionSave();
        if (
          !this.remoteCheckpointTimer &&
          !this.restoring &&
          !this.sessionSaveSuspended &&
          this.isSessionEnabled()
        )
          this.remoteCheckpointTimer = setTimeout(() => {
            this.remoteCheckpointTimer = undefined;
            if (
              !this.restoring &&
              !this.sessionSaveSuspended &&
              this.isSessionEnabled()
            )
              this.sendSessionCheckpoint();
          }, 1000);
      }
      const baseline = this.baselineVersions.get(path);
      if (baseline === undefined) return;
      const nextDirty = model.getAlternativeVersionId() !== baseline;
      const prevDirty = this.dirtyByPath.get(path) ?? false;
      if (prevDirty !== nextDirty) {
        this.dirtyByPath.set(path, nextDirty);
        const tab = this.tabs.get(path);
        if (nextDirty && tab?.remoteSave?.phase === 'saved') {
          this.tabs.set(path, { ...tab, remoteSave: undefined });
        }
        this.emitChange();
      }
    });
    this.modelListeners.set(path, disposable);
    if (wasDirty) this.emitChange();
  }

  /**
   * Reset the dirty baseline for `path` to the model's current
   * alt-version. Called after a successful save (and any other moment
   * the on-disk content catches up to the editor buffer).
   */
  /** Tear down dirty-tracking for a tab being closed/renamed. */
  private detachTabTracking(path: string): void {
    this.modelListeners.get(path)?.dispose();
    this.modelListeners.delete(path);
    this.baselineVersions.delete(path);
    this.dirtyByPath.delete(path);
  }

  // ---------------------------------------------------------------------
  // Tab management
  // ---------------------------------------------------------------------

  /**
   * Add a new tab for an activated file. Data-only; the React <TabBar>
   * renders the tabs via FilesContext.
   *
   * @param name - the file name
   * @param path - the file path
   */
  public addTab(name: string, path: string) {
    this.tabs.set(path, {
      path,
      name,
      dirty: this.dirtyByPath.get(path) ?? false,
    });
    this.emitChange();
    this.scheduleSessionSave();
  }

  /**
   * Close every open tab (workspace files, external files, untitled —
   * everything) in response to the user picking a new workspace folder.
   * If any tab is dirty, surfaces a single batched prompt with Save all
   * / Discard all / Cancel before tearing anything down.
   */
  public async closeAllTabsForWorkspaceSwitch(): Promise<boolean> {
    if (this.tabs.size === 0) return true;

    // Snapshot before any prompt.
    const paths = Array.from(this.tabs.keys());
    const dirtyPaths = paths.filter(
      (p) =>
        this.dirtyByPath.get(p) === true ||
        this.tabs.get(p)?.remoteSave?.phase === 'saving' ||
        this.tabs.get(p)?.remoteSave?.phase === 'unconfirmed' ||
        (p.startsWith('untitled-') && !!this.models.get(p)?.getValue()),
    );

    if (dirtyPaths.length > 0) {
      const result = await openPromptExternal({
        title: t('modals-unsaved:title'),
        description: t('modals-unsaved:workspace_switch_text', {
          count: dirtyPaths.length,
        }),
        buttons: [
          {
            id: 'cancel',
            label: t('modals-unsaved:cancel'),
            variant: 'secondary',
          },
          {
            id: 'deny',
            label: t('modals-unsaved:workspace_switch_discard'),
            variant: 'secondary',
          },
          {
            id: 'confirm',
            label: t('modals-unsaved:workspace_switch_save_all'),
            variant: 'primary',
          },
        ],
      });

      if (result.button !== 'confirm' && result.button !== 'deny') {
        return false;
      }

      if (result.button === 'confirm') {
        for (const path of dirtyPaths) {
          if (!(await this.saveTab(path))) return false;
        }
        // Editing can continue while a picker or write is pending. Never
        // discard a newer revision merely because an earlier save succeeded.
        if ([...this.dirtyByPath.values()].some(Boolean)) return false;
      }
    }

    // Tear everything down. Order matters: Monaco's current model is
    // about to be disposed, so we attach the fresh untitled model
    // BEFORE disposing the outgoing one (Monaco doesn't recover
    // cleanly from setModel(disposed)). seedUntitled does that
    // attach + tracking; we run it AFTER clearing the bookkeeping
    // but BEFORE disposing the old models.
    const outgoingModels = Array.from(this.models.values());
    const outgoingListeners = Array.from(this.modelListeners.values());

    this.tabs.clear();
    this.models.clear();
    this.originals.clear();
    this.viewStates.clear();
    this.baselineVersions.clear();
    this.dirtyByPath.clear();
    this.remoteUnconfirmed.clear();
    this.remoteSaveSnapshots.clear();
    this.remoteChecks.clear();
    if (this.remoteCheckpointTimer) clearTimeout(this.remoteCheckpointTimer);
    this.remoteCheckpointTimer = undefined;
    this.remoteMoveUnconfirmed.clear();
    this.modelListeners.clear();
    // Diff tabs are ephemeral preview surfaces; a workspace switch
    // invalidates them along with everything else.
    this.diffTabs.clear();
    this.activeFile = null;
    this.lastEditableFile = null;

    // Attach the fresh untitled model BEFORE tearing down the
    // outgoing ones so Monaco never observes a "current model is
    // disposed" state.
    this.seedUntitled('');

    // Dispose content-change listeners.
    for (const listener of outgoingListeners) {
      try {
        listener.dispose();
      } catch {
        // Already-disposed listener; swallow so the loop continues.
      }
    }
    for (const mdl of outgoingModels) {
      try {
        mdl.dispose();
      } catch {
        // Already-disposed model (e.g. from a previous error path);
        // swallow so the rest of the loop runs.
      }
    }

    this.emitChange();
    this.scheduleSessionSave();
    return true;
  }

  /**
   * Close a tab. If the buffer is dirty, opens a three-button prompt
   * (Save & close / Close without saving / Cancel) via openPromptExternal.
   *
   * Diff tabs (`kind: 'diff'`) skip the prompt entirely — there's no
   * editable model to save — and just drop the tab metadata + payload.
   */
  public async closeTab(
    path: string,
    discard = false,
  ): Promise<'closed' | 'aborted' | 'not_found'> {
    if (this.remoteDiscards.has(path)) return 'aborted';
    const tabInfo = this.tabs.get(path);
    if (tabInfo && (tabInfo.kind ?? 'file') === 'diff') {
      this.closeDiffTab(path);
      return 'closed';
    }
    const mdl = this.models.get(path);
    if (!mdl) return 'not_found';

    const original = this.originals.get(path) ?? '';
    const current = mdl.getValue();

    if (
      !discard &&
      (original !== current ||
        this.tabs.get(path)?.remoteSave?.phase === 'saving' ||
        this.tabs.get(path)?.remoteSave?.phase === 'unconfirmed' ||
        (path.startsWith('untitled-') && current !== '')) &&
      !path.endsWith('.log')
    ) {
      const result = await openPromptExternal({
        title: t('modals-unsaved:title'),
        description: t('modals-unsaved:text'),
        buttons: [
          {
            id: 'cancel',
            label: t('modals-unsaved:cancel'),
            variant: 'secondary',
          },
          {
            id: 'deny',
            label: t('modals-unsaved:deny'),
            variant: 'secondary',
          },
          {
            id: 'confirm',
            label: t('modals-unsaved:confirm'),
            variant: 'primary',
          },
        ],
      });

      if (result.button === 'confirm') {
        if (!(await this.saveTab(path))) return 'aborted';
        // Save As can rekey the original tab while another tab is active.
        const savedPath = [...this.models].find(
          ([, model]) => model === mdl,
        )?.[0];
        if (!savedPath) return 'not_found';
        path = savedPath;
        if (this.dirtyByPath.get(path)) return 'aborted';
      } else if (result.button !== 'deny') {
        // null (Esc/overlay) or 'cancel' — abort the close.
        return 'aborted';
      }
    }

    const remote = this.tabs.get(path)?.remote;
    if (remote) {
      const operationIds = [
        ...new Set(
          [
            this.remoteSaveSnapshots.get(path)?.operationId,
            this.remoteUnconfirmed.get(path)?.operationId,
            remote.operationId,
          ].filter((id): id is string => Boolean(id)),
        ),
      ];
      try {
        this.remoteDiscards.add(path);
        if (operationIds.length && !this.remoteOperations?.discard)
          throw new Error('Remote discard persistence is unavailable');
        await this.remoteOperations?.discard?.(remote, operationIds);
      } catch {
        sonnerToast('error', t('cloud:recovery_storage_error'));
        return 'aborted';
      } finally {
        this.remoteDiscards.delete(path);
      }
      if (this.models.get(path) !== mdl) return 'not_found';
    }

    // Remove the closing tab from the bookkeeping first so the
    // iterator below doesn't yield it back.
    this.models.delete(path);
    this.originals.delete(path);
    this.tabs.delete(path);
    this.remoteUnconfirmed.delete(path);
    this.remoteSaveSnapshots.delete(path);
    this.remoteChecks.delete(path);
    this.viewStates.delete(path);
    this.detachTabTracking(path);
    // If we're closing the path we'd been falling back to for the
    // "editable" lookup, drop it — the upcoming `activateFile` call
    // (or fresh-untitled path) will repopulate it if appropriate.
    if (this.lastEditableFile === path) {
      this.lastEditableFile = null;
    }

    if (this.activeFile === path) {
      this.activeFile = null;
      const next = this.tabs.keys().next();
      if (!next.done) {
        const nextPath = next.value;
        const nextInfo = this.tabs.get(nextPath);
        // Swap Monaco to the next tab's model BEFORE disposing the
        // outgoing one. If we disposed first, Monaco would briefly be
        // pointing at a disposed model — fine when the next step
        // creates a fresh model (the empty-tabs branch), but in this
        // branch the next model is an existing one we're re-attaching,
        // and Monaco's internal state doesn't recover cleanly from the
        // disposed-then-reattach sequence.
        this.activateFile(nextPath, nextInfo?.name);
        this.disposeClosedModel(mdl);
        this.scheduleSessionSave();
        return 'closed';
      }
      // No tabs left — open a fresh untitled.
      const newPath = `untitled-${this.untitledCounter++}`;
      const newName = `Untitled ${this.untitledCounter - 1}`;
      const model = editor.createModel('', 'markdown');
      this.models.set(newPath, model);
      this.originals.set(newPath, '');
      this.tabs.set(newPath, { path: newPath, name: newName, dirty: false });
      this.trackTab(newPath, model);
      this.activateFile(newPath, newName);
      this.disposeClosedModel(mdl);
      this.scheduleSessionSave();
      return 'closed';
    }

    this.disposeClosedModel(mdl);
    this.emitChange();
    this.scheduleSessionSave();
    return 'closed';
  }

  /** Dispose a removed tab without leaving Monaco attached to its model. */
  private disposeClosedModel(model: editor.ITextModel): void {
    if (this.mkeditor.getModel() === model) {
      const overlay =
        this.activeFile && this.diffTabs.has(this.activeFile)
          ? this.activeFile
          : null;
      const nextPath = this.models.keys().next().value;
      if (nextPath) this.activateFile(nextPath);
      else this.seedUntitled('');
      if (overlay) this.activateFile(overlay);
    }
    model.dispose();
  }

  /**
   * Close every tab except `keepPath`.
   */
  public async closeOtherTabs(keepPath: string): Promise<void> {
    // Snapshot keys upfront because `closeTab` mutates `this.tabs`.
    const targets = Array.from(this.tabs.keys()).filter(
      (path) => path !== keepPath,
    );
    for (const path of targets) {
      // Stop the moment the user cancels one of the in-flight
      // unsaved-changes prompts.
      const result = await this.closeTab(path);
      if (result === 'aborted') return;
    }
  }

  /**
   * Close every tab.
   */
  public async closeAllTabs(): Promise<void> {
    const targets = Array.from(this.tabs.keys());
    for (const path of targets) {
      // Same cancel-propagation as `closeOtherTabs`.
      const result = await this.closeTab(path);
      if (result === 'aborted') return;
    }
  }

  /**
   * Reorder tabs to match the given path order. Called by <TabBar> after
   * an HTML5 drag-and-drop reorder. Unknown/missing paths are ignored;
   * any tabs not in `newOrder` are preserved at the end.
   */
  public reorderTabs(newOrder: string[]) {
    const next: Map<string, TabInfo> = new Map();
    for (const path of newOrder) {
      const info = this.tabs.get(path);
      if (info) next.set(path, info);
    }
    for (const [path, info] of this.tabs) {
      if (!next.has(path)) next.set(path, info);
    }
    this.tabs = next;
    this.emitChange();
    this.scheduleSessionSave();
  }

  /**
   * Replace the active untitled tab with a freshly-opened real file,
   * preserving the model (which may carry the user's typed content).
   * Returns true if a replacement happened, false if the caller should
   * fall back to addTab + activateFile.
   */
  public replaceUntitled(
    newPath: string,
    newName: string,
    content: string,
  ): boolean {
    if (
      this.models.has(newPath) ||
      this.openingFile ||
      !this.activeFile ||
      !this.activeFile.startsWith('untitled')
    ) {
      return false;
    }

    const oldPath = this.activeFile;
    const mdl = this.models.get(oldPath);
    if (!mdl) return false;
    // External file opens must never replace a populated scratch buffer.
    // A Save As acknowledgement uses renameTab instead; legacy Save As
    // may still adopt the buffer when the saved text matches exactly.
    if (mdl.getValue() !== '' && mdl.getValue() !== content) return false;

    this.models.delete(oldPath);
    this.originals.delete(oldPath);
    // The model is reused but its content is overwritten below, so any
    // cursor/scroll state captured under the untitled key would now
    // point at lines that no longer exist. Drop it.
    this.viewStates.delete(oldPath);
    // Drop the old path's dirty tracking; rebind below under newPath.
    this.detachTabTracking(oldPath);

    this.models.set(newPath, mdl);
    this.originals.set(newPath, content);
    mdl.setValue(content);
    // Reset the dirty baseline to the freshly-loaded content's
    // alt-version so the "real file" tab opens clean even though the
    // setValue above bumped the model's revision counter.
    this.trackTab(newPath, mdl);

    // Rebuild tabs map preserving insertion order, swapping the
    // untitled entry's key + name in place.
    const next: Map<string, TabInfo> = new Map();
    for (const [path, info] of this.tabs) {
      if (path === oldPath) {
        next.set(newPath, { path: newPath, name: newName, dirty: false });
      } else {
        next.set(path, info);
      }
    }
    this.tabs = next;
    this.activeFile = newPath;
    if (!newPath.startsWith('untitled-')) {
      this.lastEditableFile = newPath;
    }
    this.emitChange();
    this.scheduleSessionSave();
    return true;
  }

  /**
   * Rename a tab in place (triggered by the file-tree rename action).
   * Migrates the open model and unsaved-change baseline to the new path.
   * Returns true if a matching tab was renamed, false otherwise.
   */
  public renameTab(
    oldPath: string,
    newPath: string,
    newName: string,
    remote?: Omit<RemoteDocument, 'content'>,
  ): boolean {
    const mdl = this.models.get(oldPath);
    if (!mdl) return false;

    const original = this.originals.get(oldPath);
    if (original !== undefined) {
      this.originals.delete(oldPath);
      this.originals.set(newPath, original);
    }

    const view = this.viewStates.get(oldPath);
    if (view !== undefined) {
      this.viewStates.delete(oldPath);
      this.viewStates.set(newPath, view);
    }

    // Migrate dirty bookkeeping to the new path. Drop the listener
    // under oldPath and re-attach under newPath against the same
    // model so the alt-version baseline survives the rename.
    const wasDirty = this.dirtyByPath.get(oldPath) ?? false;
    const baseline = this.baselineVersions.get(oldPath);
    this.detachTabTracking(oldPath);

    this.models.delete(oldPath);
    this.models.set(newPath, mdl);

    this.trackTab(newPath, mdl);
    if (baseline !== undefined) {
      this.baselineVersions.set(newPath, baseline);
    }
    if (wasDirty) {
      this.dirtyByPath.set(newPath, true);
    }

    if (this.lastEditableFile === oldPath) {
      this.lastEditableFile = newPath.startsWith('untitled-') ? null : newPath;
    }

    if (this.tabs.has(oldPath)) {
      const next: Map<string, TabInfo> = new Map();
      for (const [path, info] of this.tabs) {
        if (path === oldPath) {
          next.set(newPath, {
            ...(remote ? { remote } : {}),
            path: newPath,
            name: newName,
            dirty: wasDirty,
          });
        } else {
          next.set(path, info);
        }
      }
      this.tabs = next;
    }

    if (this.activeFile === oldPath) {
      this.activeFile = newPath;
      // Re-emit through activateFile so the dispatcher fires editor:render
      // and the window title gets the new name.
      this.activateFile(newPath, newName);
      this.scheduleSessionSave();
      return true;
    }

    this.emitChange();
    this.scheduleSessionSave();
    return true;
  }

  /**
   * Walk open tabs and rename any whose path is a descendant of
   * `oldDir`, remapping the prefix `oldDir + sep` → `newDir + sep`.
   * Triggered by a folder move so descendants stay in sync — the
   * `from:path:renamed` event for the folder itself fires `renameTab`
   * (1:1), and this companion handles every open tab inside that
   * folder so their model keys + tab labels point at the new path.
   */
  public renameDescendantTabs(oldDir: string, newDir: string): number {
    const sep = oldDir.includes('\\') ? '\\' : '/';
    const prefix = oldDir + sep;
    // Snapshot the keys first — `renameTab` mutates the models map
    // mid-iteration, which would otherwise corrupt the walk.
    const descendants = Array.from(this.models.keys()).filter((p) =>
      p.startsWith(prefix),
    );
    let count = 0;
    for (const oldPath of descendants) {
      const newPath = newDir + sep + oldPath.slice(prefix.length);
      const newName = newPath.split(/[\\/]/).pop() ?? newPath;
      if (this.renameTab(oldPath, newPath, newName)) count++;
    }
    return count;
  }

  /** Keep a deleted/replaced file's model and undo stack as a recoverable draft. */
  public retainMissingFile(path: string): string | null {
    const tab = this.tabs.get(path);
    const model = this.models.get(path);
    if (!tab || !model || tab.remote || path.startsWith('untitled-'))
      return null;
    let draft: string;
    do {
      draft = `untitled-${this.untitledCounter++}`;
    } while (this.models.has(draft));
    this.renameTab(
      path,
      draft,
      t('notifications:external_draft_name', { name: tab.name }),
    );
    this.originals.set(draft, '');
    this.baselineVersions.set(draft, -1);
    this.dirtyByPath.set(draft, true);
    this.emitChange();
    this.scheduleSessionSave();
    return draft;
  }

  /**
   * Seed an initial `untitled-N` tab from the supplied content. Used in
   * web mode at boot so the navbar/title bar reflect the current Monaco
   * buffer (welcome content or restored localStorage) — desktop normally
   * gets its first tab from the first `from:file:opened` event, but on
   * web there is no main process to send one.
   *
   * Creates a fresh model rather than adopting `mkeditor.getModel()`:
   * the editor's auto-created model gets disposed by Monaco the first
   * time `setModel(otherModel)` is called, so adopting it here would
   * leave the seeded tab pointing at a dead reference as soon as the
   * user opens a real file.
   */
  public seedUntitled(initialContent: string): void {
    const path = `untitled-${this.untitledCounter++}`;
    const name = `Untitled ${this.untitledCounter - 1}`;
    const model = editor.createModel(initialContent, 'markdown');
    this.models.set(path, model);
    this.originals.set(path, initialContent);
    this.trackTab(path, model);
    this.addTab(name, path);
    this.activateFile(path, name);
  }

  /**
   * User-initiated "new tab" — opens an empty untitled buffer and
   * activates it. Used by the `+` button at the end of the tab strip.
   * Runs entirely in the renderer (no IPC), so it works identically
   * in desktop and web mode. Delegates to `seedUntitled` to keep the
   * untitled-creation logic single-sourced.
   */
  public createUntitledTab(): void {
    this.seedUntitled('');
  }

  /** Remote tabs never enter local filesystem, session restore or save paths. */
  public openRemoteDocument(document: RemoteDocument): void {
    const path = remoteDocumentPath(document);
    if (this.models.has(path)) {
      this.activateFile(path);
      return;
    }
    if (document.operationId) this.noteCloudOperation(document.operationId);
    const { content, ...remote } = document;
    const model = editor.createModel(content, 'markdown');
    this.models.set(path, model);
    this.originals.set(path, content);
    this.trackTab(path, model);
    this.tabs.set(path, {
      path,
      name: document.item.name,
      dirty: false,
      remote,
    });
    this.activateFile(path, document.item.name);
  }

  public copyRemoteToLocal(path: string): void {
    if (!this.tabs.get(path)?.remote) return;
    const content = this.models.get(path)?.getValue();
    if (content !== undefined) {
      this.createLocalCopy(content);
    }
  }

  public createLocalCopy(content: string): void {
    this.seedUntitled('');
    this.mkeditor.getModel()?.setValue(content);
  }

  /**
   * Open (or focus an existing) read-only diff tab. Created by the
   * "pop out" button on the inline tool-call confirmation card so
   * the user can review a proposed change in the full editor pane
   * instead of inside the narrow chat panel. No backing ITextModel
   * and no save semantics — closing is the only mutation.
   *
   * If a tab with the same `id` already exists, it's updated in
   * place (new original/modified) and re-activated. That way
   * clicking "Pop out" twice on the same tool doesn't accumulate
   * duplicate tabs.
   */
  public openDiffTab(opts: {
    id: string;
    name: string;
    original: string;
    modified: string;
    language?: string;
    sourcePath?: string;
  }): void {
    this.diffTabs.set(opts.id, {
      original: opts.original,
      modified: opts.modified,
      language: opts.language ?? 'markdown',
      sourcePath: opts.sourcePath,
    });
    if (this.tabs.has(opts.id)) {
      // Re-activate the existing diff tab; the payload was updated above.
      const existing = this.tabs.get(opts.id)!;
      this.activateFile(opts.id, existing.name);
      return;
    }
    // Capture the outgoing tab's view state before we promote the
    // new diff tab to active — same hand-off the regular activate
    // path does.
    const previousPath = this.activeFile;
    if (previousPath) {
      const prevInfo = this.tabs.get(previousPath);
      if (prevInfo && (prevInfo.kind ?? 'file') === 'file') {
        const state = this.mkeditor.saveViewState();
        if (state) this.viewStates.set(previousPath, state);
      }
    }
    this.tabs.set(opts.id, {
      path: opts.id,
      name: opts.name,
      dirty: false,
      kind: 'diff',
    });
    this.activeFile = opts.id;
    this.bridge.send('to:title:set', opts.name === '' ? 'New File' : opts.name);
    this.emitChange();
    this.scheduleSessionSave();
  }

  /** Lookup helper for the editor pane's diff-overlay rendering. */
  public getDiffTab(id: string): DiffTabPayload | undefined {
    return this.diffTabs.get(id);
  }

  /**
   * Drop a diff tab — payload + TabInfo. No save prompt (read-only).
   * If the tab was active, falls back to the next remaining tab or
   * seeds a fresh untitled if none remain. Called by `closeTab` when
   * it detects a `kind: 'diff'` tab.
   */
  private closeDiffTab(path: string): void {
    this.diffTabs.delete(path);
    this.tabs.delete(path);

    if (this.activeFile === path) {
      this.activeFile = null;
      const next = this.tabs.keys().next();
      if (!next.done) {
        const nextPath = next.value;
        const nextInfo = this.tabs.get(nextPath);
        this.activateFile(nextPath, nextInfo?.name);
        this.scheduleSessionSave();
        return;
      }
      // No tabs left — open a fresh untitled (same fallback the
      // regular closeTab path uses when the last tab closes).
      const newPath = `untitled-${this.untitledCounter++}`;
      const newName = `Untitled ${this.untitledCounter - 1}`;
      const model = editor.createModel('', 'markdown');
      this.models.set(newPath, model);
      this.originals.set(newPath, '');
      this.tabs.set(newPath, { path: newPath, name: newName, dirty: false });
      this.trackTab(newPath, model);
      this.activateFile(newPath, newName);
      this.scheduleSessionSave();
      return;
    }

    this.emitChange();
    this.scheduleSessionSave();
  }

  // ---------------------------------------------------------------------
  // Activation, opening, saving
  // ---------------------------------------------------------------------

  /**
   * Activate a file. Sets the Monaco model, updates the unsaved-change
   * baseline, fires editor:render, and tells the main process to update
   * the window title.
   */
  public activateFile(path: string, name?: string) {
    // Diff tabs are handled by the editor pane's overlay, not by
    // swapping the Monaco model. We still need to set `activeFile`
    // and emit so the tab strip + editor pane update.
    const tabInfo = this.tabs.get(path);
    if (tabInfo && (tabInfo.kind ?? 'file') === 'diff') {
      const previousPath = this.activeFile;
      // Capture the outgoing FILE tab's view state before we cover
      // Monaco with the diff overlay. Diff tabs themselves don't
      // have view states.
      if (previousPath && previousPath !== path) {
        const prevInfo = this.tabs.get(previousPath);
        if (prevInfo && (prevInfo.kind ?? 'file') === 'file') {
          const state = this.mkeditor.saveViewState();
          if (state) this.viewStates.set(previousPath, state);
        }
      }
      this.activeFile = path;
      const filename = name || tabInfo.name;
      this.bridge.send('to:title:set', filename === '' ? 'New File' : filename);
      this.emitChange();
      this.scheduleSessionSave();
      return;
    }

    const mdl = this.models.get(path);
    if (!mdl) return;

    this.mkeditor.updateOptions?.({
      readOnly: Boolean(
        tabInfo?.remote &&
        !(
          (tabInfo.remoteRecovery &&
            (tabInfo.remote.item.editable || this.dirtyByPath.get(path))) ||
          (tabInfo.remote.item.editable &&
            this.remoteOperations?.canEdit(tabInfo.remote))
        ),
      ),
    });

    const previousPath = this.activeFile;
    const switching = previousPath !== path;

    if (switching) {
      // Capture the outgoing tab's cursor/selection/scroll/folding so
      // we can restore it when the user comes back. Skip when the
      // outgoing tab is a diff tab — those have no Monaco view state
      // (Monaco was sitting beneath the overlay, not driving the
      // active content).
      if (previousPath) {
        const prevInfo = this.tabs.get(previousPath);
        if (!prevInfo || (prevInfo.kind ?? 'file') === 'file') {
          const state = this.mkeditor.saveViewState();
          if (state) this.viewStates.set(previousPath, state);
        }
      }

      this.activeFile = path;
      this.mkeditor.setModel(mdl);

      // Restore the incoming tab's view state. First activations have
      // no saved entry and stay at top-of-file (Monaco's default).
      const incoming = this.viewStates.get(path);
      if (incoming) this.mkeditor.restoreViewState(incoming);
    } else {
      // Re-activation: keep Monaco's current view state intact. Still
      // refresh the title and re-emit below so rename / no-op
      // activations behave consistently.
      this.activeFile = path;
    }

    // Remember the last editable (non-diff, non-untitled) tab path so
    // `getActiveEditablePath()` can surface it while a diff overlay is
    // active. Untitled tabs are excluded — saving `untitled-N` via IPC
    // is meaningless.
    this.lastEditableFile = path.startsWith('untitled-') ? null : path;

    const filename = name || path.split(/[\\/]/).pop() || '';

    const original = this.originals.get(path) ?? '';
    const current = this.mkeditor.getValue();

    this.isLogFile = filename.endsWith('.log');

    if (!this.isLogFile) {
      this.dispatcher.setTrackedContent({ content: original });
      this.trackContentHasChanged(original !== current);
    } else {
      this.contentHasChanged = false;
    }

    // Active-file highlight in both the tab bar and the file tree is now
    // owned by React (FilesContext + FileTreePanel).

    this.dispatcher.render();
    this.mkeditor.focus();

    this.bridge.send('to:title:set', filename === '' ? 'New File' : filename);
    this.emitChange();
    this.scheduleSessionSave();
  }

  /**
   * Open a file from a given path.
   *
   * @param path - the file path
   * @returns
   */
  public openFileFromPath(path: string) {
    this.openingFile = true;

    if (this.models.has(path)) {
      this.activateFile(path);
      this.openingFile = false;
      return;
    }

    if (this.contentHasChanged && this.activeFile !== path) {
      this.dispatcher.setTrackedContent({
        content: this.mkeditor.getValue(),
      });
    }

    this.bridge.send('to:file:openpath', { path });
  }

  /**
   * Track the editor state (contents) on the active file.
   *
   * @param hasChanged - whether the state has changed
   * @returns
   */
  public trackContentHasChanged(hasChanged: boolean) {
    if (this.isLogFile) hasChanged = false;
    this.bridge.send('to:editor:state', hasChanged || this.hasDirtyTabs());
    this.contentHasChanged = hasChanged;
  }

  /**
   * Save the active file contents.
   * @returns
   */
  public saveContentToFile(saveAs = false): Promise<boolean> {
    const path =
      this.activeFile && this.models.has(this.activeFile)
        ? this.activeFile
        : [...this.models].find(
            ([, model]) => model === this.mkeditor.getModel(),
          )?.[0];
    return path ? this.saveTab(path, saveAs) : Promise.resolve(false);
  }

  /** Save one captured model and wait for the filesystem acknowledgement. */
  public saveTab(path: string, saveAs = false): Promise<boolean> {
    if (isRemotePath(path)) {
      if (saveAs) this.copyRemoteToLocal(path);
      return saveAs ? Promise.resolve(false) : this.saveRemoteTab(path);
    }
    const model = this.models.get(path);
    if (!model) return Promise.resolve(false);
    const current = model.getValue();
    const existing = this.modelSaves.get(model);
    if (existing) {
      if (existing.content === current && !saveAs) return existing.promise;
      // Serialize saves of the same model so an older disk write cannot
      // overtake a newer one. Resolve the path again after a pending Save As.
      return existing.promise.then(() => {
        const latestPath = [...this.models].find(
          ([, candidate]) => candidate === model,
        )?.[0];
        return latestPath ? this.saveTab(latestPath, saveAs) : false;
      });
    }
    const requestId = `file-save-${FileManager.nextSaveRequest++}`;
    let resolve!: (ok: boolean) => void;
    const promise = new Promise<boolean>((done) => {
      resolve = done;
    });
    // A lost bridge response must leave the buffer intact and dirty rather
    // than hanging a close operation forever. A late reply is ignored.
    const timer = setTimeout(
      () => this.onSaveResult({ requestId, ok: false }),
      60_000,
    );
    const pending = {
      path,
      model,
      content: current,
      version: model.getAlternativeVersionId(),
      promise,
      resolve,
      timer,
    };
    this.pendingSaves.set(requestId, pending);
    this.modelSaves.set(model, pending);
    try {
      if (saveAs || path.startsWith('untitled-')) {
        this.bridge.send('to:file:saveas', {
          content: current,
          requestId,
          excludedPaths: [...this.models.keys()].filter(
            (candidate) => candidate !== path,
          ),
        });
      } else {
        this.bridge.send('to:file:save', {
          file: path,
          content: current,
          openFile: false,
          requestId,
        });
      }
    } catch {
      this.onSaveResult({ requestId, ok: false });
    }
    return promise;
  }

  /** Apply a correlated save result to its source tab, never the active tab. */
  public onSaveResult(result: FileSaveResult): void {
    const pending = this.pendingSaves.get(result?.requestId);
    if (!pending) return;
    this.pendingSaves.delete(result.requestId);
    this.modelSaves.delete(pending.model);
    clearTimeout(pending.timer);
    let path = [...this.models].find(
      ([, model]) => model === pending.model,
    )?.[0];
    if (!result.ok || !path || path !== pending.path) {
      // A rename/move performed while the write was pending owns the live
      // path. A late acknowledgement for the old path cannot undo it or
      // claim the new path was written.
      if (result.error === 'file_missing' && path === pending.path)
        this.retainMissingFile(path);
      pending.resolve(false);
      return;
    }
    const savedPath = result.path ?? path;
    // Do not overwrite another open model if Save As chose its path.
    if (savedPath !== path && this.models.has(savedPath)) {
      pending.resolve(false);
      return;
    }
    if (savedPath !== path) {
      this.renameTab(
        path,
        savedPath,
        savedPath.split(/[\\/]/).pop() ?? savedPath,
      );
      path = savedPath;
    }
    this.recordSavedVersion(
      path,
      pending.model,
      pending.content,
      pending.version,
    );
    pending.resolve(true);
  }

  /** Record a successful acknowledged write, including writes initiated by tools. */
  public recordSavedVersion(
    path: string,
    model: editor.ITextModel,
    content: string,
    version: number,
  ): void {
    if (this.models.get(path) !== model) return;
    this.originals.set(path, content);
    this.baselineVersions.set(path, version);
    this.dirtyByPath.set(path, model.getAlternativeVersionId() !== version);
    if (this.mkeditor.getModel() === model) {
      this.dispatcher.setTrackedContent({ content });
      this.trackContentHasChanged(model.getValue() !== content);
    }
    this.emitChange();
    this.scheduleSessionSave();
  }

  public setRemoteOperations(operations: RemoteFileOperations): void {
    this.remoteOperations = operations;
  }

  public noteCloudOperation(operationId: string): void {
    if (!this.isSessionEnabled()) {
      this.remoteOperations?.acknowledge?.(operationId);
      return;
    }
    this.cloudAcknowledgements.add(operationId);
    if (this.cloudAcknowledgements.size > 1000)
      this.cloudAcknowledgements.delete(
        this.cloudAcknowledgements.values().next().value!,
      );
    this.scheduleSessionSave();
  }

  public checkRecoveredRemoteDocuments(): void {
    for (const [path, tab] of this.tabs) {
      if (
        tab.remote &&
        tab.remoteRecovery?.status === 'waiting' &&
        this.remoteOperations?.canCheck?.(tab.remote)
      )
        void this.checkRemoteRecovery(path);
    }
  }

  public markRecoveredMoves(
    operations: import('../../app/interfaces/Cloud').CloudPendingOperation[],
  ): void {
    const next = new Set<string>();
    for (const operation of operations)
      if (operation.kind === 'move') {
        next.add(
          remoteDocumentPath({
            provider: operation.provider,
            connectionId: operation.connectionId,
            accountId: operation.accountId,
            item: {
              id: operation.itemId,
              name: '',
              kind: 'markdown',
              parents: [],
            },
          }),
        );
      }
    for (const path of this.restoredMoveMarkers)
      if (!next.has(path)) this.remoteMoveUnconfirmed.delete(path);
    for (const path of next) this.remoteMoveUnconfirmed.add(path);
    this.restoredMoveMarkers = next;
  }

  public clearUnappliedMove(
    connectionId: string,
    accountId: string,
    itemId: string,
    provider?: CloudProviderId,
  ): void {
    const path = remoteDocumentPath({
      provider,
      connectionId,
      accountId,
      item: { id: itemId, name: '', kind: 'markdown', parents: [] },
    });
    this.remoteMoveUnconfirmed.delete(path);
    const tab = this.tabs.get(path);
    if (tab?.remote) {
      this.tabs.set(path, { ...tab, remoteRecovery: { status: 'waiting' } });
      this.emitChange();
      this.checkRecoveredRemoteDocuments();
    }
  }

  public checkRemoteRecovery(path: string): Promise<boolean> {
    const checkKey = path;
    const pending = this.remoteChecks.get(path);
    if (pending) return pending;
    const tab = this.tabs.get(path),
      model = this.models.get(path),
      operations = this.remoteOperations;
    if (!tab?.remote || !model || !tab.remoteRecovery)
      return Promise.resolve(!tab?.remoteRecovery);
    if (this.remoteMoveUnconfirmed.has(path)) return Promise.resolve(false);
    if (!operations?.check || !operations.canCheck?.(tab.remote))
      return Promise.resolve(false);
    const work = Promise.resolve().then(async () => {
      this.tabs.set(path, {
        ...this.tabs.get(path)!,
        remoteRecovery: { status: 'checking' },
      });
      this.emitChange();
      try {
        if (this.remoteUnconfirmed.has(path)) {
          await this.saveRemoteTab(path, true);
          // A confirmed creation can replace a temporary provider identity.
          const resolvedPath = [...this.models].find(
            ([, entry]) => entry === model,
          )?.[0];
          if (resolvedPath) path = resolvedPath;
          if (this.remoteUnconfirmed.has(path)) {
            this.tabs.set(path, {
              ...this.tabs.get(path)!,
              remoteRecovery: { status: 'waiting', error: 'unconfirmed' },
            });
            this.emitChange();
            return false;
          }
        }
        const live = this.tabs.get(path);
        if (!live?.remote || this.models.get(path) !== model) return false;
        const version = model.getAlternativeVersionId();
        const baseline = this.originals.get(path) ?? '';
        const latest = await operations.check!(live.remote);
        if (
          this.models.get(path) !== model ||
          remoteDocumentPath(latest) !== path
        )
          return false;
        const current = this.tabs.get(path)!;
        const { content: _content, ...remote } = latest;
        if (latest.content !== baseline) {
          if (
            !this.dirtyByPath.get(path) &&
            model.getAlternativeVersionId() === version
          ) {
            model.setValue(latest.content);
            this.tabs.set(path, {
              ...current,
              remote,
              remoteRecovery: undefined,
              remoteSave: undefined,
            });
            this.recordSavedVersion(
              path,
              model,
              latest.content,
              model.getAlternativeVersionId(),
            );
            if (this.activeFile === path)
              this.mkeditor.restoreViewState(this.viewStates.get(path) ?? null);
          } else {
            this.tabs.set(path, {
              ...current,
              remoteRecovery: { status: 'blocked', error: 'conflict' },
              remoteSave: { phase: 'conflict', error: 'conflict' },
            });
            this.emitChange();
            this.scheduleSessionSave();
            return false;
          }
        } else {
          this.tabs.set(path, {
            ...current,
            remote,
            remoteRecovery: undefined,
            remoteSave: undefined,
          });
          this.emitChange();
          this.scheduleSessionSave();
        }
        return true;
      } catch (error) {
        if (this.models.get(path) !== model || !this.tabs.has(path))
          return false;
        this.tabs.set(path, {
          ...this.tabs.get(path)!,
          remoteRecovery: {
            status: 'waiting',
            error:
              typeof error === 'string'
                ? (error as CloudWriteError)
                : 'network',
          },
        });
        this.emitChange();
        return false;
      } finally {
        this.refreshRemoteAccess();
      }
    });
    this.remoteChecks.set(checkKey, work);
    void work.finally(() => {
      if (this.remoteChecks.get(checkKey) === work)
        this.remoteChecks.delete(checkKey);
    });
    return work;
  }

  public refreshRemoteAccess(): void {
    const path = this.getActiveDocumentPath();
    const remote = path ? this.tabs.get(path)?.remote : undefined;
    if (remote)
      this.mkeditor.updateOptions?.({
        readOnly: !(
          (this.tabs.get(path!)?.remoteRecovery &&
            (remote.item.editable || this.dirtyByPath.get(path!))) ||
          (remote.item.editable && this.remoteOperations?.canEdit(remote))
        ),
      });
  }

  private remoteStatus(path: string, status: RemoteSaveStatus): void {
    const tab = this.tabs.get(path);
    if (!tab?.remote) return;
    this.tabs.set(path, { ...tab, remoteSave: status });
    this.emitChange();
    this.scheduleSessionSave();
  }

  private saveRemoteTab(
    path: string,
    checkingRecovery = false,
  ): Promise<boolean> {
    if (this.remoteDiscards.has(path)) return Promise.resolve(false);
    if (!checkingRecovery && this.tabs.get(path)?.remoteRecovery)
      return this.checkRemoteRecovery(path).then((ok) =>
        ok ? this.saveRemoteTab(path) : false,
      );
    if (this.remoteMoveUnconfirmed.has(path)) return Promise.resolve(false);
    const pending = this.remoteWrites.get(path);
    if (pending)
      return pending.then((ok) =>
        ok && this.dirtyByPath.get(path) ? this.saveRemoteTab(path) : ok,
      );
    const tab = this.tabs.get(path);
    const model = this.models.get(path);
    const operations = this.remoteOperations;
    if (!tab?.remote || !model || !operations) return Promise.resolve(false);
    if (tab.remoteSave?.phase === 'conflict') return Promise.resolve(false);
    const unresolved = this.remoteUnconfirmed.get(path);
    if (
      !unresolved &&
      (!tab.remote.item.editable || !operations.canEdit(tab.remote))
    ) {
      this.remoteStatus(path, { phase: 'failed', error: 'auth' });
      return Promise.resolve(false);
    }
    const snapshot = unresolved ?? {
      epoch: this.recoveryEpoch,
      sequence: this.editSequences.get(path) ?? 0,
      document: { ...tab.remote, content: model.getValue() },
      model,
      content: model.getValue(),
      version: model.getAlternativeVersionId(),
      operationId: `remote-save-${Date.now()}-${FileManager.nextRemoteOperation++}`,
    };
    this.remoteSaveSnapshots.set(path, snapshot);
    const writeKey = path;
    this.remoteStatus(path, { phase: 'saving' });
    const work = (async () => {
      try {
        const document = await (unresolved
          ? operations.reconcile(snapshot)
          : operations.save(snapshot));
        if (this.models.get(path) !== snapshot.model) return false;
        const resolvedPath = remoteDocumentPath(document);
        if (resolvedPath !== path) {
          if (
            !unresolved ||
            !snapshot.document.pendingCreate ||
            document.operationId !== snapshot.operationId ||
            document.connectionId !== snapshot.document.connectionId ||
            document.accountId !== snapshot.document.accountId ||
            document.provider !== snapshot.document.provider ||
            this.models.has(resolvedPath) ||
            document.content !== snapshot.content
          )
            return false;
          const { content: _createdContent, ...createdRemote } = document;
          this.remoteUnconfirmed.delete(path);
          this.remoteSaveSnapshots.delete(path);
          if (
            !this.renameTab(
              path,
              resolvedPath,
              document.item.name,
              createdRemote,
            )
          )
            return false;
          path = resolvedPath;
        }
        if (document.content !== snapshot.content) throw 'unconfirmed';
        const live = this.tabs.get(path)!;
        const { content: _content, ...remote } = document;
        this.tabs.set(path, {
          ...live,
          remote,
          remoteRecovery: checkingRecovery ? { status: 'checking' } : undefined,
          remoteSave:
            snapshot.model.getAlternativeVersionId() === snapshot.version
              ? { phase: 'saved' }
              : undefined,
        });
        this.remoteUnconfirmed.delete(path);
        this.remoteSaveSnapshots.delete(path);
        this.noteCloudOperation(snapshot.operationId);
        this.recordSavedVersion(
          path,
          snapshot.model,
          snapshot.content,
          snapshot.version,
        );
        if (!checkingRecovery)
          sonnerToast(
            'success',
            t(cloudMessageKey('save_saved', document.provider)),
          );
        return true;
      } catch (error) {
        if (this.models.get(path) !== snapshot.model) return false;
        const code =
          typeof error === 'string' ? (error as CloudWriteError) : 'network';
        if (code === 'not_applied') {
          this.remoteUnconfirmed.delete(path);
          this.remoteSaveSnapshots.delete(path);
          this.noteCloudOperation(snapshot.operationId);
          this.remoteStatus(path, { phase: 'failed', error: code });
          return false;
        }
        if (code === 'unconfirmed' || unresolved)
          this.remoteUnconfirmed.set(path, snapshot);
        this.remoteStatus(path, {
          phase:
            code === 'conflict'
              ? 'conflict'
              : code === 'unconfirmed' || unresolved
                ? 'unconfirmed'
                : 'failed',
          error: code,
        });
        return false;
      }
    })();
    this.remoteWrites.set(writeKey, work);
    void work.finally(() => {
      if (!this.remoteUnconfirmed.has(path))
        this.remoteSaveSnapshots.delete(path);
      if (this.remoteWrites.get(writeKey) === work)
        this.remoteWrites.delete(writeKey);
    });
    return work;
  }

  public hasUnconfirmedRemoteSave(path: string): boolean {
    return (
      this.remoteUnconfirmed.has(path) ||
      this.remoteWrites.has(path) ||
      this.remoteMoveUnconfirmed.has(path)
    );
  }

  /** Changing a parent preserves the model, undo history and saved baseline. */
  public async moveRemoteDocument(
    identity: Pick<
      RemoteDocument,
      'connectionId' | 'accountId' | 'item' | 'provider'
    >,
    move: () => Promise<{ item: DriveItem; previousValidator?: string }>,
  ): Promise<void> {
    const path = remoteDocumentPath(identity);
    if (this.remoteUnconfirmed.has(path) || this.remoteWrites.has(path))
      throw 'unconfirmed';
    const tab = this.tabs.get(path);
    const previousStatus = tab?.remoteSave;
    if (tab) this.remoteStatus(path, { phase: 'saving' });
    const work = Promise.resolve().then(async () => {
      const result = await move();
      this.remoteMoveUnconfirmed.delete(path);
      const current = this.tabs.get(path);
      if (!current?.remote || result.item.id !== current.remote.item.id) return;
      const old = current.remote.item;
      // Metadata may advance the validator only when the content baseline matches.
      const sameContent =
        old.validator === result.previousValidator &&
        old.contentRevision === result.item.contentRevision;
      this.tabs.set(path, {
        ...current,
        remoteSave: previousStatus,
        remote: {
          ...current.remote,
          item: {
            ...old,
            parents: result.item.parents,
            ...(sameContent
              ? {
                  validator: result.item.validator,
                  revision: result.item.revision,
                }
              : {}),
          },
        },
      });
      this.emitChange();
    });
    const pending = work.then(
      () => true,
      () => false,
    );
    if (tab) this.remoteWrites.set(path, pending);
    try {
      await work;
    } catch (error) {
      if (error === 'unconfirmed') this.remoteMoveUnconfirmed.add(path);
      throw error;
    } finally {
      if (this.remoteWrites.get(path) === pending)
        this.remoteWrites.delete(path);
      const current = this.tabs.get(path);
      if (current?.remoteSave?.phase === 'saving') {
        this.tabs.set(path, { ...current, remoteSave: previousStatus });
        this.emitChange();
      }
    }
  }

  public reloadRemoteDocument(path: string, document: RemoteDocument): boolean {
    if (
      remoteDocumentPath(document) !== path ||
      this.hasUnconfirmedRemoteSave(path)
    )
      return false;
    const model = this.models.get(path),
      tab = this.tabs.get(path);
    if (!model || !tab) return false;
    model.setValue(document.content);
    const { content: _content, ...remote } = document;
    this.tabs.set(path, {
      ...tab,
      remote,
      remoteSave: undefined,
      remoteRecovery: undefined,
    });
    this.recordSavedVersion(
      path,
      model,
      document.content,
      model.getAlternativeVersionId(),
    );
    this.refreshRemoteAccess();
    return true;
  }

  /**
   * Export an active file to HTML
   *
   * @param content - the HTML content
   * @returns
   */
  public exportToHTML(content: string) {
    this.bridge.send('to:html:export', { content });
  }

  /**
   * Export an active file to PDF
   *
   * @param content - the HTML content
   * @returns
   */
  public exportToPDF(content: string) {
    this.bridge.send('to:pdf:export', { content });
  }

  // ---------------------------------------------------------------------
  // Session persistence
  // ---------------------------------------------------------------------

  /**
   * Inject a getter for the currently-open workspace folder path. The
   * composition root wires this to `FileTreeManager.treeRoot` so
   * `serializeSession()` can include `workspaceRoot` without FileManager
   * holding a direct reference to FileTreeManager.
   */
  public setWorkspaceRootGetter(fn: () => string | null): void {
    this.workspaceRootGetter = fn;
  }

  /**
   * Inject a getter for the AI Assistant right-sidebar view state
   * (open + size). The composition root wires this to UIStateContext
   * so `serializeSession()` can include the `assistant` block without
   * FileManager holding a direct reference to React state.
   */
  public setAssistantStateGetter(fn: () => AssistantViewState | null): void {
    this.assistantStateGetter = fn;
  }

  /**
   * Public trigger used by UIStateContext when the right-sidebar
   * open/size changes. Re-uses the existing debounced session save
   * pipeline so AI Assistant view-state churn coalesces with tab
   * churn rather than racing it.
   */
  public notifyAssistantStateChanged(): void {
    this.scheduleSessionSave();
  }

  /**
   * Inject a getter for the user's `sessionRestore` setting. Wired by
   * the composition root to `SettingsProvider.getSetting('sessionRestore')`.
   * When the getter returns `false`, `scheduleSessionSave` and
   * `restoreSession` short-circuit and neither writes nor reads the
   * persisted file.
   */
  public setSessionEnabledGetter(fn: () => boolean): void {
    this.sessionEnabledGetter = fn;
  }

  /**
   * Block `scheduleSessionSave()` until `restoreSession()` runs. Used
   * by the web composition root around `seedUntitled` so a 300 ms
   * debounce can't fire ahead of the async bootstrap and overwrite
   * the persisted session.
   */
  public suspendSessionSaves(): void {
    this.sessionSaveSuspended = true;
  }

  /**
   * Returns true if session persistence is currently active. Falls back
   * to `true` when no getter is registered so first-boot writes (before
   * settings land) aren't silently dropped.
   */
  private isSessionEnabled(): boolean {
    return this.sessionEnabledGetter ? this.sessionEnabledGetter() : true;
  }

  /**
   * Snapshot the current tab/view state for persistence. The active
   * tab's freshest cursor/scroll is captured here (rather than relying
   * solely on the switch-out capture in `activateFile`) so a quit
   * without a final tab switch still records where the user was.
   */
  public serializeSession(): SessionPayload {
    // Skip view-state capture when the active tab is a diff tab —
    // Monaco's saveViewState would return the state of whatever
    // file tab was underneath the overlay, not the diff itself.
    const activeInfo = this.activeFile
      ? this.tabs.get(this.activeFile)
      : undefined;
    const activeIsDiff = activeInfo && (activeInfo.kind ?? 'file') === 'diff';
    if (this.activeFile && !activeIsDiff) {
      const state = this.mkeditor.saveViewState();
      if (state) this.viewStates.set(this.activeFile, state);
    }

    const tabs: SessionTab[] = [];
    for (const info of this.tabs.values()) {
      // Diff tabs are ephemeral pop-outs from in-memory tool
      // confirmations — relaunching after the tool already accepted
      // / rejected would leave a stale tab with no way to interact.
      // Filter them out of the persisted snapshot.
      if (
        (info.kind ?? 'file') === 'diff' ||
        (isRemotePath(info.path) && !info.remote)
      )
        continue;
      const viewState = this.viewStates.get(info.path) ?? null;
      const tab: SessionTab = {
        path: info.path,
        name: info.name,
        viewState,
      };
      if (info.remote) {
        if (!this.isSessionEnabled()) continue;
        const pending =
          this.remoteUnconfirmed.get(info.path) ??
          this.remoteSaveSnapshots.get(info.path);
        tab.remote = {
          epoch: this.recoveryEpoch,
          sequence: this.editSequences.get(info.path) ?? 0,
          document: {
            ...info.remote,
            content: this.models.get(info.path)?.getValue() ?? '',
          },
          baseline: this.originals.get(info.path) ?? '',
          dirty: this.dirtyByPath.get(info.path) ?? false,
          ...(pending
            ? {
                pendingSave: {
                  operationId: pending.operationId,
                  content: pending.content,
                  validator: pending.document.item.validator ?? '',
                },
              }
            : {}),
        };
      }
      if (info.path.startsWith('untitled-')) {
        // Persist scratch content only when non-empty; empty untitled
        // tabs are noise and shouldn't survive a relaunch.
        const content = this.models.get(info.path)?.getValue() ?? '';
        if (content.length > 0) tab.untitledContent = content;
      }
      tabs.push(tab);
    }

    // If the currently active tab is a diff tab, don't persist it as
    // the active file — the relaunched session would otherwise try
    // to focus a tab that's about to be filtered out. Fall back to
    // the first surviving tab, or null when there are none.
    let activeFile = this.activeFile;
    if (
      activeIsDiff ||
      (isRemotePath(activeFile) && !tabs.some((tab) => tab.path === activeFile))
    ) {
      activeFile = tabs.length > 0 ? tabs[0].path : null;
    }

    const payload: SessionPayload = {
      version: 3,
      tabs,
      activeFile,
      workspaceRoot: this.workspaceRootGetter?.() ?? null,
    };
    if (!this.isSessionEnabled() || this.sessionSaveSuspended)
      payload.restoreEnabled = false;
    if (this.cloudAcknowledgements.size)
      payload.cloudAcknowledgements = [...this.cloudAcknowledgements];
    if (this.sessionClearToken && this.resumeAfterClear)
      payload.resumeAfterClear = this.sessionClearToken;
    const assistant = this.assistantStateGetter?.();
    if (assistant) payload.assistant = assistant;
    return payload;
  }

  /**
   * Replay a persisted session. Untitled tabs are recreated in-place
   * from `untitledContent`; real-file tabs use the pre-loaded contents
   * shipped in the envelope (no per-file IPC round-trip needed).
   * Idempotent — subsequent calls in the same FileManager lifetime
   * are no-ops.
   */
  public restoreSession(envelope: SessionRestoreEnvelope): void {
    if (this.restored) return;
    this.restored = true;
    // Unblock pending edits regardless of what the envelope carries.
    // Even a null/empty session means bootstrap is over and future
    // user-initiated changes should persist normally. Disabled-by-
    // setting is handled separately by `isSessionEnabled()` inside
    // `scheduleSessionSave`.
    this.sessionSaveSuspended = false;
    // When session restore is disabled, the envelope is still received
    // (main / WebFileBridge always emit one) but we drop it on the
    // floor. Marking `restored = true` above ensures a later toggle
    // doesn't retroactively replay the now-stale envelope.
    if (!this.isSessionEnabled()) return;

    const { session, contents } = envelope;
    if (!session || session.tabs.length === 0) return;
    const protectedPaths = new Set(
      [...this.tabs.keys()].filter(
        (path) => this.dirtyByPath.get(path) || this.remoteWrites.has(path),
      ),
    );
    const protectedActive =
      this.activeFile && protectedPaths.has(this.activeFile)
        ? this.activeFile
        : null;

    this.restoring = true;
    // Models we evicted during reconciliation. Kept alive until *after*
    // `activateFile` swaps Monaco onto a survivor — disposing before
    // the swap would put Monaco on a disposed model briefly and Monaco
    // doesn't recover cleanly from that.
    const evictedModels: editor.ITextModel[] = [];
    try {
      // Reconcile current state to match the session exactly. Web boot
      // pre-seeds `untitled-1` before bootstrap fires this restore; if
      // the persisted session didn't include that tab, it would
      // otherwise linger and land in the next save. Real-file tabs
      // suffer the same fate if the user manually opened files between
      // the previous save and this restore.
      const desiredPaths = new Set([
        ...session.tabs.map((t) => t.path),
        ...protectedPaths,
      ]);
      for (const path of [...this.tabs.keys()]) {
        if (desiredPaths.has(path)) continue;
        const mdl = this.models.get(path);
        if (mdl) evictedModels.push(mdl);
        this.models.delete(path);
        this.originals.delete(path);
        this.tabs.delete(path);
        this.viewStates.delete(path);
        this.detachTabTracking(path);
      }
      // If the active path was just evicted, null it out so the
      // `activateFile` call below sees `previousPath = null` and skips
      // saving a view state under a path we no longer track. This also
      // means the upcoming `setModel` is the first time Monaco hears
      // about the new model — clean transition, no stale-state mixing.
      if (this.activeFile && !desiredPaths.has(this.activeFile)) {
        this.activeFile = null;
      }
      if (this.lastEditableFile && !desiredPaths.has(this.lastEditableFile)) {
        this.lastEditableFile = null;
      }

      // Advance the untitled counter past every restored synthetic id so
      // a new "Untitled N" created later doesn't collide.
      for (const tab of session.tabs) {
        if (tab.path.startsWith('untitled-')) {
          const n = parseInt(tab.path.slice('untitled-'.length), 10);
          if (Number.isFinite(n) && n >= this.untitledCounter) {
            this.untitledCounter = n + 1;
          }
        }
      }

      // Build models + tabs + view-state cache in one pass. No
      // activation yet — that comes at the end.
      //
      // If a tab already exists (e.g. a seeded `untitled-1` that the
      // session also tracks), update the existing model's content to
      // match the session's saved value rather than skipping. The
      // session is the source of truth.
      for (const tab of session.tabs) {
        if (protectedPaths.has(tab.path)) {
          const previousDraft = tab.remote?.dirty
            ? tab.remote.document.content
            : tab.untitledContent;
          if (
            previousDraft &&
            previousDraft !== this.models.get(tab.path)?.getValue()
          )
            this.createLocalCopy(previousDraft);
          continue;
        }
        if (tab.remote) {
          const cached = tab.remote;
          if (cached.document.operationId && !cached.pendingSave)
            this.noteCloudOperation(cached.document.operationId);
          const { content, ...remote } = cached.document;
          const model =
            this.models.get(tab.path) ??
            editor.createModel(
              cached.dirty ? cached.baseline : content,
              'markdown',
            );
          this.models.set(tab.path, model);
          this.originals.set(tab.path, cached.baseline);
          this.tabs.set(tab.path, {
            path: tab.path,
            name: tab.name,
            dirty: cached.dirty,
            remote,
            remoteRecovery: { status: 'waiting' },
          });
          this.trackTab(tab.path, model);
          if (cached.dirty && model.getValue() !== content)
            model.setValue(content);
          if (cached.pendingSave) {
            const pending = cached.pendingSave;
            this.remoteUnconfirmed.set(tab.path, {
              document: {
                ...cached.document,
                item: { ...remote.item, validator: pending.validator },
                content: pending.content,
              },
              content: pending.content,
              model,
              operationId: pending.operationId,
              version:
                model.getValue() === pending.content
                  ? model.getAlternativeVersionId()
                  : -1,
            });
            this.tabs.set(tab.path, {
              ...this.tabs.get(tab.path)!,
              remoteSave: { phase: 'unconfirmed', error: 'unconfirmed' },
            });
          }
          if (tab.viewState) this.viewStates.set(tab.path, tab.viewState);
          continue;
        }
        const content = tab.path.startsWith('untitled-')
          ? (tab.untitledContent ?? '')
          : (contents[tab.path] ?? '');

        const existing = this.models.get(tab.path);
        if (existing) {
          if (existing.getValue() !== content) existing.setValue(content);
          this.originals.set(tab.path, content);
          if (tab.viewState) {
            this.viewStates.set(
              tab.path,
              tab.viewState as editor.ICodeEditorViewState,
            );
          }
          // Re-baseline so the restored tab opens clean — the
          // setValue above may have bumped the alt-version counter.
          this.trackTab(tab.path, existing);
          // Preserve any updated display name from the session.
          this.tabs.set(tab.path, {
            path: tab.path,
            name: tab.name,
            dirty: false,
          });
          continue;
        }

        const model = editor.createModel(content, 'markdown');
        this.models.set(tab.path, model);
        this.originals.set(tab.path, content);
        this.trackTab(tab.path, model);
        if (tab.viewState) {
          this.viewStates.set(
            tab.path,
            tab.viewState as editor.ICodeEditorViewState,
          );
        }
        this.tabs.set(tab.path, {
          path: tab.path,
          name: tab.name,
          dirty: false,
        });
      }

      // Existing models may have been seeded in a different tab order.
      // Restore the saved order instead of retaining Map insertion history.
      this.tabs = new Map(
        [
          ...new Set([
            ...session.tabs.map((tab) => tab.path),
            ...this.tabs.keys(),
          ]),
        ].map((path) => [path, this.tabs.get(path)!]),
      );

      // Pick what to activate. Prefer the persisted active file;
      // fall back to the first tab if the persisted active is gone.
      let toActivate: string | null = protectedActive ?? session.activeFile;
      if (!toActivate || !this.tabs.has(toActivate)) {
        toActivate = this.tabs.keys().next().value ?? null;
      }
      if (toActivate) {
        const info = this.tabs.get(toActivate);
        // Even when the same seeded tab remains active, restore its saved
        // cursor/scroll state instead of retaining the placeholder view.
        this.activeFile = null;
        this.activateFile(toActivate, info?.name);
      } else {
        this.emitChange();
      }
    } finally {
      this.restoring = false;
      // Now safe to free evicted models. Monaco's current model is
      // whichever survivor `activateFile` just attached. Disposing
      // earlier risks the disposed-then-reattach race Monaco doesn't
      // handle cleanly.
      for (const mdl of evictedModels) mdl.dispose();
    }
    this.checkRecoveredRemoteDocuments();
  }

  /**
   * Debounced trigger that ships the current session to main. Wired
   * into every mutating method (addTab/closeTab/activateFile/...) so
   * structural changes persist within ~300 ms of the last edit. Skipped
   * during `restoreSession` so a freshly-replayed session doesn't
   * round-trip itself back to disk.
   */
  public scheduleSessionSave(): void {
    if (this.restoring) return;
    if (this.sessionSaveSuspended) return;
    if (!this.isSessionEnabled()) return;
    if (this.sessionClearToken) this.resumeAfterClear = true;
    if (!this.debouncedSessionSave) {
      this.debouncedSessionSave = debounce(() => {
        // Re-check on flush: the user may have flipped the setting off
        // during the debounce window, OR a bootstrap suspension may
        // still be in flight (a slow async restoreSession has yet to
        // clear the suspend). The persisted file is left untouched so
        // a later flip back on / restoreSession resumes the prior state.
        if (this.sessionSaveSuspended) return;
        if (!this.isSessionEnabled()) return;
        this.sendSessionCheckpoint();
      }, 300);
    }
    this.debouncedSessionSave();
  }
}
