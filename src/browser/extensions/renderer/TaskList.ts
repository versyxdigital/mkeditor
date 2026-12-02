import type { MarkdownIt } from 'markdown-it';

const TaskList = (md: MarkdownIt) => {
  md.core.ruler.before('inline', 'task_list', (state) => {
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
      const marker = /^\[([ xX])\](?:[ \t\n]+|$)/.exec(inline.content);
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

      inline.content = inline.content.slice(marker[0].length);
      const checkbox = new state.Token('task_checkbox', 'input', 0);
      checkbox.attrSet('type', 'checkbox');
      checkbox.attrSet('disabled', '');
      if (marker[1] !== ' ') checkbox.attrSet('checked', '');
      inline.children.push(checkbox);
    }
  });

  md.renderer.rules.task_checkbox = (tokens, index, options, _env, self) => {
    const label = tokens
      .slice(index + 1)
      .map((token) => {
        switch (token.type) {
          case 'text':
          case 'code_inline':
          case 'emoji':
          case 'image':
            return token.content;
          case 'softbreak':
          case 'hardbreak':
            return ' ';
          default:
            return '';
        }
      })
      .join('')
      .trim();
    if (label) tokens[index].attrSet('aria-label', label);
    return self.renderToken(tokens, index, options) + ' ';
  };
};

export default TaskList;
