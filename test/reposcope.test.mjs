import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeWorkspace } from '../git.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const params = (query) => new URLSearchParams(query);

async function fixture(t) {
  const tmp = await mkdtemp(join(tmpdir(), 'reposcope-test-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = join(tmp, 'projects');
  await mkdir(root);
  return { tmp, root, workspace: await makeWorkspace(root) };
}

function identity(cwd) {
  for (const [key, value] of [['user.name', 'RepoScope Test'], ['user.email', 'reposcope@example.test'], ['commit.gpgsign', 'false']]) git(cwd, 'config', key, value);
}

const browse = (workspace, view = 'repo', query, repo = 'sample') => workspace.browse(repo, view, params(query));
async function action(workspace, action, extra = {}) {
  const current = await browse(workspace);
  return workspace.mutate({ repo: current.id, branch: current.branch, head: current.head, action, ...extra });
}

test('discards one file at a time without touching other changes or staging', async (t) => {
  const { root, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  identity(cwd);
  const changed = 'src/a[1].txt';
  await mkdir(join(cwd, 'src'));
  for (const path of [changed, 'src/a1.txt', 'deleted.txt', 'old.txt']) await writeFile(join(cwd, path), 'original\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-m', 'Initial commit');
  const head = git(cwd, 'rev-parse', 'HEAD');

  await writeFile(join(cwd, changed), 'staged\n');
  await writeFile(join(cwd, 'src/a1.txt'), 'keep staged\n');
  git(cwd, 'add', 'src');
  await writeFile(join(cwd, changed), 'unstaged too\n');
  await rm(join(cwd, 'deleted.txt'));
  git(cwd, 'mv', 'old.txt', 'new.txt');
  for (const path of ['untracked.txt', 'added.txt', 'intent.txt']) await writeFile(join(cwd, path), 'new\n');
  git(cwd, 'add', 'added.txt');
  git(cwd, 'add', '-N', 'intent.txt');

  await assert.rejects(() => action(workspace, 'discard', { path: changed, head: null }), /branch or commit changed/);
  await assert.rejects(() => action(workspace, 'discard', { path: '../outside' }), /no longer in the list/);
  for (const path of [changed, 'deleted.txt', 'new.txt', 'untracked.txt', 'added.txt', 'intent.txt']) await action(workspace, 'discard', { path });
  for (const path of [changed, 'deleted.txt', 'old.txt']) assert.equal(await readFile(join(cwd, path), 'utf8'), 'original\n');
  for (const path of ['new.txt', 'untracked.txt', 'added.txt', 'intent.txt']) await assert.rejects(readFile(join(cwd, path)), { code: 'ENOENT' });
  assert.equal(git(cwd, 'show', ':src/a1.txt'), 'keep staged');
  assert.equal(git(cwd, 'status', '--short'), 'M  src/a1.txt');
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), head);
});

test('discards additions before the first commit and refuses to discard directory replacements', async (t) => {
  const { root, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  identity(cwd);
  await writeFile(join(cwd, 'new.txt'), 'staged addition');
  git(cwd, 'add', 'new.txt');
  await action(workspace, 'discard', { path: 'new.txt' });
  assert.deepEqual((await browse(workspace)).files, []);
  await assert.rejects(readFile(join(cwd, 'new.txt')), { code: 'ENOENT' });

  await writeFile(join(cwd, 'item'), 'tracked file');
  git(cwd, 'add', 'item');
  git(cwd, 'commit', '-m', 'Track a file');
  await rm(join(cwd, 'item'));
  await mkdir(join(cwd, 'item'));
  await writeFile(join(cwd, 'item', 'keep.txt'), 'unrelated file');
  await assert.rejects(() => action(workspace, 'discard', { path: 'item' }), /affect another file or folder/);
  assert.equal(await readFile(join(cwd, 'item', 'keep.txt'), 'utf8'), 'unrelated file');
});

test('discovers and adds repositories only inside the workspace without overwriting folders', async (t) => {
  const { root, tmp, workspace } = await fixture(t);
  const sample = await workspace.add({ mode: 'init', name: 'sample' });
  assert.deepEqual(sample, { id: 'sample', name: 'sample' });
  assert.equal((await browse(workspace)).branch, 'main');
  await mkdir(join(root, 'plain'));
  await mkdir(join(root, 'sample', 'component'));
  git(root, 'init', '--initial-branch=main', 'plain/nested');
  git(tmp, 'init', '--initial-branch=main', 'outside');
  await symlink(join(tmp, 'outside'), join(root, 'linked'));
  assert.deepEqual((await workspace.repos()).repos, [sample]);
  assert.equal((await workspace.add({ mode: 'existing', path: 'plain/nested' })).id, 'plain/nested');
  assert.equal((await workspace.add({ mode: 'existing', path: 'sample/component' })).repository, false);
  await assert.rejects(() => workspace.add({ mode: 'existing', path: '../outside' }), /inside/);
  await assert.rejects(() => workspace.add({ mode: 'existing', path: 'linked' }), /does not follow symbolic links/);
  await assert.rejects(() => workspace.add({ mode: 'init', name: 'plain' }), /already exists/);
  await assert.rejects(() => workspace.add({ mode: 'clone', url: 'https://github.com/acme/sample.git' }), /already exists/);
  await assert.rejects(() => workspace.add({ mode: 'clone', url: 'file:///somewhere', name: 'invalid' }), /GitHub HTTPS or SSH/);
});

test('adds plain folders unchanged and initializes Git only when requested', async (t) => {
  const { root, workspace } = await fixture(t);
  const folder = join(root, 'plain');
  await mkdir(folder);
  await writeFile(join(folder, 'notes.txt'), 'existing work\n');
  assert.deepEqual(await workspace.add({ mode: 'existing', path: './plain' }), { id: 'plain', name: 'plain', repository: false });
  assert.deepEqual(await readdir(folder), ['notes.txt']);
  assert.deepEqual(await browse(workspace, 'repo', {}, 'plain'), { id: 'plain', name: 'plain', repository: false, canInitialize: true, files: [] });
  assert.deepEqual(await workspace.add({ mode: 'initialize', path: 'plain' }), { id: 'plain', name: 'plain', repository: true });
  assert.equal(await readFile(join(folder, 'notes.txt'), 'utf8'), 'existing work\n');
  const info = await browse(workspace, 'repo', {}, 'plain');
  assert.equal(info.branch, 'main');
  assert.equal(info.head, null);
  assert.equal(info.files[0].untracked, true);
  await assert.rejects(() => workspace.add({ mode: 'initialize', path: 'plain' }), /already has Git/);
  await mkdir(join(folder, 'nested'));
  assert.equal((await browse(workspace, 'repo', {}, 'plain/nested')).canInitialize, false);
  await assert.rejects(() => workspace.add({ mode: 'initialize', path: 'plain/nested' }), /inside a Git repository/);
});

test('browses project folders one level at a time without showing files, Git internals or links', async (t) => {
  const { root, tmp, workspace } = await fixture(t);
  await mkdir(join(root, 'group'));
  git(root, 'init', '--initial-branch=main', 'group/nested');
  await mkdir(join(root, 'group', 'nested', 'src'));
  await writeFile(join(root, 'group', 'notes.txt'), 'not a directory');
  await mkdir(join(tmp, 'outside'));
  await symlink(join(tmp, 'outside'), join(root, 'external'));
  await symlink(join(root, 'group', 'nested'), join(root, 'alias'));
  assert.deepEqual((await workspace.folders('')).folders, [{ name: 'group', path: 'group', repository: false }]);
  assert.deepEqual((await workspace.folders('group')).folders, [{ name: 'nested', path: 'group/nested', repository: true }]);
  assert.deepEqual((await workspace.folders('group/nested')).folders, [{ name: 'src', path: 'group/nested/src', repository: false }]);
  for (const path of ['../outside', join(tmp, 'outside'), 'group/nested/.git', 'external', 'alias']) {
    await assert.rejects(() => workspace.folders(path), { name: 'Error', status: path === 'external' || path === 'alias' ? 404 : 400 });
  }
});

test('lists and previews plain project files without following paths outside the project', async (t) => {
  const { root, workspace } = await fixture(t);
  const dir = join(root, 'plain');
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'src', '.git'));
  await writeFile(join(dir, 'src', 'index.html'), '<h1>Read as text</h1>\n');
  await writeFile(join(dir, 'binary.dat'), Buffer.from([0, 3, 5]));
  await writeFile(join(dir, 'large.txt'), 'a'.repeat(256 * 1024 - 1) + 'é!');
  await writeFile(join(root, 'outside.txt'), 'Outside the project');
  await symlink(join(root, 'outside.txt'), join(dir, 'link.txt'));
  await symlink(root, join(dir, 'link-dir'));
  const view = (kind, path = '') => browse(workspace, kind, { path }, 'plain');
  assert.deepEqual((await view('files')).entries.map(({ name, directory }) => [name, directory]), [['src', true], ['binary.dat', false], ['large.txt', false]]);
  assert.deepEqual((await view('files', 'src')).entries, [{ name: 'index.html', path: 'src/index.html', directory: false }]);
  const { text, truncated } = await view('file', 'src/index.html');
  assert.deepEqual({ text, truncated }, { text: '<h1>Read as text</h1>\n', truncated: false });
  assert.deepEqual(await view('file', 'binary.dat'), { binary: true });
  const large = await view('file', 'large.txt');
  assert.equal(large.truncated, true);
  assert.equal(large.text.length, 256 * 1024 - 1);
  for (const path of ['../outside.txt', join(root, 'outside.txt'), 'src/.git/config', 'link.txt', 'link-dir/outside.txt', 'src']) {
    await assert.rejects(() => view('file', path), /inside the project folder|unavailable/);
  }
});

test('lists and previews working-tree files regardless of Git tracking status', async (t) => {
  const { root, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const dir = join(root, 'sample');
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, '.gitignore'), 'ignored.txt\n');
  await writeFile(join(dir, 'ignored.txt'), 'ignored content\n');
  await writeFile(join(dir, 'notes.txt'), 'untracked content\n');
  await writeFile(join(dir, 'src', 'main.js'), 'staged content\n');
  git(dir, 'add', 'src/main.js');
  await writeFile(join(dir, 'src', 'main.js'), 'current content\n');
  await symlink(join(dir, 'notes.txt'), join(dir, 'link.txt'));

  assert.deepEqual((await browse(workspace, 'files')).entries.map(({ name }) => name), ['src', '.gitignore', 'ignored.txt', 'notes.txt']);
  assert.deepEqual((await browse(workspace, 'files', { path: 'src' })).entries, [{ name: 'main.js', path: 'src/main.js', directory: false }]);
  for (const [path, expected] of [['src/main.js', 'current content\n'], ['ignored.txt', 'ignored content\n']]) {
    const { text, truncated } = await browse(workspace, 'file', { path });
    assert.deepEqual({ text, truncated }, { text: expected, truncated: false });
  }
  assert.deepEqual(await browse(workspace, 'search', { q: 'CONTENT' }), {
    paths: ['src/main.js', 'ignored.txt', 'notes.txt'], incomplete: false,
  });
  assert.deepEqual(await browse(workspace, 'search', { q: 'staged content' }), { paths: [], incomplete: false });
  await assert.rejects(() => browse(workspace, 'file', { path: '.git/config' }), /inside the project folder/);
});

test('searches literal file contents recursively without inspecting links, binary files or Git metadata', async (t) => {
  const { root, workspace } = await fixture(t);
  const dir = join(root, 'plain');
  await mkdir(join(dir, 'sub', '.git'), { recursive: true });
  await writeFile(join(dir, 'sub', '.git', 'config'), '[word]+');
  await writeFile(join(dir, 'sub', 'literal.js'), 'hello [WORD]+ [word]+');
  await writeFile(join(dir, 'after-preview.txt'), 'a'.repeat(256 * 1024) + '[Word]+');
  await writeFile(join(dir, '[word]+.txt'), 'filename only');
  await writeFile(join(dir, 'binary'), Buffer.from('\0[word]+'));
  await writeFile(join(dir, 'invalid-utf8'), Buffer.concat([Buffer.from([255]), Buffer.from('[word]+')]));
  await writeFile(join(root, 'outside.txt'), '[word]+');
  await symlink(join(root, 'outside.txt'), join(dir, 'link.txt'));
  await symlink(root, join(dir, 'outside'));
  const search = (q) => browse(workspace, 'search', { q }, 'plain');
  assert.deepEqual(await search('[word]+'), { paths: ['sub/literal.js', 'after-preview.txt'], incomplete: false });
  assert.deepEqual(await search(''), { paths: [], incomplete: false });
  assert.deepEqual(await search('missing'), { paths: [], incomplete: false });
  await assert.rejects(() => search('x'.repeat(257)), { status: 400 });
  await assert.rejects(() => browse(workspace, 'search', { q: '[word]+' }, '../'), { status: 400 });
  await writeFile(join(dir, 'too-big.txt'), 'x'.repeat(5 * 1024 * 1024 + 1));
  assert.deepEqual(await search('missing'), { paths: [], incomplete: true });
});

test('renders diffs and history, commits selected files, and preserves unrelated staging', async (t) => {
  const { root, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  identity(cwd);
  const unusual = ':(literal) file\nname.txt';
  await writeFile(join(cwd, unusual), 'first line\n');
  await writeFile(join(cwd, 'keep.txt'), 'do not include\n');
  git(cwd, 'add', '--', 'keep.txt');
  assert.equal((await browse(workspace, 'history')).commits.length, 0);
  const original = await browse(workspace, 'diff', { path: unusual });
  assert.match(original.text, /\+first line/);
  await action(workspace, 'commit', { paths: [unusual], summary: 'First commit', description: 'Commit details.' });
  assert.deepEqual((await browse(workspace)).files.map(({ path, code }) => [path, code]), [['keep.txt', 'A.']]);
  await writeFile(join(cwd, unusual), 'second line\n');
  const diff = await browse(workspace, 'diff', { path: unusual });
  assert.match(diff.text, /-first line\n\+second line/);
  await action(workspace, 'commit', { paths: [unusual], summary: 'Second commit', description: '' });
  const { commits } = await browse(workspace, 'history');
  assert.deepEqual(commits.map(({ summary }) => summary), ['Second commit', 'First commit']);
  const first = await browse(workspace, 'commit', { commit: commits[1].id });
  assert.equal(first.body, 'Commit details.');
  assert.deepEqual(first.files, [{ code: 'A', path: unusual, from: undefined }]);
  assert.match((await browse(workspace, 'commit', { commit: first.id, path: unusual })).text, /\+first line/);
  git(cwd, '--literal-pathspecs', 'mv', '--', unusual, 'renamed.txt');
  const rename = (await browse(workspace)).files.find(({ path }) => path === 'renamed.txt');
  assert.equal(rename.from, unusual);
  await action(workspace, 'commit', { paths: [rename.path], summary: 'Rename file', description: '' });
  assert.equal((await browse(workspace, 'commit', { commit: (await browse(workspace)).head })).files[0].from, unusual);
  await action(workspace, 'branch', { name: 'feature/example' });
  assert.equal((await browse(workspace)).branch, 'feature/example');
  await action(workspace, 'switch', { name: 'main' });
  assert.equal((await browse(workspace)).branch, 'main');
});

test('publishes, pushes, fetches and fast-forward pulls without overwriting divergent history', async (t) => {
  const { root, tmp, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  const remote = join(tmp, 'origin.git');
  const peer = join(tmp, 'peer');
  identity(cwd);
  git(tmp, 'init', '--bare', '--initial-branch=main', remote);
  git(cwd, 'remote', 'add', 'origin', remote);
  await writeFile(join(cwd, 'one'), '1\n');
  await action(workspace, 'commit', { paths: ['one'], summary: 'One', description: '' });
  const history = async () => (await browse(workspace, 'history')).commits.map(({ summary, unpushed }) => [summary, unpushed]);
  assert.deepEqual(await history(), [['One', true]]);
  await action(workspace, 'publish');
  assert.equal((await browse(workspace)).upstream, 'origin/main');
  assert.deepEqual(await history(), [['One', false]]);
  await writeFile(join(cwd, 'two'), '2\n');
  await action(workspace, 'commit', { paths: ['two'], summary: 'Two', description: '' });
  assert.equal((await browse(workspace)).ahead, 1);
  assert.deepEqual(await history(), [['Two', true], ['One', false]]);
  await action(workspace, 'push');
  assert.deepEqual(await history(), [['Two', false], ['One', false]]);
  await action(workspace, 'branch', { name: 'local-feature' });
  git(cwd, 'commit', '--allow-empty', '-m', 'Feature work');
  assert.deepEqual(await history(), [['Feature work', true], ['Two', false], ['One', false]]);
  await action(workspace, 'switch', { name: 'main' });
  git(tmp, 'clone', remote, peer);
  identity(peer);
  git(peer, 'commit', '--allow-empty', '-m', 'Remote advance');
  git(peer, 'push');
  await action(workspace, 'fetch');
  assert.equal((await browse(workspace)).behind, 1);
  await action(workspace, 'pull');
  assert.equal((await browse(workspace)).behind, 0);
  git(peer, 'commit', '--allow-empty', '-m', 'Remote divergence');
  git(peer, 'push');
  git(cwd, 'commit', '--allow-empty', '-m', 'Local divergence');
  const before = (await browse(workspace)).head;
  await assert.rejects(() => action(workspace, 'pull'), /fast-forward/i);
  await assert.rejects(() => action(workspace, 'push'), /rejected/i);
  assert.equal((await browse(workspace)).head, before);
  assert.deepEqual((await history()).slice(0, 2), [['Local divergence', true], ['Remote advance', false]]);
});

test('prunes deleted upstreams, republishes or deletes their local branch', async (t) => {
  const { root, tmp, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  const remote = join(tmp, 'origin.git');
  identity(cwd);
  git(tmp, 'init', '--bare', '--initial-branch=main', remote);
  git(cwd, 'remote', 'add', 'origin', remote);
  await writeFile(join(cwd, 'one'), '1\n');
  await action(workspace, 'commit', { paths: ['one'], summary: 'One', description: '' });
  await action(workspace, 'publish');
  await action(workspace, 'branch', { name: 'obsolete' });
  git(cwd, 'commit', '--allow-empty', '-m', 'Local-only work');
  await action(workspace, 'publish');

  git(remote, 'update-ref', '-d', 'refs/heads/obsolete');
  await action(workspace, 'fetch');
  let info = await browse(workspace);
  assert.equal(info.upstreamGone, true);
  assert.equal(info.upstream, 'origin/obsolete');
  await action(workspace, 'publish');
  info = await browse(workspace);
  assert.equal(info.upstreamGone, false);
  assert.equal(git(remote, 'show-ref', '--verify', 'refs/heads/obsolete').split(' ')[0], git(cwd, 'rev-parse', 'HEAD'));

  git(remote, 'update-ref', '-d', 'refs/heads/obsolete');
  await action(workspace, 'fetch');
  assert.equal((await browse(workspace)).upstreamGone, true);
  await writeFile(join(cwd, 'uncommitted'), 'keep me');
  await assert.rejects(() => action(workspace, 'delete-branch'), /Commit or save your working-tree changes/);
  await rm(join(cwd, 'uncommitted'));
  const { head } = await browse(workspace);
  assert.match((await action(workspace, 'delete-branch')).message, /kept for recovery/);
  assert.equal(git(cwd, 'rev-parse', `refs/reposcope/deleted-branches/${head}`), head);
  info = await browse(workspace);
  assert.equal(info.branch, 'main');
  assert.equal(info.branches.includes('obsolete'), false);
});

test('prunes only missing tracking branches even with tag and custom refspecs', async (t) => {
  const { root, tmp, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  const remote = join(tmp, 'origin.git');
  identity(cwd);
  git(tmp, 'init', '--bare', '--initial-branch=main', remote);
  git(cwd, 'remote', 'add', 'origin', remote);
  git(cwd, 'commit', '--allow-empty', '-m', 'Initial commit');
  await action(workspace, 'publish');
  git(cwd, 'tag', 'local-only');
  git(remote, 'tag', 'remote-tag', 'main');
  git(cwd, 'update-ref', 'refs/remotes/origin/kept', 'HEAD');
  git(cwd, 'update-ref', 'refs/archive/kept', 'HEAD');
  git(cwd, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  for (const spec of ['refs/tags/*:refs/tags/*', 'refs/heads/*:refs/archive/*', '^refs/heads/kept']) {
    git(cwd, 'config', '--add', 'remote.origin.fetch', spec);
  }
  git(cwd, 'config', 'fetch.prune', 'true');
  git(cwd, 'config', 'fetch.pruneTags', 'true');
  await action(workspace, 'branch', { name: 'obsolete' });
  await action(workspace, 'publish');
  git(remote, 'update-ref', '-d', 'refs/heads/obsolete');

  await action(workspace, 'fetch');
  assert.equal((await browse(workspace)).upstreamGone, true);
  assert.equal(git(cwd, 'tag', '--list'), 'local-only\nremote-tag');
  assert.equal(git(cwd, 'rev-parse', 'refs/remotes/origin/kept'), git(cwd, 'rev-parse', 'HEAD'));
  assert.equal(git(cwd, 'rev-parse', 'refs/archive/kept'), git(cwd, 'rev-parse', 'HEAD'));
  assert.equal(git(cwd, 'symbolic-ref', 'refs/remotes/origin/HEAD'), 'refs/remotes/origin/main');
});

test('preserves local tags and restores a differently named upstream after a missing-ref error', async (t) => {
  const { root, tmp, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  const remote = join(tmp, 'origin.git');
  const feature = 'content/obsolete';
  const upstream = 'published/obsolete';
  const ref = `refs/heads/${upstream}`;
  const refspec = `+${ref}:refs/remotes/origin/${upstream}`;
  identity(cwd);
  git(tmp, 'init', '--bare', '--initial-branch=main', remote);
  git(cwd, 'remote', 'add', 'origin', remote);
  git(cwd, 'commit', '--allow-empty', '-m', 'Initial commit');
  await action(workspace, 'publish');
  await action(workspace, 'branch', { name: feature });
  git(cwd, 'commit', '--allow-empty', '-m', 'Feature work');
  const head = (await browse(workspace)).head;
  git(cwd, 'push', '--set-upstream', 'origin', `HEAD:${ref}`);
  git(cwd, 'tag', 'local-only');
  const tags = 'refs/tags/*:refs/tags/*';
  git(cwd, 'config', '--add', 'remote.origin.fetch', tags);
  git(cwd, 'config', 'fetch.prune', 'true');

  for (const operation of ['pull', 'fetch']) {
    if (operation === 'fetch') git(cwd, 'config', '--replace-all', 'remote.origin.fetch', refspec, '^\\+refs/heads/');
    git(remote, 'update-ref', '-d', ref);
    assert.equal((await browse(workspace)).upstreamGone, false);
    assert.match((await action(workspace, operation)).message, /Upstream branch is gone/);
    const info = await browse(workspace);
    assert.equal(info.upstreamGone, true);
    assert.equal(info.branch, feature);
    assert.equal(info.head, head);
    assert.equal(git(cwd, 'tag', '--list'), 'local-only');
    await action(workspace, 'publish');
    const restored = await browse(workspace);
    assert.equal(restored.upstreamGone, false);
    assert.equal(restored.upstream, `origin/${upstream}`);
    assert.equal(git(remote, 'rev-parse', ref), head);
    assert.equal(git(remote, 'for-each-ref', '--format=%(refname)', `refs/heads/${feature}`), '');
  }

  assert.deepEqual(git(cwd, 'config', '--get-all', 'remote.origin.fetch').split('\n'), [refspec, tags]);
  await action(workspace, 'delete-branch');
  assert.deepEqual((await browse(workspace)).branches, ['main']);
});

test('deletes a merged local branch without fetching its deleted upstream', async (t) => {
  const { root, tmp, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  const remote = join(tmp, 'origin.git');
  identity(cwd);
  git(tmp, 'init', '--bare', '--initial-branch=main', remote);
  git(cwd, 'remote', 'add', 'origin', remote);
  git(cwd, 'commit', '--allow-empty', '-m', 'Initial commit');
  await action(workspace, 'publish');
  await action(workspace, 'branch', { name: 'obsolete' });
  await action(workspace, 'publish');
  git(remote, 'update-ref', '-d', 'refs/heads/obsolete');
  assert.equal((await browse(workspace)).upstreamGone, false);

  await action(workspace, 'delete-branch');
  const after = await browse(workspace);
  assert.equal(after.branch, 'main');
  assert.deepEqual(after.branches, ['main']);
  assert.equal(git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/'), 'refs/heads/main');
});

test('deletes a local branch even when no upstream or remote is configured', async (t) => {
  const { root, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  identity(cwd);
  git(cwd, 'commit', '--allow-empty', '-m', 'Initial commit');
  await action(workspace, 'branch', { name: 'local-only' });
  const info = await browse(workspace);
  assert.equal(info.remote, '');
  assert.equal(info.ref, '');
  await action(workspace, 'delete-branch');
  const after = await browse(workspace);
  assert.equal(after.branch, 'main');
  assert.deepEqual(after.branches, ['main']);
});

test('switches to main, master, then develop on deletion and leaves other branches alone', async (t) => {
  const { root, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  identity(cwd);
  git(cwd, 'commit', '--allow-empty', '-m', 'Initial commit');
  for (const name of ['keep', 'develop', 'master']) git(cwd, 'branch', name);
  await action(workspace, 'branch', { name: 'feature' });

  for (const next of ['main', 'master', 'develop']) {
    const before = await browse(workspace);
    assert.equal(before.deleteTarget, next);
    await action(workspace, 'delete-branch');
    const after = await browse(workspace);
    assert.equal(after.branch, next);
    assert.ok(!after.branches.includes(before.branch));
  }
  assert.equal((await browse(workspace)).deleteTarget, '');
  await assert.rejects(() => action(workspace, 'delete-branch'), /No available local main, master, or develop/);
  assert.deepEqual((await browse(workspace)).branches, ['develop', 'keep']);
});

test('skips deletion targets that are in use in another worktree', async (t) => {
  const { root, tmp, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  const linked = join(tmp, 'linked');
  identity(cwd);
  git(cwd, 'commit', '--allow-empty', '-m', 'Initial commit');
  git(cwd, 'branch', 'master');
  await action(workspace, 'branch', { name: 'feature' });
  git(cwd, 'worktree', 'add', linked, 'main');

  assert.equal((await browse(workspace)).deleteTarget, 'master');
  await action(workspace, 'delete-branch');
  const after = await browse(workspace);
  assert.equal(after.branch, 'master');
  assert.deepEqual(after.branches, ['main', 'master']);
  assert.equal(after.deleteTarget, '');
  await assert.rejects(() => action(workspace, 'delete-branch'), /No available local main, master, or develop/);
  assert.equal(git(linked, 'branch', '--show-current'), 'main');
  assert.equal((await browse(workspace)).branch, 'master');
});

async function startServer(t, root, { cwd, args = [], home } = {}) {
  const env = { ...process.env, PORT: '0' };
  if (home) env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = home;
  delete env.REPOSCOPE_PROJECTS_DIR;
  if (root) env.REPOSCOPE_PROJECTS_DIR = root;
  const server = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const child = spawn(process.execPath, [server, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  });
  return new Promise((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = /http:\/\/[\d.]+:\d+/.exec(output);
      if (match) resolve(match[0]);
    });
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`Server exited: ${code}`)));
  });
}

test('previews working and committed images, preserving SVG source and deletion history', async (t) => {
  const { root, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  identity(cwd);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>\n';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRuwAAAAASUVORK5CYII=', 'base64');
  await writeFile(join(cwd, 'logo.SVG'), svg);
  await writeFile(join(cwd, 'pixel.png'), png);
  await symlink('pixel.png', join(cwd, 'link.png'));
  const image = (view, path, commit) => browse(workspace, 'image', { view, path, ...(commit ? { commit } : {}) });
  assert.deepEqual(await image('changes', 'pixel.png'), { type: 'image/png', base64: png.toString('base64') });
  assert.equal((await image('files', 'logo.SVG')).version, (await browse(workspace, 'file', { path: 'logo.SVG' })).version);
  await assert.rejects(() => image('files', 'link.png'), { status: 404 });
  await assert.rejects(() => image('files', '../pixel.png'), { status: 400 });
  await assert.rejects(() => image('files', 'file.html'), { status: 415 });
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-m', 'Add artwork');
  const added = git(cwd, 'rev-parse', 'HEAD');
  await writeFile(join(cwd, 'logo.SVG'), svg.replace('width="10"', 'width="30"'));
  assert.equal((await image('changes', 'logo.SVG')).text.includes('width="30"'), true);
  assert.deepEqual(await image('history', 'logo.SVG', added), { type: 'image/svg+xml', base64: Buffer.from(svg).toString('base64'), text: svg, truncated: false });
  assert.equal((await image('history', 'pixel.png', added)).base64, png.toString('base64'));
  await assert.rejects(() => image('history', 'link.png', added), { status: 404 });
  git(cwd, 'rm', 'pixel.png');
  assert.equal((await image('changes', 'pixel.png')).label, 'Before deletion');
  git(cwd, 'commit', '-m', 'Delete pixel');
  const deleted = await image('history', 'pixel.png', git(cwd, 'rev-parse', 'HEAD'));
  assert.equal(deleted.label, 'Before deletion');
  assert.equal(deleted.base64, png.toString('base64'));
});

test('streams working and committed audio with byte ranges for seeking', async (t) => {
  const { root, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const cwd = join(root, 'sample');
  identity(cwd);
  const name = 'track.MP3';
  const committed = Buffer.from([1, 2, 3, 4, 5, 6]);
  const working = Buffer.from([7, 8, 9, 10, 11, 12, 13]);
  await writeFile(join(cwd, name), committed);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-m', 'Add audio');
  const commit = git(cwd, 'rev-parse', 'HEAD');
  await writeFile(join(cwd, name), working);
  await symlink(name, join(cwd, 'link.mp3'));
  const origin = await startServer(t, root);
  const audio = (view, options, path = name) => fetch(`${origin}/api/audio?${params({ repo: 'sample', view, path, commit })}`, options);
  const bytes = async (res) => Buffer.from(await res.arrayBuffer());

  const full = await audio('files');
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'audio/mpeg');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(await bytes(full), working);
  const slice = await audio('changes', { headers: { Range: 'bytes=2-4' } });
  assert.equal(slice.status, 206);
  assert.equal(slice.headers.get('content-range'), 'bytes 2-4/7');
  assert.deepEqual(await bytes(slice), working.subarray(2, 5));
  const history = await audio('history', { headers: { Range: 'bytes=-2' } });
  assert.equal(history.status, 206);
  assert.equal(history.headers.get('content-range'), 'bytes 4-5/6');
  assert.deepEqual(await bytes(history), committed.subarray(4));
  assert.deepEqual(await bytes(await audio('history')), committed);
  const head = await audio('files', { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), '7');
  assert.equal((await bytes(head)).length, 0);
  const outOfBounds = await audio('files', { headers: { Range: 'bytes=10-' } });
  assert.equal(outOfBounds.status, 416);
  assert.equal(outOfBounds.headers.get('content-range'), 'bytes */7');
  assert.equal((await audio('files', {}, 'link.mp3')).status, 404);
  assert.equal((await audio('files', {}, '../track.mp3')).status, 400);
  assert.equal((await audio('files', {}, 'notes.txt')).status, 415);
});

test('serves the UI and requires the expected host and origin for browser mutations', async (t) => {
  const { root } = await fixture(t);
  const origin = await startServer(t, root);
  assert.equal(new URL(origin).hostname, '127.0.0.1');
  const response = await fetch(origin);
  assert.match(await response.text(), /Current repository/);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await fetch(`${origin}/app.js`)).status, 200);
  assert.equal((await fetch(`${origin}/highlight.js`)).status, 200);
  assert.equal((await fetch(`${origin}/vendor/prism.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
  const create = (originHeader) => fetch(`${origin}/api/repos`, { method: 'POST', headers: { Origin: originHeader, 'Content-Type': 'application/json', 'X-RepoScope': '1' }, body: JSON.stringify({ mode: 'init', name: 'my-app' }) });
  assert.equal((await create('http://localhost:9000')).status, 403);
  assert.equal((await create(origin)).status, 200);
  assert.deepEqual((await (await fetch(`${origin}/api/repos`)).json()).repos, [{ id: 'my-app', name: 'my-app' }]);
  assert.deepEqual((await (await fetch(`${origin}/api/folders?path=.`)).json()).folders, [{ name: 'my-app', path: 'my-app', repository: true }]);
  await writeFile(join(root, 'my-app', 'notes.txt'), 'a+b & c');
  const search = await fetch(`${origin}/api/search?${params({ repo: 'my-app', q: 'A+B & C' })}`);
  assert.equal(search.status, 200);
  assert.deepEqual(await search.json(), { paths: ['notes.txt'], incomplete: false });
});

test('saves project text without staging it or overwriting newer content', async (t) => {
  const { root, workspace } = await fixture(t);
  await workspace.add({ mode: 'init', name: 'sample' });
  const dir = join(root, 'sample');
  const path = 'notes.txt';
  await writeFile(join(dir, path), 'original content\n');
  git(dir, 'add', path);
  const origin = await startServer(t, root);
  const url = `${origin}/api/file`;
  const { version } = await (await fetch(`${url}?repo=sample&path=${path}`)).json();
  const save = (extra = {}, source = origin) => fetch(url, {
    method: 'POST', headers: { Origin: source, 'Content-Type': 'application/json', 'X-RepoScope': '1' },
    body: JSON.stringify({ repo: 'sample', path, text: 'é\n', version, ...extra }),
  });
  assert.equal((await save({}, 'http://localhost:9000')).status, 403);
  const saved = await save();
  assert.equal(saved.status, 200);
  const updated = await saved.json();
  assert.equal(await readFile(join(dir, path), 'utf8'), 'é\n');
  assert.equal(git(dir, 'show', `:${path}`), 'original content');
  assert.equal((await save({ text: '' })).status, 409);
  assert.notEqual(updated.version, version);
  assert.equal((await save({ text: '', version: updated.version })).status, 200);
  assert.equal(await readFile(join(dir, path), 'utf8'), '');
});

test('does not save binary, oversized, linked, or out-of-project files', async (t) => {
  const { root, workspace } = await fixture(t);
  const repo = 'plain';
  const dir = join(root, repo);
  await mkdir(join(dir, '.git'), { recursive: true });
  await writeFile(join(dir, 'text.txt'), 'original');
  await writeFile(join(dir, 'large.txt'), 'x'.repeat(256 * 1024 + 1));
  await writeFile(join(dir, 'binary'), Buffer.from([0]));
  await writeFile(join(root, 'outside.txt'), 'original');
  await writeFile(join(dir, '.git', 'config'), 'original');
  await symlink(join(root, 'outside.txt'), join(dir, 'symlink.txt'));
  await link(join(root, 'outside.txt'), join(dir, 'hardlink.txt'));
  const { version } = await browse(workspace, 'file', { path: 'text.txt' }, repo);
  for (const path of ['large.txt', 'binary', 'hardlink.txt']) {
    assert.equal((await browse(workspace, 'file', { path }, repo)).version, undefined);
  }
  for (const path of ['large.txt', 'binary', 'hardlink.txt', 'symlink.txt', '../outside.txt', '.git/config', 'missing.txt']) {
    await assert.rejects(() => workspace.saveFile({ repo, path, text: 'edited', version }), (error) => [400, 404, 409].includes(error.status));
  }
  await assert.rejects(() => workspace.saveFile({ repo, path: 'text.txt', text: 'é'.repeat(131_073), version }), { status: 413 });
  assert.equal(await readFile(join(root, 'outside.txt'), 'utf8'), 'original');
  await workspace.saveFile({ repo, path: 'text.txt', text: 'edited', version });
  assert.equal(await readFile(join(dir, 'text.txt'), 'utf8'), 'edited');
});

test('starts on loopback with the home directory as the default local project root', async (t) => {
  const { root, tmp } = await fixture(t);
  const wanted = join(tmp, 'wanted');
  await mkdir(wanted);
  git(wanted, 'init', '--initial-branch=main');
  const origin = await startServer(t, null, { cwd: root, home: tmp });
  assert.equal(new URL(origin).hostname, '127.0.0.1');
  const data = await (await fetch(`${origin}/api/repos`)).json();
  assert.equal(data.root, await realpath(tmp));
  assert.deepEqual(data.repos, [{ id: 'wanted', name: 'wanted' }]);
});

test('local folder picker starts at home and can add folders outside the projects directory', async (t) => {
  const { root, tmp } = await fixture(t);
  const outside = join(await realpath(tmp), 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'notes.txt'), 'outside project');
  const origin = await startServer(t, root, { home: tmp });
  const folderURL = (path) => `${origin}/api/folders?${params({ path })}`;
  const home = await (await fetch(folderURL(''))).json();
  assert.equal(home.current.path, await realpath(tmp));
  assert.equal(home.root, await realpath(root));
  assert.deepEqual(home.folders.find(({ name }) => name === 'outside'), { name: 'outside', path: outside, repository: false });
  const projects = await (await fetch(folderURL('.'))).json();
  assert.equal(projects.parent, home.current.path);
  const response = await fetch(`${origin}/api/repos`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-RepoScope': '1' },
    body: JSON.stringify({ mode: 'existing', path: outside }),
  });
  assert.equal(response.status, 200);
  const { id } = await response.json();
  assert.equal(id, outside);
  const file = await (await fetch(`${origin}/api/file?${params({ repo: id, path: 'notes.txt' })}`)).json();
  assert.equal(file.text, 'outside project');
  assert.equal((await fetch(folderURL(projects.parent), { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
});

test('--host accepts the machine’s network addresses without accepting arbitrary hostnames', async (t) => {
  const { root, tmp } = await fixture(t);
  const origin = await startServer(t, null, { args: ['--host'], home: tmp });
  assert.equal((await fetch(origin)).status, 200);
  const folders = await (await fetch(`${origin}/api/folders`)).json();
  assert.equal(folders.root, await realpath(tmp));
  assert.deepEqual(folders.folders, [{ name: 'projects', path: 'projects', repository: false }]);
  assert.equal((await fetch(`${origin}/api/folders?${params({ path: tmp })}`)).status, 400);
  assert.equal((await fetch(`${origin}/api/repo?${params({ repo: tmp })}`)).status, 400);
  const address = Object.values(networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal)?.address;
  if (address) {
    const network = `http://${address}:${new URL(origin).port}`;
    assert.equal((await fetch(network)).status, 200);
    const result = await fetch(`${network}/api/repos`, { method: 'POST', headers: { Origin: network, 'Content-Type': 'application/json', 'X-RepoScope': '1' }, body: JSON.stringify({ mode: 'init', name: 'network-test' }) });
    assert.equal(result.status, 200);
  }
  const status = await new Promise((resolve, reject) => {
    get(origin, { headers: { Host: 'untrusted.example' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(status, 403);
});

test('--projects-dir takes precedence over the environment and resolves relative to the working directory', async (t) => {
  const { root, tmp } = await fixture(t);
  const origin = await startServer(t, tmp, { cwd: tmp, args: ['--projects-dir', 'projects'] });
  assert.equal((await (await fetch(`${origin}/api/repos`)).json()).root, await realpath(root));
});
