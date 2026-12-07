import React, { useState, useEffect, useRef, useCallback, useMemo, memo } from 'react';

import {
  type DiffFile,
  type DiffViewMode,
  type DiffSide,
  type CommentThread,
  type LineNumber,
} from '../../types/diff';
import type { NamedReviewMetadata } from '../../types/review';
import { FileLevelTokensProvider } from '../contexts/FileLevelTokensContext';
import { isGuideThread } from '../contexts/GuideStepsContext';
import { type CursorPosition } from '../hooks/keyboardNavigation';
import { useLineDraftAnchors, type LineDraftAnchor } from '../hooks/useCommentDrafts';
import { type MergedChunk } from '../hooks/useExpandedLines';
import { useFileLevelTokens } from '../hooks/useFileLevelTokens';
import { isLargeDiffFile } from '../utils/diffUtils';
import { TextDiffViewer } from '../viewers/TextDiffViewer';
import { fileCanExpandHiddenLines, fileSidesReadable, getViewerForFile } from '../viewers/registry';
import type { DiffViewerBodyProps } from '../viewers/types';

import { DiffViewerHeader } from './DiffViewerHeader';
import { FileComments } from './FileComments';
import { anchorsNotShown, lastLineOf } from './LineCommentComposer';
import type { AppearanceSettings } from './SettingsModal';

interface DiffViewerProps {
  file: DiffFile;
  threads: CommentThread[];
  diffMode: DiffViewMode;
  reviewedFiles: Set<string>;
  viewedStateReady?: boolean;
  isChangedSinceViewed?: boolean;
  /** Hunks the earlier version `removedSince` had in this file and the capture no longer has. */
  removedHunks?: number;
  /** Added and deleted lines of those hunks that no changed hunk kept. */
  droppedLines?: number;
  removedSince?: number;
  onToggleReviewed: (path: string) => void;
  collapsedFiles: Set<string>;
  onToggleCollapsed: (path: string) => void;
  onToggleAllCollapsed: (shouldCollapse: boolean) => void;
  onAddComment: (
    file: string,
    line: LineNumber,
    body: string,
    codeContent?: string,
    side?: DiffSide,
  ) => Promise<void>;
  /** Starts a thread on the whole file. */
  onAddFileComment: (file: string, body: string) => Promise<void>;
  onGenerateThreadPrompt: (thread: CommentThread) => string;
  onToggleThreadResolved: (threadId: string) => void;
  onRemoveThread?: (threadId: string) => void;
  onRestoreComment?: (threadId: string, messageId?: string) => void;
  onReplyToThread: (threadId: string, body: string) => Promise<void>;
  onRemoveMessage: (threadId: string, messageId: string) => void;
  onUpdateMessage: (threadId: string, messageId: string, newBody: string) => void;

  onOpenInEditor?: (filePath: string, lineNumber: number) => void;
  /** Opens the file in gavel's editor at a line; absent when the tab cannot be edited. */
  onEditFile?: ((filePath: string, lineNumber: number) => void) | undefined;
  syntaxTheme?: AppearanceSettings['syntaxTheme'];
  baseCommitish?: string;
  targetCommitish?: string;
  /** The named review whose frozen capture the diff shows, absent for a live diff. */
  capture?: Pick<NamedReviewMetadata, 'name' | 'version'>;
  cursor?: CursorPosition | null;
  isFocused?: boolean;
  fileIndex?: number;
  mergedChunks: MergedChunk[];
  expandLines: (
    file: DiffFile,
    chunkIndex: number,
    direction: 'up' | 'down',
    count?: number,
  ) => Promise<void>;
  expandAllBetweenChunks: (
    file: DiffFile,
    chunkIndex: number,
    hiddenLines: number,
  ) => Promise<void>;
  expandAllLines: (file: DiffFile) => Promise<void>;
  collapseExpandedLines: (file: DiffFile) => void;
  prefetchFileContent: (file: DiffFile) => Promise<void>;
  isExpandLoading: boolean;
  onLineClick?: (
    fileIndex: number,
    chunkIndex: number,
    lineIndex: number,
    side: 'left' | 'right',
  ) => void;
  commentTrigger?: {
    fileIndex: number;
    chunkIndex: number;
    lineIndex: number;
  } | null;
  onCommentTriggerHandled?: () => void;
  /** Shows a hunk the changes-since view hid, by file and index in that file's patch. */
  onRevealHunk?: (filePath: string, hunkIndex: number) => void;
  diffVersion?: number;
  // A jump to a line of this file that waits for the line to show (a comment link's
  // target); its hidden context opens the way a thread's does.
  pendingJump?: LineDraftAnchor | null;
  /** A named review's side of this file failed to load, so its gaps stay labels. */
  contextLoadFailed?: boolean;
  /** The repository's absolute root, which the header's copy button joins with the path. */
  repositoryPath?: string;
}

type LineRange = { start: number; end: number };
type ChunkRange = LineRange & { index: number };
type Gap = {
  type: 'before' | 'between' | 'after';
  start: number;
  end: number;
  nextChunkIndex?: number;
  prevChunkIndex?: number;
};

// A line thread, unsent line draft, or pending jump, whose last line must be shown.
interface CommentTarget {
  side: DiffSide;
  line: LineNumber;
}

// A thread, draft, or jump renders under the last line of its range, so only that line must show.
const commentLinesBySide = (targets: CommentTarget[]): Record<DiffSide, number[]> => {
  const lines: Record<DiffSide, number[]> = { old: [], new: [] };
  targets.forEach(({ side, line }) => lines[side].push(lastLineOf(line)));
  return lines;
};

const buildChunkRanges = (file: DiffFile, side: DiffSide): ChunkRange[] =>
  file.chunks
    .map((chunk, index) => {
      const start = side === 'old' ? chunk.oldStart : chunk.newStart;
      const lines = side === 'old' ? chunk.oldLines : chunk.newLines;
      if (!start || lines <= 0) return null;
      return { start, end: start + lines - 1, index };
    })
    .filter((range): range is ChunkRange => !!range);

const buildGaps = (ranges: ChunkRange[]): Gap[] => {
  const gaps: Gap[] = [];
  const firstRange = ranges[0];
  if (!firstRange) return gaps;

  if (firstRange.start > 1) {
    gaps.push({
      type: 'before',
      start: 1,
      end: firstRange.start - 1,
      nextChunkIndex: firstRange.index,
    });
  }

  for (let i = 1; i < ranges.length; i += 1) {
    const prev = ranges[i - 1];
    const current = ranges[i];
    if (!prev || !current) continue;
    if (current.start > prev.end + 1) {
      gaps.push({
        type: 'between',
        start: prev.end + 1,
        end: current.start - 1,
        prevChunkIndex: prev.index,
        nextChunkIndex: current.index,
      });
    }
  }

  const last = ranges[ranges.length - 1];
  if (!last) return gaps;
  gaps.push({
    type: 'after',
    start: last.end + 1,
    end: Number.POSITIVE_INFINITY,
    prevChunkIndex: last.index,
  });

  return gaps;
};

const buildMergedChunkIndex = (mergedChunks: MergedChunk[]) => {
  const mergedByFirstIndex = new Map<number, MergedChunk>();
  mergedChunks.forEach((chunk) => {
    const firstIndex = chunk.originalIndices[0];
    if (firstIndex !== undefined) {
      mergedByFirstIndex.set(firstIndex, chunk);
    }
  });
  return mergedByFirstIndex;
};

const getLastChunkIndex = (mergedChunks: MergedChunk[]): number | null => {
  const lastMerged = mergedChunks[mergedChunks.length - 1];
  const lastIndex = lastMerged?.originalIndices[lastMerged.originalIndices.length - 1];
  return lastIndex ?? null;
};

/** What a patch section with no hunks and no binary block changes, worded as GitHub does. */
const HEADER_ONLY_NOTES: Partial<Record<DiffFile['status'], string>> = {
  renamed: 'File renamed without changes.',
  copied: 'File copied without changes.',
  modified: 'File mode changed.',
};

/** The first added line of `file`, or its first hunk's start when it adds none. */
function firstChangedLine(file: DiffFile): number {
  for (const chunk of file.chunks) {
    const added = chunk.lines.find((line) => line.type === 'add');
    if (added?.newLineNumber !== undefined) return added.newLineNumber;
  }
  return file.chunks[0]?.newStart ?? 1;
}

export const DiffViewer = memo(function DiffViewer({
  file,
  threads,
  diffMode,
  reviewedFiles,
  viewedStateReady = true,
  isChangedSinceViewed = false,
  removedHunks,
  droppedLines,
  removedSince,
  onToggleReviewed,
  collapsedFiles,
  onToggleCollapsed,
  onToggleAllCollapsed,
  onAddComment,
  onAddFileComment,
  onGenerateThreadPrompt,
  onToggleThreadResolved,
  onRemoveThread,
  onRestoreComment,
  onReplyToThread,
  onRemoveMessage,
  onUpdateMessage,

  onOpenInEditor,
  onEditFile,
  syntaxTheme,
  baseCommitish,
  targetCommitish,
  capture,
  cursor = null,
  isFocused = false,
  fileIndex = 0,
  onLineClick,
  commentTrigger,
  onCommentTriggerHandled,
  onRevealHunk,
  mergedChunks,
  expandLines,
  expandAllBetweenChunks,
  expandAllLines,
  collapseExpandedLines,
  prefetchFileContent,
  isExpandLoading,
  diffVersion,
  pendingJump,
  contextLoadFailed = false,
  repositoryPath,
}: DiffViewerProps) {
  const isCollapsed = collapsedFiles.has(file.path);
  const [fileComposerOpen, setFileComposerOpen] = useState(false);
  // Expanded context does not survive a reload or a review switch, so a line draft
  // that no chunk shows reopens its gap the way a thread does.
  const lineDraftAnchors = useLineDraftAnchors(file.path);
  const commentTargets = useMemo<CommentTarget[]>(
    () => [
      ...threads.flatMap((thread) =>
        thread.scope === 'review' || thread.scope === 'file'
          ? []
          : [{ side: thread.side ?? 'new', line: thread.line }],
      ),
      ...anchorsNotShown(lineDraftAnchors, mergedChunks).map((anchor) => ({
        side: anchor.side,
        line: anchor.lineNumber,
      })),
      ...(pendingJump ? [{ side: pendingJump.side, line: pendingJump.lineNumber }] : []),
    ],
    [threads, lineDraftAnchors, mergedChunks, pendingJump],
  );
  // Guide threads show in the guide drawer, not as cards in the diff; their lines above still
  // open the context around them.
  const shownThreads = useMemo(() => threads.filter((thread) => !isGuideThread(thread)), [threads]);
  const containerRef = useRef<HTMLDivElement>(null);
  const [isVisible, setIsVisible] = useState(false);

  const viewer = getViewerForFile(file);
  // A named review's viewers must not read files by Git ref, which would show the working tree.
  const isCapture = Boolean(capture);
  const sidesReadable = fileSidesReadable(file, { baseCommitish, targetCommitish });
  const canExpandHiddenLines =
    !contextLoadFailed && fileCanExpandHiddenLines(file, { baseCommitish, targetCommitish });
  // -1 after the last hunk means the file length isn't known yet, so lines may still be hidden.
  const hasHiddenLines = mergedChunks.some(
    (chunk) => chunk.hiddenLinesBefore > 0 || chunk.hiddenLinesAfter !== 0,
  );
  const hasExpandedLines = mergedChunks.some((chunk) =>
    chunk.lines.some((line) => 'isExpanded' in line && line.isExpanded),
  );
  const fullFileToggle = !canExpandHiddenLines
    ? undefined
    : hasHiddenLines
      ? { expanded: false, onToggle: () => void expandAllLines(file) }
      : hasExpandedLines
        ? { expanded: true, onToggle: () => collapseExpandedLines(file) }
        : undefined;
  // Observe visibility for lazy prefetch and whole-file syntax tokens
  useEffect(() => {
    if (!sidesReadable) return;
    const el = containerRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) setIsVisible(true);
      },
      { rootMargin: '200px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [sidesReadable]);

  // Pre-fetch line counts (lightweight) only for visible, non-collapsed files that can expand
  useEffect(() => {
    if (isVisible && !isCollapsed && canExpandHiddenLines) {
      void prefetchFileContent(file);
    }
  }, [isVisible, isCollapsed, canExpandHiddenLines, file, prefetchFileContent]);

  const handleAddComment = useCallback(
    async (line: LineNumber, body: string, codeContent?: string, side?: DiffSide) => {
      // A failure reaches CommentForm, which keeps the text so the draft is not lost.
      await onAddComment(file.path, line, body, codeContent, side);
    },
    [file.path, onAddComment],
  );

  useEffect(() => {
    if (isCollapsed || isExpandLoading || !canExpandHiddenLines || commentTargets.length === 0) {
      return;
    }

    if (file.chunks.length === 0 || mergedChunks.length === 0) {
      return;
    }

    const linesBySide = commentLinesBySide(commentTargets);
    const mergedByFirstIndex = buildMergedChunkIndex(mergedChunks);
    const lastChunkIndex = getLastChunkIndex(mergedChunks);
    const lastMerged = mergedChunks[mergedChunks.length - 1];

    const queued = new Set<string>();
    const queueExpand = (key: string, action: () => void) => {
      if (queued.has(key)) return;
      queued.add(key);
      action();
    };

    (['old', 'new'] as const).forEach((side) => {
      const commentLines = linesBySide[side];
      if (commentLines.length === 0) return;

      const ranges = buildChunkRanges(file, side);
      const gaps = buildGaps(ranges);

      gaps.forEach((gap) => {
        const hasComment = commentLines.some((line) => gap.start <= line && line <= gap.end);
        if (!hasComment) return;

        if (gap.type === 'after' && lastMerged && lastChunkIndex !== null) {
          if (lastMerged.hiddenLinesAfter > 0) {
            queueExpand(`after-${lastChunkIndex}`, () => {
              void expandLines(file, lastChunkIndex, 'down', lastMerged.hiddenLinesAfter);
            });
          }
          return;
        }

        const nextChunkIndex = gap.nextChunkIndex;
        if (nextChunkIndex === undefined) return;
        const mergedChunk = mergedByFirstIndex.get(nextChunkIndex);
        if (!mergedChunk || mergedChunk.hiddenLinesBefore <= 0) return;

        if (gap.type === 'before') {
          queueExpand(`before-${nextChunkIndex}`, () => {
            void expandLines(file, nextChunkIndex, 'up', mergedChunk.hiddenLinesBefore);
          });
        } else if (gap.type === 'between') {
          queueExpand(`between-${nextChunkIndex}`, () => {
            void expandAllBetweenChunks(file, nextChunkIndex, mergedChunk.hiddenLinesBefore);
          });
        }
      });
    });
  }, [
    commentTargets,
    expandAllBetweenChunks,
    expandLines,
    file,
    isCollapsed,
    isExpandLoading,
    mergedChunks,
    canExpandHiddenLines,
  ]);

  const lineNumberWidth = '4em';
  // A capture holds a binary file's bytes in its patch, or the IDs of its blobs, so the image
  // viewer can show it. A text image such as an SVG has hunks instead of bytes, as does a
  // symlink that a type change turned into an image, so it uses the text viewer. An image that
  // is only renamed, copied or changes mode has neither, and the capture's base commit need not
  // be the patch's base, so it gets a note. The Markdown and notebook viewers read each side
  // from the capture, so they need a file the server can rebuild.
  const imageWithoutHunks = viewer.id === 'image' && file.chunks.length === 0;
  const showsCapturedBytes = imageWithoutHunks && file.isBinary === true;
  const headerOnlyNote =
    isCapture && imageWithoutHunks && !file.isBinary ? HEADER_ONLY_NOTES[file.status] : undefined;
  const ViewerComponent =
    isCapture && !showsCapturedBytes && (viewer.id === 'image' || file.contextUnavailable)
      ? TextDiffViewer
      : viewer.Component;
  // Tokenize each side's whole file, so a line inside a multi-line comment or string, or inside
  // an SFC's <script> or <style> block, is colored by what surrounds it. A line tokenized alone
  // can't see that. The Markdown viewer's Diff tab is the text viewer, so it gets them too. Only
  // files on screen with lines to color load, and isVisible stays false for a file whose sides
  // can't be read.
  const fileLevelTokens = useFileLevelTokens({
    file,
    enabled:
      (ViewerComponent === TextDiffViewer || viewer.id === 'markdown') &&
      file.chunks.length > 0 &&
      isVisible &&
      !isCollapsed,
    baseCommitish,
    targetCommitish,
    capture,
    reloadKey: diffVersion,
  });
  const viewerProps: DiffViewerBodyProps = {
    file,
    threads: shownThreads,
    diffMode,
    syntaxTheme,
    baseCommitish,
    targetCommitish,
    capture,
    cursor,
    fileIndex,
    mergedChunks,
    isExpandLoading,
    canExpandHiddenLines,
    expandHiddenLines: expandLines,
    expandAllBetweenChunks,
    onAddComment: handleAddComment,
    onGenerateThreadPrompt,
    onToggleThreadResolved,
    onRemoveThread,
    onRestoreComment,
    onReplyToThread,
    onRemoveMessage,
    onUpdateMessage,

    onOpenInEditor,
    onLineClick,
    commentTrigger,
    onCommentTriggerHandled,
    onRevealHunk: onRevealHunk && ((hunkIndex) => onRevealHunk(file.path, hunkIndex)),
  };

  return (
    <div
      ref={containerRef}
      className="bg-github-bg-primary"
      style={{ '--line-number-width': lineNumberWidth } as React.CSSProperties}
    >
      <DiffViewerHeader
        file={file}
        fullFileToggle={fullFileToggle}
        isCollapsed={isCollapsed}
        isFocused={isFocused}
        isReviewed={reviewedFiles.has(file.path)}
        viewedStateReady={viewedStateReady}
        isChangedSinceViewed={isChangedSinceViewed}
        removedHunks={removedHunks}
        droppedLines={droppedLines}
        removedSince={removedSince}
        onToggleCollapsed={onToggleCollapsed}
        onToggleAllCollapsed={onToggleAllCollapsed}
        onToggleReviewed={onToggleReviewed}
        repositoryPath={repositoryPath}
        onOpenInEditor={
          onOpenInEditor && file.status !== 'deleted'
            ? () => onOpenInEditor(file.path, file.chunks[0]?.newStart ?? 1)
            : undefined
        }
        onEdit={
          onEditFile && file.status !== 'deleted' && !file.isBinary && !file.conflicted
            ? () => onEditFile(file.path, firstChangedLine(file))
            : undefined
        }
        onCommentOnFile={() => {
          if (isCollapsed) onToggleCollapsed(file.path);
          setFileComposerOpen(true);
        }}
      />

      {!isCollapsed && (
        <FileComments
          filePath={file.path}
          threads={shownThreads}
          composerOpen={fileComposerOpen}
          onCloseComposer={() => setFileComposerOpen(false)}
          onAddFileComment={onAddFileComment}
          onGenerateThreadPrompt={onGenerateThreadPrompt}
          onToggleThreadResolved={onToggleThreadResolved}
          onRemoveThread={onRemoveThread}
          onRestoreComment={onRestoreComment}
          onReplyToThread={onReplyToThread}
          onRemoveMessage={onRemoveMessage}
          onUpdateMessage={onUpdateMessage}
          syntaxTheme={syntaxTheme}
        />
      )}

      {!isCollapsed && (
        <FileLevelTokensProvider value={fileLevelTokens}>
          <div className={`overflow-y-auto ${file.status === 'added' ? 'diff-file-added' : ''}`}>
            {headerOnlyNote ? (
              <div className="p-4 text-github-text-muted text-sm">{headerOnlyNote}</div>
            ) : (
              <ViewerComponent {...viewerProps} />
            )}
          </div>
        </FileLevelTokensProvider>
      )}
      {isCollapsed && isLargeDiffFile(file) && (
        <div className="flex items-center gap-3 px-4 py-3 text-sm text-github-text-secondary">
          <span>
            Large diff not shown: {(file.additions + file.deletions).toLocaleString()} changed
            lines.
          </span>
          <button
            type="button"
            onClick={() => onToggleCollapsed(file.path)}
            className="px-3 py-1.5 text-xs rounded border border-github-border text-github-text-secondary hover:text-github-text-primary hover:bg-github-bg-tertiary"
          >
            Load diff
          </button>
        </div>
      )}
    </div>
  );
});
