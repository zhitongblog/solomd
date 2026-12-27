import type { DocsLocaleMessages } from '../docs';

const es: DocsLocaleMessages = {
  meta: {
    title: 'Centro de ayuda de SoloMD — Guías, tutoriales y búsqueda de texto completo',
    description:
      'Encuentra tu camino en SoloMD por tarea y categoría: primeros pasos, trucos del editor, sincronización y copia de seguridad, IA, dibujo, fragmentos, exportación, atajos y más — con búsqueda de texto completo.',
  },
  ui: {
    navDocs: 'Docs',
    home: 'Inicio',
    heroKicker: 'Centro de ayuda de SoloMD',
    heroTitle: 'Encuentra la guía para lo que quieres hacer',
    heroLead:
      'SoloMD tiene muchas funciones: no necesitas aprenderlas todas de golpe. Elige una tarea abajo, explora por categoría o busca en todas las guías.',
    searchPlaceholder: 'Buscar guías, funciones, atajos, errores…',
    searchButton: 'Buscar',
    searchLabel: 'Buscar en el centro de ayuda',
    searchTitle: 'Buscar en el centro de ayuda',
    searchLead:
      'Busca en todas las guías de SoloMD por función, tarea, atajo, ajuste o mensaje de error.',
    searchHint: 'Escribe palabras clave para buscar en títulos, encabezados y texto completo.',
    searchDocs: 'Buscar en documentos',
    allCategories: 'Todas',
    startHere: '¿Nuevo en SoloMD? Empieza aquí',
    startHereLead: 'Tres lecturas breves para ser productivo rápido.',
    findTask: '¿Qué quieres hacer?',
    findTaskLead:
      'No hace falta estudiar la lista de funciones. Elige el resultado que quieres y ve directo a la guía.',
    allDocs: 'Todas las guías',
    readGuide: 'Leer guía',
    newBadge: 'Nuevo',
    updatedBadge: 'Actualizado',
    onThisPage: 'En esta página',
    prev: 'Anterior',
    next: 'Siguiente',
    backToDocs: 'Volver al centro de ayuda',
    browseDocs: 'Explorar documentos',
    browseMenu: 'Abrir menú de documentación',
    close: 'Cerrar',
    filterCategory: 'Filtrar por categoría',
    resultsFor: 'Resultados para',
    resultsCount: '{n} guías encontradas',
    noResults: 'No hay guías coincidentes',
    noResultsHint: 'Prueba con otra palabra clave o explora las categorías.',
    searchEmpty: 'Busca en todas las guías de SoloMD',
    searchEmptyHint:
      'Escribe una función, una tarea como «sincronizar con el móvil», un atajo o un mensaje de error. Los resultados aparecen mientras escribes.',
    searchLoading: 'Buscando en todas las guías…',
    searchError:
      'No se pudo cargar el índice de búsqueda. Actualiza la página e inténtalo de nuevo.',
    clear: 'Borrar',
    stillNeedHelp: '¿Aún no encuentras lo que buscas?',
    stillNeedHelpText:
      'Cuéntanos qué intentabas hacer: abre un issue o inicia una discusión en GitHub y te orientaremos.',
    openIssue: 'Abrir un issue',
    askGithub: 'Preguntar en GitHub Discussions',
    languageNotice:
      'Esta guía está disponible actualmente en inglés y chino simplificado. La navegación, las categorías y la búsqueda del centro de ayuda están localizadas en tu idioma.',
    relatedDocs: 'Guías relacionadas',
  },
  categories: {
    start: 'Primeros pasos',
    writing: 'Escritura y editor',
    files: 'Archivos, imágenes y exportación',
    sync: 'Sincronización y copia de seguridad',
    automation: 'IA y automatización',
    visual: 'Dibujo y diagramas',
  },
  tasks: {
    featureMap: 'Demasiadas funciones: ¿cuál uso?',
    publish: "Publicar borradores en 28+ plataformas o instalar complementos",
    sync: 'Sincronizar mis notas con el móvil y otros ordenadores',
    export: 'Exportar a PDF, Word (.docx) o HTML',
    draw: 'Dibujar formas, pizarras o mapas mentales',
    ai: 'Usar IA para reescribir u organizar mis notas',
    shortcuts: 'Buscar o cambiar un atajo de teclado',
    snippets: 'Automatizar notas con fragmentos o scripts',
    images: 'Insertar imágenes y configurar alojamiento de imágenes',
  },
  docs: {
    'getting-started': {
      title: 'Primeros pasos',
      lead: 'Instala, abre una carpeta, cambia de pestaña por MRU, usa los cuatro modos de vista y actualiza con un clic: el recorrido de tres minutos.',
    },
    'feature-map': {
      title: 'Mapa de funciones: ¿qué guía necesito?',
      lead: '¿Abrumado por las funciones de SoloMD? Empieza por la tarea que quieres hacer y salta directo a la guía adecuada.',
    },
    linux: {
      title: 'Requisitos de Linux',
      lead: '¿Funciona SoloMD en mi Linux y qué paquete (.deb, .rpm, .AppImage) descargo? Diagrama de flujo y tabla de distribuciones.',
    },
    editor: {
      title: 'El editor',
      lead: 'Renderizado en vivo, Ctrl+A en dos fases y bloques de código indentados en listas, clic exacto en celdas y pegado de Excel, numeración automática de títulos, matemáticas, pizarras y dibujo.',
    },
    'markdown-syntax': {
      title: 'Referencia de sintaxis Markdown',
      lead: 'Encabezados con numeración automática, ==resaltados==, sub/superíndices, listas, bloques de código, tablas, matemáticas KaTeX/LaTeX, Mermaid, avisos, WikiLinks y pizarras.',
    },
    shortcuts: {
      title: 'Atajos de teclado',
      lead: 'Más de 60 atajos, el preajuste Typora / Word (Ctrl+B en negrita), cambio MRU de pestañas, conversión de puntuación y trucos del ratón.',
    },
    settings: {
      title: 'Referencia de ajustes',
      lead: 'Búsqueda de ajustes, primera línea como título de pestaña, comprobación del archivo al guardar, protección de solo lectura, conversión de puntuación, temas personalizados y DevTools.',
    },
    workspace: {
      title: 'Espacio de trabajo y organización',
      lead: 'Árbol de archivos reordenable, esquema, búsqueda de texto completo, #etiquetas, [[enlaces entrantes]], tabla de propiedades Bases, notas diarias, bandeja de entrada y bóvedas iOS/Android.',
    },
    images: {
      title: 'Imágenes, tamaño y alojamiento',
      lead: 'Dónde van las capturas pegadas (_assets, por nota, plantillas Typora), anchos predefinidos, escalado con clic derecho y subida a PicGo / S3 / GitHub.',
    },
    export: {
      title: 'Exportar y copiar',
      lead: 'PDF vectorial (con índice y números de página), DOCX nativo, HTML independiente, PNG, Copiar como Word, copia HTML enriquecida y pegado desde Excel/Word.',
    },
    sync: {
      title: 'Sincronización, historial y copia cifrada en la nube',
      lead: 'Tres modos E2EE de nube personal (WebDAV, carpeta de bóveda cifrada local, OpenAPI de nube directa), sincronización con GitHub e instantáneas Git locales.',
    },
    icloud: {
      title: 'Sincronizar con iCloud',
      lead: 'Sin cuenta ni complementos: pon la carpeta de notas en iCloud Drive. Pasos para Mac / iPhone / iPad y avisos de conflictos.',
    },
    ai: {
      title: 'Funciones de IA',
      lead: 'Más de 14 proveedores BYOK u Ollama local; panel de agente, recetas programadas, reescritura con IA y búsqueda semántica RAG.',
    },
    mcp: {
      title: 'Servidor MCP',
      lead: 'Controla tus notas desde Claude Desktop, Claude Code, Codex CLI o Cursor: lee, busca y escribe desde cualquier cliente MCP.',
    },
    cli: {
      title: 'Herramienta de línea de comandos',
      lead: 'solomd: open, new, list, search, cat — maneja Markdown en tu shell y canalizaciones.',
    },
    'snippets-scripts': {
      title: 'Fragmentos y fragmentos de script',
      lead: 'Inserta fragmentos de texto reutilizables con variables o ejecuta scripts JavaScript con API de editor, diálogos, progreso y ventanas personalizadas.',
    },
    'plugins-publish': {
      title: "Plugins y publicación en 28+ plataformas",
      lead: "Instala plugins y AI Skills bajo demanda y envía borradores a 28+ plataformas (X, Reddit, Substack, Medium, Dev.to, Ghost) con guía de inicio de sesión y registros anonimizados.",
      keywords: "plugins tienda skills publicar publish unzoo x reddit substack medium",
    },
    'drawing-diagrams': {
      title: 'Dibujo, pizarras y mapas mentales',
      lead: 'Dibuja con el lienzo libre y de formas, crea pizarras tldraw, edita mapas mentales Markmap visualmente y renderiza diagramas Mermaid o PlantUML.',
    },
  },
};

export default es;
