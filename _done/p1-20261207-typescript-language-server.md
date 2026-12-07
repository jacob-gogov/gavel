---
title: TypeScript hover, go to definition, and references in the diff and the editor
priority: p1
section: Code navigation
---

# TypeScript language server

Run a TypeScript language server beside the gavel server. Use it to show types on
hover, jump to definitions with Cmd+click, and list references, in the diff view
and in the Monaco editor of `p1-20261207-edit-in-monaco.md`.

Build this plan before the Monaco plan. The editor uses the endpoints and the
read-only modal from this plan.

## Decisions

Recommended, waiting for Jacob's review:

- Use `typescript-language-server`, which wraps `tsserver`. Jacob's repos use
  TypeScript 6.0.x, which ships `tsserver`. TypeScript 7 ships a native language
  server and no `tsserver.js`, so a TypeScript 7 repo uses the bundled fallback.
- Give the browser a narrow JSON API, not a raw JSON-RPC pipe. The server owns
  the language-server protocol. The diff view and Monaco call the same endpoints.
  This keeps `monaco-languageclient` and `@codingame/monaco-vscode-api` out of the
  bundle.
- Support the new side and context lines only. Deleted lines get no navigation.

## Process

Add `src/server/language-server.ts`:

- Start `typescript-language-server --stdio` on the first request, from gavel's
  own `node_modules`. Set the root URI to the repository root.
- Pass `initializationOptions.tsserver.path`: the reviewed repository's
  `node_modules/typescript/lib/tsserver.js` when it exists. Otherwise, use a
  bundled TypeScript 6, installed as an npm alias (`"typescript-tsserver":
  "npm:typescript@^6"`), because gavel's own `typescript` is version 7.
- Keep one process per gavel server. Stop it when the server closes. Restart it
  once if it exits. After a second exit, report the language server as
  unavailable until the gavel server restarts.
- Send `initialize`, then `initialized`, and wait for them before the first
  request. Show "Loading TypeScript" in the UI until then, because a large repo
  needs some seconds.
- Do not start it for a piped (stdin) diff, which has no repository, or when the
  server binds to a host other than loopback (`server.ts` already detects this).

## Documents

The language server reads files from disk. The diff can show other content: a
named review's capture, a commit, or an unsaved editor buffer. Before each
request, open the file with the content the user sees:

- Diff view: the new side of the file, read as `/api/blob` reads it. That is
  `capturedFileContent(capture, path, 'new')` for a named review, and the Git ref
  or the working-tree file otherwise.
- Editor: the Monaco buffer.

Send `textDocument/didOpen` the first time, and `didChange` with the full text
when the content digest changes. Track open documents by path. Other files
resolve from disk, so a definition in an unopened file comes from the working
tree, even on a commit diff. The UI says this in the definition panel's header
when the diff target is not the working tree.

## API

Add `POST /api/lsp/:method` for `hover`, `definition`, `references`,
`completion`, `signatureHelp`, and `diagnostics`. Every request carries:

```ts
interface LspRequest {
  path: string; // repository-relative
  line: number; // 1-based new-side line number
  column: number; // 0-based UTF-16 offset in the line
  review?: string; // named review whose capture to open
  version?: number; // capture version
  buffer?: string; // editor content, instead of the diff's content
}
```

- Check `path` with `parseRepositoryRelativePath`, as `/api/blob` does.
- Answer `415` for a path outside `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`,
  `.mjs`, and `.cjs`.
- Return locations as repository-relative paths with 1-based lines. Drop
  locations outside the repository root, but keep those under `node_modules`.
- `diagnostics` returns the last `publishDiagnostics` for the path.
- Add `GET /api/lsp/status`: `unavailable`, `starting`, or `ready`.
- Answer `GET /api/file/*` with the working-tree content of a repository file, for
  the definition panel. Apply the same path checks.

## Diff view

Add `src/client/hooks/useCodeNavigation.ts` and wire it into `DiffCodeLine`:

- Find the column under the pointer with `document.caretPositionFromPoint`.
  Measure the text from the start of the line's code element to the caret with a
  `Range`. The `+` or `-` prefix is a separate element, so it does not count.
- Hover over an identifier with the language server ready to show the type and
  docs in the existing `Tooltip` after 300 ms. Cancel the request when the
  pointer leaves.
- Hold Cmd (Ctrl on other systems) to underline the identifier under the pointer.
- Cmd+click to go to the definition:
  - If the target line is in the diff of the open tab, scroll to it and flash it.
    Reuse the navigation helpers in `src/client/utils/navigation`.
  - Otherwise, open the target in the read-only code modal.
- Shift+F12 or the line menu (`DiffQuickMenu`) "Find references" opens a list
  panel grouped by file. A click on an item navigates as Cmd+click does.
- Do nothing on deleted lines, on files with other extensions, or while the
  status is `starting` (the tooltip says "Loading TypeScript").

## Read-only code modal

Add `src/client/components/CodeModal.tsx`, a full-screen modal with Monaco in
read-only mode:

- Load Monaco with a dynamic `import()`, so the first page load does not grow.
  The Monaco plan uses the same loader and modal.
- Show the file path, a Back button, and a Forward button. Keep a stack of
  locations for Cmd+click chains inside the modal.
- Register Monaco hover, definition, and references providers that call
  `/api/lsp/*`. Turn off Monaco's own TypeScript worker
  (`setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true })`
  and no `ts.worker`), because it has no project context and reports false
  errors.
- The Monaco plan adds an "Edit" button here for working-tree diffs.

## Tests

- `src/server/language-server.test.ts`: start the process against a temporary
  repository with two files, and resolve a definition across them. Stop it in
  teardown.
- `didOpen` content wins over the disk content: a named review whose capture
  differs from the working tree returns positions in the capture.
- Path checks: `../`, `.git/`, and absolute paths answer `400`.
- `useCodeNavigation`: column measurement across Prism token spans and
  word-level diff spans.
- Cmd+click scrolls within the diff for an in-diff target, and opens the modal
  for an outside target.

## Docs

- README: a "Code navigation" section with the keys, the limits, and the
  TypeScript version rules.
- `docs/cli.md`: say that the language server is off for stdin diffs and for
  non-loopback hosts.

## Risks

- Memory: `tsserver` on a large monorepo uses 1–2 GB. It starts only on the first
  hover or Cmd+click, not with the server.
- Position drift: a hover on the capture side of a named review resolves other
  files from disk, which can differ from the capture.
- Merge conflicts with upstream gavel: keep the code in new modules. Touch
  `server.ts`, `App.tsx`, and `DiffCodeLine.tsx` only to register routes and
  hooks.

## Not in scope

- Deleted lines (old side) and old-side documents.
- Languages other than TypeScript and JavaScript, `.svelte` and `.vue` included.
- Rename, code actions, and formatting.

## As built (2026-12-07)

- `initializationOptions.tsserver.fallbackPath` points at gavel's TypeScript 6
  (`typescript-tsserver`). `typescript-language-server` tries the repository's own
  `tsserver` first, so gavel sets no `path`.
- `tsserver.useSyntaxServer` is `never`. In `auto` mode the syntax-only server
  answers while the project loads, and a definition stops at the import.
- Status has a fourth value, `idle`: the server has not started yet. The UI shows
  "Loading TypeScript…" in the hover card until the first answer.
- Requests carry `ref` (the diff's target) or `review` and `version`, as
  `/api/blob` takes them. The editor sends `buffer`.
- `/api/file/*` also serves TypeScript and JavaScript files under `node_modules`,
  which Git ignores, because a definition often lands in a dependency's
  declarations. Other ignored files, such as `.env`, stay refused.
- The diff view uses event delegation: `useCodeNavigation` listens on the
  document, and the unified and split views mark new-side lines with
  `data-lsp-line`. `DiffCodeLine` and `SideBySideDiffChunk` take no new props.
- `DiffQuickMenu` is the revision menu, not a line menu, so "Go to definition"
  and "Find references" are buttons in the hover card.
- A definition scrolls within the diff only when the tab renders that line. A
  file that lazy rendering has not drawn yet opens in the code modal.
- The code modal loads `monaco-editor/features/register.all`, because the editor
  API alone has no hover or go to definition. It marks the target with a
  highlight, not a selection, so one Escape closes the modal.
- The references panel shows the diff's own line when the tab renders it, and
  the working-tree line otherwise.
- Verified in Chrome on this repository (TypeScript 7, so the fallback): hover,
  Cmd+click within the diff and to another file, F12 and Back in the modal, and
  Shift+F12 with a click on a reference. The first answer took about 7 seconds.
