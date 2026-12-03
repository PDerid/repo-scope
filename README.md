# RepoScope

A small browser-based Git workspace for repositories on your computer or a server you control. It uses the machine’s Git installation and has no npm dependencies or database.

## Run it

Requirements: Node.js 20+ and Git 2.34+. From the app’s checkout, point it at an existing directory that contains your repositories:

```sh
npm start -- --projects-dir "/path/to/repositories"
```

Open `http://127.0.0.1:5175`. You can also set `REPOSCOPE_PROJECTS_DIR` instead of passing `--projects-dir`. If neither is set, the app uses the current working directory. Set `PORT` to change the server port, or use `npm run dev` for watch mode.

In local mode (without `--host`), the folder picker opens in the home directory of the account running RepoScope. Use **Up** or enter an absolute path to browse elsewhere. The configured projects directory is still used for automatic discovery, cloning, and creating repositories. With `--host`, the picker starts in the configured projects directory and stays within it.

RepoScope listens only on `127.0.0.1` by default. To open it from another device on a trusted network, run `npm run dev -- --host` and open one of the network URLs printed at startup. This opts in to listening on all IPv4 interfaces. RepoScope has no login page, so anyone who can reach the port can access the workspace. Restrict access with a firewall and never expose it to the public internet.

For remote access without opening a network listener, start RepoScope without `--host`, then run this **on your computer**, replacing `user@example.com` with your SSH destination:

```sh
ssh -N -L 127.0.0.1:5175:127.0.0.1:5175 user@example.com
```

Leave the tunnel open and visit `http://127.0.0.1:5175` in your browser.

Do not expose RepoScope through a public proxy or run it as root.

## Use it

- Use **Theme** in the top bar to switch between **Chamber Dark** (the default), **Midnight Blue**, **Ember**, **Graphite**, **Paper Light**, and **Classic Purple**. Your browser remembers the choice.
- Select an image in **Changes**, **History**, or **File tree** to preview it (up to 8 MiB). SVGs show source on the left and the rendered image on the right. In **Changes** and **History**, use **Show diff** to switch back to the Git diff.
- Select an audio file in **Changes**, **History**, or **File tree** to play or seek without downloading it first. MP3, WAV, Ogg, Opus, FLAC, M4A, AAC, and WebM audio are recognized; codec support depends on your browser.
- Git repositories directly inside the configured projects directory are discovered automatically. In **Add repository → Add an existing folder or repository**, browse and select a folder, with or without Git. Plain folders are saved in your browser’s project list without changing their files. Use **Initialize Git** from an added folder if you want to start tracking changes. The picker doesn’t show files or follow symbolic links. You can also clone from GitHub or create a local repository. Hiding an entry affects only your browser’s list, not its files.
- **File tree** (called **Files** for folders without Git) shows the current project’s files, including untracked and ignored files. Open a UTF-8 text file up to 256 KiB to edit it directly in the main pane. Press **Cmd+S** or **Ctrl+S** to save without staging or committing; a green **Saved** label appears in the header. Larger text files are preview-only. Type into **Search file contents** to find files containing a literal string, regardless of case. Click a result to open it, or clear the search to return to the tree. Search skips files larger than 5 MiB and shows at most 200 matches. Binary files are neither previewed nor searched; symbolic links and `.git` entries are excluded.
- In **Changes**, select a file to preview its diff. Check the files to commit and enter a summary. RepoScope commits the whole current working copy of each selected file, even if it was partially staged. Unselected staged files stay staged. If a commit fails, selected new files may be left marked as intent-to-add.
- **History** shows the last 100 commits for the current branch. A dot marks commits that aren’t on any known remote branch. Fetch to update what RepoScope knows about remote branches. Select a commit and a changed file to see its diff alongside the file list.
- **Side by side** shows the old and new code in aligned columns. Switch to **Unified** above the diff to see a single column. Both views work in **Changes** and **History**, and your browser remembers the last layout.
- Drag the dividers to resize the sidebar, History file list, or Before/After columns. You can also focus a divider and use the arrow keys. Widths are remembered; double-click a divider to reset it.
- The branch menu creates and switches local branches. The remote menu fetches, pulls (fast-forward only), pushes, or publishes a branch to an existing remote. Creating a remote repository on GitHub and resolving conflicts must be done outside RepoScope.
- Use **Refresh** after making changes outside the app. RepoScope never force-pushes or discards uncommitted changes for you.

RepoScope uses the Git identity, SSH keys, and credential helpers of the account running it. Configure identity and private-repository access first; the GUI does not prompt for credentials. Git hooks are disabled for app commands. Only open repositories and use Git configurations/remotes you trust.

Run the integration tests with `npm test`. They use disposable local repositories and don’t require a GitHub account.
