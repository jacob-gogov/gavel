---
title: Edit working-tree files in a full-screen Monaco editor from the diff
priority: p1
section: Editing
---

# Edit in Monaco

Let the reviewer change code from the diff. Choose "Edit" on a line, and a
full-screen Monaco editor opens with the cursor at that line. A save writes the
file to the working tree. A named review then recaptures itself, and the agent
gets an event that says the reviewer changed the file.

This plan depends on `p1-20261207-typescript-language-server.md`, which adds the
Monaco loader, the read-only `CodeModal`, and the `/api/lsp/*` endpoints.

## Decisions

Jacob's decisions (2026-12-07):

- Edit only working-tree diffs: the unnamed uncommitted diff, and named reviews
  captured from the working tree. Commits, ranges, PRs, and stdin patches stay
  read-only.
- After a save, recapture the named review and notify the agent.
- Open the editor in a full-screen modal.

## When "Edit" shows

Show the action when every condition is true:

- The tab is the unnamed working-tree diff (`targetCommitish` is `working` or
  `.`), or a named review whose capture has `source: 'worktree'`. The `staged`
  target compares the index, not the disk, so it stays read-only.

A capture has no field that records where it came from. A missing `targetCommit`
does not prove a working-tree capture: a patch imported with `gavel - --review`
(`src/cli/review.ts`) has none either. Add `source: 'worktree' | 'revisions' |
'patch'` to `ReviewCapture` (`src/types/review.ts`). Set it in
`captureWorkingTree`, `captureRevisions`, and the patch import. Require it in
`validateCapture`. The fork keeps no compatibility path for older saved captures
(see `AGENTS.md`).

- The file exists on the new side and is not binary, conflicted, or a submodule.
- The server binds to loopback.
- The file's working-tree content matches the new side of the diff. If not, the
  action reads "Edit (file changed since capture)" and the modal opens on the
  disk content with a warning bar.

## Server

Add `src/server/worktree-files.ts` and register two routes:

- `GET /api/worktree-file/*`: return `{ content, digest }` for the working-tree
  file. `digest` is the SHA-256 of the bytes.
- `PUT /api/worktree-file/*` with `{ content, baseDigest, review? }`:
  - Answer `409` with the current `{ content, digest }` when the disk digest is
    not `baseDigest`. The agent or another tool changed the file.
  - Write to a temporary file in the same directory, then `rename` it over the
    file. Keep the file mode.
  - Answer `{ digest, capture? }`.
- Path checks for both routes: `parseRepositoryRelativePath`, no path in `.git`,
  no path that `git check-ignore` matches, no symbolic link that leaves the
  repository, and no write on a non-loopback host.

## Recapture after a save

The agent's CLI makes captures and posts them to `/api/reviews/:name/capture`.
The server does not keep the pathspecs a review came from, and a review can hold
only some hunks of a file (`--select`). So the server replaces only the saved
file's record:

1. Read `HEAD`. If it is not the capture's `baseCommit`, skip the recapture. The
   agent event below tells the agent to run `gavel review update`.
2. Run `captureWorkingTree({ pathspecs: [':(literal)<path>'] })` for the saved
   file.
3. Remove the file's record from the capture's patch, and insert the fresh record
   in its place, in path order. Rebuild with `capturePatch`.
4. Apply it through the same code as `POST /api/reviews/:name/capture`: update
   the store, run `carryThreads`, and broadcast `reviewCaptureChanged`. Move that
   route's body into one function that both callers use.

If the capture held only some of the file's hunks, step 3 adds every hunk of the
file. The modal says this before the save: "This review shows some of this
file's changes. After you save, it shows all of them."

The unnamed working-tree diff needs no recapture. The file watcher sees the write
and sends `reload`.

## Agent event

Add a `file.edited` conversation event:

```ts
interface FileEditedEvent {
  type: 'file.edited';
  origin: 'user';
  cursor: string;
  reviewId: string;
  selection: DiffSelection;
  file: string;
  /** Unified diff of the reviewer's change: the saved content against the content before it. */
  patch: string;
  /** Present when the server recaptured the review. */
  capture?: NamedReviewMetadata;
  timestamp: string;
}
```

- `SessionInbox` delivers it to the tab's owner like a comment, in the
  `<review-thread>` format, with `location="<path> (edited by reviewer)"` and the
  patch in a fenced block.
- When step 1 skipped the recapture, the message says: "The reviewer edited
  `<path>`. Run `gavel review update <name>` before you change this file."
- `gavel comment snapshot` and `gavel wait` list the event.
- `skills/gavel/SKILL.md`: tell the agent to read the patch, keep the reviewer's
  change, and not revert it.

## Client

Extend `CodeModal` from the language-server plan with an edit mode:

- Use Monaco's diff editor in inline mode. The original side is the diff's old
  side (read-only). The modified side is the working-tree file (editable). A
  toolbar button switches to side by side.
- Open with the cursor and the scroll position at the selected line. For a range
  selection, select the range.
- Keys: Cmd+S saves and stays open. Cmd+Enter saves and closes. Escape closes
  only when Monaco has no open widget (suggest, find, or hover). Unsaved changes
  ask before the modal closes.
- On `409`, show both versions in a Monaco diff editor: "The file changed on disk"
  with "Load disk version" and "Overwrite". Never merge the two silently.
- Intellisense: register the completion, hover, definition, signature help, and
  diagnostics providers from the language-server plan, with
  `buffer: model.getValue()`. Show diagnostics as Monaco markers after a
  500 ms pause in typing.
- Entry points: "Edit" in `DiffQuickMenu`, the `e` key on a focused line, and an
  "Edit" button in `DiffViewerHeader` that opens at the first changed line. The
  read-only modal gets an "Edit" button when its file is in a working-tree tab.
- Theme: map the light and dark syntax themes in `SettingsModal` to `vs` and
  `vs-dark`. Use the font from the appearance settings.

## Bundle

- Add `monaco-editor`. Import the editor worker with
  `monaco-editor/esm/vs/editor/editor.worker?worker`. Do not load `ts.worker`.
- Load all of Monaco with a dynamic `import()` from `CodeModal`. Measure the first
  page's JavaScript size before and after with `pnpm build`. Only the lazy chunk
  grows.

## Tests

- `src/server/worktree-files.test.ts`: read and write, `409` on a digest
  mismatch, the path checks, the non-loopback refusal, and the atomic write
  (no partial file after a failed write).
- `validateCapture`: accept each `source` value and reject others. An imported
  patch has `source: 'patch'` and never shows "Edit".
- Recapture: a named review with two files keeps the other file's record byte for
  byte. A file with selected hunks gets all of its hunks. A moved `HEAD` skips the
  recapture and sends the `review update` message.
- `carryThreads` after a recapture: a thread on an unchanged hunk moves, and one on
  the edited hunk becomes outdated.
- `SessionInbox`: `file.edited` reaches the owner with its patch.
- Component tests for the conditions that show "Edit", and for the unsaved-change
  prompt. The Monaco instance is a stub in happy-dom.
- One Playwright check: open the modal, type, save, and see the diff reload.

## Risks

- The agent and the reviewer edit the same file at the same time. The digest
  check catches it on save. The `file.edited` event tells the agent afterward.
- Write access is the largest security change in the fork. Gavel had no write
  route before. Keep the routes behind the access token, loopback, and the path
  checks above.

## Not in scope

- Editing commits, ranges, PRs, or stdin patches.
- Creating, deleting, or renaming files from the editor.
- Editing more than one file in one modal session.

## As built (2026-12-07)

- The server decides edit access per request from the tab's selection, the same
  query string the comment routes take, so the `PUT` body has no `review` field.
  `/api/diff` returns `editable`, and the client shows the edit actions from it.
- Later the same day, the user chose to allow edits from every tab on a loopback
  server, because stack-tickets reviews each stack layer as an imported patch. A
  save from a tab of commits or a patch leaves the tab as it is and sends
  `recaptureSkipped: not-working-tree`; the agent moves the change to the commit
  that owns it.
- Later the same day, the user chose a plain editor in place of the diff editor:
  the full file, with gutter marks of the lines that differ from the diff's old
  side. Only a save conflict opens a diff, of the disk version against the
  reviewer's. The Side by side button is gone.
- A capture's `source` is required; the patch import sets `patch`.
  `NamedReviewMetadata` does not carry it.
- The editor is its own component, `EditModal`, beside the read-only `CodeModal`.
  App holds the open location and the mode. `CodeNavigation` reports a location
  through `onOpen` and rests while either modal is open.
- Entry points: a pencil in `DiffViewerHeader` (first added line, or the first
  hunk's start), the `e` key on a line with a new-side number, and **Edit** in the
  read-only modal at its cursor. `DiffQuickMenu` is the revision menu, so it has no
  entry. The header button has one label; the warning that the file differs from
  the capture is a bar in the modal, from the `captureDiffers` field of the read.
- For a file the diff does not show, the old side is the file as the editor
  opened it, so the diff shows only the reviewer's changes.
- Diagnostics use tsserver's synchronous diagnostics requests through
  `workspace/executeCommand`. Published diagnostics name no document version, so
  a late publish for older content could pass for the current content's.
- Monaco providers register for the `file` scheme only. The old side's model uses
  another scheme, so the language server never receives the old content.
- A definition in another file opens the read-only modal, after a prompt when
  the editor has unsaved changes.
- After a save, the server clears its diff cache and the client reloads the diff.
  The file watcher clears the cache only after its delay, so a reload right after
  the save showed the old diff.
- `SessionInbox` sends `file.edited` with the patch and an instruction to keep the
  change, or to run `review update` when HEAD moved. A verdict removes only a
  queued approval message, never a queued edit.
- `comment snapshot` holds state, not events, so it does not list `file.edited`.
  `gavel wait` and the inbox report it.
- The theme follows the resolved appearance (`vs` or `vs-dark`). The font size is
  13 px, as in the read-only modal; the appearance font is not applied.
- Thread carrying after a recapture runs through `updateNamedCapture`, which the
  existing capture-update tests cover; no new test covers it for a save.
- No Playwright test. Verified in Chrome on a scratch repository: the header
  pencil and `e` open at the right line; completion, type errors, Escape on the
  suggest widget, Cmd+S, and Cmd+Enter work; a change on disk shows the conflict
  bar, and **Load disk version** loads it; the diff reloads after a save; **Edit**
  in the read-only modal opens a file outside the diff.
