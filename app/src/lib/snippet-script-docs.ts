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
