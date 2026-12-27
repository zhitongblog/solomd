import type { DocsLocaleMessages } from '../docs';
import en from './en';

const sk: DocsLocaleMessages = {
  meta: {
    title: "Centrum pomoci SoloMD — Nájdite návod pre to, čo chcete urobiť",
    description: "Vyberte úlohu nižšie, prejdite kategórie alebo prehľadajte všetky návody.",
  },
  ui: {
    ...en.ui,
    navDocs: "Dokumentácia",
    home: "Domov",
    heroKicker: "Centrum pomoci SoloMD",
    heroTitle: "Nájdite návod pre to, čo chcete urobiť",
    heroLead: "Vyberte úlohu nižšie, prejdite kategórie alebo prehľadajte všetky návody.",
    searchPlaceholder: "Hľadať návody, funkcie, skratky…",
    searchButton: "Hľadať",
    searchLabel: "Hľadať",
    searchTitle: "Hľadať",
    searchDocs: "Hľadať",
    allCategories: "Všetko",
    startHere: "Noví v SoloMD? Začnite tu",
    startHereLead: "Tri krátke návody na rýchly štart.",
    findTask: "Čo chcete urobiť?",
    findTaskLead: "Vyberte cieľ a prejdite priamo na správny návod.",
    allDocs: "Všetky návody",
    readGuide: "Čítať návod",
    newBadge: "Nové",
    updatedBadge: "Aktualizované",
    onThisPage: "Na tejto stránke",
    prev: "Predchádzajúca",
    next: "Ďalšia",
    backToDocs: "Späť do centra pomoci",
    browseDocs: "Prehliadať dokumenty",
    browseMenu: "Prehliadať dokumenty",
    close: "Zavrieť",
    clear: "Vymazať",
    languageNotice: "Text tohto návodu je momentálne v angličtine a čínštine; navigácia, kategórie a vyhľadávanie sú v slovenčine.",
  },
  categories: {
    start: "Začíname",
    writing: "Písanie a editor",
    files: "Súbory, obrázky a export",
    sync: "Synchronizácia a záloha",
    automation: "AI, pluginy a automatizácia",
    visual: "Kreslenie a myšlienkové mapy",
  },
  tasks: {
    ...en.tasks,
    publish: "Publikovať koncepty na 28+ platforiem alebo nainštalovať pluginy",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "Pluginy a publikácia na 28+ platforiem",
      lead: "Inštalujte pluginy a AI Skills podľa potreby a odosielajte koncepty na 28+ platforiem so sanitizovanými logmi.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default sk;
