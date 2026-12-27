import type { DocsLocaleMessages } from '../docs';
import en from './en';

const fi: DocsLocaleMessages = {
  meta: {
    title: "SoloMD-ohjekeskus — Löydä opas juuri siihen mitä haluat tehdä",
    description: "Valitse tehtävä alta, selaa luokkia tai hae kaikista oppaista.",
  },
  ui: {
    ...en.ui,
    navDocs: "Ohjeet",
    home: "Etusivu",
    heroKicker: "SoloMD-ohjekeskus",
    heroTitle: "Löydä opas juuri siihen mitä haluat tehdä",
    heroLead: "Valitse tehtävä alta, selaa luokkia tai hae kaikista oppaista.",
    searchPlaceholder: "Hae oppaita, ominaisuuksia, pikanäppäimiä…",
    searchButton: "Hae",
    searchLabel: "Hae",
    searchTitle: "Hae",
    searchDocs: "Hae",
    allCategories: "Kaikki",
    startHere: "Uusi SoloMD:n käyttäjä? Aloita tästä",
    startHereLead: "Kolme lyhyttä opasta nopeaan alkuun.",
    findTask: "Mitä haluat tehdä?",
    findTaskLead: "Valitse tavoite ja siirry suoraan oikeaan oppaaseen.",
    allDocs: "Kaikki oppaat",
    readGuide: "Lue opas",
    newBadge: "Uusi",
    updatedBadge: "Päivitetty",
    onThisPage: "Tällä sivulla",
    prev: "Edellinen",
    next: "Seuraava",
    backToDocs: "Takaisin ohjekeskukseen",
    browseDocs: "Selaa oppaita",
    browseMenu: "Selaa oppaita",
    close: "Sulje",
    clear: "Tyhjennä",
    languageNotice: "Tämän oppaan leipäteksti on tällä hetkellä englanniksi ja kiinaksi; navigointi, luokat ja haku ovat suomeksi.",
  },
  categories: {
    start: "Aloitus",
    writing: "Kirjoittaminen ja editori",
    files: "Tiedostot, kuvat ja vienti",
    sync: "Synkronointi ja varmuuskopio",
    automation: "Tekoäly, laajennukset ja automaatio",
    visual: "Piirtäminen ja miellekartat",
  },
  tasks: {
    ...en.tasks,
    publish: "Julkaise luonnoksia 28+ alustalle tai asenna laajennuksia",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "Laajennukset ja julkaisu 28+ alustalle",
      lead: "Asenna laajennuksia ja AI-taitoja tarpeen mukaan ja lähetä luonnoksia 28+ alustalle.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default fi;
