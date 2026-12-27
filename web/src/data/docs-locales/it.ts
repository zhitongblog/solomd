import type { DocsLocaleMessages } from '../docs';

const it: DocsLocaleMessages = {
  meta: {
    title: 'Centro assistenza SoloMD — Guide, tutorial e ricerca full-text',
    description:
      'Trova la tua strada in SoloMD per attività e categoria: primi passi, trucchi dell’editor, sincronizzazione e backup, IA, disegno, snippet, esportazione, scorciatoie e altro — con ricerca full-text.',
  },
  ui: {
    navDocs: 'Docs',
    home: 'Home',
    heroKicker: 'Centro assistenza SoloMD',
    heroTitle: 'Trova la guida per ciò che vuoi fare',
    heroLead:
      'SoloMD ha molte funzioni: non devi impararle tutte insieme. Scegli un’attività qui sotto, sfoglia per categoria o cerca in tutte le guide.',
    searchPlaceholder: 'Cerca guide, funzioni, scorciatoie, errori…',
    searchButton: 'Cerca',
    searchLabel: 'Cerca nel centro assistenza',
    searchTitle: 'Cerca nel centro assistenza',
    searchLead:
      'Cerca in tutte le guide SoloMD per funzione, attività, scorciatoia, impostazione o messaggio di errore.',
    searchHint: 'Digita parole chiave per cercare in titoli, sottotitoli e testo completo.',
    searchDocs: 'Cerca nei documenti',
    allCategories: 'Tutte',
    startHere: 'Nuovo su SoloMD? Inizia qui',
    startHereLead: 'Tre letture brevi per diventare subito produttivo.',
    findTask: 'Cosa vuoi fare?',
    findTaskLead:
      'Non serve leggere tutta la lista delle funzioni. Scegli il risultato che vuoi e vai dritto alla guida.',
    allDocs: 'Tutte le guide',
    readGuide: 'Leggi la guida',
    newBadge: 'Nuovo',
    updatedBadge: 'Aggiornato',
    onThisPage: 'In questa pagina',
    prev: 'Precedente',
    next: 'Successivo',
    backToDocs: 'Torna al centro assistenza',
    browseDocs: 'Sfoglia i documenti',
    browseMenu: 'Apri il menu della documentazione',
    close: 'Chiudi',
    filterCategory: 'Filtra per categoria',
    resultsFor: 'Risultati per',
    resultsCount: '{n} guide trovate',
    noResults: 'Nessuna guida corrispondente',
    noResultsHint: 'Prova un’altra parola chiave o sfoglia le categorie.',
    searchEmpty: 'Cerca in tutte le guide SoloMD',
    searchEmptyHint:
      'Digita il nome di una funzione, un’attività come “sincronizzare con il telefono”, una scorciatoia o un messaggio di errore. I risultati compaiono mentre scrivi.',
    searchLoading: 'Ricerca in tutte le guide…',
    searchError:
      'Impossibile caricare l’indice di ricerca. Aggiorna la pagina e riprova.',
    clear: 'Cancella',
    stillNeedHelp: 'Non hai ancora trovato?',
    stillNeedHelpText:
      'Dicci cosa stavi cercando di fare: apri una issue o avvia una discussione su GitHub e ti guideremo.',
    openIssue: 'Apri una issue',
    askGithub: 'Chiedi su GitHub Discussions',
    languageNotice:
      'Questa guida è attualmente disponibile in inglese e cinese semplificato. Navigazione, categorie e ricerca del centro assistenza sono localizzate nella tua lingua.',
    relatedDocs: 'Guide correlate',
  },
  categories: {
    start: 'Primi passi',
    writing: 'Scrittura ed editor',
    files: 'File, immagini ed esportazione',
    sync: 'Sincronizzazione e backup',
    automation: 'IA e automazione',
    visual: 'Disegno e diagrammi',
  },
  tasks: {
    featureMap: 'Troppe funzioni: quale uso?',
    publish: "Pubblicare bozze su 28+ piattaforme o installare plugin",
    sync: 'Sincronizzare le note con telefono e altri computer',
    export: 'Esportare in PDF, Word (.docx) o HTML',
    draw: 'Disegnare forme, lavagne o mappe mentali',
    ai: 'Usare l’IA per riscrivere o organizzare le note',
    shortcuts: 'Trovare o modificare una scorciatoia da tastiera',
    snippets: 'Automatizzare le note con snippet o script',
    images: 'Inserire immagini e configurare l’hosting delle immagini',
  },
  docs: {
    'getting-started': {
      title: 'Primi passi',
      lead: 'Installa, apri una cartella, cambia scheda per MRU, conosci le quattro modalità di visualizzazione e aggiorna con un clic: il tour di tre minuti.',
    },
    'feature-map': {
      title: 'Mappa delle funzioni: quale guida mi serve?',
      lead: 'Troppe funzioni in SoloMD? Parti dall’attività che vuoi svolgere e vai direttamente alla guida giusta.',
    },
    linux: {
      title: 'Requisiti Linux',
      lead: 'SoloMD gira sul mio Linux e quale pacchetto (.deb, .rpm, .AppImage) scarico? Diagramma di flusso e tabella delle distribuzioni.',
    },
    editor: {
      title: 'L’editor',
      lead: 'Rendering dal vivo, Ctrl+A in due fasi e blocchi di codice indentati nelle liste, clic preciso nelle celle e incolla da Excel, numerazione automatica dei titoli, matematica, lavagne e disegno.',
    },
    'markdown-syntax': {
      title: 'Riferimento sintassi Markdown',
      lead: 'Titoli con numerazione automatica, ==evidenziati==, pedici/apici, liste, blocchi di codice, tabelle, matematica KaTeX/LaTeX, Mermaid, callout, WikiLink e lavagne.',
    },
    shortcuts: {
      title: 'Scorciatoie da tastiera',
      lead: 'Tutte le 60+ scorciatoie, preset Typora / Word (Ctrl+B per grassetto), cambio scheda MRU, conversione punteggiatura e trucchi del mouse.',
    },
    settings: {
      title: 'Riferimento impostazioni',
      lead: 'Ricerca impostazioni, prima riga come titolo della scheda, controllo file al salvataggio, protezione sola lettura, conversione punteggiatura, temi personalizzati e DevTools.',
    },
    workspace: {
      title: 'Area di lavoro e organizzazione',
      lead: 'Albero file riordinabile, struttura, ricerca full-text, #tag, [[backlink]], tabella proprietà Bases, note giornaliere, casella in arrivo e vault iOS/Android.',
    },
    images: {
      title: 'Immagini, dimensioni e hosting',
      lead: 'Dove finiscono gli screenshot incollati (_assets, per nota, modelli Typora), larghezze predefinite, ridimensionamento con tasto destro e upload su PicGo / S3 / GitHub.',
    },
    export: {
      title: 'Esportare e copiare',
      lead: 'PDF vettoriale (con indice e numeri di pagina), DOCX nativo, HTML autonomo, PNG, Copia come Word, copia HTML ricco e incolla da Excel/Word.',
    },
    sync: {
      title: 'Sincronizzazione, cronologia e backup cloud cifrato',
      lead: 'Tre modalità E2EE su cloud personale (WebDAV, cartella vault cifrata locale, OpenAPI cloud diretta), sync GitHub e snapshot Git locali.',
    },
    icloud: {
      title: 'Sincronizzare con iCloud',
      lead: 'Nessun account e nessun plugin: metti la cartella delle note in iCloud Drive. Passi per Mac / iPhone / iPad e avvisi sui conflitti.',
    },
    ai: {
      title: 'Funzioni IA',
      lead: 'Oltre 14 provider BYOK o Ollama locale; pannello agente, ricette pianificate, riscrittura IA e ricerca semantica RAG.',
    },
    mcp: {
      title: 'Server MCP',
      lead: 'Controlla le note da Claude Desktop, Claude Code, Codex CLI o Cursor: leggi, cerca e scrivi da qualsiasi client MCP.',
    },
    cli: {
      title: 'Strumento da riga di comando',
      lead: 'solomd: open, new, list, search, cat — gestisci Markdown in shell e pipeline.',
    },
    'snippets-scripts': {
      title: 'Snippet e snippet di script',
      lead: 'Inserisci snippet di testo riutilizzabili con variabili o esegui script JavaScript con API di editor, dialoghi, progresso e finestre personalizzate.',
    },
    'plugins-publish': {
      title: "Plugin e pubblicazione su 28+ piattaforme",
      lead: "Installa plugin e AI Skill su richiesta e invia bozze a 28+ piattaforme (X, Reddit, Substack, Medium, Dev.to, Ghost) con guida al login in tempo reale e log depurati.",
      keywords: "plugin marketplace skill pubblicare publish unzoo x reddit substack medium",
    },
    'drawing-diagrams': {
      title: 'Disegno, lavagne e mappe mentali',
      lead: 'Disegna con tela libera e a forme, crea lavagne tldraw, modifica visivamente le mappe Markmap e renderizza diagrammi Mermaid o PlantUML.',
    },
  },
};

export default it;
