import type { DocsLocaleMessages } from '../docs';
import en from './en';

const cs: DocsLocaleMessages = {
  meta: {
    title: "Centrum nápovědy SoloMD — Najděte návod pro to, co chcete udělat",
    description: "Vyberte úkol níže, projděte kategorie nebo prohledejte všechny návody.",
  },
  ui: {
    ...en.ui,
    navDocs: "Dokumentace",
    home: "Domů",
    heroKicker: "Centrum nápovědy SoloMD",
    heroTitle: "Najděte návod pro to, co chcete udělat",
    heroLead: "Vyberte úkol níže, projděte kategorie nebo prohledejte všechny návody.",
    searchPlaceholder: "Hledat návody, funkce, zkratky…",
    searchButton: "Hledat",
    searchLabel: "Hledat",
    searchTitle: "Hledat",
    searchDocs: "Hledat",
    allCategories: "Vše",
    startHere: "Noví v SoloMD? Začněte zde",
    startHereLead: "Tři krátké návody pro rychlý start.",
    findTask: "Co chcete udělat?",
    findTaskLead: "Vyberte cíl a přejděte rovnou k příslušnému návodu.",
    allDocs: "Všechny návody",
    readGuide: "Číst návod",
    newBadge: "Nové",
    updatedBadge: "Aktualizováno",
    onThisPage: "Na této stránce",
    prev: "Předchozí",
    next: "Další",
    backToDocs: "Zpět do nápovědy",
    browseDocs: "Procházet dokumenty",
    browseMenu: "Procházet dokumenty",
    close: "Zavřít",
    clear: "Vymazat",
    languageNotice: "Text tohoto návodu je aktuálně v angličtině a čínštině; navigace, kategorie a vyhledávání jsou v češtině.",
  },
  categories: {
    start: "Začínáme",
    writing: "Psaní a editor",
    files: "Soubory, obrázky a export",
    sync: "Synchronizace a zálohy",
    automation: "AI, pluginy a automatizace",
    visual: "Kreslení a myšlenkové mapy",
  },
  tasks: {
    ...en.tasks,
    publish: "Publikovat koncepty na 28+ platforem nebo nainstalovat pluginy",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "Pluginy a publikace na 28+ platforem",
      lead: "Instalujte pluginy a AI Skills podle potřeby a posílejte koncepty na 28+ platforem se sanitizovanými logy.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default cs;
