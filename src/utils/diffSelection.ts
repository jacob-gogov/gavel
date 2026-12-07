import type { BaseMode, DiffSelection } from '../types/diff.js';

export function normalizeBaseMode(baseMode?: BaseMode): BaseMode {
  return baseMode ?? 'direct';
}

export function createDiffSelection(
  baseCommitish: string,
  targetCommitish: string,
  baseMode?: BaseMode,
  reviewName?: string,
): DiffSelection {
  if (normalizeBaseMode(baseMode) === 'merge-base') {
    return {
      baseCommitish,
      targetCommitish,
      baseMode: 'merge-base',
      ...(reviewName ? { reviewName } : {}),
    };
  }

  return {
    baseCommitish,
    targetCommitish,
    ...(reviewName ? { reviewName } : {}),
  };
}

export function diffSelectionsEqual(
  left: DiffSelection | null | undefined,
  right: DiffSelection | null | undefined,
): boolean {
  if (left?.reviewName || right?.reviewName) {
    return Boolean(left?.reviewName && left.reviewName === right?.reviewName);
  }
  return (
    left?.baseCommitish === right?.baseCommitish &&
    left?.targetCommitish === right?.targetCommitish &&
    normalizeBaseMode(left?.baseMode) === normalizeBaseMode(right?.baseMode)
  );
}

/**
 * The conversation for every tab on a server. It is a review of its own, so its threads take
 * replies, receipts and saves as a tab's do; `*` names no Git revision, so no diff has it.
 * Conversation snapshots list it as `session`, apart from the tabs.
 */
export const SESSION_SELECTION: DiffSelection = { baseCommitish: '*', targetCommitish: '*' };

export function isSessionSelection(selection: DiffSelection): boolean {
  return (
    !selection.reviewName && selection.baseCommitish === '*' && selection.targetCommitish === '*'
  );
}

/** How inbox events, server messages, and `comment snapshot --review` name a review. */
export function reviewLabel(selection: DiffSelection): string {
  if (isSessionSelection(selection)) return 'All tabs';
  const { reviewName, baseCommitish, targetCommitish } = selection;
  return reviewName ?? `${baseCommitish}..${targetCommitish}`;
}

export function getDiffSelectionKey(selection: DiffSelection): string {
  if (selection.reviewName) return JSON.stringify(['named-review', selection.reviewName]);
  return `${selection.baseCommitish}:${selection.targetCommitish}:${normalizeBaseMode(selection.baseMode)}`;
}

/** The index or worktree, whose content can change without any ref moving. */
export function isWorkingTreeTarget(targetCommitish: string): boolean {
  return targetCommitish === '.' || targetCommitish === 'staged' || targetCommitish === 'working';
}

export function getMergeBaseTargetRef(targetCommitish: string): string {
  if (isWorkingTreeTarget(targetCommitish)) {
    return 'HEAD';
  }

  return targetCommitish;
}
