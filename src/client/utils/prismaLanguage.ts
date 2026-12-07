import type * as Monaco from 'monaco-editor/editor/editor.api';

/**
 * Prisma schema highlighting, which neither Prism nor Monaco ships. The two grammars give the same
 * text the same token types: block keywords, model and enum names, `@` and `@@` attributes, and
 * function calls such as `now()`.
 */
const BLOCK_KEYWORDS = ['model', 'enum', 'datasource', 'generator', 'type', 'view'];

export const prismaPrismGrammar = {
  comment: /\/\/.*/,
  string: { pattern: /"(?:\\.|[^"\\\r\n])*"/, greedy: true },
  keyword: new RegExp(`\\b(?:${BLOCK_KEYWORDS.join('|')})\\b`),
  // Attributes such as @id, @default, @@map, and @db.VarChar.
  function: [/@@?[\w.]+/, /\b\w+(?=\()/],
  boolean: /\b(?:true|false|null)\b/,
  'class-name': /\b[A-Z]\w*\b/,
  number: /\b\d+(?:\.\d+)?\b/,
  operator: /[=?]/,
  punctuation: /[{}()[\],.:]/,
};

export function registerPrismaMonaco(api: typeof Monaco): void {
  api.languages.register({ id: 'prisma', extensions: ['.prisma'], aliases: ['Prisma'] });
  api.languages.setLanguageConfiguration('prisma', {
    comments: { lineComment: '//' },
    brackets: [
      ['{', '}'],
      ['[', ']'],
      ['(', ')'],
    ],
    autoClosingPairs: [
      { open: '{', close: '}' },
      { open: '[', close: ']' },
      { open: '(', close: ')' },
      { open: '"', close: '"' },
    ],
  });
  api.languages.setMonarchTokensProvider('prisma', {
    keywords: BLOCK_KEYWORDS,
    tokenizer: {
      root: [
        [/\/\/.*$/, 'comment'],
        [/"(?:\\.|[^"\\])*"/, 'string'],
        // Monarch reads @name as a reference and @@ as one @. @{1,2} matches one or two @.
        [/@{1,2}[\w.]+/, 'annotation'],
        [/\b(?:true|false|null)\b/, 'keyword'],
        [/\w+(?=\()/, 'predefined'],
        [/[A-Z]\w*/, 'type.identifier'],
        [/[a-z_]\w*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],
        [/\d+(?:\.\d+)?/, 'number'],
        [/[{}()[\]]/, '@brackets'],
        [/[=?,.:]/, 'delimiter'],
      ],
    },
  });
}
