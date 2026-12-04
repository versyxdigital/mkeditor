import * as React from 'react';
import { act, fireEvent, waitFor } from '@testing-library/react';

import { EditorManager } from '../../src/browser/core/EditorManager';
import { EditorDispatcher } from '../../src/browser/events/EditorDispatcher';
import type { FileManager } from '../../src/browser/core/FileManager';
import { PreviewPane } from '../../src/browser/react/components/PreviewPane';
import { renderMermaidDiagrams } from '../../src/browser/mermaid';
import { t } from '../../src/browser/i18n';
import {
  renderWithProviders,
  fakeDispatcher,
  fakeFileManager,
  fakeFileTreeManager,
} from '../utils/render';

// Stub the markdown renderer + ScrollSync helper so we exercise the
// dispatch-→-innerHTML wiring without depending on markdown-it / KaTeX
// /highlight.js being available in jsdom. PreviewPane dynamic-imports
// Markdown (so its bundle ends up in a separate webpack chunk); the
// mock is hooked under the same module path that the dynamic import
// resolves to.
jest.mock('../../src/browser/core/Markdown', () => ({
  renderAssistantMarkdown: jest.fn(
    () =>
      '<img src="relative.png"><a href="other.md">Other</a><a href="https://example.test">External</a>',
  ),
  Markdown: {
    render: jest.fn((src: string) => `<article>${src}</article>`),
  },
}));

jest.mock('../../src/browser/extensions/editor/ScrollSync', () => ({
  ScrollSync: jest.fn(),
  refreshLines: jest.fn(),
}));

jest.mock('../../src/browser/mermaid', () => ({
  renderMermaidDiagrams: jest.fn(async () => {}),
}));

jest.mock('../../src/browser/assets/intro', () => ({
  welcomeMarkdown: '# Welcome',
}));

jest.mock('../../src/browser/i18n', () => ({
  ...jest.requireActual('../../src/browser/i18n'),
  t: jest.fn((key: string) => key),
}));

describe('<PreviewPane>', () => {
  it('edits the current marker and ignores raw or stale checkboxes', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    const actual = jest.requireActual<
      typeof import('../../src/browser/core/Markdown')
    >('../../src/browser/core/Markdown');
    const renderer = Markdown.render as jest.Mock;
    const previousRender = renderer.getMockImplementation()!;
    renderer.mockImplementation(actual.Markdown.render.bind(actual.Markdown));
    try {
      const documentFor = (marker: string) =>
        [
          '<details>',
          '<summary>Checklist</summary>',
          '',
          `- ${marker} Task`,
          '- []',
          '',
          '<input type="checkbox" aria-label="Raw" data-mkeditor-task-checkbox="fake-0">',
          '</details>',
        ].join('\n');
      let source = documentFor('[]');
      let version = 1;
      const replaceSource = (text: string) => {
        source = text;
        version++;
      };

      const offsetAt = (lineNumber: number, column: number) =>
        source
          .split('\n')
          .slice(0, lineNumber - 1)
          .reduce((offset, line) => offset + line.length + 1, column - 1);
      type Range = {
        startLineNumber: number;
        startColumn: number;
        endColumn: number;
      };
      const dispatcher = new EditorDispatcher();
      const editorManager = new EditorManager({ dispatcher });
      const model = {
        getVersionId: () => version,

        getValueInRange: (range: Range) =>
          source.slice(
            offsetAt(range.startLineNumber, range.startColumn),
            offsetAt(range.startLineNumber, range.endColumn),
          ),

        undo: jest.fn(() => replaceSource(documentFor('[]'))),
        redo: jest.fn(() => replaceSource(documentFor('[X]'))),
      };
      let activeModel = model;
      let readOnly = false;
      const path = 'C:/workspace/tasks.md';
      const diff = {
        path: 'diff://task-review',
        name: 'Diff',
        kind: 'diff' as const,
      };
      const files = fakeFileManager({
        activeFile: path,
        activeEditablePath: path,
        tabs: [{ path, name: 'Tasks' }, diff],
      });
      const fileManager = {
        ...files,
        getDiffTab: (id: string) =>
          id === diff.path ? { original: '', modified: '' } : undefined,
      };
      const pushUndoStop = jest.fn();
      const executeEdits = jest.fn(
        (
          _origin: string,
          [{ range, text }]: { range: Range; text: string }[],
        ) => {
          replaceSource(
            source.slice(
              0,
              offsetAt(range.startLineNumber, range.startColumn),
            ) +
              text +
              source.slice(offsetAt(range.startLineNumber, range.endColumn)),
          );
          return true;
        },
      );
      Object.assign(editorManager, {
        mkeditor: {
          getModel: () => activeModel,

          getValue: () => source,

          getRawOptions: () => ({ readOnly }),
          pushUndoStop,
          executeEdits,
        },
      });
      const view = renderWithProviders(<PreviewPane />, {
        managers: {
          dispatcher,
          editorManager,
          fileManager: fileManager as unknown as FileManager,
        },
      });
      const summary = await view.findByText('Checklist');
      const disclosure = summary.closest('details')!;
      disclosure.open = true;
      const task = await view.findByRole('checkbox', { name: 'Task' });
      expect(task).toBeEnabled();
      const initialRenderCount = renderer.mock.calls.length;
      expect(
        view.getByRole('checkbox', { name: 'app:task_checkbox' }),
      ).toBeEnabled();
      fireEvent.click(view.getByRole('checkbox', { name: 'Raw' }));
      expect(executeEdits).not.toHaveBeenCalled();

      task.focus();
      fireEvent.click(task);
      expect(source).toBe(documentFor('[X]'));
      expect(executeEdits).toHaveBeenCalledTimes(1);
      expect(pushUndoStop).toHaveBeenCalledTimes(2);
      const checked = view.getByRole<HTMLInputElement>('checkbox', {
        name: 'Task',
      });
      expect(checked.defaultChecked).toBe(true);
      expect(checked).toHaveFocus();
      expect(checked).toBe(task);
      expect(checked.closest('details')).toBe(disclosure);
      expect(disclosure.open).toBe(true);

      expect(fireEvent.keyDown(task, { key: 'z', ctrlKey: true })).toBe(false);
      expect(model.undo).toHaveBeenCalledTimes(1);
      expect(task).not.toBeChecked();
      expect(task).toHaveFocus();
      expect(fireEvent.keyDown(task, { key: 'y', ctrlKey: true })).toBe(false);
      expect(model.redo).toHaveBeenCalledTimes(1);
      expect(task).toBeChecked();
      expect(task).toHaveFocus();
      expect(renderer).toHaveBeenCalledTimes(initialRenderCount);

      // The editor has changed, but its debounced render has yet to run.
      replaceSource(documentFor('[ ]'));
      fireEvent.click(checked);
      expect(executeEdits).toHaveBeenCalledTimes(1);
      expect(view.getByRole('checkbox', { name: 'Task' })).not.toBeChecked();

      replaceSource(documentFor('[x]'));
      act(() => dispatcher.render());
      const checkedAgain = view.getByRole('checkbox', { name: 'Task' });
      expect(checkedAgain).toBeChecked();
      fireEvent.click(checkedAgain);
      expect(source).toBe(documentFor('[ ]'));

      const pending = view.getByRole('checkbox', { name: 'Task' });
      activeModel = { ...model };
      fireEvent.click(pending);
      expect(source).toBe(documentFor('[ ]'));
      expect(executeEdits).toHaveBeenCalledTimes(2);
      expect(pending).not.toBeChecked();

      const pressed = view.getByRole('checkbox', { name: 'Task' });
      const renderCount = renderer.mock.calls.length;
      fireEvent.pointerDown(pressed);
      activeModel = { ...model };
      act(() => dispatcher.render());
      const replacement = view.getByRole('checkbox', { name: 'Task' });
      expect(replacement).not.toBe(pressed);
      expect(replacement.closest('details')).toBe(disclosure);
      expect(disclosure.open).toBe(true);
      expect(renderer).toHaveBeenCalledTimes(renderCount);
      fireEvent.pointerUp(pressed);
      fireEvent.click(pressed);
      expect(replacement).not.toBeChecked();
      expect(executeEdits).toHaveBeenCalledTimes(2);

      readOnly = true;
      fireEvent.click(replacement);
      expect(executeEdits).toHaveBeenCalledTimes(2);
      expect(view.getByRole('checkbox', { name: 'Task' })).toBeDisabled();
      readOnly = false;
      act(() => dispatcher.render());
      const editable = view.getByRole('checkbox', { name: 'Task' });
      expect(editable).toBeEnabled();

      act(() => {
        files.activateFile(diff.path);
        fireEvent.click(editable);
      });
      expect(source).toBe(documentFor('[ ]'));
      expect(executeEdits).toHaveBeenCalledTimes(2);
      expect(view.getByRole('checkbox', { name: 'Task' })).toBeDisabled();
      act(() => files.activateFile(path));
      expect(view.getByRole('checkbox', { name: 'Task' })).toBeEnabled();
      replaceSource(documentFor('[X]').replace('] Task\n', '] Revised task\n'));
      act(() => dispatcher.render());
      expect(
        view.getByRole('checkbox', { name: 'Revised task' }),
      ).toBeChecked();
      act(() => files.activateFile(diff.path));
      expect(
        view.getByRole('checkbox', { name: 'Revised task' }),
      ).toBeDisabled();

      act(() => files.activateFile(path));
      const revised = view.getByRole('checkbox', { name: 'Revised task' });
      revised.focus();
      const reordered = source.replace(
        '- [X] Revised task\n- []',
        '- [] Another task\n- [X] Revised task',
      );
      model.undo.mockImplementationOnce(() => replaceSource(reordered));
      expect(fireEvent.keyDown(revised, { key: 'z', ctrlKey: true })).toBe(
        false,
      );
      const another = view.getByRole('checkbox', { name: 'Another task' });
      expect(another).not.toHaveFocus();
      expect(another).not.toBeChecked();

      replaceSource('<label>\n\n- [] Labeled task\n\n</label>');
      act(() => dispatcher.render());
      const input = view.getByRole<HTMLInputElement>('checkbox', {
        name: 'Labeled task',
      });
      const label = input.labels?.item(0);
      expect(label?.control).toBe(input);
      const labeledRenderCount = renderer.mock.calls.length;
      fireEvent.pointerDown(label!);
      activeModel = { ...model };
      act(() => dispatcher.render());
      const nextInput = view.getByRole<HTMLInputElement>('checkbox', {
        name: 'Labeled task',
      });
      expect(nextInput.labels?.item(0)).not.toBe(label);
      expect(renderer).toHaveBeenCalledTimes(labeledRenderCount);
      fireEvent.pointerUp(label!);
      fireEvent.click(label!);
      expect(nextInput).not.toBeChecked();
      expect(executeEdits).toHaveBeenCalledTimes(2);
    } finally {
      renderer.mockImplementation(previousRender);
    }
  });

  it('translates unnamed tasks without rebuilding the preview or changing authored labels', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    const actual = jest.requireActual<
      typeof import('../../src/browser/core/Markdown')
    >('../../src/browser/core/Markdown');
    const renderer = Markdown.render as jest.Mock;
    renderer.mockClear();
    renderer.mockImplementationOnce(
      actual.Markdown.render.bind(actual.Markdown),
    );
    const translate = jest.mocked(t);
    translate.mockImplementation((key) =>
      key === 'app:task_checkbox' ? 'Task' : key,
    );

    try {
      const source =
        '<details>\n<summary>Checklist</summary>\n\n- [X]\n- [ ] Task\n\n</details>';
      const taskEditor = {
        model: {},
        setChecked: jest.fn(),
        editHistory: jest.fn(),
      };
      const view = renderWithProviders(<PreviewPane />, {
        managers: {
          editorManager: {
            getValue: () => source,

            captureTaskCheckboxEditor: () => taskEditor,
          } as unknown as EditorManager,
        },
      });
      const summary = await view.findByText('Checklist');
      const details = summary.closest('details')!;
      details.open = true;
      const [unnamed, named] = view.getAllByRole('checkbox', { name: 'Task' });
      unnamed.focus();

      translate.mockImplementation((key) =>
        key === 'app:task_checkbox' ? 'Tâche' : key,
      );
      view.rerender(<PreviewPane />);

      await waitFor(() => expect(unnamed).toHaveAccessibleName('Tâche'));
      expect(view.getByRole('checkbox', { name: 'Tâche' })).toBe(unnamed);
      expect(view.getByRole('checkbox', { name: 'Task' })).toBe(named);
      expect(unnamed).toBeChecked();
      expect(named).not.toBeChecked();
      expect(unnamed).toHaveFocus();
      expect(details.open).toBe(true);
      expect(renderer).toHaveBeenCalledTimes(1);
    } finally {
      translate.mockImplementation((key) => key);
    }
  });

  it('sanitizes executable HTML in local web previews while preserving document markup', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    (Markdown.render as jest.Mock).mockReturnValueOnce(
      '<h1>Safe heading</h1><details><summary>Details</summary>Text</details>' +
        '<ul><li class="task-list-item"><input type="checkbox" disabled checked aria-label="Task"> Task</li></ul>' +
        '<img src="missing.png" onerror="window.compromised=true">' +
        '<a href="javascript:alert(1)">Unsafe</a>' +
        '<svg onload="alert(1)"><circle r="1" /></svg>' +
        '<script>alert(1)</script><style>body{display:none}</style>' +
        '<iframe srcdoc="evil"></iframe><form action="/capture"><input></form>',
    );
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'web',
        editorManager: { getValue: () => 'untrusted local document' } as never,
        fileManager: fakeFileManager({ activeFile: 'notes/test.md' }) as never,
      },
    });
    await waitFor(() =>
      expect(container.querySelector('h1')).toHaveTextContent('Safe heading'),
    );
    expect(container.querySelector('details summary')).toHaveTextContent(
      'Details',
    );
    const checkbox = container.querySelector('li > input');
    expect(checkbox).toBeChecked();
    expect(checkbox).toBeDisabled();
    expect(checkbox).toHaveAccessibleName('Task');
    expect(container.querySelector('img')).not.toHaveAttribute('onerror');
    expect(container.querySelector('a')).not.toHaveAttribute('href');
    expect(container.querySelector('svg')).not.toHaveAttribute('onload');
    expect(container.querySelector('script,style,iframe,form')).toBeNull();
  });

  it('renders document diagrams and aborts obsolete work when text changes or the preview unmounts', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    const renderer = Markdown.render as jest.Mock;
    renderer.mockReturnValueOnce(
      '<div data-diagram="mermaid" data-source="QQ=="><pre>A</pre></div>',
    );
    const dispatcher = fakeDispatcher();
    let value = 'first diagram';
    const view = renderWithProviders(<PreviewPane />, {
      managers: {
        dispatcher: dispatcher as never,
        editorManager: { getValue: () => value } as never,
      },
    });
    await waitFor(() => expect(renderMermaidDiagrams).toHaveBeenCalledTimes(1));
    const first = jest.mocked(renderMermaidDiagrams).mock.calls[0][2];
    expect(first.aborted).toBe(false);
    renderer.mockReturnValueOnce(
      '<div data-diagram="mermaid" data-source="Qg=="><pre>B</pre></div>',
    );
    value = 'next diagram';
    act(() => dispatcher.render());
    expect(first.aborted).toBe(true);
    expect(view.container.querySelector('pre')?.textContent).toBe('B');
    const second = jest.mocked(renderMermaidDiagrams).mock.calls[1][2];
    view.unmount();
    expect(second.aborted).toBe(true);
  });
  it('remote documents use safe rendering and never resolve relative assets against a local workspace', async () => {
    const {
      renderAssistantMarkdown,
    } = require('../../src/browser/core/Markdown');
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'desktop',
        fileManager: fakeFileManager({
          activeFile: 'cloud-drive://connection/account/id',
        }) as never,
        fileTreeManager: fakeFileTreeManager({
          treeRoot: 'C:/private',
        }) as never,
        editorManager: { getValue: () => '![image](relative.png)' } as never,
      },
    });
    await waitFor(() =>
      expect(container.querySelector('img')).toBeInTheDocument(),
    );
    expect(renderAssistantMarkdown).toHaveBeenCalled();
    expect(container.querySelector('img')).not.toHaveAttribute('src');
    expect(container.querySelector('a')).not.toHaveAttribute('href');
    expect(container.querySelectorAll('a')[1]).toHaveAttribute(
      'href',
      'https://example.test',
    );
  });

  it('uses the active model’s rendering rules before the tab snapshot changes', async () => {
    const {
      renderAssistantMarkdown,
    } = require('../../src/browser/core/Markdown');
    const actual = jest.requireActual<
      typeof import('../../src/browser/core/Markdown')
    >('../../src/browser/core/Markdown');
    const remoteRenderer = renderAssistantMarkdown as jest.Mock;
    const previousRender = remoteRenderer.getMockImplementation()!;
    remoteRenderer.mockImplementation(actual.renderAssistantMarkdown);
    try {
      const source = '<mark>Markup probe</mark>';
      let documentPath = 'C:/work/local.md';
      const files = fakeFileManager({ activeFile: documentPath });
      const fileManager = {
        ...files,
        getActiveDocumentPath: () => documentPath,
      };
      const dispatcher = new EditorDispatcher();
      const { container } = renderWithProviders(<PreviewPane />, {
        managers: {
          mode: 'desktop',
          dispatcher,
          fileManager: fileManager as unknown as FileManager,
          editorManager: { getValue: () => source } as EditorManager,
        },
      });
      await waitFor(() =>
        expect(container.querySelector('mark')).toHaveTextContent(
          'Markup probe',
        ),
      );

      // FileManager swaps the model and dispatches before publishing the tab.
      documentPath = 'cloud-drive://connection/account/id';
      act(() => dispatcher.render());
      expect(files.getSnapshot().activeFile).toBe('C:/work/local.md');
      expect(container.querySelector('mark')).toBeNull();
      expect(container.querySelector('#preview-content')).toHaveTextContent(
        source,
      );
    } finally {
      remoteRenderer.mockImplementation(previousRender);
    }
  });

  it('reuses unchanged Markdown and DOM across duplicate render events', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    const renderer = Markdown.render as jest.Mock;
    renderer.mockClear();
    const dispatcher = fakeDispatcher();
    let value = '# Cached';
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        dispatcher: dispatcher as any,
        editorManager: { getValue: () => value } as any,
      },
    });
    await waitFor(() =>
      expect(container.querySelector('article')?.textContent).toBe('# Cached'),
    );
    const original = container.querySelector('article');
    act(() => {
      dispatcher.render();
      dispatcher.render();
    });
    expect(renderer).toHaveBeenCalledTimes(1);
    expect(container.querySelector('article')).toBe(original);
    value = '# Changed';
    act(() => {
      dispatcher.render();
    });
    expect(renderer).toHaveBeenCalledTimes(2);
    expect(container.querySelector('article')?.textContent).toBe('# Changed');
  });

  it('reuses parsed Markdown while rewriting assets after a file switch', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    const renderer = Markdown.render as jest.Mock;
    renderer.mockClear();
    renderer.mockReturnValueOnce('<img src="logo.png">');
    const dispatcher = fakeDispatcher();
    let editablePath = 'C:/work/first/readme.md';
    const files = fakeFileManager({ activeFile: editablePath });
    const fileManager = {
      ...files,
      getActiveEditablePath: () => editablePath,
    };
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'desktop',
        dispatcher: dispatcher as any,
        editorManager: { getValue: () => '![logo](logo.png)' } as any,
        fileManager: fileManager as unknown as FileManager,
        fileTreeManager: fakeFileTreeManager({ treeRoot: 'C:/work' }) as any,
      },
    });
    await waitFor(() =>
      expect(container.querySelector('img')?.getAttribute('src')).toBe(
        'file:///C:/work/first/logo.png',
      ),
    );
    act(() => {
      editablePath = 'C:/work/second/readme.md';
      dispatcher.render();
    });
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      'file:///C:/work/second/logo.png',
    );
    act(() => files.activateFile(editablePath));
    expect(renderer).toHaveBeenCalledTimes(1);
  });

  it('strips rejected absolute and relative local paths before they reach the live DOM', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    (Markdown.render as jest.Mock).mockReturnValueOnce(
      '<img src="/etc/private.png"><img src="../../private.png"><a href="D:/private.pdf">outside</a>',
    );
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'desktop',
        dispatcher: fakeDispatcher() as any,
        editorManager: { getValue: () => 'local assets' } as any,
        fileManager: fakeFileManager({
          activeFile: 'C:/work/notes/readme.md',
        }) as any,
        fileTreeManager: fakeFileTreeManager({ treeRoot: 'C:/work' }) as any,
      },
    });
    await waitFor(() =>
      expect(container.querySelectorAll('img')).toHaveLength(2),
    );
    expect(container.querySelector('img[src]')).toBeNull();
    expect(container.querySelector('a[href]')).toBeNull();
  });

  it('handles rejected clipboard promises without an unhandled rejection', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    (Markdown.render as jest.Mock).mockReturnValueOnce(
      '<div class="md-codeblock" data-source="aGVsbG8="><button class="md-codeblock-copy">Copy</button></div>',
    );
    const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = jest.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { container } = renderWithProviders(<PreviewPane />, {
        managers: {
          dispatcher: fakeDispatcher() as any,
          editorManager: { getValue: () => 'copy' } as any,
        },
      });
      await waitFor(() =>
        expect(container.querySelector('button')).not.toBeNull(),
      );
      await act(async () => {
        container.querySelector('button')!.click();
      });
      expect(writeText).toHaveBeenCalledWith('hello');
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      if (previous) Object.defineProperty(navigator, 'clipboard', previous);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('reports readiness after rendering the initial editor model', async () => {
    const dispatcher = fakeDispatcher();
    const onReadyChange = jest.fn();
    const editorManager = {
      getValue: jest.fn(() => '# Hello'),
      getMkEditor: jest.fn(() => ({ getModel: () => ({}) })),
      layout: jest.fn(),
      resetContent: jest.fn(),
      providers: {} as any,
    };

    const { container, unmount } = renderWithProviders(
      <PreviewPane onReadyChange={onReadyChange} />,
      {
        managers: {
          dispatcher: dispatcher as any,
          editorManager: editorManager as any,
        },
      },
    );

    const content = container.querySelector('#preview-content');
    expect(onReadyChange).not.toHaveBeenCalled();

    // The dynamic `import()` in PreviewPane resolves on a microtask;
    // wait for the first render to land.
    await waitFor(() => {
      expect(content?.innerHTML).toBe('<article># Hello</article>');
      expect(onReadyChange.mock.calls).toEqual([[true]]);
    });
    act(() => dispatcher.render());
    expect(onReadyChange.mock.calls).toEqual([[true]]);
    unmount();
    expect(onReadyChange.mock.calls).toEqual([[true], [false]]);
  });

  it('rewrites a relative <img> src to a file:// URL rooted at the active file directory (desktop)', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    (Markdown.render as jest.Mock).mockReturnValueOnce(
      '<p><img src="collector.png" alt="c"></p>',
    );
    const dispatcher = fakeDispatcher();
    const editorManager = {
      getValue: jest.fn(() => '![c](collector.png)'),
      getMkEditor: jest.fn(),
      layout: jest.fn(),
      resetContent: jest.fn(),
      providers: {} as any,
    };
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'desktop',
        dispatcher: dispatcher as any,
        editorManager: editorManager as any,
        fileManager: fakeFileManager({
          activeFile: 'C:/Users/chris/workspace/foo/readme.md',
        }) as any,
        fileTreeManager: fakeFileTreeManager({
          nodes: [],
          treeRoot: 'C:/Users/chris/workspace/foo',
        }) as any,
      },
    });
    await waitFor(() => {
      const img = container.querySelector('img');
      expect(img).not.toBeNull();
      expect(img!.getAttribute('src')).toBe(
        'file:///C:/Users/chris/workspace/foo/collector.png',
      );
    });
  });

  it('falls back to the workspace tree root when there is no active file (desktop)', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    (Markdown.render as jest.Mock).mockReturnValueOnce(
      '<p><img src="cover.png"></p>',
    );
    const dispatcher = fakeDispatcher();
    const editorManager = {
      getValue: jest.fn(() => '![](cover.png)'),
      getMkEditor: jest.fn(),
      layout: jest.fn(),
      resetContent: jest.fn(),
      providers: {} as any,
    };
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'desktop',
        dispatcher: dispatcher as any,
        editorManager: editorManager as any,
        fileManager: fakeFileManager({ activeFile: null }) as any,
        fileTreeManager: fakeFileTreeManager({
          nodes: [],
          treeRoot: '/home/chris/notes',
        }) as any,
      },
    });
    await waitFor(() => {
      const img = container.querySelector('img');
      expect(img!.getAttribute('src')).toBe(
        'file:///home/chris/notes/cover.png',
      );
    });
  });

  it('does not rewrite an http(s) <img> src', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    (Markdown.render as jest.Mock).mockReturnValueOnce(
      '<p><img src="https://example.com/foo.png"></p>',
    );
    const dispatcher = fakeDispatcher();
    const editorManager = {
      getValue: jest.fn(() => '![](https://example.com/foo.png)'),
      getMkEditor: jest.fn(),
      layout: jest.fn(),
      resetContent: jest.fn(),
      providers: {} as any,
    };
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'desktop',
        dispatcher: dispatcher as any,
        editorManager: editorManager as any,
        fileManager: fakeFileManager({
          activeFile: 'C:/work/readme.md',
        }) as any,
      },
    });
    await waitFor(() => {
      const img = container.querySelector('img');
      expect(img!.getAttribute('src')).toBe('https://example.com/foo.png');
    });
  });

  it('strips a relative <img> src on the first render before session restore propagates (avoids bundle-dir 404)', async () => {
    // Regression for the console error users saw on relaunch with a
    // saved tab open: PreviewPane's first paint runs after the
    // markdown chunk lands but before the restored activeFile makes
    // it through FilesContext, so the resolver has no baseDir to
    // work with. Leaving the relative src in place lets the browser
    // fetch `dist/collector.png` and 404. Blanking the src suppresses
    // the bad fetch; the next render (triggered by activeFile / tree
    // root effect) restores the proper file:// URL.
    const { Markdown } = require('../../src/browser/core/Markdown');
    (Markdown.render as jest.Mock).mockReturnValueOnce(
      '<p><img src="collector.png"></p>',
    );
    const dispatcher = fakeDispatcher();
    const editorManager = {
      getValue: jest.fn(() => '![](collector.png)'),
      getMkEditor: jest.fn(),
      layout: jest.fn(),
      resetContent: jest.fn(),
      providers: {} as any,
    };
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'desktop',
        dispatcher: dispatcher as any,
        editorManager: editorManager as any,
        // No active file and no tree root — the transitional state.
        fileManager: fakeFileManager({ activeFile: null }) as any,
        fileTreeManager: fakeFileTreeManager({
          nodes: [],
          treeRoot: null,
        }) as any,
      },
    });
    await waitFor(() => {
      const img = container.querySelector('img');
      expect(img).not.toBeNull();
      // The img element renders but with no src — no fetch issued.
      expect(img!.hasAttribute('src')).toBe(false);
    });
  });

  it('uses the last editable file path when the active tab is a diff:// overlay (desktop)', async () => {
    // Regression: when a tool-call inline diff is the active tab,
    // `FileManager.activeFile` holds a synthetic `diff://<toolCallId>`
    // id. Previously PreviewPane fed that straight into the asset
    // resolver as `baseDir`, producing `diff:/...` paths that
    // `isFilesystemPath` rejects, leaving the relative `<img src>`
    // intact and 404-ing against the bundle. Routing through
    // `getActiveEditablePath()` recovers the most-recent real file
    // and the preview keeps resolving images against it.
    const { Markdown } = require('../../src/browser/core/Markdown');
    (Markdown.render as jest.Mock).mockReturnValueOnce(
      '<p><img src="collector.png"></p>',
    );
    const dispatcher = fakeDispatcher();
    const editorManager = {
      getValue: jest.fn(() => '![](collector.png)'),
      getMkEditor: jest.fn(),
      layout: jest.fn(),
      resetContent: jest.fn(),
      providers: {} as any,
    };
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'desktop',
        dispatcher: dispatcher as any,
        editorManager: editorManager as any,
        fileManager: fakeFileManager({
          // Active tab is the diff overlay …
          activeFile: 'diff://tc-1',
          // … but the underlying real file is the editable path the
          // preview should resolve images against.
          activeEditablePath: 'C:/Users/chris/workspace/foo/readme.md',
        }) as any,
        fileTreeManager: fakeFileTreeManager({
          nodes: [],
          treeRoot: 'C:/Users/chris/workspace/foo',
        }) as any,
      },
    });
    await waitFor(() => {
      const img = container.querySelector('img');
      expect(img).not.toBeNull();
      expect(img!.getAttribute('src')).toBe(
        'file:///C:/Users/chris/workspace/foo/collector.png',
      );
    });
  });

  it('strips an out-of-workspace <img src="file:///..."> URL (workspace-containment guarantee)', async () => {
    // Preview HTML must not be able to reach arbitrary on-disk files
    // via an explicit `file://` URL. The resolver returns null on
    // policy reject; the caller strips the attribute so the browser
    // never issues the fetch.
    const { Markdown } = require('../../src/browser/core/Markdown');
    (Markdown.render as jest.Mock).mockReturnValueOnce(
      '<p><img src="file:///C:/Users/victim/Pictures/secret.png"></p>',
    );
    const dispatcher = fakeDispatcher();
    const editorManager = {
      getValue: jest.fn(
        () => '![](file:///C:/Users/victim/Pictures/secret.png)',
      ),
      getMkEditor: jest.fn(),
      layout: jest.fn(),
      resetContent: jest.fn(),
      providers: {} as any,
    };
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'desktop',
        dispatcher: dispatcher as any,
        editorManager: editorManager as any,
        fileManager: fakeFileManager({
          activeFile: 'C:/Users/chris/workspace/foo/readme.md',
        }) as any,
        fileTreeManager: fakeFileTreeManager({
          nodes: [],
          treeRoot: 'C:/Users/chris/workspace/foo',
        }) as any,
      },
    });
    await waitFor(() => {
      const img = container.querySelector('img');
      expect(img).not.toBeNull();
      expect(img!.hasAttribute('src')).toBe(false);
    });
  });

  it('rewrites an in-workspace <img src="file:///..."> URL through the resolver', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    (Markdown.render as jest.Mock).mockReturnValueOnce(
      '<p><img src="file:///C:/Users/chris/workspace/foo/cover.png"></p>',
    );
    const dispatcher = fakeDispatcher();
    const editorManager = {
      getValue: jest.fn(() => ''),
      getMkEditor: jest.fn(),
      layout: jest.fn(),
      resetContent: jest.fn(),
      providers: {} as any,
    };
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'desktop',
        dispatcher: dispatcher as any,
        editorManager: editorManager as any,
        fileManager: fakeFileManager({
          activeFile: 'C:/Users/chris/workspace/foo/readme.md',
        }) as any,
        fileTreeManager: fakeFileTreeManager({
          nodes: [],
          treeRoot: 'C:/Users/chris/workspace/foo',
        }) as any,
      },
    });
    await waitFor(() => {
      const img = container.querySelector('img');
      expect(img!.getAttribute('src')).toBe(
        'file:///C:/Users/chris/workspace/foo/cover.png',
      );
    });
  });

  it('strips an out-of-workspace <a href="file:///..."> link (no shell.openExternal escape)', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    (Markdown.render as jest.Mock).mockReturnValueOnce(
      '<p><a href="file:///C:/Users/victim/secret.pdf">link</a></p>',
    );
    const dispatcher = fakeDispatcher();
    const editorManager = {
      getValue: jest.fn(() => ''),
      getMkEditor: jest.fn(),
      layout: jest.fn(),
      resetContent: jest.fn(),
      providers: {} as any,
    };
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'desktop',
        dispatcher: dispatcher as any,
        editorManager: editorManager as any,
        fileManager: fakeFileManager({
          activeFile: 'C:/Users/chris/workspace/foo/readme.md',
        }) as any,
        fileTreeManager: fakeFileTreeManager({
          nodes: [],
          treeRoot: 'C:/Users/chris/workspace/foo',
        }) as any,
      },
    });
    await waitFor(() => {
      const a = container.querySelector('a');
      expect(a).not.toBeNull();
      expect(a!.hasAttribute('href')).toBe(false);
    });
  });

  it('does not rewrite anything in web mode (separate blob-URL workstream)', async () => {
    const { Markdown } = require('../../src/browser/core/Markdown');
    (Markdown.render as jest.Mock).mockReturnValueOnce(
      '<p><img src="cover.png"></p>',
    );
    const dispatcher = fakeDispatcher();
    const editorManager = {
      getValue: jest.fn(() => '![](cover.png)'),
      getMkEditor: jest.fn(),
      layout: jest.fn(),
      resetContent: jest.fn(),
      providers: {} as any,
    };
    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        mode: 'web',
        dispatcher: dispatcher as any,
        editorManager: editorManager as any,
        fileManager: fakeFileManager({
          activeFile: '/workspace/readme.md',
        }) as any,
      },
    });
    await waitFor(() => {
      const img = container.querySelector('img');
      expect(img!.getAttribute('src')).toBe('cover.png');
    });
  });

  it('re-renders the preview when the dispatcher fires editor:render', async () => {
    const dispatcher = fakeDispatcher();
    let value = '# v1';
    const editorManager = {
      getValue: jest.fn(() => value),
      getMkEditor: jest.fn(),
      layout: jest.fn(),
      resetContent: jest.fn(),
      providers: {} as any,
    };

    const { container } = renderWithProviders(<PreviewPane />, {
      managers: {
        dispatcher: dispatcher as any,
        editorManager: editorManager as any,
      },
    });

    const content = container.querySelector('#preview-content');
    await waitFor(() => {
      expect(content?.innerHTML).toBe('<article># v1</article>');
    });

    // Mutate the value the manager returns and dispatch — the pane
    // should re-render with the new content.
    value = '# v2';
    act(() => {
      dispatcher.render();
    });

    expect(content?.innerHTML).toBe('<article># v2</article>');
  });
});
