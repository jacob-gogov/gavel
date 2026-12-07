import type { RecaptureSkipped } from '../../types/conversation';
import type { LspMethod, LspRequest, LspStatus } from '../../types/lsp';

import { apiFetch } from './accessToken';

/** Where the server reads the content of a diff's new side. */
export type LspSource = { review: string; version: number } | { ref: string };

export async function lspRequest<T>(
  method: LspMethod,
  request: LspRequest,
  signal?: AbortSignal,
): Promise<T> {
  const response = await apiFetch(`/api/lsp/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok) {
    const { error } = (await response.json()) as { error: string };
    throw new Error(error);
  }
  return (await response.json()) as T;
}

export async function fetchLspStatus(): Promise<LspStatus> {
  const response = await apiFetch('/api/lsp/status');
  return ((await response.json()) as { status: LspStatus }).status;
}

/** The working-tree content of a repository file. */
export async function fetchWorkingFile(path: string): Promise<string> {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  const response = await apiFetch(`/api/file/${encoded}`);
  if (!response.ok) throw new Error(`Cannot read ${path}`);
  return response.text();
}

function worktreeFileUrl(path: string, sessionQuery: string) {
  return `/api/worktree-file/${path.split('/').map(encodeURIComponent).join('/')}?${sessionQuery}`;
}

/** A working-tree file as the editor reads it; `digest` names the content a save starts from. */
export interface WorktreeFile {
  content: string;
  digest: string;
  /** The tab shows other content of this file than the disk has. */
  captureDiffers?: boolean;
  /** False when the tab shows commits or a patch, which a save does not change. */
  showsWorkingTree?: boolean;
}

async function errorOf(response: Response): Promise<Error> {
  return new Error(((await response.json()) as { error: string }).error);
}

/** `sessionQuery` names the tab, which decides whether its files can be edited. */
export async function readWorktreeFile(path: string, sessionQuery: string): Promise<WorktreeFile> {
  const response = await apiFetch(worktreeFileUrl(path, sessionQuery));
  if (!response.ok) throw await errorOf(response);
  return (await response.json()) as WorktreeFile;
}

export type WorktreeFileSaveResult =
  | { saved: true; digest: string; recaptureSkipped?: RecaptureSkipped }
  /** The file changed on disk since `baseDigest`; nothing was written. */
  | { saved: false; disk: { content: string; digest: string } };

export async function saveWorktreeFile(
  path: string,
  sessionQuery: string,
  content: string,
  baseDigest: string,
): Promise<WorktreeFileSaveResult> {
  const response = await apiFetch(worktreeFileUrl(path, sessionQuery), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, baseDigest }),
  });
  if (response.status === 409) {
    const { content: diskContent, digest } = (await response.json()) as WorktreeFile;
    return { saved: false, disk: { content: diskContent, digest } };
  }
  if (!response.ok) throw await errorOf(response);
  const { digest, recaptureSkipped } = (await response.json()) as {
    digest: string;
    recaptureSkipped?: RecaptureSkipped;
  };
  return recaptureSkipped ? { saved: true, digest, recaptureSkipped } : { saved: true, digest };
}

/** The content at a `/api/blob` URL; '' when the file does not exist there, as for a new file. */
export async function fetchBlob(url: string): Promise<string> {
  const response = await apiFetch(url);
  if (response.status === 404) return '';
  if (!response.ok) throw await errorOf(response);
  return response.text();
}
