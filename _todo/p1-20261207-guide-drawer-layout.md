---
priority: p1
---

# Guide drawer layout

Inline AI guide cards split the code between two lines, so the reader loses the context of the
function they sit in. Jacob compared three mockups (canvas
https://claude.ai/artifact/621cYZ1Je6rmQWUARQhx18) and chose the drawer under the code. The new
layout replaces the old one: no setting keeps the inline guide cards.

## Decisions

- A guide step is a line or file thread whose first message is from the agent
  (`origin: 'agent'`). Steps keep the server's thread order, which is the order the agent wrote
  them: their `createdAt` values can be equal.
- Guide threads leave the diff. The drawer under the diff lists them as steps and shows the
  selected one with its replies, through `CommentThreadCard`, so reply, resolve, and read marks
  work as before.
- The drawer's first stop is Overview: the withdrawal notice, "Why this change", and the commit
  message, which leave the top of the diff and the file list's "Change summary" row.
- Selecting a step moves the cursor to its line. Its lines get a tint and a blue gutter bar; the
  lines of the other steps get a gray gutter bar.
- A comment link or Conversation that names a guide thread selects
  its step in place of revealing an inline card. A click on a step's gutter bar selects it without scrolling.
- Shift+J goes to the previous step and Shift+L to the next (Jacob's "shift+j, shift+l", read
  as left and right; j, k, h, and l move the cursor).
- A review with no guide steps, no summary, and no withdrawal shows no drawer.
- The drawer's top edge resizes it; the height is saved in the client settings. A button
  closes it to its title bar.
- The reviewer's own threads stay in the diff, collapsed to a one-line row that opens in place.
- One header row: the review tab strip goes, its "All reviews" menu moves into the header and
  names the open review; Settings and About move into a menu.

## Not covered

- A "Next review" link after the last step: the guide's own links do that.
- Review-scope guide threads: they stay in Conversation.

## Progress

- [x] Guide drawer, guide threads out of the diff, Overview, keys, links.
- [x] Collapsed inline threads.
- [x] One-row header.
