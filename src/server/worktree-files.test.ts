import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import express from 'express';
import { fetch } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerWorktreeFileRoutes, type WorktreeFileSave } from './worktree-files.js';

const digest = (content: string) => createHash('sha256').update(content).digest('hex');

describe('worktree file routes', () => {
  let root: string;
  let outside: string;
  let server: Server;
  let origin: string;
  let editable: boolean;
  let saves: Omit<WorktreeFileSave, 'request'>[];

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'gavel-worktree-files-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'gavel-worktree-outside-')));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd: root,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      });
    git('init', '-q');
    writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
    chmodSync(join(root, 'a.ts'), 0o640);
    writeFileSync(join(root, '.gitignore'), '.env\n');
    writeFileSync(join(root, '.env'), 'SECRET=1\n');
    writeFileSync(join(outside, 'secret.ts'), 'export const secret = 1;\n');
    symlinkSync(join(outside, 'secret.ts'), join(root, 'escape.ts'));
    mkdirSync(join(root, 'locked'));
    writeFileSync(join(root, 'locked', 'b.ts'), 'export const b = 1;\n');
    editable = true;
    saves = [];
    const app = express();
    app.use(express.json());
    registerWorktreeFileRoutes(app, {
      root,
      canEdit: () => editable,
      parsePath: (path) =>
        typeof path === 'string' && !path.split('/').includes('..') && !path.startsWith('/')
          ? { ok: true, path }
          : { ok: false, error: 'File path outside repository' },
      describe: async () => ({ captureDiffers: false }),
      onSaved: async ({ request: _request, ...save }) => {
        saves.push(save);
        return { recaptured: true };
      },
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    chmodSync(join(root, 'locked'), 0o755);
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const put = (path: string, body: unknown) =>
    fetch(`${origin}/api/worktree-file/${path}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('reads a file with its digest and writes it in place, keeping its mode', async () => {
    const read = await fetch(`${origin}/api/worktree-file/a.ts`);
    expect(await read.json()).toEqual({
      content: 'export const a = 1;\n',
      digest: digest('export const a = 1;\n'),
      captureDiffers: false,
    });

    const response = await put('a.ts', {
      content: 'export const a = 2;\n',
      baseDigest: digest('export const a = 1;\n'),
    });
    expect(await response.json()).toEqual({
      digest: digest('export const a = 2;\n'),
      recaptured: true,
    });
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('export const a = 2;\n');
    expect(statSync(join(root, 'a.ts')).mode & 0o777).toBe(0o640);
    expect(saves).toEqual([
      { path: 'a.ts', before: 'export const a = 1;\n', after: 'export const a = 2;\n' },
    ]);
  });

  it('refuses a save started from content the disk no longer has, and returns the disk content', async () => {
    writeFileSync(join(root, 'a.ts'), 'export const a = 3;\n');
    const response = await put('a.ts', {
      content: 'export const a = 2;\n',
      baseDigest: digest('export const a = 1;\n'),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      content: 'export const a = 3;\n',
      digest: digest('export const a = 3;\n'),
    });
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('export const a = 3;\n');
    expect(saves).toEqual([]);
  });

  it.each([
    ['.git/config', 400],
    ['.env', 400],
    ['../outside.ts', 400],
    ['escape.ts', 400],
    ['missing.ts', 404],
  ])('refuses %s', async (path, status) => {
    expect((await fetch(`${origin}/api/worktree-file/${encodeURIComponent(path)}`)).status).toBe(
      status,
    );
    expect(
      (await put(encodeURIComponent(path), { content: 'x', baseDigest: digest('x') })).status,
    ).toBe(status);
  });

  it('refuses a review that cannot be edited', async () => {
    editable = false;
    expect((await fetch(`${origin}/api/worktree-file/a.ts`)).status).toBe(403);
    const response = await put('a.ts', {
      content: 'export const a = 2;\n',
      baseDigest: digest('export const a = 1;\n'),
    });
    expect(response.status).toBe(403);
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
  });

  it('leaves the file whole and no temporary file behind when the write fails', async () => {
    chmodSync(join(root, 'locked'), 0o555);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await put('locked/b.ts', {
      content: 'export const b = 2;\n',
      baseDigest: digest('export const b = 1;\n'),
    });
    error.mockRestore();
    expect(response.ok).toBe(false);
    expect(readFileSync(join(root, 'locked', 'b.ts'), 'utf8')).toBe('export const b = 1;\n');
    expect(readdirSync(join(root, 'locked'))).toEqual(['b.ts']);
  });
});
