import {
  countCharacters,
  countWords,
} from '../src/browser/extensions/editor/WordCount';

it.each(['[]', '[ ]', '[x]', '[X]'])(
  'excludes a final empty task with marker %s from the counts',
  (marker) => {
    const source = `First line\n\n- ${marker}`;
    expect(countWords(source)).toBe(2);
    expect(countCharacters(source)).toBe(10);
  },
);

it.each([
  '- ',
  '1. ',
  '1) ',
  '> - ',
  '> > 3. ',
  '- - ',
  '- > - ',
  '1. - ',
  '> 1. - ',
  '-\n  ',
  '> -\n>   ',
  '> -\r\n>   ',
  '> > 3.\n> >    ',
  '> > 3.\n>>    ',
  '- > -\n  >   ',
  '> -\n>\t',
  '>\t-\n>\t\t',
  '- -\n    ',
])(
  'counts the task text independently of its checkbox state after %j',
  (prefix) => {
    for (const marker of ['[]', '[ ]', '[x]', '[X]']) {
      const source = `${prefix}${marker} Plan`;
      expect(countWords(source)).toBe(1);
      expect(countCharacters(source)).toBe(4);
    }
  },
);

it.each([
  ['- > [ ] Plan', 3, 8],
  ['> -\n>  [ ] Plan', 4, 10],
  ['-\n>   [ ] Plan', 3, 8],
  ['- > -\n>   [ ] Plan', 4, 10],
  ['- -\n [ ] Plan', 4, 10],
  ['-\n\n  [ ] Plan', 3, 8],
  ['> -\n\n>   [ ] Plan', 4, 10],
])('counts literal bracket text in %j', (source, words, characters) => {
  expect(countWords(source)).toBe(words);
  expect(countCharacters(source)).toBe(characters);
});

it('excludes indented reference and footnote definitions after blank lines', () => {
  const source =
    'Text.\r\n\r\n  [guide]: https://example.test\r\n\r\n  [^note]: A footnote\r\n\r\nTail';
  expect(countWords(source)).toBe(2);
  expect(countCharacters(source)).toBe(10);
});

it('counts labels and literal brackets among complete links, images, and footnotes', () => {
  const source =
    'Draft [unfinished] [read\nmore](https://example.test) ![two cats](image.png) note[^details]\n\n' +
    '[guide]: https://example.test\n[^details]: Details';
  expect(countWords(source)).toBe(7);
  expect(countCharacters(source)).toBe(
    'Draft [unfinished] read more two cats note'.length,
  );
});

it.each(['[unfinished', '![unfinished', '[^unfinished', '[step](unfinished'])(
  'counts literal text after repeated unfinished markup %j',
  (line) => {
    const repeats = 4_000;
    const source = `- [] Plan\r\n${`${line}\r\n`.repeat(repeats)}`;
    expect(countWords(source)).toBe(repeats + 1);
    expect(countCharacters(source)).toBe(
      'Plan'.length + repeats * (line.length + 1),
    );
  },
);
