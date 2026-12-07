import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommentThread, DiffSelection } from '../../types/diff';

import { writeReviewLocation } from '../utils/reviewNavigation';

import { useCommentLinks } from './useCommentLinks';

const thread = (id: string, extra: Partial<CommentThread> = {}): CommentThread =>
  ({
    id,
    file: 'src/a.ts',
    line: 4,
    side: 'new',
    createdAt: '',
    updatedAt: '',
    messages: [],
    ...extra,
  }) as CommentThread;

const current: DiffSelection = { baseCommitish: 'base', targetCommitish: '.', reviewName: 'here' };
const other: DiffSelection = { baseCommitish: 'base', targetCommitish: '.', reviewName: 'there' };

function setup(overrides: { threads?: CommentThread[]; jumps?: boolean } = {}) {
  const calls = {
    // As the App's openReviewFromTab does.
    switchReview: vi.fn((selection: DiffSelection) =>
      writeReviewLocation({ ...selection, retained: true }),
    ),
    canShowLine: vi.fn(() => overrides.jumps ?? true),
    jumpToLine: vi.fn(),
    jumpToThread: vi.fn(),
    openFile: vi.fn<(filePath: string) => void>(),
    jumpToFileThread: vi.fn<(filePath: string, threadId: string) => void>(),
    focusInConversation: vi.fn<(threadId: string) => void>(),
  };
  const props = {
    ready: true,
    currentSelection: current,
    reviews: [{ selection: current }, { selection: other }],
    threads: overrides.threads ?? [thread('t1'), thread('t2', { line: [7, 9] })],
    filePaths: ['src/a.ts'],
    ...calls,
  };
  const hook = renderHook((p: typeof props) => useCommentLinks(p), { initialProps: props });
  return { ...hook, calls, props };
}

describe('useCommentLinks', () => {
  beforeEach(() => window.history.replaceState(null, '', '/?review=here#gavel-token=k'));
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('jumps to a thread in the same history entry, leaving the access token out', () => {
    const { result, calls } = setup();
    const before = window.history.length;
    act(() => result.current.follow('#thread=t2', {}));
    // One jump for the line and its comment card, so the view scrolls once, to the card.
    expect(calls.jumpToThread).toHaveBeenCalledWith(
      { kind: 'line', filePath: 'src/a.ts', side: 'new', lineNumber: [7, 9] },
      't2',
    );
    expect(calls.jumpToLine).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('#thread=t2');
    expect(window.history.length).toBe(before);
  });

  it('opens review-wide threads, and threads whose line cannot be shown, in Conversation', () => {
    const { result, calls } = setup({
      threads: [
        thread('general', { scope: 'review', file: undefined, line: undefined }),
        thread('t1'),
      ],
      jumps: false,
    });
    act(() => result.current.follow('#thread=general'));
    act(() => result.current.follow('#thread=t1'));
    expect(calls.focusInConversation.mock.calls).toEqual([['general'], ['t1']]);
    expect(result.current.notice).toBeNull();
  });

  it('opens a file thread at its file, or in Conversation when the diff lacks the file', () => {
    const { result, calls } = setup({
      threads: [
        thread('whole', { scope: 'file', line: undefined, side: undefined }),
        thread('gone', { scope: 'file', file: 'src/gone.ts', line: undefined, side: undefined }),
      ],
    });
    act(() => result.current.follow('#thread=whole'));
    act(() => result.current.follow('#thread=gone'));
    expect(calls.jumpToFileThread).toHaveBeenCalledWith('src/a.ts', 'whole');
    expect(calls.focusInConversation.mock.calls).toEqual([['gone']]);
    expect(calls.jumpToThread).not.toHaveBeenCalled();
  });

  it('opens a file, or jumps to a line in it', () => {
    const { result, calls } = setup();
    act(() => result.current.follow('#file=src/a.ts'));
    expect(calls.openFile).toHaveBeenCalledWith('src/a.ts');
    expect(calls.jumpToThread).not.toHaveBeenCalled();
    act(() => result.current.follow('#file=src/a.ts&line=40-52&side=old'));
    expect(calls.jumpToLine).toHaveBeenCalledWith({
      kind: 'line',
      filePath: 'src/a.ts',
      side: 'old',
      lineNumber: 52,
    });
    expect(window.location.hash).toBe('#file=src/a.ts&line=40-52&side=old');
  });

  it('opens only the destination line of a wide range', () => {
    const { result, calls } = setup();
    act(() => result.current.follow(`#file=src/a.ts&line=1-${Number.MAX_SAFE_INTEGER}`));
    const anchor = {
      kind: 'line',
      filePath: 'src/a.ts',
      side: 'new',
      lineNumber: Number.MAX_SAFE_INTEGER,
    };
    expect(calls.canShowLine).toHaveBeenCalledWith(anchor);
    expect(calls.jumpToLine).toHaveBeenCalledWith(anchor);
    expect(window.location.hash).toBe(`#file=src/a.ts&line=1-${Number.MAX_SAFE_INTEGER}`);
  });

  it.each([
    ['#thread=t9', 'No comment "t9" in this review.'],
    ['#file=src/b.ts', '"src/b.ts" is not in this review.'],
    ['?review=nope#thread=t1', 'No review named "nope".'],
    [
      '#file=src/a.ts&side=left',
      `Can't follow this link: its side, "left", is neither old nor new.`,
    ],
  ])('reports %s without touching history', (href, notice) => {
    const { result, calls } = setup();
    const before = window.location.href;
    act(() => result.current.follow(href, {}));
    expect(result.current.notice).toBe(notice);
    expect(window.location.href).toBe(before);
    expect(calls.switchReview).not.toHaveBeenCalled();
    act(() => result.current.dismissNotice());
    expect(result.current.notice).toBeNull();
  });

  it('reports a line that the diff cannot show, without touching history', () => {
    const { result, calls } = setup({ jumps: false });
    const before = window.location.href;
    act(() => result.current.follow('#file=src/a.ts&line=40-52', {}));
    expect(window.location.href).toBe(before);
    expect(calls.jumpToLine).not.toHaveBeenCalled();
    expect(result.current.notice).toBe('Lines 40-52 of "src/a.ts" are not in this diff.');
    act(() => result.current.follow('#file=src/a.ts&line=40'));
    expect(result.current.notice).toBe('Line 40 of "src/a.ts" is not in this diff.');
  });

  it('switches review, then jumps once that review has loaded', () => {
    const { result, calls, rerender, props } = setup();
    const before = window.history.length;
    act(() => result.current.follow('?review=there#thread=t5', {}));
    expect(calls.switchReview).toHaveBeenCalledWith(other);
    expect(window.location.search).toBe('?review=there');
    expect(window.location.hash).toBe('#thread=t5');
    expect(window.history.length).toBe(before);
    // The App shows the new review's comments only after loading them.
    rerender({ ...props, ready: false });
    expect(calls.jumpToThread).not.toHaveBeenCalled();
    rerender({ ...props, ready: true, currentSelection: other, threads: [thread('t5')] });
    expect(calls.jumpToThread).toHaveBeenCalledWith(
      expect.objectContaining({ lineNumber: 4 }),
      't5',
    );
  });

  it('resolves a relative link in another review against that review', () => {
    const { result, calls } = setup();
    act(() => result.current.follow('#thread=t5', { review: other }));
    expect(calls.switchReview).toHaveBeenCalledWith(other);
  });

  it('follows no relative link written in a deleted review, and says why', () => {
    const { result, calls } = setup();
    act(() => result.current.follow('#thread=t5', { review: other, deleted: true }));
    expect(calls.switchReview).not.toHaveBeenCalled();
    expect(calls.jumpToThread).not.toHaveBeenCalled();
    expect(result.current.notice).toMatch(/deleted/);
    expect(window.location.search).toBe('?review=here');
  });

  it('follows the page URL on load and when the reader changes its fragment', async () => {
    window.history.replaceState(null, '', '/?review=here#thread=t2');
    const { calls } = setup();
    expect(calls.jumpToThread).toHaveBeenCalledWith(
      expect.objectContaining({ lineNumber: [7, 9] }),
      't2',
    );
    await act(async () => {
      window.history.pushState(null, '', '#thread=t1');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(calls.jumpToThread).toHaveBeenLastCalledWith(
      expect.objectContaining({ lineNumber: 4 }),
      't1',
    );
  });

  it('opens only the destination line when a range is pasted in the page URL', () => {
    window.history.replaceState(
      null,
      '',
      `/?review=here#file=src/a.ts&line=1-${Number.MAX_SAFE_INTEGER}`,
    );
    const { calls } = setup();
    expect(calls.jumpToLine).toHaveBeenCalledWith({
      kind: 'line',
      filePath: 'src/a.ts',
      side: 'new',
      lineNumber: Number.MAX_SAFE_INTEGER,
    });
  });

  it('clears an earlier notice when a later link works', () => {
    const { result } = setup();
    act(() => result.current.follow('#thread=t9'));
    act(() => result.current.follow('#thread=t1'));
    expect(result.current.notice).toBeNull();
  });
});
