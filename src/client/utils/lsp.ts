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
