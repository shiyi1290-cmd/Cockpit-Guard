'use strict';

// Verify both Minisign signatures, including Tauri's version-bound trusted comment.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, createPublicKey, verify } = require('node:crypto');
const { version } = require('./sync.cjs');
const lines = text => Buffer.from(text.trim(), 'base64').toString('utf8').trim().split(/\r?\n/);

function verifyUpdate(file, signature, publicKey, appVersion) {
  const pub = Buffer.from(lines(publicKey)[1], 'base64');
  const [, data, comment, global] = lines(signature);
  const sig = Buffer.from(data, 'base64');
  if (pub.length !== 42 || sig.length !== 74 || sig.subarray(0, 2).toString() !== 'ED' ||
      !pub.subarray(2, 10).equals(sig.subarray(2, 10))) throw new Error('Unexpected updater key');
  const key = createPublicKey({ type: 'spki', format: 'der', key: Buffer.concat([
    Buffer.from('302a300506032b6570032100', 'hex'), pub.subarray(10),
  ]) });
  const digest = createHash('blake2b512').update(file).digest();
  if (!verify(null, digest, key, sig.subarray(10))) throw new Error('Invalid package signature');
  if (!comment.startsWith('trusted comment: ') || !comment.split('\t').includes('version:' + appVersion) ||
      !verify(null, Buffer.concat([sig.subarray(10), Buffer.from(comment.slice(17))]),
        key, Buffer.from(global, 'base64'))) throw new Error('Invalid signed version');
}

function writeManifest(dir, appVersion, publicKey) {
  version('v' + appVersion);
  const prefix = 'Cockpit-Guard_' + appVersion + '_x64-';
  const installer = prefix + 'setup.exe';
  const portable = prefix + 'portable.zip';
  const contents = name => fs.readFileSync(path.join(dir, name));
  const expected = [installer, installer + '.sig', portable];
  if (fs.readdirSync(dir).sort().join('\n') !== expected.sort().join('\n')) {
    throw new Error('Unexpected release asset list');
  }
  const signature = contents(installer + '.sig').toString().trim();
  const exe = contents(installer);
  if (exe.subarray(0, 2).toString() !== 'MZ' || contents(portable).subarray(0, 2).toString() !== 'PK') {
    throw new Error('Malformed Windows build');
  }
  verifyUpdate(exe, signature, publicKey, appVersion);
  const windows = { signature, url: 'https://github.com/shiyi1290-cmd/Cockpit-Guard/releases/download/v' +
    appVersion + '/' + installer };
  const manifest = {
    version: appVersion, pub_date: new Date().toISOString(),
    notes: 'Cockpit Guard ' + appVersion + ' · 内嵌糖果质量守护。基于 Cockpit Tools v' + appVersion + '。',
    platforms: { 'windows-x86_64': windows, 'windows-x86_64-nsis': windows },
  };
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const checksums = [...expected, 'latest.json'].map(name =>
    createHash('sha256').update(contents(name)).digest('hex') + '  ' + name);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), checksums.join('\n') + '\n');
}

if (require.main === module) {
  const config = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8'));
  writeManifest(process.argv[2], process.argv[3], config.plugins.updater.pubkey);
}
module.exports = { verifyUpdate, writeManifest };
