---
name: commit
description: Inspect, verify, and commit coherent RepoScope changes on the current branch; push only when explicitly requested. Invoke with /commit.
disable-model-invocation: true
---

# RepoScope commit workflow

Invoking `/commit` authorizes local commits on the current branch, including
`main` and `master`, after inspection and verification. Do not merely propose a
message. It does not authorize pushing or switching branches. Ask when scope is
ambiguous or there is exceptional risk. Paths are relative to the repository root.

## 1. Inspect

Read applicable repository instructions if present and check `README.md` and
`package.json` for the behavior and scripts relevant to the change. Start with:

```sh
git branch --show-current
git status --short --branch
git diff --name-only
git diff --cached --name-only
git log -12 --oneline
```

Stop for detached HEAD, unresolved conflicts, or an active merge or rebase. If
there are no changes, say so and stop. After screening the paths, inspect
`git diff` and `git diff --cached` for non-sensitive paths and read in-scope
untracked files.

Never discard or overwrite other work. Respect explicit scope. For a request to
commit the whole working copy, inspect it all and group changes coherently. If
work cannot be separated safely, ask rather than overwriting staging or scooping
unrelated changes into the commit. Exclude real `.env` files, keys, credentials,
local-only configuration, and generated output. Warn about skipped sensitive
paths without opening or printing secret values; stop if secrets are staged.

## 2. Prepare and verify

- RepoScope is a Node.js 20+ and Git 2.34+ app. `server.mjs` handles HTTP,
  `git.mjs` implements Git and filesystem operations, and `public/` is the
  dependency-free browser UI with vendored highlighting. No install or build is
  needed. Keep related behavior, tests, and README updates together. There is no
  required changelog or `/code-review` prerequisite.
- Run `npm test` for code changes. Use focused `node --test test/<suite>.test.mjs`
  and `node --check <file>` where useful. Use disposable fixtures for Git/HTTP
  behavior rather than running mutations on live repositories. For documentation
  or skill-only changes, review the content and check whitespace; report why
  runtime tests were not needed if skipped. Do not assume lint/build scripts exist.
- Preserve full output and exit codes. If a necessary check fails or cannot run,
  stop and explain unless the user explicitly authorizes proceeding despite that
  limitation. Do not weaken tests, install tools, start dev servers, or deploy
  as part of committing.

## 3. Group and name

Default to one commit for one coherent change. Split independent changes only;
keep a change with its tests and documentation. Use concise English Conventional
Commit subjects of at most 72 characters, with an optional scope:

```text
fix(git): detect deleted upstream branches
feat(ui): add local branch actions
docs(tooling): document the review workflow
```

Use `feat`, `fix`, `docs`, `refactor`, `chore`, `test`, `perf`, `build`, or `ci`.
Lowercase the description and omit a trailing period. Add a body only to capture
non-obvious context or a trade-off a future reader needs.

## 4. Stage and commit

Stage reviewed paths with `git add -- <paths>` only after checking that whole-file
staging will not pull in unrelated hunks or overwrite deliberate partial staging.
Inspect `git diff --cached --check` and the complete staged diff before committing.
Do not include unrelated pre-staged work or change someone else's staging intent.
If the index contains out-of-scope work that cannot be left untouched, ask first.

Commit normally and respect configured hooks and signing. For a multiline
message, use a quoted heredoc or separate `-m` arguments. If a hook fails, inspect
its output and status before retrying; fix only within authorized scope, recheck,
and restage the affected paths. Never bypass hooks or signing, amend without
permission, reset, discard changes, tag, or switch branches in this workflow.

Push only if explicitly requested. Verify the intended remote and branch first.
An explicit request to push to `main` authorizes `git push origin main` from
`main` after successful checks. If the current branch doesn't match the requested
target, or the destination is ambiguous, ask before proceeding. Do not push
other refs or force-push. If a push fails, report it without rewriting history.

## 5. Report

Inspect final `git status --short --branch` and the new commits with `git log`.
Report hashes and subjects, verification results, remaining or skipped work, and
whether anything was pushed (including the remote and branch if applicable).
