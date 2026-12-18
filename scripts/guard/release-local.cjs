'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { version, pinnedSha, checkIdentity } = require('./sync.cjs');
const { writeManifest } = require('./manifest.cjs');

const repo = 'shiyi1290-cmd/Cockpit-Guard';
const workflow = '.github/workflows/guard-release.yml';
const text = (cmd, args) => execFileSync(cmd, args, {
  encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
}).trim();
const gh = (...args) => text('gh', args);
const api = suffix => JSON.parse(gh('api', 'repos/' + repo + '/' + suffix));
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const assert = (ok, msg) => { if (!ok) throw new Error(msg); };

function verifyRun(run, runId, head) {
  assert(/^\d+$/.test(runId) && String(run.id) === runId &&
    run.repository.full_name === repo && run.head_repository.full_name === repo &&
    run.head_branch === 'main' && run.path === workflow &&
    ['schedule', 'workflow_dispatch'].includes(run.event) &&
    run.status === 'completed' && run.conclusion === 'success',
  'Expected a successful Cockpit-Guard main workflow run');
  assert(pinnedSha(head.sha) === text('git', ['rev-parse', 'HEAD']),
    'Local HEAD differs from main; fast-forward and inspect it before signing');
  assert(run.head_sha === head.sha || (head.parents.length === 1 && head.parents[0].sha === run.head_sha),
    'The run is not for HEAD or its promoted candidate');
}

function verifyInputs(input, run, head, appVersion) {
  const meta = json(path.join(input, 'provenance.json'));
  assert(meta.repo === repo && meta.commit === head.sha && meta.base === run.head_sha &&
    meta.version === appVersion && meta.run === String(run.id) && meta.attempt === String(run.run_attempt),
  'Artifact provenance does not match this successful run and HEAD');
  version('v' + appVersion);
  const prefix = 'Cockpit-Guard_' + appVersion + '_x64-';
  const files = [prefix + 'setup.exe', prefix + 'portable.zip'];
  const expected = [...files, 'SHA256SUMS.pending', 'provenance.json'].sort();
  assert(fs.readdirSync(input).sort().join('\n') === expected.join('\n'), 'Unexpected build contents');
  const sums = fs.readFileSync(path.join(input, 'SHA256SUMS.pending'), 'utf8').trim().split(/\r?\n/);
  for (const name of files) {
    const file = path.join(input, name);
    assert(fs.lstatSync(file).isFile() && sums.includes(hash(file) + '  ' + name),
      'Artifact digest mismatch: ' + name);
  }
  return files;
}

function publish(id, head, appVersion, signed) {
  const tag = 'v' + appVersion;
  const releases = JSON.parse(gh('api', '--paginate', '--slurp',
    'repos/' + repo + '/releases?per_page=100')).flat();
  const existing = releases.find(release => release.tag_name === tag);
  assert(!existing || (existing.draft && existing.target_commitish === head.sha),
    'Refusing to replace a public release or a different draft');
  const names = fs.readdirSync(signed);
  const args = ['--repo', repo];
  if (!existing) {
    const tags = JSON.parse(gh('api', '--paginate', '--slurp',
      'repos/' + repo + '/tags?per_page=100')).flat();
    assert(!tags.some(item => item.name === tag), 'Tag already exists');
    gh('release', 'create', tag, ...args, '--draft', '--target', head.sha,
      '--title', 'Cockpit Guard ' + appVersion, '--notes',
      'Cockpit Tools ' + tag + ' 非官方衍生版，内嵌糖果质量守护。Windows x64。构建 #' + id +
      '。安装前可按 SHA256SUMS.txt 核对下载文件。');
  }
  gh('release', 'upload', tag, ...args, '--clobber', ...names.map(n => path.join(signed, n)));
  const draft = JSON.parse(gh('release', 'view', tag, ...args, '--json', 'databaseId,isDraft,targetCommitish'));
  assert(draft.isDraft && draft.targetCommitish === head.sha, 'Unexpected draft target');
  const assets = api('releases/' + draft.databaseId + '/assets');
  assert(assets.length === 5 && names.length === 5 && names.every(name =>
    assets.some(a => a.state === 'uploaded' && a.name === name && a.digest === 'sha256:' + hash(path.join(signed, name)))),
  'Draft assets incomplete or digest mismatch; no publication');
  assert(api('commits/main').sha === head.sha, 'main moved during upload; draft retained');
  gh('release', 'edit', tag, ...args, '--draft=false', '--prerelease=false', '--latest');
  const published = api('releases/latest');
  assert(published.tag_name === tag && !published.draft && !published.prerelease,
    'Release was submitted, but latest is not yet confirmed');
  console.log(published.html_url);
}

function main(action, id, folder) {
  assert(/^\d+$/.test(id) && ['download', 'publish'].includes(action), 'Invalid run ID or action');
  assert(!text('git', ['status', '--porcelain', '--untracked-files=no']), 'Tracked working tree changes');
  const input = path.join(folder, 'input');
  const signed = path.join(folder, 'signed');
  const head = api('commits/main');
  const run = api('actions/runs/' + id);
  verifyRun(run, id, head);
  const cfg = json('src-tauri/tauri.conf.json');
  const appVersion = json('package.json').version;
  checkIdentity(cfg, cfg, 'v' + appVersion);
  if (action === 'download') {
    gh('run', 'download', id, '--repo', repo, '--name', 'guard-signing-input', '--dir', input);
  }
  const files = verifyInputs(input, run, head, appVersion);
  if (action === 'download') {
    fs.mkdirSync(signed);
    for (const name of files) fs.copyFileSync(path.join(input, name), path.join(signed, name));
    console.log(appVersion);
  } else {
    assert(files.every(name => hash(path.join(signed, name)) === hash(path.join(input, name))),
      'Signing input changed after download');
    writeManifest(signed, appVersion, cfg.plugins.updater.pubkey);
    publish(id, head, appVersion, signed);
  }
}

if (require.main === module) main(...process.argv.slice(2));
module.exports = { verifyRun, verifyInputs };
