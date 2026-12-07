import type * as Monaco from 'monaco-editor/editor/editor.api';

import type { LspHover, LspLocation } from '../../types/lsp';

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

function registerProviders(monaco: MonacoApi) {
  for (const language of ['typescript', 'javascript']) {
    monaco.languages.registerHoverProvider(language, {
      async provideHover(model, at) {
        const hover = await lspRequest<LspHover | null>('hover', position(model, at));
        return hover ? { contents: [{ value: hover.markdown }] } : null;
      },
    });
    monaco.languages.registerDefinitionProvider(language, {
      async provideDefinition(model, at) {
        const locations = await lspRequest<LspLocation[]>('definition', position(model, at));
        return toMonacoLocations(monaco, locations);
      },
    });
    monaco.languages.registerReferenceProvider(language, {
      async provideReferences(model, at) {
        const locations = await lspRequest<LspLocation[]>('references', position(model, at));
        return toMonacoLocations(monaco, locations);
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
