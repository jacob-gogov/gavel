import type { ReviewVerdict } from '../../../types/conversation';
import type { DiffFile, DiffSide, DiffViewMode, LineNumber } from '../../../types/diff';

/**
 * Represents the current cursor position in the diff viewer
 */
export interface CursorPosition {
  fileIndex: number;
  chunkIndex: number;
  lineIndex: number;
  side: 'left' | 'right';
}

/**
 * Function that determines if a position should be included in navigation
 */
export type NavigationFilter = (position: CursorPosition, files: DiffFile[]) => boolean;

/**
 * Result of a navigation attempt
 */
export interface NavigationResult {
  position: CursorPosition | null;
  scrollTarget: string | null;
}

export interface CommentNavigationItem {
  file: string;
  line: LineNumber;
  side?: DiffSide;
}

/**
 * Props for the useKeyboardNavigation hook
 */
export interface UseKeyboardNavigationProps {
  files: DiffFile[];
  comments: CommentNavigationItem[];
  viewMode?: DiffViewMode;
  reviewedFiles: Set<string>;
  /** Files whose lines are hidden; line, chunk, and comment keys skip them. */
  collapsedFiles: Set<string>;
  viewedStateReady?: boolean;
  onToggleReviewed: (filePath: string) => void;
  onCreateComment?: () => void;
  /** Opens the file at the cursor's new-side line in the editor. */
  onEditLine?: ((filePath: string, lineNumber: number) => void) | undefined;
  onDeleteAllComments?: () => void;
  onShowCommentsList?: () => void;
  onToggleFileTree?: () => void;
  onShowAbout?: () => void;
  onRefresh?: () => void;
  /** Switches a recaptured review between the changes since the reviewer's last action and all. */
  onToggleChangesSince?: () => void;
  onVerdict?: (verdict: ReviewVerdict) => void;
  isModalOpen?: boolean;
  getHoveredFileIndex?: () => number | null;
}

/**
 * Return value of the useKeyboardNavigation hook
 */
export interface UseKeyboardNavigationReturn {
  cursor: CursorPosition | null;
  isHelpOpen: boolean;
  setIsHelpOpen: (open: boolean) => void;
  setCursorPosition: (position: CursorPosition | null, scroll?: CursorScroll) => void;
  rememberFilePosition: (fileIndex: number) => void;
}

/**
 * View modes for the diff viewer
 */
export type ViewMode = DiffViewMode;

/**
 * Navigation direction
 */
export type NavigationDirection = 'next' | 'prev';

/**
 * Constants for scroll behavior
 */
export const SCROLL_CONSTANTS = {
  /** Position element at 1/3 from top of viewport */
  VIEWPORT_OFFSET_RATIO: 1 / 3,
} as const;

/** How moving the cursor scrolls to it; 'none' moves it without scrolling. */
export type CursorScroll = ScrollBehavior | 'none';
