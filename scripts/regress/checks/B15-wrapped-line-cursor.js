// id: B15
// title: clicking and Cmd-Right in a wrapped paragraph neither hang nor misplace the caret (#1007)
// timeout: 90000
//
// @codemirror/view 6.41.0 could loop forever in posAtCoords when the rows of a
// paragraph overlap slightly (tight line height), depending on where they wrap.
// The check therefore tries several text layouts and many widths. A real endless
// loop would freeze the WebView and the rest of the run, so getClientRects,
// which that loop calls on every pass, throws once an action calls it too often.
const R = checks();
const TEXT = 'Your notes never leave your device. SoloMD sends anonymous usage counts ' +
  '(features used, version, OS) — never your files, IP or anything personal — and one ' +
  'switch in Settings turns that off. There is no SoloMD account.';
const WIDTHS = Array.from({ length: 51 }, (_, i) => 360 + i * 8);
const LAYOUTS = [
  { font: settings.fontFamily, size: settings.fontSize, lineHeight: settings.lineHeight },
  { font: 'Menlo', size: 13, lineHeight: 1.25 },
  { font: 'Menlo', size: 13, lineHeight: 1.2 }, // the tightest SoloMD allows
];
const MAX_CALLS = 10000; // a normal lookup in this paragraph needs a few hundred at most
const MAX_HANGS = 3;     // enough evidence; stop early

let calls = 0;
let hung = false;
const hangs = [];
const misplaced = [];

/** Make getClientRects throw after MAX_CALLS calls; returns a function that undoes it. */
function guardClientRects() {
  const originals = [Range.prototype, Element.prototype].map((proto) => [proto, proto.getClientRects]);
  for (const [proto, original] of originals) {
    proto.getClientRects = function () {
      if (++calls > MAX_CALLS) { hung = true; throw new Error('endless getClientRects loop'); }
      return original.call(this);
    };
  }
  return () => { for (const [proto, original] of originals) proto.getClientRects = original; };
}

/** Run one editor action; returns its result, or undefined (and records it) if it looped. */
function attempt(label, action) {
  calls = 0;
  hung = false;
  let result;
  try { result = action(); } catch (e) { if (!hung) throw e; }
  if (hung) { hangs.push(label); return undefined; }
  return result;
}

/** Visual rows of the paragraph as {from, to, top, bottom}, measured per character. */
function visualRows(view) {
  const rows = [];
  for (let pos = 0; pos < TEXT.length; pos++) {
    const { top, bottom } = view.coordsAtPos(pos, 1);
    const row = rows[rows.length - 1];
    if (row && Math.abs(top - row.top) < (row.bottom - row.top) / 2) row.to = pos + 1;
    else rows.push({ from: pos, to: pos + 1, top, bottom });
  }
  return rows;
}

/** Look up positions across a row, as a mouse click does. */
function clickAlongRow(view, row, where) {
  const { left, right } = view.contentDOM.getBoundingClientRect();
  for (const fy of [0.1, 0.5, 0.9]) {
    for (let fx = 0.02; fx < 1; fx += 0.08) {
      if (hangs.length >= MAX_HANGS) return;
      const point = { x: left + fx * (right - left), y: row.top + fy * (row.bottom - row.top) };
      const pos = attempt(`click, ${where}`, () => view.posAtCoords(point, false));
      // Near the top and bottom edges the neighbouring row is a valid answer too.
      if (pos !== undefined && fy === 0.5 && (pos < row.from || pos > row.to)) {
        misplaced.push(`click, ${where}: ${pos} not in ${row.from}-${row.to}`);
      }
    }
  }
}

/** Press Cmd-Right halfway a row; the caret must land at the end of that row. */
function pressCmdRight(view, row, where) {
  if (hangs.length >= MAX_HANGS) return;
  view.dispatch({ selection: { anchor: (row.from + row.to) >> 1 } });
  const head = attempt(`Cmd-Right, ${where}`, () => {
    key(view.contentDOM, 'ArrowRight', { meta: true });
    return view.state.selection.main.head;
  });
  // A row may end before or after the space at which it wraps.
  if (head !== undefined && head !== row.to && head !== row.to - 1) {
    misplaced.push(`Cmd-Right, ${where}: ${head}, want ${row.to}`);
  }
}

function applyLayout({ font, size, lineHeight }) {
  settings.setFontFamily(font);
  settings.setFontSize(size);
  settings.setLineHeight(lineHeight);
}

/** Try every row at every width with the current text layout. */
async function sweepWidths(view, layoutName) {
  for (const width of WIDTHS) {
    if (hangs.length >= MAX_HANGS) return;
    Object.assign(view.dom.style, { flex: 'none', width: width + 'px', minWidth: '0', maxWidth: 'none' });
    calls = 0;
    view.requestMeasure();
    await sleep(60);
    calls = 0;
    const rows = visualRows(view);
    rowCounts.add(rows.length);
    rows.forEach((row, i) => {
      const where = `${layoutName}, width ${width}, row ${i + 1}/${rows.length}`;
      clickAlongRow(view, row, where);
      pressCmdRight(view, row, where);
    });
  }
}

settings.markdownHardBreaks = false;
settings.setViewMode('liveEdit');
await fresh('wrapped.md', TEXT + '\n\nNext paragraph.\n');
const view = V();
const style = view.dom.getAttribute('style');
const rowCounts = new Set();
view.focus();
const restoreClientRects = guardClientRects();
try {
  for (const layout of LAYOUTS) {
    applyLayout(layout);
    await sleep(200);
    await sweepWidths(view, `line height ${layout.lineHeight}`);
  }
} finally {
  restoreClientRects();
  applyLayout(LAYOUTS[0]);
  if (style === null) view.dom.removeAttribute('style'); else view.dom.setAttribute('style', style);
  view.requestMeasure();
}
R.t(hangs.length > 0 || (rowCounts.size > 1 && Math.min(...rowCounts) > 1), `paragraph wraps differently per width (rows: ${[...rowCounts].join(',')})`);
R.t(hangs.length === 0, `no endless loop${hangs.length ? ` (${hangs.join(' | ')})` : ''}`);
R.t(misplaced.length === 0, `caret lands on the right row${misplaced.length ? ` (${misplaced.length}x: ${misplaced.slice(0, 5).join(' | ')})` : ''}`);
return R.done();
