import type { MarkdownIt, StateBlock, Token } from 'markdown-it';

const taskMarker = /^\[[ \t]*(?:([xX])[ \t]*)?\](?=[ \t\n]|$)[ \t]*/;

function getTaskLine(state: StateBlock, line: number): string | null {
  const indent = state.sCount[line] - state.blkIndent;
  const start = state.bMarks[line] + state.tShift[line];
  if (indent < 0 || indent >= 4 || state.src[start] !== '[') return null;

  const content = state.src.slice(start, state.eMarks[line]);
  return taskMarker.test(content) ? content : null;
}

function standaloneTasks(state: StateBlock, start: number, end: number) {
  // Let Markdown parse the item's own paragraph when a list marker is present.
  if (state.listIndent >= 0) return false;
  let line = start;
  let content = getTaskLine(state, line);
  if (content === null) return false;

  const list = state.push('bullet_list_open', 'ul', 1);
  while (content !== null) {
    const map: [number, number] = [line, line + 1];
    state.push('list_item_open', 'li', 1).map = map;
    state.push('paragraph_open', 'p', 1).hidden = true;
    const inline = state.push('inline', '', 0);
    inline.content = content;
    inline.map = map;
    inline.children = [];
    state.push('paragraph_close', 'p', -1).hidden = true;
    state.push('list_item_close', 'li', -1);

    line++;
    content = line < end ? getTaskLine(state, line) : null;
  }
  state.push('bullet_list_close', 'ul', -1);
  list.map = [start, line];
  state.line = line;
  return true;
}

const TaskList = (md: MarkdownIt) => {
  md.block.ruler.before('paragraph', 'standalone_tasks', standaloneTasks);

  // Read the source marker before inline parsing can turn it into a link or
  // make escaped brackets indistinguishable from a marker.
  md.core.ruler.before('inline', 'task_lists', (state) => {
    const lists: Token[] = [];
    for (const [i, token] of state.tokens.entries()) {
      if (
        token.type === 'bullet_list_open' ||
        token.type === 'ordered_list_open'
      )
        lists.push(token);
      if (
        token.type === 'bullet_list_close' ||
        token.type === 'ordered_list_close'
      )
        lists.pop();
      if (token.type !== 'list_item_open') continue;

      const paragraph = state.tokens[i + 1];
      const inline = state.tokens[i + 2];
      if (paragraph?.type !== 'paragraph_open' || inline?.type !== 'inline')
        continue;
      const marker = taskMarker.exec(inline.content);
      if (!marker || !inline.children) continue;

      token.attrJoin('class', 'task-list-item');
      const list = lists.at(-1);
      if (
        list &&
        !list
          .attrGet('class')
          ?.toString()
          .split(' ')
          .includes('contains-task-list')
      )
        list.attrJoin('class', 'contains-task-list');

      inline.content = inline.content.slice(marker[0].length);
      const checkbox = new state.Token('task_checkbox', 'input', 0);
      checkbox.attrSet('class', 'task-list-checkbox');
      checkbox.attrSet('type', 'checkbox');
      checkbox.attrSet('disabled', '');
      if (marker[1]) checkbox.attrSet('checked', '');
      inline.children.push(checkbox);
    }
  });

  md.renderer.rules.task_checkbox = (tokens, index, options, env, self) => {
    const label = self
      .renderInlineAsText(
        tokens.slice(index + 1).filter((token) => token.type !== 'html_inline'),
        options,
        env,
      )
      .trim();
    if (label) tokens[index].attrSet('aria-label', label);
    return self.renderToken(tokens, index, options) + ' ';
  };
};

export default TaskList;
