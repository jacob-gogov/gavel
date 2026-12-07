import { describe, expect, it, vi } from 'vitest';

import type { CommentThread, DiffLine, LineNumber } from '../../types/diff';

import { guideMarkFor, guideStepTitle, isGuideThread, type GuideSteps } from './GuideStepsContext';

const message = (body: string, origin?: 'agent' | 'user') => ({
  id: `m-${body.length}`,
  body,
  createdAt: '2026-12-07T00:00:00Z',
  updatedAt: '2026-12-07T00:00:00Z',
  ...(origin ? { origin } : {}),
});

const lineThread = (
  id: string,
  line: LineNumber,
  options: { file?: string; side?: 'old' | 'new'; origin?: 'agent' | 'user' } = {},
): CommentThread => ({
  id,
  file: options.file ?? 'src/a.ts',
  line,
  side: options.side ?? 'new',
  createdAt: '2026-12-07T00:00:00Z',
  updatedAt: '2026-12-07T00:00:00Z',
  messages: [message(`Note ${id}.`, options.origin ?? 'agent')],
});

const added = (newLineNumber: number): DiffLine => ({ type: 'add', content: '', newLineNumber });
const deleted = (oldLineNumber: number): DiffLine => ({
  type: 'delete',
  content: '',
  oldLineNumber,
});

describe('isGuideThread', () => {
  it('takes a thread the agent started, and leaves out the reviewer’s and review-scope ones', () => {
    expect(isGuideThread(lineThread('a', 3))).toBe(true);
    expect(isGuideThread(lineThread('b', 3, { origin: 'user' }))).toBe(false);
    expect(
      isGuideThread({
        id: 'c',
        scope: 'review',
        createdAt: '',
        updatedAt: '',
        messages: [message('All tabs.', 'agent')],
      }),
    ).toBe(false);
  });
});

describe('guideStepTitle', () => {
  it('names a step by the first sentence of its note, as plain text', () => {
    const thread = lineThread('a', 3);
    thread.messages[0]!.body =
      'Start here: `getRows` loads [the rows](#thread=b). The mapper filters them.\n\nNext: more.';
    expect(guideStepTitle(thread)).toBe('Start here: getRows loads the rows.');
  });

  it('keeps a first line that has no sentence end', () => {
    const thread = lineThread('a', 3);
    thread.messages[0]!.body = 'The loader\nreturns deleted rows';
    expect(guideStepTitle(thread)).toBe('The loader');
  });
});

describe('guideMarkFor', () => {
  const guide = (steps: CommentThread[], activeId: string | null): GuideSteps => ({
    steps,
    activeId,
    select: vi.fn(),
  });

  it('marks each line of a step, numbered by its place in the guide', () => {
    const steps = [lineThread('a', 3), lineThread('b', [10, 12])];
    const g = guide(steps, null);
    expect(guideMarkFor(g, 'src/a.ts', added(11))).toMatchObject({ number: 2, active: false });
    expect(guideMarkFor(g, 'src/a.ts', added(13))).toBeUndefined();
    expect(guideMarkFor(g, 'src/b.ts', added(3))).toBeUndefined();
  });

  it('prefers the selected step where steps share a line, and selects through the guide', () => {
    const steps = [lineThread('a', 3), lineThread('b', 3)];
    const g = guide(steps, 'b');
    const mark = guideMarkFor(g, 'src/a.ts', added(3));
    expect(mark).toMatchObject({ number: 2, active: true });
    mark?.select();
    expect(g.select).toHaveBeenCalledWith('b');
  });

  it('matches a step only on its own side', () => {
    const g = guide([lineThread('a', 5, { side: 'old' })], null);
    expect(guideMarkFor(g, 'src/a.ts', deleted(5))).toMatchObject({ number: 1 });
    expect(guideMarkFor(g, 'src/a.ts', added(5))).toBeUndefined();
    expect(guideMarkFor(g, 'src/a.ts', deleted(5), 'new')).toBeUndefined();
  });

  it('marks nothing without the guide', () => {
    expect(guideMarkFor(null, 'src/a.ts', added(3))).toBeUndefined();
  });
});
