import {
  EditorSelection,
  EditorState,
  StateEffect,
  type Extension,
  type Transaction,
  type TransactionSpec,
} from '@codemirror/state';
import { EditorView, type DecorationSet, type ViewUpdate } from '@codemirror/view';

/**
 * IME composition guard (#108).
 *
 * While the user is mid-composition — e.g. typing pinyin with Sogou or the
 * Microsoft IME on Windows — any ViewPlugin that rebuilds its decorations on
 * the composing line tears down and re-creates that line's DOM. Windows
 * WebView2 reacts to the mid-composition DOM swap by silently dropping the
 * active composition, which is the "一会能打上一会打不上 / 吃字" symptom users hit
 * with Sogou (issue #108).
 *
 * The fix mirrors the existing drag-freeze pattern in cm-drag-aware.ts: while
 * `view.composing` is true we don't rebuild decorations at all, we only map the
 * current set through the update's doc changes so its positions stay valid.
 * CodeMirror fires a normal `docChanged` update the moment composition commits
 * (compositionend), so the decorations rebuild correctly one tick later — the
 * frozen frame is never visible to the user because it only lasts while the IME
 * candidate window is open on that same line.
 *
 * Returns the mapped (frozen) decoration set to assign when composition is
 * active, or `null` when the caller should rebuild normally.
 */
export function frozenDuringComposition(
  update: ViewUpdate,
  current: DecorationSet,
): DecorationSet | null {
  if (!isImeComposing(update)) return null;
  return current.map(update.changes);
}

let imeComposing = false;
let imeFreezeActive = false;
let imeIdleTimer: ReturnType<typeof setTimeout> | null = null;
const isWindowsImeHost =
  typeof navigator !== 'undefined' &&
  (/Win/i.test(navigator.platform || '') || /Windows/i.test(navigator.userAgent || ''));

export const imeSafeFlushEffect = StateEffect.define<void>();

export function isImeComposingActive(): boolean {
  return imeComposing || imeFreezeActive;
}

/**
 * Best-effort IME guard for ViewPlugins.
 *
 * CodeMirror's `view.composing` is the main signal, but the companion
 * state field can flip on the same event loop turn slightly earlier for
 * some update sequences. Checking both avoids a narrow "first keystroke"
 * window where a decoration rebuild can still sneak through.
 */
export function isImeComposing(update: ViewUpdate): boolean {
  return update.view.composing || imeComposing || imeFreezeActive;
}

export function isImeSafeFlushTransaction(tr: Transaction): boolean {
  return tr.effects.some((effect) => effect.is(imeSafeFlushEffect));
}

function holdImeFreeze(view: EditorView, composing: boolean) {
  imeComposing = composing;
  if (!isWindowsImeHost) return;
  imeFreezeActive = true;
  if (imeIdleTimer) clearTimeout(imeIdleTimer);
  imeIdleTimer = setTimeout(() => {
    imeIdleTimer = null;
    if (imeComposing) return;
    imeFreezeActive = false;
    view.dispatch({ effects: imeSafeFlushEffect.of() });
  }, composing ? 240 : 180);
}

/**
 * #693 / #705 — On Windows 11 WebView2 (Chromium), committing CJK or ASCII
 * punctuation/symbols (`、` `，` `。` `：` `；` `？` `！` `“”` `（）` `,` `.`
 * `:` `;` `(` `)` etc.) via non-composing `beforeinput` (`insertText` /
 * `insertReplacementText`) in the middle of existing text (e.g. `（|）` or
 * `登记|开闸`) causes Windows TSF to misreport the post-insert selection offset
 * by +1 extra character, jumping the caret outside `）` or past the next CJK
 * character. Intercepting and dispatching directly through CM6 keeps the caret
 * at the exact `from + data.length` offset.
 */
const WINDOWS_PUNCT_RE = /[\u3000-\u303f\uff00-\uffef“”‘’—…·!-/:-@\[-`{-~]/;

/**
 * 2-char auto-closed CJK & ASCII bracket/quote pairs committed as a single
 * `insertText` / composition payload by Microsoft Pinyin, Sogou, WeType, etc.
 * When inserted at a collapsed caret, the caret belongs *inside* the pair
 * (`sel.from + 1`, e.g. `（|）`), NOT outside (`sel.from + 2`, `（）|`).
 */
const WINDOWS_PAIRED_PUNCT = new Set([
  '（）',
  '【】',
  '《》',
  '“”',
  '‘’',
  '「」',
  '『』',
  '〈〉',
  '()',
  '[]',
  '{}',
  '""',
  "''",
]);

export function computeWindowsPunctCaretOffset(data: string): number {
  if (WINDOWS_PAIRED_PUNCT.has(data)) return 1;
  return data.length;
}

/**
 * #961 — Some Windows Chinese IMEs (清风, 搜狗五笔, 冰凌) implement auto-paired
 * quotes/brackets by committing the 2-char pair (`“”` / `""`) AND immediately
 * emitting a synthetic `ArrowLeft` key to place the caret between them.
 * Because SoloMD already places the caret at `from + 1` (`“|”`), that trailing
 * synthetic `ArrowLeft` pushes the caret to the LEFT of the opening quote (`|“”`).
 * Swallow an unmodified `ArrowLeft` arriving within 120ms while the caret is
 * still sitting right inside the just-inserted pair.
 */
export const SYNTHETIC_PAIRED_ARROW_LEFT_WINDOW_MS = 120;

export function shouldSwallowSyntheticPairedArrowLeft(
  key: string,
  hasModifiers: boolean,
  caretEmpty: boolean,
  caretHead: number,
  lastPairedSnap: { pos: number; at: number } | null,
  nowMs: number,
): boolean {
  if (key !== 'ArrowLeft' || hasModifiers || !caretEmpty || !lastPairedSnap) {
    return false;
  }
  if (caretHead !== lastPairedSnap.pos) return false;
  return nowMs - lastPairedSnap.at <= SYNTHETIC_PAIRED_ARROW_LEFT_WINDOW_MS;
}

// Shared per-editor-instance bridge between `beforeinput` paired-quote dispatch
// and the transactionFilter / keydown handler inside `imeCompositionGuard`.
interface WindowsPunctGuardState {
  lastPunctInsert: { pos: number; at: number } | null;
  lastPairedSnap: { pos: number; at: number } | null;
}

export function shouldInterceptWindowsCjkPunctuation(
  isWindows: boolean,
  isComposing: boolean,
  inputType: string,
  data: string | null | undefined,
): boolean {
  if (!isWindows || isComposing) return false;
  if (
    inputType !== 'insertText' &&
    inputType !== 'insertReplacementText' &&
    inputType !== 'insertFromComposition'
  ) {
    return false;
  }
  if (!data || data.length === 0 || data.length > 4) return false;
  return WINDOWS_PUNCT_RE.test(data);
}

/**
 * Feedback 2026-12-03 #1 / #693 / #705 — Guard against Windows 11 WebView2
 * (TSF `beforeinput`, `compositionend` / `DOMObserver`, and `EditContext`)
 * jumping the caret +1 character past pre-existing text after inserting CJK or
 * ASCII punctuation (`、` `，` `。` `（）` `【】` `“”` etc.) in the middle of
 * existing text (including unordered list items with `BulletWidget`).
 *
 * Works at the CodeMirror `EditorState.transactionFilter` layer so it catches
 * ALL input paths:
 *  - Layer 1A: pure insertion `[P, P] -> punct` where reported caret overshoots
 *    into pre-existing text (`head > expectedPos`) or past a paired bracket (`（）|`);
 *  - Layer 1B: TSF overlap replacement `[P, P+1] -> punct + nextChar` where
 *    TSF re-emits the following character and parks the caret after it;
 *  - Layer 2: stray unattributed `select` echo within 260ms (covering both
 *    next-tick TSF `selectionchange` and the 180ms `imeSafeFlushEffect` rebuild).
 */
export function createWindowsPunctuationCaretGuard(
  isWindows: boolean = isWindowsImeHost,
  sharedState?: WindowsPunctGuardState,
): Extension {
  if (!isWindows) return [];
  const state: WindowsPunctGuardState = sharedState ?? {
    lastPunctInsert: null,
    lastPairedSnap: null,
  };
  // Exceeds holdImeFreeze's 180ms post-composition flush timer so a DOM
  // decoration rebuild echo at 180ms is still caught.
  const STRAY_SELECT_WINDOW_MS = 260;

  return [
    EditorView.domEventHandlers({
      keydown(event: KeyboardEvent, view: EditorView) {
        // Ignore synthetic Windows IME `Process` / keyCode 229 / composing events so a
        // trailing TSF key event never disarms the stray-select guard.
        if (event.isComposing || event.key === 'Process' || event.keyCode === 229) return false;
        // #961 — Swallow trailing synthetic `ArrowLeft` emitted by Windows IMEs
        // (清风 / 搜狗五笔 / 冰凌) right after committing an auto-paired quote/bracket
        // when we already placed the caret inside the pair. Keep `lastPunctInsert`
        // armed so Layer 2's 260ms stray-selection guard still covers the post-IME flush.
        const main = view.state.selection.main;
        const hasMod = event.shiftKey || event.ctrlKey || event.altKey || event.metaKey;
        if (
          shouldSwallowSyntheticPairedArrowLeft(
            event.key,
            hasMod,
            main.empty,
            main.head,
            state.lastPairedSnap,
            Date.now(),
          )
        ) {
          event.preventDefault();
          state.lastPairedSnap = null;
          return true;
        }
        // Explicit keyboard navigation (e.g. ArrowRight immediately after punctuation)
        // must never be mistaken for a stray TSF selection echo.
        state.lastPunctInsert = null;
        state.lastPairedSnap = null;
        return false;
      },
      mousedown() {
        state.lastPunctInsert = null;
        state.lastPairedSnap = null;
        return false;
      },
      pointerdown() {
        state.lastPunctInsert = null;
        state.lastPairedSnap = null;
        return false;
      },
    }),
    EditorState.transactionFilter.of((tr): Transaction | readonly TransactionSpec[] => {
      // Layer 2: Drop stray non-pointer/non-keyboard +1/+2 caret echo immediately
      // following a Windows punctuation insertion (Chromium/TSF selectionchange
      // fired 1 tick after beforeinput/compositionend or after imeSafeFlushEffect).
      if (!tr.docChanged && tr.selection && state.lastPunctInsert) {
        const now = Date.now();
        const recent = now - state.lastPunctInsert.at <= STRAY_SELECT_WINDOW_MS;
        const startMain = tr.startState.selection.main;
        const nextMain = tr.newSelection.main;
        const isExplicitUserMove =
          tr.isUserEvent('select.pointer') || tr.isUserEvent('select.keyboard');
        if (
          recent &&
          !isExplicitUserMove &&
          tr.startState.selection.ranges.length === 1 &&
          tr.newSelection.ranges.length === 1 &&
          startMain.empty &&
          nextMain.empty &&
          startMain.head === state.lastPunctInsert.pos &&
          nextMain.head > state.lastPunctInsert.pos &&
          nextMain.head <= state.lastPunctInsert.pos + 2
        ) {
          state.lastPunctInsert = null;
          return [];
        }
        if (!recent) state.lastPunctInsert = null;
        return tr;
      }

      if (!tr.docChanged || !tr.isUserEvent('input.type')) return tr;
      if (tr.startState.selection.ranges.length !== 1 || tr.newSelection.ranges.length !== 1) {
        return tr;
      }

      const startSel = tr.startState.selection.main;
      let changeCount = 0;
      let insFrom = -1;
      let insTo = -1;
      let insText = '';
      tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        changeCount += 1;
        insFrom = fromA;
        insTo = toA;
        insText = inserted.toString();
      });

      if (changeCount !== 1 || insText.length === 0 || insText.includes('\n')) {
        state.lastPunctInsert = null;
        state.lastPairedSnap = null;
        return tr;
      }

      // Layer 1B: Detect Windows TSF swallowing the character immediately after
      // the caret (`[P, P+1] -> punct + trailingChar`), landing the caret after
      // `trailingChar` (`原有、内|容` instead of `原有、|内容`).
      let effectivePunct = insText;
      let swallowedTrailing = false;
      if (
        startSel.empty &&
        insFrom === startSel.from &&
        insTo === startSel.to + 1 &&
        insText.length >= 2 &&
        insText.length <= 5
      ) {
        const trailing = tr.startState.sliceDoc(insFrom, insTo);
        if (trailing.length === 1 && insText.endsWith(trailing)) {
          effectivePunct = insText.slice(0, -1);
          swallowedTrailing = true;
        }
      } else if (insFrom < startSel.from || insTo > startSel.to) {
        state.lastPunctInsert = null;
        state.lastPairedSnap = null;
        return tr;
      }

      if (
        effectivePunct.length === 0 ||
        effectivePunct.length > 4 ||
        !WINDOWS_PUNCT_RE.test(effectivePunct)
      ) {
        state.lastPunctInsert = null;
        state.lastPairedSnap = null;
        return tr;
      }

      const expectedPos = insFrom + computeWindowsPunctCaretOffset(effectivePunct);
      const nextMain = tr.newSelection.main;
      const now = Date.now();
      state.lastPunctInsert = { pos: expectedPos, at: now };
      if (WINDOWS_PAIRED_PUNCT.has(effectivePunct)) {
        state.lastPairedSnap = { pos: expectedPos, at: now };
      } else {
        state.lastPairedSnap = null;
      }

      // Layer 1A / 1B: If TSF/DOMObserver/EditContext overshot the caret past
      // `expectedPos` (into pre-existing text after the inserted punctuation, or
      // outside an auto-paired `（）` bracket), snap it back to `expectedPos`.
      const hasTrailingDoc = expectedPos < tr.newDoc.length || swallowedTrailing;
      if (
        nextMain.empty &&
        nextMain.head > expectedPos &&
        nextMain.head <= expectedPos + 2 &&
        hasTrailingDoc
      ) {
        return [
          tr,
          {
            selection: EditorSelection.cursor(expectedPos),
            sequential: true,
          },
        ];
      }

      return tr;
    }),
  ];
}

/**
 * Tracks native composition events in editor state so StateField-based
 * decoration producers can also freeze during IME input. CodeMirror exposes
 * `view.composing` to ViewPlugins, but block widgets must be provided from a
 * StateField, where there is no EditorView.
 */
export interface ImeCompositionGuardOptions {
  /** Optional punctuation transform applied when typing punctuation (default off). */
  transformTyped?: (doc: string, pos: number, data: string) => string | null;
}

export function imeCompositionGuard(opts?: ImeCompositionGuardOptions): Extension {
  const sharedState: WindowsPunctGuardState = {
    lastPunctInsert: null,
    lastPairedSnap: null,
  };
  return [
    createWindowsPunctuationCaretGuard(isWindowsImeHost, sharedState),
    EditorView.domEventHandlers({
      compositionstart(_event, view) {
        holdImeFreeze(view, true);
        return false;
      },
      beforeinput(event: InputEvent, view) {
        if (
          shouldInterceptWindowsCjkPunctuation(
            isWindowsImeHost,
            event.isComposing,
            event.inputType,
            event.data,
          )
        ) {
          const rawData = event.data!;
          const transformed = opts?.transformTyped?.(
            view.state.doc.toString(),
            view.state.selection.main.from,
            rawData,
          );
          const data = transformed ?? rawData;
          event.preventDefault();
          const offset = computeWindowsPunctCaretOffset(data);
          // #436 — apply the punctuation to every selection range, not just
          // the main one. Dispatching against `selection.main` collapsed a
          // multi-cursor selection to a single caret on Windows.
          const spec = view.state.changeByRange((range) => ({
            changes: { from: range.from, to: range.to, insert: data },
            range: EditorSelection.cursor(range.from + offset),
          }));
          if (WINDOWS_PAIRED_PUNCT.has(data) && spec.selection.ranges.length === 1) {
            sharedState.lastPairedSnap = {
              pos: spec.selection.main.head,
              at: Date.now(),
            };
          } else {
            sharedState.lastPairedSnap = null;
          }
          view.dispatch({
            changes: spec.changes,
            selection: spec.selection,
            userEvent: 'input.type',
          });
          return true;
        }
        if (
          event.isComposing ||
          event.inputType === 'insertCompositionText' ||
          event.inputType === 'deleteCompositionText'
        ) {
          holdImeFreeze(view, true);
        } else if (
          (imeComposing || imeFreezeActive) &&
          (event.inputType === 'insertText' ||
            event.inputType === 'deleteContentBackward' ||
            event.inputType === 'deleteContentForward')
        ) {
          holdImeFreeze(view, false);
        }
        return false;
      },
      compositionend(_event, view) {
        imeComposing = false;
        holdImeFreeze(view, false);
        return false;
      },
      compositioncancel(_event, view) {
        imeComposing = false;
        holdImeFreeze(view, false);
        return false;
      },
    }),
  ];
}

/**
 * StateField companion to `frozenDuringComposition`. While composition is
 * active, keep the current DecorationSet and only map it through document
 * changes. When composition ends, return null so the caller can rebuild.
 */
export function frozenFieldDuringComposition(
  tr: Transaction,
  current: DecorationSet,
): DecorationSet | null {
  if (!imeComposing && !imeFreezeActive) return null;
  return current.map(tr.changes);
}
