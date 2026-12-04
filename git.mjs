import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rmdir, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { audioType, imageType, svgType } from './public/image.js';

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|QUARANTINE_PATH|CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)|PATHSPEC_FROM_FILE|GLOB_PATHSPECS|NOGLOB_PATHSPECS|ICASE_PATHSPECS))$/.test(key)));
Object.assign(gitEnv, { LC_ALL: 'C.UTF-8', GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0' });

const gitArgs = ['--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'color.ui=false'];

function git(cwd, args, { ok = [0], timeout = 20_000, encoding = 'utf8', input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...gitArgs, ...args], {
      cwd, env: gitEnv, timeout, encoding, maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (!error || ok.includes(error.code)) return resolve(stdout);
      if (error.code === 'ENOENT') return reject(new InputError('Git is not installed or is not on PATH.', 503));
      if (error.killed) return reject(new InputError('Git timed out. Check the server’s remote connection or credentials.', 504));
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new InputError('Git output is too large to display.', 413));
      reject(new InputError((stderr.toString().trim() || (typeof stdout === 'string' && stdout.trim()) || 'The Git command failed.').slice(0, 4000), 409));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function* streamBlob(cwd, blob, start, end, signal) {
  const child = spawn('git', [...gitArgs, 'cat-file', 'blob', blob], { cwd, env: gitEnv, stdio: ['ignore', 'pipe', 'ignore'], signal });
  child.on('error', (error) => child.stdout.destroy(error));
  let offset = 0;
  try {
    for await (const chunk of child.stdout) {
      const next = offset + chunk.length;
      if (next > start) yield chunk.subarray(Math.max(0, start - offset), Math.min(chunk.length, end + 1 - offset));
      if (next > end) return;
      offset = next;
    }
    throw new Error('Git ended the audio stream early.');
  } finally { child.kill(); }
}

const stripLF = (text) => text.replace(/\n$/, '');
const isInside = (root, path) => {
  const rel = relative(root, path);
  return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const patchOptions = ['--no-color', '--no-ext-diff', '--no-textconv', '--output-indicator-old=-', '--output-indicator-new=+', '--output-indicator-context= '];
const preview = (text) => ({ text: text.slice(0, 350_000), truncated: text.length > 350_000 });
const filePreviewLimit = 256 * 1024;
const imagePreviewLimit = 8 * 1024 * 1024;
const fileVersion = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fileSearchLimit = 5 * 1024 * 1024;
const searchResultLimit = 200;
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function validateCommit(cwd, hash) {
  if (!objectId.test(hash ?? '') || await git(cwd, ['cat-file', '-t', hash], { ok: [128] }) !== 'commit\n') throw new InputError('Commit not found.', 404);
}

function validateProjectPath(path, allowEmpty = false) {
  if (typeof path !== 'string' || (!allowEmpty && !path) || isAbsolute(path) || path.includes('\0') || (path && path.split(sep === '\\' ? /[\\/]/ : '/').some((part) => !part || ['.', '..', '.git'].includes(part.toLowerCase())))) {
    throw new InputError('Choose a path inside the project folder.');
  }
}

function imagePreview(bytes, type, editable = false) {
  const image = { type, base64: bytes.toString('base64') };
  if (type !== svgType) return image;
  const truncated = bytes.length > filePreviewLimit;
  const source = bytes.subarray(0, filePreviewLimit);
  if (source.includes(0)) return image;
  try {
    image.text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source, { stream: truncated });
    image.truncated = truncated;
    if (editable && !truncated) image.version = fileVersion(source);
  } catch { /* The browser may still render SVGs in other encodings. */ }
  return image;
}

function githubRepo(value) {
  if (typeof value !== 'string') return null;
  const match = /^(https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+)\/([\w.-]+)\/?$/i.exec(value.trim());
  if (!match) return null;
  const [, transport, owner, repo] = match;
  const name = repo.replace(/\.git$/i, '');
  if (!name || name === '.' || name === '..') return null;
  const prefix = transport.toLowerCase();
  return { name, url: `${prefix}${owner}/${repo}`, web: `https://github.com/${owner}/${name}` };
}

function parseStatus(text) {
  const items = text.split('\0');
  const files = new Map();
  const info = { branch: '', head: null, upstream: '', ahead: 0, behind: 0 };
  for (let i = 0; i < items.length; i++) {
    const line = items[i];
    if (line.startsWith('# branch.head ')) info.branch = line.slice(14);
    else if (line.startsWith('# branch.oid ')) info.head = line.slice(13) === '(initial)' ? null : line.slice(13);
    else if (line.startsWith('# branch.upstream ')) info.upstream = line.slice(18);
    else if (line.startsWith('# branch.ab ')) [info.ahead, info.behind] = line.slice(12).split(' ').map(Math.abs);
    else if (line.startsWith('? ')) {
      const path = line.slice(2);
      if (files.has(path)) files.set(path, { ...files.get(path), recreated: true });
      else files.set(path, { path, code: '??', untracked: true });
    } else {
      const match = /^(1|2|u) (\S+)((?: \S+){6}) ([\s\S]+)$/.exec(line);
      if (!match) continue;
      const [, type, code, metadata, tail] = match;
      const skip = type === '2' ? 1 : type === 'u' ? 2 : 0;
      const path = skip ? tail.split(' ').slice(skip).join(' ') : tail;
      const [sub, ...modes] = metadata.trimStart().split(' ');
      const submodule = sub.startsWith('S') || modes.slice(0, 3).includes('160000');
      files.set(path, { path, code, ...(type === '2' ? { from: items[++i] } : {}), ...(type === 'u' ? { conflict: true } : {}), ...(submodule ? { submodule: true } : {}) });
    }
  }
  return { ...info, files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)) };
}

const status = async (cwd) => parseStatus(await git(cwd, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']));

async function operation(cwd) {
  const gitdir = stripLF(await git(cwd, ['rev-parse', '--absolute-git-dir']));
  for (const [file, name] of [['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase or am'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['sequencer', 'sequencer operation']]) {
    if (await stat(resolve(gitdir, file)).catch(() => null)) return name;
  }
  return '';
}

const branches = async (cwd) => (await git(cwd, ['for-each-ref', '--format=%(refname:lstrip=2)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)%00%(if)%(worktreepath)%(then)1%(end)', 'refs/heads/'])).split('\n').filter(Boolean).map((line) => {
  const [name, remote, ref, upstream, inWorktree] = line.split('\0');
  return { name, remote, ref, upstream, inWorktree: inWorktree === '1' };
});

const branchDeleteTarget = (current, localBranches) => ['main', 'master', 'develop'].find((name) => name !== current && localBranches.some((branch) => branch.name === name && !branch.inWorktree)) ?? '';

async function remoteInfo(cwd, info, localBranches) {
  const remotes = (await git(cwd, ['remote'])).split('\n').filter(Boolean);
  const tracking = localBranches.find((branch) => branch.name === info.branch);
  const defaultRemote = remotes.includes('origin') ? 'origin' : remotes[0];
  const remote = tracking?.remote === '.' || remotes.includes(tracking?.remote) ? tracking.remote : defaultRemote;
  const url = remote && remote !== '.' ? await git(cwd, ['remote', 'get-url', '--', remote]) : '';
  const upstreamExists = tracking?.upstream ? Boolean((await git(cwd, ['rev-parse', '--verify', '--quiet', tracking.upstream], { ok: [1] })).trim()) : false;
  const ref = tracking?.remote === remote ? tracking?.ref ?? '' : '';
  return { remote: remote ?? '', ref, upstreamGone: Boolean(ref && remote !== '.' && !upstreamExists), github: githubRepo(url)?.web ?? '' };
}

// Refspecs are either exact or contain a single wildcard.
function matchRefspec(pattern, ref) {
  if (!pattern.includes('*')) return pattern === ref ? '' : null;
  const [prefix, suffix] = pattern.split('*');
  if (!ref.startsWith(prefix) || !ref.endsWith(suffix) || ref.length < prefix.length + suffix.length) return null;
  return ref.slice(prefix.length, ref.length - suffix.length);
}

async function pruneTrackingBranches(cwd, remote, options) {
  const config = await git(cwd, ['config', '--null', '--get-all', `remote.${remote}.fetch`], { ok: [0, 1] });
  const refspecs = config.split('\0').filter(Boolean);
  const headsPrefix = 'refs/heads/';
  const excluded = refspecs.filter((spec) => spec.startsWith('^')).map((spec) => spec.slice(1));
  const mappings = refspecs.filter((spec) => !spec.startsWith('^')).map((spec) => spec.replace(/^\+/, '').split(':')).filter(([, dst]) => dst);
  if (!mappings.some(([src]) => src.startsWith(headsPrefix))) return;
  const isIncludedBranch = (src) => src.startsWith(headsPrefix) && !excluded.some((pattern) =>
    matchRefspec(pattern, src) !== null || matchRefspec(pattern, src.slice(headsPrefix.length)) !== null);

  const tracking = await git(cwd, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/remotes/']);
  const candidates = [];
  for (const line of tracking.split('\n').filter(Boolean)) {
    const [ref, oid, symref] = line.split('\0');
    if (symref) continue;
    const sources = mappings.flatMap(([src, dst]) => {
      const capture = matchRefspec(dst, ref);
      return capture === null ? [] : [src.replace('*', () => capture)];
    });
    // Leave custom namespaces, ambiguous non-branch mappings and excluded refs alone.
    if (sources.length && sources.every(isIncludedBranch)) candidates.push({ ref, oid, sources });
  }
  if (!candidates.length) return;

  const advertised = await git(cwd, ['ls-remote', '--heads', '--', remote], options);
  const heads = new Set(advertised.split('\n').filter(Boolean).map((line) => line.split('\t')[1]));
  const deletes = candidates.filter(({ sources }) => sources.every((src) => !heads.has(src)));
  if (deletes.length) {
    const input = deletes.map(({ ref, oid }) => `delete ${ref} ${oid}\n`).join('');
    await git(cwd, ['update-ref', '--no-deref', '--stdin'], { input });
  }
}

const historyFormat = '%H%x00%an%x00%aI%x00%s';
const parseCommit = ([id, author, date, summary]) => ({ id, author, date, summary });

const commitArgs = (id) => ['show', '--diff-merges=first-parent', '--format=', id];

function parseCommitFiles(text) {
  const tokens = text.split('\0');
  const files = [];
  for (let i = 0; tokens[i]; ) {
    const code = tokens[i++];
    const from = /^[RC]/.test(code) ? tokens[i++] : undefined;
    files.push({ code, from, path: tokens[i++] });
  }
  return files;
}

const findFile = (files, path) => {
  const file = files.find((item) => item.path === path);
  if (!file) throw new InputError('That file is no longer in the list. Refresh and try again.', 409);
  return file;
};
const filePaths = ({ from, path }) => from ? [from, path] : [path];

export async function makeWorkspace(directory, { localFolders = false } = {}) {
  const root = await realpath(directory);
  const busy = new Set();
  const projectId = (cwd) => cwd === root ? '.' : isInside(root, cwd) ? relative(root, cwd) : cwd;
  const isGitMetadata = (path) => path.split(sep).some((part) => part.toLowerCase() === '.git');

  async function getRepo(input) {
    const repo = await projectFolder(input);
    const { cwd } = repo;
    const top = await git(cwd, ['rev-parse', '--show-toplevel']).catch((error) => {
      if (error.status !== 409) throw error;
      throw new InputError('That folder is not a Git working tree.', 404);
    });
    if (stripLF(top) !== cwd) throw new InputError('Choose the top-level folder of a Git repository.', 404);
    return repo;
  }

  async function repos() {
    const entries = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith('.'));
    const found = [];
    for (const entry of entries) {
      if (!await lstat(resolve(root, entry.name, '.git')).catch(() => null)) continue;
      const repo = await getRepo(entry.name).catch((error) => {
        if (error.status !== 404) throw error;
        return null;
      });
      if (repo) found.push({ id: repo.id, name: repo.name });
    }
    return { root, repos: found.sort((a, b) => a.name.localeCompare(b.name)) };
  }

  async function pickerFolder(input) {
    if (typeof input !== 'string' || input.includes('\0')) throw new InputError('Enter a folder path.');
    if (!localFolders && (isAbsolute(input) || input.split(sep).includes('..'))) throw new InputError('Choose a folder inside the projects directory.');
    const path = resolve(root, input.startsWith('~/') ? resolve(homedir(), input.slice(2)) : input);
    if (!localFolders && path !== root && !isInside(root, path)) throw new InputError('Choose a folder inside the projects directory.');
    if (isGitMetadata(path)) throw new InputError('Choose a folder outside Git metadata.');
    const cwd = await realpath(path).catch(() => null);
    if (cwd !== path || !(await lstat(cwd).catch(() => null))?.isDirectory()) throw new InputError('That folder is unavailable. The folder picker does not follow symbolic links.', 404);
    return cwd;
  }

  async function projectFolder(input) {
    if (typeof input !== 'string' || !input || input.includes('\0')) throw new InputError('Choose a project folder.');
    const path = resolve(root, input.startsWith('~/') ? resolve(homedir(), input.slice(2)) : input);
    if (!localFolders && !isInside(root, path)) throw new InputError('Choose a folder inside the projects directory.');
    const id = projectId(path);
    const cwd = await pickerFolder(localFolders ? path : `./${id}`);
    return { cwd, id, name: basename(cwd) || cwd };
  }

  async function hasGitMarker(cwd) {
    const entry = await lstat(resolve(cwd, '.git')).catch(() => null);
    return Boolean(entry?.isDirectory() || entry?.isFile());
  }

  async function getProject(input) {
    const { cwd, id, name } = await projectFolder(input);
    const marker = await lstat(resolve(cwd, '.git')).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (marker) {
      await getRepo(cwd);
      return { cwd, id, name, repository: true };
    }
    const gitDir = await git(cwd, ['rev-parse', '--git-dir'], { ok: [0, 128] });
    return { cwd, id, name, repository: false, canInitialize: !gitDir };
  }

  async function folders(input) {
    const home = localFolders && input === '' ? await realpath(homedir()).catch(() => null) : null;
    const cwd = home ? await pickerFolder(home).catch(() => pickerFolder(input)) : await pickerFolder(input);
    const entries = (await readdir(cwd, { withFileTypes: true }).catch((error) => {
      if (['EACCES', 'EPERM', 'ENOENT'].includes(error.code)) throw new InputError('This folder cannot be opened.', 404);
      throw error;
    })).filter((entry) => entry.isDirectory() && entry.name.toLowerCase() !== '.git').sort((a, b) => a.name.localeCompare(b.name));
    const folders = [];
    for (let i = 0; i < entries.length; i += 24) {
      folders.push(...await Promise.all(entries.slice(i, i + 24).map(async ({ name }) => {
        const path = resolve(cwd, name);
        return { name, path: projectId(path), repository: await hasGitMarker(path) };
      })));
    }
    if (!localFolders) return { root, folders };
    const parent = dirname(cwd);
    return { root, folders, current: { path: cwd, repository: await hasGitMarker(cwd) }, parent: parent === cwd ? null : parent };
  }

  async function withProjectEntry(cwd, path, kind, visit) {
    const file = kind !== 'directory';
    const writing = kind === 'write';
    validateProjectPath(path, !file);
    const target = resolve(cwd, path);
    const unavailable = () => new InputError('That file or folder is unavailable. Symbolic links are not followed.', 404);
    if (await realpath(target).catch(() => null) !== target) throw unavailable();
    const entry = await lstat(target).catch(() => null);
    if (!(file ? entry?.isFile() : entry?.isDirectory())) throw unavailable();

    const flags = (writing ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK | (file ? 0 : constants.O_DIRECTORY);
    // On Linux, resolve the opened descriptor so a renamed parent cannot redirect access.
    const useDescriptor = process.platform === 'linux';
    const handle = file || useDescriptor ? await open(target, flags).catch((error) => {
      if (writing && ['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw new InputError('This file is not writable.', 403);
      throw unavailable();
    }) : null;
    try {
      const descriptor = useDescriptor ? `/proc/self/fd/${handle.fd}` : target;
      const verify = async () => {
        if (await realpath(descriptor).catch(() => null) !== target) throw unavailable();
        if (writing) {
          const current = await lstat(target).catch(() => null);
          const opened = await handle.stat();
          if (!current?.isFile() || current.dev !== opened.dev || current.ino !== opened.ino) throw unavailable();
          if (opened.nlink !== 1) throw new InputError('Files with hard links cannot be edited.', 409);
        }
      };
      if (useDescriptor || writing) await verify();
      return await visit(handle, descriptor, unavailable, verify);
    } finally { await handle?.close(); }
  }

  function listProjectEntries(cwd, path) {
    return withProjectEntry(cwd, path, 'directory', async (_handle, descriptor, unavailable) => {
      return (await readdir(descriptor, { withFileTypes: true }).catch(() => { throw unavailable(); }))
        .filter((entry) => entry.name.toLowerCase() !== '.git' && (entry.isDirectory() || entry.isFile()))
        .map((entry) => ({ name: entry.name, path: path ? `${path}${sep}${entry.name}` : entry.name, directory: entry.isDirectory() }))
        .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
    });
  }

  async function readText(handle, unavailable, forSearch) {
    const file = await handle.stat();
    if (!file.isFile()) throw unavailable();
    if (forSearch && file.size > fileSearchLimit) return { truncated: true };
    const limit = forSearch ? fileSearchLimit : filePreviewLimit;
    const buffer = Buffer.alloc((forSearch ? file.size : limit) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const truncated = length > limit;
    // The file may have grown since stat; don't report a partial scan as complete.
    if (forSearch && length === buffer.length) return { truncated: true };
    const bytes = buffer.subarray(0, Math.min(limit, length));
    if (bytes.includes(0)) return { binary: true };
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: !forSearch }).decode(bytes, { stream: truncated });
      return { text, truncated, ...(!forSearch && !truncated && file.nlink === 1 ? { version: fileVersion(bytes) } : {}) };
    } catch { return { binary: true }; }
  }

  function readProjectText(cwd, path, forSearch = false) {
    return withProjectEntry(cwd, path, 'file', (handle, _descriptor, unavailable) => readText(handle, unavailable, forSearch));
  }

  async function withProjectMedia(input, query, visit) {
    const path = query.get('path');
    validateProjectPath(path);
    const scope = query.get('view');
    const { cwd } = await (scope === 'history' || scope === 'changes' ? getRepo(input) : projectFolder(input));
    const readWorking = () => withProjectEntry(cwd, path, 'file', async (handle, _descriptor, unavailable) => {
      const file = await handle.stat();
      if (!file.isFile()) throw unavailable();
      return visit({ handle, size: file.size, editable: scope === 'files' && file.nlink === 1 });
    });
    async function readTree(tree, label) {
      const entry = await git(cwd, ['ls-tree', '-z', tree, '--', path], { ok: [128] });
      const match = /^(?:100644|100755) blob ([a-f0-9]+)\t([^\0]+)\0$/.exec(entry);
      if (!match || match[2] !== path || !objectId.test(match[1])) throw new InputError('No media file at this revision.', 404);
      const blob = match[1];
      const size = Number(await git(cwd, ['cat-file', '-s', blob]));
      return visit({ cwd, blob, size, label });
    }
    if (scope === 'files') return readWorking();
    if (scope === 'history') {
      const commit = query.get('commit');
      await validateCommit(cwd, commit);
      const file = findFile(parseCommitFiles(await git(cwd, [...commitArgs(commit), '--name-status', '-z', '--'])), path);
      const deleted = file.code === 'D';
      return readTree(deleted ? `${commit}^1` : commit, deleted ? 'Before deletion' : undefined);
    }
    if (scope === 'changes') {
      const info = await status(cwd);
      const file = findFile(info.files, path);
      try { return await readWorking(); }
      catch (error) {
        if (error.status !== 404 || !file.code.includes('D') || !info.head) throw error;
        return readTree(info.head, 'Before deletion');
      }
    }
    throw new InputError('Choose a media preview view.');
  }

  function projectImage(input, query) {
    validateProjectPath(query.get('path'));
    const type = imageType(query.get('path') ?? '');
    if (!type) throw new InputError('This image format is not supported.', 415);
    return withProjectMedia(input, query, async ({ handle, size, editable, cwd, blob, label }) => {
      if (size > imagePreviewLimit) throw new InputError('Image previews are limited to 8 MiB.', 413);
      if (!handle) return { ...imagePreview(await git(cwd, ['cat-file', 'blob', blob], { encoding: 'buffer' }), type), ...(label ? { label } : {}) };
      const buffer = Buffer.alloc(size);
      let end = 0;
      while (end < size) {
        const { bytesRead } = await handle.read(buffer, end, size - end, end);
        if (!bytesRead) break;
        end += bytesRead;
      }
      if ((await handle.stat()).size !== end) throw new InputError('The image changed while loading. Try again.', 409);
      return imagePreview(buffer.subarray(0, end), type, editable);
    });
  }

  function audio(input, query, visit) {
    const type = audioType(query.get('path') ?? '');
    if (!type) throw new InputError('This audio format is not supported.', 415);
    return withProjectMedia(input, query, ({ handle, size, cwd, blob }) => visit({
      type, size,
      stream: (start, end, signal) => handle ? handle.createReadStream({ start, end, autoClose: false, signal }) : streamBlob(cwd, blob, start, end, signal),
    }));
  }

  async function saveFile({ repo, path, text, version }) {
    if (typeof text !== 'string' || text.includes('\0') || typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) throw new InputError('Invalid file edit.');
    if (Buffer.byteLength(text) > filePreviewLimit) throw new InputError('Files larger than 256 KiB cannot be saved here.', 413);
    const { cwd } = await projectFolder(repo);
    if (busy.has(cwd)) throw new InputError('Another operation is running in this folder.', 409);
    busy.add(cwd);
    try {
      return await withProjectEntry(cwd, path, 'write', async (handle, _descriptor, unavailable, verify) => {
        const current = await readText(handle, unavailable, false);
        if (current.version !== version) throw new InputError('The file changed or is no longer editable. Reopen it before saving.', 409);
        if (text !== current.text) {
          await verify();
          await handle.writeFile(text, 'utf8');
          await handle.truncate(Buffer.byteLength(text));
        }
        return { message: 'File saved.', version: fileVersion(Buffer.from(text, 'utf8')) };
      });
    } finally { busy.delete(cwd); }
  }

  async function searchProject(input, query, signal) {
    if (typeof query !== 'string' || query.length > 256 || query.includes('\0')) throw new InputError('Enter up to 256 characters of text to search for.');
    const { cwd } = await projectFolder(input);
    const paths = [];
    if (!query) return { paths, incomplete: false };
    const needle = query.toLowerCase();
    const deadline = performance.now() + 5000;
    let remaining = 20_000, incomplete = false;
    const stack = [(await listProjectEntries(cwd, ''))[Symbol.iterator]()];
    while (stack.length) {
      signal?.throwIfAborted();
      const { value: entry, done } = stack.at(-1).next();
      if (done) { stack.pop(); continue; }
      if (remaining-- === 0 || performance.now() >= deadline) return { paths, incomplete: true };
      try {
        if (entry.directory) stack.push((await listProjectEntries(cwd, entry.path))[Symbol.iterator]());
        else {
          const { text, truncated } = await readProjectText(cwd, entry.path, true);
          if (truncated) incomplete = true;
          if (text?.toLowerCase().includes(needle)) {
            if (paths.length === searchResultLimit) return { paths, incomplete: true };
            paths.push(entry.path);
          }
        }
      } catch (error) {
        if (error.status !== 404 && !['EACCES', 'EPERM', 'ENOENT'].includes(error.code)) throw error;
        incomplete = true;
      }
    }
    return { paths, incomplete };
  }

  async function add({ mode, path, url, name }) {
    if (mode === 'existing' || mode === 'initialize') {
      const { cwd, id, name, repository, canInitialize } = await getProject(path);
      if (mode === 'existing') return { id, name, repository };
      if (repository) throw new InputError('This folder already has Git initialized.', 409);
      if (!canInitialize) throw new InputError('This folder is already inside a Git repository or is a bare repository.', 409);
      if (busy.has(cwd)) throw new InputError('Another Git operation is running in this folder.', 409);
      busy.add(cwd);
      try {
        await git(cwd, ['init', '--initial-branch=main']);
        return { id, name, repository: true };
      } finally { busy.delete(cwd); }
    }
    if (mode !== 'clone' && mode !== 'init') throw new InputError('Choose how to add the repository.');
    const target = mode === 'clone' ? githubRepo(url) : null;
    if (mode === 'clone' && !target) throw new InputError('Enter a GitHub HTTPS or SSH repository URL.');
    const folder = name?.trim?.() || target?.name;
    if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,99}$/u.test(folder ?? '')) throw new InputError('Enter a folder name (letters, numbers, spaces, dots, dashes or underscores).');
    const dest = resolve(root, folder);
    try { await mkdir(dest); } catch (error) {
      if (error.code === 'EEXIST') throw new InputError('A file or folder with that name already exists.', 409);
      throw error;
    }
    try {
      if (target) await git(root, ['-c', 'protocol.file.allow=never', '-c', 'protocol.ext.allow=never', 'clone', '--', target.url, dest], { timeout: 180_000 });
      else await git(dest, ['init', '--initial-branch=main']);
    } catch (error) {
      await rmdir(dest).catch(() => {});
      throw error;
    }
    return { id: folder, name: folder };
  }

  async function browse(input, view, query, signal) {
    if (view === 'search') return searchProject(input, query.get('q') ?? '', signal);
    if (view === 'image') return projectImage(input, query);
    if (view === 'files' || view === 'file') {
      const { cwd } = await projectFolder(input);
      const path = query.get('path') ?? '';
      return view === 'file' ? readProjectText(cwd, path) : { entries: await listProjectEntries(cwd, path) };
    }
    if (view === 'repo') {
      const { cwd, id, name, repository, canInitialize } = await getProject(input);
      if (!repository) return { id, name, repository, canInitialize, files: [] };
      const [info, localBranches, inProgress] = await Promise.all([status(cwd), branches(cwd), operation(cwd)]);
      return { id, name, repository, ...info, ...await remoteInfo(cwd, info, localBranches), inProgress, branches: localBranches.map(({ name }) => name), deleteTarget: branchDeleteTarget(info.branch, localBranches) };
    }
    const { cwd, id, name } = await getRepo(input);
    switch (view) {
      case 'diff': {
        const info = await status(cwd);
        const file = findFile(info.files, query.get('path'));
        const paths = filePaths(file);
        if (file.untracked || file.recreated) {
          return preview(await git(cwd, ['diff', '--no-index', ...patchOptions, '--', '/dev/null', `./${file.path}`], { ok: [0, 1] }));
        }
        if (!info.head) {
          const staged = await git(cwd, ['diff', '--cached', ...patchOptions, '--', ...paths]);
          const unstaged = await git(cwd, ['diff', ...patchOptions, '--', ...paths]);
          return preview(staged && unstaged ? `${staged}\nUnstaged changes:\n${unstaged}` : staged || unstaged);
        }
        return preview(await git(cwd, ['diff', ...patchOptions, 'HEAD', '--', ...paths]));
      }
      case 'history': {
        const head = stripLF(await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], { ok: [0, 1] }));
        if (!head) return { commits: [] };
        const limit = 100;
        const [history, outgoing] = await Promise.all([
          git(cwd, ['log', '-z', `-${limit}`, `--format=${historyFormat}`, head, '--']),
          git(cwd, ['rev-list', `-${limit}`, head, '--not', '--remotes', '--']),
        ]);
        const fields = history.split('\0');
        const commits = [];
        for (let i = 0; fields[i]; i += 4) commits.push(parseCommit(fields.slice(i, i + 4)));
        const unpushed = new Set(outgoing.trim().split('\n').filter(Boolean));
        for (const commit of commits) {
          commit.unpushed = unpushed.has(commit.id);
          // With a full outgoing page, excluding remote ancestry can change traversal order.
          if (!commit.unpushed && unpushed.size === limit) {
            commit.unpushed = !(await git(cwd, ['for-each-ref', '--count=1', `--contains=${commit.id}`, '--format=%(objectname)', 'refs/remotes/']));
          }
        }
        return { commits };
      }
      case 'commit': {
        const hash = query.get('commit');
        await validateCommit(cwd, hash);
        const files = parseCommitFiles(await git(cwd, [...commitArgs(hash), '--name-status', '-z', '--']));
        if (query.has('path')) {
          const file = findFile(files, query.get('path'));
          return preview(await git(cwd, [...commitArgs(hash), ...patchOptions, '--', ...filePaths(file)]));
        }
        const text = stripLF(await git(cwd, ['show', '-s', `--format=${historyFormat}%x00%b`, hash, '--']));
        const fields = text.split('\0');
        return { ...parseCommit(fields), body: fields[4].trimEnd(), files };
      }
      default: throw new InputError('Route not found.', 404);
    }
  }

  async function discard(cwd, info, path) {
    const file = findFile(info.files, path);
    if (file.conflict || file.submodule) throw new InputError('Discard is not available for conflicts or submodules.', 409);
    if (file.untracked) {
      const parent = dirname(path);
      await withProjectEntry(cwd, parent === '.' ? '' : parent, 'directory', async (_handle, directory) => {
        // Unlike git clean, unlink cannot remove a directory that replaced the file.
        await unlink(resolve(directory, basename(path))).catch(() => {
          throw new InputError('That file could not be deleted. Refresh and try again.', 409);
        });
      });
      return;
    }

    const targets = file.from && file.code.includes('R') ? [file.from, path] : [path];
    if (targets.length > 1 && info.files.some((other) => other.path === file.from)) {
      throw new InputError('The original path also has changes. Move or resolve those changes before discarding the rename.', 409);
    }
    const selected = new Set(targets);
    const [index, tree] = await Promise.all([
      git(cwd, ['ls-files', '-z', '--', ...targets]),
      info.head ? git(cwd, ['ls-tree', '-z', info.head, '--', ...targets]) : '',
    ]);
    // Git pathspecs also match descendants, so refuse file/directory replacements.
    const unsafeTreeEntry = (entry) => {
      const [mode] = entry.split(' ', 1);
      return mode === '040000' || mode === '160000' || !selected.has(entry.slice(entry.indexOf('\t') + 1));
    };
    if (index.split('\0').filter(Boolean).some((entry) => !selected.has(entry)) ||
        tree.split('\0').filter(Boolean).some(unsafeTreeEntry)) {
      throw new InputError('Discarding this change would affect other paths.', 409);
    }
    for (const target of targets) {
      let current = cwd;
      const parts = target.split('/');
      for (const [i, part] of parts.entries()) {
        current = resolve(current, part);
        const entry = await lstat(current).catch((error) => {
          if (error.code !== 'ENOENT') throw new InputError('The file path is unavailable. Refresh and try again.', 409);
        });
        if (!entry) break;
        if (entry.isDirectory() !== (i < parts.length - 1)) throw new InputError('Discarding this change would affect another file or folder.', 409);
      }
    }

    if (info.head) await git(cwd, ['restore', `--source=${info.head}`, '--staged', '--worktree', '--', ...targets]);
    else await git(cwd, ['rm', '-f', '--', ...targets]);
  }

  async function mutate({ repo, action, branch, head, name, summary, description, paths, path }) {
    const { cwd } = await getRepo(repo);
    if (busy.has(cwd)) throw new InputError('Another Git operation is running in this repository.', 409);
    busy.add(cwd);
    try {
      const info = await status(cwd);
      if (info.branch !== branch || (['commit', 'discard', 'delete-branch'].includes(action) && info.head !== head)) throw new InputError('The current branch or commit changed. Refresh and try again.', 409);
      const inProgress = await operation(cwd);
      if (inProgress && !['fetch', 'push', 'publish'].includes(action)) throw new InputError(`Finish the ${inProgress} using Git on the server first.`, 409);
      switch (action) {
        case 'discard':
          await discard(cwd, info, path);
          return { message: `Discarded changes to ${path}.` };
        case 'commit': {
          if (typeof summary !== 'string' || !summary.trim() || /[\r\n\0]/.test(summary)) throw new InputError('Enter a one-line commit summary.');
          if (typeof description !== 'string' || description.includes('\0')) throw new InputError('Invalid commit description.');
          if (!Array.isArray(paths) || !paths.length || paths.length > 1000) throw new InputError('Select between 1 and 1,000 changed files.');
          if (info.files.some((file) => file.conflict)) throw new InputError('Resolve the conflicts before committing.', 409);
          const selected = paths.map((path) => findFile(info.files, path));
          const add = [...new Set(selected.filter((file) => file.untracked || file.recreated).map((file) => file.path))];
          const include = [...new Set(selected.flatMap(filePaths))];
          const message = ['-m', summary.trim(), ...(description.trim() ? ['-m', description.trim()] : [])];
          // Give new paths intent-to-add so commit --only can include them. Unrelated staged files stay staged.
          if (add.length) await git(cwd, ['add', '--intent-to-add', '--', ...add]);
          await git(cwd, ['commit', '--only', ...message, '--', ...include]);
          return { message: 'Changes committed.' };
        }
        case 'switch':
        case 'branch': {
          if (typeof name !== 'string' || !name || name.startsWith('-') || name.startsWith('refs/heads/') || name.length > 250) throw new InputError('Enter a valid branch name.');
          if (action === 'branch') await git(cwd, ['switch', '--create', name, '--']);
          else {
            if (!(await branches(cwd)).some((item) => item.name === name)) throw new InputError('Local branch not found.', 404);
            await git(cwd, ['switch', '--no-guess', '--', name]);
          }
          return { message: `Switched to ${name}.` };
        }
        case 'delete-branch': {
          if (!info.head || info.branch === '(detached)') throw new InputError('Check out the local branch before deleting it.', 409);
          if (info.files.length) throw new InputError('Commit or save your working-tree changes before deleting this branch.', 409);
          const target = branchDeleteTarget(info.branch, await branches(cwd));
          if (!target) throw new InputError('No available local main, master, or develop branch to switch to.', 409);
          const base = await git(cwd, ['merge-base', info.head, `refs/heads/${target}`], { ok: [0, 1] });
          const saveTip = stripLF(base) !== info.head;
          await git(cwd, ['switch', '--no-guess', '--', target]);
          try {
            if (saveTip) await git(cwd, ['update-ref', `refs/reposcope/deleted-branches/${info.head}`, info.head]);
            await git(cwd, ['branch', '-D', '--', info.branch]);
          }
          catch (error) {
            await git(cwd, ['switch', '--no-guess', '--', info.branch]).catch(() => {});
            throw error;
          }
          return { message: `Deleted ${info.branch} and switched to ${target}.${saveTip ? ' Commits not on the destination branch were kept for recovery.' : ''}` };
        }
        case 'fetch':
        case 'pull':
        case 'push':
        case 'publish': {
          const { remote, ref, upstreamGone } = await remoteInfo(cwd, info, await branches(cwd));
          if (!remote) throw new InputError('Add a Git remote on the server first.', 409);
          if (action !== 'fetch' && (!info.head || info.branch === '(detached)')) throw new InputError('Check out a branch with a commit first.', 409);
          if (action === 'fetch' || action === 'pull') {
            if (action === 'pull' && (!ref || upstreamGone)) throw new InputError('This branch does not have an available upstream.', 409);
            const options = { timeout: 120_000 };
            // Git's built-in prune applies to all configured fetch refspecs, including tags.
            if (action === 'fetch' && remote !== '.') await pruneTrackingBranches(cwd, remote, options);
            try {
              if (action === 'fetch') await git(cwd, ['fetch', '--no-prune', '--no-prune-tags', '--', remote], options);
              else await git(cwd, ['pull', '--ff-only', '--no-rebase', '--no-autostash', '--no-prune', '--', remote, ref], options);
            } catch (error) {
              if (!ref || remote === '.' || !error.message.split('\n').includes(`fatal: couldn't find remote ref ${ref}`)) throw error;
              if (action === 'pull') await pruneTrackingBranches(cwd, remote, options);
              if (!(await remoteInfo(cwd, info, await branches(cwd))).upstreamGone) throw error;
              return { message: 'Upstream branch is gone. Publish it again or delete the local branch.' };
            }
            return { message: action === 'fetch' ? `Fetched ${remote}.` : `Pulled ${info.upstream || ref}.` };
          }
          if (remote === '.') throw new InputError('This branch tracks a local branch, not a remote.', 409);
          if (action === 'publish' && ref && !upstreamGone) throw new InputError('This branch already has an upstream. Use Push instead.', 409);
          if (action === 'push' && (!ref || upstreamGone)) throw new InputError('Publish this branch before pushing.', 409);
          const source = `refs/heads/${info.branch}`;
          const destination = ref || source;
          await git(cwd, ['-c', `remote.${remote}.mirror=false`, 'push', '--no-follow-tags', ...(action === 'publish' ? ['--set-upstream'] : []), '--', remote, `${source}:${destination}`], { timeout: 120_000 });
          return { message: action === 'publish' ? `Published ${info.branch} to ${remote}.` : `Pushed to ${remote}.` };
        }
        default: throw new InputError('Unknown Git operation.');
      }
    } finally { busy.delete(cwd); }
  }

  return { repos, folders, add, browse, mutate, saveFile, audio };
}
