import type * as Monaco from 'monaco-editor/editor/editor.api';

import type { LspCompletionItem, LspHover, LspLocation, LspSignatureHelp } from '../../types/lsp';

import { getResolvedTheme } from './appearanceTheme';
import { fetchWorkingFile, lspRequest } from './lsp';
import { registerPrismaMonaco } from './prismaLanguage';
import { getSyntaxTheme } from './syntaxThemes';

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

/** The diff view's look, from the appearance settings, which the editors take on. */
export interface EditorAppearance {
  syntaxTheme: string;
  fontFamily: string;
  fontSize: number;
}

/**
 * The token types of the Monaco tokenizers gavel loads, each with the Prism token types that
 * color the same text in the diff; the first one the Prism theme styles wins.
 */
const TOKEN_TYPES: [string, string[]][] = [
  ['comment', ['comment']],
  ['keyword', ['keyword']],
  ['string', ['string']],
  ['string.key.json', ['property']],
  ['number', ['number']],
  ['regexp', ['regex', 'string']],
  ['type', ['class-name', 'builtin']],
  ['delimiter', ['punctuation']],
  ['operator', ['operator']],
  ['tag', ['tag']],
  ['metatag', ['tag', 'keyword']],
  ['attribute.name', ['attr-name', 'property']],
  ['attribute.value', ['attr-value', 'string']],
  ['variable', ['variable', 'property']],
  ['predefined', ['function', 'builtin']],
  ['annotation', ['function']],
  ['key', ['property']],
  ['string.key', ['property']],
  ['constant', ['constant', 'boolean']],
];

/**
 * The language-specific tokens that Monaco's own themes color, such as `string.value.json`. The
 * most specific rule wins in Monaco, so each of these takes the color of the type it starts with.
 */
const BASE_THEME_TOKENS = [
  'attribute.value.hex.css',
  'attribute.value.html',
  'attribute.value.number',
  'attribute.value.number.css',
  'attribute.value.unit',
  'attribute.value.unit.css',
  'attribute.value.xml',
  'delimiter.html',
  'delimiter.xml',
  'keyword.flow',
  'keyword.flow.scss',
  'keyword.json',
  'metatag.content.html',
  'metatag.html',
  'metatag.php',
  'metatag.xml',
  'number.hex',
  'operator.scss',
  'operator.sql',
  'operator.swift',
  'predefined.sql',
  'string.html',
  'string.sql',
  'string.value',
  'string.value.json',
  'string.yaml',
  'tag.class.pug',
  'tag.id.pug',
  'variable.parameter',
  'variable.predefined',
];

let colorContext: CanvasRenderingContext2D | undefined;

/** Any CSS color as Monaco reads one: `#rrggbb`, or `#rrggbbaa` for a transparent one. */
function hexColor(color: string): string {
  colorContext ??= document.createElement('canvas').getContext('2d')!;
  colorContext.fillStyle = '#000000';
  // A Prism theme can mark a color !important; the canvas ignores a value it cannot read.
  colorContext.fillStyle = color.replace('!important', '').trim();
  const value = colorContext.fillStyle;
  if (value.startsWith('#')) return value;
  const [red, green, blue, alpha] = value.match(/[\d.]+/g)!.map(Number) as [
    number,
    number,
    number,
    number,
  ];
  const byte = (channel: number) => Math.round(channel).toString(16).padStart(2, '0');
  return `#${byte(red)}${byte(green)}${byte(blue)}${byte(alpha * 255)}`;
}

/**
 * Editor options that give Monaco the diff view's syntax colors, surfaces, and code font. The
 * theme is Monaco's only one, so each editor defines it again from the settings it opens with.
 */
export function editorAppearance(api: MonacoApi, appearance: EditorAppearance) {
  const prism = getSyntaxTheme(appearance.syntaxTheme);
  const rootStyle = getComputedStyle(document.documentElement);
  const cssColor = (name: string) => hexColor(rootStyle.getPropertyValue(name));
  const styleOf = (prismTypes: string[]) =>
    prismTypes
      .map((type) => prism.styles.find((entry) => !entry.languages && entry.types.includes(type)))
      .find((entry) => entry?.style.color)?.style;
  const typeRules = TOKEN_TYPES.flatMap(([token, prismTypes]) => {
    const style = styleOf(prismTypes);
    if (!style?.color) return [];
    return [
      {
        token,
        foreground: hexColor(style.color).slice(1),
        ...(style.fontStyle === 'italic' ? { fontStyle: 'italic' } : {}),
      },
    ];
  });
  const baseRules = BASE_THEME_TOKENS.flatMap((token) => {
    const general = typeRules
      .filter((rule) => token.startsWith(`${rule.token}.`))
      .sort((a, b) => b.token.length - a.token.length)[0];
    return general ? [{ ...general, token }] : [];
  });
  const rules = [...typeRules, ...baseRules];
  // Monaco colors brackets by depth; the diff gives them the punctuation color at every depth.
  const bracket = hexColor(styleOf(['punctuation'])?.color ?? prism.plain.color!);
  const bracketColors = Object.fromEntries(
    [1, 2, 3, 4, 5, 6].map((depth) => [`editorBracketHighlight.foreground${depth}`, bracket]),
  );
  const background = cssColor('--color-github-bg-primary');
  const surface = cssColor('--color-github-bg-secondary');
  const border = cssColor('--color-github-border');
  api.editor.defineTheme('gavel', {
    base: getResolvedTheme() === 'dark' ? 'vs-dark' : 'vs',
    inherit: true,
    rules,
    colors: {
      'editor.background': background,
      'editor.foreground': hexColor(prism.plain.color!),
      ...bracketColors,
      'editorGutter.background': background,
      'editorLineNumber.foreground': cssColor('--color-github-text-muted'),
      'editorLineNumber.activeForeground': cssColor('--color-github-text-secondary'),
      'editorWidget.background': surface,
      'editorWidget.border': border,
      'editorHoverWidget.background': surface,
      'editorHoverWidget.border': border,
      'editorSuggestWidget.background': surface,
      'editorSuggestWidget.border': border,
      'diffEditor.insertedLineBackground': cssColor('--color-diff-addition-bg'),
      'diffEditor.removedLineBackground': cssColor('--color-diff-deletion-bg'),
      'diffEditor.insertedTextBackground': `${cssColor('--color-diff-addition-border').slice(0, 7)}66`,
      'diffEditor.removedTextBackground': `${cssColor('--color-diff-deletion-border').slice(0, 7)}66`,
    },
  });
  return {
    theme: 'gavel',
    fontFamily: appearance.fontFamily,
    fontSize: appearance.fontSize,
    // The diff's rows: 1.25rem, where the root font size is the code font size.
    lineHeight: 1.25,
    // The diff shows each character as written, so it draws no ligatures.
    fontLigatures: false,
  };
}

/**
 * Monaco with highlighting for the languages of the reviewed repositories, loaded on first use
 * so the first page load does not carry it. Each language's grammar loads when a file needs it.
 * Monaco's own TypeScript worker is left out: it knows nothing of the project, so it reports
 * false errors. Hover, definitions, and references come from gavel's language server.
 */
export function loadMonaco(): Promise<MonacoApi> {
  loading ??= (async () => {
    const [monaco, { default: EditorWorker }, { default: JsonWorker }, json] = await Promise.all([
      import('monaco-editor/editor/editor.api'),
      import('monaco-editor/editor/editor.worker?worker'),
      import('monaco-editor/languages/features/json/json.worker?worker'),
      import('monaco-editor/languages/features/json/register'),
      // The editor API alone has no hover, go to definition, references, or find.
      import('monaco-editor/features/register.all'),
      import('monaco-editor/languages/definitions/typescript/register'),
      import('monaco-editor/languages/definitions/javascript/register'),
      import('monaco-editor/languages/definitions/ruby/register'),
      import('monaco-editor/languages/definitions/php/register'),
      import('monaco-editor/languages/definitions/sql/register'),
      import('monaco-editor/languages/definitions/yaml/register'),
      import('monaco-editor/languages/definitions/dart/register'),
      import('monaco-editor/languages/definitions/shell/register'),
      import('monaco-editor/languages/definitions/css/register'),
      import('monaco-editor/languages/definitions/scss/register'),
      import('monaco-editor/languages/definitions/dockerfile/register'),
      import('monaco-editor/languages/definitions/hcl/register'),
      import('monaco-editor/languages/definitions/html/register'),
      import('monaco-editor/languages/definitions/markdown/register'),
    ]);
    self.MonacoEnvironment = {
      getWorker: (_, label) => (label === 'json' ? new JsonWorker() : new EditorWorker()),
    };
    // tsconfig.json and editor settings files hold comments and trailing commas.
    json.jsonDefaults.setDiagnosticsOptions({
      validate: true,
      allowComments: true,
      comments: 'ignore',
      trailingCommas: 'ignore',
    });
    // .env, .env.example, and .env.local read as shell, as in the diff.
    monaco.languages.register({ id: 'shell', filenames: ['.env'], filenamePatterns: ['.env.*'] });
    registerPrismaMonaco(monaco);
    registerProviders(monaco);
    return monaco;
  })();
  return loading;
}
