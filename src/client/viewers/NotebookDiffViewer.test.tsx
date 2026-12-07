import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DiffFile } from '../../types/diff';
import type { MergedChunk } from '../hooks/useExpandedLines';

import { NotebookDiffViewer } from './NotebookDiffViewer';
import type { DiffViewerBodyProps } from './types';

const notebookContent = JSON.stringify({
  cells: [
    {
      cell_type: 'markdown',
      source: ['# Notebook title\n'],
      metadata: {},
    },
    {
      cell_type: 'code',
      source: ['print("hi")\n'],
      execution_count: 1,
      metadata: {},
    },
  ],
  metadata: {
    language_info: {
      name: 'python',
    },
  },
  nbformat: 4,
  nbformat_minor: 5,
});

const createFile = (overrides: Partial<DiffFile> = {}): DiffFile => ({
  path: 'docs/notebook.ipynb',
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
    lines: [
      {
        type: 'context',
        content: notebookContent,
        oldLineNumber: 1,
        newLineNumber: 1,
      },
    ],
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
  render(<NotebookDiffViewer {...createProps(overrides)} />);

describe('NotebookDiffViewer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows Full Preview tab only after notebook content loads', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: true,
      text: async () => notebookContent,
    });

    renderViewer();

    expect(screen.queryByRole('button', { name: 'Full Preview' })).not.toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Full Preview' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Full Preview' }));

    expect(await screen.findByText('Notebook title')).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/blob/docs%2Fnotebook.ipynb?ref=HEAD~1',
      undefined,
    );
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/blob/docs%2Fnotebook.ipynb?ref=HEAD',
      undefined,
    );
  });

  it('opens upper-case external links in a new tab and drops protocol-relative ones', async () => {
    const linkNotebook = JSON.stringify({
      cells: [
        {
          cell_type: 'markdown',
          source: ['[upper](HTTPS://example.com/a) [proto](//evil.example/x) [rel](./docs/a.md)\n'],
          metadata: {},
        },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    });
    (global.fetch as any).mockResolvedValue({ ok: true, text: async () => linkNotebook });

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
  // the page; rendered cells give their headings no IDs to scroll to anyway.
  it('follows no same-page fragment link, so it adds no history entry', async () => {
    const linkNotebook = JSON.stringify({
      cells: [{ cell_type: 'markdown', source: ['[Install](#install)\n'], metadata: {} }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    });
    (global.fetch as any).mockResolvedValue({ ok: true, text: async () => linkNotebook });
    renderViewer();
    fireEvent.click(await screen.findByRole('button', { name: 'Full Preview' }));
    const install = await screen.findByRole('link', { name: 'Install' });
    expect(install).toHaveAttribute('href', '#install');
    expect(fireEvent.click(install)).toBe(false);
  });

  // The working tree may have moved on since the capture, so a named review reads neither ref.
  it("reads both sides from a named review's capture", async () => {
    (global.fetch as any).mockResolvedValue({ ok: true, text: async () => notebookContent });

    renderViewer({
      baseCommitish: 'abc123',
      targetCommitish: '.',
      capture: { name: 'task', version: 2 },
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Full Preview' }));

    expect(await screen.findByText('Notebook title')).toBeInTheDocument();
    expect(
      [...new Set((global.fetch as any).mock.calls.map(([url]: [string]) => url))].sort((a, b) =>
        String(a).localeCompare(String(b)),
      ),
    ).toEqual([
      '/api/blob/docs%2Fnotebook.ipynb?review=task&version=2&side=new',
      '/api/blob/docs%2Fnotebook.ipynb?review=task&version=2&side=old',
    ]);
  });

  // Diff Preview compares the whole notebooks, so it cannot leave out the hunks "New since vN"
  // hides; it says so instead.
  it('says Diff Preview shows every change when the changes-since view hides a hunk', async () => {
    const changed = notebookContent.replace('Notebook title', 'Changed title');
    (global.fetch as any).mockImplementation(async (url: string) => ({
      ok: true,
      text: async () => (url.includes('HEAD~1') ? notebookContent : changed),
    }));
    const hidden = { ...mergedChunks[0]!, lines: [], unchangedSince: 1 };

    renderViewer({ mergedChunks: [hidden] });
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'Diff Preview' }));

    expect(
      await screen.findByText('Shows every change, including ones unchanged since v1.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Changed title')).toBeInTheDocument();
  });

  it('does not show Full Preview tab when notebook content cannot be fetched', async () => {
    (global.fetch as any).mockResolvedValue({
      ok: false,
      text: async () => '',
    });

    renderViewer();

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    expect(screen.queryByRole('button', { name: 'Full Preview' })).not.toBeInTheDocument();
  });
});
