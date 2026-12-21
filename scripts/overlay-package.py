"""Complete Tauri's Windows resource layout, then validate the ZIP without extraction."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import struct
import sys
from zipfile import ZIP_DEFLATED, ZipFile

HOSTS = {'cockpit-tools.exe', 'cockpit_tools.exe', 'cockpit.tools.exe', 'cockpit tools.exe'}
CLI = 'cockpit-cli-bundled.exe'
RESOURCE_DIRS = ('native-menu-icons/', 'licenses/', 'scripts/')


def resource_sha(hashes):
    return hashlib.sha256(json.dumps(hashes, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def resources(root):
    config = root / 'src-tauri/tauri.conf.json'
    entries = json.loads(config.read_text(encoding='utf8'))['bundle']['resources']
    if not isinstance(entries, dict) or len(entries) < 25:
        raise ValueError('Unexpected Tauri resource map; review before release')
    files = {}
    for source, dest in entries.items():
        path = (config.parent/source).resolve(strict=True)
        path.relative_to(root.resolve())
        if (not dest.startswith(RESOURCE_DIRS) or ':' in dest or '\\' in dest or
                '..' in PurePosixPath(dest).parts or dest in files or not path.is_file() or
                path.stat().st_size > 16*1024*1024):
            raise ValueError('Unexpected Tauri resource path')
        files[dest] = path
    hashes = {name: hashlib.sha256(path.read_bytes()).hexdigest() for name, path in files.items()}
    return files, resource_sha(hashes)


def add_resources(root, archive, version, expected):
    files, digest = resources(root)
    if digest != expected:
        raise ValueError('Windows resource input differs from the pinned tree')
    with ZipFile(archive, 'a', compression=ZIP_DEFLATED) as z:
        for dest, path in files.items():
            name = f'Cockpit.Tools_{version}_x64-portable/' + dest
            if name not in z.namelist():
                z.write(path, name)
    print(f'Included {len(files)} mapped Tauri resources at Windows runtime paths')


def binary_digest(z, name):
    with z.open(name) as stream:
        header = stream.read(64)
        if len(header) < 64 or header[:2] != b'MZ':
            raise ValueError('Not a Windows binary')
        offset = struct.unpack_from('<I', header, 60)[0]
        if not 64 <= offset <= 4*1024*1024:
            raise ValueError('Invalid PE offset')
        stream.seek(offset)
        pe = stream.read(26)
        if (len(pe) != 26 or pe[:6] != b'PE\0\0\x64\x86' or pe[24:] != b'\x0b\x02' or
                not struct.unpack_from('<H', pe, 22)[0] & 2):
            raise ValueError('Expected an executable AMD64 PE32+ image')
        stream.seek(0)
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def verify(folder, version, commit, tree, patch, repository, expected, local_release=None):
    if not re.fullmatch(r'(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)', version):
        raise ValueError('Invalid package version')
    if not all(re.fullmatch('[0-9a-f]{40}', value) for value in (commit, tree)):
        raise ValueError('Invalid Git provenance')
    if not re.fullmatch('[0-9a-f]{64}', patch):
        raise ValueError('Invalid patch digest')
    name = f'Cockpit-Tools-Guard_{version}_x64-portable.zip'
    archive = folder / name
    if archive.is_symlink() or not archive.is_file() or sorted(folder.iterdir()) != [archive]:
        raise ValueError('Expected exactly one regular portable ZIP')
    prefix = f'Cockpit.Tools_{version}_x64-portable/'
    with ZipFile(archive) as z:
        entries = z.infolist()
        if not entries or len(entries) > 20000 or sum(e.file_size for e in entries) > 2 * 1024**3:
            raise ValueError('Unexpected bundle size')
        names, mapped, binaries = set(), {}, {}
        for entry in entries:
            path = entry.filename
            if (not path.startswith(prefix) or '\\' in path or ':' in path or
                    '..' in PurePosixPath(path).parts or path.casefold() in names or
                    (entry.external_attr >> 16) & 0o170000 == 0o120000):
                raise ValueError('Unsafe portable ZIP member')
            names.add(path.casefold())
            dest = path[len(prefix):]
            rel = dest.casefold()
            # Upstream 1.6.5 uses this exact empty file for portable-mode detection.
            if dest == 'cockpit-portable' and entry.file_size == 0 and not entry.is_dir():
                continue
            if (not (rel.startswith(RESOURCE_DIRS + ('resources/',)) or rel.endswith('.dll')
                     or rel in HOSTS | {CLI, 'readme.txt'}) or
                    rel.endswith(('.key', '.pfx', '.pem', '.sqlite', '.sqlite3', '.env', '.rs', '.patch'))):
                raise ValueError(f'Unexpected portable ZIP content: {dest!r}')
            if rel.startswith(RESOURCE_DIRS):
                if entry.file_size > 16 * 1024**2:
                    raise ValueError('Resource too large')
                mapped[dest] = hashlib.sha256(z.read(entry)).hexdigest()
            if rel in HOSTS | {CLI} or rel.endswith('.dll'):
                binaries[dest] = binary_digest(z, path)
                if local_release:
                    original = local_release / ('cockpit-cli.exe' if rel == CLI else dest)
                    with original.open('rb') as f:
                        if hashlib.file_digest(f, 'sha256').hexdigest() != binaries[dest]:
                            raise ValueError('Packaged binary differs from the Windows build')
        if CLI not in binaries or len([n for n in binaries if n.lower() in HOSTS]) != 1:
            raise ValueError('Missing Windows desktop binary or bundled CLI')
        if resource_sha(mapped) != expected:
            raise ValueError('A mapped resource is absent or changed')
        if z.testzip() is not None:
            raise ValueError('ZIP integrity check failed')
    with archive.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    tag = 'overlay-v' + version
    metadata = dict(version=version, tag=tag, commit=commit, tree=tree, patchSha256=patch,
                    file=name, sha256=digest, binarySha256=binaries, resourcesSha256=expected,
                    resourceCount=len(mapped),
                    url=f'https://github.com/{repository}/releases/download/{tag}/{name}')
    if not local_release:
        (folder/'overlay.json').write_text(json.dumps(metadata, indent=2)+'\n', encoding='utf8')
        (folder/'SHA256SUMS.txt').write_text(digest+'  '+name+'\n', encoding='utf8')
    print(f'Verified {name} / SHA256 {digest} / {len(mapped)} mapped resources')
    return digest


if __name__ == '__main__':
    mode = sys.argv[1]
    if mode == 'pin':
        files, digest = resources(Path('app'))
        with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf8') as output:
            output.write(f'resources={digest}\n')
        print(f'Pinned {len(files)} resources / {digest}')
    elif mode in ('windows', 'verify'):
        pin = json.loads(Path('overlay/base.json').read_text(encoding='utf8'))
        folder = Path(sys.argv[2])
        version = os.environ['TAG'].removeprefix('v')
        expected = os.environ['RESOURCES']
        release = None
        if mode == 'windows':
            release = Path('app/target/x86_64-pc-windows-msvc/release')
            add_resources(Path('app'), folder/f'Cockpit-Tools-Guard_{version}_x64-portable.zip', version, expected)
        digest = verify(folder, version, os.environ['COMMIT'], os.environ['TREE'],
                        pin['patchSha256'], os.environ['GITHUB_REPOSITORY'], expected, release)
        if mode == 'windows':
            with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf8') as output:
                output.write(f'zipsha={digest}\n')
        elif digest != os.environ['ZIP_SHA']:
            raise ValueError('Downloaded artifact differs from the verified Windows ZIP')
    else:
        raise ValueError('Expected pin, windows or verify')
