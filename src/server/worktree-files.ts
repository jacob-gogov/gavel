import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';

import type { Express, Request } from 'express';

import { gitEnvironment } from './review-capture.js';

export interface WorktreeFileSave {
  path: string;
  /** The file's content before the save. */
  before: string;
  after: string;
  request: Request;
}

class WorktreeFileError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const digest = (content: Buffer | string) => createHash('sha256').update(content).digest('hex');

function isIgnored(root: string, path: string): Promise<boolean> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      'git',
      ['check-ignore', '--quiet', '--', path],
      { cwd: root, env: gitEnvironment(root) },
      (error) => {
        if (!error) resolvePromise(true);
        else if (error.code === 1) resolvePromise(false);
        else reject(error);
      },
    );
  });
}

/**
 * `GET` and `PUT /api/worktree-file/*`: read and write a working-tree file from the browser's
 * editor. Only an existing UTF-8 file in the repository, outside `.git` and Git's ignored files,
 * reached through no symbolic link that leaves the repository. A save names the digest of the
 * content it started from and fails with the disk content when the file changed since.
 */
export function registerWorktreeFileRoutes(
  app: Express,
  {
    root,
    canEdit,
    parsePath,
    describe,
    onSaved,
  }: {
    root: string;
    /** Whether the review the request names allows edits. */
    canEdit: (request: Request) => boolean;
    parsePath: (path: unknown) => { ok: true; path: string } | { ok: false; error: string };
    /** Fields the editor shows beside `content`, the disk content, for the review the request names. */
    describe: (path: string, content: string, request: Request) => Promise<Record<string, unknown>>;
    /** Runs after a write; its result joins the response. */
    onSaved: (save: WorktreeFileSave) => Promise<Record<string, unknown>>;
  },
): void {
  async function resolveFile(request: Request): Promise<{ path: string; file: string }> {
    if (!canEdit(request)) throw new WorktreeFileError('This review cannot be edited', 403);
    const parsed = parsePath(request.params[0]);
    if (!parsed.ok) throw new WorktreeFileError(parsed.error, 400);
    const { path } = parsed;
    if (path.split('/')[0]?.toLowerCase() === '.git' || (await isIgnored(root, path)))
      throw new WorktreeFileError('File path outside repository', 400);
    let file: string;
    try {
      file = await realpath(resolve(root, path));
    } catch {
      throw new WorktreeFileError('File not found', 404);
    }
    if (!file.startsWith(`${root}${sep}`))
      throw new WorktreeFileError('File path outside repository', 400);
    if (!(await stat(file)).isFile()) throw new WorktreeFileError('Not a file', 400);
    return { path, file };
  }

  async function readText(file: string): Promise<{ content: string; digest: string }> {
    const bytes = await readFile(file);
    const content = bytes.toString('utf8');
    if (!Buffer.from(content, 'utf8').equals(bytes))
      throw new WorktreeFileError('The editor opens UTF-8 text files only', 415);
    return { content, digest: digest(bytes) };
  }

  function fail(res: import('express').Response, error: unknown) {
    if (error instanceof WorktreeFileError) res.status(error.status).json({ error: error.message });
    else throw error;
  }

  app.get(/^\/api\/worktree-file\/(.*)$/, async (req, res) => {
    try {
      const { path, file } = await resolveFile(req);
      res.setHeader('Cache-Control', 'no-store');
      const text = await readText(file);
      res.json({ ...text, ...(await describe(path, text.content, req)) });
    } catch (error) {
      fail(res, error);
    }
  });

  app.put(/^\/api\/worktree-file\/(.*)$/, async (req, res) => {
    try {
      const body = req.body as { content?: unknown; baseDigest?: unknown } | null;
      if (typeof body?.content !== 'string' || typeof body.baseDigest !== 'string')
        throw new WorktreeFileError('Expected content and baseDigest', 400);
      const { path, file } = await resolveFile(req);
      const current = await readText(file);
      if (current.digest !== body.baseDigest) {
        res.status(409).json({ error: 'The file changed on disk', ...current });
        return;
      }
      // A rename over the file replaces it at once, so no reader sees half a write.
      const temporary = join(dirname(file), `.${basename(file)}.gavel-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, body.content);
        // The umask can narrow the mode writeFile sets, so the file's own mode is set after.
        await chmod(temporary, (await stat(file)).mode & 0o7777);
        await rename(temporary, file);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      const saved = await onSaved({
        path,
        before: current.content,
        after: body.content,
        request: req,
      });
      res.json({ digest: digest(body.content), ...saved });
    } catch (error) {
      fail(res, error);
    }
  });
}
