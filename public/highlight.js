import Prism from './vendor/prism.js';

const languages = new Map(Object.entries({
  html: 'markup', htm: 'markup', xml: 'xml', svg: 'xml',
  css: 'css', scss: 'scss', less: 'less',
  js: 'javascript', cjs: 'javascript', mjs: 'javascript', jsx: 'jsx',
  ts: 'typescript', cts: 'typescript', mts: 'typescript', tsx: 'tsx',
  json: 'json', jsonc: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'ini',
  py: 'python', pyw: 'python', sh: 'bash', bash: 'bash',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
  cs: 'csharp', java: 'java', go: 'go', rs: 'rust', rb: 'ruby', lua: 'lua',
  md: 'markdown', markdown: 'markdown', sql: 'sql',
}));
const filenames = new Map([['dockerfile', 'docker'], ['containerfile', 'docker'], ['makefile', 'makefile'], ['.bashrc', 'bash']]);

function* flatten(value, kind) {
  if (typeof value === 'string') {
    if (value) yield kind ? { kind, text: value } : { text: value };
  } else if (Array.isArray(value)) {
    for (const token of value) yield* flatten(token, kind);
  } else {
    yield* flatten(value.content, value.type);
  }
}

export function* highlight(path, source) {
  const name = path.split('/').at(-1).toLowerCase();
  const extension = name.includes('.') ? name.split('.').at(-1) : '';
  const language = filenames.get(name) ?? languages.get(extension);
  const grammar = Prism.languages[language];
  if (!source) return;
  if (!grammar) { yield { text: source }; return; }
  // Keep the full preview selectable, but bound the work and markup on generated files.
  const limit = 48_000;
  let end = source.length > limit ? source.lastIndexOf('\n', limit) + 1 : source.length;
  const longLine = /[^\r\n]{2000}/.exec(source.slice(0, end));
  if (longLine) end = longLine.index;
  if (!end) { yield { text: source }; return; }
  let tokens;
  try { tokens = Prism.tokenize(source.slice(0, end), grammar); }
  catch { yield { text: source }; return; }
  let offset = 0, count = 0;
  for (const part of flatten(tokens)) {
    if (count++ === 8000) break;
    yield part;
    offset += part.text.length;
  }
  if (offset < source.length) yield { text: source.slice(offset) };
}
