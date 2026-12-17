import type { DocSlug } from './docs';
import Ai from '../docs-content/en/ai.astro';
import Cli from '../docs-content/en/cli.astro';
import DrawingDiagrams from '../docs-content/en/drawing-diagrams.astro';
import Editor from '../docs-content/en/editor.astro';
import Export from '../docs-content/en/export.astro';
import FeatureMap from '../docs-content/en/feature-map.astro';
import GettingStarted from '../docs-content/en/getting-started.astro';
import Icloud from '../docs-content/en/icloud.astro';
import Images from '../docs-content/en/images.astro';
import Linux from '../docs-content/en/linux.astro';
import MarkdownSyntax from '../docs-content/en/markdown-syntax.astro';
import Mcp from '../docs-content/en/mcp.astro';
import Settings from '../docs-content/en/settings.astro';
import Shortcuts from '../docs-content/en/shortcuts.astro';
import SnippetsScripts from '../docs-content/en/snippets-scripts.astro';
import Sync from '../docs-content/en/sync.astro';
import Workspace from '../docs-content/en/workspace.astro';

export const EN_DOC_CONTENT: Record<DocSlug, any> = {
  'getting-started': GettingStarted,
  'feature-map': FeatureMap,
  linux: Linux,
  editor: Editor,
  'markdown-syntax': MarkdownSyntax,
  shortcuts: Shortcuts,
  settings: Settings,
  workspace: Workspace,
  images: Images,
  export: Export,
  sync: Sync,
  icloud: Icloud,
  ai: Ai,
  mcp: Mcp,
  cli: Cli,
  'snippets-scripts': SnippetsScripts,
  'drawing-diagrams': DrawingDiagrams,
};
