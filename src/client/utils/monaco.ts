import type * as Monaco from 'monaco-editor/editor/editor.api';

import type { LspCompletionItem, LspHover, LspLocation, LspSignatureHelp } from '../../types/lsp';

import { fetchWorkingFile, lspRequest } from './lsp';

export type MonacoApi = typeof Monaco;

let loading: Promise<MonacoApi> | undefined;
/** Where a Cmd+click on another file goes; the open code modal sets it. */
let openLocation: ((location: LspLocation) => void) | undefined;

export function setMonacoLocationOpener(opener: ((location: LspLocation) => void) | undefined) {
  openLocation = opener;
}

/** The repository-relative path a model holds. */
export function modelPath(model: Monaco.editor.ITextModel): string {
  return model.uri.path.slice(1);
}

/** The model for a repository file, read from the working tree the first time. */
export async function fileModel(
  monaco: MonacoApi,
  path: string,
): Promise<Monaco.editor.ITextModel> {
  const uri = monaco.Uri.from({ scheme: 'file', path: `/${path}` });
  const existing = monaco.editor.getModel(uri);
  if (existing) return existing;
  const content = await fetchWorkingFile(path);
  // Another request can have made it while this one read the file.
  return monaco.editor.getModel(uri) ?? monaco.editor.createModel(content, undefined, uri);
}

function position(model: Monaco.editor.ITextModel, at: Monaco.Position) {
  return {
    path: modelPath(model),
    line: at.lineNumber,
    column: at.column - 1,
    buffer: model.getValue(),
  };
}

async function toMonacoLocations(monaco: MonacoApi, locations: LspLocation[]) {
  // Monaco shows a peek or a jump only for a model it has.
  await Promise.all(
    [...new Set(locations.map((location) => location.path))].map((path) => fileModel(monaco, path)),
  );
  return locations.map((location) => ({
    uri: monaco.Uri.from({ scheme: 'file', path: `/${location.path}` }),
    range: new monaco.Range(
      location.line,
      location.column + 1,
      location.endLine,
      location.endColumn + 1,
    ),
  }));
}

/** LSP's completion kinds by number, named as Monaco names them. */
const LSP_COMPLETION_KINDS = [
  undefined,
  'Text',
  'Method',
  'Function',
  'Constructor',
  'Field',
  'Variable',
  'Class',
  'Interface',
  'Module',
  'Property',
  'Unit',
  'Value',
  'Enum',
  'Keyword',
  'Snippet',
  'Color',
  'File',
  'Reference',
  'Folder',
  'EnumMember',
  'Constant',
  'Struct',
  'Event',
  'Operator',
  'TypeParameter',
] as const;

function completionKind(monaco: MonacoApi, kind: number | undefined) {
  const name = kind === undefined ? undefined : LSP_COMPLETION_KINDS[kind];
  return monaco.languages.CompletionItemKind[name ?? 'Text'];
}

function registerProviders(monaco: MonacoApi) {
  // Only the repository's files: the edit modal's old side is another scheme, and the language
  // server holds one content per path.
  for (const selector of [
    { language: 'typescript', scheme: 'file' },
    { language: 'javascript', scheme: 'file' },
  ]) {
    monaco.languages.registerHoverProvider(selector, {
      async provideHover(model, at) {
        const hover = await lspRequest<LspHover | null>('hover', position(model, at));
        return hover ? { contents: [{ value: hover.markdown }] } : null;
      },
    });
    monaco.languages.registerDefinitionProvider(selector, {
      async provideDefinition(model, at) {
        const locations = await lspRequest<LspLocation[]>('definition', position(model, at));
        return toMonacoLocations(monaco, locations);
      },
    });
    monaco.languages.registerReferenceProvider(selector, {
      async provideReferences(model, at) {
        const locations = await lspRequest<LspLocation[]>('references', position(model, at));
        return toMonacoLocations(monaco, locations);
      },
    });
    monaco.languages.registerCompletionItemProvider(selector, {
      triggerCharacters: ['.', '"', "'", '/', '@', '<'],
      async provideCompletionItems(model, at) {
        const items = await lspRequest<LspCompletionItem[]>('completion', position(model, at));
        const word = model.getWordUntilPosition(at);
        const range = new monaco.Range(at.lineNumber, word.startColumn, at.lineNumber, at.column);
        return {
          suggestions: items.map((item) => ({
            label: item.label,
            kind: completionKind(monaco, item.kind),
            detail: item.detail,
            documentation: item.documentation && { value: item.documentation },
            sortText: item.sortText,
            filterText: item.filterText,
            insertText: item.insertText,
            range,
          })),
        };
      },
    });
    monaco.languages.registerSignatureHelpProvider(selector, {
      signatureHelpTriggerCharacters: ['(', ','],
      signatureHelpRetriggerCharacters: [')'],
      async provideSignatureHelp(model, at) {
        const help = await lspRequest<LspSignatureHelp | null>(
          'signatureHelp',
          position(model, at),
        );
        if (!help) return null;
        return {
          value: {
            activeSignature: help.activeSignature,
            activeParameter: help.activeParameter,
            signatures: help.signatures.map((signature) => ({
              label: signature.label,
              documentation: signature.documentation && { value: signature.documentation },
              parameters: signature.parameters,
            })),
          },
          dispose() {},
        };
      },
    });
  }
  // A definition in another file opens there, in the same modal.
  monaco.editor.registerEditorOpener({
    openCodeEditor(_source, resource, selection) {
      if (!openLocation) return false;
      const start =
        selection && 'startLineNumber' in selection
          ? { line: selection.startLineNumber, column: selection.startColumn - 1 }
          : { line: selection?.lineNumber ?? 1, column: (selection?.column ?? 1) - 1 };
      openLocation({
        path: resource.path.slice(1),
        ...start,
        endLine: start.line,
        endColumn: start.column,
      });
      return true;
    },
  });
}

/**
 * Monaco with TypeScript and JavaScript highlighting, loaded on first use so the first page load
 * does not carry it. Monaco's own TypeScript worker is left out: it knows nothing of the
 * project, so it reports false errors. Hover, definitions, and references come from gavel's
 * language server.
 */
export function loadMonaco(): Promise<MonacoApi> {
  loading ??= (async () => {
    const [monaco, { default: EditorWorker }] = await Promise.all([
      import('monaco-editor/editor/editor.api'),
      import('monaco-editor/editor/editor.worker?worker'),
      // The editor API alone has no hover, go to definition, references, or find.
      import('monaco-editor/features/register.all'),
      import('monaco-editor/languages/definitions/typescript/register'),
      import('monaco-editor/languages/definitions/javascript/register'),
    ]);
    self.MonacoEnvironment = { getWorker: () => new EditorWorker() };
    registerProviders(monaco);
    return monaco;
  })();
  return loading;
}
