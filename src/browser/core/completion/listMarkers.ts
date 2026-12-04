import type { editor } from 'monaco-editor';
import { markdownColumnAfter, taskMarkerPrefix } from '../../markdownSyntax';

/**
 * Auto-continue list markers.
 *
 * @param mkeditor - the editor instance.
 */
export const autoContinueListMarkers = (
  mkeditor: editor.IStandaloneCodeEditor | null,
) => {
  const model = mkeditor?.getModel();
  const position = mkeditor?.getPosition();

  if (model && position) {
    const prevLineNumber = Math.max(1, position.lineNumber - 1);
    const prevLineText = model.getLineContent(prevLineNumber);

    // Derive next list prefix from previous line
    const nextPrefix = getNextListPrefix(prevLineText);
    if (nextPrefix) {
      const selection = mkeditor?.getSelection();
      if (selection) {
        const column = selection.positionColumn;
        // Nested task prefixes include their own indentation. Replace any
        // indentation Monaco inserted for Enter so it is only applied once.
        const replaceIndent =
          /^[ \t]/.test(nextPrefix) &&
          /^[ \t]*$/.test(
            model
              .getLineContent(selection.positionLineNumber)
              .slice(0, column - 1),
          );
        const insertRange = {
          startLineNumber: selection.positionLineNumber,
          startColumn: replaceIndent ? 1 : column,
          endLineNumber: selection.positionLineNumber,
          endColumn: column,
        };

        mkeditor?.executeEdits('mkeditor:auto-list', [
          {
            range: insertRange,
            text: nextPrefix,
            forceMoveMarkers: true,
          },
        ]);
      }
    }
  }
};

/**
 * Determine the next list prefix from the previous line, including the
 * indentation of a continued task.
 *
 * @param line - the line content
 * @returns
 */
export const getNextListPrefix = (line: string): string | null => {
  const taskBullet = /^([ \t]*)([-+*])([ \t]+)/.exec(line);
  if (taskBullet && taskMarkerPrefix.test(line.slice(taskBullet[0].length))) {
    const [, indent, marker, padding] = taskBullet;
    const markerEndColumn = markdownColumnAfter(indent) + marker.length;
    // Markdown treats padding beyond four columns as indented code.
    if (markdownColumnAfter(padding, markerEndColumn) - markerEndColumn <= 4) {
      return `${indent}${marker} [ ] `;
    }
  }

  // Unordered lists: preserve the same marker the user used
  const unordered = line.match(/^(\s*)([-+*])(?:\s+|$)/);
  if (unordered) {
    const marker = unordered[2];
    return `${marker} `;
  }

  // Ordered lists: increment the number and preserve delimiter
  const ordered = line.match(/^(\s*)(\d+)([.)])(?:\s+|$)/);
  if (ordered) {
    const n = parseInt(ordered[2], 10) + 1;
    const delim = ordered[3];
    return `${n}${delim} `;
  }

  return null;
};
