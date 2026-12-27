import type { DocsLocaleMessages } from '../docs';

const de: DocsLocaleMessages = {
  meta: {
    title: 'SoloMD Hilfe-Center — Anleitungen, Tutorials & Volltextsuche',
    description:
      'Finde dich in SoloMD nach Aufgabe und Kategorie zurecht: Erste Schritte, Editor-Tricks, Sync und Backup, KI, Zeichnen, Snippets, Export, Tastenkürzel und mehr — mit Volltextsuche.',
  },
  ui: {
    navDocs: 'Docs',
    home: 'Startseite',
    heroKicker: 'SoloMD Hilfe-Center',
    heroTitle: 'Finde die Anleitung für das, was du tun willst',
    heroLead:
      'SoloMD hat viele Funktionen — du musst nicht alle auf einmal lernen. Wähle unten eine Aufgabe, stöbere nach Kategorien oder durchsuche alle Anleitungen.',
    searchPlaceholder: 'Anleitungen, Funktionen, Tastenkürzel, Fehler suchen…',
    searchButton: 'Suchen',
    searchLabel: 'Hilfe-Center durchsuchen',
    searchTitle: 'Hilfe-Center durchsuchen',
    searchLead:
      'Durchsuche alle SoloMD-Anleitungen nach Funktion, Aufgabe, Tastenkürzel, Einstellung oder Fehlermeldung.',
    searchHint: 'Tippe Stichwörter ein, um Titel, Überschriften und Volltext zu durchsuchen.',
    searchDocs: 'Docs durchsuchen',
    allCategories: 'Alle',
    startHere: 'Neu bei SoloMD? Hier starten',
    startHereLead: 'Drei kurze Texte für einen schnellen Einstieg.',
    findTask: 'Was möchtest du tun?',
    findTaskLead:
      'Überspringe die Funktionsliste. Wähle dein Ziel und spring direkt zur passenden Anleitung.',
    allDocs: 'Alle Anleitungen',
    readGuide: 'Anleitung lesen',
    newBadge: 'Neu',
    updatedBadge: 'Aktualisiert',
    onThisPage: 'Auf dieser Seite',
    prev: 'Zurück',
    next: 'Weiter',
    backToDocs: 'Zurück zum Hilfe-Center',
    browseDocs: 'Docs durchstöbern',
    browseMenu: 'Dokumentationsmenü öffnen',
    close: 'Schließen',
    filterCategory: 'Nach Kategorie filtern',
    resultsFor: 'Ergebnisse für',
    resultsCount: '{n} Anleitungen gefunden',
    noResults: 'Keine passenden Anleitungen',
    noResultsHint: 'Versuche ein anderes Stichwort oder stöbere in den Kategorien.',
    searchEmpty: 'Alle SoloMD-Anleitungen durchsuchen',
    searchEmptyHint:
      'Gib einen Funktionsnamen, eine Aufgabe wie „Mit Handy synchronisieren“, ein Tastenkürzel oder eine Fehlermeldung ein. Ergebnisse erscheinen beim Tippen.',
    searchLoading: 'Alle Anleitungen werden durchsucht…',
    searchError:
      'Der Suchindex konnte nicht geladen werden. Bitte neu laden und erneut versuchen.',
    clear: 'Leeren',
    stillNeedHelp: 'Noch nichts gefunden?',
    stillNeedHelpText:
      'Sag uns, was du vorhattest — öffne ein Issue oder starte eine Diskussion auf GitHub, wir weisen dir den Weg.',
    openIssue: 'Issue öffnen',
    askGithub: 'Auf GitHub Discussions fragen',
    languageNotice:
      'Diese Anleitung ist derzeit auf Englisch und vereinfachtem Chinesisch verfügbar. Navigation, Kategorien und Suche des Hilfe-Centers sind in deiner Sprache lokalisiert.',
    relatedDocs: 'Verwandte Anleitungen',
  },
  categories: {
    start: 'Erste Schritte',
    writing: 'Schreiben & Editor',
    files: 'Dateien, Bilder & Export',
    sync: 'Sync & Backup',
    automation: 'KI & Automatisierung',
    visual: 'Zeichnen & Diagramme',
  },
  tasks: {
    featureMap: 'Zu viele Funktionen — welche soll ich nehmen?',
    publish: "Entwürfe auf 28+ Plattformen veröffentlichen oder Plugins installieren",
    sync: 'Notizen mit Handy und anderen Rechnern synchronisieren',
    export: 'Als PDF, Word (.docx) oder HTML exportieren',
    draw: 'Formen, Whiteboards oder Mindmaps zeichnen',
    ai: 'Notizen mit KI umschreiben oder ordnen',
    shortcuts: 'Tastenkürzel finden oder ändern',
    snippets: 'Notizen mit Snippets oder Skripten automatisieren',
    images: 'Bilder einfügen und Bilder-Hosting einrichten',
  },
  docs: {
    'getting-started': {
      title: 'Erste Schritte',
      lead: 'Installieren, Ordner öffnen, MRU-Tabwechsel, die vier Ansichtsmodi und Ein-Klick-Updates — der Rundgang in drei Minuten.',
    },
    'feature-map': {
      title: 'Funktionslandkarte: Welche Anleitung brauche ich?',
      lead: 'Von der Funktionsvielfalt überfordert? Starte bei deiner Aufgabe und spring direkt zur passenden Anleitung.',
    },
    linux: {
      title: 'Linux-Anforderungen',
      lead: 'Läuft SoloMD auf meinem Linux und welches Paket (.deb, .rpm, .AppImage) lade ich herunter? Ablaufdiagramm und Distributions-Tabelle.',
    },
    editor: {
      title: 'Der Editor',
      lead: 'Live-Rendering, zweistufiges Ctrl+A & eingerückte Codeblöcke in Listen, Tabellenzellen-Klick & Excel-Einfügen, automatische Überschriftennummern, Mathe, Whiteboards und Zeichnen.',
    },
    'markdown-syntax': {
      title: 'Markdown-Syntaxreferenz',
      lead: 'Überschriften mit Auto-Nummerierung, ==Highlights==, Sub-/Sup, Listen, Codeblöcke, Tabellen, KaTeX/LaTeX, Mermaid, Callouts, WikiLinks und Whiteboards.',
    },
    shortcuts: {
      title: 'Tastenkürzel',
      lead: 'Alle 60+ Kürzel, das Typora-/Word-Preset (Ctrl+B für fett), MRU-Tabwechsel, Satzzeichen-Umwandlung und Maus-Tipps.',
    },
    settings: {
      title: 'Einstellungsreferenz',
      lead: 'Einstellungssuche, erste Zeile als Tab-Titel, Dateiprüfung beim Speichern, Schreibschutz, Satzzeichen-Umwandlung, eigene Themes und DevTools.',
    },
    workspace: {
      title: 'Arbeitsbereich & Organisation',
      lead: 'Sortierbarer Dateibaum, Gliederung, Volltextsuche, #Tags, [[Backlinks]], Bases-Eigenschaftstabelle, Daily Notes, Eingang und iOS/Android-Vaults.',
    },
    images: {
      title: 'Bilder, Größen & Bilder-Hosting',
      lead: 'Wohin eingefügte Screenshots gehen (_assets, pro Notiz, Typora-Vorlagen), Breiten-Presets, Rechtsklick-Skalierung und PicGo / S3 / GitHub-Upload.',
    },
    export: {
      title: 'Exportieren & Kopieren',
      lead: 'Vektor-PDF (mit TOC & Seitenzahlen), natives DOCX, eigenständiges HTML, PNG, Als Word kopieren, Rich-HTML-Kopie und Excel/Word-Einfügen.',
    },
    sync: {
      title: 'Sync, Verlauf & verschlüsseltes Cloud-Backup',
      lead: 'Drei E2EE-Sync-Modi für persönliche Cloud-Laufwerke (WebDAV, lokaler verschlüsselter Vault-Ordner, direkte Cloud-OpenAPI), GitHub-Sync und lokale Git-Snapshots.',
    },
    icloud: {
      title: 'Mit iCloud synchronisieren',
      lead: 'Kein Konto, kein Plugin — lege den Notizordner in iCloud Drive ab. Schritte für Mac / iPhone / iPad und Konflikthinweise.',
    },
    ai: {
      title: 'KI-Funktionen',
      lead: '14+ BYOK-Anbieter oder lokales Ollama; Agentenpanel, geplante Rezepte, KI-Umschreiben und RAG-Suche.',
    },
    mcp: {
      title: 'MCP-Server',
      lead: 'Steuere deine Notizen aus Claude Desktop, Claude Code, Codex CLI oder Cursor — lesen, suchen und schreiben aus jedem MCP-Client.',
    },
    cli: {
      title: 'Kommandozeilen-Tool',
      lead: 'solomd: open, new, list, search, cat — Markdown in Shell und Pipelines verarbeiten.',
    },
    'snippets-scripts': {
      title: 'Snippets & Skript-Snippets',
      lead: 'Füge wiederverwendbare Textbausteine mit Variablen ein oder führe JavaScript-Skripte mit Editor-, Dialog-, Fortschritts- und Fenster-APIs aus.',
    },
    'plugins-publish': {
      title: "Plugin-Marktplatz & 28-Plattform-Publishing",
      lead: "Plugins und AI-Skills bei Bedarf installieren und Entwürfe auf 28+ Plattformen (X, Reddit, Substack, Medium, Dev.to, Ghost) senden – mit Live-Login-Hinweis und bereinigten Diagnose-Logs.",
      keywords: "plugins marktplatz skills veröffentlichen publish unzoo x reddit substack medium",
    },
    'drawing-diagrams': {
      title: 'Zeichnen, Whiteboards & Mindmaps',
      lead: 'Zeichne mit Freihand- und Formen-Canvas, erstelle tldraw-Whiteboards, bearbeite Markmap-Mindmaps visuell und rendere Mermaid- oder PlantUML-Diagramme.',
    },
  },
};

export default de;
