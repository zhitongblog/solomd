import type { DocsLocaleMessages } from '../docs';

const en: DocsLocaleMessages = {
  meta: {
    title: 'SoloMD Help Center — Guides, Tutorials & Full-Text Search',
    description:
      'Find your way around SoloMD by task and category: getting started, editor tricks, sync and backup, AI, drawings, snippets, export, shortcuts and more — with full-text search.',
  },
  ui: {
    navDocs: 'Docs',
    home: 'Home',
    heroKicker: 'SoloMD Help Center',
    heroTitle: 'Find the guide for what you want to do',
    heroLead:
      'SoloMD has a lot of features — you do not need to learn them all at once. Pick a task below, browse by category, or search every guide.',
    searchPlaceholder: 'Search guides, features, shortcuts, errors…',
    searchButton: 'Search',
    searchLabel: 'Search the help center',
    searchTitle: 'Search the help center',
    searchLead:
      'Search across every SoloMD guide by feature, task, shortcut, setting name, or error message.',
    searchHint: 'Type keywords to search titles, headings and full guide text.',
    searchDocs: 'Search docs',
    allCategories: 'All',
    startHere: 'New to SoloMD? Start here',
    startHereLead: 'Three short reads to get productive fast.',
    findTask: 'What do you want to do?',
    findTaskLead:
      'Skip the feature list. Pick the outcome you want and go straight to the guide.',
    allDocs: 'All guides',
    readGuide: 'Read guide',
    newBadge: 'New',
    updatedBadge: 'Updated',
    onThisPage: 'On this page',
    prev: 'Previous',
    next: 'Next',
    backToDocs: 'Back to Help Center',
    browseDocs: 'Browse docs',
    browseMenu: 'Open documentation menu',
    close: 'Close',
    filterCategory: 'Filter by category',
    resultsFor: 'Results for',
    resultsCount: '{n} guides found',
    noResults: 'No matching guides',
    noResultsHint: 'Try a different keyword, or browse the categories below.',
    searchEmpty: 'Search every SoloMD guide',
    searchEmptyHint:
      'Type a feature name, a task like “sync to phone”, a shortcut, or an error message. Results appear as you type.',
    searchLoading: 'Searching all guides…',
    searchError: 'Could not load the search index. Please refresh and try again.',
    clear: 'Clear',
    stillNeedHelp: 'Still can’t find what you need?',
    stillNeedHelpText:
      'Tell us what you were trying to do — open an issue or start a discussion on GitHub and we will point you to the answer.',
    openIssue: 'Open an issue',
    askGithub: 'Ask on GitHub Discussions',
    languageNotice:
      'This guide is currently available in English and Simplified Chinese. The help center navigation, categories, and search are localized in your language.',
    relatedDocs: 'Related guides',
  },
  categories: {
    start: 'Getting started',
    writing: 'Writing & editor',
    files: 'Files, images & export',
    sync: 'Sync & backup',
    automation: 'AI & automation',
    visual: 'Drawing & diagrams',
  },
  tasks: {
    featureMap: 'I’m overwhelmed — show me which feature to use',
    publish: 'Publish notes to 28+ platforms or install plugins & Skills',
    sync: 'Sync my notes to my phone and other computers',
    export: 'Export to PDF, Word (.docx) or HTML',
    draw: 'Draw shapes, whiteboards or mind maps',
    ai: 'Use AI to rewrite or organize my notes',
    shortcuts: 'Find or change a keyboard shortcut',
    snippets: 'Automate notes with snippets or scripts',
    images: 'Insert images and set up image hosting',
  },
  docs: {
    'getting-started': {
      title: 'Getting Started',
      lead: 'Install, open a folder, MRU tab switching, the five view modes (including Mindmap), and one-click updates — the three-minute tour.',
      keywords: 'install setup onboarding first note download update folder workspace view modes mindmap',
    },
    'feature-map': {
      title: 'Feature Map: Which Guide Do I Need?',
      lead: 'Overwhelmed by SoloMD’s feature set? Start from the task you want to do and jump straight to the right guide.',
      keywords: 'feature overload help choose guide overview map tasks beginner',
    },
    linux: {
      title: 'Linux Requirements',
      lead: 'Will SoloMD run on my Linux, and which package (.deb, .rpm, .AppImage) do I download? Flowchart and distro table.',
      keywords: 'linux ubuntu debian fedora rpm appimage aur webkitgtk glibc',
    },
    editor: {
      title: 'The Editor',
      lead: 'Live rendering, content folding, document minimap, two-stage Ctrl+A & indented code blocks, exact table cell clicks & Excel paste, auto-numbered headings, math, whiteboards and drawing.',
      keywords: 'wysiwyg live edit folding minimap focus typewriter table excel formula whiteboard excalidraw drawing punctuation',
    },
    'markdown-syntax': {
      title: 'Markdown Syntax Reference',
      lead: 'Headings with auto-numbering, ==highlights==, sub/sup, lists, code blocks, tables, KaTeX/LaTeX math, Mermaid, callouts, WikiLinks, and whiteboards.',
      keywords: 'markdown syntax reference gfm callout footnote katex latex mermaid plantuml markmap toc',
    },
    shortcuts: {
      title: 'Keyboard Shortcuts',
      lead: 'All 60+ shortcuts, the Typora / Word Writer preset (Ctrl+B for Bold), MRU tab switching, punctuation conversion and mouse tips.',
      keywords: 'keyboard shortcuts hotkeys keybindings ctrl cmd writer preset punctuation',
    },
    settings: {
      title: 'Settings Reference',
      lead: 'Settings search with step-to-match, first-line tab titles, missing-file save check, read-only guard, punctuation conversion, custom themes, and DevTools.',
      keywords: 'settings preferences options search punctuation theme css vim devtools',
    },
    workspace: {
      title: 'Workspace & Organization',
      lead: 'Custom-sortable file tree, outline, unified search, Tasks & Global Tasks Mindmap, #tags, [[backlinks]], Bases, MDZip (.mdz), daily notes, inbox, and iOS/Android vaults.',
      keywords: 'workspace file tree outline search semantic tasks mindmap tags backlinks graph daily notes inbox properties bases mdz mdzip',
    },
    images: {
      title: 'Images, Sizing & Image Hosting',
      lead: 'Where pasted screenshots go (_assets, per-note, Typora templates), default width presets, right-click scaling, and PicGo / S3 / GitHub upload.',
      keywords: 'images screenshots paste resize width assets picgo s3 github image hosting upload',
    },
    export: {
      title: 'Export & Copy',
      lead: 'Vector PDF (with TOC & page numbers), native DOCX, standalone HTML, PNG, MDZip (.mdz), TextBundle, Copy as Word, Rich HTML copy, and Excel/Word paste.',
      keywords: 'export pdf word docx html png epub mdz mdzip textpack copy rich text wechat pandoc print',
    },
    sync: {
      title: 'Sync, History & Encrypted Cloud Backup',
      lead: 'WebDAV & Baidu Netdisk server-side MOVE sync, Local Encrypted Vaults, Direct Cloud OpenAPI, per-folder Git sync targets, Sharded Sync v2, and local Git snapshots.',
      keywords: 'sync backup webdav move rename nutstore onedrive baidu aliyun quark github per-folder git encryption e2ee history autogit 401',
    },
    icloud: {
      title: 'Sync with iCloud',
      lead: 'No account, no plugin — put the notes folder in iCloud Drive. Mac / iPhone / iPad steps and conflict caveats.',
      keywords: 'icloud mac iphone ipad apple sync drive',
    },
    ai: {
      title: 'AI Features',
      lead: '14+ BYOK providers or local Ollama; inline agent panel, scheduled recipes, AI rewrite, and RAG semantic search.',
      keywords: 'ai llm ollama openai claude deepseek rewrite agent recipes rag semantic search byok',
    },
    mcp: {
      title: 'MCP Server',
      lead: 'Drive your notes from Claude Desktop, Claude Code, Codex CLI, or Cursor — read, search, and write your vault from any MCP client.',
      keywords: 'mcp model context protocol claude cursor codex server tools',
    },
    cli: {
      title: 'Command-Line Tool',
      lead: 'solomd: open, new, list, search, cat — pipe Markdown around in your shell.',
      keywords: 'cli command line terminal shell solomd open cat search pipe',
    },
    'snippets-scripts': {
      title: 'Snippets & Script Snippets',
      lead: 'Insert reusable content with variables, or run JavaScript script snippets with editor, dialog, progress and custom-window APIs.',
      keywords: 'snippets scripts javascript automation api commands editor dialog progress window',
    },
    'plugins-publish': {
      title: 'Plugins & 28-Platform Publishing',
      lead: 'Install on-demand plugins & AI Skills, batch-publish drafts to 28+ global & Chinese platforms (X, Reddit, Substack, WeChat, Juejin, CSDN, Cnblogs) with live login guidance and sanitized logs.',
      keywords: 'plugins marketplace skills publish unzoo wechat juejin csdn cnblogs x twitter reddit substack medium devto draft logs',
    },
    'drawing-diagrams': {
      title: 'Drawing, Whiteboards & Mind Maps',
      lead: 'Whole-Note Mindmap View, Global Tasks Mindmap, freehand/shape canvas, tldraw & Excalidraw whiteboards, graphical Markmap editor, and Mermaid or PlantUML diagrams.',
      keywords: 'drawing canvas freehand shapes tldraw excalidraw whiteboard markmap mindmap whole-note tasks mindmap mermaid plantuml diagram',
    },
  },
};

export default en;
