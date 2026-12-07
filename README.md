<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/gavel-logo-dark.svg">
    <img src="docs/images/gavel-logo.svg" alt="gavel" width="300">
  </picture>
</p>

# @photostructure/gavel

**Your agent makes the case for its code. You give the verdict.**

`gavel` is a local Git diff viewer for reviewing changes with the coding agent that
wrote them. Your agent prepares a brief, explains its choices beside the code,
and guides you through the diff. Large changes are split into focused reviews,
so you have less context to hold in your head at once.

Ask questions in threads, request revisions, and give each part a verdict.
Works with **Claude Code and Codex**.

[See it in action and read the backstory →](https://photostructure.com/gavel/)

<p align="center">
  <a href="https://www.npmjs.com/package/@photostructure/gavel"><img src="https://img.shields.io/npm/v/@photostructure/gavel.svg" alt="npm version"></a>
  <a href="https://github.com/photostructure/gavel/actions/workflows/build.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/photostructure/gavel/build.yml?branch=main&amp;label=CI" alt="CI status"></a>
</p>

![gavel screenshot](docs/images/screenshot.png)

## Get started

Use Node.js 22.20 or newer for the setup below. Install gavel, then work from
the Git repository you want to review:

```sh
npm install -g @photostructure/gavel
```

### Connect your agent

**Claude Code:** install its skill:

```sh
npx skills add https://github.com/photostructure/gavel/tree/main/skills/gavel --agent claude-code --global --copy
```

**Codex:** ask its built-in skill installer:

> Use $skill-installer to install the Codex version of gavel from https://github.com/photostructure/gavel/tree/main/.codex/skills/gavel

For automatic Codex feedback, including in Codex Desktop, gavel needs a Codex CLI
that supports `codex queue` on its PATH. Keep the chat open while you review.

### Review changes

Type `/gavel` in Claude Code or `$gavel` in Codex. Your agent prepares the review
and opens it in your browser:

1. Read the **Guide** under the diff. Its **Overview** holds **Why this change** and
   the proposed commit message. Its steps are the agent's notes, in reading order:
   pick one, or press Shift+L and Shift+J, to read it beside its code. The notes stay
   out of the diff, so the code reads without breaks; a bar beside the line numbers
   marks each step's lines. Drag the guide's top edge to resize it.
2. Ask questions or request changes beside the code. Click a line number to comment
   on that line, or drag across line numbers to comment on a range. Your comments
   show as one line in the diff; click one to open its thread. The comment button in
   a file's header comments on the whole file. **Conversation** has a general comment for the
   open review. The review menu in the header names the open review, switches to the
   others on the server, and holds **All tabs**, which comments on every review at
   once. The agent replies in the same threads. **Conversation** gathers discussions
   and unread replies across reviews.
3. **Approve** permits a commit once your comments are addressed and required
   checks pass. **Reject** stops the agent so you can decide what to do next.
4. When the agent updates the review after your comments, it opens on what changed
   since your last comment or verdict. Hunks you already saw collapse to an
   **Unchanged since vN** row. In a hunk the agent revised, lines you already saw
   are dimmed and new ones have a blue bar on the left. The switch at the top of the
   file list, or the `u` key, shows all the changes a commit would include.

Press `?` for keyboard shortcuts. If feedback doesn't reach the agent, click the
robot icon, choose **Copy resume prompt**, and paste it into the owning chat.

To require review before commits, add this to `AGENTS.md` or `CLAUDE.md`:

> Before committing your changes, request my review through the gavel skill.

Agents split changes into reviews of about 300–500 changed lines. To change
that, add a size to the same file, such as "Keep each gavel review under 200
changed lines."

### Code navigation

In TypeScript and JavaScript files, gavel runs a TypeScript language server for
the added and unchanged lines of the diff:

- Rest the pointer on an identifier to see its type and docs.
- Hold Cmd (Ctrl on Linux and Windows) and click an identifier to go to its
  definition. A definition that the diff shows scrolls into view. Any other opens
  in a read-only editor, where Cmd+click, hover, and Shift+F12 also work.
- Press Shift+F12 with the pointer on an identifier to list its references.

The language server starts on the first hover, so the first answer in a large
repository takes some seconds. It uses the repository's own TypeScript when it has
one. A repository on TypeScript 7, which has no `tsserver`, uses gavel's
TypeScript 6. The server reads the diff's new side for the open file and the
working tree for every other file. The language server is off for stdin diffs and
when gavel listens on a host other than loopback.

### Edit files

You can change a working-tree file in the browser from any diff of a
repository:

- Choose the pencil in a file's header to open the editor at the file's first
  changed line, or press `e` on a line.
- In the read-only editor, choose **Edit** to edit the shown file.

The editor shows the full file on disk, full screen. Bars in the gutter mark the
lines that differ from the diff's old side: green for added lines, blue for
changed lines, and a red mark where lines were deleted. It uses the syntax theme,
code font, and font size from Settings. It highlights TypeScript, JavaScript,
Prisma, Ruby, PHP, JSON, SQL, YAML, Dart, shell and `.env` files, CSS, SCSS,
Dockerfile, Terraform, HTML, and Markdown. Hover, completion, signature
help, go to definition, and type errors come from the language server. Cmd+S
saves, and Cmd+Enter saves and closes. Escape closes, and asks first when you
have unsaved changes.

A save writes the working-tree file. If the file changed on disk since you
opened it, gavel writes nothing and shows the disk version against yours. Choose
**Load disk version** or **Overwrite**. After a save, a named review takes the
saved file's full changes, and the agent gets a `file.edited` event with your
patch. A diff of commits or an imported patch does not change when you save: the
agent gets your patch and puts it in the commit that owns it. Editing is off for
stdin diffs, Git's ignored files, and when gavel listens on a host other than
loopback.

### Open a diff yourself

```sh
gavel                  # Latest commit
gavel .                # All uncommitted changes
gavel staged           # Staged changes
gavel feature main     # Compare branches
gavel --pr https://github.com/owner/repo/pull/123
```

GitHub PRs require an authenticated GitHub CLI (`gh`). You can also run
`npx @photostructure/gavel` without a global install. See `gavel --help` or the
[CLI reference](docs/cli.md) for more options.

### Access token

Open the full launch link, including `#gavel-token=…`, to access a review.
Anyone with that link can read the diff and use its review controls.

### HTTPS and remote browsers

The same reviews work on a phone. Ask your agent for a reachable link and use
HTTPS to protect the token and review traffic. See [remote browser setup](docs/remote-review.md).

### Privacy

Opening **About**, in the header's **More** menu, checks npm for updates without sending review content. Set
`NO_UPDATE_NOTIFIER=1` when starting gavel to disable the check. Browser Global
Privacy Control and `DO_NOT_TRACK=1`, `DNT=1`, or `GPC=1` also disable it.

## Token cost

In about 40 Claude Code sessions that used gavel for reviews, gavel accounted for
about 2.5% of their combined cost at Claude Opus 5.5 API prices: about $0.65 per
session on average, or $0.15 per launched review. Its skill, commands, and
notifications peaked at about 15k tokens of context in a typical session, and
about 40k at most. We measured this in November 2026, before trimming the skill
from 18 KB to 14 KB.

## Testing and review

**`gavel` gavels `gavel`.** We review code and documentation changes by hand in gavel
and use it for PhotoStructure development. [CI](.github/workflows/ci.yml) runs tests,
type checking, linting, formatting, and builds, with package checks on Linux,
macOS, and Windows. [Releases](.github/workflows/publish.yaml) use signed release
commits and tags, npm provenance, and human approval before publishing. CI commits
the version and changelog updates.

---

MIT licensed. Built on [difit](https://github.com/yoshiko-pg/difit) by yoshiko-pg;
please consider [sponsoring its author](https://github.com/sponsors/yoshiko-pg).
