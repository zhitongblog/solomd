import type { DocsLocaleMessages } from '../docs';

const pt: DocsLocaleMessages = {
  meta: {
    title: 'Central de ajuda do SoloMD — Guias, tutoriais e busca em texto completo',
    description:
      'Encontre seu caminho no SoloMD por tarefa e categoria: primeiros passos, truques do editor, sincronização e backup, IA, desenho, snippets, exportação, atalhos e mais — com busca em texto completo.',
  },
  ui: {
    navDocs: 'Docs',
    home: 'Início',
    heroKicker: 'Central de ajuda do SoloMD',
    heroTitle: 'Encontre o guia para o que você quer fazer',
    heroLead:
      'O SoloMD tem muitos recursos — você não precisa aprender tudo de uma vez. Escolha uma tarefa abaixo, navegue por categoria ou pesquise em todos os guias.',
    searchPlaceholder: 'Pesquisar guias, recursos, atalhos, erros…',
    searchButton: 'Pesquisar',
    searchLabel: 'Pesquisar na central de ajuda',
    searchTitle: 'Pesquisar na central de ajuda',
    searchLead:
      'Pesquise em todos os guias do SoloMD por recurso, tarefa, atalho, configuração ou mensagem de erro.',
    searchHint: 'Digite palavras-chave para pesquisar títulos, subtítulos e texto completo.',
    searchDocs: 'Pesquisar docs',
    allCategories: 'Todas',
    startHere: 'Novo no SoloMD? Comece aqui',
    startHereLead: 'Três leituras curtas para ficar produtivo rápido.',
    findTask: 'O que você quer fazer?',
    findTaskLead:
      'Pule a lista de recursos. Escolha o resultado desejado e vá direto ao guia.',
    allDocs: 'Todos os guias',
    readGuide: 'Ler guia',
    newBadge: 'Novo',
    updatedBadge: 'Atualizado',
    onThisPage: 'Nesta página',
    prev: 'Anterior',
    next: 'Próximo',
    backToDocs: 'Voltar à central de ajuda',
    browseDocs: 'Explorar docs',
    browseMenu: 'Abrir menu de documentação',
    close: 'Fechar',
    filterCategory: 'Filtrar por categoria',
    resultsFor: 'Resultados para',
    resultsCount: '{n} guias encontrados',
    noResults: 'Nenhum guia correspondente',
    noResultsHint: 'Tente outra palavra-chave ou navegue pelas categorias.',
    searchEmpty: 'Pesquisar em todos os guias do SoloMD',
    searchEmptyHint:
      'Digite um nome de recurso, uma tarefa como “sincronizar com o celular”, um atalho ou uma mensagem de erro. Os resultados aparecem enquanto você digita.',
    searchLoading: 'Pesquisando em todos os guias…',
    searchError:
      'Não foi possível carregar o índice de pesquisa. Atualize a página e tente novamente.',
    clear: 'Limpar',
    stillNeedHelp: 'Ainda não encontrou?',
    stillNeedHelpText:
      'Conte o que você estava tentando fazer — abra uma issue ou inicie uma discussão no GitHub e vamos orientar você.',
    openIssue: 'Abrir uma issue',
    askGithub: 'Perguntar no GitHub Discussions',
    languageNotice:
      'Este guia está disponível atualmente em inglês e chinês simplificado. A navegação, as categorias e a pesquisa da central de ajuda estão localizadas no seu idioma.',
    relatedDocs: 'Guias relacionados',
  },
  categories: {
    start: 'Primeiros passos',
    writing: 'Escrita e editor',
    files: 'Arquivos, imagens e exportação',
    sync: 'Sincronização e backup',
    automation: 'IA e automação',
    visual: 'Desenho e diagramas',
  },
  tasks: {
    featureMap: 'Recursos demais — qual devo usar?',
    publish: "Publicar rascunhos em 28+ plataformas ou instalar plugins",
    sync: 'Sincronizar minhas notas com o celular e outros computadores',
    export: 'Exportar para PDF, Word (.docx) ou HTML',
    draw: 'Desenhar formas, lousas ou mapas mentais',
    ai: 'Usar IA para reescrever ou organizar minhas notas',
    shortcuts: 'Encontrar ou alterar um atalho de teclado',
    snippets: 'Automatizar notas com snippets ou scripts',
    images: 'Inserir imagens e configurar hospedagem de imagens',
  },
  docs: {
    'getting-started': {
      title: 'Primeiros passos',
      lead: 'Instale, abra uma pasta, alterne abas por MRU, conheça os quatro modos de visualização e atualize com um clique — o tour de três minutos.',
    },
    'feature-map': {
      title: 'Mapa de recursos: qual guia eu preciso?',
      lead: 'Sobrecarregado com os recursos do SoloMD? Comece pela tarefa que deseja fazer e vá direto ao guia certo.',
    },
    linux: {
      title: 'Requisitos do Linux',
      lead: 'O SoloMD roda no meu Linux e qual pacote (.deb, .rpm, .AppImage) baixar? Fluxograma e tabela de distribuições.',
    },
    editor: {
      title: 'O editor',
      lead: 'Renderização ao vivo, Ctrl+A em duas etapas e blocos de código indentados em listas, clique exato em células e colagem do Excel, numeração automática de títulos, matemática, lousas e desenho.',
    },
    'markdown-syntax': {
      title: 'Referência de sintaxe Markdown',
      lead: 'Títulos com numeração automática, ==destaques==, sub/sobrescrito, listas, blocos de código, tabelas, matemática KaTeX/LaTeX, Mermaid, callouts, WikiLinks e lousas.',
    },
    shortcuts: {
      title: 'Atalhos de teclado',
      lead: 'Todos os 60+ atalhos, o preset Typora / Word (Ctrl+B para negrito), troca MRU de abas, conversão de pontuação e dicas de mouse.',
    },
    settings: {
      title: 'Referência de configurações',
      lead: 'Busca de configurações, primeira linha como título da aba, verificação do arquivo ao salvar, proteção somente leitura, conversão de pontuação, temas personalizados e DevTools.',
    },
    workspace: {
      title: 'Espaço de trabalho e organização',
      lead: 'Árvore de arquivos reordenável, estrutura, busca em texto completo, #tags, [[backlinks]], tabela de propriedades Bases, notas diárias, caixa de entrada e cofres iOS/Android.',
    },
    images: {
      title: 'Imagens, tamanho e hospedagem',
      lead: 'Onde ficam as capturas coladas (_assets, por nota, modelos Typora), larguras predefinidas, redimensionamento com botão direito e envio para PicGo / S3 / GitHub.',
    },
    export: {
      title: 'Exportar e copiar',
      lead: 'PDF vetorial (com sumário e números de página), DOCX nativo, HTML independente, PNG, Copiar como Word, cópia HTML rica e colagem do Excel/Word.',
    },
    sync: {
      title: 'Sincronização, histórico e backup criptografado na nuvem',
      lead: 'Três modos E2EE de nuvem pessoal (WebDAV, pasta de cofre criptografado local, OpenAPI de nuvem direta), sincronização com GitHub e snapshots Git locais.',
    },
    icloud: {
      title: 'Sincronizar com iCloud',
      lead: 'Sem conta e sem plugin — coloque a pasta de notas no iCloud Drive. Passos para Mac / iPhone / iPad e avisos de conflito.',
    },
    ai: {
      title: 'Recursos de IA',
      lead: 'Mais de 14 provedores BYOK ou Ollama local; painel de agente, receitas agendadas, reescrita com IA e busca semântica RAG.',
    },
    mcp: {
      title: 'Servidor MCP',
      lead: 'Controle suas notas no Claude Desktop, Claude Code, Codex CLI ou Cursor — leia, pesquise e escreva em qualquer cliente MCP.',
    },
    cli: {
      title: 'Ferramenta de linha de comando',
      lead: 'solomd: open, new, list, search, cat — manipule Markdown no shell e em pipelines.',
    },
    'snippets-scripts': {
      title: 'Snippets e snippets de script',
      lead: 'Insira snippets de texto reutilizáveis com variáveis ou execute scripts JavaScript com APIs de editor, diálogos, progresso e janelas personalizadas.',
    },
    'plugins-publish': {
      title: "Plugins e publicação em 28+ plataformas",
      lead: "Instale plugins e AI Skills sob demanda e envie rascunhos para 28+ plataformas (X, Reddit, Substack, Medium, Dev.to, Ghost) com guia de login ao vivo e logs anonimizados.",
      keywords: "plugins marketplace skills publicar publish unzoo x reddit substack medium",
    },
    'drawing-diagrams': {
      title: 'Desenho, lousas e mapas mentais',
      lead: 'Desenhe com a tela livre e de formas, crie lousas tldraw, edite mapas mentais Markmap visualmente e renderize diagramas Mermaid ou PlantUML.',
    },
  },
};

export default pt;
