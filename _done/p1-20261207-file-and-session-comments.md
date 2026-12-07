---
title: Comment on a whole file, a whole tab, or every tab on the server
priority: p1
section: Comments
---

# File and session comments

Add two comment scopes next to the line scope. A file thread covers one file in one
tab. A session thread covers every tab on one gavel server. The tab scope exists:
it is the `scope: 'review'` "general comment" conversation of a named review.

This is the first of the fork's feature plans. It does not depend on
`p1-20261207-typescript-language-server.md` or `p1-20261207-edit-in-monaco.md`.

## Decisions

Jacob's decisions (2026-12-07):

- "Whole review" means every tab on the server, not one tab.
- A tab comment uses the existing `scope: 'review'` thread. Make it easier to find.

## As built (2026-12-07)

The build differs from the plan below in these ways:

- **No `session` scope.** The conversation for every tab is a review of its own,
  `SESSION_SELECTION` (`*..*` in `src/utils/diffSelection.ts`), and its threads
  use the `review` scope. Review ops, events, receipts, replies, and saves work
  for it unchanged. `Conversation.snapshot()` lists it as `session`, apart from
  `reviews`, so tab lists, recent reviews, and verdict checks skip it. The server
  refuses a verdict and any thread that is not review-scope in it.
- **Delivery.** It has no owner, so the inbox sends its activity to the launching
  session, not to every owning inbox.
- **Saving.** The store saves it as any unnamed review: it comes back after a
  restart, and it goes with the store's normal cleanup.
- **Loading.** A page loads it only once the server snapshot has one or the
  reviewer clicks **All tabs**, so other pages read nothing more on each comment
  change. The "All tabs" section of Conversation shows only then.
- **Agents add file threads by import.** `gavel comment add` takes import JSON, not
  flags. An import without `position` is a whole-file thread, and a reply without
  `position` answers the newest whole-file thread of its file.
- **Keyboard navigation** (`n` and `p`) skips file threads. Conversation and comment
  links open the file and bring the thread into view.
- **No unread badge** on the "All tabs" button: it shows the thread count.

## Scopes after this change

| Scope     | Covers                     | Anchor           | Where the UI shows it                       |
| --------- | -------------------------- | ---------------- | ------------------------------------------- |
| `line`    | A line or range in a file  | file, side, line | Under the line in the diff                  |
| `file`    | One whole file in one tab  | file             | Under the file header, above its first hunk |
| `review`  | One tab (one named review) | none             | Comments panel, and a button in the tab bar |
| `session` | Every tab on the server    | none             | Comments panel of every tab, with a badge   |

## File threads

### Types and validation

- `src/types/diff.ts`: add `{ scope: 'file'; filePath: string; position?: never }`
  to `DiffCommentThread`, and `{ scope: 'file'; file: string; line?: never; side?: never }`
  to `CommentThread`.
- `src/types/conversation.ts`: let `ConversationEvent.scope` be `'file'`. A file
  event carries `file` and no `side` or `line`.
- `src/cli/schema.ts`: add `'file'` to both `scope` enumerations and a file
  variant to the thread schemas.
- `src/utils/reviewOps.ts`: accept a `thread.add` op with `scope: 'file'` and a
  string `filePath`.
- `src/utils/commentThreads.ts`: convert the file variant between the stored and
  the display shapes.
- `src/utils/commentImports.ts`: treat file threads as never equal to line threads
  when imports merge.

### Server

- `carryThreads` in `src/server/server.ts`: move a file thread to the new capture
  when the new capture still has its file. Keep the old capture when the file left
  the review.
- `src/client/utils/outdatedComments.ts`: a file thread is outdated when its file
  is not in the served diff.

### Agent output

- `src/utils/commentFormatting.ts`: give a file thread the location
  `<path> (whole file)`.
- `src/cli/comment.ts`: let `gavel comment add --file <path>` run without
  `--line`, and create a file thread then.
- `src/cli/wait.ts` and `src/server/session-inbox.ts`: pass `scope: 'file'`
  through without change.

### UI

- `DiffViewerHeader`: add a "Comment on file" button next to "Open in editor".
  The `c` key on a focused file header does the same.
- `DiffViewer`: show the file's threads and the composer in a row under the
  header, above the first hunk. Reuse `CommentThreadCard` and `CommentForm`.
- `FileList`: count file threads with the file's line threads.
- `CommentsListModal` and `useCommentLinks`: list file threads with the label
  `<path> (file)`, and jump to the file header.
- `src/client/utils/navigation/positionHelpers.ts`: give a file thread the
  position of its file header, so `n` and `p` stop on it.
- `UnsentDrafts`: label a file draft `<path> (file)`.

## Session threads

### Storage

`Conversation` keys every thread by review. A session thread belongs to no
review. Add one session conversation to `Conversation`, beside the review map:

- `Conversation.session`: `{ threads, progress, appliedOps }`, the same shape as
  one review's state.
- Events for it carry `reviewId: 'session'` and `scope: 'session'`. Review IDs
  are `randomUUID()` values (`Conversation`), so `session` cannot match one.
- `ConversationSnapshot.session`: the session threads, for snapshots and
  `gavel comment snapshot`.
- `src/server/review-store.ts`: save the session state as `session.json` in the
  server's store directory, in the same save path as a review.

### Agent delivery

- `SessionInbox`: deliver a session thread to every inbox that owns one or more
  tabs on the server, once per inbox. If no tab has an owner, deliver it to the
  default owner.
- `src/utils/commentFormatting.ts`: format it as `<review-thread tab="*"
  location="All tabs">`.
- `src/cli/comment.ts`: add `gavel comment add --session` and
  `gavel comment reply --session <thread-id>`.

### UI

- `ReviewQueueBar`: add an "All tabs" button at the start of the tab row. It
  opens the comments panel on the session conversation. Its badge counts unread
  agent replies.
- Comments panel (`CommentsListModal`): show a "This tab" and an "All tabs"
  section. Keep the existing general-comment box in "This tab", and add the same
  box in "All tabs".
- `useDiffComments`: add `addSessionThread(body)` next to `addReviewThread`.

## Docs and skill

- README and `docs/cli.md`: document the file and session scopes and the
  `--file` and `--session` options.
- `skills/gavel/SKILL.md` and `skills/gavel/references/feedback.md`: tell the
  agent what `(whole file)` and `tab="*"` mean, and how to reply to each.

## Tests

- `src/utils/reviewOps.test.ts`: `thread.add` with the file scope and with the
  session scope.
- `src/server/conversation.test.ts`: file and session events, and session state
  in a snapshot.
- `src/server/server.test.ts`: `carryThreads` keeps a file thread on a recapture
  that keeps its file, and leaves it outdated when the file goes.
- `src/server/session-inbox.test.ts`: one session thread reaches two owning
  inboxes once each.
- `src/cli/comment.test.ts`: `--file` without `--line`, and `--session`.
- Component tests for the file-header composer and the "All tabs" section.

## Open questions

- A saved `session.json` comes back when a server restarts on the same store. Is
  that right, or does a session thread end with its server?
- Does a resolved session thread stay in the "All tabs" section, as resolved tab
  threads stay?

## Not in scope

- Comments on a directory or a group of files.
- Session threads across more than one server.
