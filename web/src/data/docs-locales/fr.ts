import type { DocsLocaleMessages } from '../docs';

const fr: DocsLocaleMessages = {
  meta: {
    title: 'Centre d’aide SoloMD — Guides, tutoriels et recherche plein texte',
    description:
      'Trouvez votre chemin dans SoloMD par tâche et catégorie : démarrage, astuces d’éditeur, synchronisation et sauvegarde, IA, dessin, extraits, export, raccourcis et plus — avec recherche plein texte.',
  },
  ui: {
    navDocs: 'Docs',
    home: 'Accueil',
    heroKicker: 'Centre d’aide SoloMD',
    heroTitle: 'Trouvez le guide correspondant à ce que vous voulez faire',
    heroLead:
      'SoloMD a beaucoup de fonctionnalités — inutile de tout apprendre d’un coup. Choisissez une tâche ci-dessous, parcourez par catégorie ou recherchez dans tous les guides.',
    searchPlaceholder: 'Rechercher guides, fonctions, raccourcis, erreurs…',
    searchButton: 'Rechercher',
    searchLabel: 'Rechercher dans le centre d’aide',
    searchTitle: 'Rechercher dans le centre d’aide',
    searchLead:
      'Recherchez dans tous les guides SoloMD par fonction, tâche, raccourci, nom de réglage ou message d’erreur.',
    searchHint:
      'Saisissez des mots-clés pour chercher dans les titres, sous-titres et le texte complet.',
    searchDocs: 'Rechercher dans les docs',
    allCategories: 'Toutes',
    startHere: 'Nouveau sur SoloMD ? Commencez ici',
    startHereLead: 'Trois lectures courtes pour être rapidement productif.',
    findTask: 'Que voulez-vous faire ?',
    findTaskLead:
      'Pas besoin de lire toute la liste des fonctions. Choisissez votre objectif et allez directement au guide.',
    allDocs: 'Tous les guides',
    readGuide: 'Lire le guide',
    newBadge: 'Nouveau',
    updatedBadge: 'Mis à jour',
    onThisPage: 'Sur cette page',
    prev: 'Précédent',
    next: 'Suivant',
    backToDocs: 'Retour au centre d’aide',
    browseDocs: 'Parcourir les docs',
    browseMenu: 'Ouvrir le menu de la documentation',
    close: 'Fermer',
    filterCategory: 'Filtrer par catégorie',
    resultsFor: 'Résultats pour',
    resultsCount: '{n} guides trouvés',
    noResults: 'Aucun guide correspondant',
    noResultsHint: 'Essayez un autre mot-clé ou parcourez les catégories ci-dessous.',
    searchEmpty: 'Rechercher dans tous les guides SoloMD',
    searchEmptyHint:
      'Saisissez un nom de fonction, une tâche comme « synchroniser avec le téléphone », un raccourci ou un message d’erreur. Les résultats apparaissent au fil de la saisie.',
    searchLoading: 'Recherche dans tous les guides…',
    searchError:
      'Impossible de charger l’index de recherche. Actualisez la page et réessayez.',
    clear: 'Effacer',
    stillNeedHelp: 'Toujours pas trouvé ?',
    stillNeedHelpText:
      'Dites-nous ce que vous essayiez de faire — ouvrez une issue ou lancez une discussion sur GitHub et nous vous guiderons.',
    openIssue: 'Ouvrir une issue',
    askGithub: 'Demander sur GitHub Discussions',
    languageNotice:
      'Ce guide est actuellement disponible en anglais et en chinois simplifié. La navigation, les catégories et la recherche du centre d’aide sont localisées dans votre langue.',
    relatedDocs: 'Guides associés',
  },
  categories: {
    start: 'Premiers pas',
    writing: 'Écriture et éditeur',
    files: 'Fichiers, images et export',
    sync: 'Synchronisation et sauvegarde',
    automation: 'IA et automatisation',
    visual: 'Dessin et diagrammes',
  },
  tasks: {
    featureMap: 'Trop de fonctions — laquelle utiliser ?',
    publish: "Publier des brouillons sur 28+ plateformes ou installer des plugins",
    sync: 'Synchroniser mes notes avec mon téléphone et mes autres ordinateurs',
    export: 'Exporter en PDF, Word (.docx) ou HTML',
    draw: 'Dessiner des formes, des tableaux blancs ou des cartes mentales',
    ai: 'Utiliser l’IA pour réécrire ou organiser mes notes',
    shortcuts: 'Trouver ou modifier un raccourci clavier',
    snippets: 'Automatiser mes notes avec des extraits ou des scripts',
    images: 'Insérer des images et configurer l’hébergement d’images',
  },
  docs: {
    'getting-started': {
      title: 'Premiers pas',
      lead: 'Installer, ouvrir un dossier, bascule d’onglets MRU, les quatre modes d’affichage et mises à jour en un clic — la visite en trois minutes.',
    },
    'feature-map': {
      title: 'Carte des fonctions : quel guide choisir ?',
      lead: 'Submergé par les fonctions de SoloMD ? Partez de la tâche à accomplir et allez directement au bon guide.',
    },
    linux: {
      title: 'Prérequis Linux',
      lead: 'Mon Linux peut-il lancer SoloMD, et quel paquet (.deb, .rpm, .AppImage) télécharger ? Organigramme et tableau des distributions.',
    },
    editor: {
      title: 'L’éditeur',
      lead: 'Rendu en direct, Ctrl+A en deux temps et blocs de code indentés dans les listes, clic exact dans les cellules et collage Excel, numérotation auto des titres, maths, tableaux blancs et dessin.',
    },
    'markdown-syntax': {
      title: 'Référence de syntaxe Markdown',
      lead: 'Titres numérotés automatiquement, ==surlignage==, indice/exposant, listes, blocs de code, tableaux, maths KaTeX/LaTeX, Mermaid, encadrés, WikiLinks et tableaux blancs.',
    },
    shortcuts: {
      title: 'Raccourcis clavier',
      lead: 'Tous les 60+ raccourcis, le préréglage Typora / Word (Ctrl+B pour gras), bascule MRU, conversion de ponctuation et astuces souris.',
    },
    settings: {
      title: 'Référence des réglages',
      lead: 'Recherche des réglages, première ligne comme titre d’onglet, vérification du fichier avant enregistrement, garde lecture seule, conversion de ponctuation, thèmes personnalisés et DevTools.',
    },
    workspace: {
      title: 'Espace de travail et organisation',
      lead: 'Arborescence triable, plan, recherche plein texte, #étiquettes, [[rétroliens]], tableau de propriétés Bases, notes quotidiennes, boîte de réception et coffres iOS/Android.',
    },
    images: {
      title: 'Images, dimensionnement et hébergement',
      lead: 'Où vont les captures collées (_assets, par note, modèles Typora), largeurs prédéfinies, redimensionnement par clic droit et dépôt PicGo / S3 / GitHub.',
    },
    export: {
      title: 'Export et copie',
      lead: 'PDF vectoriel (avec sommaire et numéros de page), DOCX natif, HTML autonome, PNG, Copier comme Word, copie HTML riche et collage Excel/Word.',
    },
    sync: {
      title: 'Synchronisation, historique et sauvegarde cloud chiffrée',
      lead: 'Trois modes E2EE de lecteur cloud personnel (WebDAV, dossier de coffre chiffré local, OpenAPI cloud direct), sync GitHub et instantanés Git locaux.',
    },
    icloud: {
      title: 'Synchroniser avec iCloud',
      lead: 'Sans compte ni plugin — placez le dossier de notes dans iCloud Drive. Étapes Mac / iPhone / iPad et remarques sur les conflits.',
    },
    ai: {
      title: 'Fonctions IA',
      lead: '14+ fournisseurs BYOK ou Ollama local ; panneau agent, recettes planifiées, réécriture IA et recherche sémantique RAG.',
    },
    mcp: {
      title: 'Serveur MCP',
      lead: 'Pilotez vos notes depuis Claude Desktop, Claude Code, Codex CLI ou Cursor — lire, rechercher et écrire depuis tout client MCP.',
    },
    cli: {
      title: 'Outil en ligne de commande',
      lead: 'solomd : open, new, list, search, cat — manipulez du Markdown dans votre shell et vos pipelines.',
    },
    'snippets-scripts': {
      title: 'Extraits et extraits de script',
      lead: 'Insérez des extraits de texte réutilisables avec variables, ou exécutez des scripts JavaScript avec API d’éditeur, de dialogue, de progression et de fenêtre personnalisée.',
    },
    'plugins-publish': {
      title: "Plugins et publication sur 28+ plateformes",
      lead: "Installez des plugins et AI Skills à la demande et envoyez vos brouillons vers 28+ plateformes (X, Reddit, Substack, Medium, Dev.to, Ghost) avec guidage de connexion et journaux anonymisés.",
      keywords: "plugins marketplace skills publier publish unzoo x reddit substack medium",
    },
    'drawing-diagrams': {
      title: 'Dessin, tableaux blancs et cartes mentales',
      lead: 'Dessinez avec le canevas main levée et formes, créez des tableaux blancs tldraw, modifiez visuellement les cartes Markmap et affichez des diagrammes Mermaid ou PlantUML.',
    },
  },
};

export default fr;
