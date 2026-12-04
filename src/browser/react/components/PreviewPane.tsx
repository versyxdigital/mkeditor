import * as React from 'react';
import { isRemotePath } from '../../../app/interfaces/Cloud';
import DOMPurify from 'dompurify';

import type { EditorManager } from '../../core/EditorManager';
import {
  dirnameOf,
  isLocalAssetPath,
  resolveLocalAssetSrc,
} from '../../core/resolveLocalAssetSrc';
import { refreshLines } from '../../extensions/editor/ScrollSync';
import {
  taskCheckboxAttribute,
  type RegisterTaskCheckbox,
  type TaskCheckbox,
} from '../../extensions/renderer/TaskList';
import { sonnerToast } from '../../notify';
import { getOSPlatform, logger } from '../../util';
import { renderMermaidDiagrams } from '../../mermaid';
import { useSettings } from '../contexts/SettingsContext';
import { useFiles } from '../contexts/FilesContext';
import { useFileTree } from '../contexts/FileTreeContext';
import { useManagers } from '../contexts/ManagersContext';
import { useTranslation } from '../hooks/useTranslation';

// Markdown.ts pulls in markdown-it, KaTeX, highlight.js core + 13
// language modules — ~400 KB of code that isn't needed until the
// preview renders its first frame. Dynamic-import it once on mount
// so it lands in a separate chunk and stays out of the main bundle.
type MarkdownAPI = {
  render: (
    source: string,
    remote: boolean,
    registerTaskCheckbox: RegisterTaskCheckbox,
  ) => string;
};

interface PreviewRenderContext {
  mode: 'web' | 'desktop';
  activeEditablePath: string | null;
  treeRoot: string | null;
  remote: boolean;
}

interface PreviewTaskCheckbox extends TaskCheckbox {
  usesFallbackLabel: boolean;
}

let markdownPromise: Promise<MarkdownAPI> | null = null;
function loadMarkdown(): Promise<MarkdownAPI> {
  if (!markdownPromise) {
    markdownPromise = import('../../core/Markdown')
      .then<MarkdownAPI>((m) => ({
        render: (source, remote, registerTaskCheckbox) =>
          remote
            ? m.renderAssistantMarkdown(source, { registerTaskCheckbox })
            : m.Markdown.render(source, { registerTaskCheckbox }),
      }))
      .catch((error) => {
        markdownPromise = null;
        throw error;
      });
  }
  return markdownPromise;
}

/**
 * Renders the markdown preview. Subscribes to `editor:render`; on each
 * event runs `Markdown.render(editorManager.getValue())` and writes the
 * result into `#preview-content`. The innerHTML write is intentional:
 * markdown-it produces HTML strings (see HTMLExporter risk note).
 *
 * Refs:
 * - Outer `#preview` div is read by ScrollSync via `dom.preview.wrapper`.
 * - Inner `#preview-content` div is read by HTMLExporter via
 *   `dom.preview.dom.outerHTML` and by ExportSettingsProvider for live
 *   styling. Both dom.ts getters re-query at access time, so they pick
 *   up these React-rendered elements once they mount.
 */
export const PreviewPane: React.FC<{
  onReadyChange?: (ready: boolean) => void;
}> = ({ onReadyChange }) => {
  const { mode, platform, editorManager, dispatcher, fileManager } =
    useManagers();
  const { activeFile } = useFiles();
  const { treeRoot } = useFileTree();
  const { t } = useTranslation();
  const taskLabel = t('app:task_checkbox');
  const {
    settings: { effectiveDarkmode },
  } = useSettings();
  const themeRef = React.useRef(effectiveDarkmode);
  const contentRef = React.useRef<HTMLDivElement>(null);
  const taskLabelRef = React.useRef(taskLabel);
  const taskInputsRef = React.useRef(
    new Map<HTMLInputElement, PreviewTaskCheckbox>(),
  );

  React.useEffect(() => {
    taskLabelRef.current = taskLabel;
    for (const [input, task] of taskInputsRef.current) {
      if (task.usesFallbackLabel) input.setAttribute('aria-label', taskLabel);
    }
  }, [taskLabel]);

  const baseInfoRef = React.useRef({ mode, treeRoot });
  React.useEffect(() => {
    baseInfoRef.current = { mode, treeRoot };
  }, [mode, treeRoot]);

  React.useEffect(() => {
    const node = contentRef.current;
    if (!node) return;
    let cancelled = false;
    let ready = false;
    let md: MarkdownAPI | null = null;
    let lastSource: string | null = null;
    let lastContext: PreviewRenderContext | null = null;
    let lastTheme: boolean | null = null;
    let diagrams: AbortController | null = null;
    let parsed: {
      remote: boolean;
      html: string;
      tasks: Map<string, TaskCheckbox>;
    } | null = null;
    let editTaskCheckbox: ReturnType<
      EditorManager['captureTaskCheckboxEditor']
    > = null;
    const mac =
      platform === 'darwin' ||
      (platform === 'web' && getOSPlatform() === 'MacOS');

    const isDiffActive = () => {
      const path =
        fileManager?.activeFile ?? fileManager?.getSnapshot().activeFile;
      return Boolean(path && fileManager?.getDiffTab?.(path));
    };

    const render = () => {
      if (!md) return;
      const taskInputs = taskInputsRef.current;
      const source = editorManager?.getValue() ?? '';
      // FileManager can swap the model and render before React receives the
      // new tab snapshot. Read the path for the model that supplied the text.
      const documentPath =
        fileManager?.getActiveDocumentPath?.() ??
        fileManager?.getSnapshot().activeFile;
      const context: PreviewRenderContext = {
        ...baseInfoRef.current,
        activeEditablePath: fileManager?.getActiveEditablePath() ?? null,
        remote: isRemotePath(documentPath),
      };
      const nextEdit = isDiffActive()
        ? null
        : (editorManager?.captureTaskCheckboxEditor?.() ?? null);
      const editable = Boolean(nextEdit);
      const sourceChanged = source !== lastSource;
      const contextChanged =
        context.mode !== lastContext?.mode ||
        context.treeRoot !== lastContext?.treeRoot ||
        context.activeEditablePath !== lastContext?.activeEditablePath ||
        context.remote !== lastContext?.remote;
      const modelChanged = nextEdit?.model !== editTaskCheckbox?.model;
      // A surviving HTML label can forward a pending click to a new input.
      const refreshContent =
        sourceChanged ||
        contextChanged ||
        (modelChanged &&
          Array.from(taskInputs.keys()).some((input) => input.labels?.length));
      try {
        // Marker-only changes leave the rendered document structure intact.
        // Retain disclosure state, focus, and diagrams while syncing inputs.
        const rebuild =
          refreshContent &&
          !(
            lastSource !== null &&
            !contextChanged &&
            nextEdit &&
            !modelChanged &&
            syncTaskCheckboxes(taskInputs, lastSource, source)
          );
        if (rebuild) {
          if (!parsed || sourceChanged || context.remote !== parsed.remote) {
            const tasks = new Map<string, TaskCheckbox>();
            let nonce: string | undefined;
            const html = md.render(source, context.remote, (task) => {
              // A render-scoped identifier binds only generated checkboxes
              // to a position in the source document.
              nonce ??= Array.from(
                crypto.getRandomValues(new Uint32Array(4)),
                (value) => value.toString(36),
              ).join('-');
              const id = `${nonce}-${tasks.size}`;
              tasks.set(id, task);
              return id;
            });
            parsed = { remote: context.remote, html, tasks };
          }
          const fragment = buildPreviewFragment(parsed.html, context);
          const focused = document.activeElement;
          // A source edit can move another task into the focused position.
          // Restore focus by position only when the source is unchanged.
          const focusedTask =
            !sourceChanged && focused instanceof HTMLInputElement
              ? taskInputs.get(focused)
              : null;
          const nextInputs = collectTaskCheckboxes(
            fragment,
            parsed.tasks,
            editable,
            taskLabelRef.current,
          );
          taskInputsRef.current = nextInputs;
          node.replaceChildren(fragment);
          if (
            focusedTask &&
            nextEdit &&
            nextEdit.model === editTaskCheckbox?.model
          ) {
            for (const [input, task] of nextInputs) {
              if (
                task.lineNumber === focusedTask.lineNumber &&
                task.column === focusedTask.column
              ) {
                input.focus({ preventScroll: true });
                break;
              }
            }
          }
        } else {
          if (sourceChanged) parsed = null;
          if (taskInputs.size && modelChanged) {
            // A native click can still be pending on a control from the old model.
            const replacements = new Map<
              HTMLInputElement,
              PreviewTaskCheckbox
            >();
            for (const [input, task] of taskInputs) {
              const replacement = input.cloneNode() as HTMLInputElement;
              replacement.disabled = !editable;
              replacement.checked = replacement.defaultChecked;
              input.replaceWith(replacement);
              replacements.set(replacement, task);
            }
            taskInputsRef.current = replacements;
          }
        }
        lastSource = source;
        lastContext = context;
        editTaskCheckbox = nextEdit;
        if (
          !ready &&
          onReadyChange &&
          editorManager?.getMkEditor()?.getModel()
        ) {
          ready = true;
          onReadyChange(true);
        }

        if (!rebuild && themeRef.current === lastTheme) return;
        diagrams?.abort();
        diagrams = new AbortController();
        const signal = diagrams.signal;
        lastTheme = themeRef.current;
        refreshLines();
        if (node.querySelector('[data-diagram="mermaid"]')) {
          void renderMermaidDiagrams(node, themeRef.current, signal).then(
            () => {
              if (!signal.aborted) refreshLines();
            },
          );
        }
      } catch (error) {
        logger.error('PreviewPane.render', error);
      }
    };

    const onTaskChange = (event: Event) => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement)) return;
      const task = taskInputsRef.current.get(input);
      if (!task) return;
      if (isDiffActive() || !editTaskCheckbox?.setChecked(task, input.checked))
        input.checked = input.defaultChecked;
      render();
    };

    const onTaskKeyDown = (event: KeyboardEvent) => {
      const input = event.target;
      if (
        !(input instanceof HTMLInputElement) ||
        input.disabled ||
        !taskInputsRef.current.has(input) ||
        event.defaultPrevented ||
        event.altKey ||
        event.isComposing ||
        !(mac
          ? event.metaKey && !event.ctrlKey
          : event.ctrlKey && !event.metaKey)
      )
        return;

      const key = event.key.toLowerCase();
      const command =
        key === 'z'
          ? event.shiftKey
            ? 'redo'
            : 'undo'
          : !mac && key === 'y' && !event.shiftKey
            ? 'redo'
            : null;
      if (
        command &&
        !isDiffActive() &&
        editTaskCheckbox?.editHistory(command)
      ) {
        event.preventDefault();
        render();
      }
    };

    // Load Markdown once, then wire up the render handler. While the
    // chunk is in flight, any editor:render dispatches are silently
    // dropped — the catch-up `render()` call after the load handles
    // the initial state, and subsequent edits stay within the editor's
    // debounce window so nothing visible is lost.
    void loadMarkdown()
      .then((api) => {
        if (cancelled) return;
        md = api;
        render();
      })
      .catch((error) => logger.error('PreviewPane.loadMarkdown', error));

    dispatcher.addEventListener('editor:render', render);
    node.addEventListener('change', onTaskChange);
    node.addEventListener('keydown', onTaskKeyDown);
    return () => {
      cancelled = true;
      diagrams?.abort();
      dispatcher.removeEventListener('editor:render', render);
      node.removeEventListener('change', onTaskChange);
      node.removeEventListener('keydown', onTaskKeyDown);
      taskInputsRef.current.clear();
      if (ready) onReadyChange?.(false);
    };
  }, [dispatcher, editorManager, fileManager, onReadyChange, platform]);

  React.useEffect(() => {
    themeRef.current = effectiveDarkmode;
    dispatcher.render();
  }, [effectiveDarkmode, dispatcher]);

  // Re-render the preview whenever the asset base directory changes
  // (new tab opens, workspace folder swapped). Without this, the
  // preview would only refresh on the next content edit, and image
  // URLs would still point at the previous file's directory.
  React.useEffect(() => {
    dispatcher.render();
  }, [activeFile, mode, treeRoot, dispatcher]);

  // Event delegation for the per-codeblock copy button. The button is
  // generated by Markdown.ts inside an innerHTML write, so React can't
  // bind onClick directly — instead we listen on the host once and walk
  // up to find the `.md-codeblock` wrapper. The original source is
  // stashed there as a base64 `data-source` attribute (avoids reading
  // hljs span fragments from textContent).
  React.useEffect(() => {
    const node = contentRef.current;
    if (!node) return;

    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      const btn = target?.closest('.md-codeblock-copy') as HTMLElement | null;
      if (!btn) return;
      const wrapper = btn.closest('.md-codeblock') as HTMLElement | null;
      const encoded = wrapper?.getAttribute('data-source');
      if (!encoded) return;
      try {
        const binary = atob(encoded);
        const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
        const text = new TextDecoder().decode(bytes);
        void navigator.clipboard
          .writeText(text)
          .then(() => sonnerToast('success', t('navbar:code_copied')))
          .catch((error) => logger.error('PreviewPane.copy', error));
      } catch (err) {
        logger?.error('PreviewPane.copy', JSON.stringify(err));
      }
    };

    node.addEventListener('click', onClick);
    return () => node.removeEventListener('click', onClick);
  }, [t]);

  return (
    <div id="preview" className="flex flex-col split-preview">
      <div ref={contentRef} id="preview-content" className="container-fluid" />
    </div>
  );
};

function syncTaskCheckboxes(
  inputs: Map<HTMLInputElement, PreviewTaskCheckbox>,
  previousSource: string,
  source: string,
): boolean {
  if (!inputs.size) return false;
  const previousLines = previousSource.split(/\r\n?|\n/);
  const lines = source.split(/\r\n?|\n/);
  if (lines.length !== previousLines.length) return false;

  const changes: [HTMLInputElement, PreviewTaskCheckbox][] = [];
  for (const [input, task] of inputs) {
    const lineIndex = task.lineNumber - 1;
    const previousLine = previousLines[lineIndex];
    const line = lines[lineIndex];
    if (line === previousLine) continue;

    const start = task.column - 1;
    const marker = /^\[[ xX]?\]/.exec(line.slice(start))?.[0];
    if (
      !marker ||
      line !==
        previousLine.slice(0, start) +
          marker +
          previousLine.slice(start + task.marker.length)
    )
      return false;

    lines[lineIndex] = previousLine;
    changes.push([input, { ...task, marker }]);
  }
  if (lines.some((line, index) => line !== previousLines[index])) return false;

  for (const [input, task] of changes) {
    const checked = /x/i.test(task.marker);
    input.defaultChecked = checked;
    input.checked = checked;
    inputs.set(input, task);
  }
  return true;
}

function collectTaskCheckboxes(
  fragment: DocumentFragment,
  tasks: Map<string, TaskCheckbox>,
  editable: boolean,
  taskLabel: string,
): Map<HTMLInputElement, PreviewTaskCheckbox> {
  const inputs = new Map<HTMLInputElement, PreviewTaskCheckbox>();
  for (const element of fragment.querySelectorAll(
    `[${taskCheckboxAttribute}]`,
  )) {
    const id = element.getAttribute(taskCheckboxAttribute)!;
    const task = tasks.get(id);
    if (
      task &&
      element instanceof HTMLInputElement &&
      element.type === 'checkbox'
    ) {
      element.disabled = !editable;
      const usesFallbackLabel = !element.hasAttribute('aria-label');
      if (usesFallbackLabel) {
        element.setAttribute('aria-label', taskLabel);
      }
      inputs.set(element, { ...task, usesFallbackLabel });
    } else {
      element.removeAttribute(taskCheckboxAttribute);
    }
  }
  return inputs;
}

/**
 * Parse the rendered markdown HTML into an off-DOM `<template>` so we
 * can rewrite relative `<img>` and `<a>` URLs before the browser
 * starts fetching them. Without this rewrite, a relative image like
 * `![](collector.png)` resolves against the bundle's `dist/` directory
 * and 404s — the file actually lives in the workspace folder.
 *
 * Only runs in desktop mode. Web mode would need to async-resolve
 * each handle into a blob URL (separate workstream).
 */
function buildPreviewFragment(
  html: string,
  ctx: PreviewRenderContext,
): DocumentFragment {
  const template = document.createElement('template');
  // Web previews share an origin with short-lived OAuth credentials. Sanitize
  // even local/untitled documents before inserting user-authored HTML there.
  // Keep safe HTML and generated KaTeX/SVG markup; desktop behavior is unchanged.
  template.innerHTML =
    ctx.mode === 'web'
      ? DOMPurify.sanitize(html, {
          FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed'],
        })
      : html;

  if (ctx.remote) {
    // Never guess local paths for cloud documents. Raw HTML is disabled when
    // rendering these documents, so only Markdown-generated URLs need handling.
    for (const node of template.content.querySelectorAll('img[src],a[href]')) {
      const attribute = node.tagName === 'IMG' ? 'src' : 'href';
      const value = node.getAttribute(attribute)!;
      if (isLocalAssetPath(value) || /^mked:/i.test(value))
        node.removeAttribute(attribute);
    }
    return template.content;
  }

  if (ctx.mode !== 'desktop') return template.content;

  // Prefer the active editable file's directory so `![](sibling.png)`
  // works the way CommonMark prescribes; fall back to the workspace
  // root so a freshly-mounted preview without an open file still
  // resolves image paths to something useful.
  let baseDir: string | null = null;
  if (ctx.activeEditablePath) {
    baseDir = dirnameOf(ctx.activeEditablePath);
  } else if (ctx.treeRoot) {
    baseDir = ctx.treeRoot;
  }

  const imgs = template.content.querySelectorAll('img');
  for (const img of imgs) {
    const src = img.getAttribute('src');
    if (!src) continue;
    const resolved = resolveLocalAssetSrc(src, {
      baseDir,
      workspaceRoot: ctx.treeRoot,
    });
    if (resolved) {
      img.setAttribute('src', resolved);
    } else if (isLocalAssetPath(src)) {
      // Rejected paths must not fall back to browser resolution, which
      // could load an absolute path outside the workspace. This also
      // suppresses bundle-relative requests before restore supplies a base.
      img.removeAttribute('src');
    }
  }
  // Same treatment for anchor hrefs that point at on-disk assets
  // (PDFs, images opened as links). Markdown links that resolve to
  // `.md` siblings are intercepted by MkedLinkProvider into `mked://`
  // URLs upstream and won't match here (the scheme check short-
  // circuits the resolver).
  const anchors = template.content.querySelectorAll('a[href]');
  for (const a of anchors) {
    const href = a.getAttribute('href');
    if (!href) continue;
    const resolved = resolveLocalAssetSrc(href, {
      baseDir,
      workspaceRoot: ctx.treeRoot,
    });
    if (resolved) {
      a.setAttribute('href', resolved);
    } else if (isLocalAssetPath(href)) {
      // Apply the same local-path containment policy as images.
      a.removeAttribute('href');
    }
  }

  return template.content;
}
