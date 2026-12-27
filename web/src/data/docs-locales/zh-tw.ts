import type { DocsLocaleMessages } from '../docs';

const zhTw: DocsLocaleMessages = {
  "meta": {
    "title": "SoloMD 說明中心 — 使用指南、教學與全文檢索",
    "description": "按任務與分類尋找 SoloMD 使用說明：快速上手、編輯器技巧、同步與備份、AI、繪圖、外掛發布、匯出與快捷鍵，支援全文檢索。"
  },
  "ui": {
    "navDocs": "使用文件",
    "home": "首頁",
    "heroKicker": "SoloMD 說明中心",
    "heroTitle": "依你想做的事，直接找到對應指南",
    "heroLead": "SoloMD 功能豐富，但不必一次全部學會。從下方任務開始，或按分類瀏覽、搜尋全部文件。",
    "searchPlaceholder": "搜尋功能、操作步驟、快捷鍵、錯誤訊息…",
    "searchButton": "搜尋",
    "searchLabel": "搜尋說明中心",
    "searchTitle": "搜尋說明文件",
    "searchLead": "依功能名稱、使用情境、快捷鍵或設定項目，檢索全部 SoloMD 文件。",
    "searchHint": "輸入關鍵字即可同時搜尋標題、小標題與內文。",
    "searchDocs": "搜尋文件",
    "allCategories": "全部",
    "startHere": "第一次使用 SoloMD？從這裡開始",
    "startHereLead": "先看這三篇，三分鐘就能上手。",
    "findTask": "你想做什麼？",
    "findTaskLead": "不必研究功能清單，直接選你想完成的事，跳到對應指南。",
    "allDocs": "全部文件",
    "readGuide": "查看指南",
    "newBadge": "新增",
    "updatedBadge": "已更新",
    "onThisPage": "本頁目錄",
    "prev": "上一篇",
    "next": "下一篇",
    "backToDocs": "返回說明中心",
    "browseDocs": "瀏覽文件",
    "browseMenu": "開啟文件目錄",
    "close": "關閉",
    "filterCategory": "依分類篩選",
    "resultsFor": "搜尋結果：",
    "resultsCount": "找到 {n} 篇文件",
    "noResults": "找不到符合的文件",
    "noResultsHint": "換個關鍵字試試，或改由下方分類瀏覽。",
    "searchEmpty": "搜尋全部說明文件",
    "searchEmptyHint": "輸入功能名稱、任務（如「同步到手機」）、快捷鍵或錯誤訊息。",
    "searchLoading": "正在檢索全部文件…",
    "searchError": "搜尋索引載入失敗，請重新整理後再試。",
    "clear": "清除",
    "stillNeedHelp": "還是找不到需要的答案？",
    "stillNeedHelpText": "告訴我們你想完成什麼——在 GitHub 提出 Issue 或發起討論，我們會盡快協助你。",
    "openIssue": "提交 Issue",
    "askGithub": "到 GitHub Discussions 提問",
    "languageNotice": "本說明中心導覽、分類與搜尋已繁體中文化；正文提供完整中文說明。",
    "relatedDocs": "相關文件"
  },
  "categories": {
    "start": "新手入門",
    "writing": "寫作與編輯器",
    "files": "檔案、圖片與匯出",
    "sync": "同步與備份",
    "automation": "AI、外掛與自動化",
    "visual": "繪圖與心智圖"
  },
  "tasks": {
    "featureMap": "功能太多不知道用哪個，幫我選",
    "publish": "一鍵發布草稿到 28+ 部落格與社群平台，或安裝外掛",
    "sync": "把筆記同步到手機和其他電腦",
    "export": "匯出 PDF、Word (.docx) 或 HTML",
    "draw": "手繪、白板或整篇心智圖",
    "ai": "用 AI 改寫或整理筆記",
    "shortcuts": "查詢或修改鍵盤快捷鍵",
    "snippets": "用文字片段或腳本自動處理筆記",
    "images": "插入圖片與設定圖床"
  },
  "docs": {
    "getting-started": {
      "title": "快速上手",
      "lead": "安裝、開啟資料夾、分頁切換、五大檢視模式（含整篇心智圖）與一鍵更新。"
    },
    "feature-map": {
      "title": "功能地圖：該看哪篇指南？",
      "lead": "依想完成的任務直接跳至對應文件，寫作、同步、AI、心智圖與外掛一目了然。"
    },
    "linux": {
      "title": "Linux 系統需求與安裝包",
      "lead": "快速判斷該下載 .deb、.rpm、AUR 還是 .AppImage。"
    },
    "editor": {
      "title": "編輯器詳解",
      "lead": "所見即所得、5 種模式、4 種捲軸樣式、標題與程式碼折疊、表格直點與公式隔離。"
    },
    "markdown-syntax": {
      "title": "Markdown 語法參考",
      "lead": "標題自動編號、高亮、上下標、表格、KaTeX 公式、Mermaid、提示塊與雙向連結。"
    },
    "shortcuts": {
      "title": "鍵盤快捷鍵大全",
      "lead": "60+ 快捷鍵速查、Typora / Word 寫作預設與滑鼠操作技巧。"
    },
    "settings": {
      "title": "設定參考",
      "lead": "設定搜尋、35 種語言、捲軸樣式、自訂 CSS 主題、標點轉換與一鍵更新。"
    },
    "workspace": {
      "title": "工作區與組織",
      "lead": "檔案樹自訂排序、大綱、全域任務心智圖、#標籤、反向連結、Bases 與 .mdz。"
    },
    "images": {
      "title": "圖片、縮放與圖床",
      "lead": "截圖儲存路徑、預設寬度、右鍵縮放與 PicGo / S3 / GitHub 圖床。"
    },
    "export": {
      "title": "匯出與複製",
      "lead": "向量 PDF、原生 Word (.docx)、單檔 HTML、長圖、MDZip 與複製為 Word。"
    },
    "sync": {
      "title": "同步、歷史與加密備份",
      "lead": "WebDAV 端對端加密、個人雲端加密保險庫、按資料夾 Git 同步與快照回溯。"
    },
    "icloud": {
      "title": "使用 iCloud 同步",
      "lead": "免帳號、免外掛：將筆記資料夾放進 iCloud 雲碟即可跨 Apple 裝置同步。"
    },
    "ai": {
      "title": "AI 功能",
      "lead": "20+ BYOK 雲端模型或本地 Ollama、智能體面板、AI 改寫與 RAG 語意搜尋。"
    },
    "mcp": {
      "title": "MCP 伺服器",
      "lead": "讓 Claude Desktop、Claude Code、Codex 或 Cursor 直接讀寫你的筆記庫。"
    },
    "cli": {
      "title": "命令列工具",
      "lead": "solomd：open / new / list / search / cat —— 在終端機處理 Markdown。"
    },
    "snippets-scripts": {
      "title": "片段與腳本片段",
      "lead": "含變數的文字模板與支援編輯器 API 的 JavaScript 自動化腳本。"
    },
    "plugins-publish": {
      "title": "外掛市場與 28+ 平台一鍵發布",
      "lead": "按需安裝外掛與 AI Skills，一鍵推送草稿至 28+ 國內外平台，附即時登入引導與去敏診斷日誌。"
    },
    "drawing-diagrams": {
      "title": "繪圖、白板與心智圖",
      "lead": "整篇筆記心智圖、全域任務心智圖、tldraw / Excalidraw 白板與 Mermaid / PlantUML。"
    }
  }
};

export default zhTw;
