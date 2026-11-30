/**
 * #756 — Official GitHub Primer (`github-markdown-css`) style preset.
 *
 * Shared between live Preview, standalone HTML export, PDF raster export, and
 * system-print PDF export so switching between "Default" and "GitHub" render
 * styles produces consistent typography across reading and exported artifacts.
 */

export type RenderStylePreset = 'default' | 'github';

const GITHUB_LIGHT_VARS = `
  --gh-fg-default: #1f2328;
  --gh-fg-muted: #636c76;
  --gh-accent-fg: #0969da;
  --gh-canvas-default: #ffffff;
  --gh-canvas-subtle: #f6f8fa;
  --gh-border-default: #d0d7de;
  --gh-border-muted: hsla(210, 18%, 87%, 1);
  --gh-neutral-muted: rgba(175, 184, 193, 0.2);
  --gh-code-bg: #f6f8fa;
  --gh-kbd-bg: #f6f8fa;
  --gh-kbd-shadow: inset 0 -1px 0 rgba(175, 184, 193, 0.2);
`;

const GITHUB_DARK_VARS = `
  --gh-fg-default: #e6edf3;
  --gh-fg-muted: #8d96a0;
  --gh-accent-fg: #4493f8;
  --gh-canvas-default: #0d1117;
  --gh-canvas-subtle: #161b22;
  --gh-border-default: #30363d;
  --gh-border-muted: #21262d;
  --gh-neutral-muted: rgba(110, 118, 129, 0.4);
  --gh-code-bg: #161b22;
  --gh-kbd-bg: #161b22;
  --gh-kbd-shadow: inset 0 -1px 0 #30363d;
`;

/**
 * Generate scoped GitHub-flavored Markdown CSS for any container selector
 * (e.g. `.preview-content--github`, `body.preview-content`, `.pdf-page`).
 */
export function buildGithubMarkdownCss(
  scope: string,
  opts?: { dark?: boolean; includeThemeSelectors?: boolean },
): string {
  const s = scope.trim();
  const baseVars = opts?.dark ? GITHUB_DARK_VARS : GITHUB_LIGHT_VARS;
  const darkThemeOverride = opts?.includeThemeSelectors
    ? `
[data-theme="dark"] ${s},
.dark ${s} {
${GITHUB_DARK_VARS}
}
`
    : '';

  return `
/* SoloMD GitHub Markdown Render Style (#756) */
${s} {
${baseVars}
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji" !important;
  font-size: 16px;
  line-height: 1.5;
  word-wrap: break-word;
  color: var(--gh-fg-default);
}
${darkThemeOverride}
${s} h1,
${s} h2,
${s} h3,
${s} h4,
${s} h5,
${s} h6 {
  margin-top: 24px;
  margin-bottom: 16px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--gh-fg-default);
  letter-spacing: normal;
}
${s} h1 {
  font-size: 2em;
  padding-bottom: 0.3em;
  border-bottom: 1px solid var(--gh-border-muted);
}
${s} h2 {
  font-size: 1.5em;
  padding-bottom: 0.3em;
  border-bottom: 1px solid var(--gh-border-muted);
}
${s} h3 { font-size: 1.25em; }
${s} h4 { font-size: 1em; }
${s} h5 { font-size: 0.875em; }
${s} h6 { font-size: 0.85em; color: var(--gh-fg-muted); }

${s} p,
${s} blockquote,
${s} ul,
${s} ol,
${s} dl,
${s} table,
${s} pre,
${s} details {
  margin-top: 0;
  margin-bottom: 16px;
}

${s} a {
  color: var(--gh-accent-fg);
  text-decoration: none;
}
${s} a:hover {
  text-decoration: underline;
}

${s} hr {
  height: 0.25em;
  padding: 0;
  margin: 24px 0;
  background-color: var(--gh-border-default);
  border: 0;
}

${s} blockquote {
  padding: 0 1em;
  color: var(--gh-fg-muted);
  border-left: 0.25em solid var(--gh-border-default);
  background: transparent;
  border-radius: 0;
}
${s} blockquote > :first-child { margin-top: 0; }
${s} blockquote > :last-child { margin-bottom: 0; }

${s} ul,
${s} ol {
  padding-left: 2em;
}
${s} li + li {
  margin-top: 0.25em;
}

${s} code,
${s} tt {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
  padding: 0.2em 0.4em;
  margin: 0;
  font-size: 85%;
  white-space: break-spaces;
  background-color: var(--gh-neutral-muted);
  border-radius: 6px;
  border: none;
}

${s} pre {
  padding: 16px;
  overflow: auto;
  font-size: 85%;
  line-height: 1.45;
  color: var(--gh-fg-default);
  background-color: var(--gh-code-bg);
  border-radius: 6px;
  border: 1px solid var(--gh-border-muted);
}
${s} pre code,
${s} pre tt {
  display: inline;
  padding: 0;
  margin: 0;
  overflow: visible;
  line-height: inherit;
  word-wrap: normal;
  background-color: transparent;
  border: 0;
  font-size: 100%;
}

${s} table {
  border-spacing: 0;
  border-collapse: collapse;
  display: block;
  width: max-content;
  max-width: 100%;
  overflow: auto;
}
${s} table th {
  font-weight: 600;
  background-color: var(--gh-canvas-subtle);
}
${s} table th,
${s} table td {
  padding: 6px 13px;
  border: 1px solid var(--gh-border-default);
}
${s} table tr {
  background-color: var(--gh-canvas-default);
  border-top: 1px solid var(--gh-border-muted);
}
${s} table tr:nth-child(2n) {
  background-color: var(--gh-canvas-subtle);
}

${s} img {
  max-width: 100%;
  box-sizing: content-box;
  background-color: transparent;
}

${s} kbd {
  display: inline-block;
  padding: 3px 5px;
  font: 11px ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
  line-height: 10px;
  color: var(--gh-fg-default);
  vertical-align: middle;
  background-color: var(--gh-kbd-bg);
  border: solid 1px var(--gh-border-default);
  border-bottom-color: var(--gh-border-default);
  border-radius: 6px;
  box-shadow: var(--gh-kbd-shadow);
}
`.trim();
}

const STYLE_TAG_ID = 'solomd-github-render-style';

/** Keep the live document `<style>` tag in sync with `settings.renderStyle`. */
export function syncGithubRenderStyleTag(enabled: boolean): void {
  if (typeof document === 'undefined') return;
  let el = document.getElementById(STYLE_TAG_ID) as HTMLStyleElement | null;
  if (!enabled) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_TAG_ID;
    document.head.appendChild(el);
  }
  el.textContent = buildGithubMarkdownCss('.preview-content--github', {
    includeThemeSelectors: true,
  });
}
