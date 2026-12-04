<h1 align="center">RepoScope</h1>

<p align="center"><strong>Your local Git workspace, in a browser.</strong></p>

<p align="center">
  Review diffs, trace changes through commit history, and make quick edits in the same window.<br>
  Uses the Git you already have. No npm dependencies, database, or build step.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#workspace-tour">Workspace tour</a> ·
  <a href="#remote-access">Remote access</a> ·
  <a href="#development">Development</a>
</p>

[![Changes view in Chamber Dark showing a before-and-after JavaScript diff beside the commit form](docs/screenshots/working-tree-diff.png)](docs/screenshots/working-tree-diff.png?raw=true)

*Click any screenshot to open the full-resolution image.*

## Quick start

**Requirements:** Node.js 20+ and Git 2.34+. There’s nothing to install with npm.

```sh
git clone https://github.com/PDerid/repo-scope.git
cd repo-scope
npm start
```

Open **[http://127.0.0.1:5175](http://127.0.0.1:5175)**. In local mode, RepoScope starts from your home directory; repositories directly inside it show up automatically. Use **Add repository** to open a folder anywhere on the machine, clone from GitHub, or create a local repository.

| Setting | What it does |
| --- | --- |
| `--projects-dir` | Sets the directory for automatic discovery, cloning, and repository creation. If omitted, RepoScope uses `REPOSCOPE_PROJECTS_DIR` or your home directory. |
| `PORT` | Changes the HTTP port from the default `5175`. |
| `--host` | Enables access from other devices. Read [Remote access](#remote-access) before using it. |

## Workspace tour

### 01 · Review and commit changes

Open **Changes** to inspect what’s different in your working tree. Switch between aligned **Side by side** and **Unified** diffs, then check the files you want to commit.

> A commit includes the **whole working copy of each selected file**, even if it was partially staged. Unselected staged files stay staged. If a commit fails, selected new files may remain marked as intent-to-add.

### 02 · Trace a change through history

**History** shows the last 100 commits on the current branch. Select a commit to read its message, see which files it touched, and inspect each diff. A dot marks commits that aren’t on any known remote branch; fetch to update that information.

[![History in Midnight Blue showing the commit list, commit details, and a selected file’s diff](docs/screenshots/commit-history.png)](docs/screenshots/commit-history.png?raw=true)

### 03 · Search, edit, and preview files

**File tree** includes untracked and ignored files. Search for text across the project, open a result, and press **Cmd+S** or **Ctrl+S** to save an edit without staging or committing it. Preview images, see highlighted SVG source next to the rendered image, or play and seek through supported audio. Media previews also work in **Changes** and **History**.

[![File tree in Paper Light showing the source and rendered preview of a mountain illustration](docs/screenshots/svg-preview.png)](docs/screenshots/svg-preview.png?raw=true)

<details>
<summary>File limits and supported formats</summary>

- UTF-8 text files up to 256 KiB are editable; larger text files are preview-only.
- Content search matches literal text regardless of case, skips files larger than 5 MiB, and returns at most 200 matches. Symlinks and `.git` entries are excluded. Other binary files aren’t previewed or searched.
- Image previews support files up to 8 MiB. Audio recognizes MP3, WAV, Ogg, Opus, FLAC, M4A, AAC, and WebM; playback depends on browser codec support.

</details>

### Branches, folders, and layout

- **Branches and remotes:** Click the branch name to switch branches, or use the **Branch actions** arrow to create or delete a local branch. Deletion requires a clean working tree and switches to the first available other local branch in this order: `main`, `master`, `develop`. Branches checked out in another worktree are skipped. Deleting a local branch does not change the remote. If the destination is missing commits, the deleted branch’s tip is kept under `refs/reposcope/deleted-branches/` for recovery. Fetch prunes deleted remote-tracking branches without removing local tags. Pull (fast-forward only), push, or publish to an existing remote. Publishing a branch whose upstream was deleted restores the original upstream name. Create remote repositories and resolve conflicts outside RepoScope. Use **Refresh** after making changes outside the app.
- **Plain folders:** Open a folder without Git to browse and edit files without changing how it’s tracked. Choose **Initialize Git** if you want to start tracking it. Hiding an entry affects only your browser’s project list. The local folder picker starts in the server account’s home directory; use **Up** or enter an absolute path to go elsewhere. The picker doesn’t show files or follow symlinks.
- **Make it yours:** Choose from six themes. Drag a divider or focus it and use the arrow keys to resize panes; double-click to reset. Your browser remembers the theme, pane widths, and diff layout.

## Remote access

RepoScope listens only on `127.0.0.1` by default and **has no login**. For a server you control, keep the default listener and run this on **your computer**, replacing `user@example.com` with your SSH destination:

```sh
ssh -N -L 127.0.0.1:5175:127.0.0.1:5175 user@example.com
```

Leave the tunnel open and visit **[http://127.0.0.1:5175](http://127.0.0.1:5175)**.

For a trusted LAN, `npm start -- --host --projects-dir "$HOME"` listens on all IPv4 interfaces and confines the folder picker to the selected directory. Without `--projects-dir`, this exposes your home directory to anyone who can reach the port. RepoScope has no login: restrict access with a firewall, use a narrower directory when possible, and **never expose it to the public internet or through a public proxy, and don’t run it as root**.

RepoScope uses the Git identity, SSH keys, and credential helpers of its server account. Configure identity and private-repository access first; the GUI doesn’t prompt for credentials. App-run Git commands disable hooks. Only open repositories and use Git configurations and remotes you trust.

## Development

```sh
npm run dev   # Restart the server when source files change
npm test      # Run tests using disposable local repositories
```

The screenshots show a disposable demo repository captured in Chromium with Playwright, using Chamber Dark, Midnight Blue, and Paper Light.

## License

[MIT](LICENSE)
