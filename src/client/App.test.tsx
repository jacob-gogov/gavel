import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { HotkeysProvider } from 'react-hotkeys-hook';
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import '@testing-library/jest-dom';

import { mockFetch } from '../../vitest.setup';
import type { DiffCommentThread, DiffResponse } from '../types/diff';
import type { ClientWatchState } from '../types/watch';
import { DiffMode } from '../types/watch';
import { createDiffSelection, getDiffSelectionKey } from '../utils/diffSelection';

import App from './App';
import { MEDIA_QUERIES } from './constants/breakpoints';
import { draftKey } from './hooks/useCommentDrafts';
import { useDiffComments } from './hooks/useDiffComments';
import { useFileWatch } from './hooks/useFileWatch';
import { MockWebSocket } from './utils/liveConnection.testing';
import { useViewedFiles } from './hooks/useViewedFiles';
import { useViewport } from './hooks/useViewport';
import {
  readClientSettings,
  resetClientSettingsForTests,
  saveClientSettings,
} from './services/userSettings';

// Settings and About sit in the header's More menu.
async function openFromMore(name: 'Settings' | 'About') {
  fireEvent.click(await screen.findByRole('button', { name: 'More' }));
  fireEvent.click(await screen.findByRole('button', { name }));
}

// The diff layout and whitespace options open first in Settings, at the top of Appearance.
async function openDiffSettings() {
  await openFromMore('Settings');
}

// Mock the useViewport hook
vi.mock('./hooks/useViewport', () => ({
  useViewport: vi.fn(() => ({ isMobile: false, isDesktop: true })),
}));

// Mock the useDiffComments hook
vi.mock('./hooks/useDiffComments', () => ({
  useDiffComments: vi.fn(() => ({
    deletedComments: [],
    restoreComment: vi.fn(),
    threads: mockComments,
    addThread: vi.fn(),
    addReviewThread: vi.fn(),
    toggleThreadResolved: vi.fn(),
    removeThread: vi.fn(),
    removeMessage: vi.fn(),
    replyToThread: vi.fn(),
    updateMessage: vi.fn(),
    clearAllComments: mockClearAllComments,
    generateThreadPrompt: vi.fn(),
    generateAllCommentsPrompt: mockGenerateAllCommentsPrompt,
  })),
}));

// Mock the useViewedFiles hook
const mockClearViewedFiles = vi.fn();
const mockToggleFileViewed = vi.fn();
let mockViewedFiles = new Set<string>();
let mockChangedSinceViewedFiles = new Set<string>();
let mockHasLoadedInitialViewedFiles = true;
vi.mock('./hooks/useViewedFiles', () => ({
  useViewedFiles: vi.fn(() => ({
    viewedFiles: mockViewedFiles,
    changedSinceViewedFiles: mockChangedSinceViewedFiles,
    hasLoadedInitialViewedFiles: mockHasLoadedInitialViewedFiles,
    toggleFileViewed: mockToggleFileViewed,
    isFileContentChanged: vi.fn(),
    getViewedFileRecord: vi.fn(),
    clearViewedFiles: mockClearViewedFiles,
  })),
}));

const mockWatchState: ClientWatchState = {
  isWatchEnabled: true,
  diffMode: DiffMode.DEFAULT,
  shouldReload: false,
  isReloading: false,
  lastChangeTime: null,
  lastChangeType: null,
  connectionStatus: 'connected',
};

vi.mock('./hooks/useFileWatch', () => ({
  useFileWatch: vi.fn((onReload?: () => Promise<void>) => ({
    shouldReload: mockWatchState.shouldReload,
    isConnected: true,
    error: null,
    reload: vi.fn(async () => {
      if (onReload) {
        await onReload();
      }
      mockWatchState.shouldReload = false;
      mockWatchState.lastChangeType = null;
    }),
    watchState: mockWatchState,
  })),
}));

// Mock navigator.sendBeacon
Object.defineProperty(navigator, 'sendBeacon', {
  writable: true,
  value: vi.fn(),
});

// Mock window.confirm
const mockConfirm = vi.fn();
Object.defineProperty(window, 'confirm', {
  writable: true,
  value: mockConfirm,
});

Object.defineProperty(window, 'WebSocket', { writable: true, value: MockWebSocket });

let mockComments: DiffCommentThread[] = [];
const mockClearAllComments = vi.fn();
const mockGenerateAllCommentsPrompt = vi.fn(() => 'formatted prompt');

function createMockThread({
  id,
  filePath,
  line,
  body,
  author = 'User',
}: {
  id: string;
  filePath: string;
  line: number;
  body: string;
  author?: string;
}): DiffCommentThread {
  const timestamp = '2024-01-01T00:00:00.000Z';
  return {
    id,
    filePath,
    createdAt: timestamp,
    updatedAt: timestamp,
    position: { side: 'new', line },
    messages: [
      {
        id,
        body,
        author,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ],
  };
}

/** The review ops the page sent, each with the URL that carried it. */
const sentOps = () =>
  vi
    .mocked(global.fetch)
    .mock.calls.filter(([url]) => String(url).startsWith('/api/review-ops'))
    .flatMap(([url, init]) =>
      (JSON.parse(String(init?.body)) as { ops: object[] }).ops.map((op) => ({
        url: String(url),
        ...op,
      })),
    );

/** The base, target and base mode of the review whose comments the page shows. */
function commentContext(): string[] {
  const scope = vi.mocked(useDiffComments).mock.calls.at(-1)?.[0];
  const [, selection] = JSON.parse(scope ?? '[]') as string[];
  return selection?.split(':') ?? [];
}

const APPROVE_TITLE =
  'The agent addresses your comments, runs the required checks and reviews, then commits. (Shift+A)';

// Helper to render App with HotkeysProvider
const renderApp = () => {
  return render(
    <HotkeysProvider initiallyActiveScopes={['navigation']}>
      <App />
    </HotkeysProvider>,
  );
};

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  window.localStorage.clear();
  resetClientSettingsForTests();
  vi.unstubAllEnvs();
  MockWebSocket.instances = [];
  mockViewedFiles = new Set<string>();
  mockChangedSinceViewedFiles = new Set<string>();
  mockHasLoadedInitialViewedFiles = true;
  mockGenerateAllCommentsPrompt.mockClear();
});

const mockDiffResponse: DiffResponse = {
  commit: 'abcd123',
  baseCommitish: '123abcd',
  targetCommitish: 'HEAD',
  requestedBaseCommitish: 'HEAD^',
  requestedTargetCommitish: 'HEAD',
  files: [
    {
      path: 'test.ts',
      status: 'modified',
      additions: 5,
      deletions: 2,
      chunks: [],
    },
  ],
  ignoreWhitespace: false,
  isEmpty: false,
};

it('opens the detailed comparison picker and changes the diff only after Apply', async () => {
  mockFetch(mockDiffResponse, {
    specialOptions: [],
    commits: [],
    branches: [{ name: 'main', current: true }],
  });
  renderApp();
  fireEvent.click(await screen.findByRole('button', { name: /^Revision menu:/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Detailed...' }));
  expect(await screen.findByRole('heading', { name: 'Detailed Diff' })).toBeVisible();
  const diffRequests = () =>
    vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith('/api/diff'));
  const beforeSelection = diffRequests().length;
  fireEvent.click(screen.getByRole('button', { name: /^Base:/ }));
  fireEvent.click(screen.getByRole('button', { name: 'main (current)' }));
  expect(diffRequests()).toHaveLength(beforeSelection);
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
  await waitFor(() =>
    expect(
      diffRequests().some(([url]) => {
        const params = new URL(String(url), window.location.origin).searchParams;
        return params.get('base') === 'main' && params.get('target') === 'HEAD';
      }),
    ).toBe(true),
  );
  expect(screen.queryByRole('heading', { name: 'Detailed Diff' })).not.toBeInTheDocument();
});

it('filters stdin whitespace locally without replacing the canonical patch', async () => {
  vi.clearAllMocks();
  // The alignment budgets are wall-clock milliseconds, so a busy machine would change the result.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  onTestFinished(() => clock.mockRestore());
  mockComments = [];
  const response: DiffResponse = {
    ...mockDiffResponse,
    baseCommitish: 'stdin',
    targetCommitish: 'stdin',
    requestedBaseCommitish: 'stdin',
    requestedTargetCommitish: 'stdin',
    files: [
      {
        path: 'stdin.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        chunks: [
          {
            header: '@@ -1 +1 @@',
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: [
              { type: 'delete', content: 'const value = 1;', oldLineNumber: 1 },
              { type: 'add', content: '  const value = 1;  ', newLineNumber: 1 },
            ],
          },
        ],
      },
    ],
  };
  mockFetch(response);
  renderApp();
  await screen.findByText('Whitespace-only changes hidden');
  expect(document.querySelectorAll('[data-diff-line-row="true"]')).toHaveLength(0);
  const diffRequests = () =>
    vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith('/api/diff'));
  const requestsBefore = diffRequests().length;
  await openDiffSettings();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Ignore Whitespace' }));
  await waitFor(() =>
    expect(document.querySelectorAll('[data-diff-line-row="true"]').length).toBeGreaterThan(0),
  );
  expect(diffRequests()).toHaveLength(requestsBefore);
  expect(vi.mocked(useViewedFiles).mock.lastCall?.[4]).toEqual(response.files);
});

it('keeps unsent drafts of two different stdin patches apart', async () => {
  vi.clearAllMocks();
  mockComments = [];
  const response: DiffResponse = {
    ...mockDiffResponse,
    baseCommitish: 'stdin',
    targetCommitish: 'stdin',
    requestedBaseCommitish: 'stdin',
    requestedTargetCommitish: 'stdin',
  };
  const contextKey = JSON.stringify([
    response.repositoryId ?? 'default',
    getDiffSelectionKey(createDiffSelection('stdin', 'stdin')),
    response.commit,
  ]);
  const anchor = { kind: 'reply', threadId: 'thread-1' } as const;
  localStorage.setItem(
    `gavel:comment-drafts:${contextKey}:digest-a`,
    JSON.stringify({
      [draftKey(anchor)]: {
        anchor,
        body: 'For patch A',
        updatedAt: Date.now(),
      },
    }),
  );
  onTestFinished(() => localStorage.clear());
  const unsentDraftStatus = () =>
    document.getElementById('conversation-unread-status')?.textContent ?? '';

  mockFetch({ ...response, stdinDiffDigest: 'digest-a' });
  const patchA = renderApp();
  await waitFor(() => expect(unsentDraftStatus()).toContain('1 unsent draft'));
  patchA.unmount();

  mockFetch({ ...response, stdinDiffDigest: 'digest-b' });
  renderApp();
  await waitFor(() => expect(unsentDraftStatus()).toContain('No unread agent messages'));
  expect(unsentDraftStatus()).not.toContain('unsent draft');
});

it('moves a stdin draft from sessionStorage into the patch digest scope on load', async () => {
  vi.clearAllMocks();
  mockComments = [];
  const digest = 'b'.repeat(64);
  const response: DiffResponse = {
    ...mockDiffResponse,
    baseCommitish: 'stdin',
    targetCommitish: 'stdin',
    requestedBaseCommitish: 'stdin',
    requestedTargetCommitish: 'stdin',
    stdinDiffDigest: digest,
  };
  const contextKey = JSON.stringify([
    response.repositoryId ?? 'default',
    getDiffSelectionKey(createDiffSelection('stdin', 'stdin')),
    response.commit,
  ]);
  const anchor = { kind: 'reply', threadId: 'thread-1' } as const;
  const sourceKey = `gavel:comment-drafts:${contextKey}`;
  sessionStorage.setItem(
    sourceKey,
    JSON.stringify({
      [draftKey(anchor)]: { anchor, body: 'Typed before the upgrade', intent: 'comment' },
    }),
  );
  onTestFinished(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  mockFetch(response);
  renderApp();

  await waitFor(() =>
    expect(document.getElementById('conversation-unread-status')?.textContent).toContain(
      '1 unsent draft',
    ),
  );
  expect(sessionStorage.getItem(sourceKey)).toBeNull();
  expect(localStorage.getItem(`${sourceKey}:${digest}`)).toContain('Typed before the upgrade');
});

describe('App Component - Clear Comments Functionality', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockConfirm.mockReturnValue(false);
    mockFetch(mockDiffResponse);
  });

  it('keeps Conversation open when an empty general composer loses focus to a thread action', async () => {
    const root = createMockThread({
      id: 'general',
      filePath: 'test.ts',
      line: 1,
      body: 'General question',
    });
    mockComments = [
      {
        id: root.id,
        scope: 'review',
        createdAt: root.createdAt,
        updatedAt: root.updatedAt,
        messages: root.messages,
      },
    ];
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
    expect(screen.getByPlaceholderText('Comment or ask about this review…')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Collapse thread' }));
    expect(screen.getByRole('dialog', { name: 'Conversation' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand thread' })).toBeInTheDocument();
  });

  it('shows server-provided repository context on mobile', async () => {
    vi.mocked(useViewport).mockReturnValue({ isMobile: true, isDesktop: false });
    mockFetch({
      ...mockDiffResponse,
      reviewContext: {
        source: 'git',
        repositoryName: 'example-project',
        repositoryPath: '/worktrees/review',
        workingDirectory: '/worktrees/review/src',
        hostname: 'build-host',
      },
    });
    renderApp();
    expect(screen.queryByRole('region', { name: 'Review context' })).not.toBeInTheDocument();
    await openFromMore('About');
    expect(await screen.findByRole('region', { name: 'Review context' })).toBeVisible();
    expect(screen.getByText('example-project')).toBeVisible();
    expect(document.title).toBe(`example-project — gavel (${window.location.host})`);
    expect(screen.getByText('Files changed (1)')).toBeVisible();
    vi.mocked(useViewport).mockReturnValue({ isMobile: false, isDesktop: true });
  });

  it('opens Conversation before any comments exist', async () => {
    mockComments = [];
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
    expect(screen.getByRole('dialog', { name: 'Conversation' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Comment or ask about this review…')).toBeInTheDocument();
  });

  it('hides the review header while the diff scrolls down on a touch screen', async () => {
    const matchMedia = window.matchMedia.bind(window);
    const spy = vi.spyOn(window, 'matchMedia').mockImplementation((query) =>
      query === MEDIA_QUERIES.autoHideHeader
        ? ({
            matches: true,
            addEventListener: () => {},
            removeEventListener: () => {},
          } as unknown as MediaQueryList)
        : matchMedia(query),
    );
    try {
      renderApp();
      const settings = await screen.findByRole('button', { name: 'More' });
      const chrome = screen.getByTestId('review-chrome');
      const diff = screen.getByRole('main');
      Object.defineProperty(diff, 'scrollHeight', { value: 5000 });
      Object.defineProperty(diff, 'clientHeight', { value: 300 });
      Object.defineProperty(diff, 'scrollTop', { value: 200 });
      fireEvent.scroll(diff);
      expect(chrome).toHaveAttribute('data-hidden', 'true');
      act(() => settings.focus());
      expect(chrome).toHaveAttribute('data-hidden', 'false');
    } finally {
      spy.mockRestore();
    }
  });

  // The link notice sits in the header's toast stack, which hides with the header; a notice
  // that opened there would close itself after 8 seconds without being seen.
  it('shows the review header again when a link cannot be followed', async () => {
    const matchMedia = window.matchMedia.bind(window);
    const spy = vi.spyOn(window, 'matchMedia').mockImplementation((query) =>
      query === MEDIA_QUERIES.autoHideHeader
        ? ({
            matches: true,
            addEventListener: () => {},
            removeEventListener: () => {},
          } as unknown as MediaQueryList)
        : matchMedia(query),
    );
    try {
      renderApp();
      await screen.findByRole('button', { name: 'More' });
      const chrome = screen.getByTestId('review-chrome');
      const diff = screen.getByRole('main');
      Object.defineProperty(diff, 'scrollHeight', { value: 5000 });
      Object.defineProperty(diff, 'clientHeight', { value: 300 });
      Object.defineProperty(diff, 'scrollTop', { value: 200 });
      fireEvent.scroll(diff);
      expect(chrome).toHaveAttribute('data-hidden', 'true');

      act(() => {
        window.history.pushState(null, '', '#thread=nope');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });

      await waitFor(() =>
        expect(screen.getByRole('status', { name: 'Link not followed' })).toHaveTextContent(
          'No comment "nope"',
        ),
      );
      expect(chrome).toHaveAttribute('data-hidden', 'false');
    } finally {
      spy.mockRestore();
    }
  });

  it('highlights the sidebar row of the file at the top of the scrolled diff', async () => {
    const file = (path: string) => ({
      path,
      status: 'modified' as const,
      additions: 1,
      deletions: 1,
      chunks: [],
    });
    mockFetch({ ...mockDiffResponse, files: [file('first.ts'), file('second.ts')] });
    renderApp();
    const firstRow = (await screen.findByTitle('first.ts')).closest('[data-file-row]');
    const secondRow = screen.getByTitle('second.ts').closest('[data-file-row]');
    const diff = screen.getByRole('main');

    // first.ts spans 0–400 in the diff, second.ts 424–824
    let scrollTop = 0;
    const rect = (top: number, height: number) =>
      ({ top, bottom: top + height, height }) as DOMRect;
    const spy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this === diff) return rect(0, 600);
        if (this.dataset.filePath === 'first.ts') return rect(-scrollTop, 400);
        if (this.dataset.filePath === 'second.ts') return rect(424 - scrollTop, 400);
        return rect(0, 0);
      });
    const scrollTo = async (top: number) => {
      scrollTop = top;
      fireEvent.scroll(diff);
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    };
    try {
      await scrollTo(10);
      expect(firstRow).toHaveClass('file-tree-row-selected');
      expect(secondRow).not.toHaveClass('file-tree-row-selected');

      await scrollTo(500);
      expect(firstRow).not.toHaveClass('file-tree-row-selected');
      expect(secondRow).toHaveClass('file-tree-row-selected');
    } finally {
      spy.mockRestore();
    }
  });

  // The line cursor is where you are: clicking a comment or picking a file in the sidebar moves
  // it, and the sidebar highlights its file while that file is on screen.
  describe('the sidebar highlight follows the line cursor', () => {
    const file = (path: string) => ({
      path,
      status: 'modified' as const,
      additions: 1,
      deletions: 0,
      chunks: [
        {
          header: '@@ -0,0 +1 @@',
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 1,
          lines: [
            { type: 'add' as const, content: `const ${path.slice(0, -3)} = 1;`, newLineNumber: 1 },
          ],
        },
      ],
    });
    // first.ts spans 0–400 in the diff and second.ts 424–824, both inside the 0–900 view.
    const mockLayout = () => {
      const diff = screen.getByRole('main');
      const rect = (top: number, height: number) =>
        ({ top, bottom: top + height, height }) as DOMRect;
      const spy = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function (this: HTMLElement) {
          if (this === diff) return rect(0, 900);
          if (this.dataset.filePath === 'first.ts') return rect(0, 400);
          if (this.dataset.filePath === 'second.ts') return rect(424, 400);
          return rect(0, 0);
        });
      onTestFinished(() => spy.mockRestore());
    };
    const row = (path: string) => screen.getByTitle(path).closest('[data-file-row]');

    const cursorText = () =>
      Array.from(document.querySelectorAll('.keyboard-cursor'), (cell) => cell.textContent).join(
        ' ',
      );
    const renderTwoFiles = async () => {
      mockComments = [
        createMockThread({
          id: 'second-thread',
          filePath: 'second.ts',
          line: 1,
          body: 'Look here',
        }),
      ];
      mockFetch({ ...mockDiffResponse, files: [file('first.ts'), file('second.ts')] });
      renderApp();
      await screen.findByText('Look here');
      mockLayout();
    };

    // Focus also returns to a comment on its own (a closing panel restores it, the window
    // regains it), so only a click on a comment moves the cursor.
    it('leaves the cursor where it is when focus returns to a comment', async () => {
      await renderTwoFiles();
      fireEvent.keyDown(document.body, { key: 'j', code: 'KeyJ' });
      await waitFor(() => expect(row('first.ts')).toHaveClass('file-tree-row-selected'));

      const card = screen.getByText('Look here').closest<HTMLElement>('[data-comment-thread-id]')!;
      act(() => card.focus());

      expect(row('first.ts')).toHaveClass('file-tree-row-selected');
      expect(cursorText()).toContain('const first = 1;');
    });

    // The heading's own click handler stops propagation, so the cursor is placed on capture.
    it('moves to the file of a comment whose heading you click', async () => {
      await renderTwoFiles();
      fireEvent.keyDown(document.body, { key: 'j', code: 'KeyJ' });
      await waitFor(() => expect(row('first.ts')).toHaveClass('file-tree-row-selected'));

      fireEvent.click(screen.getByRole('button', { name: 'Expand thread' }));

      await waitFor(() => expect(row('second.ts')).toHaveClass('file-tree-row-selected'));
      expect(cursorText()).toContain('const second = 1;');
    });

    it('moves to the target of a link clicked inside a comment', async () => {
      mockComments = [
        createMockThread({
          id: 'second-thread',
          filePath: 'second.ts',
          line: 1,
          body: 'See [the first file](#file=first.ts&line=1)',
        }),
      ];
      mockFetch({ ...mockDiffResponse, files: [file('first.ts'), file('second.ts')] });
      renderApp();
      fireEvent.click(await screen.findByRole('button', { name: 'Expand thread' }));
      await screen.findByRole('link', { name: 'the first file' });
      mockLayout();

      fireEvent.click(screen.getByRole('link', { name: 'the first file' }));

      await waitFor(() => expect(cursorText()).toContain('const first = 1;'));
      // The comment's own placement must not land after the link's.
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
      expect(cursorText()).toContain('const first = 1;');
      expect(row('first.ts')).toHaveClass('file-tree-row-selected');
    });

    it('moves to the file whose first comment you jump to from the file list', async () => {
      await renderTwoFiles();

      fireEvent.click(screen.getByRole('button', { name: 'Jump to first comment in second.ts' }));

      await waitFor(() => expect(row('second.ts')).toHaveClass('file-tree-row-selected'));
      expect(cursorText()).toContain('const second = 1;');
    });

    // Every click clears the cursor first (App's capture handler), so a click on a comment has
    // to place it again after that.
    it('moves to the file of a comment you click', async () => {
      mockComments = [
        createMockThread({
          id: 'second-thread',
          filePath: 'second.ts',
          line: 1,
          body: 'Look here',
        }),
      ];
      mockFetch({ ...mockDiffResponse, files: [file('first.ts'), file('second.ts')] });
      renderApp();
      await screen.findByText('Look here');
      mockLayout();

      fireEvent.click(screen.getByText('Look here'));

      await waitFor(() => expect(row('second.ts')).toHaveClass('file-tree-row-selected'));
      expect(
        Array.from(document.querySelectorAll('.keyboard-cursor'), (cell) => cell.textContent).join(
          ' ',
        ),
      ).toContain('const second = 1;');
    });

    it('moves to the file you pick in the sidebar while the cursor is elsewhere on screen', async () => {
      mockComments = [
        createMockThread({
          id: 'second-thread',
          filePath: 'second.ts',
          line: 1,
          body: 'Look here',
        }),
      ];
      mockFetch({ ...mockDiffResponse, files: [file('first.ts'), file('second.ts')] });
      renderApp();
      await screen.findByText('Look here');
      mockLayout();
      fireEvent.click(screen.getByText('Look here'));
      await waitFor(() => expect(row('second.ts')).toHaveClass('file-tree-row-selected'));

      fireEvent.click(row('first.ts')!);

      await waitFor(() => expect(row('first.ts')).toHaveClass('file-tree-row-selected'));
      expect(row('second.ts')).not.toHaveClass('file-tree-row-selected');
    });
  });

  it('shows the author in the comments modal even when the review has one author', async () => {
    mockComments = [
      createMockThread({ id: 'test-1', filePath: 'test.ts', line: 10, body: 'User comment' }),
    ];
    mockFetch(mockDiffResponse);

    renderApp();

    fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));

    expect(await screen.findByRole('img', { name: 'User' })).toBeInTheDocument();
  });

  describe('Copy All Prompt Button', () => {
    it('should generate Copy All Prompt with requested and resolved diff context', async () => {
      mockComments = [
        createMockThread({ id: 'test-1', filePath: 'test.ts', line: 10, body: 'Test comment' }),
      ];
      mockFetch({
        ...mockDiffResponse,
        baseCommitish: 'abcdef1',
        targetCommitish: '1234567',
        requestedBaseCommitish: 'main',
        requestedTargetCommitish: 'feature/docs-update',
        requestedBaseMode: 'merge-base',
      });

      renderApp();

      fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
      fireEvent.click(await screen.findByText(/Copy All Prompt/));

      await waitFor(() => {
        expect(mockGenerateAllCommentsPrompt).toHaveBeenCalledWith({
          requestedBaseCommitish: 'main',
          requestedTargetCommitish: 'feature/docs-update',
          baseMode: 'merge-base',
          resolvedBaseCommitish: 'abcdef1',
          resolvedTargetCommitish: '1234567',
        });
      });
    });
    it('says when copying all comments fails', async () => {
      mockComments = [
        createMockThread({ id: 'test-1', filePath: 'test.ts', line: 10, body: 'Test comment' }),
      ];
      const writeText = vi
        .spyOn(navigator.clipboard, 'writeText')
        .mockRejectedValue(new Error('denied'));
      const execCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
      Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
      try {
        renderApp();
        fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
        const copy = await screen.findByTitle('Copy all 1 comments to AI coding agent');
        fireEvent.click(copy);
        await waitFor(() => expect(copy).toHaveTextContent('Copy failed'));
        expect(screen.getByRole('status', { name: 'Copy failed' })).toHaveTextContent(
          'The browser blocked clipboard access.',
        );
      } finally {
        writeText.mockRestore();
        if (execCommand) Object.defineProperty(document, 'execCommand', execCommand);
        else Reflect.deleteProperty(document, 'execCommand');
      }
    });

    it('keeps "Copied All!" for 2 s after the latest click', async () => {
      mockComments = [
        createMockThread({ id: 'test-1', filePath: 'test.ts', line: 10, body: 'Test comment' }),
      ];
      renderApp();
      fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
      const copy = await screen.findByTitle('Copy all 1 comments to AI coding agent');
      vi.useFakeTimers();
      try {
        const click = () =>
          act(async () => {
            fireEvent.click(copy);
          });
        await click();
        expect(copy).toHaveTextContent('Copied All!');
        act(() => vi.advanceTimersByTime(1500));
        await click();
        // The first click's reset would fire here, 2 s after it.
        act(() => vi.advanceTimersByTime(1000));
        expect(copy).toHaveTextContent('Copied All!');
        act(() => vi.advanceTimersByTime(1000));
        expect(copy).toHaveTextContent('Copy All Prompt (1)');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('Cleanup All Prompt Button', () => {
    it('should not show delete button when no comments exist', async () => {
      mockComments = [];

      renderApp();

      await waitFor(() => {
        // Cleanup All Prompt should not be visible without comments (dropdown doesn't exist)
        expect(screen.queryByText('Copy All Prompt')).not.toBeInTheDocument();
        expect(screen.queryByText('Cleanup All Prompt')).not.toBeInTheDocument();
      });
    });

    it('should show delete button when comments exist', async () => {
      mockComments = [
        createMockThread({ id: 'test-1', filePath: 'test.ts', line: 10, body: 'Test comment' }),
      ];

      renderApp();

      fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
      await waitFor(() => {
        // Find and click the dropdown toggle button (chevron)
        const dropdownToggle = screen.getByTitle('More options');
        fireEvent.click(dropdownToggle);
      });

      await waitFor(() => {
        expect(screen.getByText('Cleanup All Prompt')).toBeInTheDocument();
      });
    });

    it('should call clearAllComments immediately when delete button is clicked', async () => {
      mockComments = [
        createMockThread({ id: '1', filePath: 'test.ts', line: 10, body: 'Comment 1' }),
        createMockThread({ id: '2', filePath: 'test.ts', line: 20, body: 'Comment 2' }),
      ];

      renderApp();

      fireEvent.click(await screen.findByRole('button', { name: 'Conversation' }));
      await waitFor(() => {
        // First, open the dropdown
        const dropdownToggle = screen.getByTitle('More options');
        fireEvent.click(dropdownToggle);
      });

      await waitFor(() => {
        const deleteButton = screen.getByText('Cleanup All Prompt');
        fireEvent.click(deleteButton);
      });

      expect(mockClearAllComments).toHaveBeenCalled();
    });
  });

  describe('Clean flag on Startup', () => {
    it('leaves clearing comments to the server when clearComments flag is true', async () => {
      mockFetch({ ...mockDiffResponse, clearComments: true });

      renderApp();

      await waitFor(() => expect(mockClearViewedFiles).toHaveBeenCalled());
      expect(mockClearAllComments).not.toHaveBeenCalled();
    });

    it('should clear viewed files when clearComments flag is true in response', async () => {
      const responseWithClearFlag: DiffResponse = {
        ...mockDiffResponse,
        clearComments: true,
      };

      mockFetch(responseWithClearFlag);

      renderApp();

      await waitFor(() => {
        expect(mockClearViewedFiles).toHaveBeenCalled();
      });
    });

    it('should not clear comments when clearComments flag is false', async () => {
      const responseWithoutClearFlag: DiffResponse = {
        ...mockDiffResponse,
        clearComments: false,
      };

      mockFetch(responseWithoutClearFlag);

      renderApp();

      await waitFor(() => {
        expect(mockClearAllComments).not.toHaveBeenCalled();
      });
    });

    it('should not clear comments when clearComments flag is undefined', async () => {
      const responseWithoutFlag: DiffResponse = {
        ...mockDiffResponse,
        // clearComments is undefined
      };

      mockFetch(responseWithoutFlag);

      renderApp();

      await waitFor(() => {
        expect(mockClearAllComments).not.toHaveBeenCalled();
      });
    });

    it('hydrates comments from the server comment session on startup', async () => {
      const serverThreads = [
        createMockThread({
          id: 'imported-thread',
          filePath: 'test.ts',
          line: 10,
          body: 'Imported comment',
        }),
      ];

      vi.mocked(global.fetch).mockImplementation((input) => {
        const url = String(input);

        if (url.startsWith('/api/comments-json')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ version: 1, cursor: 'test:1', threads: serverThreads }),
          } as Response);
        }

        if (url.startsWith('/api/comments')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ success: true }),
          } as Response);
        }

        if (url === '/api/revisions') {
          return Promise.resolve({
            ok: true,
            json: async () => null,
          } as Response);
        }

        return Promise.resolve({
          ok: true,
          json: async () => mockDiffResponse,
          blob: async () => ({ size: 1024 }),
        } as Response);
      });

      renderApp();

      await waitFor(() => {
        expect(vi.mocked(useDiffComments).mock.lastCall?.[1]).toEqual(serverThreads);
      });

      expect(vi.mocked(global.fetch)).toHaveBeenCalledWith(
        `/api/comments-json?base=${mockDiffResponse.baseCommitish}&target=HEAD`,
        undefined,
      );
    });
  });
});

describe('App Component - Heartbeat Connection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockConfirm.mockReturnValue(false);
    mockFetch(mockDiffResponse);
  });

  it('opens the live connection on the direct API url when configured in development', async () => {
    vi.stubEnv('VITE_GAVEL_API_URL', 'http://localhost:4969');

    renderApp();

    await waitFor(() => {
      expect(MockWebSocket.instances[0]?.url).toMatch(/^ws:\/\/localhost:4969\/api\/live\?tab=/);
    });
  });
});

describe('App Component - Header display controls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockConfirm.mockReturnValue(false);
    mockFetch(mockDiffResponse);
  });

  // The file list shows the count; the header copy, shown only while the list was closed,
  // took header space the maintainer did not find worth it.
  it('leaves the files-viewed count out of the header, even with the file list closed', async () => {
    renderApp();
    const header = await screen.findByTestId('compact-review-header');
    await screen.findByText(/^\d+ \/ \d+ files viewed$/);
    const toggle = screen.getByRole('button', { name: 'Toggle file tree panel' });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'false'));

    expect(within(header).queryByRole('status', { name: 'Files viewed' })).toBeNull();
    expect(within(header).queryByText(/\d+\/\d+/)).toBeNull();
  });

  // useHeaderFit sets these attributes on the header as it narrows; happy-dom has no layout, so
  // only the wiring is checked here.
  it('hides the labels, the review name and the logo through the header fit attributes', async () => {
    renderApp();
    const header = await screen.findByTestId('compact-review-header');
    expect(header).toHaveClass('group/header');
    const conversation = within(header).getByRole('button', { name: 'Conversation' });
    expect(within(conversation).getByText('Conversation')).toHaveClass(
      'group-data-hide-labels/header:sr-only',
    );
    expect(within(header).getByRole('heading', { level: 1 })).toHaveClass(
      'group-data-hide-logo/header:sr-only',
    );
    const picker = await within(header).findByRole('button', { name: /^Revision menu/ });
    expect(picker.querySelector('code')).toHaveClass('group-data-hide-review-name/header:hidden');
  });

  // Touch screens give toolbar buttons a 44 px minimum width, wider than an icon alone.
  it('centers the icon of each header button wider than its content', async () => {
    mockWatchState.shouldReload = true;
    renderApp();
    const header = await screen.findByTestId('compact-review-header');
    for (const name of ['Toggle file tree panel', 'More', 'Conversation', 'Refresh']) {
      expect(within(header).getByRole('button', { name })).toHaveClass('justify-center');
    }
    mockWatchState.shouldReload = false;
  });

  it('switches between dark and light themes from the Settings button', async () => {
    renderApp();

    await openFromMore('Settings');
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Light' }));

    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute('data-theme', 'light');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Dark' }));

    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    });
  });
});

describe('App Component - Diff load errors', () => {
  it("shows the server's explanation when the diff fails to load", async () => {
    vi.mocked(global.fetch).mockImplementation(async (url) =>
      String(url).startsWith('/api/diff')
        ? ({
            ok: false,
            status: 500,
            json: async () => ({ error: '/home/u/.gavel/config.json is not valid JSON' }),
          } as Response)
        : ({ ok: false, status: 404, json: async () => ({}) } as Response),
    );

    renderApp();

    expect(
      await screen.findByText('/home/u/.gavel/config.json is not valid JSON'),
    ).toBeInTheDocument();
  });

  it('falls back to a generic message when the error page is not JSON', async () => {
    vi.mocked(global.fetch).mockImplementation(
      async () =>
        ({
          ok: false,
          status: 400,
          json: async () => {
            throw new SyntaxError("Unexpected token '<'");
          },
        }) as unknown as Response,
    );

    renderApp();

    expect(await screen.findByText('Failed to fetch diff data')).toBeInTheDocument();
  });
});

describe('App Component - Settings the browser refuses to keep', () => {
  afterEach(() => {
    delete (document as { cookie?: string }).cookie;
  });

  // The header's Settings button declares aria-haspopup="dialog".
  it('opens Settings as a dialog named Settings, with a named close button', async () => {
    mockFetch(mockDiffResponse);
    renderApp();
    await openFromMore('Settings');
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close settings' }));
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
  });

  // As About and Conversation do, so screen readers announce Settings when it opens. Its menu
  // item is gone by then, so focus goes back to the menu's button.
  it('moves focus into Settings when it opens and back to the More button when it closes', async () => {
    mockFetch(mockDiffResponse);
    renderApp();
    const button = await screen.findByRole('button', { name: 'More' });
    button.focus();
    fireEvent.click(button);
    const item = screen.getByRole('button', { name: 'Settings' });
    item.focus();
    fireEvent.click(item);
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    expect(dialog).toHaveFocus();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close settings' }));
    expect(button).toHaveFocus();
  });

  // Like About, Help and Conversation: a scrim over the page, and a click on it or Escape closes.
  it('dims the page behind Settings and closes it on a click outside', async () => {
    mockFetch(mockDiffResponse);
    renderApp();
    await openFromMore('Settings');
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const scrim = dialog.previousElementSibling;
    expect(scrim).toHaveClass('bg-black/50');
    fireEvent.click(scrim as Element);
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
  });

  it('closes Settings on Escape, from the page or from its own fields', async () => {
    mockFetch(mockDiffResponse);
    renderApp();
    await openFromMore('Settings');
    fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();

    await openFromMore('Settings');
    const slider = within(screen.getByRole('dialog', { name: 'Settings' })).getByRole('slider');
    slider.focus();
    fireEvent.keyDown(slider, { key: 'Escape', code: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
  });

  // R462-A: Settings declares aria-modal, so Tab must not reach the page behind its scrim.
  it('keeps Tab inside Settings while it is open', async () => {
    mockFetch(mockDiffResponse);
    renderApp();
    await openFromMore('Settings');
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    const closeX = within(dialog).getByRole('button', { name: 'Close settings' });
    const closeFooter = within(dialog).getByRole('button', { name: 'Close' });

    dialog.focus();
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(closeFooter).toHaveFocus();
    fireEvent.keyDown(closeFooter, { key: 'Tab' });
    expect(closeX).toHaveFocus();
    fireEvent.keyDown(closeX, { key: 'Tab', shiftKey: true });
    expect(closeFooter).toHaveFocus();
  });

  it('says so in the header and keeps the page', async () => {
    mockFetch(mockDiffResponse);
    // As Chromium does in a cross-site frame, or with cookies blocked.
    Object.defineProperty(document, 'cookie', { configurable: true, get: () => '', set: () => {} });
    renderApp();

    fireEvent.click(await screen.findByRole('button', { name: /toggle file tree panel/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/did not keep/);
    expect(screen.getByRole('button', { name: /toggle file tree panel/i })).toBeInTheDocument();
  });
});

describe('App Component - Auto-viewed patterns', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockConfirm.mockReturnValue(false);
  });

  it('auto-marks files with the patterns saved on the server', async () => {
    mockFetch({ ...mockDiffResponse, autoViewedPatterns: ['*.snap'] });
    renderApp();

    await waitFor(() => {
      expect(vi.mocked(useViewedFiles).mock.lastCall?.[6]).toEqual(['*.snap']);
    });
  });

  it('saves edited patterns to the server and uses them', async () => {
    mockFetch({ ...mockDiffResponse, autoViewedPatterns: ['*.snap'] });
    renderApp();

    await openFromMore('Settings');
    fireEvent.click(screen.getByRole('button', { name: /^System/ }));
    const textarea = screen.getByLabelText('Auto-Mark Viewed Patterns');
    expect(textarea).toHaveValue('*.snap');
    fireEvent.change(textarea, { target: { value: 'vendor/**' } });

    expect(vi.mocked(useViewedFiles).mock.lastCall?.[6]).toEqual(['vendor/**']);
    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        '/api/auto-viewed-patterns',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ patterns: ['vendor/**'] }),
        }),
      );
    });
  });
});

describe('App Component - Editor launch', () => {
  it.each([
    { name: 'from the launch URL', navigateToAnchor: false },
    { name: 'after in-page fragment navigation', navigateToAnchor: true },
  ])('sends only the file and line $name', async ({ navigateToAnchor }) => {
    vi.clearAllMocks();
    mockComments = [];
    window.history.replaceState({}, '', '/#gavel-token=test-capability');
    mockFetch({
      ...mockDiffResponse,
      files: [
        {
          ...mockDiffResponse.files[0]!,
          chunks: [
            {
              header: '@@ -1 +1 @@',
              oldStart: 1,
              oldLines: 0,
              newStart: 1,
              newLines: 1,
              lines: [{ type: 'add', content: 'const value = 1;', newLineNumber: 1 }],
            },
          ],
        },
      ],
    });

    const { container, rerender } = renderApp();
    await waitFor(() => {
      expect(container.querySelector('[data-diff-line-row="true"]')).not.toBeNull();
    });
    if (navigateToAnchor) {
      window.history.replaceState({}, '', '/#guide');
      rerender(
        <HotkeysProvider initiallyActiveScopes={['navigation']}>
          <App />
        </HotkeysProvider>,
      );
    }
    fireEvent.mouseEnter(container.querySelector('[data-diff-line-row="true"]')!.children[2]!);
    await waitFor(() => {
      expect(container.querySelector('button[title="Open in editor"]')).not.toBeNull();
    });
    fireEvent.click(container.querySelector('button[title="Open in editor"]')!);

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/open-in-editor',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-Gavel-Token': 'test-capability' }),
          body: JSON.stringify({ filePath: mockDiffResponse.files[0]!.path, line: 1 }),
        }),
      );
    });
    window.history.replaceState({}, '', '/');
  });
});

describe('App Component - Ship it', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
  });

  it('hides the Ship it button unless the server enables it', async () => {
    mockFetch(mockDiffResponse);

    renderApp();

    await screen.findByText('0 / 1 files viewed');
    expect(screen.queryByRole('button', { name: /^(Approve|Approved)$/ })).not.toBeInTheDocument();
  });

  it('approves from the Approve button and clears the approval by clicking it again', async () => {
    mockFetch({ ...mockDiffResponse, shipIt: true });

    renderApp();
    const button = await screen.findByRole('button', { name: /^(Approve|Approved)$/ });
    await waitFor(() => expect(button).toBeEnabled());
    expect(button).toHaveTextContent(/^Approve$/);
    expect(button.querySelector('img')).toBeNull();
    expect(button).toHaveAttribute('title', APPROVE_TITLE);
    fireEvent.click(button);

    await waitFor(() => {
      expect(sentOps()).toEqual([
        expect.objectContaining({
          url: `/api/review-ops?base=${mockDiffResponse.baseCommitish}&target=HEAD`,
          type: 'verdict.set',
          verdict: 'approve',
          summaryVersion: 0,
        }),
      ]);
    });
    await waitFor(() => expect(button).toHaveTextContent(/^Approved$/));
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('title', 'Clear this verdict');
    expect(button.querySelector('img')).toBeNull();
    expect(screen.queryByText('Shipped')).not.toBeInTheDocument();
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveTextContent(/^Approve$/));
    expect(screen.queryByRole('dialog', { name: 'Next step' })).not.toBeInTheDocument();
    expect(button).toHaveTextContent(/^Approve$/);
    expect(button).toHaveAttribute('title', APPROVE_TITLE);
    expect(button).toBeEnabled();
    expect(button.querySelector('img')).toBeNull();
    expect(sentOps()[1]).toMatchObject({ type: 'verdict.set', verdict: 'clear' });
  });

  it('shows the agent’s proposal read-only and approves the version it shows', async () => {
    mockFetch({ ...mockDiffResponse, shipIt: true });
    const fallback = vi.mocked(global.fetch).getMockImplementation()!;
    vi.mocked(global.fetch).mockImplementation((input, init) =>
      String(input).startsWith('/api/review-summary')
        ? Promise.resolve(
            Response.json({
              commitMessage: 'feat: explain the proposed commit',
              rationale: 'Reviewers need to understand the proposed commit.',
              version: 3,
            }),
          )
        : fallback(input, init),
    );
    renderApp();
    const approval = await screen.findByRole('button', {
      name: /^(Approve|Approved)$/,
    });
    await waitFor(() => expect(approval).toBeEnabled());
    expect(await screen.findByRole('group', { name: 'Proposed commit message' })).toHaveTextContent(
      'feat: explain the proposed commit',
    );
    expect(screen.getByRole('group', { name: 'Why this change' })).toHaveTextContent(
      'Reviewers need to understand the proposed commit.',
    );
    expect(screen.queryByRole('button', { name: 'Save summary' })).toBeNull();
    fireEvent.click(approval);
    await waitFor(() =>
      expect(sentOps()).toEqual([
        expect.objectContaining({ type: 'verdict.set', verdict: 'approve', summaryVersion: 3 }),
      ]),
    );
    expect(
      vi
        .mocked(global.fetch)
        .mock.calls.some(
          ([input, init]) =>
            String(input).startsWith('/api/review-summary') && init?.method === 'POST',
        ),
    ).toBe(false);
  });
});

describe('App Component - Approval celebration', () => {
  let bursts = 0;
  /** While set, verdict PUTs wait for this promise before the server answers. */
  let approvalPostGate: Promise<void> | null = null;
  /** While set, the next approval read after a verdict waits for this promise. */
  let approvalReadGate: Promise<void> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    bursts = 0;
    approvalPostGate = null;
    approvalReadGate = null;
    // happy-dom has no 2D context; a stand-in lets each burst get past that check so it can be counted.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      bursts++;
      return new Proxy(
        {},
        {
          get: (_target, key) =>
            key === 'createRadialGradient' || key === 'createLinearGradient'
              ? () => ({ addColorStop: () => {} })
              : () => undefined,
          set: () => true,
        },
      ) as never;
    });
    const verdicts = new Map<string, string>();
    vi.mocked(global.fetch).mockImplementation((input, init) => {
      const url = String(input);
      if (url.startsWith('/api/review-summary')) {
        return Promise.resolve(Response.json({ commitMessage: '', rationale: '', version: 0 }));
      }
      const query = url.slice(url.indexOf('?'));
      if (url.startsWith('/api/review-ops')) {
        const [op] = (
          JSON.parse(String(init?.body)) as { ops: Array<{ id: string; verdict: string }> }
        ).ops;
        return (approvalPostGate ?? Promise.resolve()).then(() => {
          if (op!.verdict === 'clear') verdicts.delete(query);
          else verdicts.set(query, op!.verdict);
          return Response.json({
            cursor: 'test:1',
            results: [{ id: op!.id, status: 'applied' }],
            threads: [],
          });
        });
      }
      if (url.startsWith('/api/comments-json'))
        return Promise.resolve(Response.json({ version: 1, cursor: 'test:1', threads: [] }));
      if (url.startsWith('/api/approval')) {
        const verdict = verdicts.get(query);
        const gate = verdict ? approvalReadGate : null;
        approvalReadGate = verdict ? null : approvalReadGate;
        return (gate ?? Promise.resolve()).then(() => Response.json(verdict ? { verdict } : {}));
      }
      // The revision menu, which switches comparisons, needs these.
      if (url.includes('/api/revisions')) {
        return Promise.resolve(Response.json({ specialOptions: [], branches: [], commits: [] }));
      }
      if (url.startsWith('/api/diff')) {
        const params = new URL(url, 'http://localhost').searchParams;
        const base = params.get('base') ?? mockDiffResponse.baseCommitish;
        const target = params.get('target') ?? 'HEAD';
        return Promise.resolve(
          Response.json({
            ...mockDiffResponse,
            shipIt: true,
            commit: `${base}...${target}`,
            baseCommitish: base,
            targetCommitish: target,
            requestedBaseCommitish: base,
            requestedTargetCommitish: target,
          }),
        );
      }
      return Promise.resolve(Response.json({}));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Opens another comparison from the revision menu, as the reviewer would.
  const pickRevision = async (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: /^Revision menu:/ }));
    fireEvent.click(await screen.findByRole('button', { name }));
  };
  const requestedBase = () => new URLSearchParams(window.location.search).get('base');
  const approveButton = () => screen.getByRole('button', { name: /^(Approve|Approved)$/ });

  // Before the burst was fired from the click handler, returning to an approved
  // review remounted the celebration and fired a second burst with no click.
  it('fires one burst per approval, not again when returning to an approved review', async () => {
    window.history.replaceState(null, '', '/?base=HEAD%5E&target=HEAD');
    renderApp();
    await waitFor(() => expect(approveButton()).toBeEnabled());
    fireEvent.click(approveButton());
    await waitFor(() => expect(approveButton()).toHaveTextContent(/^Approved$/));
    expect(bursts).toBe(1);

    await pickRevision('HEAD...Uncommitted (merge-base)');
    await waitFor(() => expect(requestedBase()).toBe('HEAD'));
    await waitFor(() => expect(approveButton()).toHaveTextContent(/^Approve$/));

    await pickRevision('HEAD');
    await waitFor(() => expect(approveButton()).toHaveTextContent(/^Approved$/));
    expect(bursts).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Verdict options' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Clear verdict' }));
    await waitFor(() => expect(approveButton()).toHaveTextContent(/^Approve$/));
    expect(bursts).toBe(1);
  });

  it('does not celebrate on another review when the approval read after a verdict finishes late', async () => {
    let releaseRead = () => {};
    approvalReadGate = new Promise((resolve) => {
      releaseRead = resolve;
    });
    renderApp();
    await waitFor(() => expect(approveButton()).toBeEnabled());
    fireEvent.click(approveButton());
    await waitFor(() =>
      expect(sentOps()).toEqual([expect.objectContaining({ verdict: 'approve' })]),
    );
    await waitFor(() => expect(approvalReadGate).toBeNull());

    await pickRevision('HEAD');
    await waitFor(() => expect(requestedBase()).toBe('HEAD^'));
    await waitFor(() => expect(approveButton()).toHaveTextContent(/^Approve$/));
    await act(async () => releaseRead());

    await waitFor(() => expect(approveButton()).toBeEnabled());
    expect(bursts).toBe(0);
  });

  it('does not celebrate on another review when an earlier approval finishes late', async () => {
    let releaseApprovalPost = () => {};
    approvalPostGate = new Promise((resolve) => {
      releaseApprovalPost = resolve;
    });
    renderApp();
    await waitFor(() => expect(approveButton()).toBeEnabled());
    fireEvent.click(approveButton());
    await waitFor(() =>
      expect(sentOps()).toEqual([expect.objectContaining({ verdict: 'approve' })]),
    );

    await pickRevision('HEAD');
    await waitFor(() => expect(requestedBase()).toBe('HEAD^'));
    await waitFor(() => expect(approveButton()).toHaveTextContent(/^Approve$/));
    await act(async () => {
      releaseApprovalPost();
      await approvalPostGate;
    });

    await waitFor(() => expect(approveButton()).toBeEnabled());
    expect(approveButton()).toHaveTextContent(/^Approve$/);
    expect(bursts).toBe(0);
  });
});

describe('App Component - Ship it delivery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
  });

  it('waits for comment bootstrap before enabling approval', async () => {
    mockFetch({ ...mockDiffResponse, shipIt: true });
    const fallback = vi.mocked(global.fetch).getMockImplementation()!;
    vi.mocked(global.fetch).mockImplementation((input, init) => {
      if (String(input).startsWith('/api/comments-json')) {
        return new Promise<Response>(() => {});
      }
      return fallback(input, init);
    });

    renderApp();

    expect(await screen.findByRole('button', { name: /^(Approve|Approved)$/ })).toBeDisabled();
  });

  it('approves the displayed selection', async () => {
    mockFetch({
      ...mockDiffResponse,
      baseCommitish: 'def4567',
      targetCommitish: 'abc1234',
      shipIt: true,
    });

    renderApp();
    const button = await screen.findByRole('button', { name: /^(Approve|Approved)$/ });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);

    await waitFor(() =>
      expect(sentOps()).toEqual([
        expect.objectContaining({
          url: '/api/review-ops?base=def4567&target=abc1234',
          verdict: 'approve',
          summaryVersion: 0,
        }),
      ]),
    );
  });

  it('sends the displayed diff digest with a verdict, and no summary version with Reject', async () => {
    mockFetch({ ...mockDiffResponse, shipIt: true, diffDigest: 'digest-shown' });

    renderApp();
    const approve = await screen.findByRole('button', { name: /^(Approve|Approved)$/ });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    await waitFor(() => expect(approve).toHaveTextContent(/^Approved$/));
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));

    await waitFor(() => expect(sentOps()).toHaveLength(2));
    expect(sentOps()).toEqual([
      expect.objectContaining({
        verdict: 'approve',
        summaryVersion: 0,
        diffDigest: 'digest-shown',
      }),
      expect.not.objectContaining({ summaryVersion: expect.anything() }),
    ]);
    expect(sentOps()[1]).toMatchObject({ verdict: 'reject', diffDigest: 'digest-shown' });
  });

  it('reloads the diff when the server rejects a verdict because the diff changed', async () => {
    mockFetch({ ...mockDiffResponse, shipIt: true });
    const fallback = vi.mocked(global.fetch).getMockImplementation()!;
    vi.mocked(global.fetch).mockImplementation((input, init) => {
      if (String(input).startsWith('/api/review-ops')) {
        const [op] = (JSON.parse(String(init?.body)) as { ops: Array<{ id: string }> }).ops;
        return Promise.resolve(
          Response.json({
            cursor: 'test:1',
            results: [
              {
                id: op!.id,
                status: 'rejected',
                error: 'Diff changed; reload it before choosing a verdict',
              },
            ],
            threads: [],
          }),
        );
      }
      return fallback(input, init);
    });
    const diffRequests = () =>
      vi.mocked(global.fetch).mock.calls.filter(([input]) => String(input).startsWith('/api/diff'))
        .length;

    renderApp();
    const button = await screen.findByRole('button', { name: /^(Approve|Approved)$/ });
    await waitFor(() => expect(button).toBeEnabled());
    const before = diffRequests();
    fireEvent.click(button);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Diff changed; reload it before choosing a verdict',
    );
    await waitFor(() => expect(diffRequests()).toBeGreaterThan(before));
    // Like Reload, re-check viewed files so a viewed file whose diff changed is flagged.
    await waitFor(() => expect(vi.mocked(useViewedFiles).mock.lastCall?.[9]).toBe(1));
  });

  it.each([{ failure: 'http' }, { failure: 'network' }])(
    'keeps a verdict that failed to send over $failure and allows another',
    async ({ failure }) => {
      mockFetch({ ...mockDiffResponse, shipIt: true });
      const fallback = vi.mocked(global.fetch).getMockImplementation()!;
      vi.mocked(global.fetch).mockImplementation((input, init) => {
        if (String(input).startsWith('/api/review-ops')) {
          return failure === 'network'
            ? Promise.reject(new Error('Connection refused'))
            : Promise.resolve({ ok: false, status: 500, statusText: 'Server Error' } as Response);
        }
        return fallback(input, init);
      });

      renderApp();
      const button = await screen.findByRole('button', {
        name: /^(Approve|Approved)$/,
      });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);

      expect(await screen.findByRole('alert')).toHaveTextContent('1 change not saved');
      expect(screen.getByRole('button', { name: /^(Approve|Approved)$/ })).toBeEnabled();
    },
  );
});

describe('App Component - Initial file collapsing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockConfirm.mockReturnValue(false);
    mockFetch(mockDiffResponse);
    mockViewedFiles = new Set<string>();
    mockHasLoadedInitialViewedFiles = false;
  });

  it.each([false, true])(
    'expands a selected sidebar file without toggling its viewed state (initially viewed: %s)',
    async (initiallyViewed) => {
      mockViewedFiles = new Set(initiallyViewed ? ['test.ts'] : []);
      mockHasLoadedInitialViewedFiles = true;
      mockFetch({
        ...mockDiffResponse,
        files: [
          {
            ...mockDiffResponse.files[0]!,
            chunks: [
              {
                header: '@@ -0,0 +1 @@',
                oldStart: 0,
                oldLines: 0,
                newStart: 1,
                newLines: 1,
                lines: [{ type: 'add', content: 'selected_file_content', newLineNumber: 1 }],
              },
            ],
          },
        ],
      });
      const { container } = renderApp();
      if (!initiallyViewed) {
        fireEvent.click(await screen.findByTitle('Collapse file (Alt+Click to collapse all)'));
      }
      await screen.findByTitle('Expand file (Alt+Click to expand all)');
      expect(container.querySelector('[data-diff-line-row="true"]')).toBeNull();

      const fileRow = await screen.findByTitle('test.ts');
      fireEvent.click(fileRow.closest('[data-file-row]')!);
      await screen.findByTitle('Collapse file (Alt+Click to collapse all)');
      await waitFor(() => {
        expect(container.querySelector('[data-diff-line-row="true"]')).not.toBeNull();
      });

      fireEvent.click(fileRow.closest('[data-file-row]')!);
      expect(screen.getByTitle('Collapse file (Alt+Click to collapse all)')).toBeInTheDocument();
      expect(mockViewedFiles.has('test.ts')).toBe(initiallyViewed);
      expect(mockToggleFileViewed).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Viewed' })).toHaveAttribute(
        'title',
        initiallyViewed ? 'Mark as not reviewed' : 'Mark as reviewed',
      );
    },
  );

  it.each([
    { selectedViewed: true, collapseAfterSelection: false },
    { selectedViewed: true, collapseAfterSelection: true },
    { selectedViewed: false, collapseAfterSelection: false },
    { selectedViewed: false, collapseAfterSelection: true },
  ])(
    'retains sidebar intent through viewed hydration ($selectedViewed, later collapse: $collapseAfterSelection)',
    async ({ selectedViewed, collapseAfterSelection }) => {
      const files = ['selected.ts', 'other-viewed.ts'];
      mockFetch({
        ...mockDiffResponse,
        files: files.map((path) => ({ ...mockDiffResponse.files[0]!, path })),
      });
      const view = renderApp();
      await screen.findByRole('heading', { name: 'selected.ts' });
      const selectedSection = screen
        .getByRole('heading', { name: 'selected.ts' })
        .closest('[data-file-path]')!;
      const otherSection = screen
        .getByRole('heading', { name: 'other-viewed.ts' })
        .closest('[data-file-path]')!;
      // Start collapsed, then select through the real sidebar while hydration is pending.
      fireEvent.click(
        selectedSection.querySelector(
          'button[aria-label="Collapse file (Alt+Click to collapse all)"]',
        )!,
      );
      fireEvent.click(screen.getByTitle('selected.ts').closest('[data-file-row]')!);
      expect(
        selectedSection.querySelector(
          'button[aria-label="Collapse file (Alt+Click to collapse all)"]',
        ),
      ).toBeInTheDocument();
      if (collapseAfterSelection) {
        fireEvent.click(
          selectedSection.querySelector(
            'button[aria-label="Collapse file (Alt+Click to collapse all)"]',
          )!,
        );
      }

      act(() => {
        mockViewedFiles = new Set(selectedViewed ? files : ['other-viewed.ts']);
        mockHasLoadedInitialViewedFiles = true;
        view.rerender(
          <HotkeysProvider initiallyActiveScopes={['navigation']}>
            <App />
          </HotkeysProvider>,
        );
      });

      await waitFor(() => {
        expect(
          otherSection.querySelector('button[aria-label="Expand file (Alt+Click to expand all)"]'),
        ).toBeInTheDocument();
        expect(
          selectedSection.querySelector(
            `button[aria-label="${collapseAfterSelection ? 'Expand file (Alt+Click to expand all)' : 'Collapse file (Alt+Click to collapse all)'}"]`,
          ),
        ).toBeInTheDocument();
      });
      expect(mockToggleFileViewed).not.toHaveBeenCalled();
      expect(selectedSection.querySelector('button[title="Mark as not reviewed"]') !== null).toBe(
        selectedViewed,
      );
    },
  );

  it.each(['comparison', 'capture'] as const)(
    'clears pending sidebar intent when the %s context changes',
    async (context) => {
      const first: DiffResponse = {
        ...mockDiffResponse,
        ...(context === 'capture'
          ? {
              capture: {
                name: 'task',
                version: 1,
                patchDigest: 'a'.repeat(64),
                baseCommit: 'base',
                repositoryId: 'repo',
              },
            }
          : {}),
      };
      if (context === 'capture') window.history.replaceState(null, '', '/?review=task');
      mockFetch(first);
      const view = renderApp();
      fireEvent.click((await screen.findByTitle('test.ts')).closest('[data-file-row]')!);
      expect(screen.getByTitle('Collapse file (Alt+Click to collapse all)')).toBeInTheDocument();

      mockFetch({
        ...first,
        ...(context === 'capture'
          ? { capture: { ...first.capture!, version: 2, patchDigest: 'b'.repeat(64) } }
          : { commit: 'different-commit' }),
      });
      const refresh = vi.mocked(useFileWatch).mock.calls.at(-1)?.[0];
      await act(async () => refresh?.());
      await waitFor(() => {
        if (context === 'capture')
          expect(vi.mocked(useDiffComments).mock.calls.at(-1)?.[3]?.version).toBe(2);
        else expect(vi.mocked(useViewedFiles).mock.lastCall?.[2]).toBe('different-commit');
      });
      act(() => {
        mockViewedFiles = new Set(['test.ts']);
        mockHasLoadedInitialViewedFiles = true;
        view.rerender(
          <HotkeysProvider initiallyActiveScopes={['navigation']}>
            <App />
          </HotkeysProvider>,
        );
      });
      await screen.findByTitle('Expand file (Alt+Click to expand all)');
      expect(mockToggleFileViewed).not.toHaveBeenCalled();
    },
  );

  it('collapses initially viewed files after viewed state finishes loading', async () => {
    const view = renderApp();

    await waitFor(() => {
      expect(screen.getByTitle('Collapse file (Alt+Click to collapse all)')).toBeInTheDocument();
    });

    expect(screen.getByTitle('Collapse file (Alt+Click to collapse all)')).toBeInTheDocument();

    act(() => {
      mockViewedFiles = new Set(['test.ts']);
      mockHasLoadedInitialViewedFiles = true;
      view.rerender(
        <HotkeysProvider initiallyActiveScopes={['navigation']}>
          <App />
        </HotkeysProvider>,
      );
    });

    await waitFor(() => {
      expect(screen.getByTitle('Expand file (Alt+Click to expand all)')).toBeInTheDocument();
    });
  });

  it('expands a viewed file that is un-viewed because its diff changed', async () => {
    mockViewedFiles = new Set(['test.ts']);
    mockHasLoadedInitialViewedFiles = true;
    const view = renderApp();

    await waitFor(() => {
      expect(screen.getByTitle('Expand file (Alt+Click to expand all)')).toBeInTheDocument();
    });

    act(() => {
      mockViewedFiles = new Set();
      mockChangedSinceViewedFiles = new Set(['test.ts']);
      view.rerender(
        <HotkeysProvider initiallyActiveScopes={['navigation']}>
          <App />
        </HotkeysProvider>,
      );
    });

    await waitFor(() => {
      expect(screen.getByTitle('Collapse file (Alt+Click to collapse all)')).toBeInTheDocument();
    });
  });

  it('does not re-expand an updated file the user collapsed', async () => {
    mockChangedSinceViewedFiles = new Set(['test.ts']);
    mockHasLoadedInitialViewedFiles = true;
    const view = renderApp();

    fireEvent.click(await screen.findByTitle('Collapse file (Alt+Click to collapse all)'));
    expect(screen.getByTitle('Expand file (Alt+Click to expand all)')).toBeInTheDocument();

    act(() => {
      mockChangedSinceViewedFiles = new Set(['test.ts']);
      view.rerender(
        <HotkeysProvider initiallyActiveScopes={['navigation']}>
          <App />
        </HotkeysProvider>,
      );
    });

    expect(screen.getByTitle('Expand file (Alt+Click to expand all)')).toBeInTheDocument();
  });
});

describe('App Component - Viewed files reload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockFetch(mockDiffResponse);
  });

  it('re-checks viewed files on reload but not when toggling whitespace', async () => {
    const getDiffCallCount = () =>
      vi
        .mocked(global.fetch)
        .mock.calls.filter(([url]) => typeof url === 'string' && url.startsWith('/api/diff'))
        .length;
    const getReloadVersion = () => vi.mocked(useViewedFiles).mock.lastCall?.[9];

    renderApp();
    await waitFor(() => {
      expect(getDiffCallCount()).toBe(1);
    });

    await openDiffSettings();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Ignore Whitespace' }));
    await waitFor(() => {
      expect(getDiffCallCount()).toBe(2);
    });
    expect(getReloadVersion()).toBe(0);

    const onReload = vi.mocked(useFileWatch).mock.lastCall?.[0];
    await act(async () => {
      await onReload?.();
    });

    expect(getDiffCallCount()).toBe(3);
    expect(getReloadVersion()).toBe(1);
  });
});

describe('App Component - Review progress', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockConfirm.mockReturnValue(false);
  });

  it('counts only the viewed files the current diff still has', async () => {
    mockFetch({
      ...mockDiffResponse,
      files: [
        ...mockDiffResponse.files,
        {
          path: 'other.ts',
          status: 'modified',
          additions: 1,
          deletions: 1,
          chunks: [],
        },
      ],
    });
    mockViewedFiles = new Set(['test.ts', 'renamed-away.ts']);

    renderApp();

    expect(await screen.findByText('1 / 2 files viewed')).toBeInTheDocument();
  });

  it('reports a fully viewed diff without animating sparkles', async () => {
    mockFetch(mockDiffResponse);
    mockViewedFiles = new Set(['test.ts']);

    renderApp();

    expect(await screen.findByText('All files viewed')).toBeInTheDocument();
    expect(screen.queryAllByText('✨')).toHaveLength(0);
  });
});

describe('App Component - Diff Mode Persistence', () => {
  it('initializes the selected view mode from the settings cookie', async () => {
    mockFetch(mockDiffResponse);
    saveClientSettings({ diffViewMode: 'unified' });

    renderApp();

    await openDiffSettings();
    const unifiedButton = await screen.findByRole('button', { name: 'Unified' });

    await waitFor(() => {
      expect(unifiedButton).toHaveAttribute('aria-pressed', 'true');
    });
  });

  it('persists the selected view mode to the settings cookie', async () => {
    mockFetch(mockDiffResponse);

    renderApp();

    await openDiffSettings();
    const unifiedButton = await screen.findByRole('button', { name: 'Unified' });
    fireEvent.click(unifiedButton);

    expect(readClientSettings().diffViewMode).toBe('unified');
  });

  it('offers the diff layout only in Settings, not as a header menu', async () => {
    mockFetch(mockDiffResponse);

    renderApp();

    const header = await screen.findByTestId('compact-review-header');
    expect(within(header).queryByRole('button', { name: 'View' })).toBeNull();
    await openDiffSettings();
    expect(screen.getByRole('button', { name: 'Split' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('initializes Ignore Whitespace from the settings cookie', async () => {
    mockFetch(mockDiffResponse);
    saveClientSettings({ ignoreWhitespace: false });

    renderApp();

    await waitFor(() => {
      expect(
        vi
          .mocked(global.fetch)
          .mock.calls.some(([url]) => String(url).includes('ignoreWhitespace=false')),
      ).toBe(true);
    });
    await openDiffSettings();
    expect(screen.getByRole('checkbox', { name: 'Ignore Whitespace' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  it('persists Ignore Whitespace to the settings cookie', async () => {
    mockFetch(mockDiffResponse);

    renderApp();

    await openDiffSettings();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Ignore Whitespace' }));

    expect(readClientSettings().ignoreWhitespace).toBe(false);
  });

  it('keeps the selected view mode after triggering refresh', async () => {
    const mockGlobalFetch = vi.mocked(global.fetch);
    mockGlobalFetch.mockClear();
    mockComments = [];
    mockClearAllComments.mockReset();
    mockConfirm.mockReturnValue(false);
    mockWatchState.shouldReload = true;
    mockWatchState.lastChangeType = 'file';
    mockFetch(mockDiffResponse);

    renderApp();

    await openDiffSettings();
    const unifiedButton = await screen.findByRole('button', { name: 'Unified' });
    fireEvent.click(unifiedButton);

    await waitFor(() => {
      expect(unifiedButton).toHaveAttribute('aria-pressed', 'true');
    });

    const refreshButton = await screen.findByRole('button', { name: 'Refresh' });
    fireEvent.click(refreshButton);

    await waitFor(() => {
      expect(
        mockGlobalFetch.mock.calls.filter(([url]) => String(url).startsWith('/api/diff')),
      ).toHaveLength(2);
    });

    await waitFor(() => {
      expect(unifiedButton).toHaveAttribute('aria-pressed', 'true');
    });
    mockWatchState.shouldReload = false;
    mockWatchState.lastChangeType = null;
  });
});

describe('App Component - Merge-base selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockConfirm.mockReturnValue(false);
  });

  it('clears the resolved base revision after switching to a merge-base quick diff', async () => {
    const initialDiffResponse: DiffResponse = {
      ...mockDiffResponse,
      baseCommitish: '88aabb0',
      targetCommitish: '.',
      requestedBaseCommitish: 'HEAD',
      requestedTargetCommitish: '.',
    };
    const mergeBaseDiffResponse: DiffResponse = {
      ...mockDiffResponse,
      baseCommitish: '1122334',
      targetCommitish: '.',
      requestedBaseCommitish: 'origin/main',
      requestedTargetCommitish: '.',
      requestedBaseMode: 'merge-base',
    };
    const revisionsResponse = {
      specialOptions: [{ value: '.', label: 'All Uncommitted Changes' }],
      branches: [],
      commits: [
        {
          hash: '88aabb0fffff1111222233334444555566667777',
          shortHash: '88aabb0',
          message: 'stale direct base',
        },
        {
          hash: '1122334fffff1111222233334444555566667777',
          shortHash: '1122334',
          message: 'merge base',
        },
      ],
      originDefaultBranch: 'origin/main',
    };

    vi.mocked(global.fetch).mockImplementation((input) => {
      const url = String(input);

      if (url.includes('/api/revisions')) {
        return Promise.resolve({
          ok: true,
          json: async () => revisionsResponse,
        } as Response);
      }

      if (url.includes('/api/diff')) {
        const response =
          url.includes('base=origin%2Fmain') && url.includes('baseMode=merge-base')
            ? mergeBaseDiffResponse
            : initialDiffResponse;

        return Promise.resolve({
          ok: true,
          json: async () => response,
          blob: async () => ({ size: 1024 }),
        } as Response);
      }

      return Promise.resolve({
        ok: true,
        json: async () => ({}),
      } as Response);
    });

    renderApp();

    fireEvent.click(await screen.findByRole('button', { name: /Revision menu:/ }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'origin/main...Uncommitted (merge-base)' }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('button', {
          name: 'Revision menu: origin/main...Uncommitted Changes (merge-base)',
        }),
      ).toBeInTheDocument();
    });

    expect(
      screen.queryByRole('button', {
        name: 'Revision menu: 88aabb0...Uncommitted Changes (merge-base)',
      }),
    ).not.toBeInTheDocument();
  });

  it('uses resolved revisions for persisted diff state identity', async () => {
    const response: DiffResponse = {
      ...mockDiffResponse,
      baseCommitish: '1234567',
      targetCommitish: '98664e1',
      requestedBaseCommitish: '98664e1^',
      requestedTargetCommitish: '98664e1',
    };

    mockFetch(response);

    renderApp();

    await waitFor(() => {
      expect(commentContext()).toEqual(['1234567', '98664e1', 'direct']);
    });

    expect(vi.mocked(useViewedFiles)).toHaveBeenCalledWith(
      '1234567',
      '98664e1',
      mockDiffResponse.commit,
      undefined,
      response.files,
      undefined,
      [],
      undefined,
      undefined,
      expect.any(Number),
    );
  });

  it('ignores stale resolvedBase from /api/revisions on initial merge-base load', async () => {
    const mergeBaseDiffResponse: DiffResponse = {
      ...mockDiffResponse,
      baseCommitish: '1122334',
      targetCommitish: '.',
      requestedBaseCommitish: 'origin/main',
      requestedTargetCommitish: '.',
      requestedBaseMode: 'merge-base',
    };
    const revisionsResponse = {
      specialOptions: [{ value: '.', label: 'All Uncommitted Changes' }],
      branches: [],
      commits: [
        {
          hash: '88aabb0fffff1111222233334444555566667777',
          shortHash: '88aabb0',
          message: 'stale direct base',
        },
      ],
      originDefaultBranch: 'origin/main',
      resolvedBase: '88aabb0',
      resolvedTarget: '1122334',
    };

    let resolveRevisions: (() => void) | null = null;

    vi.mocked(global.fetch).mockImplementation((input) => {
      const url = String(input);

      if (url.includes('/api/revisions')) {
        return new Promise<Response>((resolve) => {
          resolveRevisions = () =>
            resolve({
              ok: true,
              json: async () => revisionsResponse,
            } as Response);
        });
      }

      if (url.includes('/api/diff')) {
        return Promise.resolve({
          ok: true,
          json: async () => mergeBaseDiffResponse,
          blob: async () => ({ size: 1024 }),
        } as Response);
      }

      return Promise.resolve({
        ok: true,
        json: async () => ({}),
      } as Response);
    });

    renderApp();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'More' })).toBeInTheDocument();
    });

    await act(async () => {
      resolveRevisions?.();
    });

    await waitFor(() => {
      expect(
        screen.getByRole('button', {
          name: 'Revision menu: origin/main...Uncommitted Changes (merge-base)',
        }),
      ).toBeInTheDocument();
    });

    expect(
      screen.queryByRole('button', {
        name: 'Revision menu: 88aabb0...Uncommitted Changes (merge-base)',
      }),
    ).not.toBeInTheDocument();
  });
});

describe('App Component - Revision-aware refetching', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockConfirm.mockReturnValue(false);
  });

  it('keeps the selected revisions when refetching without explicit revision params', async () => {
    const diffResponse: DiffResponse = {
      ...mockDiffResponse,
      requestedBaseCommitish: 'HEAD^',
      requestedTargetCommitish: 'HEAD',
    };

    vi.mocked(global.fetch).mockImplementation((input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes('/api/revisions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            specialOptions: [],
            branches: [],
            commits: [
              {
                hash: 'abc1234',
                shortHash: 'abc1234',
                message: 'Test commit',
              },
            ],
          }),
        } as Response);
      }

      if (url.startsWith('/api/comments?')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true }),
        } as Response);
      }

      return Promise.resolve({
        ok: true,
        json: async () => diffResponse,
        blob: async () => ({ size: 1024 }),
      } as Response);
    });

    renderApp();

    fireEvent.click(await screen.findByRole('button', { name: /Revision menu:/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Previous commit' }));

    await waitFor(() => {
      const diffCalls = vi
        .mocked(global.fetch)
        .mock.calls.filter(([url]) => typeof url === 'string' && url.startsWith('/api/diff'));
      expect(diffCalls).toHaveLength(2);
      expect(String(diffCalls[1]?.[0])).toContain('base=HEAD%5E%5E');
      expect(String(diffCalls[1]?.[0])).toContain('target=HEAD%5E');
    });

    await openDiffSettings();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Ignore Whitespace' }));

    await waitFor(() => {
      const diffCalls = vi
        .mocked(global.fetch)
        .mock.calls.filter(([url]) => typeof url === 'string' && url.startsWith('/api/diff'));
      expect(diffCalls).toHaveLength(3);
      expect(String(diffCalls[2]?.[0])).toContain('base=HEAD%5E%5E');
      expect(String(diffCalls[2]?.[0])).toContain('target=HEAD%5E');
    });
  });
});

describe('App Component - Sidebar persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockConfirm.mockReturnValue(false);
    vi.mocked(useViewport).mockReturnValue({ isMobile: false, isDesktop: true });
    mockFetch(mockDiffResponse);
  });

  it('opens the file tree by default on a wide screen', async () => {
    renderApp();

    const toggleButton = await screen.findByRole('button', { name: /toggle file tree panel/i });
    expect(toggleButton).toHaveAttribute('aria-expanded', 'true');
  });

  it('restores file tree open state from the settings cookie', async () => {
    saveClientSettings({ sidebarOpen: false });

    renderApp();

    const toggleButton = await screen.findByRole('button', { name: /toggle file tree panel/i });
    expect(toggleButton).toHaveAttribute('aria-expanded', 'false');
  });

  it('persists file tree open state when toggled', async () => {
    renderApp();

    const toggleButton = await screen.findByRole('button', { name: /toggle file tree panel/i });

    fireEvent.click(toggleButton);
    await waitFor(() => {
      expect(readClientSettings().sidebarOpen).toBe(false);
    });

    fireEvent.click(toggleButton);
    await waitFor(() => {
      expect(readClientSettings().sidebarOpen).toBe(true);
    });
  });

  it('toggles the file tree with the f key', async () => {
    renderApp();

    const toggleButton = await screen.findByRole('button', { name: /toggle file tree panel/i });
    expect(toggleButton).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(document.body, { key: 'f', code: 'KeyF' });
    await waitFor(() => expect(toggleButton).toHaveAttribute('aria-expanded', 'false'));

    fireEvent.keyDown(document.body, { key: 'f', code: 'KeyF' });
    await waitFor(() => expect(toggleButton).toHaveAttribute('aria-expanded', 'true'));
  });

  it('toggles Conversation with Shift+C', async () => {
    renderApp();
    await screen.findByRole('button', { name: 'Conversation' });

    fireEvent.keyDown(document.body, { key: 'C', code: 'KeyC', shiftKey: true });
    expect(await screen.findByRole('dialog', { name: /Conversation/ })).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: 'C', code: 'KeyC', shiftKey: true });
    expect(screen.queryByRole('dialog', { name: /Conversation/ })).toBeNull();
  });

  it('toggles About with the a key, but not with Shift+A or Ctrl+A', async () => {
    renderApp();
    await screen.findByRole('button', { name: 'More' });

    fireEvent.keyDown(document.body, { key: 'A', code: 'KeyA', shiftKey: true });
    expect(screen.queryByRole('dialog', { name: 'About' })).toBeNull();

    fireEvent.keyDown(document.body, { key: 'a', code: 'KeyA' });
    const about = await screen.findByRole('dialog', { name: 'About' });

    // About takes focus as it opens, so its keys reach the panel.
    fireEvent.keyDown(about, { key: 'a', code: 'KeyA', ctrlKey: true });
    expect(screen.getByRole('dialog', { name: 'About' })).toBe(about);

    fireEvent.keyDown(about, { key: 'a', code: 'KeyA' });
    expect(screen.queryByRole('dialog', { name: 'About' })).toBeNull();
  });
});

describe('App Component - Mobile sidebar auto-close', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockConfirm.mockReturnValue(false);
    vi.mocked(useViewport).mockReturnValue({ isMobile: true, isDesktop: false });
  });

  afterEach(() => {
    vi.mocked(useViewport).mockReturnValue({ isMobile: false, isDesktop: true });
  });

  it('starts with the sidebar closed on mobile, even when the cookie saved it open', async () => {
    saveClientSettings({ sidebarOpen: true });
    mockFetch(mockDiffResponse);
    renderApp();

    const toggleButton = await screen.findByRole('button', { name: /toggle file tree panel/i });
    expect(toggleButton).toHaveAttribute('aria-expanded', 'false');
  });

  it('expands the selected file and closes the sidebar on mobile', async () => {
    mockViewedFiles = new Set(['test.ts']);
    mockFetch(mockDiffResponse);
    renderApp();

    const toggleButton = await screen.findByRole('button', { name: /toggle file tree panel/i });
    expect(toggleButton).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggleButton);
    expect(toggleButton).toHaveAttribute('aria-expanded', 'true');

    await screen.findByTitle('Expand file (Alt+Click to expand all)');
    // Wait for file list to render, then click the file row
    const fileRow = await screen.findByTitle('test.ts');
    fireEvent.click(fileRow.closest('[data-file-row]')!);

    // Sidebar should now be closed on mobile
    await waitFor(() => {
      expect(toggleButton).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getByTitle('Collapse file (Alt+Click to collapse all)')).toBeInTheDocument();
    });
    expect(mockToggleFileViewed).not.toHaveBeenCalled();
    // Opening and closing the drawer on a phone leaves the wide-screen setting alone.
    expect(readClientSettings().sidebarOpen).toBeUndefined();
  });

  it('closes the sidebar when the window narrows and restores it when it widens', async () => {
    vi.mocked(useViewport).mockReturnValue({ isMobile: false, isDesktop: true });
    mockFetch(mockDiffResponse);
    const view = renderApp();
    const toggleButton = await screen.findByRole('button', { name: /toggle file tree panel/i });
    expect(toggleButton).toHaveAttribute('aria-expanded', 'true');

    vi.mocked(useViewport).mockReturnValue({ isMobile: true, isDesktop: false });
    view.rerender(
      <HotkeysProvider initiallyActiveScopes={['navigation']}>
        <App />
      </HotkeysProvider>,
    );
    expect(toggleButton).toHaveAttribute('aria-expanded', 'false');

    vi.mocked(useViewport).mockReturnValue({ isMobile: false, isDesktop: true });
    view.rerender(
      <HotkeysProvider initiallyActiveScopes={['navigation']}>
        <App />
      </HotkeysProvider>,
    );
    expect(toggleButton).toHaveAttribute('aria-expanded', 'true');
    expect(readClientSettings().sidebarOpen).toBeUndefined();
  });
});

describe('App Component - Review navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockConfirm.mockReturnValue(false);
  });

  it('loads a bookmarked comparison, preserves other query parameters, and drops the token', async () => {
    window.history.replaceState(
      { retained: true },
      '',
      '/?base=chosen-base&target=chosen-tip&baseMode=merge-base&retained=yes#gavel-token=fixture',
    );
    mockFetch({
      ...mockDiffResponse,
      baseCommitish: 'resolved-base',
      targetCommitish: 'resolved-tip',
      requestedBaseCommitish: 'chosen-base',
      requestedTargetCommitish: 'chosen-tip',
      requestedBaseMode: 'merge-base',
    });
    renderApp();
    await waitFor(() => {
      const first = vi
        .mocked(global.fetch)
        .mock.calls.find(([url]) => String(url).startsWith('/api/diff'));
      const params = new URL(String(first?.[0]), window.location.origin).searchParams;
      expect(params.get('base')).toBe('chosen-base');
      expect(params.get('target')).toBe('chosen-tip');
      expect(params.get('baseMode')).toBe('merge-base');
    });
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get('base')).toBe('chosen-base'),
    );
    expect(new URLSearchParams(window.location.search).get('retained')).toBe('yes');
    expect(window.location.hash).toBe('');
    expect(window.history.state).toMatchObject({ retained: true });
  });

  it('records the launch comparison without adding an extra Back step', async () => {
    mockFetch({
      ...mockDiffResponse,
      baseCommitish: 'base-a',
      targetCommitish: '.',
      requestedBaseCommitish: 'HEAD',
      requestedTargetCommitish: '.',
    });
    const length = window.history.length;
    renderApp();
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get('base')).toBe('HEAD'),
    );
    expect(new URLSearchParams(window.location.search).get('target')).toBe('.');
    expect(window.history.length).toBe(length);
  });

  it.each([
    { base: 'HEAD', mode: undefined },
    { base: 'main', mode: 'merge-base' as const },
  ])('continues following $base after reload and a ref update', async ({ base, mode }) => {
    let resolvedBase = 'before-commit';
    vi.mocked(global.fetch).mockImplementation((input) => {
      const url = new URL(String(input), window.location.origin);
      let payload: unknown = {};
      if (url.pathname === '/api/diff') {
        payload = {
          ...mockDiffResponse,
          baseCommitish:
            url.searchParams.get('base') === 'before-commit' ? 'before-commit' : resolvedBase,
          targetCommitish: '.',
          requestedBaseCommitish: url.searchParams.get('base') ?? base,
          requestedTargetCommitish: '.',
          requestedBaseMode: mode,
        };
      } else if (url.pathname === '/api/revisions') {
        payload = { specialOptions: [], branches: [], commits: [] };
      } else if (url.pathname === '/api/comments-json') {
        payload = { version: 1, cursor: 'test:1', threads: [] };
      }
      return Promise.resolve({ ok: true, json: async () => payload } as Response);
    });
    const firstVisit = renderApp();
    await waitFor(() => expect(commentContext().slice(0, 2)).toEqual(['before-commit', '.']));
    firstVisit.unmount();
    resolvedBase = 'after-commit';
    renderApp();
    await waitFor(() => expect(commentContext().slice(0, 2)).toEqual(['after-commit', '.']));
    expect(new URLSearchParams(window.location.search).get('base')).toBe(base);
    expect(new URLSearchParams(window.location.search).get('baseMode')).toBe(mode ?? null);
  });

  it('keeps the launch comparison on refresh after another client changes the server selection', async () => {
    let defaultTarget = '.';
    vi.mocked(global.fetch).mockImplementation((input) => {
      const url = new URL(String(input), window.location.origin);
      let payload: unknown = {};
      if (url.pathname === '/api/diff') {
        const target = url.searchParams.get('target') ?? defaultTarget;
        payload = {
          ...mockDiffResponse,
          baseCommitish: target === '.' ? 'base-a' : 'base-b',
          targetCommitish: target,
          requestedBaseCommitish: 'HEAD',
          requestedTargetCommitish: target,
        };
      } else if (url.pathname === '/api/revisions') {
        payload = { specialOptions: [], branches: [], commits: [] };
      } else if (url.pathname === '/api/comments-json') {
        payload = { version: 1, cursor: 'test:1', threads: [] };
      }
      return Promise.resolve({ ok: true, json: async () => payload } as Response);
    });
    renderApp();
    await waitFor(() => expect(commentContext().slice(0, 2)).toEqual(['base-a', '.']));
    defaultTarget = 'other-client-tip';
    const refresh = vi.mocked(useFileWatch).mock.calls.at(-1)?.[0];
    await act(async () => refresh?.());
    expect(commentContext().slice(0, 2)).toEqual(['base-a', '.']);
  });

  it('picks a revision from the menu without adding a history entry', async () => {
    const reviewA = {
      ...mockDiffResponse,
      baseCommitish: 'base-a',
      targetCommitish: '.',
      requestedBaseCommitish: 'HEAD',
      requestedTargetCommitish: '.',
    };
    const reviewB = {
      ...mockDiffResponse,
      baseCommitish: 'base-b',
      targetCommitish: 'tip-b',
      requestedBaseCommitish: 'HEAD^',
      requestedTargetCommitish: 'HEAD',
    };
    vi.mocked(global.fetch).mockImplementation((input) => {
      const url = new URL(String(input), window.location.origin);
      let payload: unknown = {};
      if (url.pathname === '/api/diff') {
        payload = ['HEAD', 'tip-b'].includes(url.searchParams.get('target') ?? '')
          ? reviewB
          : reviewA;
      } else if (url.pathname === '/api/revisions') {
        payload = { specialOptions: [], branches: [], commits: [] };
      } else if (url.pathname === '/api/comments-json') {
        payload = { version: 0, cursor: 'test:0', threads: [] };
      }
      return Promise.resolve({ ok: true, json: async () => payload } as Response);
    });
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: /Revision menu:/ }));
    const entries = window.history.length;
    fireEvent.click(await screen.findByRole('button', { name: 'HEAD' }));
    await waitFor(() => expect(commentContext().slice(0, 2)).toEqual(['base-b', 'tip-b']));
    expect(new URLSearchParams(window.location.search).get('target')).toBe('HEAD');
    expect(window.history.length).toBe(entries);
  });
});

describe('App Component - Retained conversation contexts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
  });

  it('reopens the saved resolved merge-base context after HEAD moves to another branch', async () => {
    const archived = [
      createMockThread({
        id: 'archived',
        filePath: 'test.ts',
        line: 1,
        body: 'Earlier branch conversation',
      }),
    ];
    vi.mocked(global.fetch).mockImplementation((input) => {
      const url = new URL(String(input), window.location.origin);
      let payload: unknown = {};
      if (url.pathname === '/api/diff') {
        const saved = url.searchParams.get('base') === 'saved-base';
        const mode = url.searchParams.get('baseMode') === 'merge-base' ? 'merge-base' : undefined;
        payload = {
          ...mockDiffResponse,
          baseCommitish: saved
            ? mode && url.searchParams.get('retainedReview') !== '1'
              ? 'recomputed-ancestor'
              : 'saved-base'
            : 'current-base',
          targetCommitish: url.searchParams.get('target') ?? '.',
          requestedBaseCommitish: url.searchParams.get('base') ?? 'HEAD',
          requestedTargetCommitish: url.searchParams.get('target') ?? '.',
          requestedBaseMode: mode,
        };
      } else if (url.pathname === '/api/revisions') {
        payload = { specialOptions: [], branches: [], commits: [] };
      } else if (url.pathname === '/api/conversation/snapshot') {
        payload = {
          reviews: [
            {
              selection: {
                baseCommitish: 'saved-base',
                targetCommitish: '.',
                baseMode: 'merge-base',
              },
              // A proposed commit message would replace the revision picker with tabs.
              summary: { commitMessage: '', rationale: 'Archived branch review' },
              threads: archived,
            },
          ],
        };
      } else if (url.pathname === '/api/comments-json') {
        payload = {
          version: 1,
          cursor: 'test:1',
          threads:
            url.searchParams.get('base') === 'saved-base' &&
            url.searchParams.get('baseMode') === 'merge-base'
              ? archived
              : [],
        };
      }
      return Promise.resolve({ ok: true, json: async () => payload } as Response);
    });
    const firstVisit = renderApp();
    fireEvent.click(await screen.findByRole('button', { name: /Revision menu:/ }));
    fireEvent.click(
      await screen.findByRole('button', { name: /Return to Archived branch review/ }),
    );
    await waitFor(() => expect(commentContext().slice(0, 2)).toEqual(['saved-base', '.']));
    expect(commentContext()[2]).toBe('merge-base');
    await waitFor(() => expect(vi.mocked(useDiffComments).mock.lastCall?.[1]).toEqual(archived));
    expect(new URLSearchParams(window.location.search).get('retainedReview')).toBe('1');
    firstVisit.unmount();
    renderApp();
    await waitFor(() => expect(commentContext().slice(0, 2)).toEqual(['saved-base', '.']));
    expect(commentContext()[2]).toBe('merge-base');
    const request = vi
      .mocked(global.fetch)
      .mock.calls.filter(([url]) => String(url).startsWith('/api/diff'))
      .at(-1);
    expect(new URL(String(request?.[0]), window.location.origin).searchParams.get('baseMode')).toBe(
      'merge-base',
    );
    expect(
      new URL(String(request?.[0]), window.location.origin).searchParams.get('retainedReview'),
    ).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: /Revision menu:/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'HEAD' }));
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get('retainedReview')).toBeNull(),
    );
  });

  it('can reopen a server-retained review that predates browser history', async () => {
    vi.mocked(global.fetch).mockImplementation((input) => {
      const url = new URL(String(input), window.location.origin);
      let payload: unknown = {};
      if (url.pathname === '/api/diff') {
        payload = { ...mockDiffResponse, baseCommitish: 'base-b', targetCommitish: 'tip-b' };
      } else if (url.pathname === '/api/revisions') {
        payload = { specialOptions: [], branches: [], commits: [] };
      } else if (url.pathname === '/api/conversation/snapshot') {
        payload = {
          reviews: [
            {
              selection: { baseCommitish: 'base-a', targetCommitish: 'tip-a' },
              // A proposed commit message would replace the revision picker with tabs.
              summary: { commitMessage: '', rationale: 'Earlier review' },
              threads: [{}],
            },
            {
              selection: { baseCommitish: 'empty-base', targetCommitish: 'empty-tip' },
              summary: { commitMessage: '', rationale: '' },
              threads: [],
            },
            {
              selection: { baseCommitish: 'why-base', targetCommitish: 'why-tip' },
              summary: { commitMessage: '', rationale: 'Retained rationale' },
              threads: [],
            },
          ],
        };
      }
      return Promise.resolve({ ok: true, json: async () => payload } as Response);
    });
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: /Revision menu:/ }));
    expect(
      await screen.findByRole('button', { name: /Return to Retained rationale/ }),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: /Return to empty-base/ })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /Return to Earlier review/ }));
    await waitFor(() => {
      const calls = vi
        .mocked(global.fetch)
        .mock.calls.filter(([url]) => String(url).startsWith('/api/diff'));
      const params = new URL(String(calls.at(-1)?.[0]), window.location.origin).searchParams;
      expect(params.get('base')).toBe('base-a');
      expect(params.get('target')).toBe('tip-a');
    });
  });

  it.each([false, true])(
    'ignores a delayed comment refresh after switching reviews (return=%s)',
    async (returnToOriginal) => {
      let delayRefresh = false;
      let completeRefresh: ((response: Response) => void) | undefined;
      const oldThreads = [
        createMockThread({ id: 'old', filePath: 'test.ts', line: 1, body: 'Late old context' }),
      ];
      vi.mocked(global.fetch).mockImplementation((input) => {
        const url = new URL(String(input), window.location.origin);
        let payload: unknown = {};
        if (url.pathname === '/api/diff') {
          const other = ['HEAD', 'tip-b'].includes(url.searchParams.get('target') ?? '');
          payload = {
            ...mockDiffResponse,
            baseCommitish: other ? 'base-b' : 'base-a',
            targetCommitish: other ? 'tip-b' : '.',
            requestedBaseCommitish: other ? 'HEAD^' : 'HEAD',
            requestedTargetCommitish: other ? 'HEAD' : '.',
          };
        } else if (url.pathname === '/api/revisions') {
          payload = { specialOptions: [], branches: [], commits: [] };
        } else if (url.pathname === '/api/comments-json') {
          if (delayRefresh && url.searchParams.get('target') === '.') {
            delayRefresh = false;
            return new Promise<Response>((resolve) => {
              completeRefresh = resolve;
            });
          }
          payload = { version: 7, cursor: 'test:7', threads: [] };
        }
        return Promise.resolve({ ok: true, json: async () => payload } as Response);
      });
      renderApp();
      await screen.findByRole('button', { name: /Revision menu:/ });
      await waitFor(() => expect(commentContext().slice(0, 2)).toEqual(['base-a', '.']));
      const refresh = vi.mocked(useFileWatch).mock.calls.at(-1)?.[1];
      if (!refresh) throw new Error('Missing comment refresh handler');
      delayRefresh = true;
      let pending: void | Promise<void>;
      act(() => {
        pending = refresh();
      });
      fireEvent.click(screen.getByRole('button', { name: /Revision menu:/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'HEAD' }));
      await waitFor(() => expect(commentContext().slice(0, 2)).toEqual(['base-b', 'tip-b']));
      if (returnToOriginal) {
        fireEvent.click(screen.getByRole('button', { name: /Revision menu:/ }));
        fireEvent.click(
          await screen.findByRole('button', { name: 'HEAD...Uncommitted (merge-base)' }),
        );
        await waitFor(() => expect(commentContext().slice(0, 2)).toEqual(['base-a', '.']));
      }
      vi.mocked(useDiffComments).mockClear();
      await act(async () => {
        completeRefresh?.({
          ok: true,
          // The server's versions only grow, so a read that started earlier carries a lower one.
          json: async () => ({ version: 1, cursor: 'test:1', threads: oldThreads }),
        } as Response);
        await pending;
      });
      expect(
        vi.mocked(useDiffComments).mock.calls.map(([, threads]) => threads),
      ).not.toContainEqual(oldThreads);
    },
  );

  it('ignores a review-ops answer for the previous review after switching reviews', async () => {
    const oldThreads = [
      createMockThread({ id: 'old-save', filePath: 'test.ts', line: 1, body: 'Old save' }),
    ];
    let completeSave: ((response: Response) => void) | undefined;
    let sentIds: string[] = [];
    vi.mocked(global.fetch).mockImplementation((input, init) => {
      const url = new URL(String(input), window.location.origin);
      let payload: unknown = {};
      if (url.pathname === '/api/diff') {
        const other = ['HEAD', 'tip-b'].includes(url.searchParams.get('target') ?? '');
        payload = {
          ...mockDiffResponse,
          baseCommitish: other ? 'base-b' : 'base-a',
          targetCommitish: other ? 'tip-b' : '.',
          requestedBaseCommitish: other ? 'HEAD^' : 'HEAD',
          requestedTargetCommitish: other ? 'HEAD' : '.',
        };
      } else if (url.pathname === '/api/revisions') {
        payload = { specialOptions: [], branches: [], commits: [] };
      } else if (url.pathname === '/api/comments-json') {
        payload = { version: 7, cursor: 'test:7', threads: [] };
      } else if (url.pathname === '/api/review-ops') {
        sentIds = (JSON.parse(String(init?.body)) as { ops: Array<{ id: string }> }).ops.map(
          ({ id }) => id,
        );
        return new Promise<Response>((resolve) => {
          completeSave = resolve;
        });
      }
      return Promise.resolve({ ok: true, json: async () => payload } as Response);
    });
    renderApp();
    await waitFor(() => expect(commentContext().slice(0, 2)).toEqual(['base-a', '.']));
    const enqueue = vi.mocked(useDiffComments).mock.lastCall![2];
    act(() => void enqueue({ type: 'thread.add', thread: oldThreads[0]! }));
    await waitFor(() => expect(completeSave).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: /Revision menu:/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'HEAD' }));
    await waitFor(() => expect(commentContext().slice(0, 2)).toEqual(['base-b', 'tip-b']));

    vi.mocked(useDiffComments).mockClear();
    await act(async () => {
      completeSave?.(
        Response.json({
          version: 99,
          cursor: 'test:99',
          results: sentIds.map((id) => ({ id, status: 'applied' })),
          threads: oldThreads,
        }),
      );
    });

    expect(vi.mocked(useDiffComments).mock.calls.map(([, threads]) => threads)).not.toContainEqual(
      oldThreads,
    );
  });
});

describe('App Component - Custom tab title', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComments = [];
    mockConfirm.mockReturnValue(false);
  });

  it('sets document.title from the diff response when --title is provided', async () => {
    mockFetch({
      ...mockDiffResponse,
      title: 'DEV-1234 review',
      reviewContext: {
        source: 'git',
        repositoryName: 'example-project',
        repositoryPath: '/work/repo',
        workingDirectory: '/work/repo',
        hostname: 'host',
      },
    });

    renderApp();

    await waitFor(() => {
      expect(document.title).toBe('DEV-1234 review');
    });
  });
});

describe('App Component - Committed review summaries', () => {
  it.each([
    { committed: true, label: 'Commit message' },
    { committed: false, label: 'Proposed commit message' },
  ])('labels the summary as $label and displays its full message', async ({ committed, label }) => {
    const message =
      'fix: preserve café context\n\nKeep the explanation and trailers.\n\nRefs: #123\n';
    mockComments = [];
    mockFetch({
      ...mockDiffResponse,
      targetCommitMessage: committed ? message : undefined,
    });
    const fallback = vi.mocked(global.fetch).getMockImplementation()!;
    vi.mocked(global.fetch).mockImplementation((input, init) =>
      String(input).startsWith('/api/review-summary')
        ? Promise.resolve({
            ok: true,
            json: async () => ({ commitMessage: message, rationale: '', version: 1 }),
          } as Response)
        : fallback(input, init),
    );

    renderApp();

    await waitFor(() =>
      expect(screen.getByRole('group', { name: label }).textContent).toBe(message),
    );
    expect(
      screen.queryByRole('group', {
        name: committed ? 'Proposed commit message' : 'Commit message',
      }),
    ).toBeNull();
  });
});

describe('guide drawer', () => {
  it('shows the change summary as the guide’s overview, outside the diff', async () => {
    mockComments = [];
    mockFetch(mockDiffResponse);
    const fallback = vi.mocked(global.fetch).getMockImplementation()!;
    vi.mocked(global.fetch).mockImplementation((input, init) =>
      String(input).startsWith('/api/review-summary')
        ? Promise.resolve(Response.json({ commitMessage: '', rationale: 'Faster.', version: 1 }))
        : fallback(input, init),
    );
    renderApp();
    const why = await screen.findByRole('group', { name: 'Why this change' });
    expect(screen.getByRole('region', { name: 'Guide' })).toContainElement(why);
    expect(screen.getByRole('main')).not.toContainElement(why);
    expect(screen.queryByRole('button', { name: 'Change summary' })).toBeNull();
  });

  it('leaves the guide out of a review with no notes and no summary', async () => {
    mockComments = [];
    mockFetch(mockDiffResponse);
    renderApp();
    await screen.findByRole('main');
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    expect(screen.queryByRole('region', { name: 'Guide' })).toBeNull();
  });

  it('lists the agent’s notes as steps, and keeps them out of the diff', async () => {
    const agentNote = createMockThread({
      id: 'guide-1',
      filePath: 'test.ts',
      line: 2,
      body: 'The second line starts the loop. It ends at the return.',
      author: 'claude-code',
    });
    agentNote.messages[0]!.origin = 'agent';
    mockComments = [
      agentNote,
      createMockThread({ id: 'mine', filePath: 'test.ts', line: 1, body: 'Why here?' }),
    ];
    mockFetch({
      ...mockDiffResponse,
      files: [
        {
          ...mockDiffResponse.files[0]!,
          chunks: [
            {
              header: '@@ -0,0 +1,2 @@',
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: 2,
              lines: [
                { type: 'add', content: 'line one', newLineNumber: 1 },
                { type: 'add', content: 'line two', newLineNumber: 2 },
              ],
            },
          ],
        },
      ],
    });
    renderApp();
    const guide = await screen.findByRole('region', { name: 'Guide' });
    const main = screen.getByRole('main');
    await within(main).findByText('Why here?');
    expect(within(main).queryByText(/The second line starts the loop/)).toBeNull();

    fireEvent.click(
      within(guide).getByRole('button', { name: /The second line starts the loop\./ }),
    );
    expect(within(guide).getByText('Step 1 of 1')).toBeInTheDocument();
    expect(
      within(guide).getByText('The second line starts the loop. It ends at the return.'),
    ).toBeInTheDocument();
    // The cursor moves to the step's line, whose gutter mark and tint show it as selected.
    // Side by side, the cursor and the tint mark cells rather than the row.
    await waitFor(() =>
      expect(
        Array.from(document.querySelectorAll('.keyboard-cursor'), (cell) => cell.textContent),
      ).toContain('line two'),
    );
    const mark = within(main).getByRole('button', { name: 'Show guide step 1' });
    expect(mark).toHaveAttribute('data-active');
    expect(main.querySelector('.guide-step-active')).toHaveTextContent('line two');
  });
});

describe('sidebar comment jumps', () => {
  it('opens a viewed file and focuses its first displayed message, even if that thread is resolved', async () => {
    mockHasLoadedInitialViewedFiles = true;
    mockViewedFiles = new Set(['test.ts']);
    const first = createMockThread({
      id: 'first-message',
      filePath: 'test.ts',
      line: 1,
      body: 'First message',
    });
    first.resolution = { resolved: true, updatedAt: first.updatedAt };
    mockComments = [
      createMockThread({
        id: 'later-message',
        filePath: 'test.ts',
        line: 2,
        body: 'Later message',
      }),
      first,
    ];
    mockFetch({
      ...mockDiffResponse,
      files: [
        {
          ...mockDiffResponse.files[0]!,
          chunks: [
            {
              header: '@@ -0,0 +1,2 @@',
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: 2,
              lines: [
                { type: 'add', content: 'line one', newLineNumber: 1 },
                { type: 'add', content: 'line two', newLineNumber: 2 },
              ],
            },
          ],
        },
      ],
    });
    renderApp();
    await screen.findByTitle('Expand file (Alt+Click to expand all)');
    fireEvent.click(screen.getByRole('button', { name: 'Jump to first comment in test.ts' }));
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute('id', 'comment-thread-first-message'),
    );
    expect(screen.getByTitle('Collapse file (Alt+Click to collapse all)')).toBeInTheDocument();
    expect(
      document
        .getElementById('comment-thread-first-message')
        ?.querySelector('button[aria-expanded]'),
    ).toHaveAttribute('aria-expanded', 'true');
    expect(mockViewedFiles.has('test.ts')).toBe(true);
    expect(mockToggleFileViewed).not.toHaveBeenCalled();
  });
});
