import type { editor } from 'monaco-editor';
import {
  autoContinueListMarkers,
  getNextListPrefix,
} from '../src/browser/core/completion/listMarkers';
import { Markdown } from '../src/browser/core/Markdown';

it.each([
  ['- [] Review', '- [ ] ', true],
  ['- [X] Review', '- [ ] ', true],
  ['* [x]\tReview', '* [ ] ', true],
  ['+\t[ ] Review', '+ [ ] ', true],
  ['-    [] Review', '- [ ] ', true],
  [' -\t  [] Review', ' - [ ] ', true],
  ['- []\u00a0', '- ', false],
  ['- \u00a0[] Review', '- ', false],
  ['- []\u00a0Review', '- ', false],
  ['-     [] Review', '- ', false],
  [' -\t   [] Review', '- ', false],
  ['-    \t[] Review', '- ', false],
  ['- [](https://example.test)', '- ', false],
])('continues the bullet on Enter for %j', (source, prefix, task) => {
  expect(Markdown.render(source).includes('type="checkbox"')).toBe(task);
  expect(getNextListPrefix(source)).toBe(prefix);
});

it.each(['', '  '])(
  'continues a nested task when Monaco inserts %j before the cursor',
  (indentation) => {
    const executeEdits = jest.fn();
    const column = indentation.length + 1;
    const getLineContent = (lineNumber: number) =>
      lineNumber === 2 ? '  - [X] Review' : indentation;
    const mkeditor = {
      getModel: () => ({ getLineContent }),

      getPosition: () => ({ lineNumber: 3, column }),

      getSelection: () => ({
        positionLineNumber: 3,
        positionColumn: column,
      }),
      executeEdits,
    } as unknown as editor.IStandaloneCodeEditor;

    autoContinueListMarkers(mkeditor);

    expect(executeEdits).toHaveBeenCalledWith('mkeditor:auto-list', [
      {
        range: {
          startLineNumber: 3,
          startColumn: 1,
          endLineNumber: 3,
          endColumn: column,
        },
        text: '  - [ ] ',
        forceMoveMarkers: true,
      },
    ]);
  },
);
