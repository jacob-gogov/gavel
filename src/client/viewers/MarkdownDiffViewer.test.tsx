import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import mermaid from 'mermaid';

import type { DiffFile } from '../../types/diff';
import type { MergedChunk } from '../hooks/useExpandedLines';

import { MarkdownDiffViewer } from './MarkdownDiffViewer';
import type { DiffViewerBodyProps } from './types';

vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn().mockResolvedValue({
      svg: '<svg><title>Mermaid</title></svg>',
      bindFunctions: undefined,
    }),
  },
}));

const createFile = (overrides: Partial<DiffFile> = {}): DiffFile => ({
  path: 'docs/guide.md',
  status: 'modified',
  additions: 1,
  deletions: 1,
  chunks: [],
  ...overrides,
});

const mergedChunks: MergedChunk[] = [
  {
    header: '@@ -1 +1 @@',
    oldStart: 1,
    oldLines: 1,
    newStart: 1,
    newLines: 1,
    lines: [{ type: 'context', content: '# Title', oldLineNumber: 1, newLineNumber: 1 }],
    originalIndices: [0],
    hiddenLinesBefore: 0,
    hiddenLinesAfter: 0,
  },
];

const createProps = (overrides: Partial<DiffViewerBodyProps> = {}): DiffViewerBodyProps => ({
  file: createFile(),
  threads: [],
  diffMode: 'unified',
  mergedChunks,
  isExpandLoading: false,
  expandHiddenLines: vi.fn().mockResolvedValue(undefined),
  expandAllBetweenChunks: vi.fn().mockResolvedValue(undefined),
  onAddComment: vi.fn().mockResolvedValue(undefined),
  onGenerateThreadPrompt: vi.fn(),
  onToggleThreadResolved: vi.fn(),
  onReplyToThread: vi.fn().mockResolvedValue(undefined),
  onRemoveMessage: vi.fn(),
  onUpdateMessage: vi.fn(),
  baseCommitish: 'HEAD~1',
  targetCommitish: 'HEAD',
  ...overrides,
});

const renderViewer = (overrides: Partial<DiffViewerBodyProps> = {}) =>
  render(<MarkdownDiffViewer {...createProps(overrides)} />);

const mermaidChunks: MergedChunk[] = [
  {
    header: '@@ -1,4 +1,4 @@',
    oldStart: 1,
    oldLines: 4,
    newStart: 1,
    newLines: 4,
    lines: [
      { type: 'context', content: '```mermaid', oldLineNumber: 1, newLineNumber: 1 },
      { type: 'context', content: 'graph TD', oldLineNumber: 2, newLineNumber: 2 },
      { type: 'context', content: '  Start --> Finish', oldLineNumber: 3, newLineNumber: 3 },
      { type: 'context', content: '```', oldLineNumber: 4, newLineNumber: 4 },
    ],
    originalIndices: [0, 1, 2, 3],
    hiddenLinesBefore: 0,
    hiddenLinesAfter: 0,
  },
];

const htmlCommentChunks: MergedChunk[] = [
  {
    header: '@@ -1 +1 @@',
    oldStart: 1,
    oldLines: 1,
    newStart: 1,
    newLines: 1,
    lines: [
      { type: 'context', content: '  <!-- hidden note -->  ', oldLineNumber: 1, newLineNumber: 1 },
    ],
    originalIndices: [0],
    hiddenLinesBefore: 0,
    hiddenLinesAfter: 0,
  },
];

const codeFenceDiffChunks: MergedChunk[] = [
  {
    header: '@@ -1,7 +1,9 @@',
    oldStart: 1,
    oldLines: 7,
    newStart: 1,
    newLines: 9,
    lines: [
      {
        type: 'context',
        content: 'AIエージェントから使えるようにする',
        oldLineNumber: 1,
        newLineNumber: 1,
      },
      { type: 'context', content: '', oldLineNumber: 2, newLineNumber: 2 },
      { type: 'context', content: '```bash', oldLineNumber: 3, newLineNumber: 3 },
      {
        type: 'delete',
        content: 'npx skills add yoshiko-pg/difit # エージェントにスキルを追加',
        oldLineNumber: 4,
        newLineNumber: undefined,
      },
      {
        type: 'add',
        content: 'npx skills add yoshiko-pg/difit # エージェントにスキル群を追加',
        oldLineNumber: undefined,
        newLineNumber: 4,
      },
      { type: 'context', content: '```', oldLineNumber: 5, newLineNumber: 5 },
      { type: 'context', content: '', oldLineNumber: 6, newLineNumber: 6 },
      {
        type: 'context',
        content: 'インストールされる主な skill:',
        oldLineNumber: 7,
        newLineNumber: 7,
      },
    ],
    originalIndices: [0, 1, 2, 3, 4, 5, 6, 7],
    hiddenLinesBefore: 0,
    hiddenLinesAfter: 0,
  },
];

const frontmatterChangedChunks: MergedChunk[] = [
  {
    header: '@@ -1,5 +1,5 @@',
    oldStart: 1,
    oldLines: 5,
    newStart: 1,
    newLines: 5,
    lines: [
      { type: 'context', content: '---', oldLineNumber: 1, newLineNumber: 1 },
      { type: 'delete', content: 'title: Old', oldLineNumber: 2, newLineNumber: undefined },
      { type: 'add', content: 'title: New', oldLineNumber: undefined, newLineNumber: 2 },
      { type: 'context', content: '---', oldLineNumber: 3, newLineNumber: 3 },
      { type: 'context', content: '', oldLineNumber: 4, newLineNumber: 4 },
      { type: 'context', content: '# Heading', oldLineNumber: 5, newLineNumber: 5 },
      { type: 'context', content: 'Body text here.', oldLineNumber: 6, newLineNumber: 6 },
    ],
    originalIndices: [0, 1, 2, 3, 4, 5, 6],
    hiddenLinesBefore: 0,
    hiddenLinesAfter: 0,
  },
];

const bodyOnlyChangeChunks: MergedChunk[] = [
  {
    header: '@@ -5,4 +5,4 @@',
    oldStart: 5,
    oldLines: 4,
    newStart: 5,
    newLines: 4,
    lines: [
      { type: 'context', content: '# Heading', oldLineNumber: 5, newLineNumber: 5 },
      { type: 'context', content: '', oldLineNumber: 6, newLineNumber: 6 },
      { type: 'delete', content: 'Old body text.', oldLineNumber: 7, newLineNumber: undefined },
      { type: 'add', content: 'New body text.', oldLineNumber: undefined, newLineNumber: 7 },
    ],
    originalIndices: [0, 1, 2, 3],
    hiddenLinesBefore: 4,
    hiddenLinesAfter: 0,
  },
];

const midFileHrChunks: MergedChunk[] = [
  {
    header: '@@ -60,4 +60,4 @@',
    oldStart: 60,
    oldLines: 4,
    newStart: 60,
    newLines: 4,
    lines: [
      { type: 'context', content: '---', oldLineNumber: 60, newLineNumber: 60 },
      { type: 'context', content: 'Some closing text.', oldLineNumber: 61, newLineNumber: 61 },
      { type: 'delete', content: 'Original ending line.', oldLineNumber: 62 },
      { type: 'add', content: 'Changed ending line.', newLineNumber: 62 },
    ],
    originalIndices: [0, 1, 2, 3],
    hiddenLinesBefore: 59,
    hiddenLinesAfter: 0,
  },
];

const unchangedFrontmatterTopChunks: MergedChunk[] = [
  {
    header: '@@ -1,6 +1,6 @@',
    oldStart: 1,
    oldLines: 6,
    newStart: 1,
    newLines: 6,
    lines: [
      { type: 'context', content: '---', oldLineNumber: 1, newLineNumber: 1 },
      { type: 'context', content: 'title: Same', oldLineNumber: 2, newLineNumber: 2 },
      { type: 'context', content: '---', oldLineNumber: 3, newLineNumber: 3 },
      { type: 'context', content: '', oldLineNumber: 4, newLineNumber: 4 },
      { type: 'delete', content: 'Old body text.', oldLineNumber: 5 },
      { type: 'add', content: 'New body text.', newLineNumber: 5 },
    ],
    originalIndices: [0, 1, 2, 3, 4, 5],
    hiddenLinesBefore: 0,
    hiddenLinesAfter: 0,
  },
];

const setMatchMedia = (matches: boolean) => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
};

describe('MarkdownDiffViewer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
    setMatchMedia(true);
  });

  it('shows Full Preview tab only after prefetch succeeds', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '# Prefetched title',
    });

    renderViewer();

    expect(screen.queryByRole('button', { name: 'Full Preview' })).not.toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Full Preview' })).toBeInTheDocument();
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/blob/docs%2Fguide.md?ref=HEAD', undefined);
  });

  it('does not show Full Preview tab when prefetch fails', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: false,
      statusText: 'Not Found',
      text: async () => '',
    });

    renderViewer();

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    expect(screen.queryByRole('button', { name: 'Full Preview' })).not.toBeInTheDocument();
  });

  it('uses prefetched content without refetch when switching to Full Preview', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '# Prefetched title',
    });

    renderViewer();

    const fullPreviewButton = await screen.findByRole('button', {
      name: 'Full Preview',
    });
    fireEvent.click(fullPreviewButton);

    expect(await screen.findByText('Prefetched title')).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('renders Mermaid diagrams in Diff Preview', async () => {
    document.documentElement.setAttribute('data-theme', 'dark');
    const { container } = renderViewer({ mergedChunks: mermaidChunks });

    fireEvent.click(screen.getByRole('button', { name: 'Diff Preview' }));

    await waitFor(() => {
      expect(mermaid.initialize).toHaveBeenCalledWith({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'dark',
      });
      expect(mermaid.render).toHaveBeenCalledWith(
        expect.stringMatching(/^mermaid-diagram-/),
        'graph TD\n  Start --> Finish',
      );
    });

    expect(container.querySelector('svg')).toBeInTheDocument();
  });

  it('renders comment-only markdown lines as plain text in Diff Preview', () => {
    renderViewer({ mergedChunks: htmlCommentChunks });

    fireEvent.click(screen.getByRole('button', { name: 'Diff Preview' }));

    expect(
      screen.getByText(
        (_, element) =>
          element?.tagName === 'PRE' && element.textContent === '<!-- hidden note -->',
      ),
    ).toBeInTheDocument();
  });

  it('renders changed fenced code blocks without dropping surrounding markdown in Diff Preview', () => {
    renderViewer({ mergedChunks: codeFenceDiffChunks });

    fireEvent.click(screen.getByRole('button', { name: 'Diff Preview' }));

    const oldLine = screen.getByText(
      'npx skills add yoshiko-pg/difit # エージェントにスキルを追加',
    );
    const newLine = screen.getByText(
      'npx skills add yoshiko-pg/difit # エージェントにスキル群を追加',
    );

    expect(oldLine.closest('.markdown-preview-code')).toContainElement(newLine);
    expect(screen.getByText('インストールされる主な skill:')).toBeInTheDocument();
    expect(screen.queryByText('```bash')).not.toBeInTheDocument();
    expect(screen.queryByText('```')).not.toBeInTheDocument();
  });

  it('renders Mermaid diagrams in Full Preview', async () => {
    document.documentElement.setAttribute('data-theme', 'dark');
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '```mermaid\ngraph TD\n  A --> B\n```',
    });

    const { container } = renderViewer();

    const fullPreviewButton = await screen.findByRole('button', {
      name: 'Full Preview',
    });
    fireEvent.click(fullPreviewButton);

    await waitFor(() => {
      expect(mermaid.render).toHaveBeenCalledWith(
        expect.stringMatching(/^mermaid-diagram-/),
        'graph TD\n  A --> B',
      );
    });

    expect(container.querySelector('svg')).toBeInTheDocument();
  });

  it('opens upper-case external links in a new tab and drops protocol-relative ones', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () =>
        '[upper](HTTPS://example.com/a) [proto](//evil.example/x) [rel](./docs/a.md)',
    });

    renderViewer();

    fireEvent.click(await screen.findByRole('button', { name: 'Full Preview' }));

    const upper = await screen.findByText('upper');
    expect(upper.tagName).toBe('A');
    expect(upper).toHaveAttribute('target', '_blank');
    expect(upper).toHaveAttribute('rel', 'noreferrer');
    expect(screen.getByText('proto').tagName).toBe('SPAN');
    const rel = screen.getByText('rel');
    expect(rel).toHaveAttribute('href', './docs/a.md');
    expect(rel).not.toHaveAttribute('target');
  });

  // A native fragment navigation adds a history entry, after which the verdict toast cannot close
  // the page; the preview's headings have no IDs to scroll to anyway.
  it('follows no same-page fragment link, so it adds no history entry', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '[Install](#install) [rel](./docs/a.md)',
    });
    renderViewer();
    fireEvent.click(await screen.findByRole('button', { name: 'Full Preview' }));
    const install = await screen.findByRole('link', { name: 'Install' });
    expect(install).toHaveAttribute('href', '#install');
    expect(fireEvent.click(install)).toBe(false);
    expect(fireEvent.click(screen.getByRole('link', { name: 'rel' }))).toBe(true);
  });

  it('falls back to code when Mermaid rendering fails', async () => {
    document.documentElement.setAttribute('data-theme', 'dark');
    vi.mocked(mermaid.render).mockRejectedValueOnce(new Error('Parse error'));
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '```mermaid\ngraph TD\n  A --> B\n```',
    });

    renderViewer();

    const fullPreviewButton = await screen.findByRole('button', {
      name: 'Full Preview',
    });
    fireEvent.click(fullPreviewButton);

    expect(await screen.findByText('Unable to render Mermaid diagram.')).toBeInTheDocument();
    expect(
      screen.getByText(
        (_, element) => element?.tagName === 'PRE' && element.textContent === 'graph TD\n  A --> B',
      ),
    ).toBeInTheDocument();
  });

  it('re-renders Mermaid diagrams when data-theme changes after mount', async () => {
    document.documentElement.setAttribute('data-theme', 'dark');

    renderViewer({ mergedChunks: mermaidChunks });

    fireEvent.click(screen.getByRole('button', { name: 'Diff Preview' }));

    await waitFor(() => {
      expect(vi.mocked(mermaid.initialize)).toHaveBeenCalledWith({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'dark',
      });
    });

    document.documentElement.setAttribute('data-theme', 'light');

    await waitFor(() => {
      expect(vi.mocked(mermaid.initialize)).toHaveBeenLastCalledWith({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'default',
      });
      expect(vi.mocked(mermaid.render)).toHaveBeenCalledTimes(2);
    });
  });
});

describe('MarkdownDiffViewer two-side fetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
    setMatchMedia(true);
  });

  it('fetches both base and target blobs for a modified file', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce({ ok: true, text: async () => 'old content' })
      .mockResolvedValueOnce({ ok: true, text: async () => 'new content' });

    renderViewer();

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/blob/docs%2Fguide.md?ref=HEAD~1', undefined);
    expect(global.fetch).toHaveBeenCalledWith('/api/blob/docs%2Fguide.md?ref=HEAD', undefined);
  });

  it('fetches only the target blob for an added file', async () => {
    (global.fetch as any).mockResolvedValue({ ok: true, text: async () => 'new content' });

    renderViewer({ file: createFile({ status: 'added', additions: 5, deletions: 0 }) });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/blob/docs%2Fguide.md?ref=HEAD', undefined);
  });

  it('fetches only the base blob for a deleted file', async () => {
    (global.fetch as any).mockResolvedValue({ ok: true, text: async () => 'old content' });

    renderViewer({
      file: createFile({ status: 'deleted', additions: 0, deletions: 5, oldPath: 'old.md' }),
    });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/blob/old.md?ref=HEAD~1', undefined);
  });

  it('shows the Full Preview tab and renders base content for a deleted file', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '# Deleted doc\n\nBase body content.\n',
    });

    renderViewer({
      file: createFile({ status: 'deleted', additions: 0, deletions: 5, oldPath: 'old.md' }),
    });

    const fullPreviewButton = await screen.findByRole('button', { name: 'Full Preview' });
    fireEvent.click(fullPreviewButton);

    expect(await screen.findByText('Deleted doc')).toBeInTheDocument();
    expect(screen.getByText('Base body content.')).toBeInTheDocument();
  });

  it('shows a partial preview label in Diff Preview when only one side fails to fetch', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce({ ok: false, statusText: 'Not Found', text: async () => '' })
      .mockResolvedValueOnce({ ok: true, text: async () => '# Just body\n' });

    renderViewer();

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Diff Preview' }));

    expect(
      await screen.findByText('Base content unavailable — showing partial preview.'),
    ).toBeInTheDocument();
  });

  // The working tree may have moved on since the capture, so a named review reads neither ref.
  it("reads both sides of a renamed file from a named review's capture", async () => {
    (global.fetch as any)
      .mockResolvedValueOnce({ ok: true, text: async () => '# Old title\n' })
      .mockResolvedValueOnce({ ok: true, text: async () => '# Captured title\n' });

    renderViewer({
      file: createFile({ status: 'renamed', oldPath: 'docs/old.md' }),
      baseCommitish: 'abc123',
      targetCommitish: '.',
      capture: { name: 'task', version: 2 },
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Full Preview' }));

    expect(await screen.findByText('Captured title')).toBeInTheDocument();
    expect((global.fetch as any).mock.calls.map(([url]: [string]) => url)).toEqual([
      '/api/blob/docs%2Fold.md?review=task&version=2&side=old',
      '/api/blob/docs%2Fguide.md?review=task&version=2&side=new',
    ]);
  });

  it('does not fetch when both refs are stdin', async () => {
    renderViewer({ baseCommitish: 'stdin', targetCommitish: 'stdin' });

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Full Preview' })).not.toBeInTheDocument();
    });

    expect(global.fetch).toHaveBeenCalledTimes(0);
  });
});

describe('MarkdownFullPreview integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
    setMatchMedia(true);
  });

  it('renders content without a frontmatter table when there is no frontmatter', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '# Hello\n\nBody paragraph.\n',
    });

    renderViewer();

    const fullPreviewButton = await screen.findByRole('button', { name: 'Full Preview' });
    fireEvent.click(fullPreviewButton);

    expect(await screen.findByText('Hello')).toBeInTheDocument();
    expect(screen.getByText('Body paragraph.')).toBeInTheDocument();
    expect(screen.queryByText('Key')).not.toBeInTheDocument();
  });

  it('renders a frontmatter table above the body when frontmatter is present', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '---\ntitle: Hello\npublished: true\n---\n\n# Body\n\nText.\n',
    });

    renderViewer();

    const fullPreviewButton = await screen.findByRole('button', { name: 'Full Preview' });
    fireEvent.click(fullPreviewButton);

    expect(await screen.findByText('title')).toBeInTheDocument();
    expect(screen.getByText('Hello')).toBeInTheDocument();
    expect(screen.getByText('published')).toBeInTheDocument();
    expect(screen.getByText('true')).toBeInTheDocument();
    expect(screen.getByText('Body')).toBeInTheDocument();
    expect(screen.queryByText('---')).not.toBeInTheDocument();
  });

  it('falls back to rendering the raw body when frontmatter YAML is invalid', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '---\n[unclosed\n---\n\n# Body\n\nText.\n',
    });

    renderViewer();

    const fullPreviewButton = await screen.findByRole('button', { name: 'Full Preview' });
    fireEvent.click(fullPreviewButton);

    expect(await screen.findByText('Body')).toBeInTheDocument();
    expect(screen.queryByText('Key')).not.toBeInTheDocument();
  });
});

describe('MarkdownDiffPreview frontmatter diff', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
    setMatchMedia(true);
  });

  const goToDiffPreview = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Diff Preview' }));
  };

  it('renders a frontmatter diff table for a modified file when both sides have frontmatter', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\ntitle: Old\npublished: false\n---\n\n# Body\n',
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\ntitle: New\npublished: true\n---\n\n# Body\n',
      });

    renderViewer();

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    goToDiffPreview();

    expect(await screen.findAllByText('title')).toHaveLength(1); // modified → single Before/After row
    expect(screen.getByText('Old')).toBeInTheDocument();
    expect(screen.getByText('New')).toBeInTheDocument();
    expect(screen.getAllByText('published')).toHaveLength(1);
    expect(screen.getByText('false')).toBeInTheDocument();
    expect(screen.getByText('true')).toBeInTheDocument();
  });

  it('does not render the changed frontmatter lines as markdown below the table', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\ntitle: Old\n---\n\n# Heading\nBody text here.\n',
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\ntitle: New\n---\n\n# Heading\nBody text here.\n',
      });

    const { container } = renderViewer({ mergedChunks: frontmatterChangedChunks });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    goToDiffPreview();

    // Frontmatter change is shown in the structured table…
    expect(await screen.findByText('Old')).toBeInTheDocument();
    expect(screen.getByText('New')).toBeInTheDocument();
    expect(screen.getByText('title')).toBeInTheDocument();

    // …and the raw frontmatter delimiters are stripped from the preview blocks,
    // so no stray <hr> is rendered from the `---` lines.
    expect(container.querySelector('hr')).toBeNull();

    // Body content following the frontmatter is still rendered.
    expect(screen.getByText('Heading')).toBeInTheDocument();
    expect(screen.getByText('Body text here.')).toBeInTheDocument();
  });

  // With Git's three lines of context, an edit on line 8 starts the hunk at line 5.
  it('renders the frontmatter table when the change sits deep enough that its hunk starts below line 1', async () => {
    const frontmatter = (title: string) =>
      `---\na: 1\nb: 2\nc: 3\nd: 4\ne: 5\nf: 6\ntitle: ${title}\n---\n\n# Heading\n`;
    (global.fetch as any)
      .mockResolvedValueOnce({ ok: true, text: async () => frontmatter('Old') })
      .mockResolvedValueOnce({ ok: true, text: async () => frontmatter('New') });
    const deepChunk: MergedChunk = {
      header: '@@ -5,7 +5,7 @@',
      oldStart: 5,
      oldLines: 7,
      newStart: 5,
      newLines: 7,
      lines: [
        { type: 'context', content: 'd: 4', oldLineNumber: 5, newLineNumber: 5 },
        { type: 'context', content: 'e: 5', oldLineNumber: 6, newLineNumber: 6 },
        { type: 'context', content: 'f: 6', oldLineNumber: 7, newLineNumber: 7 },
        { type: 'delete', content: 'title: Old', oldLineNumber: 8 },
        { type: 'add', content: 'title: New', newLineNumber: 8 },
        { type: 'context', content: '---', oldLineNumber: 9, newLineNumber: 9 },
        { type: 'context', content: '', oldLineNumber: 10, newLineNumber: 10 },
        { type: 'context', content: '# Heading', oldLineNumber: 11, newLineNumber: 11 },
      ],
      originalIndices: [0, 1, 2, 3, 4, 5, 6, 7],
      hiddenLinesBefore: 4,
      hiddenLinesAfter: 0,
    };

    renderViewer({ mergedChunks: [deepChunk] });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    goToDiffPreview();

    expect(await screen.findByText('Frontmatter')).toBeInTheDocument();
    expect(screen.getByText('title')).toBeInTheDocument();
  });

  // "New since vN" hides a hunk by emptying its lines. The table compares the whole files, so it
  // still lists that hunk's frontmatter change, and says so.
  it('says the frontmatter table shows every change when the changes-since view hides a hunk', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\ntitle: Old\n---\n\n# Heading\n\nOld body.\n',
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\ntitle: New\n---\n\n# Heading\n\nNew body.\n',
      });
    const hiddenTop = { ...frontmatterChangedChunks[0]!, lines: [], unchangedSince: 1 };

    renderViewer({ mergedChunks: [hiddenTop, ...bodyOnlyChangeChunks] });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    goToDiffPreview();

    expect(
      await screen.findByText('Shows every frontmatter change, including ones unchanged since v1.'),
    ).toBeInTheDocument();
    expect(screen.getByText('title')).toBeInTheDocument();
    expect(screen.getByText('Heading')).toBeInTheDocument();
  });

  it('keeps body content when the diff starts below unchanged frontmatter', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\ntitle: Same\n---\n\n# Heading\n\nOld body text.\n',
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\ntitle: Same\n---\n\n# Heading\n\nNew body text.\n',
      });

    renderViewer({ mergedChunks: bodyOnlyChangeChunks });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    goToDiffPreview();

    // Unchanged frontmatter yields no diff table, and the leading body lines of
    // the hunk must not be mistaken for frontmatter and stripped away.
    expect(await screen.findByText('Heading')).toBeInTheDocument();
    expect(screen.getByText('Old body text.')).toBeInTheDocument();
    expect(screen.getByText('New body text.')).toBeInTheDocument();
  });

  it('keeps a body horizontal rule at the start of a mid-file chunk', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce({
        ok: true,
        text: async () =>
          '---\ntitle: Same\n---\n\nIntro.\n\n---\nSome closing text.\nOriginal ending line.\n',
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () =>
          '---\ntitle: Same\n---\n\nIntro.\n\n---\nSome closing text.\nChanged ending line.\n',
      });

    const { container } = renderViewer({ mergedChunks: midFileHrChunks });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    goToDiffPreview();

    // The chunk starts mid-file, so its leading `---` is a horizontal rule,
    // not the frontmatter delimiter; it must survive as an <hr>.
    expect(await screen.findByText('Some closing text.')).toBeInTheDocument();
    expect(container.querySelector('hr')).not.toBeNull();
    expect(screen.getByText('Original ending line.')).toBeInTheDocument();
    expect(screen.getByText('Changed ending line.')).toBeInTheDocument();
    expect(screen.queryByText('Key')).not.toBeInTheDocument();
  });

  it('strips unchanged frontmatter context without rendering a table', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\ntitle: Same\n---\n\nOld body text.\n',
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\ntitle: Same\n---\n\nNew body text.\n',
      });

    const { container } = renderViewer({ mergedChunks: unchangedFrontmatterTopChunks });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    goToDiffPreview();

    // No table for an unchanged frontmatter, and the raw frontmatter context
    // lines are stripped instead of rendering as an <hr> plus stray text.
    expect(await screen.findByText('Old body text.')).toBeInTheDocument();
    expect(screen.getByText('New body text.')).toBeInTheDocument();
    expect(screen.queryByText('Key')).not.toBeInTheDocument();
    expect(screen.queryByText('title: Same')).not.toBeInTheDocument();
    expect(container.querySelector('hr')).toBeNull();
  });

  it('renders no frontmatter table when neither side has frontmatter', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce({ ok: true, text: async () => '# Just body\n' })
      .mockResolvedValueOnce({ ok: true, text: async () => '# Just body updated\n' });

    renderViewer();

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    goToDiffPreview();

    expect(screen.queryByText('Key')).not.toBeInTheDocument();
  });

  it('shows all frontmatter keys as additions for an added file', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '---\ntitle: Hello\n---\n\n# Body\n',
    });

    const { container } = renderViewer({
      file: createFile({ status: 'added', additions: 5, deletions: 0 }),
    });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    goToDiffPreview();

    expect(await screen.findByText('title')).toBeInTheDocument();
    expect(screen.getByText('Hello')).toBeInTheDocument();
    expect(container.querySelector('td.bg-diff-addition-bg')).not.toBeNull();
  });

  it('shows all frontmatter keys as removals for a deleted file', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '---\ntitle: Bye\n---\n\n# Body\n',
    });

    const { container } = renderViewer({
      file: createFile({ status: 'deleted', additions: 0, deletions: 5, oldPath: 'old.md' }),
    });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    goToDiffPreview();

    expect(await screen.findByText('title')).toBeInTheDocument();
    expect(screen.getByText('Bye')).toBeInTheDocument();
    expect(container.querySelector('td.bg-diff-deletion-bg')).not.toBeNull();
  });

  it('falls back to a snapshot label when the base fetch fails on a modified file', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce({ ok: false, statusText: 'Not Found', text: async () => '' })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\ntitle: OnlyTarget\n---\n\n# Body\n',
      });

    renderViewer();

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    goToDiffPreview();

    expect(await screen.findByText(/target only/i)).toBeInTheDocument();
    expect(screen.getByText('title')).toBeInTheDocument();
    expect(screen.getByText('OnlyTarget')).toBeInTheDocument();
  });

  const frontmatterLineChangeChunks = (oldLine: string, newLine: string): MergedChunk[] => [
    {
      header: '@@ -1,5 +1,5 @@',
      oldStart: 1,
      oldLines: 5,
      newStart: 1,
      newLines: 5,
      lines: [
        { type: 'context', content: '---', oldLineNumber: 1, newLineNumber: 1 },
        { type: 'delete', content: oldLine, oldLineNumber: 2 },
        { type: 'add', content: newLine, newLineNumber: 2 },
        { type: 'context', content: '---', oldLineNumber: 3, newLineNumber: 3 },
        { type: 'context', content: '', oldLineNumber: 4, newLineNumber: 4 },
        { type: 'context', content: '# Heading', oldLineNumber: 5, newLineNumber: 5 },
      ],
      originalIndices: [0, 1, 2, 3, 4, 5],
      hiddenLinesBefore: 0,
      hiddenLinesAfter: 0,
    },
  ];

  // `title: [New` leaves a flow sequence open, a YAML syntax error; `title New`
  // parses as a scalar and `- New` as a sequence, neither a key/value mapping.
  // The last two values are the text each raw line renders as in the preview.
  it.each([
    ['the target does not parse', 'title: Old', 'title: [New', 'title: Old', 'title: [New'],
    ['the base does not parse', 'title: [Old', 'title: New', 'title: [Old', 'title: New'],
    ['both sides are scalars', 'title Old', 'title New', 'title Old', 'title New'],
    ['both sides are sequences', '- Old', '- New', 'Old', 'New'],
    ['a mapping becomes a scalar', 'title: Old', 'title New', 'title: Old', 'title New'],
    // A YAML comment line renders as a Markdown heading in the preview.
    ['both sides are comment-only', '# draft', '# final', 'draft', 'final'],
  ])(
    'keeps the raw frontmatter edit visible when %s',
    async (_case, oldLine, newLine, oldText, newText) => {
      (global.fetch as any)
        .mockResolvedValueOnce({
          ok: true,
          text: async () => `---\n${oldLine}\n---\n\n# Heading\n`,
        })
        .mockResolvedValueOnce({
          ok: true,
          text: async () => `---\n${newLine}\n---\n\n# Heading\n`,
        });

      const { container } = renderViewer({
        mergedChunks: frontmatterLineChangeChunks(oldLine, newLine),
      });

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledTimes(2);
      });

      goToDiffPreview();

      expect(await screen.findByText(oldText, { exact: false })).toBeInTheDocument();
      expect(screen.getByText(newText, { exact: false })).toBeInTheDocument();
      // Without a mapping on one side, a table would show every key as added or removed.
      expect(container.querySelector('table')).toBeNull();
    },
  );

  it('keeps the raw frontmatter visible for an added file whose frontmatter does not parse', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '---\ntitle: [Hello\n---\n\n# Body\n',
    });

    const { container } = renderViewer({
      file: createFile({ status: 'added', additions: 5, deletions: 0 }),
      mergedChunks: [
        {
          header: '@@ -0,0 +1,5 @@',
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 5,
          lines: [
            { type: 'add', content: '---', newLineNumber: 1 },
            { type: 'add', content: 'title: [Hello', newLineNumber: 2 },
            { type: 'add', content: '---', newLineNumber: 3 },
            { type: 'add', content: '', newLineNumber: 4 },
            { type: 'add', content: '# Body', newLineNumber: 5 },
          ],
          originalIndices: [0, 1, 2, 3, 4],
          hiddenLinesBefore: 0,
          hiddenLinesAfter: 0,
        },
      ],
    });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    goToDiffPreview();

    expect(await screen.findByText('title: [Hello', { exact: false })).toBeInTheDocument();
    expect(container.querySelector('table')).toBeNull();
  });

  type RawLine = ['context' | 'delete' | 'add', string];

  const rawLineChunks = (rawLines: RawLine[], oldStart = 1): MergedChunk[] => [
    {
      header: `@@ -${oldStart},${rawLines.length} +1,${rawLines.length} @@`,
      oldStart,
      oldLines: rawLines.length,
      newStart: 1,
      newLines: rawLines.length,
      lines: rawLines.map(([type, content]) => ({ type, content })),
      originalIndices: rawLines.map((_line, index) => index),
      hiddenLinesBefore: 0,
      hiddenLinesAfter: 0,
    },
  ];

  const literalLines = (container: HTMLElement) => {
    const fencedBlock = container.querySelector('.markdown-preview-code');
    expect(fencedBlock).not.toBeNull();
    return Array.from(fencedBlock?.children ?? []);
  };

  const lineTexts = (lines: Element[]) => lines.map((line) => line.textContent);

  const lineWithText = (lines: Element[], text: string) =>
    lines.find((line) => line.textContent === text);

  // Each case's context lines keep a key line directly above the closing `---`
  // where the edit allows it: rendered as Markdown, that pair would be an <h2>.
  it.each<[string, string, string, RawLine[], string, string]>([
    [
      'only a comment changes',
      '# draft\ntitle: Same',
      '# final\ntitle: Same',
      [
        ['context', '---'],
        ['delete', '# draft'],
        ['add', '# final'],
        ['context', 'title: Same'],
        ['context', '---'],
        ['context', ''],
        ['context', 'Body text.'],
      ],
      '# draft',
      '# final',
    ],
    [
      'only the quoting changes',
      'title: Old\nauthor: Same',
      'title: "Old"\nauthor: Same',
      [
        ['context', '---'],
        ['delete', 'title: Old'],
        ['add', 'title: "Old"'],
        ['context', 'author: Same'],
        ['context', '---'],
        ['context', ''],
        ['context', 'Body text.'],
      ],
      'title: Old',
      'title: "Old"',
    ],
    [
      'only the key order changes',
      'first: 1\nsecond: 2\nthird: 3',
      'second: 2\nfirst: 1\nthird: 3',
      [
        ['context', '---'],
        ['delete', 'first: 1'],
        ['context', 'second: 2'],
        ['add', 'first: 1'],
        ['context', 'third: 3'],
        ['context', '---'],
        ['context', ''],
        ['context', 'Body text.'],
      ],
      'first: 1',
      'first: 1',
    ],
  ])(
    'shows the literal frontmatter lines when %s',
    async (_case, oldYaml, newYaml, rawLines, oldLine, newLine) => {
      (global.fetch as any)
        .mockResolvedValueOnce({
          ok: true,
          text: async () => `---\n${oldYaml}\n---\n\nBody text.\n`,
        })
        .mockResolvedValueOnce({
          ok: true,
          text: async () => `---\n${newYaml}\n---\n\nBody text.\n`,
        });

      const { container } = renderViewer({ mergedChunks: rawLineChunks(rawLines) });

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledTimes(2);
      });

      goToDiffPreview();

      expect(await screen.findByText('Body text.')).toBeInTheDocument();
      expect(container.querySelector('table')).toBeNull();

      const lines = literalLines(container);
      // Every case ends with a blank line and the body line below the frontmatter.
      expect(lineTexts(lines)).toEqual(rawLines.slice(0, -2).map(([, text]) => text));
      const deletedLine = lines.find((line) => line.className.includes('bg-diff-deletion-bg'));
      const addedLine = lines.find((line) => line.className.includes('bg-diff-addition-bg'));
      expect(deletedLine?.textContent).toBe(oldLine);
      expect(addedLine?.textContent).toBe(newLine);

      // Routed through Markdown, a `# ` comment is an <h1> and a key line above
      // the closing `---` is an <h2>.
      expect(container.querySelector('h1')).toBeNull();
      expect(container.querySelector('h2')).toBeNull();
      expect(container.querySelector('hr')).toBeNull();
    },
  );

  it('shows the table and the literal comment when a comment changes alongside a value', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\n# draft\ntitle: Old\n---\n\nBody text.\n',
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => '---\n# final\ntitle: New\n---\n\nBody text.\n',
      });

    const { container } = renderViewer({
      mergedChunks: rawLineChunks([
        ['context', '---'],
        ['delete', '# draft'],
        ['delete', 'title: Old'],
        ['add', '# final'],
        ['add', 'title: New'],
        ['context', '---'],
        ['context', ''],
        ['context', 'Body text.'],
      ]),
    });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    goToDiffPreview();

    expect(await screen.findByText('Old')).toBeInTheDocument();
    expect(screen.getByText('New')).toBeInTheDocument();
    expect(container.querySelector('table')).not.toBeNull();

    const lines = literalLines(container);
    expect(lineWithText(lines, '# final')?.className).toContain('bg-diff-addition-bg');
    expect(lineWithText(lines, '# draft')?.className).toContain('bg-diff-deletion-bg');
    expect(container.querySelector('h1')).toBeNull();
  });

  it('shows the table and the literal comment for an added file with a comment', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => '---\n# note\ntitle: Hello\n---\n\nBody text.\n',
    });

    const { container } = renderViewer({
      file: createFile({ status: 'added', additions: 6, deletions: 0 }),
      mergedChunks: rawLineChunks(
        [
          ['add', '---'],
          ['add', '# note'],
          ['add', 'title: Hello'],
          ['add', '---'],
          ['add', ''],
          ['add', 'Body text.'],
        ],
        0,
      ),
    });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    goToDiffPreview();

    expect(await screen.findByText('Hello')).toBeInTheDocument();
    expect(container.querySelector('table')).not.toBeNull();
    expect(screen.getByText('Body text.')).toBeInTheDocument();

    const lines = literalLines(container);
    expect(lineTexts(lines)).toEqual(['---', '# note', 'title: Hello', '---']);
    expect(lineWithText(lines, '# note')?.className).toContain('bg-diff-addition-bg');
    expect(container.querySelector('h1')).toBeNull();
  });

  it('renders no frontmatter table for stdin (no fetch performed)', async () => {
    renderViewer({ baseCommitish: 'stdin', targetCommitish: 'stdin' });

    // wait a tick so any pending state settles
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(0);
    });

    goToDiffPreview();

    expect(screen.queryByText('title')).not.toBeInTheDocument();
    expect(screen.queryByText(/frontmatter/i)).not.toBeInTheDocument();
  });
});
