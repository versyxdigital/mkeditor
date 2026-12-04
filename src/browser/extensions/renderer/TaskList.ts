import type { MarkdownIt } from 'markdown-it';
import { taskMarkerPrefix } from '../../markdownSyntax';

export const taskCheckboxAttribute = 'data-mkeditor-task-checkbox';

export interface TaskCheckbox {
  lineNumber: number;
  column: number;
  marker: string;
}

export type RegisterTaskCheckbox = (task: TaskCheckbox) => string;

const TaskList = (md: MarkdownIt) => {
  md.core.ruler.before('inline', 'task_list', (state) => {
    const registerTaskCheckbox = state.env?.registerTaskCheckbox as
      RegisterTaskCheckbox | undefined;
    let sourceLines: string[] | undefined;
    const lists: typeof state.tokens = [];
    for (const [index, token] of state.tokens.entries()) {
      if (
        token.type === 'bullet_list_open' ||
        token.type === 'ordered_list_open'
      ) {
        lists.push(token);
      } else if (
        token.type === 'bullet_list_close' ||
        token.type === 'ordered_list_close'
      ) {
        lists.pop();
      }
      if (token.type !== 'list_item_open') continue;

      const paragraph = state.tokens[index + 1];
      const inline = state.tokens[index + 2];
      if (paragraph?.type !== 'paragraph_open' || inline?.type !== 'inline')
        continue;

      // Read the source before inline parsing can resolve a marker as a link.
      const marker = taskMarkerPrefix.exec(inline.content);
      if (!marker || !inline.children) continue;

      token.attrJoin('class', 'task-list-item');
      const list = lists.at(-1);
      if (
        list &&
        !String(list.attrGet('class'))
          .split(/\s+/)
          .includes('contains-task-list')
      )
        list.attrJoin('class', 'contains-task-list');

      const checkbox = new state.Token('task_checkbox', 'input', 0);
      checkbox.attrSet('type', 'checkbox');
      checkbox.attrSet('disabled', '');
      const markerText = marker[1];
      if (/x/i.test(markerText)) checkbox.attrSet('checked', '');
      const line = inline.map?.[0];
      if (typeof registerTaskCheckbox === 'function' && line !== undefined) {
        sourceLines ??= state.src.split('\n');
        // Match the full first content line to skip any bracket text in
        // the prefixes the block parser removed, such as a footnote label.
        const firstContentLine = inline.content.split('\n', 1)[0].trimEnd();
        const sourceLine = sourceLines[line]?.trimEnd();
        if (sourceLine?.endsWith(firstContentLine)) {
          checkbox.attrSet(
            taskCheckboxAttribute,
            registerTaskCheckbox({
              lineNumber: line + 1,
              column: sourceLine.length - firstContentLine.length + 1,
              marker: markerText,
            }),
          );
        }
      }
      inline.content = inline.content.slice(marker[0].length);
      inline.children.push(checkbox);
    }
  });

  md.renderer.rules.task_checkbox = (tokens, index, options, env, self) => {
    const label = tokens
      .slice(index + 1)
      .map((token) => {
        switch (token.type) {
          case 'text':
          case 'code_inline':
          case 'emoji':
            return token.content;
          case 'image':
            return self.renderInlineAsText(token.children ?? [], options, env);
          case 'softbreak':
          case 'hardbreak':
            return ' ';
          default:
            return token.tag === 'math' ? token.content : '';
        }
      })
      .join('')
      .trim();
    if (label) tokens[index].attrSet('aria-label', label);
    return self.renderToken(tokens, index, options) + ' ';
  };
};

export default TaskList;
