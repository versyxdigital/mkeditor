/**
 * Stylesheet for rendered markdown — used by both the live preview pane
 * and the HTML export. Single source of truth so the live preview always
 * matches what the user gets when they export.
 *
 * Architecture notes:
 *  - All rules are scoped to `#preview-content` (the wrapper that holds
 *    the markdown-it output in both contexts).
 *  - Text colour, font-size, and line-height are `inherit` so the body
 *    can drive them. In the live preview the body picks up Tailwind's
 *    `--foreground` token; in the export `ExportSettingsProvider` writes
 *    inline `style="font-size; line-height; color; background"` onto the
 *    body via the user's ExportSettings.
 *  - A small set of CSS custom properties (`--md-*`) controls secondary
 *    colours (borders, muted text, code/table backgrounds, link colour).
 *    They flip with darkmode via `[data-theme='dark']` for the live
 *    preview; the export keeps the light defaults because the user's
 *    `background` and `fontColor` are the source of truth there.
 *  - Custom `:::` alert blocks use a modern flat design: soft tinted
 *    background, coloured left border, and a small uppercase label
 *    rendered via `::before`. No icon font dependency.
 *
 * The constant is consumed in two places:
 *   - `src/browser/index.ts` injects it into a `<style id="md-styles">`
 *     element appended to `document.head` at boot.
 *   - `src/browser/core/HTMLExporter.ts` inlines the same string into
 *     the exported document's `<head>` when `withStyles` is on.
 */
import { lightPalette, darkPalette } from '../app/shared/designTokens';

export const markdownStylesheet = `
:root {
  --md-border: ${lightPalette['border-default']};
  --md-muted-fg: ${lightPalette['text-secondary']};
  --md-muted-bg: ${lightPalette['bg-sidebar']};
  --md-code-bg: ${lightPalette['bg-hover']};
  --md-link: ${lightPalette['accent-primary']};
}

[data-theme='dark'] {
  --md-border: ${darkPalette['border-default']};
  --md-muted-fg: ${darkPalette['text-secondary']};
  --md-muted-bg: ${darkPalette['bg-elevated']};
  --md-code-bg: ${darkPalette['bg-hover']};
  --md-link: ${darkPalette['accent-primary']};
}

/* ===== Base ===== */

#preview-content {
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans',
    Helvetica, Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji';
  font-size: inherit;
  line-height: inherit;
  color: inherit;
  word-wrap: break-word;
}

#preview-content > *:first-child { margin-top: 0; }
#preview-content > *:last-child  { margin-bottom: 0; }

#preview-content p,
#preview-content blockquote,
#preview-content ul,
#preview-content ol,
#preview-content dl,
#preview-content table,
#preview-content pre {
  margin: 0 0 1em 0;
}

/* ===== Headings ===== */

#preview-content h1,
#preview-content h2,
#preview-content h3,
#preview-content h4,
#preview-content h5,
#preview-content h6 {
  margin: 1.6em 0 0.6em;
  font-weight: 600;
  line-height: 1.25;
}

#preview-content h1 { font-size: 1.875em; }
#preview-content h2 { font-size: 1.5em;   }
#preview-content h3 { font-size: 1.25em;  }
#preview-content h4 { font-size: 1.0625em; }
#preview-content h5 { font-size: 0.9375em; }
#preview-content h6 { font-size: 0.875em; color: var(--md-muted-fg); }

/* ===== Lists =====
 * Tailwind's base layer resets list-style on ul/ol, so we re-assert the
 * GitHub-style nested bullets and numerals here.
 */

#preview-content ul,
#preview-content ol { padding-left: 2em; }

#preview-content ul { list-style: disc; }
#preview-content ul ul { list-style: circle; }
#preview-content ul ul ul { list-style: square; }

#preview-content ol { list-style: decimal; }
#preview-content ol ol { list-style: lower-alpha; }
#preview-content ol ol ol { list-style: lower-roman; }

#preview-content ul ul, #preview-content ul ol,
#preview-content ol ul, #preview-content ol ol { margin: 0; }

#preview-content li + li { margin-top: 0.25em; }
#preview-content li > p  { margin-top: 16px; }

/* Task checkboxes replace list markers in tight and loose lists. */
#preview-content li.task-list-item,
#preview-content li:has(> input[type='checkbox']) {
  list-style: none;
}
#preview-content li > input[type='checkbox'],
#preview-content li.task-list-item > p:first-child > input[type='checkbox'] {
  margin-inline: -1.5em 0.5em;
  vertical-align: middle;
}

#preview-content .task-list-checkbox {
  appearance: none;
  display: inline-grid;
  place-items: center;
  box-sizing: border-box;
  width: 0.9em;
  height: 0.9em;
  margin-block: 0;
  font-size: inherit;
  color: inherit;
  border: 1px solid currentColor;
  border-radius: 0.15em;
}
#preview-content .task-list-checkbox:checked::before {
  content: '';
  width: 0.28em;
  height: 0.5em;
  border: solid currentColor;
  border-width: 0 0.12em 0.12em 0;
  transform: translateY(-0.05em) rotate(45deg);
}

/* ===== Blockquote ===== */

#preview-content blockquote {
  padding: 0 1em;
  color: var(--md-muted-fg);
  border-left: 0.25em solid var(--md-border);
  margin: 0 0 16px;
}

#preview-content blockquote > :first-child { margin-top: 0; }
#preview-content blockquote > :last-child  { margin-bottom: 0; }

/* ===== Code ===== */

#preview-content code,
#preview-content tt {
  padding: 0.2em 0.4em;
  margin: 0;
  font-size: 85%;
  white-space: break-spaces;
  background: var(--md-code-bg);
  border-radius: 4px;
  font-family: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas,
    'Liberation Mono', monospace;
}

#preview-content pre {
  padding: 16px;
  overflow: auto;
  font-size: 85%;
  line-height: 1.45;
  background: var(--md-muted-bg);
  border-radius: 6px;
}

#preview-content pre > code {
  padding: 0;
  margin: 0;
  white-space: pre;
  word-break: normal;
  background: transparent;
  border: 0;
  font-size: 100%;
}

/* ===== Fenced code block wrapper =====
 * The Markdown.ts renderer wraps every fenced block (and indented block
 * with a recognised language) with a header bar carrying the language
 * label and a copy button. The wrapper supplies the rounded corners +
 * border + background; the inner <pre> drops its own to sit flush.
 */

#preview-content .md-codeblock {
  margin: 0 0 16px 0;
  background: var(--md-muted-bg);
  border: 1px solid var(--md-border);
  border-radius: 6px;
  overflow: hidden;
  font-size: 85%;
}

#preview-content .md-codeblock-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  color: var(--md-muted-fg);
  background: var(--md-muted-bg);
  border-bottom: 1px solid var(--md-border);
  line-height: 1;
}

#preview-content .md-codeblock-lang {
  font-family: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas,
    'Liberation Mono', monospace;
  font-weight: 600;
  letter-spacing: 0.02em;
}

#preview-content .md-codeblock-copy {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.7em;
  height: 1.7em;
  padding: 0;
  margin-left: auto;
  color: inherit;
  background: transparent;
  border: 0;
  border-radius: 4px;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}

#preview-content .md-codeblock-copy:hover {
  background: rgba(127, 127, 127, 0.18);
  color: var(--foreground, inherit);
}

#preview-content .md-codeblock-copy svg {
  width: 1em;
  height: 1em;
}

#preview-content .md-codeblock > pre {
  margin: 0;
  padding: 12px 16px;
  background: transparent;
  border-radius: 0;
  font-size: 100%;
}

/* Terminal-style variant: dark macOS-style chrome with traffic lights. */

#preview-content .md-codeblock--terminal {
  background: #1f1f23;
  border-color: #0f0f12;
  color: #e6e6e6;
}

#preview-content .md-codeblock--terminal .md-codeblock-header {
  background: #2b2b30;
  color: #b8b8c0;
  border-bottom-color: #0f0f12;
}

#preview-content .md-codeblock--terminal .md-codeblock-copy:hover {
  background: rgba(255, 255, 255, 0.12);
  color: #ffffff;
}

#preview-content .md-codeblock--terminal > pre,
#preview-content .md-codeblock--terminal > pre > code {
  background: transparent;
  color: #e6e6e6;
}

#preview-content .md-codeblock-dots {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

#preview-content .md-codeblock-dots i {
  display: inline-block;
  width: 11px;
  height: 11px;
  border-radius: 50%;
}

#preview-content .md-codeblock-dots i:nth-child(1) { background: #ff5f56; }
#preview-content .md-codeblock-dots i:nth-child(2) { background: #ffbd2e; }
#preview-content .md-codeblock-dots i:nth-child(3) { background: #27c93f; }

/* ===== Tables ===== */

#preview-content .md-diagram {
  max-width: 100%;
  margin: 1em 0;
  overflow: auto;
}
#preview-content .md-codeblock > .md-diagram {
  margin: 0;
  padding: 16px;
}
#preview-content .md-diagram svg {
  display: block;
  max-width: 100%;
  height: auto;
  margin: 0 auto;
}

#preview-content table {
  display: block;
  width: max-content;
  max-width: 100%;
  overflow: auto;
  border-spacing: 0;
  border-collapse: collapse;
}

#preview-content table th,
#preview-content table td {
  padding: 6px 13px;
  border-bottom: 1px solid var(--md-border);
}

#preview-content table th {
  font-weight: 600;
  background: var(--md-muted-bg);
}

#preview-content table tr:nth-child(2n) { background: var(--md-muted-bg); }

/* ===== Images ===== */

#preview-content img {
  max-width: 100%;
  height: auto;
}

/* ===== Horizontal rule ===== */

#preview-content hr {
  height: 2px;
  padding: 0;
  margin: 24px 0;
  background: var(--md-border);
  border: 0;
}

/* ===== Links ===== */

#preview-content a {
  color: var(--md-link);
  text-decoration: underline;
  text-underline-offset: 3px;
}

#preview-content a:hover { text-decoration-thickness: 2px; }

/* ===== Keyboard ===== */

#preview-content kbd {
  display: inline-block;
  padding: 3px 5px;
  font-size: 11px;
  line-height: 10px;
  vertical-align: middle;
  background: var(--md-muted-bg);
  border: solid 1px var(--md-border);
  border-radius: 6px;
  box-shadow: inset 0 -1px 0 var(--md-border);
}

/* ===== Container width (ExportSettings.container) ===== */

#preview-content.container {
  max-width: 760px;
  margin-left: auto;
  margin-right: auto;
  padding: 0;
}

#preview-content.container-fluid {
  max-width: 100%;
  padding: 0;
}

/* ===== Custom alert blocks ===== */
/* Modern flat design: soft tinted background, coloured left border,
 * uppercase label rendered via ::before. No icon-font dependency.
 * Matches the eight types AlertBlock.ts emits.
 */

#preview-content .alert {
  padding: 12px 16px;
  margin: 16px 0;
  border-radius: 6px;
  border-left: 4px solid;
}

#preview-content .alert > *:first-child { margin-top: 0; }
#preview-content .alert > *:last-child  { margin-bottom: 0; }

#preview-content .alert::before {
  display: block;
  margin-bottom: 6px;
  font-weight: 700;
  font-size: 0.75em;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

#preview-content .alert a.alert-link { font-weight: 600; }

#preview-content .alert-info {
  background: rgba(9, 105, 218, 0.08);
  border-color: #0969da;
}
#preview-content .alert-info::before { content: 'Info'; color: #0969da; }
#preview-content .alert-info a.alert-link { color: #0969da; }

#preview-content .alert-success {
  background: rgba(31, 136, 61, 0.08);
  border-color: #1f883d;
}
#preview-content .alert-success::before { content: 'Success'; color: #1f883d; }
#preview-content .alert-success a.alert-link { color: #1f883d; }

#preview-content .alert-warning {
  background: rgba(154, 103, 0, 0.08);
  border-color: #9a6700;
}
#preview-content .alert-warning::before { content: 'Warning'; color: #9a6700; }
#preview-content .alert-warning a.alert-link { color: #9a6700; }

#preview-content .alert-danger {
  background: rgba(207, 34, 46, 0.08);
  border-color: #cf222e;
}
#preview-content .alert-danger::before { content: 'Danger'; color: #cf222e; }
#preview-content .alert-danger a.alert-link { color: #cf222e; }

#preview-content .alert-primary {
  background: rgba(81, 144, 136, 0.10);
  border-color: #519088;
}
#preview-content .alert-primary::before { content: 'Note'; color: #519088; }
#preview-content .alert-primary a.alert-link { color: #519088; }

#preview-content .alert-secondary {
  background: rgba(89, 99, 110, 0.10);
  border-color: #59636e;
}
#preview-content .alert-secondary::before { content: 'Aside'; color: #59636e; }
#preview-content .alert-secondary a.alert-link { color: #59636e; }

#preview-content .alert-light {
  background: rgba(208, 215, 222, 0.30);
  border-color: #d0d7de;
}
#preview-content .alert-light::before { content: 'Tip'; color: #59636e; }

#preview-content .alert-dark {
  background: rgba(31, 35, 40, 0.10);
  border-color: #1f2328;
}
#preview-content .alert-dark::before { content: 'Important'; color: #1f2328; }
#preview-content .alert-dark a.alert-link { color: #1f2328; }

/* Dark-mode background lifts for the alerts. Borders + label colours
 * are kept the same; the slightly higher alpha keeps the soft fill
 * visible against the dark editor background. */

[data-theme='dark'] #preview-content .alert-info      { background: rgba(47, 129, 247, 0.12); }
[data-theme='dark'] #preview-content .alert-success   { background: rgba(56, 139, 60, 0.15);  }
[data-theme='dark'] #preview-content .alert-warning   { background: rgba(187, 128, 9, 0.15);  }
[data-theme='dark'] #preview-content .alert-danger    { background: rgba(248, 81, 73, 0.15);  }
[data-theme='dark'] #preview-content .alert-primary   { background: rgba(81, 144, 136, 0.20); }
[data-theme='dark'] #preview-content .alert-secondary { background: rgba(110, 118, 129, 0.20); }
[data-theme='dark'] #preview-content .alert-light     { background: rgba(110, 118, 129, 0.10); border-color: #30363d; }
[data-theme='dark'] #preview-content .alert-dark      { background: rgba(230, 237, 243, 0.10); border-color: #e6edf3; }
[data-theme='dark'] #preview-content .alert-dark::before    { color: #e6edf3; }
[data-theme='dark'] #preview-content .alert-dark a.alert-link { color: #e6edf3; }

/* ===== Print ===== */

@media print {
  #preview-content .md-diagram {
    overflow: visible;
    break-inside: avoid;
  }
  #preview-content {
    color: #000;
  }
  #preview-content a { color: #000; text-decoration: underline; }
  #preview-content pre,
  #preview-content code,
  #preview-content kbd {
    background: #f6f8fa !important;
  }
  #preview-content .md-codeblock,
  #preview-content .md-codeblock--terminal {
    background: #f6f8fa !important;
    color: #000 !important;
    border-color: #d1d9e0 !important;
  }
  #preview-content .md-codeblock-header {
    background: #f6f8fa !important;
    color: #59636e !important;
    border-bottom-color: #d1d9e0 !important;
  }
  #preview-content .md-codeblock--terminal > pre,
  #preview-content .md-codeblock--terminal > pre > code {
    color: #000 !important;
  }
  #preview-content .md-codeblock-copy,
  #preview-content .md-codeblock-dots {
    display: none !important;
  }
}
`;
