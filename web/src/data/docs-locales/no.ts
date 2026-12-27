import type { DocsLocaleMessages } from '../docs';
import en from './en';

const no: DocsLocaleMessages = {
  meta: {
    title: "SoloMD Hjelpesenter — Finn veiledningen for det du vil gjøre",
    description: "Velg en oppgave nedenfor, bla etter kategori eller søk i alle veiledninger.",
  },
  ui: {
    ...en.ui,
    navDocs: "Dokumentasjon",
    home: "Hjem",
    heroKicker: "SoloMD Hjelpesenter",
    heroTitle: "Finn veiledningen for det du vil gjøre",
    heroLead: "Velg en oppgave nedenfor, bla etter kategori eller søk i alle veiledninger.",
    searchPlaceholder: "Søk i veiledninger, funksjoner, snarveier…",
    searchButton: "Søk",
    searchLabel: "Søk",
    searchTitle: "Søk",
    searchDocs: "Søk",
    allCategories: "Alle",
    startHere: "Ny i SoloMD? Start her",
    startHereLead: "Tre korte guider for en rask start.",
    findTask: "Hva vil du gjøre?",
    findTaskLead: "Velg målet ditt og hopp rett til riktig veiledning.",
    allDocs: "Alle veiledninger",
    readGuide: "Les veiledning",
    newBadge: "Ny",
    updatedBadge: "Oppdatert",
    onThisPage: "På denne siden",
    prev: "Forrige",
    next: "Neste",
    backToDocs: "Tilbake til hjelpesenteret",
    browseDocs: "Bla i dokumenter",
    browseMenu: "Bla i dokumenter",
    close: "Lukk",
    clear: "Tøm",
    languageNotice: "Selve teksten er foreløpig på engelsk og kinesisk; navigasjon, kategorier og søk er på norsk.",
  },
  categories: {
    start: "Kom i gang",
    writing: "Skriving og redigering",
    files: "Filer, bilder og eksport",
    sync: "Synkronisering og sikkerhetskopi",
    automation: "AI, tillegg og automatisering",
    visual: "Tegning og tankekart",
  },
  tasks: {
    ...en.tasks,
    publish: "Publiser utkast til 28+ plattformer eller installer tillegg",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "Tillegg og publisering til 28+ plattformer",
      lead: "Installer tillegg og AI Skills ved behov og send utkast til 28+ plattformer med live innloggingshjelp.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default no;
