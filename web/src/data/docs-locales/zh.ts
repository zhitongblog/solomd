import type { DocsLocaleMessages } from '../docs';

const zh: DocsLocaleMessages = {
  meta: {
    title: 'SoloMD 帮助中心 — 使用指南、教程与全文检索',
    description:
      '按任务和分类查找 SoloMD 使用帮助：快速上手、编辑器技巧、同步与备份、AI、绘图、脚本片段、导出与快捷键，支持全文检索。',
  },
  ui: {
    navDocs: '使用文档',
    home: '首页',
    heroKicker: 'SoloMD 帮助中心',
    heroTitle: '按你想做的事，直接找到对应指南',
    heroLead:
      'SoloMD 功能很多，但不用一次全学会。从下面的任务开始，或按分类浏览、搜索全部文档。',
    searchPlaceholder: '搜索功能、操作步骤、快捷键、报错…',
    searchButton: '搜索',
    searchLabel: '搜索帮助中心',
    searchTitle: '搜索帮助文档',
    searchLead: '按功能名称、使用场景、快捷键、设置项或报错信息，检索全部 SoloMD 文档。',
    searchHint: '输入关键词即可同时搜索标题、小标题与正文。',
    searchDocs: '搜索文档',
    allCategories: '全部',
    startHere: '第一次用 SoloMD？从这里开始',
    startHereLead: '先看这三篇，三分钟就能上手。',
    findTask: '你想做什么？',
    findTaskLead: '不用研究功能列表，直接选你想完成的事，跳到对应文档。',
    allDocs: '全部文档',
    readGuide: '查看文档',
    newBadge: '新增',
    updatedBadge: '已更新',
    onThisPage: '本页目录',
    prev: '上一篇',
    next: '下一篇',
    backToDocs: '返回帮助中心',
    browseDocs: '浏览文档',
    browseMenu: '打开文档目录',
    close: '关闭',
    filterCategory: '按分类筛选',
    resultsFor: '搜索结果：',
    resultsCount: '找到 {n} 篇文档',
    noResults: '没有找到匹配的文档',
    noResultsHint: '换个关键词试试，或者按分类浏览。',
    searchEmpty: '搜索全部帮助文档',
    searchEmptyHint:
      '输入功能名、任务（例如“同步到手机”）、快捷键或报错信息，边输入边出结果。',
    searchLoading: '正在检索全部文档…',
    searchError: '搜索索引加载失败，请刷新页面后重试。',
    clear: '清除',
    stillNeedHelp: '还是找不到你需要的？',
    stillNeedHelpText:
      '告诉我们你正在做什么——在 GitHub 提交 issue 或发起讨论，我们会帮你找到答案。',
    openIssue: '提交 issue',
    askGithub: '到 GitHub Discussions 提问',
    languageNotice:
      '当前文档正文提供英文与简体中文版本；帮助中心的导航、分类与搜索已按你的语言本地化。',
    relatedDocs: '相关文档',
  },
  categories: {
    start: '新手入门',
    writing: '写作与编辑器',
    files: '文件、图片与导出',
    sync: '同步与备份',
    automation: 'AI 与自动化',
    visual: '绘图与图表',
  },
  tasks: {
    featureMap: '功能太多不知道用哪个，帮我选',
    publish: '一键发布到 28+ 博客/社媒平台或安装插件',
    sync: '把笔记同步到手机和其他电脑',
    export: '导出 PDF、Word (.docx) 或 HTML',
    draw: '手绘、白板或思维导图',
    ai: '用 AI 改写或整理笔记',
    shortcuts: '查找或修改键盘快捷键',
    snippets: '用片段或脚本自动处理笔记',
    images: '插入图片和配置图床',
  },
  docs: {
    'getting-started': {
      title: '快速上手',
      lead: '安装、打开文件夹、标签页切换、五大视图模式（含整篇脑图）与一键升级 —— 三分钟全面掌握。',
      keywords: '安装 下载 初次使用 新手 打开文件夹 视图 模式 脑图 升级',
    },
    'feature-map': {
      title: '功能地图：不知道用哪个功能？',
      lead: '功能太多不知道从哪下手？按你想做的事直接跳到对应文档，写作、同步、AI、绘图与自动化一目了然。',
      keywords: '功能太多 功能地图 导航 选择 指南 总览 新手',
    },
    linux: {
      title: 'Linux 系统要求与安装包选择',
      lead: '我的 Linux 能装吗？该下 .deb、.rpm 还是 .AppImage？一张流程图 + 常见发行版对照表。',
      keywords: 'linux ubuntu debian fedora rpm appimage aur 麒麟 统信 深度',
    },
    editor: {
      title: '编辑器详解',
      lead: '实时所见即所得、标题与代码块折叠、文档缩略图、代码块两段式 Ctrl+A、表格点击直达与 Excel 粘贴、标题自动编号、公式、白板与手绘。',
      keywords: '编辑器 实时预览 所见即所得 折叠 内容折叠 缩略图 minimap 专注模式 打字机 表格 excel 公式 白板 excalidraw 手绘 标点转换',
    },
    'markdown-syntax': {
      title: 'Markdown 语法参考',
      lead: '标题自动编号、==高亮==、上下标、列表、代码块、表格、KaTeX/LaTeX 公式、Mermaid、提示块、Wiki 链接、思维导图与白板。',
      keywords: 'markdown 语法 高亮 上下标 列表 代码块 表格 katex latex mermaid plantuml markmap 提示块 脚注',
    },
    shortcuts: {
      title: '键盘快捷键大全',
      lead: '全部 60+ 项快捷键速查、Typora / Word 写作预设（Ctrl+B 加粗）、最近使用标签切换、标点转换与鼠标技巧。',
      keywords: '快捷键 热键 改键 typora word 预设 标点转换 鼠标',
    },
    settings: {
      title: '设置参考',
      lead: '设置搜索与逐条跳转、首行作为标签页标题、保存前检查原文件是否存在、只读保护、标点自动转换、自定义主题与 CSS 调试。',
      keywords: '设置 选项 搜索 标点 自动转换 主题 css vim 开发者工具',
    },
    workspace: {
      title: '工作区与组织',
      lead: '文件树自定义拖拽排序、大纲跳转、统一搜索、任务与全局任务思维导图、#标签、[[反向链接]]、Bases、MDZip (.mdz)、日记与移动端工作区。',
      keywords: '工作区 文件树 大纲 搜索 语义搜索 任务 全局任务 思维导图 标签 反向链接 知识图谱 日记 收集箱 属性 bases mdz mdzip',
    },
    images: {
      title: '图片、缩放与图床',
      lead: '粘贴截图存到哪里（_assets / 独立目录 / Typora 模板）、默认宽度预设与右键缩放、PicGo / S3 / GitHub 图床。',
      keywords: '图片 截图 粘贴 缩放 宽度 附件 图床 picgo s3 github 上传',
    },
    export: {
      title: '导出与复制',
      lead: '矢量 PDF（带目录页码）、原生 Word (.docx)、独立 HTML、长图、MDZip (.mdz)、TextBundle、复制为 Word、公众号富文本复制与 Excel/Word 互转。',
      keywords: '导出 pdf word docx html 长图 mdz mdzip textpack 公众号 复制 富文本 pandoc 打印 epub',
    },
    sync: {
      title: '同步、历史与个人网盘加密备份',
      lead: 'WebDAV 与百度网盘服务端 MOVE 重命名、本地加密保险库、网盘 OpenAPI、按文件夹配置 Git 同步目标、分片同步 v2 与 Git 快照回滚。',
      keywords: '同步 备份 坚果云 webdav move 重命名 百度网盘 阿里云盘 夸克 onedrive github 按文件夹 git 加密 端到端 历史 快照 401',
    },
    icloud: {
      title: '用 iCloud 同步（Mac + iPhone/iPad）',
      lead: '不用注册、不用插件：把笔记文件夹放进 iCloud 云盘即可跨苹果设备同步。',
      keywords: 'icloud 苹果 mac iphone ipad 同步 云盘',
    },
    ai: {
      title: 'AI 功能',
      lead: 'BYOK 接入 14+ 家云端模型或本地 Ollama；智能体面板、AI 改写、定时配方、RAG 语义搜索。',
      keywords: 'ai 大模型 ollama openai claude deepseek 改写 智能体 配方 rag 语义搜索',
    },
    mcp: {
      title: 'MCP 服务',
      lead: '让 Claude Desktop / Claude Code / Codex CLI / Cursor 等 AI 客户端直接读写你的笔记仓库。',
      keywords: 'mcp model context protocol claude cursor codex 服务器 工具',
    },
    cli: {
      title: '命令行工具',
      lead: 'solomd：open / new / list / search / cat —— 在终端与脚本里管道处理 Markdown。',
      keywords: 'cli 命令行 终端 shell solomd open cat search 管道',
    },
    'snippets-scripts': {
      title: '片段与脚本片段',
      lead: '插入带变量的可复用文本片段，或编写 JavaScript 脚本片段，调用编辑器、弹窗、进度条与自定义窗口 API 自动处理笔记。',
      keywords: '片段 代码片段 脚本 javascript 自动化 api 命令 编辑器 弹窗 进度条 窗口',
    },
    'plugins-publish': {
      title: '插件市场与 28+ 平台一键发布',
      lead: '按需安装扩展插件与 AI Skills，一键将文章分发草稿至微信公众号、掘金、CSDN、博客园、X、Reddit、Substack 等 28+ 平台，支持实时登录引导与自动脱敏日志。',
      keywords: '插件市场 skills 发布 unzoo 微信公众号 掘金 csdn 博客园 知乎 小红书 x twitter reddit substack 草稿 日志 脱敏',
    },
    'drawing-diagrams': {
      title: '绘图、白板与思维导图',
      lead: '整篇笔记思维导图视图、全局任务思维导图、手绘与形状画布、tldraw 与 Excalidraw 白板、Markmap 图形编辑器及 Mermaid/PlantUML 图表。',
      keywords: '绘图 手绘 画布 白板 tldraw excalidraw markmap 思维导图 整篇笔记 全局任务 mermaid plantuml 图表',
    },
  },
};

export default zh;
