import {
  Markdown,
  renderAssistantMarkdown,
} from '../src/browser/core/Markdown';

describe('document Markdown', () => {
  it('renders Setext headings with the same heading elements and scroll metadata as ATX headings', () => {
    const source = 'Title\n=====\n\nSubtitle\n-----\n\n# ATX title\n\n---';
    for (const render of [
      Markdown.render.bind(Markdown),
      renderAssistantMarkdown,
    ]) {
      const document = new DOMParser().parseFromString(
        render(source),
        'text/html',
      );
      expect(document.querySelector('h1')?.textContent).toBe('Title');
      expect(
        document.querySelector('h1')?.getAttribute('data-line-start'),
      ).toBe('1');
      expect(document.querySelector('h1')?.getAttribute('data-line-end')).toBe(
        '2',
      );
      expect(document.querySelector('h2')?.textContent).toBe('Subtitle');
      expect(document.querySelectorAll('h1')).toHaveLength(2);
      expect(document.querySelectorAll('hr')).toHaveLength(1);
    }
  });
});

describe('document Markdown', () => {
  it('renders Setext headings at both levels with source-line metadata', () => {
    const html = Markdown.render(
      'Title\n=====\n\nSubtitle\n--------\n\nParagraph.',
    );
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.querySelector('h1')?.textContent).toBe('Title');
    expect(doc.querySelector('h2')?.textContent).toBe('Subtitle');
    expect(doc.querySelector('h1')?.getAttribute('data-line-start')).toBe('1');
    expect(doc.querySelector('p')?.textContent).toBe('Paragraph.');
  });

  it('joins soft-wrapped paragraph lines while preserving explicit hard breaks and paragraphs', () => {
    const doc = new DOMParser().parseFromString(
      Markdown.render(
        'This is a new paragraph.\nLines written one after another\nare joined together.\n\nHard break  \nNext line\\\nAnother line.',
      ),
      'text/html',
    );
    const paragraphs = doc.querySelectorAll('p');
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0].querySelector('br')).toBeNull();
    expect(paragraphs[0].textContent?.replace(/\s+/g, ' ')).toBe(
      'This is a new paragraph. Lines written one after another are joined together.',
    );
    expect(paragraphs[1].querySelectorAll('br')).toHaveLength(2);
  });

  it.each(['go', 'golang'])(
    'highlights %s fences in document and assistant rendering',
    (language) => {
      const source =
        '```' +
        language +
        '\npackage main\nfunc main() { println("hello") }\n```';
      for (const render of [
        Markdown.render.bind(Markdown),
        renderAssistantMarkdown,
      ]) {
        const doc = new DOMParser().parseFromString(
          render(source),
          'text/html',
        );
        expect(doc.querySelector('.md-codeblock-lang')?.textContent).toBe('Go');
        expect(doc.querySelector('code .hljs-keyword')).not.toBeNull();
        expect(doc.querySelector('code')?.textContent).toContain(
          'package main',
        );
      }
    },
  );

  it.each([
    ['bash', 'if true; then echo "$HOME"; fi', '.hljs-keyword', 'if'],
    [
      'dockerfile',
      'FROM alpine\nRUN echo "hello"',
      '.language-bash .hljs-built_in',
      'echo',
    ],
    ['graphQL', 'query { viewer { id } }', '.hljs-keyword', 'query'],
    ['html', '<p class="intro">Hello</p>', '.hljs-tag', '<p class="intro">'],
    ['http', 'GET / HTTP/1.1\nHost: example.com', '.hljs-keyword', 'GET'],
    ['java', 'public class Main {}', '.hljs-keyword', 'public'],
    ['kotlin', 'fun main() {}', '.hljs-keyword', 'fun'],
    ['lua', 'local name = "example"', '.hljs-keyword', 'local'],
    ['makefile', 'build:\n\tgo build', '.hljs-section', 'build:'],
    ['markdown', '# Heading', '.hljs-section', '# Heading'],
    ['powershell', '$name = "example"', '.hljs-variable', '$name'],
    ['ruby', 'def greet; end', '.hljs-keyword', 'def'],
    ['swift', 'let name = "example"', '.hljs-keyword', 'let'],
    ['toml', 'enabled = true', '.hljs-attr', 'enabled'],
    ['ini', '[section]\nenabled = true', '.hljs-section', '[section]'],
    ['sh', '$ echo "hello"\nhello', '.hljs-meta.prompt_', '$ '],
  ])(
    'highlights %s fences in document and assistant rendering',
    (language, code, selector, highlightedText) => {
      const source = `\`\`\`${language}\n${code}\n\`\`\``;
      for (const render of [
        Markdown.render.bind(Markdown),
        renderAssistantMarkdown,
      ]) {
        const doc = new DOMParser().parseFromString(
          render(source),
          'text/html',
        );
        const block = doc.querySelector('pre code');
        expect(block?.textContent).toBe(`${code}\n`);
        expect(block?.querySelector(selector)?.textContent).toBe(
          highlightedText,
        );
      }
    },
  );
});

describe('renderAssistantMarkdown (AI Assistant P4)', () => {
  it('renders chat tables in a focusable scroll container while preserving alignment and escaping HTML', () => {
    const source = [
      '| Quantization | RAM | Notes |',
      '| :--- | ---: | :---: |',
      '| **Q4** | ~8 GB | Escaped \\| pipe |',
      '| Q8 | ~14 GB | <img src=x onerror=alert(1)> |',
    ].join('\n');
    const document = new DOMParser().parseFromString(
      renderAssistantMarkdown(source, { scrollableTables: true }),
      'text/html',
    );
    const container = document.querySelector('.assistant-table-scroll');
    expect(container?.getAttribute('tabindex')).toBe('0');
    expect(container?.querySelectorAll('table')).toHaveLength(1);
    expect(container?.querySelectorAll('thead th')).toHaveLength(3);
    expect(container?.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(
      container?.querySelector('th:nth-child(2)')?.getAttribute('style'),
    ).toBe('text-align:right');
    expect(container?.querySelector('strong')?.textContent).toBe('Q4');
    expect(container?.textContent).toContain('Escaped | pipe');
    expect(document.querySelector('img')).toBeNull();
    expect(Markdown.render(source)).not.toContain('assistant-table-scroll');
    expect(renderAssistantMarkdown(source)).not.toContain(
      'assistant-table-scroll',
    );
    expect(Markdown.options.html).toBe(true);
  });

  it('keeps table wrappers balanced as partial rows arrive during streaming', () => {
    const source = '| Model | RAM |\n| --- | --- |\n| Q4 |';
    for (const content of [source, `${source} ~8 GB |\n| Q8 | ~14 GB |`]) {
      const document = new DOMParser().parseFromString(
        renderAssistantMarkdown(content, { scrollableTables: true }),
        'text/html',
      );
      expect(document.querySelectorAll('.assistant-table-scroll')).toHaveLength(
        1,
      );
      expect(document.querySelectorAll('tbody tr')[0].children).toHaveLength(2);
      expect(document.body.children).toHaveLength(1);
    }
  });

  it('escapes fenced-code language labels even when raw HTML is disabled', () => {
    const out = renderAssistantMarkdown(
      '```</span><img/src=x/onerror=alert(1)>\ntext\n```',
    );
    const document = new DOMParser().parseFromString(out, 'text/html');
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('.md-codeblock-lang')?.textContent).toBe(
      '</span><img/src=x/onerror=alert(1)>',
    );
  });

  it('escapes raw <script> tags from untrusted assistant content', () => {
    const out = renderAssistantMarkdown(
      'Look: <script>alert("xss")</script> and **bold**.',
    );
    // Tag escaped, not emitted as live HTML.
    expect(out).not.toContain('<script>');
    expect(out).toContain('&lt;script&gt;');
    // Markdown formatting still works inside the same call.
    expect(out).toContain('<strong>bold</strong>');
  });

  it('escapes raw inline HTML (img / iframe / onerror payloads)', () => {
    const out = renderAssistantMarkdown(
      '<img src=x onerror="alert(1)"> <iframe src="evil"></iframe>',
    );
    expect(out).not.toMatch(/<img\s/);
    expect(out).not.toMatch(/<iframe\s/);
    expect(out).toContain('&lt;img');
    expect(out).toContain('&lt;iframe');
  });

  it('restores the preview-side `html: true` after returning (no global mutation leak)', () => {
    expect(Markdown.options.html).toBe(true);
    renderAssistantMarkdown('<b>bold</b>');
    // After the assistant render the singleton's option is back to the
    // preview default; otherwise a subsequent PreviewPane render would
    // unexpectedly strip user-authored raw HTML.
    expect(Markdown.options.html).toBe(true);
  });

  it('still renders normal markdown features (lists, code fences)', () => {
    const out = renderAssistantMarkdown(
      '- item one\n- item two\n\n```ts\nconst x = 1;\n```',
    );
    expect(out).toContain('<ul>');
    // LineNumber extension annotates list items with class+data
    // attributes, so match content-only here rather than the exact tag.
    expect(out).toMatch(/<li[^>]*>item one<\/li>/);
    expect(out).toContain('hljs');
  });
});

describe('task lists', () => {
  it('renders consecutive standalone tasks in local and cloud documents', () => {
    const source = '[]\n[x] Finished\n[ x ] Also finished\n[ ] Open';
    for (const render of [
      Markdown.render.bind(Markdown),
      renderAssistantMarkdown,
    ]) {
      const document = new DOMParser().parseFromString(
        render(source),
        'text/html',
      );
      const items = document.querySelectorAll('ul > li');
      const checkboxes = [
        ...document.querySelectorAll<HTMLInputElement>(
          'li > input[type="checkbox"]',
        ),
      ];
      expect(checkboxes.map(({ checked }) => checked)).toEqual([
        false,
        true,
        true,
        false,
      ]);
      expect(checkboxes.every(({ disabled }) => disabled)).toBe(true);
      expect([...items].map((item) => item.textContent?.trim())).toEqual([
        '',
        'Finished',
        'Also finished',
        'Open',
      ]);
      expect(items[2].getAttribute('data-line-start')).toBe('3');
    }
  });

  it('keeps task text, formatting and source lines in nested and loose lists', () => {
    const source = [
      '- [] Write **draft**',
      '- [x] Review [draft](https://example.test)',
      '  - [ x ] Compare `examples`',
      '- Ordinary item',
      '',
      '3. [X] Ship &quot;final&quot;',
      '',
      '   Release notes.',
    ].join('\n');
    const doc = new DOMParser().parseFromString(
      Markdown.render(source),
      'text/html',
    );
    const inputs = [
      ...doc.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(inputs.map(({ checked }) => checked)).toEqual([
      false,
      true,
      true,
      true,
    ]);
    expect(inputs.map((input) => input.getAttribute('aria-label'))).toEqual([
      'Write draft',
      'Review draft',
      'Compare examples',
      'Ship "final"',
    ]);
    expect(doc.querySelector('li.task-list-item strong')?.textContent).toBe(
      'draft',
    );
    expect(doc.querySelector('li.task-list-item a')?.getAttribute('href')).toBe(
      'https://example.test',
    );
    expect(
      doc.querySelector('ul ul > li')?.getAttribute('data-line-start'),
    ).toBe('3');
    expect(
      doc
        .querySelector('body > ul > li:last-child')
        ?.classList.contains('task-list-item'),
    ).toBe(false);
    expect(doc.querySelector('ol')?.start).toBe(3);
    expect(doc.querySelector('ol li > p:first-child > input')).toBe(inputs[3]);
    expect(doc.querySelector('ol li > p:last-child')?.textContent).toBe(
      'Release notes.',
    );
  });

  it('preserves ordinary brackets, escaped markers, links and code', () => {
    const source = [
      'Use [] or [x] in prose.',
      '',
      '- \\[x] Escaped',
      '- &#91;x] Entity',
      '- `[x]` Inline code',
      '- [x](https://example.test)',
      '- [x][ref]',
      '- [x]suffix',
      '',
      'Code example:',
      '',
      '    [x] Indented code',
      '',
      '```markdown',
      '[x] Fenced code',
      '```',
      '',
      '[ref]: https://example.test',
    ].join('\n');
    const doc = new DOMParser().parseFromString(
      Markdown.render(source),
      'text/html',
    );
    expect(doc.querySelector('input')).toBeNull();
    expect(doc.querySelector('p')?.textContent).toBe('Use [] or [x] in prose.');
    expect(doc.querySelectorAll('a')).toHaveLength(2);
    expect(
      [...doc.querySelectorAll('code')].map((code) => code.textContent?.trim()),
    ).toEqual(['[x]', '[x] Indented code', '[x] Fenced code']);
  });
});

describe('Markdown', () => {
  it('keeps fenced-code source line metadata on the codeblock wrapper', () => {
    const out = Markdown.render('paragraph\n\n```ts\nconst x = 1;\n```');
    const document = new DOMParser().parseFromString(out, 'text/html');
    const block = document.querySelector('.md-codeblock');
    expect(block?.classList.contains('has-line-data')).toBe(true);
    expect(block?.getAttribute('data-line-start')).toBe('3');
    expect(block?.getAttribute('data-line-end')).toBe('5');
  });

  it('treats inherited object property names as literal language labels', () => {
    const out = Markdown.render('```toString\ntext\n```');
    const document = new DOMParser().parseFromString(out, 'text/html');
    expect(document.querySelector('.md-codeblock-lang')?.textContent).toBe(
      'toString',
    );
  });

  it('round-trips large Unicode codeblock source for copying', () => {
    const source = '\u03bb\ud83d\ude80'.repeat(30000) + '\n';
    const out = Markdown.render('```unknown\n' + source + '```');
    const document = new DOMParser().parseFromString(out, 'text/html');
    const encoded = document
      .querySelector('.md-codeblock')!
      .getAttribute('data-source')!;
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(source);
  });

  it('initializes with extensions', () => {
    const output = Markdown.render(
      `::: info\n[test](http://example.com)\n:::\n\n![alt](img.png)\n\n|a|b|\n|-|-|\n|1|2|\n`,
    );
    expect(output).toContain('alert alert-info');
    expect(output).toContain('target="_blank"');
    expect(output).toContain('class="img-fluid"');
    expect(output).toContain(
      'class="table table-sm table-bordered table-striped"',
    );
  });

  it('adds line number data', () => {
    const output = Markdown.render('line1\n\nline2');
    expect(output).toContain('has-line-data');
  });

  it('renders latex expressions', () => {
    const output = Markdown.render('The area is $A = \\pi r^2$');
    expect(output).toContain('katex');
  });

  it('only auto-links explicit URLs', () => {
    const urlOutput = Markdown.render('http://example.com');
    expect(urlOutput).toContain('<a href="http://example.com"');

    const fileOutput = Markdown.render('hello.py');
    expect(fileOutput).not.toContain('<a');
  });
});
