import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDiff, presentDiff, splitDiff } from '../public/diff.js';

const parse = (...lines) => splitDiff(parseDiff(lines.join('\n')).lines);

test('split diff aligns unequal edits without shifting following context', () => {
  const [header, firstHunk, start, edit, added, end, nextHunk, removed] = parse(
    '--- a/file.js', '@@ -10,3 +20,4 @@', ' start', '-old', '+new', '+extra', ' end',
    '@@ -30 +40,0 @@', '-last',
  );
  assert.equal(header.kind, 'metadata');
  assert.equal(firstHunk.kind, 'hunk');
  assert.deepEqual([start.left.number, start.right.number], [10, 20]);
  assert.deepEqual([edit.left.text, edit.right.text], ['old', 'new']);
  assert.deepEqual([edit.left.number, edit.right.number], [11, 21]);
  assert.equal(added.left, undefined);
  assert.equal(added.right.number, 22);
  assert.deepEqual([end.left.number, end.right.number], [12, 23]);
  assert.equal(nextHunk.kind, 'hunk');
  assert.equal(removed.right, undefined);
  assert.equal(removed.left.number, 30);
});

test('no-newline marker stays on the relevant side and metadata is not counted as code', () => {
  const rows = parse(
    '@@ -1 +1 @@', '-old', '\\ No newline at end of file', '+new',
    'diff --git a/image.png b/image.png', 'Binary files a/image.png and b/image.png differ',
    '@@ -0,0 +1 @@', '+added',
  );
  assert.equal(rows[1].left.note, '\\ No newline at end of file');
  assert.equal(rows[1].right.note, undefined);
  assert.equal(rows[2].kind, 'metadata');
  assert.equal(rows[3].kind, 'metadata');
  assert.equal(rows[5].left, undefined);
  assert.equal(rows[5].right.number, 1);
});

test('new files show their added code without Git file headers', () => {
  const { lines, beforeMissing, afterMissing } = presentDiff(parseDiff([
    'diff --git a/example.ts b/example.ts', 'new file mode 100644', 'index 0000000..123abcd',
    '--- /dev/null', '+++ b/example.ts', '@@ -0,0 +1,2 @@', '+first', '++++ code, not a header',
  ].join('\n')).lines);
  assert.equal(beforeMissing, true);
  assert.equal(afterMissing, false);
  assert.deepEqual(lines.map(({ kind }) => kind), ['hunk', 'addition', 'addition']);
  assert.equal(splitDiff(lines)[2].right.text, '+++ code, not a header');
});

test('blank context and binary-file messages survive diff cleanup', () => {
  const { lines } = presentDiff(parseDiff([
    'diff --git a/fixture b/fixture', '@@ -4,2 +4,2 @@', '', '-old', '+new',
    'diff --git a/image b/image', 'Binary files a/image and b/image differ',
  ].join('\n')).lines);
  assert.deepEqual(lines.map(({ kind }) => kind), ['hunk', 'context', 'deletion', 'addition', 'metadata']);
  assert.equal(lines.at(-1).text, 'Binary files a/image and b/image differ');
});
