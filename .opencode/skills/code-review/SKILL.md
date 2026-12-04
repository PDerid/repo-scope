---
name: code-review
description: Review RepoScope changes with evidence, recommend fixes and regression checks in Dutch, and ask before applying fixes. Invoke with /code-review.
disable-model-invocation: true
---

# RepoScope code review

Write a Dutch report. Review is read-only: do not edit files, stage, or commit.
Fixing findings is a separate step that requires explicit approval after the
user sees the report. Paths below are relative to the repository root.

## Scope

Start with `git status --porcelain` and the diff's changed paths. Review
`git diff HEAD` for non-sensitive paths and inspect untracked source files.
Inspect staged and unstaged changes together. If the user supplies files, a
branch, or a commit range, review that scope instead. If nothing changed, say so
and stop. Exclude known secret paths before reading a diff, and do not include
credentials in a report.

## RepoScope structure

- `server.mjs` serves the UI and handles HTTP/API requests, including loopback
  defaults, `--host`, and request validation. There is no login.
- `git.mjs` implements workspace discovery, filesystem access, and Git operations.
- `public/` is the browser UI: vanilla JavaScript modules, HTML, and CSS. Trace
  changes across the UI, API handler, and Git layer where they share a contract.
- `test/` uses Node's built-in test runner. `test/reposcope.test.mjs` uses disposable
  Git repositories and exercises Git and HTTP behavior; the other suites cover
  diff presentation and highlighting. `README.md` documents behavior and limits.
- RepoScope requires Node.js 20+ and Git 2.34+. It has no install or build step.
  Follow applicable repository instructions if present.

## Stance and workflow

1. State the intended change in one sentence and test the implementation against
   it. Inspect callers and enough surrounding code to understand each finding.
2. Lead with concrete bugs: identify the reachable state, expected and actual
   behavior, and who is affected. Distinguish observed failures from findings
   confirmed by code. Label unconfirmed concerns `RISK` and name the evidence
   that would confirm them. Cite an existing repo rule for `CONVENTION` findings.
3. Check `package.json` before running checks. Use `npm test` for the whole suite,
   `node --test test/<suite>.test.mjs` for a focused run, `node --check <file>`
   for changed JavaScript, and `git diff --check` plus `git diff --cached --check`
   for whitespace. Preserve full diagnostics and exit codes. Do not install
   dependencies, assume lint/build scripts exist, or test mutations on real repos.
4. Separate introduced failures from baseline failures when possible. Report
   checks not run and why. Before reporting a finding, look for guards,
   fallbacks, and tests that might disprove it. Report pre-existing problems only
   when the change exposes or worsens them, or the user included them in scope.
5. Recommend the smallest correct fix for each actionable finding. Explain what
   it preserves and give a focused regression check with the expected result.
   For an unconfirmed risk, recommend a diagnostic check first. Group findings
   with one cause, but do not omit distinct blockers. No filler.

## Checklist — only what the diff touches

- **Git state and data:** detached or unborn HEAD, missing upstreams, divergent
  branches, linked worktrees, staged versus unstaged changes, local-only commits,
  and what happens if a multi-step operation fails partway through.
- **Filesystem and HTTP boundaries:** project scope, paths and symlinks, saving
  files with stale versions, safe arguments to Git, request validation, and
  keeping local-only access distinct from unauthenticated `--host` mode. Report
  security issues defensively with impact and safe regression checks.
- **Browser and API:** response shapes and status codes, stale fetch responses or
  selection, errors and recovery, keyboard/pointer behavior, focus, and narrow
  layouts. Check safe rendering of repository content, including filenames and
  media previews, where relevant.
- **Tests and docs:** assert observable results with disposable fixtures, cover
  the boundary or regression, and check that user-facing behavior agrees with
  the README. Avoid inventing rules or recommending stylistic rewrites.

## Verdict and report

Write in Dutch; keep code, paths, identifiers, category words, and verdicts
unchanged. Use exactly one verdict:

- `BLOKKEREND`: at least one BUG or a RISK with serious consequences
- `AANDACHT NODIG`: RISK, CONVENTION, or TESTS findings that should be addressed
- `GEEN BLOKKERENDE BEVINDINGEN`: nothing that must be fixed

Categories: BUG, RISK, CONVENTION, TESTS, NOTE. NOTE blocks nothing. Put the
verdict alone on the first line below `Oordeel`. Omit finding entries if none.

```text
# Code review — <onderdeel/onderdelen> — <werkkopie of opgegeven bereik> — <N> bestanden

## Oordeel
<één van de drie verdicts>

Twee of drie zinnen over de bedoelde wijziging en het resultaat van de review.

## Bevindingen
### R1 — [CATEGORIE] Korte titel
- **Waar:** path/to/file.mjs:line
- **Geval en impact:** invoer/toestand → verwacht vs. werkelijk; wie het raakt
- **Aanbevolen oplossing:** waar en wat wijzigen, waarom, en wat behouden moet blijven
- **Verificatie:** gerichte regressietest of controle met het verwachte resultaat
- **Zekerheid:** bevestigd met test | bevestigd via code | onbevestigd (ontbrekend bewijs)

## Uitgevoerd
Commando's met resultaten, of niet uitgevoerd met reden; vermeld beperkingen.
```

## Ask before implementing

1. Show the Dutch report first. If it contains actionable findings and the user
   did not ask for review only, ask “Welke bevindingen mag ik oplossen?” via the
   interactive question tool if available, otherwise in chat. Refer to exact IDs
   such as **Fix R1 en R2 (aanbevolen)** and offer **Alleen het rapport**. Do not
   infer permission from `/code-review`, silence, or an ambiguous answer.
2. With explicit approval, recheck the diff, fix only approved findings, and run
   focused checks. Report what changed, what passed, and what remains open. Ask
   again if new evidence changes the scope. Respect agent and tool permissions;
   approval to fix is not approval to stage, commit, push, or deploy.
