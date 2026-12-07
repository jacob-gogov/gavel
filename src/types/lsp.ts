/**
 * The language server's state: `idle` until the first request starts it, `unavailable` when it
 * is off for this server (a piped diff or a host other than loopback) or exited twice.
 */
export type LspStatus = 'idle' | 'starting' | 'ready' | 'unavailable';

export type LspMethod =
  | 'hover'
  | 'definition'
  | 'references'
  | 'completion'
  | 'signatureHelp'
  | 'diagnostics';

/** The body of `POST /api/lsp/:method`. */
export interface LspRequest {
  /** Repository-relative. */
  path: string;
  /** 1-based new-side line. */
  line: number;
  /** 0-based UTF-16 offset in the line. */
  column: number;
  /** A named review whose capture holds the file's content. */
  review?: string;
  version?: number;
  /** The Git ref of the diff's new side, as `/api/blob` takes it. */
  ref?: string;
  /** Editor content, in place of the diff's content. */
  buffer?: string;
}

/** A repository-relative range with 1-based lines and 0-based UTF-16 columns. */
export interface LspLocation {
  path: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface LspHover {
  markdown: string;
}

export interface LspCompletionItem {
  label: string;
  kind?: number | undefined;
  detail?: string | undefined;
  sortText?: string | undefined;
  filterText?: string | undefined;
  insertText: string;
  documentation?: string | undefined;
}

export interface LspSignatureHelp {
  signatures: {
    label: string;
    documentation?: string | undefined;
    parameters: { label: string | [number, number] }[];
  }[];
  activeSignature: number;
  activeParameter: number;
}

export interface LspDiagnostic {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  /** 1 error, 2 warning, 3 information, 4 hint. */
  severity: number;
  message: string;
  source?: string | undefined;
  code?: string | number | undefined;
}
