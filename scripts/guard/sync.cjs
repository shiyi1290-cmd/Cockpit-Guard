'use strict';

// This file runs only from the trusted main checkout. No npm or candidate hooks run here.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');

const upstream = 'jlcodes99/cockpit-tools';
const remote = 'https://github.com/' + upstream + '.git';
const stamp = '.guard-upstream.json';
const tauri = 'src-tauri/tauri.conf.json';
const feed = 'https://github.com/shiyi1290-cmd/Cockpit-Guard/releases/latest/download/latest.json';
const reserved = ['.github', 'scripts/guard', stamp, 'README.md', 'docs/README.upstream.md',
  'scripts/release/release_workflow.test.cjs', tauri];
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

function version(tag) {
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) {
    throw new Error('Expected stable vX.Y.Z, received: ' + JSON.stringify(tag));
  }
  return tag.slice(1);
}
function compareTags(a, b) {
  const first = version(a).split('.').map(Number);
  const second = version(b).split('.').map(Number);
  return first[0] - second[0] || first[1] - second[1] || first[2] - second[2];
}
function pinnedSha(value) {
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error('Invalid upstream commit');
  return value;
}

function checkIdentity(before, after, tag) {
  const fields = c => [c.identifier, c.productName, c.plugins['deep-link'], c.plugins.updater];
  if (!isDeepStrictEqual(fields(before), fields(after)) ||
      after.identifier === 'com.jlcodes.cockpit-tools' || !after.plugins.updater.pubkey ||
      !isDeepStrictEqual(after.plugins.updater.endpoints, [feed])) {
    throw new Error('Application identity, signing public key, deep link or updater feed changed');
  }
  if (after.version !== version(tag)) throw new Error('Tauri version and upstream tag differ');
}

// The upstream version sits between the custom app name and identifier in the
// JSON file. Merge by field so this routine version bump is not a text conflict.
function mergeJson(base, ours, theirs, key = 'tauri') {
  if (isDeepStrictEqual(base, theirs) || isDeepStrictEqual(ours, theirs)) return ours;
  if (isDeepStrictEqual(base, ours)) return theirs;
  if ([base, ours, theirs].every(obj => obj && typeof obj === 'object' && !Array.isArray(obj))) {
    const names = new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)]);
    return Object.fromEntries([...names].map(k => [k, mergeJson(base[k], ours[k], theirs[k], key + '.' + k)])
      .filter(([, value]) => value !== undefined));
  }
  throw new Error('Conflicting update at ' + key + '; refusing to overwrite fork settings');
}

function applyUpdate(base, next, file) {
  pinnedSha(base);
  pinnedSha(next);
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', '--no-renames',
    '--output=' + file, base, next, '--', '.', ...reserved.map(p => ':(exclude)' + p)];
  git(...args);
  if (fs.statSync(file).size) {
    try {
      git('apply', '--3way', '--index', '--whitespace=nowarn', file);
    } catch (error) {
      const conflicts = git('diff', '--name-only', '--diff-filter=U');
      const report = 'Automatic merge stopped. No branch or release was updated.\n' +
        (conflicts || 'See git apply diagnostics.') + '\n';
      if (process.env.GITHUB_STEP_SUMMARY) {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### Merge conflict\n\n' +
          report.trim().split('\n').map(line => '    ' + line).join('\n') + '\n');
      }
      throw new Error(report, { cause: error });
    }
  }
  const confAt = sha => JSON.parse(git('show', sha + ':' + tauri));
  const merged = mergeJson(confAt(base), read(tauri), confAt(next));
  fs.writeFileSync(tauri, JSON.stringify(merged, null, 2) + '\n');
  git('add', '--', tauri);
  // The upstream README is retained separately; never replace the fork's front page.
  fs.writeFileSync('docs/README.upstream.md',
    execFileSync('git', ['show', next + ':README.md'], { maxBuffer: 8 * 1024 * 1024 }));
  git('add', '--', 'docs/README.upstream.md');
}

function latest() {
  return JSON.parse(execFileSync('gh', ['api', 'repos/' + upstream + '/releases/latest'],
    { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }));
}

function prepare(mode, temp, output, getRelease = latest, upstreamUrl = remote) {
  if (!['validate', 'release-current', 'sync'].includes(mode)) throw new Error('Invalid mode');
  if (git('status', '--porcelain')) throw new Error('Expected a clean main checkout');
  const current = read(stamp);
  const original = read(tauri);
  const base = pinnedSha(git('rev-parse', 'HEAD'));
  pinnedSha(current.commit);
  version(current.tag);
  let tag = current.tag;
  let commit = base;
  if (mode === 'sync') {
    const release = getRelease();
    if (release.draft || release.prerelease) throw new Error('Not a stable release');
    tag = release.tag_name;
    const change = compareTags(tag, current.tag);
    if (change < 0) throw new Error('Refusing upstream downgrade');
    if (!change) {
      console.log('Up to date at ' + tag + '; no build or publication.');
      fs.appendFileSync(output, 'build=false\n');
      return;
    }
    git('fetch', '--no-tags', '--depth=1', upstreamUrl, current.commit);
    git('fetch', '--no-tags', '--depth=1', upstreamUrl, 'refs/tags/' + tag);
    const target = pinnedSha(git('rev-parse', 'FETCH_HEAD^{commit}'));
    applyUpdate(current.commit, target, path.join(temp, 'upstream.patch'));
    fs.writeFileSync(stamp, JSON.stringify({ tag, commit: target }, null, 2) + '\n');
    git('add', '--', stamp);
    git('switch', '-c', 'guard-candidate');
    git('-c', 'user.name=github-actions[bot]', '-c',
      'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'commit', '-m', 'Sync Cockpit Tools ' + tag + ' (' + target + ')');
    commit = pinnedSha(git('rev-parse', 'HEAD'));
    git('bundle', 'create', path.join(temp, 'candidate.bundle'), 'refs/heads/guard-candidate', '^' + base);
  }
  checkIdentity(original, read(tauri), tag);
  if (read('package.json').version !== version(tag)) throw new Error('Unexpected package version');
  if (git('status', '--porcelain')) throw new Error('Uncommitted candidate changes');
  console.log('Validated candidate ' + commit + ' for ' + tag);
  fs.appendFileSync(output, [
    'build=true', 'changed=' + (commit !== base), 'commit=' + commit,
    'version=' + version(tag), 'stage=' + (mode !== 'validate'), '',
  ].join('\n'));
}

if (require.main === module) {
  prepare(process.argv[2], process.env.RUNNER_TEMP, process.env.GITHUB_OUTPUT);
}
module.exports = { applyUpdate, compareTags, checkIdentity, feed, mergeJson, pinnedSha, prepare, version };
