import { markdownColumnAfter } from '../../markdownSyntax';

const listMarker = String.raw`[-+*]|\d{1,9}[.)]`;
const lineBreak = String.raw`(?:\r?\n|\r(?!\n))`;
const taskListPrefix = new RegExp(
  String.raw`^([ \t]*(?:>[ \t]*|(?:${listMarker})[ \t]+)*)(${listMarker})` +
    String.raw`(?:[ \t]+|[ \t]*${lineBreak}((?:[ \t]*>)*)([ \t]+))` +
    String.raw`\[[ xX]?\](?:[ \t]+|$)`,
  'gm',
);

/**
 * Count written words.
 *
 * @param value - the editor model content
 * @returns the number of words (markdown stripped)
 */
export function countWords(value: string): number {
  const text = stripMarkdown(value);
  const words = text.match(/\S+/g);
  const count = words && words.length ? words.length : 0;
  return count < 0 ? 0 : count;
}

/**
 * Count written characters.
 *
 * @param value - the editor model content
 * @returns the number of characters (markdown stripped)
 */
export function countCharacters(value: string): number {
  const text = stripMarkdown(value);
  const count = text.length;
  return count < 0 ? 0 : count;
}

/**
 * Strip markdown from the editor model content.
 *
 * @param value - the editor model content
 * @returns the stripped content
 */
function stripMarkdown(value: string): string {
  const withoutBlocks = value
    // Remove fenced code blocks (``` or ~~~)
    .replace(/(^|\n)```[^\n]*\n([\s\S]*?)```/g, (_m, p1, code) => p1 + code)
    .replace(/(^|\n)~~~[^\n]*\n([\s\S]*?)~~~/g, (_m, p1, code) => p1 + code)
    // Remove fenced alert blocks (:::)
    .replace(
      /(^|\n):::\s*\w+[^\n]*\n([\s\S]*?)\n:::/g,
      (_m, p1, content) => p1 + content,
    )
    // Remove inline code but keep surrounding text
    .replace(/`[^`]*`/g, ' ')
    // Remove HTML comments
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // Admonition-style blocks ::: ... :::
    .replace(/(^|\n)::{3,}[\s\S]*?\n::{3,}\s*/g, ' ');

  return (
    stripBracketMarkup(withoutBlocks)
      // Tasks can be nested in lists or quotes, with the checkbox on the
      // marker's line or on an indented continuation line.
      .replace(
        taskListPrefix,
        (
          match,
          containers: string,
          marker: string,
          continuedQuotes?: string,
          indent?: string,
        ) =>
          indent === undefined ||
          isTaskContinuation(containers, marker, continuedQuotes ?? '', indent)
            ? ''
            : match,
      )
      // Unordered/ordered list markers at line start
      .replace(/^[ \t]*[-+*]\s+/gm, '')
      .replace(/^[ \t]*\d+\.\s+/gm, '')
      // Blockquote markers at line start
      .replace(/^[ \t]*>\s?/gm, '')
      // Setext heading underlines
      .replace(/^[ \t]*={2,}\s*$/gm, ' ')
      .replace(/^[ \t]*-{2,}\s*$/gm, ' ')
      // Strip HTML tags but keep their inner text
      .replace(/<\/?[^>\n]+>/g, ' ')
      // Remove Markdown emphasis delimiters only when they wrap word chars
      .replace(/(\B\*|\*\B|\B_|_\B|~~)/g, '')
      // Remove remaining backticks/tilde runs used as formatting
      .replace(/`{1,3}|~{2,}/g, ' ')
      // Inline math delimiters: keep contents
      .replace(/\${1,2}([^$]+)\${1,2}/g, '$1')
      // Normalize newlines and collapse to single spaces
      .replace(/\r?\n|\r/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function stripBracketMarkup(value: string): string {
  // Consume each bracket span once so unmatched delimiters do not cause
  // repeated searches through the rest of the document.
  if (value.includes('](')) {
    value = value
      .replace(/!\[([^\]]*)(?:\]\([^)]*(\))?|\]|$)/g, keepLinkLabel)
      .replace(/\[([^\]]*)(?:\]\([^)]*(\))?|\]|$)/g, keepLinkLabel);
  }
  if (value.includes(']:')) {
    value = value
      .replace(/^[ \t]*\[[^\]]+(?:\](:\s+\S+.*$)?|$)/gm, removeReference)
      .replace(/^[ \t]*\[\^[^\]]+(?:\](:.*$)?|$)/gm, removeReference);
  }
  return value.includes('[^')
    ? value.replace(/\[\^[^\]]+(\]|$)/g, removeReference)
    : value;
}

function keepLinkLabel(match: string, label: string, close?: string): string {
  return close ? label : match;
}

function removeReference(match: string, close?: string): string {
  return close ? ' ' : match;
}

function isTaskContinuation(
  containers: string,
  marker: string,
  continuedQuotes: string,
  indent: string,
): boolean {
  const openingParts = containers.split('>');
  const continuedParts = continuedQuotes.split('>');
  if (openingParts.length !== continuedParts.length) return false;

  let openingColumn = 0;
  let continuedColumn = 0;
  for (let i = 0; i < openingParts.length - 1; i++) {
    const openingQuote = markdownColumnAfter(openingParts[i], openingColumn);
    const continuedQuote = markdownColumnAfter(
      continuedParts[i],
      continuedColumn,
    );
    // A quote nested inside a list needs to stay inside that list.
    if (
      /\S/.test(openingParts[i]) &&
      continuedQuote - continuedColumn < openingQuote - openingColumn
    )
      return false;
    openingColumn = openingQuote + 1;
    continuedColumn = continuedQuote + 1;
  }

  const markerIndent =
    markdownColumnAfter(openingParts[openingParts.length - 1], openingColumn) -
    openingColumn;
  const requiredIndent =
    (openingParts.length > 1 ? Math.max(1, markerIndent) : markerIndent) +
    marker.length +
    1;
  return (
    markdownColumnAfter(indent, continuedColumn) - continuedColumn >=
    requiredIndent
  );
}
