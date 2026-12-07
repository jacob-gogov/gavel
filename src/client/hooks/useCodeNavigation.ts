import { useEffect, useRef } from 'react';

import { isLspPath } from '../../utils/lspPath';

/** An identifier in a new-side diff line, under the pointer. */
export interface CodeTarget {
  path: string;
  line: number;
  /** 0-based UTF-16 offset of the identifier's start in the line. */
  column: number;
  word: string;
  /** The identifier's text in the page. */
  range: Range;
}

// How long the pointer rests on an identifier before its hover opens, close to VS Code's feel.
export const HOVER_DELAY_MS = 500;
// How long the hover stays after the pointer leaves its identifier, so the pointer can cross the
// gap, or other code, on its way into the hover card.
export const LEAVE_DELAY_MS = 400;
const IDENTIFIER = /[\p{L}\p{N}_$]/u;
const HIGHLIGHT = 'gavel-code-link';
/** Elements under the pointer that keep the hover open, such as the hover card. */
export const KEEP_HOVER_ATTRIBUTE = 'data-code-hover';

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const hasModifier = (event: MouseEvent | KeyboardEvent) => (isMac ? event.metaKey : event.ctrlKey);

/** The identifier around `column` in `text`, as a half-open range. */
export function identifierAt(text: string, column: number): { start: number; end: number } | null {
  // A caret after the last character of a word still points at that word.
  const at = IDENTIFIER.test(text[column] ?? '') ? column : column - 1;
  if (at < 0 || !IDENTIFIER.test(text[at] ?? '')) return null;
  let start = at;
  let end = at + 1;
  while (start > 0 && IDENTIFIER.test(text[start - 1] ?? '')) start -= 1;
  while (end < text.length && IDENTIFIER.test(text[end] ?? '')) end += 1;
  return { start, end };
}

/**
 * The UTF-16 offset in `code`'s text of a caret at `offset` in `node`. Highlighting splits a
 * line into token and word-diff spans, so the offset counts the text of every span before it.
 */
export function columnIn(code: Element, node: Node, offset: number): number {
  const range = document.createRange();
  range.setStart(code, 0);
  range.setEnd(node, offset);
  return range.toString().length;
}

/** A range over `code`'s text from `start` to `end`, across its spans. */
export function rangeIn(code: Element, start: number, end: number): Range {
  const range = document.createRange();
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  let seen = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (seen <= start && start <= seen + length) range.setStart(node, start - seen);
    if (seen <= end && end <= seen + length) {
      range.setEnd(node, end - seen);
      break;
    }
    seen += length;
  }
  return range;
}

function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  // Safari has only the older, nonstandard form.
  if (document.caretPositionFromPoint) {
    const caret = document.caretPositionFromPoint(x, y);
    return caret && { node: caret.offsetNode, offset: caret.offset };
  }
  const range = document.caretRangeFromPoint(x, y);
  return range && { node: range.startContainer, offset: range.startOffset };
}

/** The identifier at a point of the page, when it is in a TypeScript or JavaScript diff line. */
export function codeTargetAt(element: Element, x: number, y: number): CodeTarget | null {
  const row = element.closest<HTMLElement>('[data-lsp-line]');
  const path = row?.closest<HTMLElement>('[data-file-path]')?.dataset.filePath;
  // The sign cell comes first and the code last; only the code counts.
  const code = row?.lastElementChild;
  if (!row || !path || !code || !isLspPath(path)) return null;
  const caret = caretAt(x, y);
  if (!caret || !code.contains(caret.node)) return null;
  const text = code.textContent ?? '';
  const word = identifierAt(text, columnIn(code, caret.node, caret.offset));
  if (!word) return null;
  const range = rangeIn(code, word.start, word.end);
  // The caret snaps to the nearest text, even from the blank space after a line.
  const inside = [...range.getClientRects()].some(
    (rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom,
  );
  if (!inside) return null;
  return {
    path,
    line: Number(row.dataset.lspLine),
    column: word.start,
    word: text.slice(word.start, word.end),
    range,
  };
}

function sameTarget(a: CodeTarget | null, b: CodeTarget | null): boolean {
  return a?.path === b?.path && a?.line === b?.line && a?.column === b?.column;
}

interface CodeNavigationHandlers {
  enabled: boolean;
  /** The pointer rested on an identifier. */
  onHover: (target: CodeTarget) => void;
  /** The pointer left the identifier it rested on and the hover, or Escape closed the hover. */
  onLeave: () => void;
  onDefinition: (target: CodeTarget) => void;
  onReferences: (target: CodeTarget) => void;
}

/**
 * Hover, Cmd+click (Ctrl+click elsewhere), and Shift+F12 on identifiers in new-side diff lines.
 * It listens on the document, so the diff lines need only their `data-lsp-line` attribute.
 */
export function useCodeNavigation(handlers: CodeNavigationHandlers) {
  const latest = useRef(handlers);
  latest.current = handlers;
  const { enabled } = handlers;

  useEffect(() => {
    if (!enabled) return;
    // The identifier under the pointer, and the one whose hover is showing or loading.
    let target: CodeTarget | null = null;
    let shown: CodeTarget | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let leaveTimer: ReturnType<typeof setTimeout> | undefined;
    let modifier = false;

    const underline = () => {
      const show = modifier && target !== null;
      if ('highlights' in CSS) {
        if (show) CSS.highlights.set(HIGHLIGHT, new Highlight(target!.range));
        else CSS.highlights.delete(HIGHLIGHT);
      }
      document.documentElement.toggleAttribute('data-code-link', show);
    };

    const leave = () => {
      clearTimeout(leaveTimer);
      leaveTimer = undefined;
      shown = null;
      latest.current.onLeave();
    };

    const setTarget = (next: CodeTarget | null) => {
      if (sameTarget(target, next)) return;
      clearTimeout(timer);
      target = next;
      underline();
      if (shown && sameTarget(shown, next)) {
        // Back on the shown identifier before the hover closed.
        clearTimeout(leaveTimer);
        leaveTimer = undefined;
        return;
      }
      if (shown && leaveTimer === undefined) leaveTimer = setTimeout(leave, LEAVE_DELAY_MS);
      if (next) {
        timer = setTimeout(() => {
          clearTimeout(leaveTimer);
          leaveTimer = undefined;
          shown = next;
          latest.current.onHover(next);
        }, HOVER_DELAY_MS);
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      modifier = hasModifier(event);
      const element = event.target as Element;
      if (element.closest(`[${KEEP_HOVER_ATTRIBUTE}]`)) {
        // On the hover card: it stays, and leaving it starts the delay again.
        clearTimeout(timer);
        clearTimeout(leaveTimer);
        leaveTimer = undefined;
        target = shown;
        return;
      }
      setTarget(codeTargetAt(element, event.clientX, event.clientY));
      underline();
    };

    const onClick = (event: MouseEvent) => {
      if (!hasModifier(event)) return;
      const clicked = codeTargetAt(event.target as Element, event.clientX, event.clientY);
      if (!clicked) return;
      event.preventDefault();
      event.stopPropagation();
      latest.current.onDefinition(clicked);
    };

    const onKey = (event: KeyboardEvent) => {
      modifier = hasModifier(event);
      underline();
      if (event.type !== 'keydown' || !target) return;
      if (event.key === 'F12' && event.shiftKey) {
        event.preventDefault();
        latest.current.onReferences(target);
      }
    };

    // Escape closes an open hover and nothing else, so it is caught before any other listener.
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !shown) return;
      event.stopPropagation();
      clearTimeout(timer);
      leave();
    };

    // A scroll moves the code away from the hover, so it closes at once. A scroll inside the
    // card is the reader going through a long hover.
    const onScroll = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(`[${KEEP_HOVER_ATTRIBUTE}]`)) {
        return;
      }
      clearTimeout(timer);
      target = null;
      underline();
      if (shown) leave();
    };

    document.addEventListener('pointermove', onPointerMove);
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('keydown', onEscape, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey);
    document.addEventListener('keyup', onKey);
    return () => {
      clearTimeout(timer);
      clearTimeout(leaveTimer);
      modifier = false;
      target = null;
      shown = null;
      underline();
      document.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('keydown', onEscape, true);
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('keyup', onKey);
    };
  }, [enabled]);
}
