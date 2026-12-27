import type { DocsLocaleMessages } from '../docs';
import en from './en';

const da: DocsLocaleMessages = {
  meta: {
    title: "SoloMD Hjælpecenter — Find guiden til det, du vil gøre",
    description: "Vælg en opgave nedenfor, gennemse kategorier eller søg i alle guides.",
  },
  ui: {
    ...en.ui,
    navDocs: "Dokumentation",
    home: "Hjem",
    heroKicker: "SoloMD Hjælpecenter",
    heroTitle: "Find guiden til det, du vil gøre",
    heroLead: "Vælg en opgave nedenfor, gennemse kategorier eller søg i alle guides.",
    searchPlaceholder: "Søg i guides, funktioner, genveje…",
    searchButton: "Søg",
    searchLabel: "Søg",
    searchTitle: "Søg",
    searchDocs: "Søg",
    allCategories: "Alle",
    startHere: "Ny i SoloMD? Start her",
    startHereLead: "Tre korte guides til en hurtig start.",
    findTask: "Hvad vil du gøre?",
    findTaskLead: "Vælg dit mål og gå direkte til den rigtige guide.",
    allDocs: "Alle guides",
    readGuide: "Læs guide",
    newBadge: "Ny",
    updatedBadge: "Opdateret",
    onThisPage: "På denne side",
    prev: "Forrige",
    next: "Næste",
    backToDocs: "Tilbage til hjælpecenteret",
    browseDocs: "Gennemse dokumenter",
    browseMenu: "Gennemse dokumenter",
    close: "Luk",
    clear: "Ryd",
    languageNotice: "Guidens brødtekst er i øjeblikket på engelsk og kinesisk; navigation, kategorier og søgning er på dansk.",
  },
  categories: {
    start: "Kom i gang",
    writing: "Skrivning og editor",
    files: "Filer, billeder og eksport",
    sync: "Synkronisering og backup",
    automation: "AI, plugins og automatisering",
    visual: "Tegning og mindmaps",
  },
  tasks: {
    ...en.tasks,
    publish: "Udgiv kladder til 28+ platforme eller installer plugins",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "Plugins og udgivelse til 28+ platforme",
      lead: "Installer plugins og AI Skills efter behov og send kladder til 28+ platforme med renset fejlfindingslog.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default da;
