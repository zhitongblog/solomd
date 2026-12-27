import type { DocsLocaleMessages } from '../docs';

const sv: DocsLocaleMessages = {
  meta: {
    title: 'SoloMD Hjälpcenter — Guider, handledningar och fulltextsökning',
    description:
      'Hitta rätt i SoloMD efter uppgift och kategori: kom igång, redigerartips, synkronisering och säkerhetskopiering, AI, ritning, snippets, export, kortkommandon och mer — med fulltextsökning.',
  },
  ui: {
    navDocs: 'Dokumentation',
    home: 'Hem',
    heroKicker: 'SoloMD Hjälpcenter',
    heroTitle: 'Hitta guiden för det du vill göra',
    heroLead:
      'SoloMD har många funktioner — du behöver inte lära dig allt på en gång. Välj en uppgift nedan, bläddra efter kategori eller sök i alla guider.',
    searchPlaceholder: 'Sök guider, funktioner, kortkommandon, fel…',
    searchButton: 'Sök',
    searchLabel: 'Sök i hjälpcentret',
    searchTitle: 'Sök i hjälpcentret',
    searchLead:
      'Sök i alla SoloMD-guider efter funktion, uppgift, kortkommando, inställning eller felmeddelande.',
    searchHint: 'Skriv nyckelord för att söka i titlar, rubriker och fulltext.',
    searchDocs: 'Sök i dokumentationen',
    allCategories: 'Alla',
    startHere: 'Ny på SoloMD? Börja här',
    startHereLead: 'Tre korta texter för att bli produktiv snabbt.',
    findTask: 'Vad vill du göra?',
    findTaskLead:
      'Hoppa över funktionslistan. Välj resultatet du vill ha och gå direkt till guiden.',
    allDocs: 'Alla guider',
    readGuide: 'Läs guiden',
    newBadge: 'Ny',
    updatedBadge: 'Uppdaterad',
    onThisPage: 'På denna sida',
    prev: 'Föregående',
    next: 'Nästa',
    backToDocs: 'Tillbaka till hjälpcentret',
    browseDocs: 'Bläddra i dokumentationen',
    browseMenu: 'Öppna dokumentationsmenyn',
    close: 'Stäng',
    filterCategory: 'Filtrera efter kategori',
    resultsFor: 'Resultat för',
    resultsCount: '{n} guider hittades',
    noResults: 'Inga matchande guider',
    noResultsHint: 'Prova ett annat nyckelord eller bläddra bland kategorierna.',
    searchEmpty: 'Sök i alla SoloMD-guider',
    searchEmptyHint:
      'Skriv ett funktionsnamn, en uppgift som ”synkronisera med telefonen”, ett kortkommando eller ett felmeddelande. Resultat visas medan du skriver.',
    searchLoading: 'Söker i alla guider…',
    searchError:
      'Kunde inte ladda sökindexet. Uppdatera sidan och försök igen.',
    clear: 'Rensa',
    stillNeedHelp: 'Hittade du inte det du sökte?',
    stillNeedHelpText:
      'Berätta vad du försökte göra — öppna ett ärende eller starta en diskussion på GitHub så guidar vi dig.',
    openIssue: 'Öppna ett ärende',
    askGithub: 'Fråga på GitHub Discussions',
    languageNotice:
      'Denna guide finns för närvarande på engelska och förenklad kinesiska. Navigering, kategorier och sökning i hjälpcentret är lokaliserade på ditt språk.',
    relatedDocs: 'Relaterade guider',
  },
  categories: {
    start: 'Kom igång',
    writing: 'Skrivande och redigerare',
    files: 'Filer, bilder och export',
    sync: 'Synkronisering och säkerhetskopiering',
    automation: 'AI och automatisering',
    visual: 'Ritning och diagram',
  },
  tasks: {
    featureMap: 'För många funktioner — vilken ska jag använda?',
    publish: "Publicera utkast på 28+ plattformar eller installera tillägg",
    sync: 'Synkronisera mina anteckningar med telefonen och andra datorer',
    export: 'Exportera till PDF, Word (.docx) eller HTML',
    draw: 'Rita former, whiteboards eller tankekartor',
    ai: 'Använd AI för att skriva om eller ordna mina anteckningar',
    shortcuts: 'Hitta eller ändra ett kortkommando',
    snippets: 'Automatisera anteckningar med snippets eller skript',
    images: 'Infoga bilder och konfigurera bildhosting',
  },
  docs: {
    'getting-started': {
      title: 'Kom igång',
      lead: 'Installera, öppna en mapp, MRU-flikbyte, de fyra visningslägena och uppdatera med ett klick — rundturen på tre minuter.',
    },
    'feature-map': {
      title: 'Funktionskarta: vilken guide behöver jag?',
      lead: 'Överväldigad av SoloMD:s funktioner? Börja med uppgiften du vill utföra och hoppa direkt till rätt guide.',
    },
    linux: {
      title: 'Linux-krav',
      lead: 'Fungerar SoloMD på min Linux och vilket paket (.deb, .rpm, .AppImage) ska jag ladda ner? Flödesschema och distributionstabell.',
    },
    editor: {
      title: 'Redigeraren',
      lead: 'Live-rendering, tvåstegs Ctrl+A och indragna kodblock i listor, exakt cellklick och Excel-klistring, automatisk rubriknumrering, matematik, whiteboards och ritning.',
    },
    'markdown-syntax': {
      title: 'Markdown-syntaxreferens',
      lead: 'Rubriker med automatisk numrering, ==markeringar==, nedsänkt/uppsänkt, listor, kodblock, tabeller, KaTeX/LaTeX-matematik, Mermaid, callouts, WikiLinks och whiteboards.',
    },
    shortcuts: {
      title: 'Kortkommandon',
      lead: 'Alla 60+ kortkommandon, Typora-/Word-förinställningen (Ctrl+B för fetstil), MRU-flikbyte, skiljeteckenskonvertering och mustips.',
    },
    settings: {
      title: 'Inställningsreferens',
      lead: 'Inställningssökning, första raden som fliktitel, filkontroll vid sparning, skrivskydd, skiljeteckenskonvertering, egna teman och DevTools.',
    },
    workspace: {
      title: 'Arbetsyta och organisering',
      lead: 'Sorterbart filträd, översikt, fulltextsökning, #taggar, [[bakåtlänkar]], Bases-egenskapstabell, dagliga anteckningar, inkorg och iOS/Android-valv.',
    },
    images: {
      title: 'Bilder, storlek och hosting',
      lead: 'Var inklistrade skärmdumpar hamnar (_assets, per anteckning, Typora-mallar), breddförinställningar, storleksändring med högerklick och uppladdning till PicGo / S3 / GitHub.',
    },
    export: {
      title: 'Exportera och kopiera',
      lead: 'Vektor-PDF (med innehållsförteckning och sidnummer), inbyggd DOCX, fristående HTML, PNG, Kopiera som Word, rich HTML-kopia och Excel/Word-klistring.',
    },
    sync: {
      title: 'Synkronisering, historik och krypterad molnsäkerhetskopia',
      lead: 'Tre E2EE-lägen för personligt moln (WebDAV, lokal krypterad valvmapp, direkt moln-OpenAPI), GitHub-synk och lokala Git-ögonblicksbilder.',
    },
    icloud: {
      title: 'Synkronisera med iCloud',
      lead: 'Inget konto och inga plugins — lägg anteckningsmappen i iCloud Drive. Steg för Mac / iPhone / iPad och konfliktvarningar.',
    },
    ai: {
      title: 'AI-funktioner',
      lead: 'Över 14 BYOK-leverantörer eller lokal Ollama; agentpanel, schemalagda recept, AI-omskrivning och semantisk RAG-sökning.',
    },
    mcp: {
      title: 'MCP-server',
      lead: 'Styr dina anteckningar från Claude Desktop, Claude Code, Codex CLI eller Cursor — läs, sök och skriv från vilken MCP-klient som helst.',
    },
    cli: {
      title: 'Kommandoradsverktyg',
      lead: 'solomd: open, new, list, search, cat — hantera Markdown i skal och pipelines.',
    },
    'snippets-scripts': {
      title: 'Snippets och skript-snippets',
      lead: 'Infoga återanvändbara textsnippets med variabler eller kör JavaScript-skript med API:er för redigerare, dialoger, förlopp och anpassade fönster.',
    },
    'plugins-publish': {
      title: "Tillägg & publicering till 28+ plattformar",
      lead: "Installera tillägg och AI Skills vid behov och skicka utkast till 28+ plattformar (X, Reddit, Substack, Medium, Dev.to) med live-inloggningsstöd och rensade diagnostikloggar.",
      keywords: "tillägg plugins skills publicera publish unzoo x reddit substack medium",
    },
    'drawing-diagrams': {
      title: 'Ritning, whiteboards och tankekartor',
      lead: 'Rita med frihands- och formduk, skapa tldraw-whiteboards, redigera Markmap-tankekartor visuellt och rendera Mermaid- eller PlantUML-diagram.',
    },
  },
};

export default sv;
