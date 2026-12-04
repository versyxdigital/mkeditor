# MKEditor — Architecture

This document describes how MKEditor is put together internally: how the two execution contexts (Electron main + renderer) interact, what each subsystem owns, and the data flows for the main user journeys (boot, edit/preview, save, open, export, settings change, language change). For a quick orientation see [AGENTS.md](../AGENTS.md); for build/run see [CONTRIBUTING.md](../CONTRIBUTING.md).

## 1. High-Level Picture

```
┌───────────────────────────────────────────────────────────────────────────┐
│                          Electron Main Process                            │
│  ┌──────────┐  ┌──────────┐  ┌──────────────┐  ┌────────────────────────┐ │
│  │ main.ts  │  │ AppMenu  │  │ AppSettings  │  │ AppStorage             │ │
│  │  - BW    │  │  - tray  │  │  - load/save │  │  - file dialogs        │ │
│  │  - logs  │  │  - menu  │  │  - merge     │  │  - PDF print (offscr.) │ │
│  │  - auto- │  └─────┬────┘  │  - notify    │  │  - dir tree            │ │
│  │   update │        │       └──────┬───────┘  │  - rename/delete/props │ │
│  │  - mked://       v               v          └──────────┬─────────────┘ │
│  └────┬─────┘   ┌───────────────────────────────────────┐ │               │
│       │         │              AppBridge                │<┘               │
│       │         │  ipcMain.on(to:*)  ipcMain.handle(*)  │                 │
│       │         └──┬─────────────────────────────────┬──┘                 │
│       │            │ from:* (webContents.send)       │                    │
└───────┼────────────┼─────────────────────────────────┼────────────────────┘
        │            v                                 │  IPC (whitelisted)
        │   ┌─────────────────────────────────────────┐│
        │   │             preload.ts (isolated)       ││
        │   │  exposes:  window.executionBridge       ││
        │   │            window.mked  window.logger   ││
        │   └────────────────────┬────────────────────┘│
        │                        │                     │
┌───────┼────────────────────────┼─────────────────────┼────────────────────┐
│       │       Renderer Process │ (Chromium + bundled webpack output)      │
│       │                        v                                          │
│       │   ┌──────────────────────────────────────────┐                    │
│       │   │              index.ts (boot)             │                    │
│       │   │  icons → i18n → Dispatcher → Editor      │                    │
│       │   │  → mount <App> → onEditorReady wires     │                    │
│       │   │  Providers + (BridgeManager if desktop)  │                    │
│       │   └──┬───────────────┬──────────────┬────────┘                    │
│       │      │               │              │                             │
│       │      v               v              v                             │
│  ┌────┴─────────────┐  ┌──────────────┐  ┌──────────────────────────────┐ │
│  │  EditorManager   │  │ BridgeMgr    │  │ React tree (src/browser/     │ │
│  │  - Monaco (1)    │  │  - FileMgr   │  │   react/)                    │ │
│  │  - watch loop    │  │  - FileTreeMgr│ │  - App + Navbar + TabBar +   │ │
│  │  - dispatcher    │  │  - bridge    │  │    Workspace + EditorHost +  │ │
│  │    .render()     │  │    listeners │  │    PreviewPane + EditorToolbar│ │
│  └────────┬─────────┘  └──────┬───────┘  │  - 5 Modals + sonner Toaster │ │
│           │                   │          │  - Contexts wrap managers via│ │
│           v                   v          │    useSyncExternalStore      │ │
│   ┌──────────────────────────────────────│  - Module-level *External    │ │
│   │  Providers (Settings, ExportSettings,│    seams for non-React calls │ │
│   │  Commands, Completion, MkedLink)     └──────────────────────────────┘ │
│   │   - subscribe / getSnapshot / updateSetting / setPersistHandler       │ │
│   └────────────────────────────────────────────────────────────────────────┤
│                                                                           │
│   Markdown (markdown-it + extensions)  ─►  PreviewPane #preview-content   │
│   HTMLExporter (CDN-styled)            ─►  to:html / to:pdf or web export │
└───────────────────────────────────────────────────────────────────────────┘
```

## 2. Process Boundaries

### Main process (`src/app/`)

`AppBridge` owns a window-scoped `LocalFileWatcher` for local desktop files. The renderer publishes loaded explorer directories and open local tab paths through `to:files:watch`; main accepts only the selected workspace and previously authorized files. Native directory events are debounced and reconciled against lossless filesystem identities, with focus reconciliation as a fallback. Scans are bounded and do not recurse into unopened repository folders. Watch handles and subscriptions are released on workspace changes, tab closure and window disposal.

On Windows, native subtree subscriptions replace separate descendant watch handles, which would otherwise block renaming an ancestor folder. Event filtering still limits reconciliation to loaded folders and open files. Other platforms watch the relevant directories individually without a recursive scan.

`from:files:changed` carries directory listings, verified renames and missing paths. Listings preserve already loaded subtrees. Verified renames migrate models, undo history, view state, explorer expansion and native save grants. Deleted, replaced or ambiguous open paths become dirty untitled drafts using the existing session format; Save As chooses their next destination. Native mutations suspend reconciliation, and committed workspace batch writes refresh known file identities so MKEditor does not mistake its own atomic writes for external replacements. Ordinary saves open existing files without creation and verify the opened file identity before writing.

This watches local desktop file structure. It does not automatically replace editor text when another application edits a file in place. Browser filesystem access retains its existing behavior.

Runs Node. Owns:

- `BrowserWindow` lifecycle, single-instance lock, OS file associations (`.md`), tray, app menu.
- Native file-open requests resolve second-instance relative arguments against the originating instance's working directory. Missing, unreadable and non-file targets produce a localized error notification without changing the active document or authorizing a save destination.
- Three sibling JSON files under `~/.mkeditor/`:
  - `settings.json` — editor + export preferences (read / validate / merge-defaults / save via [AppSettings](../src/app/lib/AppSettings.ts)).
  - `session.json` — tabs, active tab, workspace folder, per-tab cursor / scroll / folding (atomic tmp + rename writes via [AppSession](../src/app/lib/AppSession.ts)).
  - `assistant.json` — AI Assistant non-secret config (`enabled`, `model`, `baseUrl`) + persisted conversation history via [AssistantConfig](../src/app/lib/AssistantConfig.ts), with the `keys` section managed by [AssistantKeyStore](../src/app/lib/AssistantKeyStore.ts) (Electron `safeStorage`-encrypted; plaintext keys never cross IPC).
- File system access for the editor: open/save dialogs, open path, directory tree, create/rename/delete file or folder, properties.
- Explorer moves use verified canonical parents. On `EXDEV`, `AppStorage.moveItem` copies through file descriptors, retains the source and returns `cross_device_conflict`; it cannot atomically exclude an edit between copying and source removal. Both locations refresh, tabs and save authorizations stay at the source, and the localized error explains that both copies were kept.
- HTML export (writes the renderer-built HTML to disk) and PDF export (offscreen `BrowserWindow.printToPDF`).
- `mked://` custom protocol: registered as privileged in [main.ts](../src/app/main.ts:52-63); on a request, [AppBridge.handleMkedUrl](../src/app/lib/AppBridge.ts:257) parses `mked://open?path=…` and routes through `AppStorage.openActiveFile`.
- Auto-update polling via `electron-updater`. Update events propagate as `from:notification:display` toasts with i18n keys.
- `electron-log` to `~/.mkeditor/main.log` (truncated each launch).

### Renderer process (`src/browser/`)

`SettingsProvider` persists `editorVisible` and `assistantAutoOpenFiles` alongside existing editor preferences. The toolbar's preview-only toggle collapses the editor panel without unmounting Monaco, preserving models, undo history and the previous split width. AI Settings controls automatic opening of newly created files; both the native `create_file` handler and renderer template tool honor that choice, while explorer creation keeps opening files normally.

Runs in Chromium with `contextIsolation: true` and `nodeIntegration: false`. Owns:

- Monaco editor + markdown-it preview.
- All UI state (tabs, file tree, settings UI, modals, splits, themes).
- i18n via i18next (loaded over `fetch`).
- Communicates with main _only_ through whitelisted IPC channels via `window.executionBridge`.

### Preload (`src/app/preload.ts`)

Runs in an isolated world. Exposes three objects on `window`:

- `executionBridge` — `{ send, receive }` with whitelists for `to:*` (renderer → main) and `from:*` (main → renderer).
- `mked` — synchronous and invoke-style helpers used by the link provider, locale lookup, and path resolution.
- `logger` — forwards renderer logs to `electron-log` via `ipcRenderer.send('log', …)`.

The channel whitelists are the **canonical contract** between the two processes; see [preload.ts:15-53](../src/app/preload.ts#L15-L53).

## 3. Renderer Module Map

The renderer has two halves: the **managers** (data + IPC, no React) under `src/browser/core/` + the seam files in `src/browser/`, and the **React tree** (UI + presentation) under `src/browser/react/`.

```
src/browser/
├── index.ts                       composition root — mounts <App>, constructs managers,
│                                  wires the persist-handler callbacks
├── i18n.ts                        i18next bundle loader + data-i18n walker (splash only)
├── icons.ts                       FontAwesome registry
├── dom.ts                         small constant map (editor / preview / scroll meta) used by
│                                  non-React modules (HTMLExporter, ScrollSync, LineNumber)
├── notify.ts                      sonnerToast(level, msg) — neutral seam shared by React +
│                                  non-React callers (BridgeListeners)
├── splash.ts                      showSplashScreen + fade helpers (boot-time)
├── menuDispatch.ts                dispatchMenuActionExternal / registerMenuActionDispatcher
│                                  — module-level seam from <TitleBar> into App.tsx's
│                                  resolver (mirrors openModalExternal pattern)
├── util.ts                        debounce, getExecutionBridge, syncPreviewToExportSettings
├── config.ts                      default EditorSettings + ExportSettings
├── version.ts                     generated at build from package.json
│
├── views/index.html               minimal shell: splash overlay, #react-root mount, bottom
│                                  <nav> with #editor-functions and #bottom-toolbar-right
│                                  portal hosts. All Tailwind-styled.
├── assets/                        SCSS partials (base, editor, preview, sidebar, tabs,
│                                  darkmode) + intro.ts (welcome markdown)
│
├── core/  (managers — data + IPC, no React)
│   ├── EditorManager.ts           Monaco lifecycle + watch loop (dispatches editor:render)
│   ├── Markdown.ts                markdown-it instance with all extensions
│   ├── FileManager.ts             tab model map + open/close (with prompt seam) + reorder
│   ├── FileTreeManager.ts         tree model + bridge plumbing (no DOM build now)
│   ├── BridgeManager.ts           desktop-only orchestrator (FileManager + FileTreeManager)
│   ├── BridgeListeners.ts         registerBridgeListeners(): from:* dispatch
│   ├── HTMLExporter.ts            CDN-styled standalone HTML export
│   ├── completion/                fenced block + list marker logic
│   ├── mappings/                  editor command table + explorer context menu items
│   └── providers/
│       ├── SettingsProvider.ts         Monaco options + theme; subscribe/getSnapshot/
│       │                              updateSetting + setPersistHandler
│       ├── ExportSettingsProvider.ts   live preview style + debounced persist (same surface)
│       ├── CommandProvider.ts          Monaco actions + chord keys (drives toolbar popovers
│       │                              via a registered setOpenDropdown callback)
│       ├── CompletionProvider.ts       regex-triggered fenced block proposals
│       └── MkedLinkProvider.ts         markdown-relative-link → mked://
│
├── events/
│   ├── Dispatcher.ts              minimal EventTarget-like base
│   └── EditorDispatcher.ts        wraps it: render(), setTrackedContent(), message()
│
├── extensions/
│   ├── editor/{WordCount,ScrollSync}.ts
│   └── renderer/{AlertBlock,LineNumber,LinkTarget,ImageStyle,TableStyle}.ts
│
├── interfaces/
│   ├── Bridge.ts        ContextBridgeAPI ({ send, receive })
│   ├── Completion.ts    CompletionItem, Matcher
│   ├── Dispatcher.ts    Dispatcher, ListenerEvent
│   ├── Editor.ts        EditorSettings, ExportSettings, SettingsFile, EditorCommand
│   ├── File.ts          File, FileProperties, RenamedPath
│   └── Providers.ts     Providers / EditorProviders / BridgeProviders
│
└── react/  (UI — React 19 + shadcn/ui + Tailwind v4)
    ├── App.tsx                    top-level composition: providers + chrome + modals
    ├── lib/utils.ts               cn() helper (shadcn default)
    ├── styles/tailwind.css        @tailwind + theme tokens (light + [data-theme='dark'])
    ├── hooks/
    │   ├── useTranslation.ts      thin i18next.on('languageChanged') wrapper
    │   ├── useCounts.ts           word/character count from editor:render
    │   └── useNotify.ts           re-exports sonnerToast from src/browser/notify.ts
    ├── contexts/
    │   ├── ManagersContext.tsx    provides editor / file / tree / bridge / providers
    │   ├── SettingsContext.tsx    useSyncExternalStore over SettingsProvider
    │   ├── ExportSettingsContext.tsx     same for ExportSettingsProvider
    │   ├── FilesContext.tsx       useSyncExternalStore over FileManager
    │   ├── FileTreeContext.tsx    useSyncExternalStore over FileTreeManager
    │   ├── UIStateContext.tsx     sidebar open/closed + toggle
    │   ├── ModalsContext.tsx      open/closeModal('settings'|'shortcuts'|...) + the
    │   │                          openModalExternal seam used by BridgeListeners +
    │   │                          CommandProvider keybindings
    │   ├── PromptsContext.tsx     Dialog-driven prompt/confirm; openPromptExternal /
    │   │                          confirmExternal / promptExternal seams used by
    │   │                          FileManager.closeTab + explorerContextMenu
    │   ├── PropertiesContext.tsx  FileProperties modal state + showPropertiesExternal
    │   └── WindowContext.tsx      useWindowControls() over BridgeManager's isMaximized
    │                              observable + minimize/maximize/close/toggleFullscreen
    │                              methods. NOOP fallback on web + pre-bridge boot.
    ├── components/
    │   ├── TitleBar.tsx          VSCode-style top strip: logo + File/Edit/View/Help
    │   │                          dropdowns + min/max/close on Windows/Linux desktop.
    │   │                          CSS drag region with `WebkitAppRegion: drag` on the
    │   │                          shell and `no-drag` on every interactive child.
    │   │                          Hidden on macOS (native menu owns that surface);
    │   │                          web renders logo + menus only.
    │   ├── TitleBar.menu.tsx      one Radix DropdownMenu per MenuGroup; items dispatch
    │   │                          through `dispatchMenuActionExternal` (menuDispatch.ts).
    │   ├── Navbar.tsx             second-row chrome (sidebar toggle, file name,
    │   │                          cog, help) — shadcn Tooltip for icon hints
    │   ├── TabBar.tsx             native HTML5 DnD reorder; close button → FileManager
    │   ├── Sidebar.tsx, FileTreePanel.tsx     file explorer
    │   ├── Workspace.tsx          react-resizable-panels editor/preview split
    │   ├── EditorHost.tsx         Monaco mount (single useEffect, never re-mounted)
    │   ├── EditorToolbar.tsx      shadcn Button toolbar (bold/italic/lists/...);
    │   │                          alert/code/tables Popovers
    │   ├── PreviewPane.tsx        subscribes to editor:render; writes Markdown.render
    │   │                          into #preview-content innerHTML
    │   ├── BottomToolbarRight.tsx darkmode shadcn Switch + build chip → AboutModal
    │   ├── DocumentStatus.tsx      word/character counts in the combined 38px formatting/status footer
    │   ├── Icon.tsx               FontAwesome SVG wrapper (no MutationObserver)
    │   ├── modals/
    │   │   ├── SettingsModal.tsx       shadcn Switch/Select/Checkbox/Input
    │   │   ├── ExportSettingsModal.tsx same
    │   │   ├── AboutModal.tsx, ShortcutsModal.tsx, PropertiesModal.tsx
    │   └── ui/                    shadcn copy-in primitives (Dialog, ContextMenu,
    │                              DropdownMenu, Popover, Tooltip, Switch, Select,
    │                              Checkbox, Input, Label, Button)
```

### Provider attachment

There are two "manager" classes, each with a generic `provide<T>(key, instance)` that mutates a typed map:

```ts
// EditorManager.providers: EditorProviders
//   bridge, commands, completion, settings, exportSettings

// BridgeManager.providers: BridgeProviders
//   settings, commands, completion, exportSettings
```

This is the only DI surface — there's no container. Order in [index.ts](../src/browser/index.ts) matters: providers are constructed, attached to the editor, then (desktop) the bridge is constructed and the _same_ provider instances are re-attached to it.

After the bridge is up, the composition root calls `settings.setPersistHandler(s => bridgeManager.saveSettingsToFile(s))` and the same for `exportSettings` — providers persist directly through a callback rather than firing an event.

### Manager ↔ React seam

Managers do not import React or Radix; React does not own data or IPC. The two sides communicate through three patterns:

1. **`useSyncExternalStore` over a manager observable surface.** Each manager exposing reactive state implements `subscribe(listener) → unsubscribe` + `getSnapshot()` returning a stable reference (only re-built on emit). `FilesContext`, `FileTreeContext`, `SettingsContext`, `ExportSettingsContext` all read this way; React re-renders only on emits.
2. **Module-level callback seams (`*External` functions).** Non-React callers reach the React tree through plain functions: `openModalExternal`, `openPromptExternal` / `confirmExternal` / `promptExternal`, `showPropertiesExternal`, `sonnerToast`. Each is a `let` in its owning module that React's `<App>` installs at first render via a one-off `register*` call inside a sentinel component. `BridgeListeners.from:modal:open`, `from:path:properties`, `from:notification:display`, `FileManager.closeTab`, and the explorer context-menu actions all use these.
3. **Imperative refs.** The shared `workspaceGroupRef` (`react-resizable-panels` Group) is passed from `<App>` to both `<Workspace>` and `<EditorToolbar>` so the split-reset button can call `setLayout({...})` without a DOM bridge.

### Custom event bus

[EditorDispatcher](../src/browser/events/EditorDispatcher.ts) is a tiny `EventTarget`-like that decouples Monaco's watch loop from the React tree:

- `editor:render` — fired by `EditorManager.watch` after a debounced re-render tick + by `FileManager.activateFile`; consumed by `<PreviewPane>` (writes `Markdown.render(...)` into `#preview-content.innerHTML`) and `useCounts` (recomputes word/character counts in the navbar).
- `editor:track:content` — fired when a file save / open updates the baseline; consumed by `EditorManager`'s watch loop to compare against current value.
- `message` — kept for completeness; not currently used in the React tree.

`editor:bridge:settings` was dropped in Phase 9 — settings persist via the `setPersistHandler` callback described above.

## 4. Key Data Flows

### 4.1 Boot (desktop)

```
main.ts (ready)
  ├─ create BrowserWindow + load dist/index.html
  ├─ instantiate AppSettings (reads/repairs ~/.mkeditor/settings.json)
  ├─ instantiate AppBridge.register() (binds ipcMain.on('to:*'))
  ├─ instantiate AppMenu.register() (sends from:* on menu clicks)
  ├─ build tray
  ├─ register mked:// scheme
  └─ on did-finish-load:
       send 'from:theme:set'    (system theme or stored darkmode)
       send 'from:settings:set' (the merged settings file)
       AppStorage.openActiveFile(context, file?)  → 'from:file:opened'

Renderer (index.ts)
  ├─ icons.ts registers FA glyphs
  ├─ initI18n(mode) — prepareBindings, prefetch combined bundle, init i18next,
  │                   apply translations (splash <h1>), set <html lang>
  ├─ new EditorDispatcher
  ├─ new EditorManager({mode, dispatcher})  (no Monaco yet — that's <EditorHost>'s job)
  ├─ createRoot(#react-root).render(<App initialManagers={...} onEditorReady=…/>)
  │     React mounts the full provider tree synchronously; <ModalsBridge>,
  │     <PromptsBridge>, <PropertiesBridge> install the module-level seams.
  ├─ <EditorHost> useEffect runs:
  │     editorManager.create({mount, watch:true})  → monaco.editor.create(...)
  │     onReady() callback fires…
  └─ onEditorReady() in index.ts:
       ├─ provide SettingsProvider, ExportSettingsProvider, CommandProvider,
       │         CompletionProvider on editorManager
       ├─ desktop only:
       │   ├─ new BridgeManager → registers from:* listeners
       │   ├─ attach providers to BridgeManager
       │   ├─ wire settings.setPersistHandler(s => bridge.saveSettingsToFile(s))
       │   │  and the same for exportSettings
       │   ├─ new MkedLinkProvider(mkeditor)
       │   ├─ editorManager.updateBridgedContent({init:true})
       │   └─ override window.setLanguage to flow through the bridge
       └─ setReactManagers(prev => ({...prev, bridgeManager, fileManager, ...}))
           ↑ pushes the now-attached providers back into React state so
             SettingsContext / ExportSettingsContext / FilesContext re-
             subscribe with the live managers.
       └─ showSplashScreen({duration:750}) — fades splash + bottom nav in.
```

### 4.2 Boot (web)

Same as above minus:

- No `executionBridge`, so `mode === 'web'`.
- React renders the sidebar collapsed by default (`initialSidebarOpen = false`); delete-content button shown in `<EditorToolbar>`.
- `SettingsProvider`/`ExportSettingsProvider` read from `localStorage` instead of receiving via `from:settings:set`. Neither has a registered `persistHandler` — `persist()` falls through to localStorage.
- `EditorManager` reads `mkeditor-content` from `localStorage` as initial editor content (falls back to `welcomeMarkdown`).
- `updateBridgedContent` writes back to `localStorage` on each debounced change.
- `onEditorReady` still calls `setReactManagers(prev => ({...prev}))` to force a React re-read so the now-attached providers wire through to `SettingsContext` / `ExportSettingsContext`.

### 4.3 Edit → preview render

1. User types in Monaco.
2. `onDidChangeModelContent` fires in [EditorManager.watch](../src/browser/core/EditorManager.ts).
3. Debounced `updateBridgedContent()` runs (~250ms). `FileManager` publishes dirty state across all editable tabs so switching to a clean tab cannot disable quit protection. Web content persistence follows the session save pipeline.
4. `CompletionProvider.autoContinueListMarkers` runs synchronously if Enter was the last key.
5. `CompletionProvider.suggestOnValidInput` updates active proposal regex if user just typed `:::` or ` ``` `.
6. A single pending 150ms timer coalesces content-change bursts into `dispatcher.render()` while continuing to refresh during sustained typing. Disposal cancels pending render/bridge timers and listeners.
7. `<PreviewPane>` subscribes to `editor:render` and reads the active model's path for the rendering policy and local asset base. It reuses rendered HTML when the source and rendering policy are unchanged. When only task markers change in the same document, it updates the existing checkboxes to preserve focus and disclosure state. Other source or asset context changes replace the preview children and call `refreshLines()` to invalidate the ScrollSync line cache.
8. `useCounts` (in `<Navbar>`) also subscribes to `editor:render` and recomputes word/character counts from the latest editor value.
9. `LineNumber` extension stamped `class="has-line-data" data-line-start data-line-end` on rendered tokens so ScrollSync can find them.

Mermaid fences retain the code block's source-line attributes and encoded source. `PreviewPane` renders them asynchronously through the shared, lazily loaded `browser/mermaid.ts` renderer, also used by chat. A bounded cache per host reuses unchanged SVGs; source changes, theme changes and unmount abort obsolete work. Scroll mapping is refreshed after diagram layout. The renderer uses strict Mermaid configuration and sanitizes SVG before insertion; invalid definitions remain readable code.

### 4.4 Scroll sync

When `settings.scrollsync` is true and the editor scrolls:

1. `EditorManager.watch` reads `getVisibleRanges()[0].startLineNumber`.
2. Calls `ScrollSync(line, dom.preview.wrapper)`.
3. ScrollSync searches cached, sorted line elements within the preview using binary search, interpolates between neighbours, and adjusts `preview.scrollTop` using preview-relative coordinates. Assistant-message markers are excluded.

### 4.5 Save (desktop)

`Ctrl/Cmd+S` → AppMenu sends `from:file:save`; the title bar can call the same manager action directly.

- [FileManager](../src/browser/core/FileManager.ts) captures model identity, content, and alternative-version ID, then sends `to:file:save` with `{ content, file, openFile: false, requestId }`.
- `AppBridge` awaits the actual write and replies on `from:file:save-result` with `{ requestId, ok, path?, cancelled?, error? }`. Legacy uncorrelated callers remain supported. `AppStorage.writeTextFile` serializes menu and AI writes by canonical destination.
- `AppStorage` keeps canonical save destinations per window in main. Native opens, successful native Save As selections, verified local session restore and workspace-checked opens grant access; renderer path strings alone do not. An ordinary save to an unrecognized destination uses the native save dialog, and cancellation writes nothing. Grants follow successful main-process renames and moves, including folder descendants. Native-opened files remain saveable outside the workspace.
- The renderer updates only the captured model's saved baseline after acknowledgement. Edits made during the write stay dirty; late replies cannot reverse a rename. Save-and-close/workspace Save all preserve buffers on cancellation, failure, timeout, or additional edits.
- Web uses the same request/result contract through `WebFileBridge` and acknowledges only after the writable stream closes. Successful direct AI writes record their captured saved version through `FileManager.recordSavedVersion`.

### 4.6 Save As / new untitled

Same acknowledgement chain but with `to:file:saveas` and `{ content, requestId, excludedPaths }`. The picker destination is checked against other open document paths before writing. The result rekeys the captured source model, even if the user switched tabs while the dialog was open; it does not reopen or replace whichever tab happens to be active. Legacy callers may still pass a content string.

Successful `from:file:save-result` acknowledgements also insert the saved path into the current explorer tree through `FileTreeManager.addFileToTree`, since correlated saves do not emit `from:file:opened`. This makes new files visible immediately while preserving loaded subtrees. Failed/cancelled saves do not insert entries; paths outside the current workspace are ignored, and repeated saves do not create duplicates.

### 4.7 Open file

- From the menu: AppMenu sends `from:file:open` → renderer sends `to:file:open` → `AppStorage.showOpenDialog` → on selection, `setActiveFile` → `from:file:opened`.
- From the file tree: click on a file in [FileTreeManager](../src/browser/core/FileTreeManager.ts:197) calls `openFileFromPath(path)` → `FileManager.openFileFromPath` → `to:file:openpath` → `AppStorage.openPath` (handles directory or file).
- From `mked://`: `MkedLinkProvider` resolves the relative `.md` link, calls `window.mked.openMkedUrl('mked://open?path=…')`, which sends an IPC message to the main process; the protocol handler routes back through `AppBridge.handleMkedUrl` → `AppStorage.openActiveFile`.
- From OS double-click / Open With: main process resolves the file from `process.argv` (Windows) or the `open-file` event (macOS) and routes through `AppStorage.openActiveFile`.

### 4.8 File tree workflow

- User clicks **Open Folder** in the menu or empty-tree context menu → `to:folder:open` → native/browser picker → `from:folder:opened` with `{ path, tree, workspaceChange: true }`. Explicit selections require the workspace-switch flow even when different browser folders have the same name. Web stages handles until `to:workspace:set` confirms acceptance. Cancellation preserves the old root; acceptance cancels AI calls before adopting the new root. Unmarked stale listings outside the current root are ignored.
- Desktop main offers verified roots through `AppStorage.offerWorkspaceRoot` after a native selection or main-generated restore. Renderer acknowledgement can adopt only the current/offered root. Directory requests cannot authorize a root, and session saves cannot persist an unapproved root for the next launch.
- [FileTreeManager.buildFileTree](../src/browser/core/FileTreeManager.ts) updates its in-memory snapshot when receiving a new root or partial subtree, sorted directories-first by name. Each directory is registered in `directoryMap` so subsequent partial updates can be merged in place. Snapshot emit drives a React re-render via `FileTreeContext`.
- `<FileTreePanel>` renders the tree from `FileTreeContext`; expand state lives in component-local React state. Lazy-loading fires `fileTreeManager.requestDirectoryContents(path)` on first expand of a `hasChildren && !loaded` directory.
- Empty directories remain visible when no search is active, including after a lazy load confirms they have no children. Search still hides empty directories, and extension filtering still removes non-empty subtrees with no matching files.
- Right-click on any row populates `contextNode` from the closest `<li[data-path]>` and feeds it to [getContextMenuItems](../src/browser/core/mappings/explorerContextMenu.ts) inside a single top-level Radix `<ContextMenu>` wrapper. Items depend on whether you clicked empty space, a file, or a folder. Actions translate to `to:file:create`, `to:folder:create`, `to:file:rename`, `to:file:delete`, `to:file:properties`. Prompt + confirm flows go through `promptExternal` / `confirmExternal` (`PromptsContext`).
- Rename triggers `from:path:renamed` so that any open tab with the old path gets its model re-keyed in [BridgeListeners.ts](../src/browser/core/BridgeListeners.ts).

### 4.9 Export to HTML / PDF

The toolbar enables export after the preview renders the active editor model. It refreshes the preview before capturing its HTML so exports include edits made during the preview debounce. Both formats use the HTML export pipeline in [HTMLExporter.ts](../src/browser/core/HTMLExporter.ts):

- Parses the preview's outerHTML via `DOMParser`.
- Strips internal line-tracking attributes (`data-line-start`, `data-line-end`, `has-line-data`).
- If `withStyles`, injects the shared Markdown stylesheet plus highlight.js/KaTeX resources and print overrides.
- Applies `fontSize`, `lineHeight`, `backgroundColor`, `color` from `ExportSettings`.

Desktop:

- HTML: `to:html:export` → `AppStorage.saveFile` (auto-detects HTML by the `<!DOCTYPE html>` prefix and changes filters/i18n keys).
- PDF: `to:pdf:export` → an offscreen `BrowserWindow` loads the HTML as a data URL, waits for fonts + images, calls `printToPDF`, then a save dialog.

Web:

- HTML: `HTMLExporter.webExport(html, 'text/html', '.html')` → `showSaveFilePicker` (File System Access API).
- PDF: opens a new window, writes HTML, waits for stylesheets to load, calls `print()`.

`HTMLExporter.prepareHTML` renders diagrams from a detached HTML snapshot before serialization. Exported diagrams are static SVG figures, including their internal vector styles in plain exports; no Mermaid runtime is required. Toolbar and assistant-tool exports await preparation. Browser export opens the picker or print window during the original user action and waits for preparation before writing or printing.

### 4.10 Settings change

`<SettingsModal>` consumes `SettingsContext` and drives each control through `updateSetting(key, value)`:

1. `updateSetting` writes `currentSettings[key] = value`.
2. `applyOne(key)` runs the matching side effect — Monaco option update (`autoindent`, `minimap`, `wordwrap`, `whitespace`), `<body data-theme>` flip + the inherited `mkeditor-light`/`mkeditor-dark` Monaco theme for `darkmode`, or `window.setLanguage(...)` for `locale`.
3. `emit()` rebuilds the snapshot reference and notifies subscribers — `useSyncExternalStore` triggers a React re-render in any consumer of `SettingsContext` (the modal itself, the bottom-toolbar darkmode switch).
4. `persist()` writes to localStorage (web) or calls the registered `persistHandler` (desktop) which routes to `bridgeManager.saveSettingsToFile` → `to:settings:save` → [AppSettings.saveSettingsToFile](../src/app/lib/AppSettings.ts:161) merges with the existing file, writes, and sends a success toast.

`ExportSettingsProvider` follows the same pattern but debounces (~250ms; ~400ms for the line-spacing slider) and dedupes against the last persisted JSON to avoid redundant writes. It also calls `syncPreviewToExportSettings` so the live preview reflects export styling immediately.

### 4.11 Language change

- User picks a locale in the Settings modal's `<Select>`. `SettingsContext.updateSetting('locale', code)` triggers `SettingsProvider.applyOne('locale')` which calls `window.setLanguage(code)`.
- Web: this is bound directly to `changeLanguage(lng)`.
- Desktop: bound to `BridgeManager.setLanguage` → `to:i18n:set` → `AppBridge` re-broadcasts as `from:i18n:set` → renderer's bootstrap listener calls `changeLanguage(lng)`.
- `changeLanguage` loads the combined bundle for that locale (falls back to per-namespace fetches), switches i18next, then `applyTranslations` walks the (now tiny) bindings table — only the splash `<h1>` still uses `data-i18n-text`. React components re-render through `useTranslation` (which subscribes to i18next's `languageChanged` event).

### 4.12 Session restore

Open tabs, the active tab, and per-tab Monaco view state (cursor, selection, scroll, folding) persist across app launches.

**Persistence surface.** Desktop writes `~/.mkeditor/session.json` via [AppSession](../src/app/lib/AppSession.ts) (sibling to `AppSettings`). The write is **atomic**: payload goes to `session.json.tmp`, then `fs.renameSync` swaps it into place. A power loss during the write leaves either the prior file intact or the new one — never a truncated mix. Web is symmetric via `localStorage['mkeditor-session']` (Phase 3).

**Payload shape** (renderer side, [Session.ts](../src/browser/interfaces/Session.ts)):

```ts
interface SessionPayload {
  version: 1 | 2 | 3;
  tabs: SessionTab[]; // insertion order = tab order
  activeFile: string | null; // must match a tabs[].path or be null
  workspaceRoot: string | null; // desktop only; re-walked on restore
}

interface SessionTab {
  path: string; // real path or `untitled-N`
  name: string;
  viewState: editor.ICodeEditorViewState | null;
  untitledContent?: string; // inlined for untitled only, non-empty
  remote?: RemoteTabRecovery; // desktop encrypted recovery generation only
}
```

**Save cadence.** Local tab/workspace changes use FileManager’s 300 ms debounce. Remote model changes also checkpoint while typing, with a bounded interval. Desktop permits one checkpoint in flight and coalesces newer edits until acknowledgement, preventing a slow disk/keychain from accumulating document snapshots. The active view state is captured at serialization time.

**Workspace root.** `serializeSession` reads `FileTreeManager.treeRoot` through a getter injected by `BridgeManager` (`fileManager.setWorkspaceRootGetter`) — FileManager doesn't take a direct dependency on FileTreeManager. On restore, after `restoreSession` replays tabs, `BridgeListeners` sends `to:file:openpath` for the persisted root; main's `AppStorage.openPath` reads the directory and dispatches the normal `from:folder:opened` which re-populates the tree. A folder that no longer exists is nulled out by `AppSession.buildRestoreEnvelope` before the envelope ships.

**Quit flush.** Window close and application quit request a correlated FileManager checkpoint. AppBridge acknowledges only after CloudSessionRecovery has committed it. The quit orchestrator maps its logical session ack to this commit signal and waits up to 2.2 seconds alongside assistant flushing. A failed/timed-out checkpoint offers Cancel or explicit Quit anyway; message receipt alone does not prove persistence.

**Restore.** At `did-finish-load`, AppBridge asks CloudSessionRecovery to combine the encrypted remote generation with the local AppSession fallback. AppSession filters local filesystem paths; remote identities bypass filesystem reads. The renderer receives the resulting SessionRestoreEnvelope and restores cached models before read-only Drive validation.

```ts
interface SessionRestoreEnvelope {
  session: SessionPayload | null;
  missing: string[]; // real paths that no longer exist
  contents: Record<string, string>; // pre-loaded file contents for kept tabs
}
```

Main pre-validates real-file paths against the filesystem, drops missing ones from `session.tabs`, lists them in `missing`, and reads contents for survivors. The renderer's [`FileManager.restoreSession`](../src/browser/core/FileManager.ts) replays everything synchronously — no per-file IPC round-trip — then activates the previously-active tab and `restoreViewState`s it. Untitled tabs are recreated from `untitledContent`. The `untitledCounter` advances past any restored synthetic id so newly-created scratch tabs don't collide.

`restoreSession` is idempotent (one-shot per FileManager instance) and `restoring` is flag-suppressed during replay so the debounced save trigger doesn't immediately echo the session back to disk.

**Missing-file toast.** `BridgeListeners` surfaces one consolidated sonner toast via `notifications:session_file_missing` (with `{{files}}` interpolation) when `envelope.missing.length > 0` — never per-file noise.

**Web mode parity.** [`WebFileBridge.bootstrap()`](../src/browser/core/WebFileBridge.ts) plays the role main process does on desktop: it runs `restoreWorkspace(false)` to silently re-attach the IDB-persisted FS-Access handle, then `shipSessionRestore()` reads `localStorage['mkeditor-session']`, walks each real-file path against the rebuilt `handles` map (reading contents via `handle.getFile()`), and emits `from:session:restore` with the same `SessionRestoreEnvelope` shape desktop uses. Saves go through `to:session:save` → `WebFileBridge.persistSession()` → `localStorage.setItem`. A `beforeunload` listener emits `from:session:flush-request` so BridgeListeners' synchronous handler ships one final save before the page tears down. `workspaceRoot` is null on the web envelope — the IDB handle owns the workspace identity, not the persisted path.
A legacy `mkeditor-content` localStorage entry (left by pre-session-restore builds) is migrated into the first untitled tab of a freshly-written session on the first launch after Phase 3 lands, then the key is removed.

**User opt-out.** `EditorSettings.sessionRestore` (default `true`) gates the whole surface. The composition root injects `FileManager.setSessionEnabledGetter(() => SettingsProvider.getSetting('sessionRestore'))`; when the getter returns `false`, both `scheduleSessionSave` and `restoreSession` short-circuit. The save check runs again at flush time so a toggle-off mid-debounce doesn't sneak a write through. Main process applies the same gate before calling `AppSession.buildRestoreEnvelope` — disabled means an empty envelope, no disk read. The persisted file is intentionally left untouched on disable so a later toggle-on resumes the prior state.

**Clear saved session.** The desktop coordinator clears local session metadata and encrypted draft snapshots while retaining unresolved operation intentions. A clear token prevents stale queued/final checkpoints from repopulating the session; later activity can resume checkpointing. The web bridge removes its localStorage session. Existing open tabs remain available, and the Settings action asks for confirmation.

**IPC channels** (whitelisted in [preload.ts](../src/app/preload.ts)):

| Channel                      | Direction       | Payload                  | Purpose                           |
| ---------------------------- | --------------- | ------------------------ | --------------------------------- |
| `to:session:save`            | renderer → main | `SessionPayload`         | Debounced + final-flush persist   |
| `to:session:clear`           | renderer → main | none                     | Wipe the persisted session file   |
| `from:session:restore`       | main → renderer | `SessionRestoreEnvelope` | Boot-time replay payload          |
| `from:session:flush-request` | main → renderer | none                     | "Send me your final session, now" |

### 4.13 Custom title bar

The renderer draws its own title strip on Windows + Linux desktop and (with reduced surface) on web. macOS keeps the native menu bar and traffic lights — the renderer suppresses `<TitleBar>` entirely on `platform === 'darwin'`.

**Window chrome.** [main.ts](../src/app/main.ts) branches in `BrowserWindow` construction: `frame: false` on Windows + Linux removes the native title strip; `titleBarStyle: 'hiddenInset'` + `trafficLightPosition: { x: 12, y: 12 }` on macOS keeps the traffic lights and aligns them with the title row.

**Menu model.** [src/app/lib/menuModel.ts](../src/app/lib/menuModel.ts) is plain TS with no Electron imports and is consumed by both [AppMenu](../src/app/lib/AppMenu.ts) (builds the macOS native menu) and `<TitleBar>` (the in-window menu on Windows/Linux/web). It lives under `src/app/` because `src/app/tsconfig.json` excludes `../browser`; the renderer reaches it via webpack at `../../app/lib/menuModel`.

Each `MenuItem` carries `{ id, label, accelerator?, darwinAccelerator?, action }`. Accelerators use Electron's `CmdOrCtrl+` modifier (resolved at runtime); `darwinAccelerator` is set only when the platforms genuinely diverge (e.g. DevTools — `Alt+Cmd+I` on macOS vs `Ctrl+Shift+I` elsewhere). `MenuAction` is one of `{ kind: 'channel', channel, payload? }`, `{ kind: 'role', role }`, or `{ kind: 'command', commandId }`.

**Action dispatch.** [src/browser/menuDispatch.ts](../src/browser/menuDispatch.ts) is the module-level seam — `dispatchMenuActionExternal(action)` is called by `<TitleBar.menu>`'s item-select handler. `<App>` registers the real resolver (`MenuActionBridge` sentinel) at mount time. The resolver:

- `channel` actions either open a React modal (`from:modal:open`) or call one of `BridgeManager`'s `menu*` helpers (`menuFileNew`, `menuFileSave`, `menuFolderOpen`, …). Those helpers are also what [BridgeListeners](../src/browser/core/BridgeListeners.ts) delegates to from the equivalent `from:*` receiver, so the macOS native menu and the in-window menu share one implementation.
- `role` actions fire Monaco's `editor.trigger(...)` for undo/redo/cut/copy/paste, or `to:window:fullscreen` / `to:window:close` for togglefullscreen / quit.
- `command` actions ship `to:command:run` with the commandId; main's [AppMenu.runCommand](../src/app/lib/AppMenu.ts) handles the same dispatch table the native menu uses.

**Window controls.** [AppWindow.ts](../src/app/lib/AppWindow.ts) owns the window-control IPC surface. The `to:window:*` channels drive `BrowserWindow.minimize() / maximize() / unmaximize() / close() / setFullScreen(...)`. The class also listens for the window's own `maximize` / `unmaximize` events and emits `from:window:state` (`{ isMaximized: boolean }`); it sends an initial state on `did-finish-load` so the renderer's icon hydrates correctly on reload.

**React surface.** [`<TitleBar>`](../src/browser/react/components/TitleBar.tsx) lays out logo · menu buttons · spacer · window-control trio. The root element gets `-webkit-app-region: drag` on desktop; every interactive child (logo, menu nav, window controls) opts into `no-drag`. Double-clicking the drag region toggles maximize/restore (matches every OS's native gesture). Alt focuses the first menu trigger (unless the user is typing in an input or Monaco); Left/Right/Home/End cycle focus between triggers; Esc closes any open dropdown (Radix-native). The active menu shows a highlight via Radix's `data-state="open"`.

[`WindowContext`](../src/browser/react/contexts/WindowContext.tsx) wraps `BridgeManager.subscribeWindowState` + `getWindowState` via `useSyncExternalStore`. Web mode and the pre-bridge initial mount fall back to no-op handlers so consumers never need a null check.

**Platform branching.** The renderer reads `platform: 'web' | 'darwin' | 'win32' | 'linux'` from `Managers`, populated at boot from `window.mked.platform` (pinned by the preload from `process.platform`). React components never sniff `navigator.userAgent` or `process.platform` themselves.

**i18n.** Menu labels resolve through `t('menus-titlebar:<id>')` with the model's English `label` as the `defaultValue` fallback. The `menus-titlebar` namespace ships translations for all 13 supported locales.

**IPC channels** (whitelisted in [preload.ts](../src/app/preload.ts)):

| Channel                | Direction       | Payload             | Purpose                            |
| ---------------------- | --------------- | ------------------- | ---------------------------------- |
| `to:window:minimize`   | renderer → main | none                | Minimize the BrowserWindow         |
| `to:window:maximize`   | renderer → main | none                | Toggle maximize / restore          |
| `to:window:close`      | renderer → main | none                | Close the BrowserWindow            |
| `to:window:fullscreen` | renderer → main | none                | Toggle full-screen                 |
| `to:command:run`       | renderer → main | `commandId: string` | Run an AppMenu.runCommand handler  |
| `from:window:state`    | main → renderer | `{ isMaximized }`   | Maximize-state sync (boot + event) |

### 4.14 AI Assistant

**ChatGPT plan access (desktop).** OpenAI's optional subscription connection is owned by [ChatGptAuth](../src/app/lib/ChatGptAuth.ts), [ChatGptOAuth](../src/app/lib/ChatGptOAuth.ts) and [ChatGptStore](../src/app/lib/ChatGptStore.ts). They handle browser OAuth with PKCE and verified identity, account/client registrations, encrypted token sets, serialized renewal, model discovery and revocation. `to:ai:chatgpt` carries account commands through the existing sender-scoped bridge; `from:ai:config` includes sanitized subscription state. `AppAssistant` pins each call to the selected connection method, uses the same SDK/tool-confirmation loop, and never falls back from subscription usage to API billing. The optional `chatgpt` store section is validated independently and preserves older files and unrelated sections. See [the subscription implementation notes](AI_ASSISTANT.md#chatgpt-subscription-access-desktop) for the flow and manual verification requirements.

**Workspace references.** The `@` picker uses `FileTreeManager.listWorkspaceFiles`, backed by the sender-scoped `mked:fs:listworkspacefiles` invoke helper and `AppStorage.listWorkspaceFiles`. This metadata-only inventory covers regular files throughout the active workspace, independent of explorer expansion, open tabs and extension filters. Directory walks use bounded concurrency and enforce the canonical workspace boundary; directory symlinks are not followed. Queries rank the cached inventory locally and display at most 20 matches, without limiting which files can be found. Inventories refresh on open/tree mutations/focus, and every two seconds only while the picker is visible. Overlapping scans coalesce, failed scans can retry, and stale replies after a workspace switch are discarded. File contents are read only after selection. Existing pinned references follow `from:path:renamed` events; `from:path:deleted` removes references to deleted files/folder descendants. Both desktop and web file operations emit deletion notifications; the assistant remains desktop-only.

The right-hand sidebar that hosts per-provider chat surfaces (Anthropic / OpenAI / Ollama), gives an agent first-class read/write access to the workspace, and persists conversations across launches. Full design + per-phase notes: [AI_ASSISTANT.md](AI_ASSISTANT.md).

**Desktop-only.** The assistant is hidden in the web build — the Navbar toggle, the sidebar shell, and the Settings → AI Providers tab all return `null` when `mode === 'web'`. API keys never enter the renderer process in any mode; on desktop they live in an Electron `safeStorage`-encrypted blob.

**Connection readiness.** [assistantConnection.ts](../src/browser/core/assistantConnection.ts) supplies the shared credential-readiness rule to `AssistantManager` and React. Remote provider panes offer connection setup until the selected method is usable. A disconnect replaces the composer while preserving history and drafts; manager guards prevent new sends and cancel in-flight calls and pending confirmations. Inline API-key onboarding waits for the correlated `from:ai:key:result` acknowledgement before selecting API-key mode. Signed-out ChatGPT registrations are retained privately for reauthorization, and their account/usage controls disappear from sanitized UI state.

**Process split.**

- [AppAssistant](../src/app/lib/AppAssistant.ts) (main) owns the Vercel AI SDK instance (`streamText` / `generateText` from `ai` + `@ai-sdk/openai` + `@ai-sdk/anthropic` + `ollama-ai-provider-v2`). It holds the upstream `AbortController`s, maps SDK errors to a `ChatErrorEvent['code']` enum (`missing_key`, `invalid_key`, `rate_limited`, `context_window_exceeded`, `network_error`, `ollama_unreachable`, `model_unsupported_tools`, `cancelled`, `unknown`), and streams chunks back over IPC keyed by call id. For `APICallError` failures the inner upstream message (`{ "error": "…" }` for Ollama, `{ "error": { "message": "…" } }` for OpenAI-shape errors) is parsed out of `responseBody` and forwarded as `ChatErrorEvent.message` so the renderer can render actionable detail beneath the translated code.
- [AssistantKeyStore](../src/app/lib/AssistantKeyStore.ts) (main) wraps Electron's async `safeStorage` API over the `keys` section of `~/.mkeditor/assistant.json`. Availability probes share a cached promise; same-provider set/clear operations are serialized, and writes reload the latest store after encryption to preserve concurrent config/conversation updates. Existing encrypted entries remain readable; ciphertext is refreshed when decryption requests re-encryption. Key loading, provider model creation and config pushes await the OS operation, with cancellation and window-lifecycle checks before continuing. Plaintext keys never leave main — sanitized snapshots carry only key-presence booleans.
- [AssistantConfig](../src/app/lib/AssistantConfig.ts) (main) owns the non-secret half (`enabled`, `model`, `baseUrl`, the conversations array). Atomic tmp + rename writes, debounced 500 ms to coalesce streaming bursts.
- [AssistantManager](../src/browser/core/AssistantManager.ts) (renderer) owns chat state: provider tabs, conversation lists, in-flight call map, streaming buffers, draft input per tab. Exposes the standard `subscribe(listener)` / `getSnapshot()` pair for `useSyncExternalStore`; never imports React.
- [AssistantTools](../src/browser/core/AssistantTools.ts) (renderer) combines the tool catalogs and dispatches through the existing chat/tool-result loop. Buffer and tab changes use [FileManager](../src/browser/core/FileManager.ts), [FileTreeManager](../src/browser/core/FileTreeManager.ts) and [EditorManager](../src/browser/core/EditorManager.ts); native workspace operations use the narrow sender-scoped preload API. Original write tools honour the per-chat auto-accept preference. The expanded destructive/editor-write tools and committed bulk edits always require an inline confirmation with a prepared operation summary. See [Workspace agent tools](WORKSPACE_TOOLS.md).
- React lives under [src/browser/react/components/AssistantSidebar.tsx](../src/browser/react/components/AssistantSidebar.tsx) and [src/browser/react/components/assistant/](../src/browser/react/components/assistant/). The sidebar reads `useAssistantConfig` (sanitized snapshot) and `useAssistantChat` (live chat state) from [AssistantContext](../src/browser/react/contexts/AssistantContext.tsx).

**Model and thinking settings.** Anthropic and OpenAI settings use readable model names from the shared [assistantModels.ts](../src/app/shared/assistantModels.ts) catalog, with a custom-ID option that preserves models outside the list. The same catalog defines supported thinking levels, checked against the official [Claude model/effort documentation](https://platform.claude.com/docs/en/build-with-claude/effort) and [OpenAI model documentation](https://developers.openai.com/api/docs/models). Keep capabilities alongside IDs when updating the catalog. Ollama continues to discover installed models from its daemon. Default model changes apply to new conversations; existing conversations retain their model override. The optional provider `thinkingLevel` preference applies to future chat messages and is captured in each `ChatRequest`, including subsequent tool turns. Main maps compatible levels to Anthropic adaptive thinking/effort or OpenAI reasoning effort. Unknown models and incompatible conversation overrides use model defaults; connection probes do not inherit the thinking preference. Older stores without the preference also retain model defaults.

The chat composer reuses `ProviderModelSettings` for compact, borderless model and thinking dropdowns below the message input, so readable names, custom IDs, and supported effort levels stay consistent with Settings. Chat changes update that conversation immediately. An optional conversation `thinkingLevel` overrides the provider preference and survives history restore; old conversations inherit the provider setting. Switching to a model that cannot use an explicit conversation level resets that override to the model default. Ollama's chat dropdown discovers installed models when opened and retains a custom-ID fallback. Controls wrap in narrow panes.

**Tool history across messages.** [assistantHistory.ts](../src/app/shared/assistantHistory.ts) rebuilds each conversation's resolved tool calls and results for follow-up requests. `ChatMessage.toolCalls` carries assistant tool requests; matching `role: 'tool'` messages carry their outcomes. `AppAssistant` translates these into native SDK `tool-call`/`tool-result` parts rather than flattening them into prose. Optional persisted message `segments` retain interleaved text/tool ordering. Older stores without ordering metadata replay resolved calls before the assistant's summary. Tool-only replies remain in history; rejected/failed calls retain error outcomes. Cancelled/failed turns retain completed tool work without treating partial text as a completed reply. A streaming turn with resolved calls is saved as cancelled on shutdown so completed actions survive restart; unresolved calls are never replayed or re-executed.

The assistant divider has an eight-pixel visible grip and expanded pointer targets (18 pixels for mouse, 28 for touch), plus keyboard resizing. `Shell` persists nonzero widths through the group's settled `onLayoutChanged` callback rather than updating React state on every drag tick. Collapsing retains the last expanded width.

**Storage.** `~/.mkeditor/assistant.json` is the on-disk file. Shape:

```json
{
  "version": 1,
  "providers": {
    "anthropic": {
      "enabled": true,
      "defaultModel": "claude-sonnet-5-5",
      "thinkingLevel": "high"
    },
    "openai": { "enabled": false, "defaultModel": "gpt-5" },
    "ollama": {
      "enabled": true,
      "defaultModel": "llama3.2",
      "baseUrl": "http://localhost:11434"
    }
  },
  "keys": { "anthropic": "<encrypted base64>" }
}
```

The `keys` entries are `safeStorage`-encrypted base64 blobs. Corrupted decrypts are treated as missing keys. The optional `conversations` section contains the `PersistedConversations` object defined in [Assistant.ts](../src/app/interfaces/Assistant.ts); config and key writes preserve this history.

**IPC channels** (whitelisted in [preload.ts](../src/app/preload.ts)). The `:ai:` namespace is the chat/config plane (chosen for brevity — `assistant` reads as a heavier word when scanning IPC tables); `from:assistant:toggle` lives under `:assistant:` because it's a UI-shell event, not a chat-plane message:

| Channel                               | Direction       | Payload                                        | Purpose                                           |
| ------------------------------------- | --------------- | ---------------------------------------------- | ------------------------------------------------- |
| `to:ai:config:get`                    | renderer → main | none                                           | Initial sanitized config snapshot                 |
| `to:ai:config:set`                    | renderer → main | `{ provider, patch }`                          | Mutate `enabled` / `model` / `baseUrl` (no key)   |
| `to:ai:key:set`                       | renderer → main | `{ provider, apiKey }`                         | Store an API key (encrypts via `safeStorage`)     |
| `to:ai:key:clear`                     | renderer → main | `{ provider }`                                 | Drop the stored key for a provider                |
| `to:ai:chat`                          | renderer → main | `{ callId, provider, model, messages, tools }` | Begin a streaming completion                      |
| `to:ai:cancel`                        | renderer → main | `{ callId }`                                   | Abort an in-flight call                           |
| `to:ai:tool-result`                   | renderer → main | `{ callId, toolCallId, result }`               | Push a tool dispatch result back to the SDK loop  |
| `to:ai:conversations:save`            | renderer → main | `{ conversations }`                            | Persist (debounced 500 ms)                        |
| `to:ai:conversations:flush`           | renderer → main | none                                           | Force-flush pending writes (used on quit)         |
| `to:ai:ollama:list`                   | renderer → main | none                                           | One-shot `localhost:11434/api/tags` proxy         |
| `from:ai:config`                      | main → renderer | sanitized `AssistantConfig`                    | Snapshot push (boot + after every update)         |
| `from:ai:chunk`                       | main → renderer | `{ callId, delta }`                            | Streamed text / tool-call delta                   |
| `from:ai:tool-call`                   | main → renderer | `{ callId, toolCall }`                         | SDK requests a tool dispatch                      |
| `from:ai:done`                        | main → renderer | `{ callId, usage? }`                           | Stream finished cleanly                           |
| `from:ai:error`                       | main → renderer | `{ callId, code, message? }`                   | Mapped error code (see taxonomy above)            |
| `from:ai:ollama:models`               | main → renderer | `{ models[] }`                                 | Reply to `to:ai:ollama:list`                      |
| `from:ai:conversations`               | main → renderer | `{ conversations }`                            | Initial conversation snapshot (boot)              |
| `from:ai:conversations:flush-request` | main → renderer | none                                           | Main asks renderer to flush pending state on quit |
| `from:assistant:toggle`               | main → renderer | none                                           | Menu/tray → toggle the sidebar                    |

**Menu integration.** [menuModel.ts](../src/app/lib/menuModel.ts) carries `view.assistant.toggle` (`CmdOrCtrl+Shift+A`, fires `from:assistant:toggle`) and `help.assistant.configure` (`channel` action with payload `{ modal: 'settings', tab: 'assistant' }`). [AppMenu.buildTrayContextMenu](../src/app/lib/AppMenu.ts) adds a "Toggle Assistant" entry that fires the same `from:assistant:toggle` channel. `from:assistant:toggle` is handled by [BridgeListeners](../src/browser/core/BridgeListeners.ts) which calls `toggleRightSidebarExternal()` — the module-level seam registered by [UIStateContext](../src/browser/react/contexts/UIStateContext.tsx).

**Tool catalog.** [AssistantTools.ts](../src/browser/core/AssistantTools.ts) combines the original tools below with the path, search/link, editor-state and existing-feature catalogs. See [Workspace agent tools](WORKSPACE_TOOLS.md) for the full 31-tool surface, limits and confirmation rules. Native workspace operations use the sender-scoped `mked:fs:workspace-operation` invoke API, canonical `AppStorage.assertInWorkspace` checks, serialized mutations, staged text writes and OS trash. Destructive operations and committed bulk edits always confirm, including when auto-accept is enabled. Read-only/dry-run tools auto-execute. Asynchronous operation previews provide affected-file and match counts through the existing inline tool card.

The original tool API remains available (with optional line ranges added to `read_file`):

| Tool                | Class | Effect                                             |
| ------------------- | ----- | -------------------------------------------------- |
| `read_file`         | read  | Returns file content by absolute or workspace path |
| `list_files`        | read  | Lists `.md` files + folders under a directory      |
| `get_active_file`   | read  | Returns the currently-focused tab's path + content |
| `get_selection`     | read  | Returns the editor selection (or empty)            |
| `open_tab`          | read  | Opens a file in a new tab                          |
| `write_file`        | write | Overwrites a file (confirm gate)                   |
| `edit_file`         | write | Targeted line/range edit (confirm gate)            |
| `create_file`       | write | New file (confirm gate)                            |
| `replace_selection` | write | Replace the current selection (confirm gate)       |
| `insert_at_cursor`  | write | Insert at the cursor (confirm gate)                |

Write-class tools render a [ConfirmToolCall](../src/browser/react/components/assistant/ConfirmToolCall.tsx) `AlertDialog` with a diff preview before running, unless the conversation's `autoAcceptWrites` flag is on (default off, per-conversation toggle in the chat header).

### 4.15 Cloud connections (Google Drive and Dropbox)

`CloudProvider` is the main-process adapter contract for authorization, account verification, listings, Markdown reads, conditional writes and creation checks. `CloudService` selects `GoogleDrive` or `Dropbox` from each connection's provider. `BrowserAuthorization` owns the shared one-shot loopback/state/PKCE lifecycle; Google uses an ephemeral port and Dropbox uses its registered fixed callback. Organization is an explicit optional adapter surface, currently implemented by Drive. Shared conformance tests exercise both real adapters through HTTP fixtures.

Dropbox uses a public app key injected into main-process build output. It binds saves to stable IDs and `rev` with strict conflict detection, creates without overwriting, and attaches an app-owned creation marker for lost-response checks. A recovered pending creation may acquire its permanent file ID after verification; FileManager migrates the existing model and baseline without losing newer text. Provider identity is retained in connections, remote tabs and the recovery journal. Older records with no provider remain Google Drive; their `cloud-drive://` identities are unchanged. Dropbox uses `cloud-dropbox://`. Neither scheme enters local filesystem access or the local-files session record; browser cloud recovery is described below. See [Dropbox scope and setup](cloud/dropbox.md).

`CloudManager` publishes per-file opening operations and the current create operation in its renderer snapshot. React renders these as inline progress without blocking document editing. Duplicate opens are suppressed, and account changes discard obsolete opening operations; late responses cannot reopen a cancelled download. Tab icons derive from each tab's remote metadata, independently of the selected Explorer workspace.

The first successful read-only sign-in offers **Enable editing now** or **Later** through the shared prompt seam. The prompt explains the provider's additional permission before starting authorization; Later leaves read-only access intact. `CloudConnection.hasConnected` is saved only after successful sign-in and survives disconnect/restart, so reconnecting does not repeat the introduction. Restoring saved connections does not open a prompt. Connection cards display read-only or editing-enabled access alongside connection status.

Confirmed Markdown creation and copies show a localized success toast through `notify.ts`. Explorer operation errors use the same Sonner seam instead of truncated inline messages. Uncertain creations and moves retain their persistent check actions; checking a creation reports success only after the provider confirms it. Connection settings and the move picker retain their own inline error feedback.

Drive names are not unique within a folder. The preflight name lookup only refuses duplicates already visible before creation. After successful document or folder creation, Drive reconciles same-name items while excluding the generated ID; a collision returns the owned item with `nameConflict` and a localized warning. Both clients' items remain intact. This flag is retained in encrypted recovery, and recovery of an uncertain creation repeats the name check without replaying the create. Incomplete or failed reconciliation stays unconfirmed. These checks describe observed collisions, not an atomic uniqueness guarantee.

Recovery controls are shown and accepted only when their connection ID and account ID match the connected account selected in Explorer. Switching workspaces or accounts retains pending operations so they can be resolved after returning to their original account.

Drive and Dropbox Explorer context menus provide folder creation. Markdown document moves are available for Google Drive. `CloudManager` owns the destination picker listing and operation progress; React owns menu presentation. The picker uses the selected connection's brand and root. Main validates the account, grant, source parent and destination, and serializes moves with saves by file identity. Drive uses a conditional metadata-only parent update. Dropbox declines move preparation and execution because its API cannot atomically bind a move to the validated source identity, location and revision. Its move control is disabled; older pending move journals retain read-only reconciliation without replaying writes. `FileManager.moveRemoteDocument` includes the provider in tab identity and preserves the Monaco model and saved baseline. Folder creation uses generated IDs on Drive or acknowledged IDs on Dropbox with operation markers; unmarked Dropbox outcomes remain unconfirmed. Uncertain organization outcomes are checked through `reconcileItem` without replaying writes. The destination picker stays in the same connection; Google shared drives remain read-only.

`AppBridge` owns a sender-scoped `CloudService`. Public `CloudCommand` requests travel on `to:cloud:request`; correlated results and sanitized connection state return through `from:cloud:result` and `from:cloud:state`. `GoogleDrive` performs OAuth code/PKCE with a timed IPv4 loopback callback, account verification, refresh, paginated listings and reads in main. `CloudStore` atomically persists public configuration and OS-encrypted credentials in `~/.mkeditor/connections.json`. Plaintext-equivalent keyring backends disable sign-in. Generation guards prevent pending authentication/refresh work from restoring credentials after disconnect/remove; monotonically numbered public states prevent stale IPC replies from restoring old UI state.

`BridgeManager.cloudManager` owns the renderer snapshot, request correlation and remote browsing. `useCloud` subscribes to it in both runtimes; Settings → Connections, the application toolbar's storage selector and the remote Explorer render it. Local workspace data stays in the existing file-tree manager when the remote browser is selected.

Main loads the shared Desktop OAuth registration from `src/app/config/googleDrive.json` through `GoogleDriveRegistration`. The default **Connect with Google** action creates and authorizes a connection in one request, then selects its Explorer workspace. Custom client configuration lives under Advanced. Each persisted connection retains its own registration; older connections remain compatible and are never silently migrated to a new OAuth client. Only public Desktop app values are bundled, while user tokens remain OS-encrypted locally. Public availability still depends on Google's app publishing/verification.

`FileManager.openRemoteDocument` keys models by connection, verified Google account and resolved file ID using `cloud-drive://` identities. Tabs focus existing buffers on repeated opens and stay out of local path accessors and filesystem writes. Remote session snapshots use the encrypted recovery store. Read-only connections can be explicitly upgraded through fresh Google consent. Editing also requires current account identity, My Drive permissions and a strong validator. `FileManager` snapshots model contents/version for saves, advances only the acknowledged baseline, retains newer edits, and includes pending/unconfirmed writes in close/quit protection. Cloud operations are injected through `setRemoteOperations`; React renders snapshots. “Edit a local copy” creates a separate dirty untitled model. Assistant selection writes remain blocked for remote documents. Remote previews disable raw HTML and local/relative asset resolution.

`CloudService` serializes writes by document/account, updates by ID using the live-verified v2 multipart `If-Match` protocol and deduplicates operation IDs. Creation pre-generates a file ID and refuses a same-name preflight match. Uncertain responses retain their snapshot and reconcile by ID/content/revision (plus a create marker), without replaying writes. Reload confirms before replacing dirty text and rejects intervening edits; comparison uses ephemeral diff tabs. Prompt callbacks live in the neutral `prompts.ts` seam, re-exported by the existing React context for compatibility. Shared-drive writes remain disabled. Remote drafts and operation intentions are atomically checkpointed in OS-encrypted cloud-recovery.bin. The journal is written before provider mutations and restored without automatic replay. See [setup and limits](cloud/google-drive.md), [decisions](cloud/drive-decisions.md) and [implementation report](cloud/implementation-report.md).

### 4.16 Browser cloud transport and recovery

`WebFileBridge` routes the same cloud request/result channels through `WebCloudService`, with no Electron IPC or Node runtime imports. `CloudServiceBase`, `GoogleDriveClient`, `DropboxClient`, `CloudRecoveryBase` and `CloudSessionMerge` contain the shared protocol and save-safety implementation. Desktop wrappers retain loopback authorization, OS-backed credentials and encrypted recovery. Browser wrappers substitute public OAuth and origin-scoped document storage.

`WebCloudAuth` uses Google Identity Services' browser token client and Dropbox's online code/S256-PKCE flow. Only the public web registration is injected into the renderer build. Tokens stay in the connection store's memory map; refresh tokens are not retained. The Dropbox callback validates source, origin, path, state and one-use parameters before exchanging a code. Disconnect and disposal invalidate pending authentication. Reload or expiry requires interactive reauthorization.

An exclusive Web Lock gives one page ownership of the cloud connection metadata and recovery journal for the origin. A second tab cannot authorize, mutate cloud state or checkpoint remote documents. Browsers without Web Locks cannot enable cloud access. Local editing remains available. Page disposal clears credentials; restoration from the back-forward cache reloads the editor rather than resuming disposed cloud managers.

`WebCloudRecoveryStore` writes synchronous, validated localStorage generations before provider mutations and on every session checkpoint, including the final `beforeunload` flush. It preserves unconfirmed operations and discard suppression through reload without replaying writes. Browser remote text never goes into the local-files session record or File System Access paths. Restoring merges validated cloud snapshots with the local fallback and keeps drafts disconnected until the matching account is verified. Failed or corrupt storage blocks writes and is surfaced through the existing recovery notification.

Browser checkpoints pair the local record's `webCheckpointId` with the cloud snapshot's expected and previous local generation IDs. This distinguishes a failed local commit from a newer independent local checkpoint: the former recovers the complete newer snapshot, while the latter supplies its local tabs alongside recovered remote tabs. Legacy text migration runs after this merge so its checkpoint cannot drop remote drafts. Clear guards apply to both stores; stale unload checkpoints stay suppressed until a new edit explicitly resumes persistence. A partially failed clear still publishes its committed guard so future edits can resume saving.

All browser preview fragments, including local files and untitled documents, pass through DOMPurify before entering the live DOM. This preserves safe HTML while removing executable markup that could otherwise access browser credentials. Remote documents also retain their stricter raw-HTML and local-asset restrictions. Desktop document HTML behavior is unchanged. See [web deployment and verification](cloud/web-cloud.md).

## 5. Settings Schema

[`SettingsFile`](../src/app/interfaces/Settings.ts) (and the renderer mirror in [src/browser/interfaces/Editor.ts](../src/browser/interfaces/Editor.ts)):

```ts
interface EditorSettings {
  autoindent: boolean;
  darkmode: boolean;
  wordwrap: boolean;
  whitespace: boolean;
  minimap: boolean;
  systemtheme: boolean;
  scrollsync: boolean;
  locale: string; // 'en','de','es','fr','it','nl','pt','ru','uk','tr','zh','ja','ko'
}

interface ExportSettings {
  withStyles: boolean;
  container: 'container' | 'container-fluid';
  fontSize: number;
  lineSpacing: number;
  background: string; // hex
  fontColor: string; // hex
}

interface SettingsFile extends EditorSettings {
  exportSettings: ExportSettings;
}
```

The defaults live in [AppSettings.settings](../src/app/lib/AppSettings.ts:31) (main) and [src/browser/config.ts](../src/browser/config.ts) (web). `AppSettings` repairs files missing keys via `deepMerge`/`hasAllKeys` ([src/app/util.ts](../src/app/util.ts)) on each boot — so adding a new setting is safe for existing users.

## 6. Markdown Pipeline

[Markdown](../src/browser/core/Markdown.ts) is a single shared markdown-it instance configured at import time:

| Order | Plugin                                                         | Effect                                                                                                                                                                    |
| ----- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| init  | `MarkdownIt({ html, breaks, linkify })`                        | Base parsing. `linkify` is locked down to require explicit protocols.                                                                                                     |
| 1     | [AlertBlock](../src/browser/extensions/renderer/AlertBlock.ts) | Registers 8 markdown-it-container types (`primary`, `success`, etc.) rendering Bootstrap alerts. Also tags `<a>` inside alerts with `alert-link`.                         |
| 2     | [LineNumber](../src/browser/extensions/renderer/LineNumber.ts) | Pushes `class="has-line-data"`, `data-line-start`, `data-line-end` on selected tokens (paragraph_open, image, code_block, fence, list_item_open). Required by ScrollSync. |
| 3     | [LinkTarget](../src/browser/extensions/renderer/LinkTarget.ts) | Adds `target="_blank"` to all `<a>`.                                                                                                                                      |
| 4     | [ImageStyle](../src/browser/extensions/renderer/ImageStyle.ts) | Adds `img-fluid` to `<img>`.                                                                                                                                              |
| 5     | [TableStyle](../src/browser/extensions/renderer/TableStyle.ts) | Adds `table table-sm table-bordered table-striped` to `<table>`.                                                                                                          |
| 6     | [TaskList](../src/browser/extensions/renderer/TaskList.ts)     | Renders task checkboxes and maps them to source positions for live preview editing. Exports and assistant messages use disabled checkboxes.                               |
| 7     | `@vscode/markdown-it-katex`                                    | LaTeX math, both inline (`$…$`) and block (`$$…$$`).                                                                                                                      |
| —     | `hljs.highlight` callback                                      | Highlight.js for fenced code blocks (languages registered eagerly).                                                                                                       |

Custom extension protocol is described in [src/browser/extensions/README.md](../src/browser/extensions/README.md).

The `alert alert-*`, `img-fluid`, and `table table-sm table-bordered table-striped` classes are Bootstrap names that survive into the rendered markup so the **exported** HTML (which CDN-loads Bootstrap) renders them correctly. The **live preview** in the editor pane gets minimal fallback styling from [\_preview.scss](../src/browser/assets/scss/_preview.scss) (responsive `img`, `.container`/`.container-fluid` width); alert blocks and tables show as unstyled blocks in the live preview today. A follow-up can add Tailwind-aware fallback rules to match the export's appearance.

## 7. Build Pipeline

```
package.json scripts
├── prebuild      → writes src/browser/version.ts from package.json#version
├── build-editor  → prebuild → combine-locales.mjs → webpack
│                   produces dist/{index.html, mkeditor.bundle.js, mkeditor.bundle.css,
│                                  favicon.ico, icon.png, locale/, fonts/}
├── build-app     → compile-app.mjs → tsc src/app/*.ts → dist/app/ + injected Google registration
├── make-installer→ clean dist + releases → build-editor → build-app → electron-builder
├── serve-web     → http-server dist
├── serve-app     → electron .   (uses dist/app/main.js as main)
├── test          → jest (jsdom)
└── lint / prettier
```

Webpack config ([webpack.config.js](../webpack.config.js)):

- Single entry: `[src/browser/index.ts, scss/index.scss]`.
- Monaco bundled via `MonacoWebpackPlugin` with explicit `languages: ['markdown']` and a fixed feature allowlist (no full Monaco footprint).
- Bare Monaco imports resolve to [src/browser/monaco.ts](../src/browser/monaco.ts), which re-exports the subset API and explicitly registers caret/suggestion controllers absent from Monaco 0.57's subset metadata. The package umbrella entry would otherwise load every language service. Renderer output cleanup removes obsolete chunks while preserving `dist/app/`.
- The Monaco entry also restores persistent hover/Markdown factories after diff creation and ignores worker failures only when the diff was cancelled or its models were disposed. This prevents closing a diff preview from breaking later completion menus or emitting obsolete computation errors; live worker errors still propagate. [tests/monaco.compatibility.test.ts](../tests/monaco.compatibility.test.ts) covers these version-specific workarounds.
- CopyWebpackPlugin pulls in icon assets, the HTML view, the `locale/` tree, and KaTeX fonts.
- HTML minimizer + Terser for production.

## 8. Tests

Jest + jsdom under [tests/](../tests/). Manager-level tests live at the root; React component tests use `@testing-library/react` and live under `tests/react/`.

| File                           | Covers                                                                                                                 |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `app.test.ts`                  | Asserts `BrowserWindow` is constructed on `app.ready`.                                                                 |
| `bridge.test.ts`               | `BridgeManager` registers all expected `from:*` listeners and forwards correctly.                                      |
| `editor.test.ts`               | `EditorManager` calls `monaco.editor.create` with the right options.                                                   |
| `markdown.test.ts`             | `Markdown` produces alerts, target="\_blank", responsive images, line markers, LaTeX, and resists fuzzy linkification. |
| `providers.test.ts`            | Providers attach to both `EditorManager` and `BridgeManager` correctly.                                                |
| `react/TabBar.test.tsx`        | Render, activate-on-click, close-button (with mocked FileManager).                                                     |
| `react/FileTreePanel.test.tsx` | Render top-level nodes, expand directory, click file → `openFileFromPath`.                                             |
| `react/SettingsModal.test.tsx` | Toggling checkboxes calls `SettingsProvider.updateSetting`.                                                            |
| `react/EditorToolbar.test.tsx` | Button clicks call the matching CommandProvider method; ref-based split-reset.                                         |
| `react/PreviewPane.test.tsx`   | Catch-up render on mount; re-renders on `editor:render` event.                                                         |

Mocks in [tests/**mocks**/](../tests/__mocks__/) stand in for `electron`, `monaco-editor`, and CSS imports. The `tests/utils/render.tsx` helper wraps a component in the full provider tree with stubbable manager overrides — see existing component tests for usage.

## 9. Notable Conventions and Gotchas

- **Managers own data + IPC. React owns UI + presentation.** Managers under [core/](../src/browser/core/) and the seam files at [src/browser/](../src/browser/) (`dom.ts`, `notify.ts`, `splash.ts`, `util.ts`, `i18n.ts`) do not import React or Radix. React components under [react/](../src/browser/react/) do not import `ipcRenderer` or read `localStorage` directly.
- **Cross-boundary seams.** Non-React callers reach the React tree through module-level `*External` functions registered by sentinel components inside `<App>`. Adding a new seam = define a `let externalFn` in the owning context, export a `register*` setter, install it from a `<Bridge>` component during the React mount.
- **Reactive provider surface.** Any state that React needs to render is exposed by its owning manager as `subscribe(listener) → unsubscribe` + `getSnapshot()` (returning a stable reference between emits). React contexts pull through `useSyncExternalStore`. Don't add fields directly to React state if a manager already owns them.
- **Single Monaco instance.** Only [EditorManager.create](../src/browser/core/EditorManager.ts) calls `editor.create(...)`; `<EditorHost>`'s `useEffect` has `[]` deps so it never re-mounts. If you find yourself needing a second Monaco instance, you almost certainly want a model swap instead.
- **Mode flag**: every persistence-touching subsystem takes `mode: 'web' | 'desktop'`. Avoid sprinkling `if (window.executionBridge)` checks — go through the constructor flag.
- **Channel whitelists**: when you add a new IPC channel, you **must** add it to both lists in [preload.ts](../src/app/preload.ts) or it will silently no-op.
- **Notifications**: prefer `{ status, key: 'notifications:<key>', values }`. Plain-string `message` works but won't be localised. Toasts render via `sonner` (see [notify.ts](../src/browser/notify.ts) + the `<Toaster />` in `<App>`).
- **Tooltips**: shadcn `<Tooltip>` only (no `data-bs-toggle`, no Bootstrap JS). The Bootstrap CSS that used to back tooltips is no longer bundled.
- **Bootstrap CDN in exports**: [HTMLExporter](../src/browser/core/HTMLExporter.ts) still injects CDN `<link>`/`<script>` for Bootstrap, FontAwesome, highlight.js, KaTeX into the exported standalone HTML when `withStyles` is on. That's deliberate — the export is a self-contained document, not the live preview.
- **File tree filter**: today `readDirectory` returns only `.md` files and directories. Other extensions are invisible to the explorer.
- **`from:file:opened` reuse**: opening a file when the only open tab is an untitled empty tab re-keys that tab in place rather than creating a second one ([BridgeListeners.ts](../src/browser/core/BridgeListeners.ts)).
- **Log truncation**: `main.log` is truncated on every Electron launch ([main.ts:28](../src/app/main.ts#L28)). Capture it before relaunching for repro.
- **PDF export on macOS**: auto-update is disabled without code signing; mac users are on manual downloads. PDF export uses an offscreen window — works fine without signing.
- **`mked://` only opens local `.md` files** that already appear in the open file tree ([MkedLinkProvider.ts](../src/browser/core/providers/MkedLinkProvider.ts)).
- **Welcome content**: first-run editor content comes from [src/browser/assets/intro.ts](../src/browser/assets/intro.ts); in web mode it's replaced once the user has written anything (persisted to `localStorage`).
- **i18n walker is tiny now**: only the splash `<h1 data-i18n-text="app:app_name">` in [views/index.html](../src/browser/views/index.html) still uses the attribute-driven walker. Everything else translates via `useTranslation`.

## 10. React Migration

The React migration documented in [docs/REACT_MIGRATION.md](REACT_MIGRATION.md) is complete (Phases 1-10). The renderer is now React 19 + shadcn/ui + Tailwind v4 on top of the existing managers and IPC bridge. The legacy Bootstrap / SweetAlert2 / split.js / @popperjs/core dependencies are all gone; only `bootstrap` CSS is referenced in the exported HTML CDN injection, not in the bundle.

Subsequent UI/UX work should:

- Follow the shadcn copy-in pattern in [src/browser/react/components/ui/](../src/browser/react/components/ui/) when adding new primitives.
- Add managers' state via `subscribe`/`getSnapshot` + a context wrapper, not via React state owned in components.
- Cross the manager/React boundary through new `*External` seams, mirroring `openModalExternal` / `openPromptExternal` / `showPropertiesExternal` / `sonnerToast`.
