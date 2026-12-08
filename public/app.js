import { parseDiff, presentDiff, splitDiff } from './diff.js';
import { highlight } from './highlight.js';
import { audioType, imageType, svgType } from './image.js';

const $ = (id) => document.getElementById(id);
const svgNS = 'http://www.w3.org/2000/svg';

function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

function icon(name) {
  const svg = document.createElementNS(svgNS, 'svg');
  const use = document.createElementNS(svgNS, 'use');
  use.setAttribute('href', `/icons.svg#${name}`);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}

function button(text, cls, click, glyph) {
  const el = node('button', cls);
  el.type = 'button';
  if (glyph) el.append(icon(glyph));
  el.append(node('span', '', text));
  el.addEventListener('click', click);
  return el;
}

const apiUrl = (view, query) => `/api/${view}${query ? `?${new URLSearchParams(query)}` : ''}`;

async function api(view, query, data, signal) {
  const url = apiUrl(view, query);
  const res = await fetch(url, data ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-RepoScope': '1' }, body: JSON.stringify(data) } : { signal });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

function read(key, fallback) {
  try { return JSON.parse(localStorage.getItem(`reposcope:${key}`)) ?? fallback; } catch { return fallback; }
}
function store(key, value) {
  try { localStorage.setItem(`reposcope:${key}`, JSON.stringify(value)); } catch { /* Workspace still works without browser storage. */ }
}

const themePicker = $('theme');
function setTheme(value) {
  const theme = [...themePicker.options].some((option) => option.value === value) ? value : 'chamber';
  document.documentElement.dataset.theme = theme;
  themePicker.value = theme;
  return theme;
}
setTheme(read('theme', 'chamber'));
themePicker.addEventListener('change', () => store('theme', setTheme(themePicker.value)));

const hidden = new Set(read('hidden', []));
const manual = new Map(read('manual', []));
const drafts = new Map();
const views = new Map();
const tabs = ['changes', 'history', 'files'];
const state = { repos: [], id: '', info: null, tab: 'changes', file: null, excluded: new Set(), commits: null, commit: null, detail: null, historyFile: null, busy: '', refreshing: false };
const menus = ['repo', 'branch', 'branch-actions', 'sync'];
let repoRequest = 0;
let previewRequest = 0;
let activeMenu = '';
let changeMenu;
let disposeFileTree;
let fileEditor;

function projectView(id) {
  if (!views.has(id)) views.set(id, { ...read(`view:${id}`, {}) });
  return views.get(id);
}

function saveSelection() {
  if (!state.id) return;
  const { id, tab, file, commit, historyFile } = state;
  store(`view:${id}`, Object.assign(projectView(id), { tab, file, commit, historyFile }));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const showDate = (value) => Number.isNaN(Date.parse(value)) ? '' : date.format(new Date(value));
const listed = () => [...new Map([...state.repos.map((repo) => [repo.id, repo]), ...manual]).values()].filter((repo) => !hidden.has(repo.id)).sort((a, b) => a.id.localeCompare(b.id));

let noticeTimer, noticeHideTimer;
function notify(text, error = false) {
  const notice = $('notice');
  clearTimeout(noticeTimer);
  clearTimeout(noticeHideTimer);
  if (!text) {
    notice.classList.remove('visible');
    noticeHideTimer = setTimeout(() => {
      if (!notice.classList.contains('visible')) notice.hidden = true;
    }, 220);
    return;
  }
  $('notice-text').textContent = text;
  notice.classList.toggle('error', error);
  notice.hidden = false;
  requestAnimationFrame(() => notice.classList.add('visible'));
  if (!error) noticeTimer = setTimeout(() => notify(''), 3600);
}

function empty(title, detail, glyph = 'file', action) {
  const card = node('div', 'empty');
  const mark = node('span', 'empty-mark');
  mark.append(icon(glyph));
  card.append(mark, node('h2', '', title), node('p', '', detail));
  if (action) card.append(action);
  return card;
}

const canOfferBranchDeletion = (info) => info?.head && info.branch !== '(detached)';

function deleteBranchOption(info) {
  const option = button('Delete local branch', 'menu-option danger', () => action('delete-branch'), 'close');
  option.disabled = !!info.inProgress || !info.deleteTarget;
  option.title = info.deleteTarget ? `Delete ${info.branch} and switch to ${info.deleteTarget}` : 'No available local main, master, or develop branch to switch to.';
  return option;
}

function syncActions() {
  const info = state.info;
  if (!info?.remote) return [];
  const actions = [{ action: 'fetch', label: `Fetch ${info.remote}` }];
  if (info.head && info.branch !== '(detached)') {
    if (info.ref && !info.upstreamGone) {
      actions.push({ action: 'pull', label: 'Pull', disabled: !!info.inProgress });
      if (info.remote !== '.') actions.push({ action: 'push', label: 'Push' });
    } else if (info.remote !== '.') actions.push({ action: 'publish', label: 'Publish branch' });
  }
  return actions;
}

function defaultSync() {
  const info = state.info;
  const actions = syncActions();
  const preferred = !info?.ref || info.upstreamGone ? 'publish' : info.behind ? 'pull' : info.ahead ? 'push' : 'fetch';
  return actions.find((option) => option.action === preferred && !option.disabled) ?? actions[0];
}

function toolbar() {
  const { info, busy, refreshing, id } = state;
  const plain = info?.repository === false;
  const repoLabel = info?.name ?? listed().find((repo) => repo.id === id)?.name ?? (id || 'Select a repository');
  $('repo-name').textContent = repoLabel;
  $('repo-picker').title = id || 'Choose a repository';
  $('branch-name').textContent = plain ? 'Not a Git repository' : info?.branch === '(detached)' ? `Detached · ${info.head?.slice(0, 7) ?? ''}` : info?.branch || '—';
  $('branch-picker').disabled = $('branch-actions-picker').disabled = !info || plain || !!busy;
  $('add').disabled = !!busy;
  $('repo-picker').disabled = !!busy;
  $('refresh').disabled = !!busy || refreshing;
  const sync = defaultSync();
  $('sync').disabled = $('sync-picker').disabled = !sync || !!busy;
  $('sync-label').textContent = sync?.label ?? (plain ? 'Not available' : info ? 'No remote' : 'Fetch');
  $('sync-sub').textContent = busy || (info?.upstreamGone ? 'Upstream gone' : info?.ahead || info?.behind ? [info.ahead && `↑ ${info.ahead}`, info.behind && `↓ ${info.behind}`].filter(Boolean).join('  ') : info?.upstream || 'Remote');
  $('github').hidden = !info?.github;
  if (info?.github) $('github').href = info.github;
  else $('github').removeAttribute('href');
  $('change-count').textContent = info?.files.length ?? 0;
  $('repo-status').textContent = plain ? 'Local folder · no Git' : info ? [info.inProgress && `${info.inProgress} in progress`, info.head && info.head.slice(0, 7), `${plural(info.files.length, 'changed file')}`].filter(Boolean).join(' · ') : '';
}

function commitControls() {
  const { info, busy } = state;
  $('commit-form').hidden = !info || info.repository === false || state.tab !== 'changes';
  const count = info?.files.filter((f) => !state.excluded.has(f.path)).length ?? 0;
  const blocked = info?.inProgress ? `Finish the ${info.inProgress} on the server first.` : info?.files.some((f) => f.conflict) ? 'Resolve conflicts on the server first.' : '';
  $('commit-help').textContent = blocked || `${plural(count, 'file')} selected`;
  $('commit-button').textContent = `Commit${info?.branch ? ` to ${info.branch === '(detached)' ? 'detached HEAD' : info.branch}` : ''}`;
  $('commit-button').disabled = !!busy || !!blocked || !count || !$('summary').value.trim();
  $('summary').disabled = $('description').disabled = !!busy;
}

function fileLabel(file) {
  const badgeCode = file.conflict ? '!' : file.recreated ? 'M' : file.untracked ? '+' : (file.code[0] === '.' ? file.code[1] : file.code[0]);
  const color = ['A', '+', 'C'].includes(badgeCode) ? 'added' : badgeCode === 'D' ? 'removed' : 'modified';
  const label = node('span', 'file-label');
  label.append(node('span', 'ellipsis', file.from ? `${file.from} → ${file.path}` : file.path), node('span', `badge ${color}`, badgeCode));
  return label;
}

function selectRow(parent, key) {
  for (const el of parent.querySelectorAll('button[data-key]')) el.setAttribute('aria-current', el.dataset.key === key ? 'true' : 'false');
}

function renderList() {
  closeChangeMenu();
  disposeFileTree?.();
  disposeFileTree = null;
  const head = $('list-head');
  const list = $('activity');
  const footer = $('plain-footer');
  head.replaceChildren();
  list.replaceChildren();
  footer.replaceChildren();
  $('changes-tab').setAttribute('aria-pressed', String(state.tab === 'changes'));
  $('history-tab').setAttribute('aria-pressed', String(state.tab === 'history'));
  $('files-tab').setAttribute('aria-pressed', String(state.tab === 'files'));
  const info = state.info;
  const plain = info?.repository === false;
  const fileTree = plain || state.tab === 'files';
  $('changes-tab').hidden = $('history-tab').hidden = $('files-tab').hidden = plain;
  $('files-tab').disabled = !info;
  $('files-heading').hidden = !plain;
  footer.hidden = !plain || !info.canInitialize;
  $('preview').setAttribute('aria-label', fileTree ? 'File preview' : 'Diff and commit details');
  if (fileTree) {
    if (plain && info.canInitialize) footer.append(button('Initialize Git…', 'button', () => initializeDialog(info), 'plus'));
    commitControls();
    return;
  }
  if (state.tab === 'changes') {
    const files = info?.files ?? [];
    if (files.length) {
      const all = node('input');
      all.type = 'checkbox';
      all.setAttribute('aria-label', 'Select all changed files');
      const selected = files.filter((f) => !state.excluded.has(f.path)).length;
      all.checked = selected === files.length;
      all.indeterminate = selected > 0 && selected < files.length;
      all.disabled = !!state.busy;
      all.addEventListener('change', () => {
        state.excluded = new Set(all.checked ? [] : files.map(({ path }) => path));
        for (const checkbox of list.querySelectorAll('input[type="checkbox"]')) checkbox.checked = all.checked;
        commitControls();
      });
      head.append(all, node('span', '', plural(files.length, 'changed file')));
      for (const file of files) {
        const row = node('div', 'file-row');
        const check = node('input');
        check.type = 'checkbox';
        check.checked = !state.excluded.has(file.path);
        check.disabled = !!state.busy;
        check.setAttribute('aria-label', `Include ${file.path} in commit`);
        check.addEventListener('change', () => {
          if (check.checked) state.excluded.delete(file.path);
          else state.excluded.add(file.path);
          const count = files.filter((f) => !state.excluded.has(f.path)).length;
          all.checked = count === files.length;
          all.indeterminate = count > 0 && count < files.length;
          commitControls();
        });
        const pick = button('', 'file-pick', () => {
          state.file = file.path;
          saveSelection();
          selectRow(list, state.file);
          showChange();
        });
        pick.replaceChildren(fileLabel(file));
        pick.dataset.key = file.path;
        pick.title = file.from ? `${file.from} → ${file.path}` : file.path;
        row.addEventListener('contextmenu', (event) => {
          event.preventDefault();
          const anchor = pick.getBoundingClientRect();
          openChangeMenu(file, pick, event.clientX || anchor.left, event.clientY || anchor.bottom);
        });
        pick.addEventListener('keydown', (event) => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
          event.preventDefault();
          const anchor = pick.getBoundingClientRect();
          openChangeMenu(file, pick, anchor.left, anchor.bottom);
        });
        row.append(check, pick);
        list.append(row);
      }
      selectRow(list, state.file);
    } else head.append(node('span', '', info ? 'Working tree clean' : 'Working tree'));
  } else {
    const commits = state.commits;
    head.append(node('span', '', commits ? (commits.length === 100 ? 'Latest 100 commits' : plural(commits.length, 'commit')) : 'Commit history'));
    for (const commit of commits ?? []) {
      const row = button('', 'log-row', () => {
        if (state.commit === commit.id && state.detail) return;
        state.commit = commit.id;
        state.detail = null;
        state.historyFile = null;
        saveSelection();
        selectRow(list, state.commit);
        showCommit();
      });
      row.replaceChildren(node('strong', 'ellipsis', commit.summary || '(No summary)'), node('small', 'ellipsis', `${commit.author} · ${showDate(commit.date)}`));
      row.title = commit.unpushed ? `Not pushed · ${commit.summary}` : commit.summary;
      if (commit.unpushed) {
        const dot = node('span', 'unpushed-dot');
        dot.setAttribute('aria-hidden', 'true');
        row.prepend(dot, node('span', 'sr-only', 'Not pushed:'));
      }
      row.dataset.key = commit.id;
      list.append(row);
    }
    selectRow(list, state.commit);
  }
  commitControls();
}

let diffMode = read('diff-mode', 'split') === 'unified' ? 'unified' : 'split';

function resizer(container, left, key, label) {
  const handle = node('div', 'splitter');
  handle.tabIndex = 0;
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'vertical');
  handle.setAttribute('aria-label', label);
  container.classList.add('resizable');
  const saved = read(key, null);
  if (typeof saved === 'number' && saved >= 0 && saved <= 100) container.style.setProperty('--resize-size', `${saved}%`);

  function bounds() {
    const width = container.clientWidth;
    const style = getComputedStyle(container);
    const min = parseFloat(style.getPropertyValue('--resize-min')) || 0;
    const reserve = parseFloat(style.getPropertyValue('--resize-reserve')) || 0;
    const limit = parseFloat(style.getPropertyValue('--resize-limit')) || 100;
    return { width, min, max: Math.max(min, Math.min(width * limit / 100, width - reserve)) };
  }
  function announce() {
    const { width, min, max } = bounds();
    if (!width || !handle.getClientRects().length) return;
    const percent = (pixels) => String(Math.round(pixels * 100 / width));
    handle.setAttribute('aria-valuemin', percent(min));
    handle.setAttribute('aria-valuemax', percent(max));
    handle.setAttribute('aria-valuenow', percent(left.getBoundingClientRect().width));
  }
  function resize(pixels, save = true) {
    const { width, min, max } = bounds();
    if (!width) return;
    const value = Math.min(max, Math.max(min, pixels)) * 100 / width;
    container.style.setProperty('--resize-size', `${value}%`);
    if (save) store(key, value);
    announce();
  }
  let drag;
  handle.addEventListener('pointerdown', (event) => {
    if (drag || event.button !== 0) return;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, start: event.clientX, width: left.getBoundingClientRect().width };
    document.body.classList.add('resizing');
  });
  handle.addEventListener('pointermove', (event) => {
    if (event.pointerId === drag?.id) resize(drag.width + event.clientX - drag.start, false);
  });
  handle.addEventListener('pointerup', (event) => {
    if (event.pointerId === drag?.id && event.clientX !== drag.start) resize(drag.width + event.clientX - drag.start);
  });
  handle.addEventListener('lostpointercapture', () => {
    drag = null;
    document.body.classList.remove('resizing');
  });
  handle.addEventListener('focus', announce);
  handle.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const step = event.shiftKey ? 32 : 12;
    const current = left.getBoundingClientRect().width;
    resize({ ArrowLeft: current - step, ArrowRight: current + step, Home: -Infinity, End: Infinity }[event.key]);
  });
  handle.addEventListener('dblclick', () => {
    container.style.removeProperty('--resize-size');
    store(key, null);
    announce();
  });
  requestAnimationFrame(announce);
  return handle;
}

function lineNumber(number) {
  const el = node('span', 'line-number', number ?? '');
  el.setAttribute('aria-hidden', 'true');
  return el;
}

function splitCell(cell) {
  const el = node('span', `split-cell ${cell?.kind ?? 'blank'}`);
  if (cell) {
    const sign = cell.kind === 'deletion' ? '−' : cell.kind === 'addition' ? '+' : '';
    const code = node('span', 'split-code');
    code.append(node('span', 'diff-sign', sign), node('span', 'diff-text', cell.text || ' '));
    el.append(lineNumber(cell.number), code);
    if (cell.note) el.append(node('span', 'split-note', cell.note));
  } else el.setAttribute('aria-hidden', 'true');
  return el;
}

function diffView(target, data) {
  target.replaceChildren();
  if (!data.lines.length) {
    const text = data.truncated ? 'Diff truncated. Use Git on the server to view the full diff.' : data.beforeMissing ? 'Empty file added.' : data.afterMissing ? 'Empty file deleted.' : 'No text diff for this file.';
    target.append(node('p', 'diff-note', text));
    return;
  }
  if (diffMode === 'split') {
    const grid = node('div', 'diff-split');
    const labels = node('div', 'split-row split-labels');
    const before = node('span', '', data.beforeMissing ? 'Before · no file' : 'Before');
    const after = node('span', '', data.afterMissing ? 'After · no file' : 'After');
    const handle = resizer(grid, before, 'diff-width', 'Resize Before and After');
    labels.append(before, after, handle);
    grid.append(labels);
    for (const row of splitDiff(data.lines)) {
      if (row.kind) grid.append(node('div', `split-meta ${row.kind}`, row.text));
      else {
        const el = node('div', 'split-row');
        el.append(splitCell(row.left), splitCell(row.right));
        grid.append(el);
      }
    }
    target.append(grid);
  } else {
    const pre = node('pre', 'diff');
    for (const { kind, text, before, after } of data.lines) {
      const line = node('span', `diff-line ${kind}`);
      line.append(lineNumber(before), lineNumber(after), node('span', 'diff-text', text || ' '));
      pre.append(line);
    }
    target.append(pre);
  }
  if (data.truncated) target.append(node('p', 'diff-note', 'Diff truncated. Use Git on the server to view the full diff.'));
}

function diffPane() {
  const pane = node('section', 'preview-frame diff-pane');
  pane.setAttribute('aria-label', 'Code changes');
  const heading = node('header', 'file-heading pane-heading');
  const title = node('h2', '', 'Code changes');
  const modes = node('div', 'diff-modes');
  modes.setAttribute('role', 'group');
  modes.setAttribute('aria-label', 'Diff layout');
  const target = node('div', 'diff-box scroll');
  target.tabIndex = 0;
  let data;
  let pending, showingMedia;
  let load;
  const toggle = button('Show diff', 'button image-toggle', () => load(!showingMedia));
  toggle.hidden = true;

  for (const [mode, label] of [['split', 'Side by side'], ['unified', 'Unified']]) {
    const option = button(label, '', () => {
      if (diffMode === mode) return;
      diffMode = mode;
      store('diff-mode', mode);
      for (const el of modes.children) el.setAttribute('aria-pressed', String(el === option));
      if (data) {
        diffView(target, data);
        target.scrollTo(0, 0);
      }
    });
    if (mode === 'split') {
      option.setAttribute('aria-label', label);
      option.firstElementChild.className = 'diff-mode-long';
      option.append(node('span', 'diff-mode-short', 'Split'));
    }
    option.setAttribute('aria-pressed', String(diffMode === mode));
    modes.append(option);
  }
  heading.append(title, toggle, modes);
  pane.append(heading, target);

  return {
    pane,
    open(file, view, query) {
      title.textContent = file.from ? `${file.from} → ${file.path}` : file.path;
      title.title = title.textContent;
      const kind = imageType(file.path) ? 'image' : audioType(file.path) ? 'audio' : null;
      const mediaQuery = { ...query, view: view === 'commit' ? 'history' : 'changes' };
      toggle.hidden = !kind;
      load = async (asMedia) => {
        pending?.abort();
        stopAudio(target);
        const request = pending = new AbortController();
        showingMedia = asMedia;
        toggle.firstElementChild.textContent = asMedia ? 'Show diff' : `Show ${kind}`;
        modes.hidden = asMedia;
        pane.setAttribute('aria-label', asMedia ? `${kind === 'audio' ? 'Audio' : 'Image'} preview` : 'Code changes');
        this.message(asMedia ? `Loading ${kind}…` : 'Loading diff…');
        target.scrollTo(0, 0);
        if (asMedia && kind === 'audio') return showAudio(target, mediaQuery);
        try {
          const result = await api(asMedia ? 'image' : view, asMedia ? mediaQuery : query, null, request.signal);
          if (request.signal.aborted || !pane.isConnected) return;
          if (asMedia) showImage(target, file.path, result);
          else this.show(result);
        } catch (error) {
          if (!request.signal.aborted && pane.isConnected) this.message(error.message, true);
        }
      };
      load(Boolean(kind));
    },
    message(text, error = false) {
      data = null;
      target.replaceChildren(node('p', `diff-note${error ? ' error-text' : ''}`, text));
    },
    show(patch) {
      const parsed = parseDiff(patch.text);
      data = { ...presentDiff(parsed.lines), truncated: parsed.truncated || patch.truncated };
      diffView(target, data);
    },
  };
}

function putPreview(content) {
  fileEditor = null;
  stopAudio($('preview'));
  $('preview').replaceChildren(content);
  $('preview').scrollTop = 0;
}

function stopAudio(target) {
  for (const player of target.querySelectorAll('audio')) {
    player.pause();
    player.removeAttribute('src');
    player.load();
  }
}

function showAudio(target, query) {
  const player = node('audio');
  player.controls = true;
  player.preload = 'metadata';
  player.setAttribute('aria-label', `Play ${query.path}`);
  const error = node('p', 'diff-note error-text', 'Could not play this file. It may be unavailable or use a codec your browser does not support.');
  error.hidden = true;
  player.addEventListener('error', () => { error.hidden = false; });
  const panel = node('div', 'audio-preview');
  panel.append(player, error);
  target.replaceChildren(panel);
  player.src = apiUrl('audio', query);
}

function canLeaveFile() {
  return !fileEditor?.saving && (!fileEditor?.dirty() || window.confirm('Discard unsaved changes to this file?'));
}

function renderSource(target, path, text) {
  const fragment = document.createDocumentFragment();
  for (const { kind, text: part } of highlight(path, text)) fragment.append(kind ? node('span', `syntax-${kind}`, part) : part);
  target.replaceChildren(fragment);
}

function showImage(target, path, data) {
  const figure = node('figure', 'image-preview');
  const img = node('img');
  img.alt = `Preview of ${path}`;
  const error = node('p', 'diff-note error-text', 'This image could not be displayed.');
  error.hidden = true;
  const setImage = (url) => {
    error.hidden = true;
    img.hidden = false;
    img.src = url;
  };
  img.addEventListener('error', () => { img.hidden = true; error.hidden = false; });
  // Only render in image context. Never insert SVG source as markup.
  setImage(`data:${data.type};base64,${data.base64}`);
  figure.append(img, error);
  if (data.label) figure.append(node('figcaption', '', data.label));
  if (data.type !== svgType) {
    target.replaceChildren(figure);
    return {};
  }
  const split = node('div', 'svg-preview');
  const source = node('div', 'svg-source');
  source.setAttribute('aria-label', 'SVG source');
  const content = node('div', 'diff-box scroll');
  content.tabIndex = 0;
  if (typeof data.text === 'string') {
    const pre = node('pre', 'file-source');
    renderSource(pre, path, data.text);
    content.append(pre);
    if (data.truncated) content.append(node('p', 'diff-note', 'Preview truncated after 256 KiB.'));
  } else content.append(node('p', 'diff-note', 'SVG source is not UTF-8 text.'));
  source.append(content);
  split.append(source, figure);
  target.replaceChildren(split);
  return { content, refresh: (text) => setImage(`data:${svgType};charset=utf-8,${encodeURIComponent(text.toWellFormed())}`) };
}

function openFileEditor(content, heading, repo, path, data, info, onSave) {
  const editor = node('textarea', 'file-editor');
  editor.setAttribute('aria-label', `Contents of ${path}`);
  editor.setAttribute('aria-keyshortcuts', 'Control+S Meta+S');
  editor.spellcheck = false;
  editor.wrap = 'off';
  editor.rows = 18;
  editor.value = data.text;
  editor.readOnly = !!state.busy || state.refreshing;
  const surface = node('div', 'file-editor-surface');
  const source = node('pre', 'file-source file-editor-source');
  source.setAttribute('aria-hidden', 'true');
  surface.append(source, editor);
  const syncScroll = () => {
    source.scrollTop = editor.scrollTop;
    source.scrollLeft = editor.scrollLeft;
  };
  const paint = () => {
    renderSource(source, path, editor.value);
    // Match the textarea's final empty line without changing the editable value.
    if (editor.value.endsWith('\n')) source.append(' ');
    syncScroll();
  };
  editor.addEventListener('scroll', syncScroll);
  let paintFrame;
  const hint = '⌘S / Ctrl+S to save';
  const status = node('span', 'file-save-status', hint);
  status.setAttribute('role', 'status');
  const setStatus = (text, saved = false) => {
    status.textContent = text;
    status.classList.toggle('saved', saved);
  };
  let original = editor.value;
  let version = data.version;
  const eol = data.text.match(/\r\n|\n|\r/)?.[0] ?? '\n';
  const dirty = () => editor.value !== original;
  const session = fileEditor = { editor, dirty, saving: false, save };
  editor.addEventListener('input', () => {
    if (!paintFrame) paintFrame = requestAnimationFrame(() => {
      paintFrame = null;
      if (surface.isConnected) paint();
    });
    if (!session.saving) setStatus(dirty() ? `Unsaved · ${hint}` : hint);
  });
  heading.append(status);
  content.replaceWith(surface);
  paint();

  async function save() {
    if (session.saving || editor.readOnly) return;
    if (!dirty()) return setStatus('Saved', true);
    const value = editor.value;
    session.saving = true;
    setStatus('Saving…');
    notify('');
    try {
      const result = await api('file', null, { repo, path, text: value.replaceAll('\n', eol), version });
      original = value;
      version = result.version;
      onSave?.(value);
      if (dirty()) setStatus(`Unsaved · ${hint}`);
      else setStatus('Saved', true);
      if (info.repository) selectRepo(info.id, true, true);
    } catch (error) {
      setStatus('Not saved');
      notify(error.message, true);
    } finally { session.saving = false; }
  }
}

function noRepo() {
  putPreview(empty(state.id ? 'Opening repository…' : 'Select a repository', state.id ? 'Reading the Git working tree on the server.' : 'Choose a project from the repository picker or add one to this workspace.', 'repo', state.id ? null : button('Add repository', 'button primary', () => addDialog(), 'plus')));
}

function showChange() {
  ++previewRequest;
  if (!state.info) return noRepo();
  const file = state.info.files.find(({ path }) => path === state.file);
  if (!file) return putPreview(empty('No local changes', 'Your working tree is clean. New and modified files will appear here.', 'check'));
  const diff = diffPane();
  putPreview(diff.pane);
  diff.open(file, 'diff', { repo: state.id, path: file.path });
}

async function loadHistory() {
  const request = ++previewRequest;
  if (!state.info) return noRepo();
  if (state.commits) return showCommit();
  putPreview(empty('Loading history…', 'Reading commits on the current branch.', 'history'));
  try {
    const data = await api('history', { repo: state.id });
    if (request !== previewRequest) return;
    state.commits = data.commits;
    if (!data.commits.some(({ id }) => id === state.commit)) {
      state.commit = data.commits[0]?.id ?? null;
      state.historyFile = null;
      saveSelection();
    }
    renderList();
    showCommit();
  } catch (error) {
    if (request === previewRequest) putPreview(empty('Could not load history', error.message, 'history'));
  }
}

async function showCommit() {
  const request = ++previewRequest;
  if (!state.commit) return putPreview(empty('No commits yet', 'Commits on this branch will appear here.', 'history'));
  try {
    if (state.detail?.id !== state.commit) {
      putPreview(empty('Loading commit…', 'Reading files changed in this commit.', 'commit'));
      const data = await api('commit', { repo: state.id, commit: state.commit });
      if (request !== previewRequest) return;
      state.detail = data;
    }
    const detail = state.detail;
    const frame = node('div', 'preview-frame history-frame');
    const header = node('header', 'commit-heading scroll');
    header.append(node('div', 'eyebrow', 'COMMIT DETAILS'), node('h2', '', detail.summary || '(No summary)'), node('p', 'commit-meta', `${detail.author} · ${showDate(detail.date)} · ${detail.id.slice(0, 8)}`));
    if (detail.body?.trim()) header.append(node('p', 'commit-body', detail.body.trim()));
    const panes = node('div', 'history-panes');
    const files = node('section', 'history-files');
    files.setAttribute('aria-label', 'Changed files');
    const fileList = node('div', 'history-file-list scroll');
    files.append(node('div', 'history-files-title pane-heading', plural(detail.files.length, 'changed file')), fileList);
    const diff = diffPane();
    for (const file of detail.files) {
      const pick = button('', 'file-pick', () => inspect(file));
      pick.replaceChildren(fileLabel(file));
      pick.dataset.key = file.path;
      pick.title = file.from ? `${file.from} → ${file.path}` : file.path;
      fileList.append(pick);
    }
    panes.append(files, resizer(panes, files, 'history-files-width', 'Resize changed files'), diff.pane);
    frame.append(header, panes);
    putPreview(frame);

    function inspect(file) {
      ++previewRequest;
      const { path } = file;
      state.historyFile = path;
      saveSelection();
      selectRow(files, path);
      diff.open(file, 'commit', { repo: state.id, commit: detail.id, path });
    }
    if (detail.files.length) inspect(detail.files.find(({ path }) => path === state.historyFile) ?? detail.files[0]);
    else diff.message('This commit has no file changes.');
  } catch (error) {
    if (request === previewRequest) putPreview(empty('Could not load commit', error.message, 'commit'));
  }
}

const projectPath = (id) => id.startsWith('~/') ? `./${id}` : id;

function showProjectFiles(info, revealPath) {
  ++previewRequest;
  const repo = projectPath(info.id);
  const id = state.id;
  const view = projectView(id);
  const expanded = new Set(Array.isArray(view.expanded) ? view.expanded : []);
  const listing = new AbortController();
  const saveTree = (changes) => store(`view:${id}`, Object.assign(view, changes));
  const tree = node('ul', 'project-tree');
  const search = node('input', 'project-search-input');
  search.type = 'search';
  search.placeholder = 'Search file contents…';
  search.setAttribute('aria-label', 'Search file contents');
  search.maxLength = 256;
  search.spellcheck = false;
  const searchBox = node('div', 'project-search');
  searchBox.append(icon('search'), search);
  $('list-head').append(searchBox);
  const results = node('div');
  results.hidden = true;
  const status = node('div', 'folder-message search-status');
  status.setAttribute('role', 'status');
  const matches = node('ul', 'project-tree search-results');
  results.append(status, matches);
  $('activity').append(tree, results);
  putPreview(empty('Select a file', 'Expand folders or search file contents in the sidebar, then select a file to preview it.', 'folder'));

  let selected, timer, pending, treeScroll = 0;
  function cancelSearch() {
    clearTimeout(timer);
    pending?.abort();
  }
  disposeFileTree = () => {
    cancelSearch();
    listing.abort();
  };

  function updateSearch() {
    cancelSearch();
    const q = search.value;
    if (q !== (view.query ?? '')) saveTree({ query: q });
    if (q && !tree.hidden) treeScroll = $('activity').scrollTop;
    if (!q && results.hidden) return;
    tree.hidden = !!q;
    results.hidden = !q;
    matches.replaceChildren();
    $('activity').scrollTop = q ? 0 : treeScroll;
    status.classList.remove('error-text');
    status.textContent = q ? 'Searching…' : '';
    if (!q) return;
    const request = pending = new AbortController();
    timer = setTimeout(async () => {
      try {
        const { paths, incomplete } = await api('search', { repo, q }, null, request.signal);
        if (request.signal.aborted) return;
        const summary = paths.length ? plural(paths.length, 'matching file') : 'No matching files found';
        status.textContent = incomplete ? `${summary} · Partial results` : summary;
        for (const path of paths) matches.append(fileItem(path, path));
      } catch (error) {
        if (request.signal.aborted) return;
        status.classList.add('error-text');
        status.textContent = error.message;
      }
    }, 200);
  }
  search.addEventListener('input', updateSearch);
  search.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !search.value) return;
    event.preventDefault();
    search.value = '';
    updateSearch();
  });

  async function showFile(path) {
    const request = ++previewRequest;
    selected = path;
    if (path !== view.treeFile) saveTree({ treeFile: path });
    selectRow(tree, path);
    selectRow(matches, path);
    const pane = node('div', 'preview-frame diff-pane');
    const heading = node('header', 'file-heading pane-heading');
    const title = node('h2', '', path);
    title.title = path;
    heading.append(title);
    const content = node('div', 'diff-box scroll');
    content.tabIndex = 0;
    content.append(node('p', 'diff-note', 'Loading file…'));
    pane.append(heading, content);
    putPreview(pane);
    try {
      if (audioType(path)) {
        heading.append(node('span', 'read-only', 'Audio'));
        showAudio(content, { repo, path, view: 'files' });
        return;
      }
      if (imageType(path)) {
        const image = await api('image', { repo, path, view: 'files' });
        if (request !== previewRequest) return;
        const preview = showImage(content, path, image);
        if (image.version) openFileEditor(preview.content, heading, repo, path, image, info, preview.refresh);
        else heading.append(node('span', 'read-only', 'Read-only'));
        return;
      }
      const data = await api('file', { repo, path });
      if (request !== previewRequest) return;
      if (data.version) return openFileEditor(content, heading, repo, path, data, info);
      heading.append(node('span', 'read-only', 'Read-only'));
      if (data.binary) content.replaceChildren(node('p', 'diff-note', 'Preview isn’t available for this file. Only UTF-8 text files can be previewed.'));
      else if (!data.text) content.replaceChildren(node('p', 'diff-note', 'This file is empty.'));
      else {
        const source = node('pre', 'file-source');
        renderSource(source, path, data.text);
        content.replaceChildren(source);
        if (data.truncated) content.append(node('p', 'diff-note', 'Preview truncated after 256 KiB.'));
      }
    } catch (error) {
      if (request === previewRequest) content.replaceChildren(node('p', 'diff-note error-text', error.message));
    }
  }

  function fileItem(path, label) {
    const item = node('li');
    const file = button(label, 'folder-name project-tree-row', () => {
      if (path === selected && fileEditor) return fileEditor.editor.focus();
      if (canLeaveFile()) showFile(path);
    }, 'file');
    file.dataset.key = file.title = path;
    if (path === selected) file.setAttribute('aria-current', 'true');
    item.append(file);
    return item;
  }

  function treeItem(entry) {
    if (!entry.directory) return fileItem(entry.path, entry.name);
    const item = node('li');
    const children = node('ul', 'folder-children');
    children.hidden = true;
    let loaded = false, loading = false;
    async function setExpanded(open) {
      children.hidden = !open;
      folder.setAttribute('aria-expanded', String(open));
      if (!open || loaded || loading) return;
      loading = true;
      try { loaded = await load(children, entry.path); }
      finally { loading = false; }
    }
    const folder = button(entry.name, 'folder-name project-tree-row directory', () => {
      const open = children.hidden;
      if (open) expanded.add(entry.path);
      else expanded.delete(entry.path);
      saveTree({ expanded: [...expanded] });
      setExpanded(open);
    }, 'folder');
    folder.prepend(icon('chevron'));
    folder.setAttribute('aria-expanded', 'false');
    folder.title = entry.path;
    item.append(folder, children);
    if (expanded.has(entry.path)) setExpanded(true);
    return item;
  }

  async function load(list, path) {
    list.replaceChildren(node('li', 'folder-message', 'Loading files…'));
    try {
      const { entries } = await api('files', { repo, path }, null, listing.signal);
      if (listing.signal.aborted) return false;
      if (entries.length) {
        const fragment = document.createDocumentFragment();
        for (const entry of entries) fragment.append(treeItem(entry));
        list.replaceChildren(fragment);
        if (revealPath && selected === revealPath && !tree.hidden) {
          const row = list.querySelector('button[aria-current="true"]');
          if (row && !row.closest('[hidden]')) {
            if (document.activeElement === $('files-tab')) row.focus({ preventScroll: true });
            const sidebar = $('activity');
            const { top, height } = row.getBoundingClientRect();
            const viewportTop = sidebar.getBoundingClientRect().top + sidebar.clientTop;
            sidebar.scrollTop += top - viewportTop + (height - sidebar.clientHeight) / 2;
            revealPath = null;
          }
        }
      }
      else list.replaceChildren(node('li', 'folder-message', 'This folder is empty.'));
      return true;
    } catch (error) {
      if (!listing.signal.aborted) list.replaceChildren(node('li', 'folder-message error-text', error.message));
      return false;
    }
  }

  load(tree, '');
  if (typeof view.query === 'string' && view.query) {
    search.value = view.query;
    updateSearch();
  }
  if (typeof view.treeFile === 'string' && view.treeFile) showFile(view.treeFile);
}

function renderWork(revealPath) {
  renderList();
  if (!state.info) noRepo();
  else if (state.info.repository === false || state.tab === 'files') showProjectFiles(state.info, revealPath);
  else if (state.tab === 'changes') showChange();
  else loadHistory();
}

async function selectRepo(id, force = false, keepFileTree = false) {
  if (!force && id === state.id && state.info) return;
  const request = ++repoRequest;
  if (state.id !== id) {
    closeMenu();
    ++previewRequest;
    state.info = state.commits = state.detail = null;
    state.excluded.clear();
    state.id = id;
    const view = projectView(id);
    state.tab = tabs.includes(view.tab) ? view.tab : 'changes';
    state.file = view.file ?? null;
    state.commit = view.commit ?? null;
    state.historyFile = view.historyFile ?? null;
    const draft = drafts.get(id);
    $('summary').value = draft?.summary ?? '';
    $('description').value = draft?.description ?? '';
    renderWork();
  }
  store('selected', id);
  toolbar();
  if (!id) return;
  try {
    const info = await api('repo', { repo: id });
    if (request !== repoRequest) return;
    if (state.info && (state.info.branch !== info.branch || state.info.head !== info.head)) {
      state.commits = state.commit = state.detail = state.historyFile = null;
      if (state.info.branch !== info.branch) state.excluded.clear();
    } else if (force) state.commits = null;
    state.info = info;
    if (!info.files.some(({ path }) => path === state.file)) state.file = info.files[0]?.path ?? null;
    for (const path of state.excluded) if (!info.files.some((f) => f.path === path)) state.excluded.delete(path);
    toolbar();
    if (keepFileTree && state.tab === 'files' && info.repository) return;
    renderWork();
  } catch (error) {
    if (request !== repoRequest) return;
    if (keepFileTree) return notify(error.message, true);
    ++previewRequest;
    state.info = null;
    toolbar();
    renderList();
    putPreview(empty('Could not open repository', error.message, 'repo'));
  }
}

async function refresh(initial = false) {
  if (state.refreshing || state.busy || !canLeaveFile()) return;
  state.refreshing = true;
  if (fileEditor) fileEditor.editor.readOnly = true;
  toolbar();
  try {
    const data = await api('repos');
    state.repos = data.repos;
    $('project-root').textContent = data.root;
    const choices = listed();
    const wanted = initial ? read('selected', '') : state.id;
    await selectRepo(choices.find((r) => r.id === wanted)?.id ?? choices[0]?.id ?? '', !initial);
  } catch (error) { notify(error.message, true); }
  finally {
    state.refreshing = false;
    if (fileEditor) fileEditor.editor.readOnly = !!state.busy;
    toolbar();
  }
}

let lastFocusRefresh = 0;
function refreshOnFocus() {
  if (document.visibilityState !== 'visible') return;
  const now = Date.now();
  if (now - lastFocusRefresh < 2000) return;
  lastFocusRefresh = now;
  refresh();
}

document.addEventListener('visibilitychange', refreshOnFocus);
window.addEventListener('focus', refreshOnFocus);

async function action(action, extra = {}) {
  if (!state.info || state.busy || !canLeaveFile()) return;
  closeMenu();
  const info = state.info;
  state.busy = ({ fetch: 'Fetching…', pull: 'Pulling…', push: 'Pushing…', publish: 'Publishing…', 'delete-branch': 'Deleting branch…', branch: 'Creating branch…', switch: 'Switching branch…', commit: 'Committing…', discard: 'Discarding changes…' })[action];
  toolbar();
  renderList();
  if (fileEditor) putPreview(empty(state.busy, 'The file will reopen when the operation finishes.'));
  notify('');
  try {
    const result = await api('action', null, { repo: info.id, branch: info.branch, head: info.head, action, ...extra });
    if (action === 'commit') {
      drafts.delete(state.id);
      $('summary').value = $('description').value = '';
    }
    notify(result.message);
    return true;
  } catch (error) {
    notify(error.message, true);
    return false;
  } finally {
    state.busy = '';
    await selectRepo(state.id, true);
  }
}

function closeChangeMenu(restore = false) {
  if (!changeMenu) return;
  const { menu, trigger } = changeMenu;
  changeMenu = null;
  menu.remove();
  if (restore) trigger.focus();
}

function openChangeMenu(file, trigger, x, y) {
  closeChangeMenu();
  closeMenu();
  if (state.busy || state.refreshing) return;
  const menu = node('div', 'popover change-menu');
  menu.setAttribute('role', 'group');
  menu.setAttribute('aria-label', `Actions for ${file.path}`);
  menu.tabIndex = -1;
  const open = button('Open in file tree', 'menu-option', () => {
    closeChangeMenu();
    const view = projectView(state.id);
    const expanded = new Set(Array.isArray(view.expanded) ? view.expanded : []);
    for (let i = file.path.indexOf('/'); i >= 0; i = file.path.indexOf('/', i + 1)) expanded.add(file.path.slice(0, i));
    Object.assign(view, { query: '', treeFile: file.path, expanded: [...expanded] });
    state.tab = 'files';
    saveSelection();
    renderWork(file.path);
    $('files-tab').focus();
  }, 'folder');
  open.disabled = !!file.submodule || (!file.recreated && file.code.includes('D'));
  const discard = button('Discard changes…', 'menu-option danger', () => {
    closeChangeMenu(true);
    const label = file.from && file.code.includes('R') ? `${file.from} → ${file.path}` : file.path;
    modal('Discard changes?', 'Discard changes', (content) => {
      content.append(node('p', 'field-hint', file.untracked || file.code.includes('A') || !state.info.head
        ? `Delete ${file.path}? This cannot be undone.`
        : `Discard all staged and unstaged changes to ${label}? This cannot be undone.`));
    }, async () => {
      $('modal').close();
      await action('discard', { path: file.path });
    });
    $('modal-cancel').focus();
  }, 'close');
  discard.disabled = !!(file.conflict || file.submodule || state.info.inProgress);
  menu.append(open, discard);
  document.body.append(menu);
  changeMenu = { menu, trigger };
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4))}px`;
  (menu.querySelector('button:not(:disabled)') ?? menu).focus();
  menu.addEventListener('focusout', (event) => {
    if (changeMenu?.menu === menu && !menu.contains(event.relatedTarget)) closeChangeMenu();
  });
}

function closeMenu(restore = false) {
  if (!activeMenu) return;
  const kind = activeMenu;
  $(`${kind}-menu`).hidden = true;
  $(`${kind}-picker`).setAttribute('aria-expanded', 'false');
  activeMenu = '';
  if (restore) $(`${kind}-picker`).focus();
}

function toggleMenu(kind) {
  if (activeMenu === kind) return closeMenu();
  closeMenu();
  activeMenu = kind;
  const menu = $(`${kind}-menu`);
  const content = node('div', 'menu-list');
  const controls = [];
  menu.replaceChildren(node('h2', '', { repo: 'Repositories', branch: 'Local branches', 'branch-actions': 'Branch actions', sync: 'Remote actions' }[kind]));
  if (kind === 'sync') {
    for (const item of syncActions()) {
      const option = button(item.label, 'menu-option', () => action(item.action), 'sync');
      option.disabled = !!item.disabled;
      content.append(option);
    }
    menu.append(content);
    if (canOfferBranchDeletion(state.info) && (!state.info.ref || state.info.upstreamGone)) controls.push(deleteBranchOption(state.info));
  } else if (kind === 'branch-actions') {
    const info = state.info;
    const create = button('New branch…', 'menu-option', branchDialog, 'plus');
    create.disabled = !!info.inProgress;
    content.append(create);
    if (canOfferBranchDeletion(info)) {
      const remove = deleteBranchOption(info);
      content.append(remove);
      if (!info.deleteTarget) content.append(node('p', 'menu-hint', remove.title));
    }
    menu.append(content);
  } else {
    const search = node('input');
    search.type = 'search';
    search.placeholder = `Find a ${kind === 'repo' ? 'repository' : 'branch'}…`;
    search.setAttribute('aria-label', search.placeholder);
    const render = () => {
      const filter = search.value.toLowerCase();
      content.replaceChildren();
      const options = kind === 'repo' ? listed() : (state.info?.branches ?? []).map((name) => ({ id: name, name }));
      for (const item of options.filter(({ id }) => id.toLowerCase().includes(filter))) {
        const current = item.id === (kind === 'repo' ? state.id : state.info?.branch);
        const option = button(item.id, 'menu-option', () => {
          closeMenu(true);
          if (kind === 'repo') {
            if (current || canLeaveFile()) selectRepo(item.id);
          }
          else if (!current) action('switch', { name: item.id });
        }, current ? 'check' : kind === 'repo' ? 'repo' : 'branch');
        if (current) option.setAttribute('aria-current', 'true');
        option.title = item.id;
        content.append(option);
      }
      if (!content.childElementCount) content.append(node('p', 'menu-hint', filter ? 'No matches' : kind === 'repo' ? 'No repositories' : 'No branches yet'));
    };
    search.addEventListener('input', render);
    render();
    menu.append(search, content);
    if (kind === 'repo') {
      controls.push(button('Add repository…', 'menu-option', () => addDialog(), 'plus'));
      if (state.id) controls.push(button('Hide current repository', 'menu-option', () => {
        if (!canLeaveFile()) return;
        hidden.add(state.id);
        store('hidden', [...hidden]);
        closeMenu();
        selectRepo(listed()[0]?.id ?? '');
        notify('Repository hidden. Its files are still on the server.');
      }, 'close'));
    }
  }
  if (controls.length) {
    const footer = node('div', 'menu-footer');
    footer.append(...controls);
    menu.append(footer);
  }
  menu.hidden = false;
  $(`${kind}-picker`).setAttribute('aria-expanded', 'true');
  menu.querySelector('input, button:not([disabled])')?.focus();
}

let dialogSubmit;
let dialogBusy = false;
function modal(title, submit, build, onSubmit) {
  closeMenu(true);
  $('modal-title').textContent = title;
  $('modal-submit').textContent = submit;
  $('modal-submit').disabled = false;
  $('modal-error').hidden = true;
  $('modal-content').replaceChildren();
  build($('modal-content'));
  dialogSubmit = onSubmit;
  $('modal').showModal();
}

function field(parent, label, name, placeholder, required = true) {
  const wrapper = node('label', 'field');
  const input = node('input');
  input.name = name;
  input.placeholder = placeholder;
  input.required = required;
  wrapper.append(node('span', '', label), input);
  parent.append(wrapper);
  return input;
}

function repositoryPicker(parent) {
  const picker = node('section', 'folder-picker');
  picker.setAttribute('aria-label', 'Repository folder');
  const root = node('div', 'folder-root', $('project-root').textContent);
  root.title = root.textContent;
  const navigation = node('div', 'folder-navigation');
  navigation.hidden = true;
  const address = node('input');
  address.type = 'text';
  address.setAttribute('aria-label', 'Folder path');
  address.spellcheck = false;
  let parentPath, request = 0;
  const up = button('Up', 'button', () => { if (parentPath) load(list, parentPath); });
  const go = () => { if (address.value) load(list, address.value); };
  address.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    go();
  });
  navigation.append(up, address, button('Go', 'button', go));
  const list = node('ul', 'folder-tree scroll');
  const selected = node('input');
  selected.type = 'hidden';
  selected.name = 'path';
  const hint = node('p', 'field-hint folder-selection', 'Select a folder. The chevron opens its subfolders.');
  hint.setAttribute('role', 'status');
  const scope = node('p', 'field-hint');
  scope.hidden = true;
  scope.append('Network mode only allows browsing inside the projects directory. Start RepoScope without ', node('code', '', '--host'), ' to browse other folders on this machine.');
  picker.append(node('div', 'folder-caption', 'Repository folder'), navigation, root, list, selected, hint, scope);
  parent.append(picker);

  let active;
  function choose(entry, row) {
    if (dialogBusy) return;
    active?.setAttribute('aria-pressed', 'false');
    active = row;
    row.setAttribute('aria-pressed', 'true');
    selected.value = projectPath(entry.path);
    hint.textContent = `Selected: ${entry.path}${entry.repository ? '' : ' (no Git)'}`;
    $('modal-submit').textContent = entry.repository ? 'Add repository' : 'Add folder';
    $('modal-submit').disabled = false;
    $('modal-error').hidden = true;
  }

  function item(entry, local) {
    const li = node('li', 'folder-item');
    const row = node('div', 'folder-row');
    const children = node('ul', 'folder-children');
    children.hidden = true;
    let loaded = false, loading = false;
    const toggle = button('', 'folder-toggle', async () => {
      if (dialogBusy || loading) return;
      if (local) return load(list, projectPath(entry.path));
      children.hidden = !children.hidden;
      toggle.setAttribute('aria-expanded', String(!children.hidden));
      toggle.setAttribute('aria-label', `${children.hidden ? 'Expand' : 'Collapse'} ${entry.name}`);
      if (!children.hidden && !loaded) {
        loading = true;
        children.setAttribute('aria-busy', 'true');
        try { loaded = await load(children, projectPath(entry.path)); }
        finally { loading = false; children.removeAttribute('aria-busy'); }
      }
    }, 'chevron');
    if (!local) toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-label', `${local ? 'Open' : 'Expand'} ${entry.name}`);
    const name = button(entry.name, 'folder-name', () => choose(entry, name), entry.repository ? 'repo' : 'folder');
    name.title = entry.path;
    name.setAttribute('aria-pressed', 'false');
    if (local) name.addEventListener('dblclick', () => load(list, projectPath(entry.path)));
    if (entry.repository) {
      name.append(node('span', 'folder-repo-badge', 'Git'));
    }
    row.append(toggle, name);
    li.append(row, children);
    return li;
  }

  async function load(target, path) {
    const top = target === list;
    const currentRequest = top ? ++request : null;
    if (top) {
      selected.value = '';
      active = null;
      hint.textContent = 'Select a folder.';
      $('modal-submit').disabled = true;
      $('modal-submit').textContent = 'Add folder';
      $('modal-error').hidden = true;
    }
    target.replaceChildren(node('li', 'folder-message', 'Loading folders…'));
    try {
      const data = await api('folders', { path });
      if (top && (request !== currentRequest || !picker.isConnected)) return false;
      target.replaceChildren();
      if (top && data.current) {
        navigation.hidden = false;
        root.hidden = true;
        parentPath = data.parent;
        up.disabled = !parentPath;
        address.value = data.current.path;
        hint.textContent = 'Select a folder. The chevron opens it.';
        const current = node('li', 'folder-item');
        const row = button('Select this folder', 'folder-name folder-current', () => choose(data.current, row), 'folder');
        row.setAttribute('aria-pressed', 'false');
        current.append(row);
        target.append(current);
      } else if (top) {
        root.title = root.textContent = data.root;
        scope.hidden = false;
        hint.textContent = 'Select a folder. The chevron opens its subfolders.';
      }
      for (const entry of data.folders) target.append(item(entry, !!data.current));
      if (!data.folders.length) target.append(node('li', 'folder-message', 'No subfolders'));
      return true;
    } catch (error) {
      if (top && request !== currentRequest) return false;
      target.replaceChildren(node('li', 'folder-message error-text', error.message));
      return false;
    }
  }

  load(list, '');
}

async function openAddedProject(project, message) {
  hidden.delete(project.id);
  manual.set(project.id, project);
  store('hidden', [...hidden]);
  store('manual', [...manual]);
  $('modal').close();
  await selectRepo(project.id, true);
  notify(message);
}

function addDialog() {
  modal('Add repository', 'Clone repository', (content) => {
    const mode = node('select');
    mode.name = 'mode';
    mode.setAttribute('aria-label', 'How to add repository');
    for (const [value, text] of [['clone', 'Clone from GitHub'], ['existing', 'Add an existing folder or repository'], ['init', 'Create a local repository']]) {
      const option = node('option', '', text);
      option.value = value;
      mode.append(option);
    }
    const fields = node('div', 'modal-fields');
    content.append(mode, fields);
    const render = () => {
      fields.replaceChildren();
      if (mode.value === 'clone') {
        field(fields, 'GitHub repository URL', 'url', 'https://github.com/owner/project');
        field(fields, 'Folder name (optional)', 'name', 'Use repository name', false);
      } else if (mode.value === 'existing') repositoryPicker(fields);
      else field(fields, 'Folder name', 'name', 'my-project');
      if (mode.value !== 'existing') fields.append(node('p', 'field-hint', `Projects directory: ${$('project-root').textContent}`));
      $('modal-submit').textContent = { clone: 'Clone repository', existing: 'Add folder', init: 'Create repository' }[mode.value];
      $('modal-submit').disabled = mode.value === 'existing';
      $('modal-error').hidden = true;
    };
    mode.addEventListener('change', render);
    render();
  }, async (values) => {
    if (!canLeaveFile()) return;
    const repo = await api('repos', null, values);
    await openAddedProject(repo, `Opened ${repo.id}.`);
  });
}

function initializeDialog(info) {
  modal('Initialize Git', 'Initialize Git', (content) => {
    content.append(node('p', 'field-hint', `Create a local Git repository in ${info.id}? This won’t change or commit your existing files.`));
  }, async () => {
    if (!canLeaveFile()) return;
    const repo = await api('repos', null, { mode: 'initialize', path: projectPath(info.id) });
    await openAddedProject(repo, `Initialized Git in ${repo.id}.`);
  });
}

function branchDialog() {
  modal('Create branch', 'Create branch', (content) => {
    field(content, 'Branch name', 'name', 'feature/my-change').autofocus = true;
    content.append(node('p', 'field-hint', `Start from ${state.info.branch} and switch to the new branch.`));
  }, async ({ name }) => {
    $('modal').close();
    await action('branch', { name: name.trim() });
  });
}

for (const kind of menus) $(`${kind}-picker`).addEventListener('click', () => toggleMenu(kind));
document.addEventListener('click', (event) => {
  if (activeMenu && !event.target.closest('.menu-wrap')) closeMenu();
  if (changeMenu && !changeMenu.menu.contains(event.target)) closeChangeMenu();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && changeMenu) closeChangeMenu(true);
  if (event.key === 'Escape' && activeMenu) closeMenu(true);
  if (fileEditor && !$('modal').open && !event.isComposing && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
    event.preventDefault();
    if (!event.repeat) fileEditor.save();
  }
});
window.addEventListener('beforeunload', (event) => {
  if (fileEditor?.saving || fileEditor?.dirty()) {
    event.preventDefault();
    event.returnValue = true;
  }
});
$('add').addEventListener('click', addDialog);
$('refresh').addEventListener('click', () => refresh());
$('dismiss').addEventListener('click', () => notify(''));
$('sync').addEventListener('click', () => { const item = defaultSync(); if (item) action(item.action); });
for (const tab of tabs) $(`${tab}-tab`).addEventListener('click', () => {
  if (state.tab === tab || !canLeaveFile()) return;
  ++previewRequest;
  state.tab = tab;
  saveSelection();
  renderWork();
});
for (const field of ['summary', 'description']) $(field).addEventListener('input', () => {
  drafts.set(state.id, { summary: $('summary').value, description: $('description').value });
  commitControls();
});
$('commit-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if ($('commit-button').disabled) return;
  action('commit', { summary: $('summary').value, description: $('description').value, paths: state.info.files.filter(({ path }) => !state.excluded.has(path)).map(({ path }) => path) });
});
for (const id of ['modal-close', 'modal-cancel']) $(id).addEventListener('click', () => { if (!dialogBusy) $('modal').close(); });
$('modal').addEventListener('cancel', (event) => { if (dialogBusy) event.preventDefault(); });
$('modal-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (dialogBusy || $('modal-submit').disabled) return;
  dialogBusy = true;
  const values = Object.fromEntries(new FormData(event.currentTarget));
  const controls = [...$('modal-form').querySelectorAll('input:not(:disabled), select:not(:disabled), button:not(:disabled)')];
  const label = $('modal-submit').textContent;
  $('modal-submit').textContent = 'Working…';
  controls.forEach((control) => { control.disabled = true; });
  $('modal-error').hidden = true;
  try { await dialogSubmit(values); }
  catch (error) {
    $('modal-error').textContent = error.message;
    $('modal-error').hidden = false;
  } finally {
    controls.forEach((control) => { control.disabled = false; });
    $('modal-submit').textContent = label;
    dialogBusy = false;
  }
});

const sidebar = document.querySelector('.sidebar');
sidebar.after(resizer(document.querySelector('.workspace'), sidebar, 'activity-width', 'Resize Changes and History sidebar'));
renderWork();
refresh(true);
