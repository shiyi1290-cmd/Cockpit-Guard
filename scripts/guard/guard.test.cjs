'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const test = require('node:test');
const { applyUpdate, checkIdentity, compareTags, feed, mergeJson, pinnedSha, prepare } = require('./sync.cjs');
const { writeManifest, verifyUpdate } = require('./manifest.cjs');

const config = version => ({
  version, identifier: 'fixture.guard', productName: 'Fixture',
  plugins: { 'deep-link': { schemes: ['fixture'] }, updater: { pubkey: 'fixture', endpoints: [feed] } },
});

function sandbox(t) {
  const old = process.cwd();
  const parent = path.resolve(os.tmpdir());
  const tmp = fs.mkdtempSync(path.join(parent, 'guard-ci-'));
  const work = path.join(tmp, 'source');
  fs.mkdirSync(work);
  process.chdir(work);
  t.after(() => {
    process.chdir(old);
    if (path.dirname(tmp) === parent && path.basename(tmp).startsWith('guard-ci-')) {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
  return tmp;
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function put(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
}
function commit(message) {
  git('add', '-A');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}
function setup() {
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  put('README.md', 'upstream docs');
  put('docs/README.upstream.md', 'upstream docs');
  put('.github/workflows/guard-release.yml', 'protected');
  put('scripts/guard/sync.cjs', 'protected');
  put('src-tauri/tauri.conf.json', config('1.6.2'));
  put('package.json', { version: '1.6.2' });
  put('source.txt', '1\n2\n3\n4\n5\n6\n7\n8\n9\n');
  return commit('base');
}

test('stable tags only, numeric order; application identity and feed are pinned', () => {
  assert.ok(compareTags('v1.6.10', 'v1.6.9') > 0);
  assert.ok(compareTags('v1.6.1', 'v1.6.2') < 0);
  for (const tag of ['main', 'v1.7.0-rc.1', 'v1.6.2\nx=1', 'v01.6.2']) {
    assert.throws(() => compareTags(tag, 'v1.6.2'));
  }
  assert.throws(() => pinnedSha('HEAD'));
  const old = config('1.6.2');
  const next = config('1.6.3');
  checkIdentity(old, next, 'v1.6.3');
  assert.throws(() => checkIdentity(old, { ...next, identifier: 'other' }, 'v1.6.3'));
  next.plugins.updater.pubkey = 'not-ours';
  assert.throws(() => checkIdentity(old, next, 'v1.6.3'));
});

test('three-way update retains local edits, fork files and upstream binary changes', t => {
  const temp = sandbox(t);
  const base = setup();
  put('README.md', 'new docs');
  put('.github/workflows/guard-release.yml', 'upstream should not overwrite this');
  put('scripts/guard/sync.cjs', 'overwritten');
  put('source.txt', 'new\n2\n3\n4\n5\n6\n7\n8\n9\n');
  fs.writeFileSync('data.bin', Buffer.from([0, 1, 2, 255]));
  const next = commit('upstream');
  git('switch', '-qc', 'guard', base);
  put('source.txt', '1\n2\n3\n4\n5\n6\n7\n8\nlocal\n');
  put('README.md', 'fork docs');
  commit('fork');
  applyUpdate(base, next, path.join(temp, 'change.patch'));
  assert.equal(fs.readFileSync('README.md', 'utf8'), 'fork docs');
  assert.equal(fs.readFileSync('docs/README.upstream.md', 'utf8'), 'new docs');
  assert.equal(fs.readFileSync('scripts/guard/sync.cjs', 'utf8'), 'protected');
  assert.equal(fs.readFileSync('.github/workflows/guard-release.yml', 'utf8'), 'protected');
  assert.equal(fs.readFileSync('source.txt', 'utf8'), 'new\n2\n3\n4\n5\n6\n7\n8\nlocal\n');
  assert.deepEqual(fs.readFileSync('data.bin'), Buffer.from([0, 1, 2, 255]));
  assert.equal(git('diff', '--name-only'), '');
});

test('conflicts stop the merge, without advancing the checked out commit', t => {
  const temp = sandbox(t);
  const base = setup();
  put('source.txt', 'changed upstream');
  const next = commit('upstream');
  git('switch', '-qc', 'guard', base);
  put('source.txt', 'changed here');
  const before = commit('ours');
  const previous = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_STEP_SUMMARY = path.join(temp, 'details');
  try {
    assert.throws(() => applyUpdate(base, next, path.join(temp, 'conflict.patch')), /merge stopped/);
    assert.match(fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8'), /source\.txt/);
    assert.equal(git('rev-parse', 'HEAD'), before);
  } finally {
    if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = previous;
  }
});

test('validation and initial release use the unchanged main checkout', t => {
  const temp = sandbox(t);
  const base = setup();
  put('.guard-upstream.json', { tag: 'v1.6.2', commit: base });
  const current = commit('fork');
  const out = path.join(temp, 'output');
  prepare('validate', temp, out);
  assert.match(fs.readFileSync(out, 'utf8'), /changed=false[\s\S]*stage=false/);
  fs.writeFileSync(out, '');
  prepare('release-current', temp, out);
  assert.match(fs.readFileSync(out, 'utf8'), new RegExp('commit=' + current + '\\nversion=1.6.2\\nstage=true'));
  assert.throws(() => prepare('other', temp, out));
});

test('manifest is bound to this binary, signing key and signed app version', t => {
  sandbox(t);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const comment = 'timestamp:123\tfile:setup.exe\tversion:1.6.2';
  const exe = Buffer.from('MZfixture');
  const sig = sign(null, createHash('blake2b512').update(exe).digest(), privateKey);
  const global = sign(null, Buffer.concat([sig, Buffer.from(comment)]), privateKey);
  const wire = (id, bytes) => Buffer.concat([Buffer.from(id), bytes]).toString('base64');
  const encode = text => Buffer.from(text).toString('base64');
  const pub = encode('untrusted comment: fixture\n' + wire('Ed12345678', key));
  const signature = encode(['untrusted comment: test', wire('ED12345678', sig),
    'trusted comment: ' + comment, global.toString('base64')].join('\n'));
  assert.throws(() => verifyUpdate(Buffer.from('MZaltered'), signature, pub, '1.6.2'));
  assert.throws(() => verifyUpdate(exe, signature, pub, '1.6.3'));
  const name = 'Cockpit-Guard_1.6.2_x64-setup.exe';
  fs.writeFileSync(name, exe);
  fs.writeFileSync(name + '.sig', signature);
  fs.writeFileSync('Cockpit-Guard_1.6.2_x64-portable.zip', 'PKfixture');
  writeManifest('.', '1.6.2', pub);
  const manifest = JSON.parse(fs.readFileSync('latest.json', 'utf8'));
  assert.equal(manifest.platforms['windows-x86_64'].signature, signature);
  assert.ok(manifest.platforms['windows-x86_64-nsis'].url.endsWith('/v1.6.2/' + name));
  assert.equal(fs.readFileSync('SHA256SUMS.txt', 'utf8').trim().split('\n').length, 4);
});

test('detached, shallow checkout syncs a future tag and transports a one-parent candidate', t => {
  const temp = sandbox(t);
  const base = setup();
  put('package.json', { version: '1.6.3' });
  put('src-tauri/tauri.conf.json', config('1.6.3'));
  const next = commit('release');
  git('tag', '-a', 'v1.6.3', '-m', 'stable');
  const upstreamDir = process.cwd();
  const fork = path.join(temp, 'guard-main');
  fs.mkdirSync(fork);
  process.chdir(fork);
  setup();
  put('src-tauri/tauri.conf.json', { ...config('1.6.2'), productName: 'My own fork' });
  put('.guard-upstream.json', { tag: 'v1.6.2', commit: base });
  const main = commit('fork snapshot');
  const checkout = path.join(temp, 'checkout');
  const url = file => require('node:url').pathToFileURL(file).href;
  git('clone', '--quiet', '--depth=1', url(fork), checkout);
  process.chdir(checkout);
  git('checkout', '-q', '--detach');
  const out = path.join(temp, 'output');
  prepare('sync', temp, out, () => ({ tag_name: 'v1.6.3' }), url(upstreamDir));
  const candidate = git('rev-parse', 'HEAD');
  assert.equal(git('rev-parse', 'HEAD^'), main);
  const conf = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8'));
  assert.equal(conf.productName, 'My own fork');
  assert.equal(conf.version, '1.6.3');
  assert.equal(JSON.parse(fs.readFileSync('.guard-upstream.json', 'utf8')).commit, next);
  assert.match(fs.readFileSync(out, 'utf8'), /changed=true[\s\S]*stage=true/);
  process.chdir(fork);
  git('fetch', '--no-tags', path.join(temp, 'candidate.bundle'), 'refs/heads/guard-candidate');
  assert.equal(git('rev-parse', 'FETCH_HEAD'), candidate);
  assert.equal(git('rev-parse', 'HEAD'), main);
  assert.throws(() => mergeJson({ id: 'one' }, { id: 'two' }, { id: 'three' }), /tauri\.id/);
});

test('offline release rejects other branches, stale runs and altered Windows artifacts', t => {
  const { verifyRun, verifyInputs } = require('./release-local.cjs');
  const temp = sandbox(t);
  const head = { sha: setup(), parents: [] };
  const repo = 'shiyi1290-cmd/Cockpit-Guard';
  const run = { id: 42, repository: { full_name: repo }, head_repository: { full_name: repo },
    head_branch: 'main', head_sha: head.sha, path: '.github/workflows/guard-release.yml',
    event: 'workflow_dispatch', status: 'completed', conclusion: 'success', run_attempt: 2 };
  verifyRun(run, '42', head);
  for (const changes of [{ head_branch: 'other' }, { conclusion: 'failure' }, { head_sha: 'c'.repeat(40) },
    { event: 'pull_request' }, { head_repository: { full_name: 'example/not-guard' } }]) {
    assert.throws(() => verifyRun({ ...run, ...changes }, '42', head));
  }
  const dir = path.join(temp, 'input');
  put(path.join(dir, 'provenance.json'), { repo, commit: head.sha, base: head.sha,
    version: '1.6.2', run: '42', attempt: '2' });
  const files = ['Cockpit-Guard_1.6.2_x64-setup.exe', 'Cockpit-Guard_1.6.2_x64-portable.zip'];
  for (const name of files) put(path.join(dir, name), 'test');
  put(path.join(dir, 'SHA256SUMS.pending'), files.map(name =>
    createHash('sha256').update('test').digest('hex') + '  ' + name).join('\n'));
  assert.deepEqual(verifyInputs(dir, run, head, '1.6.2'), files);
  assert.throws(() => verifyInputs(dir, { ...run, run_attempt: 3 }, head, '1.6.2'));
  put(path.join(dir, files[0]), 'changed');
  assert.throws(() => verifyInputs(dir, run, head, '1.6.2'), /digest mismatch/);
});

test('only fast-forward promotion gets write access, never the build or signing key', () => {
  const workflow = fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/guard-release.yml'), 'utf8');
  assert.equal((workflow.match(/contents: write/g) || []).length, 1);
  assert.doesNotMatch(workflow, /TAURI_SIGNING_PRIVATE|secrets\.|gh release|pull_request|git push -f/);
  assert.match(workflow, /stage:\s+needs: \[prepare, frontend, rust, windows\]/);
  assert.match(workflow, /promote:\s+needs: \[prepare, stage\][\s\S]*contents: write[\s\S]*git push origin/);
});

test('production shell starts offline and the Guard binary has a distinct portable folder', (t) => {
  const repo = path.resolve(__dirname, '../..');
  const html = fs.readFileSync(path.join(repo, 'index.html'), 'utf8');
  assert.match(html, /<title>Cockpit Guard<\/title>/);
  assert.doesNotMatch(html, /<(?:link|script)\b[^>]+(?:src|href)=["']https?:\/\//i);
  const { buildWindowsPortableArchive } = require('../release/build_windows_portable.cjs');
  const tmp = sandbox(t);
  const releaseDir = path.join(tmp, 'release');
  put(path.join(releaseDir, 'cockpit-guard.exe'), 'fixture');
  put(path.join(releaseDir, 'cockpit-cli.exe'), 'cli');
  const zip = buildWindowsPortableArchive({ version: '1.6.2', releaseDir, outputDir: tmp });
  assert.equal(path.basename(zip), 'Cockpit-Guard_1.6.2_x64-portable.zip');
  assert.ok(fs.readFileSync(zip).includes(Buffer.from('Cockpit-Guard_1.6.2_x64-portable/cockpit-guard.exe')));
});
