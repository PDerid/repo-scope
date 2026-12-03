import assert from 'node:assert/strict';
import { test } from 'node:test';
import { highlight } from '../public/highlight.js';

test('colors recognized syntax without changing the source text', () => {
  const source = '\tconst value = "// not a comment" + 42;\r\n/* two\nlines */\n';
  const parts = [...highlight('src/test.TSX', source)];
  assert.equal(parts.map(({ text }) => text).join(''), source);
  assert.deepEqual(parts.filter(({ kind }) => ['keyword', 'string', 'number', 'comment'].includes(kind)), [
    { kind: 'keyword', text: 'const' },
    { kind: 'string', text: '"// not a comment"' },
    { kind: 'number', text: '42' },
    { kind: 'comment', text: '/* two\nlines */' },
  ]);
});

test('highlights individual markup tokens and embedded JavaScript and CSS', () => {
  const html = '<p title="a > b">&lt;text&gt;</p><script>const x = 1;</script><style>p { color: red }</style>';
  const parts = [...highlight('index.html', html)];
  assert.equal(parts.map(({ text }) => text).join(''), html);
  for (const [kind, text] of [['punctuation', '<'], ['tag', 'p'], ['attr-name', 'title'], ['attr-value', 'a > b'], ['entity', '&lt;'], ['keyword', 'const'], ['number', '1'], ['property', 'color']]) {
    assert.ok(parts.some((part) => part.kind === kind && part.text === text), `${kind}: ${text}`);
  }
  assert.deepEqual([...highlight('notes.txt', html)], [{ text: html }]);
  assert.deepEqual([...highlight('data.json', '{"enabled": true}')].filter(({ kind }) => ['property', 'boolean'].includes(kind)), [
    { kind: 'property', text: '"enabled"' }, { kind: 'boolean', text: 'true' },
  ]);
});

test('keeps the full source when highlighting is capped', () => {
  const source = 'const first = true;\n' + 'x'.repeat(50_000) + '\nconst last = true;';
  const parts = [...highlight('large.js', source)];
  assert.equal(parts.map(({ text }) => text).join(''), source);
  assert.equal(parts.filter(({ kind }) => kind === 'keyword').length, 1);
});
