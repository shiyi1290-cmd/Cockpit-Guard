'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { load, plan, resolveTag, stage, patchDigest } = require('./overlay.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-ci-'));
const up = path.join(root, 'fixture');
const file = 'src-tauri/src/modules/codex_quality_guard/mod.rs';
const pin = { tag: 'v1.6.3', commit: '1'.repeat(40), patchSha256: '2'.repeat(64) };
const latest = (tag_name = pin.tag) => ({ tag_name, prerelease: false, draft: false });
const git = (...args) => execFileSync('git', ['-c','core.autocrlf=false','-c','user.name=fixture','-c','user.email=ci@example.invalid', ...args], {cwd: up, encoding: 'utf8'}).trim();
const put = (name, text) => {
  const full = path.join(up, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
};
const tagged = (version, value) => {
  put('src/demo.ts', value);
  put('src-tauri/tauri.conf.json', JSON.stringify({version, identifier: 'com.jlcodes.cockpit-tools'}));
  put('package.json', JSON.stringify({ version }));
  git('add', '.');
  git('commit', '-qm', version);
  git('tag', '-a', 'v' + version, '-m', version);
  return {tag: 'v' + version, commit: git('rev-parse', 'HEAD')};
};
test('malformed releases, downgrade and rewritten tag stop without advancing', () => {
  const input = { base: pin };
  for (const release of [latest('v1.6.2'), latest('v1.6.4-beta'), latest('v1.6.4\nabc'), { ...latest(), draft:true }, { ...latest(), prerelease:true }])
    assert.throws(() => plan(input, release, () => pin.commit));
  assert.throws(() => plan(input, latest(), () => '3'.repeat(40)), /moved/);
  assert.throws(() => plan(input, latest('v1.6.4'), () => 'HEAD'), /Invalid Git SHA/);
});
test('first run, scheduled no-op, manual rebuild, publishing opt-in, and next release', () => {
  const input = { base: pin, tested: { ...pin, published: false } };
  assert.equal(plan({base:pin}, latest(), () => pin.commit).build, true);
  assert.equal(plan(input, latest(), () => pin.commit).build, false);
  assert.equal(plan(input, latest(), () => pin.commit, true).build, true);
  assert.equal(plan(input, latest(), () => pin.commit, false, true).build, true);
  assert.equal(plan(input, latest('v1.6.10'), () => 'a'.repeat(40)).build, true);
});
test('public overlay verifies the checked-in patch and rejects secret markers', () => {
  const input = load(path.resolve(__dirname, '..'));
  assert.equal(input.base.patchSha256, patchDigest(fs.readFileSync(input.patch)));
  assert.throws(() => patchDigest(Buffer.from('-----BEGIN PRIVATE KEY-----')), /Sensitive/);
  assert.throws(() => patchDigest(Buffer.from('GIT binary patch')), /text-only/);
});
test('real annotated Git tags, three-way apply, pinned tree and conflict stop', () => {
  fs.mkdirSync(up);
  git('init', '-q');
  const base = tagged('1.6.3','export const value = 1;\n');
  put('src/demo.ts','export const value = 2;\n');
  put(file, '// example only\n');
  git('add', '.');
  const patch = path.join(root, 'fixture.patch');
  fs.writeFileSync(patch, git('diff','--cached','--full-index','--binary')+'\n');
  git('restore', '--staged', '--worktree', '--', 'src/demo.ts', file);
  const release = tagged('1.6.4','export const value = 1;\n');
  assert.equal(resolveTag(up, release.tag), release.commit);
  const input = {base, patch};
  const tree = stage(input, release, path.join(root, 'candidate'), up);
  assert.equal(stage(input,{...release,tree},path.join(root,'rebuild'),up),tree);
  assert.throws(() => stage(input,{...release,tree:'a'.repeat(40)},path.join(root,'mismatch'),up), /tree mismatch/);
  assert.throws(() => stage(input,{...release,commit:base.commit},path.join(root,'moved'),up), /commit mismatch/);
  const conflict = tagged('1.6.5','export const value = 3;\n');
  assert.throws(() => stage(input, conflict, path.join(root, 'conflict'), up), /Overlay conflict/);
  assert.equal(git('status','--short'), '');
  assert.equal(git('rev-parse','v1.6.3^{commit}'),base.commit);
});
