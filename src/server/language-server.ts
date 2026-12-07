import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { Express } from 'express';

import type {
  LspCompletionItem,
  LspDiagnostic,
  LspHover,
  LspLocation,
  LspMethod,
  LspRequest,
  LspSignatureHelp,
  LspStatus,
} from '../types/lsp.js';
import { isLspPath } from '../utils/lspPath.js';

const require = createRequire(import.meta.url);

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_COMPLETIONS = 200;

/** A 1-based line and a 0-based UTF-16 column in a repository-relative file. */
export interface LspPosition {
  path: string;
  line: number;
  column: number;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message: string };
}

/** A diagnostic as tsserver's diagnostics requests return it: 1-based lines and offsets. */
interface TsDiagnostic {
  start: { line: number; offset: number };
  end: { line: number; offset: number };
  text: string;
  code?: number;
  category: string;
}

const DIAGNOSTIC_SEVERITY: Record<string, number> = { error: 1, warning: 2, suggestion: 4 };

interface RawRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

function languageId(path: string): string {
  if (path.endsWith('.tsx')) return 'typescriptreact';
  if (path.endsWith('.jsx')) return 'javascriptreact';
  if (/\.[mc]?js$/.test(path)) return 'javascript';
  return 'typescript';
}

/** Hover contents in any of the protocol's shapes, as one Markdown string. */
function hoverMarkdown(contents: unknown): string {
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) return contents.map(hoverMarkdown).filter(Boolean).join('\n\n');
  if (contents && typeof contents === 'object' && 'value' in contents) {
    const { value, language } = contents as { value: string; language?: string };
    return language ? `\`\`\`${language}\n${value}\n\`\`\`` : value;
  }
  return '';
}

function documentation(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return hoverMarkdown(value) || undefined;
}

/**
 * One `typescript-language-server` for the repository, started on the first request. Requests
 * name a file and the content the reviewer sees, which the server opens in place of the file on
 * disk; other files resolve from disk. It is restarted once if it exits, then reported
 * unavailable until the gavel server restarts.
 */
export class LanguageServer {
  private process: ChildProcessWithoutNullStreams | undefined;
  private ready: Promise<void> | undefined;
  private state: LspStatus = 'idle';
  private exits = 0;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly documents = new Map<string, { version: number; digest: string }>();
  private buffer = Buffer.alloc(0);
  private closed = false;

  constructor(private readonly root: string) {}

  status(): LspStatus {
    return this.state;
  }

  async hover(position: LspPosition, content: string): Promise<LspHover | null> {
    const result = (await this.request('textDocument/hover', position, content)) as {
      contents: unknown;
      range?: RawRange;
    } | null;
    if (!result) return null;
    const markdown = hoverMarkdown(result.contents);
    return markdown ? { markdown } : null;
  }

  async definition(position: LspPosition, content: string): Promise<LspLocation[]> {
    return this.locations(await this.request('textDocument/definition', position, content));
  }

  async references(position: LspPosition, content: string): Promise<LspLocation[]> {
    return this.locations(
      await this.request('textDocument/references', position, content, {
        context: { includeDeclaration: true },
      }),
    );
  }

  async completion(position: LspPosition, content: string): Promise<LspCompletionItem[]> {
    const result = (await this.request('textDocument/completion', position, content)) as
      | { items: unknown[] }
      | unknown[]
      | null;
    const items = (Array.isArray(result) ? result : (result?.items ?? [])) as {
      label: string;
      kind?: number;
      detail?: string;
      sortText?: string;
      filterText?: string;
      insertText?: string;
      textEdit?: { newText: string };
      documentation?: unknown;
    }[];
    return items.slice(0, MAX_COMPLETIONS).map((item) => ({
      label: item.label,
      kind: item.kind,
      detail: item.detail,
      sortText: item.sortText,
      filterText: item.filterText,
      insertText: item.textEdit?.newText ?? item.insertText ?? item.label,
      documentation: documentation(item.documentation),
    }));
  }

  async signatureHelp(position: LspPosition, content: string): Promise<LspSignatureHelp | null> {
    const result = (await this.request('textDocument/signatureHelp', position, content)) as {
      signatures: { label: string; documentation?: unknown; parameters?: { label: unknown }[] }[];
      activeSignature?: number;
      activeParameter?: number;
    } | null;
    if (!result || result.signatures.length === 0) return null;
    return {
      signatures: result.signatures.map((signature) => ({
        label: signature.label,
        documentation: documentation(signature.documentation),
        parameters: (signature.parameters ?? []).map((parameter) => ({
          label: parameter.label as string | [number, number],
        })),
      })),
      activeSignature: result.activeSignature ?? 0,
      activeParameter: result.activeParameter ?? 0,
    };
  }

  /** The last diagnostics the server published for the file, after opening it with `content`. */
  /**
   * The syntax and type errors of `content`. The server's published diagnostics name no document
   * version, so a late publish for older content could pass for this content's; tsserver's
   * synchronous requests answer for the content just sent.
   */
  async diagnostics(path: string, content: string): Promise<LspDiagnostic[]> {
    await this.start();
    this.sync(path, content);
    const file = this.uri(path);
    const results = await Promise.all(
      ['syntacticDiagnosticsSync', 'semanticDiagnosticsSync'].map(
        (command) =>
          this.send('workspace/executeCommand', {
            command: 'typescript.tsserverRequest',
            arguments: [command, { file }],
          }) as Promise<{ body: TsDiagnostic[] }>,
      ),
    );
    return results.flatMap(({ body }) =>
      body.map((diagnostic) => ({
        line: diagnostic.start.line,
        column: diagnostic.start.offset - 1,
        endLine: diagnostic.end.line,
        endColumn: diagnostic.end.offset - 1,
        severity: DIAGNOSTIC_SEVERITY[diagnostic.category] ?? 3,
        message: diagnostic.text,
        source: 'ts',
        code: diagnostic.code,
      })),
    );
  }

  close(): void {
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('The language server stopped'));
    }
    this.pending.clear();
    this.process?.kill();
    this.process = undefined;
  }

  private async request(
    method: string,
    { path, line, column }: LspPosition,
    content: string,
    extra: Record<string, unknown> = {},
  ): Promise<unknown> {
    await this.start();
    this.sync(path, content);
    return this.send(method, {
      textDocument: { uri: this.uri(path) },
      position: { line: line - 1, character: column },
      ...extra,
    });
  }

  private uri(path: string): string {
    return pathToFileURL(resolve(this.root, path)).href;
  }

  /** The repository-relative path of a file URI, or undefined outside the repository. */
  private pathOf(uri: string): string | undefined {
    if (!uri.startsWith('file:')) return undefined;
    const path = relative(this.root, fileURLToPath(uri));
    if (path.startsWith('..') || resolve(this.root, path) !== fileURLToPath(uri)) return undefined;
    return path.split(sep).join('/');
  }

  private locations(result: unknown): LspLocation[] {
    if (!result) return [];
    const list = (Array.isArray(result) ? result : [result]) as (
      | { uri: string; range: RawRange }
      | { targetUri: string; targetSelectionRange: RawRange }
    )[];
    return list.flatMap((entry) => {
      const [uri, range] =
        'uri' in entry ? [entry.uri, entry.range] : [entry.targetUri, entry.targetSelectionRange];
      const path = this.pathOf(uri);
      if (path === undefined) return [];
      return [
        {
          path,
          line: range.start.line + 1,
          column: range.start.character,
          endLine: range.end.line + 1,
          endColumn: range.end.character,
        },
      ];
    });
  }

  /** Opens the file with `content`, or sends the new text when it differs from the last sent. */
  private sync(path: string, content: string): void {
    const digest = createHash('sha256').update(content).digest('hex');
    const open = this.documents.get(path);
    if (open?.digest === digest) return;
    const uri = this.uri(path);
    if (!open) {
      this.documents.set(path, { version: 1, digest });
      this.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: languageId(path), version: 1, text: content },
      });
      return;
    }
    const version = open.version + 1;
    this.documents.set(path, { version, digest });
    this.notify('textDocument/didChange', {
      textDocument: { uri, version },
      contentChanges: [{ text: content }],
    });
  }

  private start(): Promise<void> {
    if (this.closed || this.state === 'unavailable')
      return Promise.reject(new Error('The TypeScript language server is unavailable'));
    this.ready ??= this.launch();
    return this.ready;
  }

  private async launch(): Promise<void> {
    this.state = 'starting';
    const cli = require.resolve('typescript-language-server/lib/cli.mjs');
    const child = spawn(process.execPath, [cli, '--stdio'], {
      cwd: this.root,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.process = child;
    this.buffer = Buffer.alloc(0);
    this.documents.clear();
    child.stdout.on('data', (chunk: Buffer) => this.receive(chunk));
    // Its log lines are of no use to the reviewer; reading them keeps the pipe from filling.
    child.stderr.resume();
    child.on('exit', () => this.onExit(child));
    child.on('error', () => this.onExit(child));
    try {
      await this.send('initialize', {
        processId: process.pid,
        rootUri: pathToFileURL(this.root).href,
        capabilities: {
          textDocument: {
            hover: { contentFormat: ['markdown', 'plaintext'] },
            definition: { linkSupport: true },
            references: {},
            completion: { completionItem: { snippetSupport: false } },
            signatureHelp: {},
            synchronization: { didSave: false },
          },
          workspace: { configuration: false },
        },
        initializationOptions: {
          hostInfo: 'gavel',
          // The repository's own TypeScript first; a TypeScript 7 repository has no tsserver,
          // so gavel's TypeScript 6 answers for it.
          tsserver: {
            fallbackPath: require.resolve('typescript-tsserver/lib/tsserver.js'),
            // The syntax-only server answers while the project loads, with a definition that
            // stops at the import. A reviewer gets one late, right answer instead.
            useSyntaxServer: 'never',
          },
        },
      });
      this.notify('initialized', {});
      this.state = 'ready';
    } catch (error) {
      this.ready = undefined;
      throw error;
    }
  }

  private onExit(child: ChildProcessWithoutNullStreams): void {
    if (this.process !== child) return;
    this.process = undefined;
    this.ready = undefined;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('The language server exited'));
    }
    this.pending.clear();
    if (this.closed) return;
    this.exits += 1;
    this.state = this.exits > 1 ? 'unavailable' : 'idle';
  }

  private send(method: string, params: unknown): Promise<unknown> {
    const child = this.process;
    if (!child) return Promise.reject(new Error('The language server is not running'));
    const id = this.nextId++;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The language server did not answer ${method}`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  private write(message: unknown): void {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    this.process?.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.process?.stdin.write(body);
  }

  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = this.buffer.subarray(0, headerEnd).toString('ascii');
      const length = Number(/Content-Length: (\d+)/i.exec(header)?.[1]);
      const start = headerEnd + 4;
      if (this.buffer.length < start + length) return;
      const body = this.buffer.subarray(start, start + length).toString('utf8');
      this.buffer = this.buffer.subarray(start + length);
      this.dispatch(JSON.parse(body) as RpcMessage);
    }
  }

  private dispatch(message: RpcMessage): void {
    if (message.method !== undefined && message.id !== undefined) {
      // Requests from the server (configuration, progress tokens, registrations) need an
      // answer but nothing gavel uses.
      const result =
        message.method === 'workspace/configuration'
          ? ((message.params as { items?: unknown[] }).items ?? []).map(() => null)
          : null;
      this.write({ jsonrpc: '2.0', id: message.id, result });
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error.message));
    else pending.resolve(message.result ?? null);
  }
}

const LSP_METHODS = new Set<LspMethod>([
  'hover',
  'definition',
  'references',
  'completion',
  'signatureHelp',
  'diagnostics',
]);

/**
 * `POST /api/lsp/:method` and `GET /api/lsp/status`. `languageServer` is undefined where it is
 * off; `readContent` reads the content the reviewer sees for a checked request, and
 * `parsePath` applies `/api/blob`'s path checks.
 */
export function registerLanguageServerRoutes(
  app: Express,
  {
    languageServer,
    parsePath,
    readContent,
  }: {
    languageServer: LanguageServer | undefined;
    parsePath: (path: unknown) => { ok: true; path: string } | { ok: false; error: string };
    readContent: (request: LspRequest) => Promise<string>;
  },
): void {
  app.get('/api/lsp/status', (_req, res) => {
    res.json({ status: languageServer?.status() ?? 'unavailable' });
  });

  app.post('/api/lsp/:method', async (req, res) => {
    const method = req.params.method as LspMethod;
    if (!LSP_METHODS.has(method)) {
      res.status(404).json({ error: `Unknown language server method: ${method}` });
      return;
    }
    if (!languageServer) {
      res.status(503).json({ error: 'The TypeScript language server is off for this server' });
      return;
    }
    const body = req.body as Partial<LspRequest>;
    const parsed = parsePath(body.path);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (!isLspPath(parsed.path)) {
      res
        .status(415)
        .json({ error: 'The TypeScript language server reads TypeScript and JavaScript only' });
      return;
    }
    if (
      method !== 'diagnostics' &&
      (!Number.isInteger(body.line) ||
        body.line! < 1 ||
        !Number.isInteger(body.column) ||
        body.column! < 0)
    ) {
      res.status(400).json({ error: 'Expected a 1-based line and a 0-based column' });
      return;
    }
    if (body.buffer !== undefined && typeof body.buffer !== 'string') {
      res.status(400).json({ error: 'Expected buffer to be a string' });
      return;
    }
    const request: LspRequest = {
      ...body,
      path: parsed.path,
      line: body.line ?? 1,
      column: body.column ?? 0,
    };
    let content: string;
    try {
      content = await readContent(request);
    } catch {
      res.status(404).json({ error: 'File not found' });
      return;
    }
    try {
      if (method === 'diagnostics') {
        res.json(await languageServer.diagnostics(request.path, content));
        return;
      }
      res.json(await languageServer[method](request, content));
    } catch (error) {
      res.status(503).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}
