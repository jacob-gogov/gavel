import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useHotkeys } from 'react-hotkeys-hook';

import { DEFAULT_DIFF_VIEW_MODE } from '../../utils/diffMode';
import { lastLineOf } from '../components/LineCommentComposer';
import { NAVIGATION_SELECTORS } from '../constants/navigation';
import { pairChangedLines } from '../utils/chunkLinePairs';
import { getElementId, getCommentKey } from '../utils/navigation/domHelpers';
import { fixSide, hasContentOnSide } from '../utils/navigation/lineHelpers';

import {
  type CursorPosition,
  type NavigationDirection,
  type NavigationFilter,
  type NavigationResult,
  type UseKeyboardNavigationProps,
  type UseKeyboardNavigationReturn,
  createNavigationFilters,
  createScrollToElement,
} from './keyboardNavigation';
import type { CommentNavigationItem, CursorScroll } from './keyboardNavigation/types';
import { getStartPosition, findNextMatchingPosition } from './keyboardNavigation/navigationCore';

/**
 * Keyboard navigation hook for diff viewer
 * Provides Gerrit-style keyboard shortcuts for navigating through diffs
 */
export function useKeyboardNavigation({
  files,
  comments,
  viewMode = DEFAULT_DIFF_VIEW_MODE,
  reviewedFiles,
  collapsedFiles,
  viewedStateReady = true,
  onToggleReviewed,
  onCreateComment,
  onEditLine,
  onDeleteAllComments,
  onShowCommentsList,
  onToggleFileTree,
  onShowAbout,
  onRefresh,
  onToggleChangesSince,
  onVerdict,
  getHoveredFileIndex,
}: UseKeyboardNavigationProps): UseKeyboardNavigationReturn {
  const [cursor, setCursor] = useState<CursorPosition | null>(null);
  const [isHelpOpen, setIsHelpOpen] = useState(false);

  // Remember the last cursor so navigation resumes from it after the cursor
  // is cleared (e.g. by a mouse click) instead of restarting from the top
  const lastCursorRef = useRef<CursorPosition | null>(null);
  useEffect(() => {
    if (cursor) {
      lastCursorRef.current = cursor;
    }
  }, [cursor]);

  // Create scroll function
  const scrollToElement = useMemo(() => createScrollToElement(), []);

  // Build comment index for efficient lookup, keyed on the line whose card shows the comment:
  // the last line of a range
  const commentIndex = useMemo(() => {
    const index = new Map<string, CommentNavigationItem[]>();
    comments.forEach((thread) => {
      const key = getCommentKey(thread.file, lastLineOf(thread.line), thread.side);
      if (!index.has(key)) {
        index.set(key, []);
      }
      index.get(key)?.push(thread);
    });
    return index;
  }, [comments]);

  // Create navigation filters
  const filters = useMemo(
    () => createNavigationFilters(files, commentIndex, viewMode, collapsedFiles),
    [files, commentIndex, viewMode, collapsedFiles],
  );

  // Core navigation function - finds next/prev position matching filter
  const navigate = useCallback(
    (direction: NavigationDirection, filter: NavigationFilter): NavigationResult => {
      if (files.length === 0) {
        return { position: null, scrollTarget: null };
      }

      const startPosition = getStartPosition(cursor ?? lastCursorRef.current);
      return findNextMatchingPosition(startPosition, direction, filter, files, viewMode);
    },
    [cursor, files, viewMode],
  );

  // Create navigation commands
  const createNavigationCommand = useCallback(
    (filter: NavigationFilter) => {
      return (direction: NavigationDirection) => {
        const result = navigate(direction, filter);
        if (result.position) {
          setCursor(result.position);
          if (result.scrollTarget) {
            scrollToElement(result.scrollTarget);
          }
        }
      };
    },
    [navigate, scrollToElement],
  );

  // Navigation commands
  const navigateToLine = useMemo(
    () => createNavigationCommand(filters.line),
    [createNavigationCommand, filters.line],
  );

  const navigateToChunk = useMemo(
    () => createNavigationCommand(filters.chunk),
    [createNavigationCommand, filters.chunk],
  );

  const navigateToFile = useMemo(
    () => createNavigationCommand(filters.file),
    [createNavigationCommand, filters.file],
  );

  // Navigation to comments
  const navigateToComment = useMemo(
    () => createNavigationCommand(filters.comment),
    [createNavigationCommand, filters.comment],
  );

  // Switch between left and right sides in split mode
  const switchSide = useCallback(
    (side: 'left' | 'right') => {
      if (!cursor || viewMode !== 'split') return;

      // Create new cursor with the requested side
      let newCursor = { ...cursor, side };

      // A deleted and an added line shown in the same split-view row have different line
      // indices: move to the line the renderer shows beside the cursor
      const lines = files[cursor.fileIndex]?.chunks[cursor.chunkIndex]?.lines;
      if (lines) {
        const row = pairChangedLines(lines).find(
          (r) => (cursor.side === 'left' ? r.oldIndex : r.newIndex) === cursor.lineIndex,
        );
        const besideIndex = side === 'left' ? row?.oldIndex : row?.newIndex;
        if (besideIndex !== undefined) {
          newCursor = { ...newCursor, lineIndex: besideIndex };
        }
      }

      // Check if the new position has content
      if (!hasContentOnSide(newCursor, files)) {
        // Find the nearest line with content on the target side
        const file = files[cursor.fileIndex];
        if (!file) return;

        // First, try to find a line in the current chunk
        const currentChunk = file.chunks[cursor.chunkIndex];
        if (currentChunk) {
          // Search forward from current position
          for (let i = cursor.lineIndex + 1; i < currentChunk.lines.length; i++) {
            const testPos = { ...newCursor, lineIndex: i };
            if (hasContentOnSide(testPos, files)) {
              newCursor = testPos;
              break;
            }
          }

          // If not found forward, search backward
          if (!hasContentOnSide(newCursor, files)) {
            for (let i = cursor.lineIndex - 1; i >= 0; i--) {
              const testPos = { ...newCursor, lineIndex: i };
              if (hasContentOnSide(testPos, files)) {
                newCursor = testPos;
                break;
              }
            }
          }
        }

        // If still no content found in current chunk, search other chunks
        if (!hasContentOnSide(newCursor, files)) {
          // Search forward chunks
          for (let chunkIdx = cursor.chunkIndex + 1; chunkIdx < file.chunks.length; chunkIdx++) {
            const chunk = file.chunks[chunkIdx];
            if (!chunk) continue;
            for (let lineIdx = 0; lineIdx < chunk.lines.length; lineIdx++) {
              const testPos = {
                ...newCursor,
                chunkIndex: chunkIdx,
                lineIndex: lineIdx,
              };
              if (hasContentOnSide(testPos, files)) {
                newCursor = testPos;
                break;
              }
            }
            if (hasContentOnSide(newCursor, files)) break;
          }

          // If still not found, search backward chunks
          if (!hasContentOnSide(newCursor, files)) {
            for (let chunkIdx = cursor.chunkIndex - 1; chunkIdx >= 0; chunkIdx--) {
              const chunk = file.chunks[chunkIdx];
              if (!chunk) continue;
              for (let lineIdx = chunk.lines.length - 1; lineIdx >= 0; lineIdx--) {
                const testPos = {
                  ...newCursor,
                  chunkIndex: chunkIdx,
                  lineIndex: lineIdx,
                };
                if (hasContentOnSide(testPos, files)) {
                  newCursor = testPos;
                  break;
                }
              }
              if (hasContentOnSide(newCursor, files)) break;
            }
          }
        }
      }

      // Update cursor and scroll
      setCursor(newCursor);
      scrollToElement(getElementId(newCursor, viewMode));
    },
    [cursor, viewMode, scrollToElement, files],
  );

  // Move cursor to center of viewport
  const moveToCenterOfViewport = useCallback(() => {
    // Get the scrollable container
    const scrollContainer = document.querySelector(
      NAVIGATION_SELECTORS.SCROLL_CONTAINER,
    ) as HTMLElement | null;
    if (!scrollContainer) return;

    const containerRect = scrollContainer.getBoundingClientRect();
    const centerY = containerRect.top + containerRect.height / 2;

    // Find all diff line elements
    let closestDistance = Infinity;
    let closestPosition: CursorPosition | null = null;

    // Iterate through all files and lines to find the one closest to center
    files.forEach((file, fileIndex) => {
      file.chunks.forEach((chunk, chunkIndex) => {
        chunk.lines.forEach((_, lineIndex) => {
          // Check both sides in split mode
          const sides = viewMode === 'split' ? (['left', 'right'] as const) : (['right'] as const);

          for (const side of sides) {
            const position: CursorPosition = {
              fileIndex,
              chunkIndex,
              lineIndex,
              side,
            };

            // Skip positions without content in split mode
            if (viewMode === 'split' && !hasContentOnSide(position, files)) {
              continue;
            }

            const elementId = getElementId(position, viewMode);
            const element = document.getElementById(elementId);

            if (element) {
              const rect = element.getBoundingClientRect();
              const elementCenterY = rect.top + rect.height / 2;
              const distance = Math.abs(elementCenterY - centerY);

              // Check if element is visible
              if (rect.top < containerRect.bottom && rect.bottom > containerRect.top) {
                if (distance < closestDistance) {
                  closestDistance = distance;
                  closestPosition = position;
                }
              }
            }
          }
        });
      });
    });

    // Set cursor to the closest position
    if (closestPosition) {
      setCursor(closestPosition);
      // Don't scroll since we're moving to already visible content
    }
  }, [files, viewMode, setCursor]);

  // Set cursor position from external source (e.g., mouse click)
  const setCursorPosition = useCallback(
    (position: CursorPosition | null, scroll: CursorScroll = 'auto') => {
      if (!position) {
        setCursor(null);
        return;
      }
      // Fix the side if necessary
      const fixedPosition = fixSide(position, files);
      setCursor(fixedPosition);
      if (scroll !== 'none') scrollToElement(getElementId(fixedPosition, viewMode), scroll);
    },
    [files, viewMode, scrollToElement],
  );

  // Common options for all hotkeys
  const hotkeyOptions = {
    scopes: 'navigation',
    enableOnFormTags: false,
    preventDefault: true,
  };

  // Line navigation
  useHotkeys('j, down', () => navigateToLine('next'), hotkeyOptions, [navigateToLine]);
  useHotkeys('k, up', () => navigateToLine('prev'), hotkeyOptions, [navigateToLine]);

  // Chunk navigation
  useHotkeys('n', () => navigateToChunk('next'), hotkeyOptions, [navigateToChunk]);
  useHotkeys('p', () => navigateToChunk('prev'), hotkeyOptions, [navigateToChunk]);

  // Comment navigation
  useHotkeys('shift+n', () => navigateToComment('next'), hotkeyOptions, [navigateToComment]);
  useHotkeys('shift+p', () => navigateToComment('prev'), hotkeyOptions, [navigateToComment]);

  // Punctuation hotkeys match the typed character whatever modifiers produced
  // it: Shift on a US layout, AltGr (which Windows reports as Ctrl+Alt) on a
  // German one. react-hotkeys-hook 5.3.3 otherwise requires the modifiers to
  // match the binding exactly, even with useKey. As with 5.3.2, Cmd/Ctrl chords
  // such as Cmd+[ also match, and preventDefault stops the browser's own action.
  const punctuationHotkeyOptions = { ...hotkeyOptions, useKey: true, ignoreModifiers: true };

  // File navigation
  useHotkeys(']', () => navigateToFile('next'), punctuationHotkeyOptions, [navigateToFile]);
  useHotkeys('[', () => navigateToFile('prev'), punctuationHotkeyOptions, [navigateToFile]);

  // The first shown line of a file, on a side with content, or null for a file without lines.
  // The changes-since view can leave a file's first chunks without lines.
  const fileStartPosition = useCallback(
    (fileIndex: number): CursorPosition | null => {
      const chunkIndex = files[fileIndex]?.chunks.findIndex((chunk) => chunk.lines.length > 0);
      if (chunkIndex === undefined || chunkIndex < 0) return null;
      return fixSide(
        { fileIndex, chunkIndex, lineIndex: 0, side: viewMode === 'split' ? 'left' : 'right' },
        files,
      );
    },
    [files, viewMode],
  );

  // Returns whether the file has lines to move to
  const moveToFileStart = useCallback(
    (fileIndex: number): boolean => {
      const position = fileStartPosition(fileIndex);
      if (!position) return false;
      setCursor(position);
      scrollToElement(getElementId(position, viewMode));
      return true;
    },
    [fileStartPosition, viewMode, scrollToElement],
  );

  // Jump to first/last file
  useHotkeys('{', () => moveToFileStart(0), punctuationHotkeyOptions, [moveToFileStart]);
  useHotkeys('}', () => moveToFileStart(files.length - 1), punctuationHotkeyOptions, [
    moveToFileStart,
    files.length,
  ]);

  // Side switching (split mode only)
  useHotkeys(
    'h, left',
    () => switchSide('left'),
    { ...hotkeyOptions, enabled: viewMode === 'split' },
    [switchSide, viewMode],
  );
  useHotkeys(
    'l, right',
    () => switchSide('right'),
    { ...hotkeyOptions, enabled: viewMode === 'split' },
    [switchSide, viewMode],
  );

  // Move the cursor to the first unviewed file after the given index,
  // wrapping around but never landing back on the starting file
  const focusNextUnviewedFile = useCallback(
    (afterIndex: number) => {
      const totalFiles = files.length;
      for (let offset = 1; offset < totalFiles; offset++) {
        const fileIndex = (afterIndex + offset) % totalFiles;
        const file = files[fileIndex];
        if (file && !reviewedFiles.has(file.path) && moveToFileStart(fileIndex)) return;
      }
    },
    [files, reviewedFiles, moveToFileStart],
  );

  // Update only the remembered navigation position, without showing the
  // keyboard cursor. Used by mouse interactions (e.g. the Viewed button) so
  // keyboard navigation resumes from that file while mouse-only usage never
  // surfaces keyboard UI.
  const rememberFilePosition = useCallback(
    (fileIndex: number) => {
      const position = fileStartPosition(fileIndex);
      if (position) lastCursorRef.current = position;
    },
    [fileStartPosition],
  );

  // File review toggles target the cursor file, or the hovered file when
  // there is no cursor (e.g. after a mouse click cleared it). They never fall
  // back to the remembered cursor position: a toggle could then un-mark a file
  // the user cannot see.
  const getToggleTarget = useCallback(() => {
    if (!viewedStateReady) return null;
    const fileIndex = cursor?.fileIndex ?? getHoveredFileIndex?.() ?? null;
    if (fileIndex === null) return null;
    const file = files[fileIndex];
    return file ? { fileIndex, file } : null;
  }, [cursor, files, getHoveredFileIndex, viewedStateReady]);

  // v toggles and, when that marks the file viewed, moves to the next
  // unviewed file; un-marking stays put so the file can be re-read.
  useHotkeys(
    'v',
    () => {
      const target = getToggleTarget();
      if (!target) return;

      onToggleReviewed(target.file.path);
      if (!reviewedFiles.has(target.file.path)) {
        focusNextUnviewedFile(target.fileIndex);
      }
    },
    hotkeyOptions,
    [getToggleTarget, reviewedFiles, onToggleReviewed, focusNextUnviewedFile],
  );

  // Shift+V toggles in place
  useHotkeys(
    'shift+v',
    () => {
      const target = getToggleTarget();
      if (target) onToggleReviewed(target.file.path);
    },
    hotkeyOptions,
    [getToggleTarget, onToggleReviewed],
  );

  // Refresh
  useHotkeys(
    'shift+r',
    () => {
      if (onRefresh) {
        onRefresh();
      }
    },
    hotkeyOptions,
    [onRefresh],
  );

  useHotkeys('u', () => onToggleChangesSince?.(), hotkeyOptions, [onToggleChangesSince]);

  // Verdicts take Shift, so a stray letter while reading never approves a commit
  useHotkeys('shift+a', () => onVerdict?.('approve'), hotkeyOptions, [onVerdict]);
  useHotkeys('shift+x', () => onVerdict?.('reject'), hotkeyOptions, [onVerdict]);

  // Comment creation
  useHotkeys(
    'c',
    () => {
      if (cursor && onCreateComment) {
        // Get the current line
        const line = files[cursor.fileIndex]?.chunks[cursor.chunkIndex]?.lines[cursor.lineIndex];
        // Only create comment if not on a deleted line
        if (line && line.type !== 'delete') {
          onCreateComment();
        }
      }
    },
    hotkeyOptions,
    [cursor, files, onCreateComment],
  );

  // Edit the file at the cursor's line; a deleted line has no line on disk.
  useHotkeys(
    'e',
    () => {
      if (!cursor || !onEditLine) return;
      const file = files[cursor.fileIndex];
      const line = file?.chunks[cursor.chunkIndex]?.lines[cursor.lineIndex];
      if (file && line?.newLineNumber !== undefined) onEditLine(file.path, line.newLineNumber);
    },
    hotkeyOptions,
    [cursor, files, onEditLine],
  );

  // Help toggle
  useHotkeys('?', () => setIsHelpOpen(!isHelpOpen), punctuationHotkeyOptions, [isHelpOpen]);

  // Move to center of viewport - only if no modifier keys are pressed, which
  // react-hotkeys-hook enforces for a binding without ignoreModifiers
  useHotkeys('.', () => moveToCenterOfViewport(), { ...hotkeyOptions, useKey: true }, [
    moveToCenterOfViewport,
  ]);

  // Delete all comments - available in both navigation and comments-list scopes
  useHotkeys(
    'shift+d',
    () => {
      if (onDeleteAllComments) {
        onDeleteAllComments();
      }
    },
    { ...hotkeyOptions, scopes: ['navigation', 'comments-list'] },
    [onDeleteAllComments],
  );

  // Open Conversation; the open panel closes itself on Shift+C
  useHotkeys(
    'shift+c',
    () => {
      if (onShowCommentsList) {
        onShowCommentsList();
      }
    },
    hotkeyOptions,
    [onShowCommentsList],
  );

  // Show or hide the files changed panel
  useHotkeys('f', () => onToggleFileTree?.(), hotkeyOptions, [onToggleFileTree]);

  // Open About; the open panel closes itself on a
  useHotkeys('a', () => onShowAbout?.(), hotkeyOptions, [onShowAbout]);

  return {
    cursor,
    isHelpOpen,
    setIsHelpOpen,
    setCursorPosition,
    rememberFilePosition,
  };
}
