export const taskMarkerPrefix = /^(\[[ xX]?\])(?:[ \t\n]+|$)/;

/** Advance through Markdown source using four-column tab stops. */
export function markdownColumnAfter(text: string, column = 0): number {
  for (const character of text) {
    column += character === '\t' ? 4 - (column % 4) : 1;
  }
  return column;
}
