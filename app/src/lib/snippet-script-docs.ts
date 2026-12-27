/**
 * #888 — In-app API reference for script snippets (shown in the snippet editor).
 * Kept as plain text so it renders verbatim inside a <pre> block.
 */

export const SNIPPET_SCRIPT_EXAMPLE = `// 选中文本转大写；若脚本只返回字符串，会自动替换当前选区
async function main(api, ctx) {
  const text = await api.editor.getSelectedText();
  if (!text) {
    api.dialog.notify('请先选中一段文本', { type: 'warning' });
    return;
  }
  return text.toUpperCase();
}

// 直接编辑的写法（返回 undefined 即可）：
// async function main(api, ctx) {
//   const doc = await api.editor.getDocument();
//   await api.editor.replaceAll(doc.replace(/[ \\t]+$/gm, ''));
//   api.log('已清除行尾空白');
// }`;

export const SNIPPET_SCRIPT_API_DOCS_ZH = `运行方式
- 脚本内容为 JavaScript。可直接写顶层语句，或定义 function / async function main(api, ctx)。
- 支持 await（异步）与同步代码；main 返回字符串且脚本未直接修改文档时，返回值会自动替换当前选区。
- 注入名 api（别名 solomd）与 ctx 为保留参数，请勿用同名变量覆盖。

上下文 ctx（只读快照）
- ctx.version        SoloMD 版本号
- ctx.platform       平台：Windows / macOS / Linux / Android / iOS
- ctx.os             操作系统版本字符串
- ctx.fileName       当前笔记文件名（含扩展名）
- ctx.fileNameBase   当前笔记文件名（不含扩展名）
- ctx.title          当前笔记第一个一级标题
- ctx.prevFile       导航树前一个笔记文件名
- ctx.nextFile       导航树后一个笔记文件名
- ctx.deviceId       当前设备号（Device ID）
- ctx.path           当前笔记完整路径
- ctx.vaultName      当前笔记库（工作区）名称
- ctx.selection      执行脚本时的选中文本
- ctx.language       当前文件语言（如 markdown）

api.commands.run(id)  /  api.runCommand(id)
- 触发菜单原子命令（与菜单/快捷键相同的动作 ID），返回 Promise<true>。
- 常用原子命令大全：
  · 文件：file.new、file.open、file.openFolder、file.save、file.saveAll、file.closeTab、file.exportPdf、file.exportHtml、file.exportDocx
  · 编辑：edit.undo、edit.redo、edit.find、edit.replace、editor.selectLine、editor.selectWord、editor.duplicateLine、editor.deleteLine
  · 格式：fmt.bold、fmt.italic、fmt.strike、fmt.code、fmt.highlight、fmt.underline、fmt.link、fmt.codeBlock、fmt.quote、fmt.ul、fmt.ol、fmt.task
  · 标题：fmt.h1 ~ fmt.h6、heading.promote、heading.demote、heading.paragraph
  · 折叠：fold.toggle、fold.all、fold.none、fold.level1 ~ fold.level6、fold.codeBlocks、fold.unfoldCodeBlocks
  · 视图与面板：view.mode:edit、view.mode:preview、view.mode:split、view.toggleLiveEdit、view.toggleOutline、view.toggleSnippets、view.toggleFocusMode
  · 工具与 AI：editor.aiRewrite、cn.t2s、cn.s2t、proofread.cjk、clean.stripMarkdown、theme.set:dark、theme.set:light

api.editor（全部返回 Promise，请使用 await）
- getState()                         返回 { text, cursor, selection, lineCount, line, paragraph }
- getCursor()                        返回 { pos, line, column }（line/column 从 1 开始）
- getSelection()                     返回 { anchor, head, from, to, text }
- getSelectedText()                  返回当前选中文本
- getText(range?)                    返回整篇文本，或 { from, to } 范围内的文本
- getDocument()                      返回整篇文档文本
- getLineCount()                     返回总行数
- getLineText(line)                  返回第 line 行（1 开始）文本
- getCurrentLine()                   返回光标所在行文本
- getParagraph()                     返回光标所在段落文本
- insertText(text)                   在光标处插入内容（不删除选区）
- replaceSelection(text)             用 text 替换当前选区（无选区时插入到光标处）
- replaceRange(from, to, text)       替换绝对偏移 [from, to) 的文本
- replaceAll(text)                   替换整篇文档
- selectRange(from, to?)             选中 [from, to) 区间
- selectLine(line?)                  选中指定行（缺省为当前行）
- selectParagraph()                  选中当前段落
- setCursor(pos)                     将光标移动到绝对偏移 pos
- focus()                            让主编辑器获取输入焦点

api.dialog
- msgBox(message, options?) / msgBox(options)
    options: { title?, type?: 'info'|'warning'|'error'|'question'|'success', buttons?: string[], defaultId? }
    返回 Promise<{ ok, buttonIndex, button, cancelled }>；点第 1 个按钮 ok=true，Esc 取消。
- alert(message, options?)           信息框，返回 msgBox 结果
- confirm(message, options?)         确认框，返回 Promise<boolean>
- prompt(message, options?)          输入框（options: { title?, defaultValue?, placeholder? }），返回 Promise<string|null>
- info / success / warning / error(message, options?)  对应类型提示框
- notify(message, { type?, duration? })             右下角气泡提示

api.log
- api.log(...args) / api.log.info / warn / error / debug(...args)   输出到日志窗口
- api.log.file(...args)              同时追加到脚本日志文件（<配置目录>/logs/snippet-scripts.log）

api.progress
- const bar = api.progress.start(title?, max?)   显示进度条
- bar.update(value, message?)                   更新进度与说明
- bar.done(message?)                            结束并隐藏进度条

api.window.open(options)  自定义 HTML 窗口（无操作系统标题栏与边框，由 HTML 自行绘制）
- options: { title?, html, width?, height?, x?, y?, data?, onMessage?(message, reply) }
- 返回窗口句柄：
    handle.postMessage(data)   向窗口内 HTML 发送消息
    await handle               等待关闭，返回 { ok, data, reason }
    handle.closed              同上的 Promise
- 关闭结果：{ ok, data, reason }
    提交：ok=true,  reason='submit'
    取消：ok=false, reason='cancel'
    关闭：ok=false, reason='close'
    Esc ：ok=false, reason='escape'
- 窗口内 HTML 可用的桥接对象 window.solomdWindow：
    solomdWindow.postMessage(data)      向脚本发送消息（触发 onMessage）
    solomdWindow.onMessage(cb)          接收脚本 handle.postMessage() 发来的消息
    solomdWindow.submit(data)           提交并关闭（ok=true）
    solomdWindow.cancel(data)           取消并关闭（ok=false, reason='cancel'）
    solomdWindow.close(data)            关闭（ok=false, reason='close'）
    solomdWindow.send(data)             postMessage 的别名
- options.data 会在窗口加载后作为第一条消息发送给 onMessage。`;

export const SNIPPET_SCRIPT_API_DOCS_EN = `Execution model
- Script content is JavaScript. Write top-level statements, or define function / async function main(api, ctx).
- Both await (async) and synchronous code are supported. If main returns a string and the script made no
  direct document edits, the returned string replaces the current selection automatically.
- The injected names api (alias solomd) and ctx are reserved parameters; do not shadow them.

Context ctx (read-only snapshot)
- ctx.version       SoloMD version
- ctx.platform      Platform: Windows / macOS / Linux / Android / iOS
- ctx.os            OS version string
- ctx.fileName      Active note file name (with extension)
- ctx.fileNameBase  Active note file name without extension
- ctx.title         First H1 heading in the active note
- ctx.prevFile      Previous note file name in the navigation tree
- ctx.nextFile      Next note file name in the navigation tree
- ctx.deviceId      Current Device ID
- ctx.path          Full path of the active note
- ctx.vaultName     Current vault (workspace) name
- ctx.selection     Text selected when the script started
- ctx.language      Active file language (e.g. markdown)

api.commands.run(id)  /  api.runCommand(id)
- Dispatch an atomic menu command (same action IDs as menus/shortcuts). Returns Promise<true>.
- Atomic Command Reference:
  · File: file.new, file.open, file.openFolder, file.save, file.saveAll, file.closeTab, file.exportPdf, file.exportHtml, file.exportDocx
  · Edit: edit.undo, edit.redo, edit.find, edit.replace, editor.selectLine, editor.selectWord, editor.duplicateLine, editor.deleteLine
  · Format: fmt.bold, fmt.italic, fmt.strike, fmt.code, fmt.highlight, fmt.underline, fmt.link, fmt.codeBlock, fmt.quote, fmt.ul, fmt.ol, fmt.task
  · Headings: fmt.h1 .. fmt.h6, heading.promote, heading.demote, heading.paragraph
  · Folding: fold.toggle, fold.all, fold.none, fold.level1 .. fold.level6, fold.codeBlocks, fold.unfoldCodeBlocks
  · View & Panels: view.mode:edit, view.mode:preview, view.mode:split, view.toggleLiveEdit, view.toggleOutline, view.toggleSnippets, view.toggleFocusMode
  · Tools & AI: editor.aiRewrite, cn.t2s, cn.s2t, proofread.cjk, clean.stripMarkdown, theme.set:dark, theme.set:light

api.editor (all methods return Promise; use await)
- getState()                         -> { text, cursor, selection, lineCount, line, paragraph }
- getCursor()                        -> { pos, line, column } (line/column are 1-based)
- getSelection()                     -> { anchor, head, from, to, text }
- getSelectedText()                  -> selected text
- getText(range?)                    -> whole document, or text inside { from, to }
- getDocument()                      -> whole document text
- getLineCount()                     -> number of lines
- getLineText(line)                  -> text of 1-based line
- getCurrentLine()                   -> text of the line containing the cursor
- getParagraph()                     -> text of the paragraph containing the cursor
- insertText(text)                   insert at cursor without deleting the selection
- replaceSelection(text)             replace selection (or insert at cursor when empty)
- replaceRange(from, to, text)       replace absolute range [from, to)
- replaceAll(text)                   replace the whole document
- selectRange(from, to?)             select [from, to)
- selectLine(line?)                  select a line (default: current line)
- selectParagraph()                  select the current paragraph
- setCursor(pos)                     move cursor to absolute offset pos
- focus()                            return keyboard focus to the main editor

api.dialog
- msgBox(message, options?) / msgBox(options)
    options: { title?, type?: 'info'|'warning'|'error'|'question'|'success', buttons?: string[], defaultId? }
    Returns Promise<{ ok, buttonIndex, button, cancelled }>; first button sets ok=true, Esc cancels.
- alert(message, options?)           info dialog, resolves to the msgBox result
- confirm(message, options?)         confirmation dialog, resolves to Promise<boolean>
- prompt(message, options?)          input dialog ({ title?, defaultValue?, placeholder? }), Promise<string|null>
- info / success / warning / error(message, options?)  typed dialogs
- notify(message, { type?, duration? })               toast bubble

api.log
- api.log(...args) / api.log.info / warn / error / debug(...args)   write to the log window
- api.log.file(...args)              also append to the script log file (<config>/logs/snippet-scripts.log)

api.progress
- const bar = api.progress.start(title?, max?)   show a progress bar
- bar.update(value, message?)                   update progress / message
- bar.done(message?)                            finish and hide

api.window.open(options)  custom HTML window (no OS title bar or border; draw your own UI)
- options: { title?, html, width?, height?, x?, y?, data?, onMessage?(message, reply) }
- Returns a handle:
    handle.postMessage(data)   send a message into the HTML window
    await handle               wait until closed -> { ok, data, reason }
    handle.closed              promise of the same result
- Close result: { ok, data, reason }
    submit: ok=true,  reason='submit'
    cancel: ok=false, reason='cancel'
    close : ok=false, reason='close'
    Esc   : ok=false, reason='escape'
- Inside the window HTML, use window.solomdWindow:
    solomdWindow.postMessage(data)      send a message to the script (onMessage)
    solomdWindow.onMessage(cb)          receive messages from handle.postMessage()
    solomdWindow.submit(data)           submit and close (ok=true)
    solomdWindow.cancel(data)           cancel and close (ok=false, reason='cancel')
    solomdWindow.close(data)            close (ok=false, reason='close')
    solomdWindow.send(data)             alias of postMessage
- options.data is delivered as the first onMessage message after the window loads.`;

/**
 * #928 — Full AI-friendly Markdown API Reference exported as a standalone `.md`
 * file from the Snippet Editor (`SoloMD-Script-API-Reference.md`).
 */
export function buildSnippetScriptApiMarkdown(lang: string = 'zh'): string {
  const isZh = (lang || 'zh').toLowerCase().startsWith('zh');
  if (!isZh) {
    return `# SoloMD Script Snippet API Reference

> Standalone Markdown reference for SoloMD JavaScript script snippets (ideal for feeding directly to an AI coding assistant).

## 1. Execution Model & Reserved Parameters

- Scripts run as async JavaScript inside SoloMD's CSP-safe \`blob:\` ES module runner.
- Write top-level statements (with \`await\`), or define \`function main(api, ctx)\` / \`async function main(api, ctx)\`.
- If \`main\` (or top-level \`return\`) returns a \`string\` and the script did not call any mutating \`api.editor.*\` method, SoloMD replaces the current selection automatically.
- Reserved parameters: \`api\` (alias \`solomd\`) and \`ctx\`.

## 2. Context Object (\`ctx\`, Read-Only)

| Property | Type | Description |
| :--- | :--- | :--- |
| \`ctx.version\` | \`string\` | SoloMD version (e.g. \`5.6.6\`) |
| \`ctx.platform\` | \`string\` | \`Windows\` / \`macOS\` / \`Linux\` / \`Android\` / \`iOS\` |
| \`ctx.os\` | \`string\` | OS version string |
| \`ctx.fileName\` | \`string\` | Active note filename with extension |
| \`ctx.fileNameBase\` | \`string\` | Active note filename without extension |
| \`ctx.title\` | \`string\` | First H1 heading in the active note |
| \`ctx.prevFile\` | \`string\` | Previous note filename in the explorer tree |
| \`ctx.nextFile\` | \`string\` | Next note filename in the explorer tree |
| \`ctx.deviceId\` | \`string\` | Current device UUID |
| \`ctx.path\` | \`string\` | Full path to the active note |
| \`ctx.vaultName\` | \`string\` | Current workspace / vault name |
| \`ctx.selection\` | \`string\` | Selected text at invocation time |
| \`ctx.language\` | \`string\` | Active document language (e.g. \`markdown\`) |

## 3. Editor API (\`api.editor\`)

All methods return a \`Promise\` — always use \`await\`.

- \`await api.editor.getState()\` → \`{ text, cursor: { pos, line, column }, selection: { anchor, head, from, to, text }, lineCount, line: { number, from, to, text }, paragraph: { from, to, text } }\`
- \`await api.editor.getCursor()\` → \`{ pos, line, column }\` (1-based line & column)
- \`await api.editor.getSelection()\` → \`{ anchor, head, from, to, text }\`
- \`await api.editor.getSelectedText()\` → \`string\`
- \`await api.editor.getText(range?)\` → full text or slice for \`{ from, to }\`
- \`await api.editor.getDocument()\` → full document string
- \`await api.editor.getLineCount()\` → \`number\`
- \`await api.editor.getLineText(line)\` → 1-based line text
- \`await api.editor.getCurrentLine()\` → current line text
- \`await api.editor.getParagraph()\` → current paragraph text
- \`await api.editor.insertText(text)\` → insert at caret without deleting selection
- \`await api.editor.replaceSelection(text)\` → replace selection (or insert at caret)
- \`await api.editor.replaceRange(from, to, text)\` → replace offset range \`[from, to)\`
- \`await api.editor.replaceAll(text)\` → replace entire document
- \`await api.editor.selectRange(from, to?)\` → set selection range
- \`await api.editor.selectLine(line?)\` → select 1-based line (defaults to current line)
- \`await api.editor.selectParagraph()\` → select current paragraph
- \`await api.editor.setCursor(pos)\` → move caret to offset \`pos\`
- \`await api.editor.focus()\` → return keyboard focus to the main editor

## 4. Dialog API (\`api.dialog\`)

\`\`\`js
// 1) Custom buttons message box
const res = await api.dialog.msgBox({
  title: 'Choose Format',
  message: 'Convert selected lines to:',
  type: 'question',
  buttons: ['Bullet List', 'Task List', 'Cancel'],
  defaultId: 0,
});
if (res.cancelled || res.buttonIndex === 2) return;

// 2) Confirm dialog
const ok = await api.dialog.confirm('Trim trailing whitespace in the whole note?', { title: 'Confirm' });
if (!ok) return;

// 3) Input prompt (returns string or null on cancel)
const tag = await api.dialog.prompt({
  title: 'Insert Tag',
  message: 'Enter tag name:',
  defaultValue: 'todo',
  placeholder: 'e.g. project',
});
if (tag === null) return;

// 4) Toast notification
api.dialog.notify('Done!', { type: 'success', duration: 2500 });
\`\`\`

## 5. Custom HTML Window (\`api.window.open\`)

\`\`\`js
async function main(api, ctx) {
  const win = api.window.open({
    title: 'Regex Replace Helper',
    width: 460,
    height: 300,
    x: 240,
    y: 160,
    data: { fileName: ctx.fileName, selection: ctx.selection },
    html: \`<!doctype html><html><body style="font-family:sans-serif;padding:14px">
      <h3 style="margin:0 0 8px">Live Replace</h3>
      <input id="find" placeholder="Find..." style="width:100%;margin-bottom:8px" />
      <input id="rep" placeholder="Replace..." style="width:100%;margin-bottom:8px" />
      <div id="info" style="font-size:12px;opacity:.75;margin-bottom:10px"></div>
      <button id="preview">Count Matches</button>
      <button id="apply">Apply & Close</button>
      <button id="cancel">Cancel</button>
      <script>
        solomdWindow.onMessage((msg) => {
          if (msg.count !== undefined) document.getElementById('info').textContent = 'Matches: ' + msg.count;
        });
        document.getElementById('preview').onclick = () =>
          solomdWindow.postMessage({ type: 'count', find: document.getElementById('find').value });
        document.getElementById('apply').onclick = () =>
          solomdWindow.submit({ find: document.getElementById('find').value, rep: document.getElementById('rep').value });
        document.getElementById('cancel').onclick = () => solomdWindow.cancel();
      </script>
    </body></html>\`,
    async onMessage(msg, reply) {
      if (msg?.type === 'count' && msg.find) {
        const doc = await api.editor.getDocument();
        reply({ count: doc.split(msg.find).length - 1 });
      }
    },
  });

  const result = await win;
  if (!result.ok || !result.data?.find) return;
  const doc = await api.editor.getDocument();
  await api.editor.replaceAll(doc.split(result.data.find).join(result.data.rep || ''));
  api.dialog.notify('Replaced successfully', { type: 'success' });
}
\`\`\`

## 6. Atomic Command ID Reference (\`await api.commands.run(id)\`)

| Category | Command ID | Action |
| :--- | :--- | :--- |
| File | \`file.new\` / \`file.open\` / \`file.openFolder\` | New note / Open file / Open workspace folder |
| File | \`file.save\` / \`file.saveAll\` / \`file.closeTab\` | Save active / Save all / Close tab |
| File | \`file.exportPdf\` / \`file.exportHtml\` / \`file.exportDocx\` | Export PDF / HTML / Word DOCX |
| Edit | \`edit.undo\` / \`edit.redo\` / \`edit.find\` / \`edit.replace\` | Undo / Redo / Find / Replace |
| Edit | \`editor.selectLine\` / \`editor.selectWord\` / \`editor.duplicateLine\` / \`editor.deleteLine\` | Line/word selection & line editing |
| Format | \`fmt.bold\` / \`fmt.italic\` / \`fmt.strike\` / \`fmt.underline\` / \`fmt.highlight\` / \`fmt.code\` | Inline formatting toggles |
| Format | \`fmt.link\` / \`fmt.codeBlock\` / \`fmt.quote\` / \`fmt.ul\` / \`fmt.ol\` / \`fmt.task\` | Block & link formatting |
| Heading | \`fmt.h1\` ~ \`fmt.h6\` / \`heading.promote\` / \`heading.demote\` / \`heading.paragraph\` | Heading levels & conversion |
| Folding | \`fold.toggle\` / \`fold.all\` / \`fold.none\` / \`fold.level1\` ~ \`fold.level6\` | Heading folding |
| Folding | \`fold.codeBlocks\` / \`fold.unfoldCodeBlocks\` | Fold / unfold all fenced code blocks |
| View | \`view.mode:edit\` / \`view.mode:preview\` / \`view.mode:split\` / \`view.mode:mindmap\` | Switch editor view mode |
| View | \`view.toggleLiveEdit\` / \`view.toggleOutline\` / \`view.toggleSnippets\` / \`view.toggleFocusMode\` | Toggle live edit & panels |
| Tools | \`editor.aiRewrite\` / \`cn.t2s\` / \`cn.s2t\` / \`proofread.cjk\` / \`clean.stripMarkdown\` | AI rewrite, T2S/S2T, CJK proofread, clean |
| Theme | \`theme.set:light\` / \`theme.set:dark\` | Switch light / dark theme |
`;
  }

  return `# SoloMD 脚本片段 API 参考手册

> 本文档为独立 Markdown 文件，可直接喂给 ChatGPT / Claude / DeepSeek 等 AI 助手辅助编写 SoloMD 脚本片段。

---

## 1. 运行机制与保留参数

- 脚本语言为标准 JavaScript（在 SoloMD 严格 CSP 下通过 \`blob:\` ES 模块编译执行）。
- 支持两种写法：
  1. **顶层语句写法**（可直接写 \`await\` 与 \`return\`）；
  2. **入口函数写法**：定义 \`function main(api, ctx)\` 或 \`async function main(api, ctx)\`。
- **自动替换选区规则**：当 \`main\`（或顶层 \`return\`）返回一个 \`string\`，且脚本自身没有调用任何修改类 \`api.editor.*\` 方法时，SoloMD 会自动用该字符串替换当前选区（无选区则插入光标处）。
- 保留注入参数：\`api\`（别名 \`solomd\`）与 \`ctx\`，请勿用同名变量覆盖。

---

## 2. 上下文对象 \`ctx\`（只读快照）

| 属性 | 类型 | 说明 | 示例值 |
| :--- | :--- | :--- | :--- |
| \`ctx.version\` | \`string\` | SoloMD 版本号 | \`"5.6.6"\` |
| \`ctx.platform\` | \`string\` | 操作系统平台 | \`"Windows"\` / \`"macOS"\` / \`"Linux"\` |
| \`ctx.os\` | \`string\` | 系统版本字符串 | \`"Windows 10"\` |
| \`ctx.fileName\` | \`string\` | 当前笔记文件名（含扩展名） | \`"周报.md"\` |
| \`ctx.fileNameBase\` | \`string\` | 当前笔记文件名（不含扩展名） | \`"周报"\` |
| \`ctx.title\` | \`string\` | 当前笔记第一个一级标题（\`# ...\`） | \`"2026年第51周周报"\` |
| \`ctx.prevFile\` | \`string\` | 导航树中前一篇笔记文件名 | \`"第50周.md"\` |
| \`ctx.nextFile\` | \`string\` | 导航树中后一篇笔记文件名 | \`"第52周.md"\` |
| \`ctx.deviceId\` | \`string\` | 当前设备 UUID | \`"a9469acd-..."\` |
| \`ctx.path\` | \`string\` | 当前笔记完整本地路径 | \`"D:\\\\Notes\\\\周报.md"\` |
| \`ctx.vaultName\` | \`string\` | 当前笔记库名称 | \`"SoloMD笔记库"\` |
| \`ctx.selection\` | \`string\` | 触发脚本瞬间的选中文本 | \`"待改写内容"\` |
| \`ctx.language\` | \`string\` | 当前文档语言 | \`"markdown"\` |

\`\`\`js
// 示例：在光标处插入带元信息的文档头
async function main(api, ctx) {
  return \`> 文件：\${ctx.fileNameBase} | 笔记库：\${ctx.vaultName} | 版本：SoloMD \${ctx.version}\\n\`;
}
\`\`\`

---

## 3. 编辑器接口 \`api.editor\`

> 所有 \`api.editor.*\` 方法均返回 \`Promise\`，**请务必配合 \`await\` 使用**。

### 3.1 读取类方法

| 方法 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| \`getState()\` | 无 | \`{ text, cursor, selection, lineCount, line, paragraph }\` | 一次性获取文档完整快照 |
| \`getCursor()\` | 无 | \`{ pos, line, column }\` | 光标绝对偏移 \`pos\`（0 起）及行列号（1 起） |
| \`getSelection()\` | 无 | \`{ anchor, head, from, to, text }\` | 选区起止偏移与文本 |
| \`getSelectedText()\` | 无 | \`string\` | 当前选中文本（未选中为空串） |
| \`getText(range?)\` | \`{ from?, to? }\` | \`string\` | 全文或指定偏移区间 \`[from, to)\` 文本 |
| \`getDocument()\` | 无 | \`string\` | 整篇文档源码 |
| \`getLineCount()\` | 无 | \`number\` | 文档总行数 |
| \`getLineText(line)\` | \`line: number\`（1 起） | \`string\` | 指定行文本（不含换行符） |
| \`getCurrentLine()\` | 无 | \`string\` | 光标所在行文本 |
| \`getParagraph()\` | 无 | \`string\` | 光标所在连续非空段落文本 |

\`\`\`js
// 示例：读取当前行与光标位置并统计字数
async function main(api) {
  const state = await api.editor.getState();
  const nonSpace = state.text.replace(/\\s+/g, '').length;
  api.dialog.notify(
    \`第 \${state.cursor.line}/\${state.lineCount} 行，第 \${state.cursor.column} 列 · 全文 \${nonSpace} 字\`,
    { type: 'info' },
  );
}
\`\`\`

### 3.2 修改与选区类方法

| 方法 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| \`insertText(text)\` | \`text: string\` | \`Promise<void>\` | 在光标处插入（不删除已有选区） |
| \`replaceSelection(text)\` | \`text: string\` | \`Promise<void>\` | 替换当前选区（无选区则在光标处插入） |
| \`replaceRange(from, to, text)\` | \`from, to: number; text: string\` | \`Promise<void>\` | 精准替换偏移区间 \`[from, to)\` |
| \`replaceAll(text)\` | \`text: string\` | \`Promise<void>\` | 替换整篇文档内容 |
| \`selectRange(from, to?)\` | \`from: number; to?: number\` | \`Promise<void>\` | 选中 \`[from, to)\`（省略 \`to\` 则折叠光标） |
| \`selectLine(line?)\` | \`line?: number\` | \`Promise<void>\` | 选中指定行（默认当前行） |
| \`selectParagraph()\` | 无 | \`Promise<void>\` | 选中光标所在整段 |
| \`setCursor(pos)\` | \`pos: number\` | \`Promise<void>\` | 移动光标到绝对偏移 \`pos\` |
| \`focus()\` | 无 | \`Promise<boolean>\` | 让主编辑器获取输入焦点（不会修改文档内容） |

\`\`\`js
// 示例：清除全文行尾多余空格，并把连续 3 个以上空行压缩为 1 个空行
async function main(api) {
  const doc = await api.editor.getDocument();
  const cleaned = doc.replace(/[ \\t]+$/gm, '').replace(/\\n{3,}/g, '\\n\\n');
  if (cleaned === doc) {
    api.dialog.notify('文档已经很整洁，无需修改', { type: 'info' });
    return;
  }
  await api.editor.replaceAll(cleaned);
  api.dialog.notify('排版清理完成', { type: 'success' });
}
\`\`\`

---

## 4. 对话框接口 \`api.dialog\`

### 4.1 \`api.dialog.msgBox(message, options?)\` / \`msgBox(options)\`

- **参数**：\`{ title?, message, type?: 'info'|'warning'|'error'|'question'|'success', buttons?: string[], defaultId?: number }\`
- **返回值**：\`Promise<{ ok: boolean, buttonIndex: number, button: string, cancelled: boolean }>\`
  - 点击第 1 个按钮（\`buttonIndex === 0\`）时 \`ok === true\`；
  - 按 \`Esc\` 或点击关闭时 \`cancelled === true\`，\`ok === false\`。

\`\`\`js
const res = await api.dialog.msgBox({
  title: '批量转换列表',
  message: '请选择要把选中行转换为哪种列表？',
  type: 'question',
  buttons: ['无序列表 (- )', '任务列表 (- [ ] )', '取消'],
  defaultId: 0,
});
if (res.cancelled || res.buttonIndex === 2) return;
const prefix = res.buttonIndex === 0 ? '- ' : '- [ ] ';
const sel = await api.editor.getSelectedText();
return sel.split(/\\r?\\n/).map((l) => (l.trim() ? prefix + l.trim() : l)).join('\\n');
\`\`\`

### 4.2 \`api.dialog.confirm(message, options?)\`

- **返回值**：\`Promise<boolean>\`（点击确定返回 \`true\`，取消/关闭返回 \`false\`）。

\`\`\`js
const ok = await api.dialog.confirm('确定要删除当前文档中的所有已完成任务（- [x]）吗？', {
  title: '二次确认',
  type: 'warning',
});
if (!ok) return;
const doc = await api.editor.getDocument();
await api.editor.replaceAll(doc.replace(/^\\s*[-*+]\\s+\\[[xX]\\].*\\r?\\n?/gm, ''));
\`\`\`

### 4.3 \`api.dialog.prompt(message, options?)\` / \`prompt(options)\`

- **参数**：\`{ title?, message, defaultValue?, placeholder? }\`
- **返回值**：\`Promise<string | null>\`（取消时返回 \`null\`，**务必用 \`=== null\` 判断**，以区分空字符串）。

\`\`\`js
const keyword = await api.dialog.prompt({
  title: '关键词高亮',
  message: '请输入需要全文高亮（==词==）的关键词：',
  defaultValue: (await api.editor.getSelectedText()).trim(),
  placeholder: '例如：重点',
});
if (keyword === null || !keyword.trim()) return;
const doc = await api.editor.getDocument();
await api.editor.replaceAll(doc.split(keyword).join(\`==\${keyword}==\`));
\`\`\`

### 4.4 快捷提示框与气泡通知

- \`await api.dialog.info(msg, opts?)\` / \`success\` / \`warning\` / \`error\` / \`alert\`：对应图标的模态提示框。
- \`api.dialog.notify(message, { type?: 'info'|'success'|'warning'|'error', duration?: number })\`：非阻塞右下角气泡提示。

---

## 5. 日志与进度条：\`api.log\` / \`api.progress\`

\`\`\`js
async function main(api) {
  const lines = (await api.editor.getDocument()).split(/\\r?\\n/);
  const bar = api.progress.start('正在扫描标题…', lines.length);
  const headings = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^#{1,3}\\s+/.test(lines[i])) headings.push(lines[i]);
    if (i % 20 === 0) bar.update(i + 1, \`已扫描 \${i + 1}/\${lines.length} 行\`);
  }
  bar.done('扫描完成');
  api.log.info(\`共找到 \${headings.length} 个 1-3 级标题\`);
  api.log.file('导出标题汇总', headings); // 同时写入 <配置目录>/logs/snippet-scripts.log
}
\`\`\`

---

## 6. 自定义 HTML 窗口 \`api.window.open(options)\`

### 6.1 配置参数与返回值

- \`options\`：\`{ title?, html, width?, height?, x?, y?, data?, onMessage?(message, reply) }\`
  - \`width\` / \`height\`：窗口尺寸（像素）；\`x\` / \`y\`：窗口初始屏幕坐标（缺省居中）；
  - \`data\`：窗口加载完毕后自动作为第一条消息发送给窗口内的 \`solomdWindow.onMessage\`；
  - \`onMessage(message, reply)\`：接收窗口内 \`solomdWindow.postMessage(msg)\` 发来的消息，调用 \`reply(payload)\` 可把结果实时回传给窗口。
- **句柄方法**：
  - \`handle.postMessage(data)\`：主动向窗口推送消息；
  - \`const res = await handle\`（或 \`await handle.closed\`）：等待窗口关闭，返回 \`{ ok, data, reason }\`（\`reason\` 为 \`'submit' | 'cancel' | 'close' | 'escape'\`）。

### 6.2 实战样例 1：带位置/尺寸控制的多字段表单

\`\`\`js
async function main(api, ctx) {
  const win = api.window.open({
    title: '插入任务卡片',
    width: 420,
    height: 280,
    x: 260,
    y: 180,
    data: { title: ctx.selection || '' },
    html: \`<!doctype html><html><body style="font-family:system-ui;padding:16px;margin:0">
      <h4 style="margin:0 0 12px">新建任务</h4>
      <label style="display:block;margin-bottom:8px">任务名称
        <input id="t" style="width:100%;margin-top:4px;padding:6px" />
      </label>
      <label style="display:block;margin-bottom:12px">截止日期
        <input id="d" type="date" style="width:100%;margin-top:4px;padding:6px" />
      </label>
      <div style="text-align:right">
        <button onclick="solomdWindow.cancel()">取消</button>
        <button onclick="solomdWindow.submit({ title: document.getElementById('t').value, due: document.getElementById('d').value })">插入</button>
      </div>
      <script>
        solomdWindow.onMessage((init) => {
          if (init?.title) document.getElementById('t').value = init.title;
        });
      </script>
    </body></html>\`,
  });

  const res = await win;
  if (!res.ok || !res.data?.title?.trim()) return;
  const due = res.data.due ? \` 📅 \${res.data.due}\` : '';
  await api.editor.replaceSelection(\`- [ ] \${res.data.title.trim()}\${due}\\n\`);
}
\`\`\`

### 6.3 实战样例 2：双向通信（窗口实时统计 + 直接修改笔记内容）

\`\`\`js
async function main(api) {
  const win = api.window.open({
    title: '批量查找替换助手',
    width: 480,
    height: 300,
    html: \`<!doctype html><html><body style="font-family:system-ui;padding:16px;margin:0">
      <h4 style="margin:0 0 10px">实时查找与替换</h4>
      <input id="find" placeholder="查找文本…" style="width:100%;padding:6px;margin-bottom:8px" />
      <input id="rep" placeholder="替换为…" style="width:100%;padding:6px;margin-bottom:8px" />
      <div id="stat" style="font-size:12px;color:#666;margin-bottom:12px">等待查询…</div>
      <button id="btnCount">统计命中数</button>
      <button id="btnApply">执行替换并关闭</button>
      <button onclick="solomdWindow.close()">关闭</button>
      <script>
        solomdWindow.onMessage((msg) => {
          if (msg?.type === 'countResult') {
            document.getElementById('stat').textContent = '当前文档共命中 ' + msg.count + ' 处';
          }
        });
        document.getElementById('btnCount').onclick = () =>
          solomdWindow.postMessage({ type: 'count', find: document.getElementById('find').value });
        document.getElementById('btnApply').onclick = () =>
          solomdWindow.submit({ find: document.getElementById('find').value, rep: document.getElementById('rep').value });
      </script>
    </body></html>\`,
    async onMessage(msg, reply) {
      if (msg?.type === 'count') {
        const doc = await api.editor.getDocument();
        const count = msg.find ? doc.split(msg.find).length - 1 : 0;
        reply({ type: 'countResult', count });
      }
    },
  });

  const res = await win;
  if (!res.ok || !res.data?.find) return;
  const doc = await api.editor.getDocument();
  await api.editor.replaceAll(doc.split(res.data.find).join(res.data.rep || ''));
  api.dialog.notify('替换完成', { type: 'success' });
}
\`\`\`

---

## 7. SoloMD 原子命令 ID 全量对照表

通过 \`await api.commands.run(id)\`（别名 \`await api.runCommand(id)\`）可直接触发 SoloMD 内置菜单/快捷键动作：

| 分类 | 命令 ID | 作用说明 |
| :--- | :--- | :--- |
| **文件** | \`file.new\` | 新建空白笔记 |
| **文件** | \`file.open\` | 打开本地文件 |
| **文件** | \`file.openFolder\` | 打开/切换知识库文件夹 |
| **文件** | \`file.save\` | 保存当前标签页 |
| **文件** | \`file.saveAll\` | 保存全部已修改标签页 |
| **文件** | \`file.closeTab\` | 关闭当前标签页 |
| **文件** | \`file.exportPdf\` | 导出为 PDF |
| **文件** | \`file.exportHtml\` | 导出为独立 HTML |
| **文件** | \`file.exportDocx\` | 导出为 Word (.docx) |
| **编辑** | \`edit.undo\` / \`edit.redo\` | 撤销 / 重做 |
| **编辑** | \`edit.find\` / \`edit.replace\` | 打开页内查找 / 替换 |
| **编辑** | \`editor.selectLine\` / \`editor.selectWord\` | 选中当前行 / 当前词 |
| **编辑** | \`editor.duplicateLine\` / \`editor.deleteLine\` | 复制当前行 / 删除当前行 |
| **行内格式** | \`fmt.bold\` / \`fmt.italic\` / \`fmt.strike\` | 加粗 / 斜体 / 删除线 |
| **行内格式** | \`fmt.underline\` / \`fmt.highlight\` / \`fmt.code\` | 下划线 / 高亮 / 行内代码 |
| **块级格式** | \`fmt.link\` / \`fmt.codeBlock\` / \`fmt.quote\` | 插入链接 / 代码块 / 引用块 |
| **块级格式** | \`fmt.ul\` / \`fmt.ol\` / \`fmt.task\` | 无序列表 / 有序列表 / 任务列表 |
| **标题** | \`fmt.h1\` ~ \`fmt.h6\` | 设置为 1–6 级标题 |
| **标题** | \`heading.promote\` / \`heading.demote\` / \`heading.paragraph\` | 标题升级 / 标题降级 / 转为普通段落 |
| **折叠** | \`fold.toggle\` / \`fold.all\` / \`fold.none\` | 切换当前折叠 / 全部折叠 / 全部展开 |
| **折叠** | \`fold.level1\` ~ \`fold.level6\` | 按 1–6 级标题折叠 |
| **折叠** | \`fold.codeBlocks\` / \`fold.unfoldCodeBlocks\` | 折叠全部代码块 / 展开全部代码块 |
| **视图** | \`view.mode:edit\` / \`view.mode:preview\` / \`view.mode:split\` / \`view.mode:mindmap\` | 切换编辑 / 阅读 / 分屏 / 全文思维导图模式 |
| **视图** | \`view.toggleLiveEdit\` | 切换所见即所得实时渲染 / 纯源码模式 |
| **视图** | \`view.toggleOutline\` / \`view.toggleSnippets\` / \`view.toggleFocusMode\` | 切换大纲 / 代码片段面板 / 专注模式 |
| **视图** | \`view.toggleRightSidebar\` | 显示/隐藏右侧栏 |
| **工具与 AI** | \`editor.aiRewrite\` | 触发选中文本 AI 改写 |
| **工具与 AI** | \`cn.t2s\` / \`cn.s2t\` | 繁体转简体 / 简体转繁体 |
| **工具与 AI** | \`proofread.cjk\` | 中文标点与排版校对 |
| **工具与 AI** | \`clean.stripMarkdown\` | 清除 Markdown 语法标记转为纯文本 |
| **主题** | \`theme.set:light\` / \`theme.set:dark\` | 切换浅色 / 深色主题 |
`;
}
