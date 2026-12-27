import type { DocsLocaleMessages } from '../docs';

const ja: DocsLocaleMessages = {
  meta: {
    title: 'SoloMD ヘルプセンター — ガイド、チュートリアル、全文検索',
    description:
      'タスクやカテゴリから SoloMD の使い方を見つけましょう：はじめに、エディターのコツ、同期とバックアップ、AI、作図、スニペット、書き出し、ショートカットなど。全文検索に対応。',
  },
  ui: {
    navDocs: 'ドキュメント',
    home: 'ホーム',
    heroKicker: 'SoloMD ヘルプセンター',
    heroTitle: 'やりたいことからガイドを探す',
    heroLead:
      'SoloMD には多くの機能がありますが、一度にすべて覚える必要はありません。下のタスクを選ぶか、カテゴリから探すか、全ガイドを検索してください。',
    searchPlaceholder: 'ガイド、機能、ショートカット、エラーを検索…',
    searchButton: '検索',
    searchLabel: 'ヘルプセンターを検索',
    searchTitle: 'ヘルプセンターを検索',
    searchLead:
      '機能名、タスク、ショートカット、設定名、エラーメッセージで全ガイドを検索できます。',
    searchHint: 'キーワードを入力すると、タイトル・見出し・本文を横断検索します。',
    searchDocs: 'ドキュメントを検索',
    allCategories: 'すべて',
    startHere: 'SoloMD をはじめて使う方へ',
    startHereLead: 'まずはこの 3 本で、すぐに使いこなせます。',
    findTask: '何をしたいですか？',
    findTaskLead:
      '機能一覧を読み込まなくても大丈夫。やりたいことを選んで、該当するガイドへ進みましょう。',
    allDocs: 'すべてのガイド',
    readGuide: 'ガイドを読む',
    newBadge: '新着',
    updatedBadge: '更新',
    onThisPage: 'このページの内容',
    prev: '前へ',
    next: '次へ',
    backToDocs: 'ヘルプセンターに戻る',
    browseDocs: 'ドキュメントを見る',
    browseMenu: 'ドキュメントメニューを開く',
    close: '閉じる',
    filterCategory: 'カテゴリで絞り込む',
    resultsFor: '検索結果：',
    resultsCount: '{n} 件のガイド',
    noResults: '一致するガイドが見つかりません',
    noResultsHint: '別のキーワードを試すか、カテゴリから探してください。',
    searchEmpty: 'すべてのガイドを検索',
    searchEmptyHint:
      '機能名、タスク（例：「スマホに同期」）、ショートカット、エラーメッセージを入力してください。入力しながら結果が表示されます。',
    searchLoading: 'すべてのガイドを検索中…',
    searchError:
      '検索インデックスを読み込めませんでした。ページを再読み込みして再試行してください。',
    clear: 'クリア',
    stillNeedHelp: 'まだ見つかりませんか？',
    stillNeedHelpText:
      'やりたいことを GitHub の Issue または Discussions で教えてください。適切な回答へ案内します。',
    openIssue: 'Issue を作成',
    askGithub: 'GitHub Discussions で質問',
    languageNotice:
      'このガイド本文は現在英語と簡体字中国語で提供されています。ヘルプセンターのナビゲーション、カテゴリ、検索はお使いの言語にローカライズされています。',
    relatedDocs: '関連ガイド',
  },
  categories: {
    start: 'はじめに',
    writing: '執筆とエディター',
    files: 'ファイル・画像・書き出し',
    sync: '同期とバックアップ',
    automation: 'AI と自動化',
    visual: '作図とダイアグラム',
  },
  tasks: {
    featureMap: '機能が多すぎて迷う — どれを使うべき？',
    publish: "28以上のブログ・SNSへ一括下書き投稿、またはプラグインを導入したい",
    sync: 'ノートをスマホや他の PC に同期したい',
    export: 'PDF・Word (.docx)・HTML に書き出したい',
    draw: '図形、ホワイトボード、マインドマップを描きたい',
    ai: 'AI でノートを書き換え・整理したい',
    shortcuts: 'キーボードショートカットを探したい・変更したい',
    snippets: 'スニペットやスクリプトでノートを自動化したい',
    images: '画像を挿入して画像ホスティングを設定したい',
  },
  docs: {
    'getting-started': {
      title: 'はじめに',
      lead: 'インストール、フォルダーを開く、タブ切替、4 つの表示モード、ワンクリック更新 — 3 分で全体像を把握。',
    },
    'feature-map': {
      title: '機能マップ：どのガイドを見るべき？',
      lead: '機能が多くて迷ったら、やりたいことから適切なガイドへ直接ジャンプ。',
    },
    linux: {
      title: 'Linux の動作要件',
      lead: '自分の Linux で動く？.deb / .rpm / .AppImage のどれをダウンロードする？フローチャートとディストリビューション対応表。',
    },
    editor: {
      title: 'エディター',
      lead: 'ライブレンダリング、コードブロックの 2 段階 Ctrl+A、表の直接クリックと Excel 貼り付け、見出し自動番号、数式、ホワイトボード、手描き。',
    },
    'markdown-syntax': {
      title: 'Markdown 構文リファレンス',
      lead: '見出し自動番号、==ハイライト==、上下付き文字、リスト、コードブロック、表、KaTeX/LaTeX、Mermaid、コールアウト、WikiLink、ホワイトボード。',
    },
    shortcuts: {
      title: 'キーボードショートカット',
      lead: '60 以上のショートカット、Typora / Word プリセット（Ctrl+B で太字）、MRU タブ切替、句読点変換、マウスのコツ。',
    },
    settings: {
      title: '設定リファレンス',
      lead: '設定検索、タブタイトルに先頭行を使用、保存時のファイル確認、読み取り専用ガード、句読点変換、カスタムテーマ、DevTools。',
    },
    workspace: {
      title: 'ワークスペースと整理',
      lead: '並べ替え可能なファイルツリー、アウトライン、全文検索、#タグ、[[バックリンク]]、Bases プロパティ表、デイリーノート、受信箱。',
    },
    images: {
      title: '画像、サイズ調整、画像ホスティング',
      lead: '貼り付けたスクリーンショットの保存先、既定の幅、右クリックでの拡大縮小、PicGo / S3 / GitHub へのアップロード。',
    },
    export: {
      title: '書き出しとコピー',
      lead: 'ベクター PDF（目次・ページ番号付き）、ネイティブ DOCX、単体 HTML、PNG、Word としてコピー、リッチ HTML コピー、Excel / Word 貼り付け。',
    },
    sync: {
      title: '同期、履歴、暗号化クラウドバックアップ',
      lead: '3 つの個人クラウド E2EE 同期（WebDAV、ローカル暗号化ボルト、クラウド OpenAPI 直接接続）、GitHub 同期、Git スナップショット。',
    },
    icloud: {
      title: 'iCloud で同期',
      lead: 'アカウントもプラグインも不要 — ノートフォルダーを iCloud Drive に置くだけ。Mac / iPhone / iPad の手順と競合の注意点。',
    },
    ai: {
      title: 'AI 機能',
      lead: '14 以上の BYOK プロバイダーまたはローカル Ollama。エージェントパネル、AI 書き換え、スケジュールレシピ、RAG セマンティック検索。',
    },
    mcp: {
      title: 'MCP サーバー',
      lead: 'Claude Desktop、Claude Code、Codex CLI、Cursor からノートを操作 — 任意の MCP クライアントで読み取り・検索・書き込み。',
    },
    cli: {
      title: 'コマンドラインツール',
      lead: 'solomd：open / new / list / search / cat — シェルやパイプラインで Markdown を扱う。',
    },
    'snippets-scripts': {
      title: 'スニペットとスクリプトスニペット',
      lead: '変数付きの定型文を挿入したり、JavaScript スクリプトでエディターやダイアログ、進捗表示、カスタムウィンドウ API を呼び出して自動化。',
    },
    'plugins-publish': {
      title: "プラグイン市場と28+プラットフォーム一括投稿",
      lead: "オンデマンドでプラグインや AI スキルを導入し、X・Reddit・Substack・Medium・WeChat 等 28+ プラットフォームへ下書きを自動送信。リアルタイムログイン案内とマスキング済み診断ログ付き。",
      keywords: "プラグイン マーケット スキル 投稿 公開 unzoo x twitter reddit substack medium",
    },
    'drawing-diagrams': {
      title: '作図、ホワイトボード、マインドマップ',
      lead: '手描きと図形のキャンバス、tldraw ホワイトボード、Markmap マインドマップエディター、Mermaid、PlantUML、図の書き出し。',
    },
  },
};

export default ja;
