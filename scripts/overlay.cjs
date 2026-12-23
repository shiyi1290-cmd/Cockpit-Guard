'use strict';
// Run only this repository's trusted code in plan/promote. All upstream builds
// run with no write permissions, no persisted Git credential and no signing keys.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { resolveConflicts, parsePins, infer } = require('./overlay-repair.cjs');

const upstream = 'jlcodes99/cockpit-tools';
const remote = 'https://github.com/' + upstream + '.git';
const sha = value => {
  if (!/^[a-f0-9]{40}$/.test(value)) throw Error('Invalid Git SHA');
  return value;
};
function version(tag) {
  if (!/^v(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/.test(tag))
    throw Error('Expected stable vX.Y.Z');
  return tag.slice(1).split('.').map(Number);
}
function compare(a, b) {
  const x = version(a), y = version(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}
function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function patchDigest(bytes) {
  if (/GOCSPX-|\.apps\.googleusercontent\.com|-----BEGIN [A-Z ]*PRIVATE KEY-----|gh[pousr]_[a-zA-Z0-9]{25,}|github_pat_|sk-[a-zA-Z0-9_-]{25,}/.test(bytes.toString()))
    throw Error('Sensitive marker found: do not publish this patch');
  if (!bytes.includes('diff --git a/src-tauri/src/modules/codex_quality_guard/mod.rs ') ||
      bytes.includes('GIT binary patch') || bytes.includes('guard_migrate_accounts'))
    throw Error('Expected a text-only quality guard patch, no migration payload');
  return createHash('sha256').update(bytes).digest('hex');
}
function load(root) {
  const base = read(path.join(root, 'overlay/base.json'));
  const patch = path.join(root, 'overlay/guard.patch');
  const bytes = fs.readFileSync(patch);
  if (patchDigest(bytes) !== base.patchSha256) throw Error('Patch digest does not match pin');
  version(base.tag); sha(base.commit);
  const testedPath = path.join(root, 'overlay/tested.json');
  const tested = fs.existsSync(testedPath) ? read(testedPath) : null;
  if (tested) { version(tested.tag); sha(tested.commit); sha(tested.tree); }
  return { base, patch, testedPath, tested };
}
function resolveTag(url, tag) {
  version(tag);
  const ref = 'refs/tags/' + tag;
  const refs = new Map(git(process.cwd(), 'ls-remote', '--exit-code', url, ref, ref + '^{}')
    .split('\n').map(row => row.trim().split('\t').reverse()));
  return sha(refs.get(ref + '^{}') || refs.get(ref));
}
function plan(input, release, resolve, force = false, publish = false) {
  if (release.draft !== false || release.prerelease !== false) throw Error('Not a stable release');
  const tag = release.tag_name;
  const { base, tested } = input;
  for (const pin of [base, tested].filter(Boolean)) {
    const order = compare(tag, pin.tag);
    if (order < 0) throw Error('Refusing downgrade');
  }
  const commit = sha(resolve(tag));
  for (const pin of [base, tested].filter(Boolean))
    if (pin.tag === tag && pin.commit !== commit) throw Error('A pinned tag moved');
  return { tag, commit, build: force || tested?.commit !== commit || tested?.tag !== tag ||
      tested?.patchSha256 !== base.patchSha256 || (publish && !tested?.published) };
}
function stage(input, candidate, dir, url = remote, repair) {
  const { base, patch } = input;
  if (compare(candidate.tag, base.tag) < 0) throw Error('Refusing downgrade');
  fs.mkdirSync(dir);
  git(dir, 'init', '--quiet');
  const pins = [base, candidate];
  const refs = [...new Set(pins.map(({ tag }) => 'refs/tags/' + tag))];
  git(dir, 'fetch', '--no-tags', '--depth=1', url, ...refs.map(ref => ref + ':' + ref));
  for (const pin of pins)
    if (git(dir, 'rev-parse', pin.tag + '^{commit}') !== sha(pin.commit))
      throw Error('Upstream tag/commit mismatch');
  git(dir, 'checkout', '--quiet', '--detach', candidate.commit);
  // The release tree is rebuilt independently on Linux and Windows. Only
  // plan may make a new decision; every other job replays content hashes.
  try {
    git(dir, 'apply', '--index', '--3way', '--whitespace=nowarn', patch);
  } catch {
    const conflicts = git(dir, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
    if (!repair || !conflicts.length)
      throw Error('Overlay conflict; previous version retained. ' + JSON.stringify(conflicts));
    console.log('Conflicts on ' + candidate.tag + ': ' + JSON.stringify(conflicts));
    resolveConflicts(dir, git, conflicts, repair);
  }
  git(dir, '-c', 'core.whitespace=cr-at-eol', 'diff', '--cached', '--check');
  const changed = git(dir, 'diff', '--cached', '--name-only').split('\n');
  if (!changed.includes('src-tauri/src/modules/codex_quality_guard/mod.rs') ||
      changed.some(f => !/^(?:src\/|src-tauri\/src\/|index\.html$)/.test(f)))
    throw Error('Unexpected patch scope');
  const tauri = read(path.join(dir, 'src-tauri/tauri.conf.json'));
  const expected = candidate.tag.slice(1);
  if (tauri.identifier !== 'com.jlcodes.cockpit-tools' || tauri.version !== expected ||
      read(path.join(dir, 'package.json')).version !== expected)
    throw Error('Unexpected upstream product or version');
  const tree = sha(git(dir, 'write-tree'));
  if (candidate.tree && candidate.tree !== tree) throw Error('Candidate tree mismatch');
  return tree;
}

function main(command) {
  const root = process.cwd();
  const input = load(root);
  const work = path.join(root, 'app');
  const { TAG: tag, COMMIT: commit, TREE: tree } = process.env;
  if (command === 'plan') {
    const release = JSON.parse(execFileSync('gh', ['api', 'repos/' + upstream + '/releases/latest'], { encoding: 'utf8' }));
    const result = plan(input, release, t => resolveTag(remote, t), process.env.GITHUB_EVENT_NAME === 'workflow_dispatch', process.env.PUBLISH === 'true');
    if (result.build) {
      const used = {};
      const pins = input.tested?.patchSha256 === input.base.patchSha256 ?
        parsePins(JSON.stringify(input.tested.repairs)) : {};
      const decide = process.env.GUARD_OVERLAY_AI === 'false' ? undefined : infer;
      console.log('Checking upstream ' + result.tag + ' ' + result.commit);
      result.tree = stage(input, result, work, remote, { pins, used, decide });
      result.repairs = JSON.stringify(used);
      const published = input.tested?.tag === result.tag && input.tested?.published === true;
      if (published && input.tested.tree !== result.tree) throw Error('Published tag is immutable; use a new version');
      result.publish = !published && process.env.PUBLISH === 'true';
    }
    fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(result).map(([k, v]) => k + '=' + v + '\n').join(''));
    console.log(result.build ? 'Candidate: ' + result.tag + ' ' + result.commit : 'Already tested: ' + result.tag);
  } else if (command === 'stage') {
    const used = {}, pins = parsePins(process.env.REPAIRS);
    stage(input, { tag, commit: sha(commit), tree: sha(tree) }, work, remote, { pins, used });
    if (Object.keys(used).length !== Object.keys(pins).length) throw Error('Unused repair pin');
  } else if (command === 'promote') {
    // Use only the trusted plan outputs here, not the candidate build metadata.
    if (compare(tag, input.tested?.tag || input.base.tag) < 0 || resolveTag(remote, tag) !== sha(commit))
      throw Error('The tested commit is no longer at the expected tag');
    const repairs = parsePins(process.env.REPAIRS);
    fs.writeFileSync(input.testedPath, JSON.stringify({
      tag, commit, tree: sha(tree), patchSha256: input.base.patchSha256,
      ...(Object.keys(repairs).length ? { repairs } : {}),
      published: process.env.PUBLISH === 'true' || (input.tested?.tree === tree && input.tested?.published === true),
    }, null, 2) + '\n');
  } else throw Error('Expected plan, stage or promote');
}
if (require.main === module) main(process.argv[2]);
module.exports = { load, plan, resolveTag, stage, patchDigest };
