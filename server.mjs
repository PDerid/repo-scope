import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { homedir, networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { InputError, makeWorkspace } from './git.mjs';

const { values } = parseArgs({ options: { host: { type: 'boolean' }, 'projects-dir': { type: 'string' } } });
const loopback = '127.0.0.1';
const bindHost = values.host ? '0.0.0.0' : loopback;
const networkHosts = values.host ? [...new Set(Object.values(networkInterfaces()).flat().filter((entry) => entry.family === 'IPv4' && !entry.internal).map(({ address }) => address))] : [];
const allowedHosts = new Set([loopback, 'localhost', ...networkHosts]);
const port = Number(process.env.PORT ?? 5175);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be a valid TCP port.');
const directory = resolve(values['projects-dir'] ?? process.env.REPOSCOPE_PROJECTS_DIR ?? homedir());
if (!(await stat(directory).catch(() => null))?.isDirectory()) {
  console.error(`Projects directory is unavailable: ${directory}. Use --projects-dir to choose an existing directory.`);
  process.exit(1);
}
const workspace = await makeWorkspace(directory, { localFolders: !values.host });

const assets = new Map([
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ['/diff.js', 'diff.js', 'text/javascript; charset=utf-8'],
  ['/highlight.js', 'highlight.js', 'text/javascript; charset=utf-8'],
  ['/image.js', 'image.js', 'text/javascript; charset=utf-8'],
  ['/vendor/prism.js', 'vendor/prism.js', 'text/javascript; charset=utf-8'],
  ['/styles.css', 'styles.css', 'text/css; charset=utf-8'],
  ['/icons.svg', 'icons.svg', 'image/svg+xml'],
].map(([route, name, type]) => [route, { type, file: new URL(`./public/${name}`, import.meta.url) }]));

function send(res, status, data, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
}

function audioRange(range, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
  if (!match || !size || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? [start, end] : null;
}

async function serveAudio(req, res, query) {
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableFinished) controller.abort(); });
  await workspace.audio(query.get('repo'), query, async ({ type, size, stream }) => {
    if (res.destroyed) return;
    res.setHeader('Accept-Ranges', 'bytes');
    const range = req.method === 'GET' ? req.headers.range : undefined;
    const bounds = range ? audioRange(range, size) : [0, size - 1];
    if (!bounds) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    const [start, end] = bounds;
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; media-src 'self'");
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Length', end - start + 1);
    if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    res.writeHead(range ? 206 : 200);
    if (!size || req.method === 'HEAD') return res.end();
    try { await pipeline(stream(start, end, controller.signal), res, { signal: controller.signal }); }
    catch (error) { if (!controller.signal.aborted) throw error; }
  });
}

async function body(req, limit = 192_000) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new InputError('Expected JSON.', 415);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) throw new InputError('Request is too large.', 413);
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error();
    return data;
  } catch { throw new InputError('Invalid JSON body.'); }
}

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  try {
    const host = req.headers.host ?? '';
    const hostname = /^([a-z0-9.]+)(?::\d{1,5})?$/.exec(host)?.[1];
    if (!allowedHosts.has(hostname)) throw new InputError('Use one of the URLs printed when RepoScope starts.', 403);
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new InputError('Invalid request path.');
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
    const fetchSite = req.headers['sec-fetch-site'];
    if (pathname.startsWith('/api/') && fetchSite && !['same-origin', 'none'].includes(fetchSite)) throw new InputError('Only the RepoScope page can access the workspace.', 403);
    if (pathname === '/api/audio' && (req.method === 'GET' || req.method === 'HEAD')) return await serveAudio(req, res, searchParams);
    if (req.method === 'GET') {
      const asset = assets.get(pathname);
      if (asset) return send(res, 200, await readFile(asset.file), asset.type);
      if (pathname === '/api/repos') return send(res, 200, await workspace.repos());
      if (pathname === '/api/folders') return send(res, 200, await workspace.folders(searchParams.get('path') ?? ''));
      const view = pathname.slice('/api/'.length);
      if (pathname === '/api/search') {
        const search = new AbortController();
        res.once('close', () => search.abort());
        const results = await workspace.browse(searchParams.get('repo'), view, searchParams, search.signal);
        if (!search.signal.aborted) return send(res, 200, results);
        return;
      }
      if (pathname.startsWith('/api/') && ['repo', 'diff', 'history', 'commit', 'files', 'file', 'image'].includes(view)) return send(res, 200, await workspace.browse(searchParams.get('repo'), view, searchParams));
    } else if (req.method === 'POST' && ['/api/repos', '/api/action', '/api/file'].includes(pathname)) {
      if (req.headers.origin !== `http://${host}` || req.headers['x-reposcope'] !== '1' || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) throw new InputError('Only the RepoScope page can make changes.', 403);
      // JSON can encode one byte of text as a six-byte escape sequence.
      const data = await body(req, pathname === '/api/file' ? 1_600_000 : undefined);
      if (pathname === '/api/file') return send(res, 200, await workspace.saveFile(data));
      return send(res, 200, await (pathname === '/api/repos' ? workspace.add(data) : workspace.mutate(data)));
    }
    throw new InputError('Not found.', 404);
  } catch (error) {
    if (error.name === 'AbortError' && res.destroyed) return;
    if (!(error instanceof InputError)) console.error(error);
    if (!res.destroyed) {
      if (res.headersSent) res.destroy();
      else send(res, error.status ?? 500, { error: error instanceof InputError ? error.message : 'Unexpected server error. Check the RepoScope terminal.' });
    }
  }
});

server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use on ${bindHost}. Set PORT to an unused port.` : error.message);
  process.exitCode = 1;
});
server.listen(port, bindHost, () => {
  const { port: boundPort } = server.address();
  console.log(`RepoScope is running at http://${loopback}:${boundPort}`);
  for (const address of networkHosts) console.log(`Network: http://${address}:${boundPort}`);
  if (values.host) console.warn('Network access is enabled without authentication. Use only on trusted networks.');
  console.log(`Projects: ${directory}`);
});
