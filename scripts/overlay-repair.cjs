'use strict';
// A model may choose a splice of existing source, never supply a command,
// filename or arbitrary replacement program. Only plan can invoke inference.
const { createHash } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { isUtf8 } = require('node:buffer');
const fs = require('node:fs');
const path = require('node:path');
const digest = text => createHash('sha256').update(text).digest('hex');
const maxHunks = 8;

function parsePins(raw = '{}') {
  const pins = JSON.parse(raw);
  const hex = /^[a-f0-9]{64}$/;
  if (!pins || Array.isArray(pins) || typeof pins !== 'object' ||
      Object.keys(pins).length > maxHunks ||
      Object.entries(pins).some(([k, v]) => !hex.test(k) || typeof v !== 'string' || !hex.test(v)))
    throw Error('Invalid repair pins');
  return pins;
}

// Compute the one contiguous edit between two versions of a line or a block.
function edit(base, side) {
  let start = 0, end = base.length, stop = side.length;
  while (start < end && start < stop && base[start] === side[start]) start++;
  while (end > start && stop > start && base[end - 1] === side[stop - 1]) { end--; stop--; }
  return { start, end, insert: side.slice(start, stop) };
}

function candidates(base, upstream, guard) {
  const choices = new Set();
  const lines = s => s.match(/[^\n]*\n/g) || [];
  const b = lines(base), up = lines(upstream), g = lines(guard);
  // Preserve an added block and move it to a same-indent boundary in
  // the rewritten side. Never discard a change by just choosing one side.
  function splice(added, rewritten) {
    const change = edit(b, added);
    if (change.start !== change.end || !change.insert.length) return;
    const indent = change.insert.find(s => s.trim())?.match(/^\s*/)[0];
    if (indent === undefined) return;
    const slots = new Set([0, rewritten.length]);
    for (let i = 0; i < rewritten.length; i++) {
      if (rewritten[i] === b[change.start]) slots.add(i);
      if (change.start && rewritten[i] === b[change.start - 1]) slots.add(i + 1);
    }
    for (const at of slots) {
      if (rewritten.length && ![rewritten[at], rewritten[at - 1]].some(
        line => line && line.trim() && line.match(/^\s*/)[0] === indent)) continue;
      choices.add([...rewritten.slice(0, at), ...change.insert, ...rewritten.slice(at)].join(''));
    }
  }
  splice(g, up);
  splice(up, g);
  // e.g. Guard renames a function, upstream adds a runtime argument.
  if (b.length === 1 && up.length === 1 && g.length === 1) {
    const [a, z] = [edit(base, upstream), edit(base, guard)].sort((x, y) => x.start - y.start);
    if (a.end <= z.start && a.start !== z.start) {
      choices.add(base.slice(0, a.start) + a.insert + base.slice(a.end, z.start) + z.insert + base.slice(z.end));
    }
  }
  choices.delete('');
  if (upstream) choices.delete(guard);
  if (guard) choices.delete(upstream);
  return [...choices];
}

function infer(tasks) {
  const raw = execFileSync('python3', [path.join(__dirname, 'overlay-infer.py')], {
    input: JSON.stringify(tasks), encoding: 'utf8', timeout: 1200000,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH, LANG: 'C.UTF-8', TMPDIR: process.env.RUNNER_TEMP || '/tmp' },
  });
  return JSON.parse(raw);
}

// A change of line endings can make Git report a whole rewritten file as
// one conflict. Merge the actual index stages with LF, then restore the
// upstream convention. Only unresolved source edits go to the model.
function mergeText(dir, git, name, entries, file) {
  git(dir, 'checkout', '--conflict=diff3', '--', name);
  const original = fs.readFileSync(file);
  if (!isUtf8(original) || original.includes(0)) throw Error('Not UTF-8 text: ' + name);
  if (!original.includes('\r\n')) return { source: original.toString(), crlf: false, clean: false };

  const options = { cwd: dir, maxBuffer: 8 * 1024 * 1024 };
  const stages = entries.map(row => {
    const oid = row.split(' ')[1];
    const raw = execFileSync('git', ['cat-file', 'blob', oid], options);
    if (!isUtf8(raw) || raw.includes(0)) throw Error('Not UTF-8 text: ' + name);
    const text = raw.toString();
    const crlf = text.includes('\r\n');
    if (!crlf) return { oid, crlf };
    const input = text.replaceAll('\r\n', '\n');
    if (input.includes('\r') || /(?<!\r)\n/.test(text)) throw Error('Mixed line endings: ' + name);
    const lf = execFileSync('git', ['hash-object', '-w', '--stdin'], { ...options, input });
    return { oid: lf.toString().trim(), crlf };
  });
  const [base, upstream, guard] = stages;
  const result = spawnSync('git', ['merge-file', '--object-id', '--diff3', '-p',
    '-L', 'ours', '-L', 'base', '-L', 'theirs', upstream.oid, base.oid, guard.oid], options);
  if (result.error || result.status === null || result.status < 0 || result.status > maxHunks)
    throw Error('Line ending merge failed: ' + name);
  return { source: result.stdout.toString(), crlf: upstream.crlf, clean: result.status === 0 };
}

function resolveConflicts(dir, git, names, { pins, used, decide }) {
  if (!names.length || names.length > maxHunks) throw Error('No bounded text conflict to repair');
  const files = [], pending = [];
  for (const name of names) {
    if (!/^(src\/|src-tauri\/src\/)[\w./-]+\.(rs|tsx?|css|json)$/.test(name) ||
        /(?:^|[._/-])(?:tests?|spec)(?:[._/-]|$)|\.\./i.test(name))
      throw Error('Unsupported repair path: ' + name);
    const entries = git(dir, 'ls-files', '-u', '--', name).split('\n');
    if (entries.length !== 3 || !entries.every((row, i) => row.startsWith('100644 ') && row.includes(' ' + (i+1) + '\t')))
      throw Error('Only regular three-way conflicts are supported');
    const file = path.join(dir, name);
    const { source, crlf, clean } = mergeText(dir, git, name, entries, file);
    const marker = /^<<<<<<< ours\n(.*?)^\|{7} base\n(.*?)^=======\n(.*?)^>>>>>>> theirs\n/gms;
    const blocks = [];
    for (const m of source.matchAll(marker)) {
      const [raw, upstream, base, guard] = m;
      const choices = candidates(base, upstream, guard);
      const before = source.slice(0, m.index).split('\n').slice(-7).join('\n');
      const after = source.slice(m.index + raw.length).split('\n').slice(0, 6).join('\n');
      const task = { name, before, base, upstream, guard, after, choices };
      if (!choices.length || choices.length > 6 || JSON.stringify(task).length > 14000)
        throw Error('Conflict needs manual review: ' + name);
      const id = digest(JSON.stringify(task));
      const block = { id, start: m.index, end: m.index + raw.length, task };
      blocks.push(block);
      if (!pins[id]) pending.push(block);
    }
    if ((!blocks.length && !clean) || blocks.length + files.reduce((sum, f) => sum + f.blocks.length, 0) > maxHunks)
      throw Error('Missing or excessive conflict blocks');
    files.push({ name, file, source, blocks, crlf });
  }
  if (pending.length) {
    if (!decide) throw Error('Unpinned conflict; previous version retained');
    const answers = decide(pending.map(b => b.task));
    if (!Array.isArray(answers) || answers.length !== pending.length) throw Error('Incomplete model choices');
    pending.forEach((b, i) => {
      const n = answers[i];
      if (!Number.isInteger(n) || n < 1 || n > b.task.choices.length)
        throw Error('Model declined or returned an invalid choice: ' + b.task.name);
      b.selected = b.task.choices[n - 1];
    });
  }
  for (const { name, file, source, blocks, crlf } of files) {
    let next = source;
    for (const block of blocks.reverse()) {
      const { id, task, start, end } = block;
      const selected = block.selected || task.choices.find(s => digest(s) === pins[id]);
      if (!selected) throw Error('Repair pin mismatch: ' + name);
      used[id] = digest(selected);
      next = next.slice(0, start) + selected + next.slice(end);
    }
    if (/^(?:<{7}|\|{7}|={7}|>{7})/m.test(next)) throw Error('Unresolved markers: ' + name);
    fs.writeFileSync(file, crlf ? next.replaceAll('\n', '\r\n') : next);
    git(dir, 'add', '--', name);
    console.log('Resolved ' + name + (blocks.length ? ' (' + blocks.length + ' bounded splices)' : ' (normalized line endings)'));
  }
}

module.exports = { candidates, resolveConflicts, parsePins, infer };
