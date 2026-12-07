import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LanguageServer } from './language-server.js';

const GREET = 'export function greet(name: string): string {\n  return `Hello ${name}`;\n}\n';
const MAIN = "import { greet } from './greet';\n\nexport const message = greet('you');\n";

describe('LanguageServer', () => {
  let root: string;
  let server: LanguageServer;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'gavel-language-server-')));
    writeFileSync(join(root, 'greet.ts'), GREET);
    writeFileSync(join(root, 'main.ts'), MAIN);
    writeFileSync(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          module: 'esnext',
          moduleResolution: 'bundler',
          target: 'es2022',
        },
      }),
    );
    server = new LanguageServer(root);
  });

  afterAll(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('resolves a definition in another file', async () => {
    expect(server.status()).toBe('idle');
    // The `greet` call on line 3.
    const column = MAIN.split('\n')[2].indexOf('greet(');
    const locations = await server.definition({ path: 'main.ts', line: 3, column }, MAIN);
    expect(server.status()).toBe('ready');
    expect(locations).toEqual([
      { path: 'greet.ts', line: 1, column: 16, endLine: 1, endColumn: 21 },
    ]);
  }, 60_000);

  it('answers for the content it is given, not the file on disk', async () => {
    const captured = `// A line the working tree lacks\n${MAIN}`;
    const column = captured.split('\n')[3].indexOf('greet(');
    const hover = await server.hover({ path: 'main.ts', line: 4, column }, captured);
    expect(hover?.markdown).toContain('greet(name: string): string');
    const references = await server.references({ path: 'main.ts', line: 4, column }, captured);
    expect(references).toContainEqual({
      path: 'main.ts',
      line: 4,
      column,
      endLine: 4,
      endColumn: column + 'greet'.length,
    });
  }, 60_000);

  it('reports the type errors of the content it is given', async () => {
    const broken = MAIN.replace("greet('you')", 'greet(42)');
    const diagnostics = await server.diagnostics('main.ts', broken);
    expect(diagnostics).toEqual([
      expect.objectContaining({ line: 3, severity: 1, message: expect.stringContaining('number') }),
    ]);
    expect(await server.diagnostics('main.ts', MAIN)).toEqual([]);
  }, 60_000);
});
