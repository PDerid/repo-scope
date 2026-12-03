export function parseDiff(text) {
  const raw = text ? text.replace(/\n$/, '').split('\n') : [];
  const lines = [];
  let before = 0, after = 0, oldCount = 0, newCount = 0;
  for (const text of raw.slice(0, 4500)) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      before = Number(hunk[1]);
      oldCount = Number(hunk[2] ?? 1);
      after = Number(hunk[3]);
      newCount = Number(hunk[4] ?? 1);
      lines.push({ kind: 'hunk', text });
    } else if ((text === '' || text.startsWith(' ')) && oldCount && newCount) {
      lines.push({ kind: 'context', text: text || ' ', before: before++, after: after++ });
      oldCount--;
      newCount--;
    } else if (text.startsWith('-') && oldCount) {
      lines.push({ kind: 'deletion', text, before: before++ });
      oldCount--;
    } else if (text.startsWith('+') && newCount) {
      lines.push({ kind: 'addition', text, after: after++ });
      newCount--;
    } else if (text.startsWith('\\ ') && ['context', 'deletion', 'addition'].includes(lines.at(-1)?.kind)) {
      lines.push({ kind: 'note', text });
    } else {
      lines.push({ kind: 'metadata', text });
      oldCount = newCount = 0;
    }
  }
  return { lines, truncated: raw.length > 4500 };
}

export function presentDiff(lines) {
  const headers = lines.filter(({ kind }) => kind === 'metadata').map(({ text }) => text);
  const singlePatch = headers.filter((text) => text.startsWith('diff --git ')).length <= 1 && !headers.includes('Unstaged changes:');
  return {
    beforeMissing: singlePatch && headers.some((text) => text === '--- /dev/null' || text.startsWith('new file mode ')),
    afterMissing: singlePatch && headers.some((text) => text === '+++ /dev/null' || text.startsWith('deleted file mode ')),
    lines: lines.filter(({ kind, text }) => kind !== 'metadata' || !(
      /^(?:diff --git |index |--- |\+\+\+ |(?:new|deleted) file mode )/.test(text)
    )),
  };
}

export function splitDiff(lines) {
  const rows = [];
  const left = [], right = [];
  const cell = ({ kind, text }, number) => ({ kind, text: text.slice(1), number });
  let previous = [];
  function flush() {
    for (let i = 0; i < Math.max(left.length, right.length); i++) rows.push({ left: left[i], right: right[i] });
    left.length = right.length = 0;
  }
  for (const line of lines) {
    if (line.kind === 'deletion') {
      previous = [cell(line, line.before)];
      left.push(...previous);
    } else if (line.kind === 'addition') {
      previous = [cell(line, line.after)];
      right.push(...previous);
    } else if (line.kind === 'note') {
      for (const item of previous) item.note = line.text;
    } else {
      flush();
      if (line.kind === 'context') {
        const left = cell(line, line.before), right = cell(line, line.after);
        previous = [left, right];
        rows.push({ left, right });
      } else {
        previous = [];
        rows.push(line);
      }
    }
  }
  flush();
  return rows;
}
