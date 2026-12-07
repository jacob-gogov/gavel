/**
 * Where a capture's patch came from: the working tree, two commits, or a patch an agent piped
 * in. Only a working-tree capture can be edited from the browser.
 */
export type CaptureSource = 'worktree' | 'revisions' | 'patch';

/** Immutable, repository-bound patch artifact. IDs are valid only for this digest. */
export interface ReviewCapture {
  schemaVersion: 1;
  source: CaptureSource;
  repositoryId: string;
  repositoryRoot: string;
  baseCommit: string;
  /** The commit a capture of Git revisions came from; `baseCommit` is the commit it diffs from. */
  targetCommit?: string;
  patch: string;
  patchDigest: string;
  files: CapturedFile[];
}

export interface CapturedFile {
  id: string;
  path: string;
  oldPath?: string;
  hunks: CapturedHunk[];
}

export interface CapturedHunk {
  id: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
}

export interface NamedReviewMetadata {
  name: string;
  version: number;
  patchDigest: string;
  baseCommit: string;
  targetCommit?: string;
  repositoryId: string;
}

export interface NamedReviewStart {
  name: string;
  capture: ReviewCapture;
}

export interface ReviewCaptureUpdate {
  expectedVersion: number;
  capture: ReviewCapture;
}
