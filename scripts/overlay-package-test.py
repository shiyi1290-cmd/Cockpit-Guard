from pathlib import Path
import importlib.util
import hashlib
import json
import os
import subprocess
import tempfile
import unittest
import struct
from zipfile import ZipFile

spec = importlib.util.spec_from_file_location('package', Path(__file__).with_name('overlay-package.py'))
pkg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pkg)


def fake_pe():
    buf = bytearray(256)
    buf[:2] = b'MZ'
    struct.pack_into('<I', buf, 60, 80)
    buf[80:86] = b'PE\0\0\x64\x86'
    buf[102] = 2
    buf[104:106] = b'\x0b\x02'
    return bytes(buf)


class PortableTests(unittest.TestCase):
    def fixture(self, extra='', cli=True):
        folder = Path(tempfile.mkdtemp(prefix='guard-portable-'))
        prefix = 'Cockpit.Tools_1.6.3_x64-portable/'
        with ZipFile(folder / 'Cockpit-Tools-Guard_1.6.3_x64-portable.zip', 'w') as z:
            z.writestr(prefix + 'cockpit-tools.exe', fake_pe())
            if cli:
                z.writestr(prefix + 'cockpit-cli-bundled.exe', fake_pe())
            z.writestr(prefix + 'resources/test.png', b'fixture')
            if extra:
                z.writestr(prefix + extra, b'fixture')
        return folder

    def verify(self, folder, expected=None):
        pkg.verify(folder, '1.6.3', '1'*40, '2'*40, '3'*64, 'owner/fixture', expected or pkg.resource_sha({}))

    def test_manifest_is_bound_to_zip_and_overlay_channel(self):
        folder = self.fixture()
        self.verify(folder)
        data = json.loads((folder/'overlay.json').read_text())
        self.assertEqual(data['tag'], 'overlay-v1.6.3')
        self.assertEqual(data['sha256'], hashlib.sha256((folder/data['file']).read_bytes()).hexdigest())
        self.assertEqual((folder/'SHA256SUMS.txt').read_text(), data['sha256']+'  '+data['file']+'\n')
        self.assertNotIn('/latest/', data['url'])

    def test_25_resources_at_runtime_paths_and_digest_mismatch(self):
        tree = Path(tempfile.mkdtemp(prefix='guard-resources-'))
        (tree/'src-tauri').mkdir()
        mapping = {}
        for i in range(25):
            name = f'menu-{i}.png'
            (tree/name).write_bytes(name.encode())
            mapping['../'+name] = 'native-menu-icons/'+name
        (tree/'src-tauri/tauri.conf.json').write_text(json.dumps({'bundle': {'resources': mapping}}))
        folder = self.fixture()
        archive = next(folder.glob('*.zip'))
        _, expected = pkg.resources(tree)
        with self.assertRaises(ValueError):
            self.verify(folder, expected)
        pkg.add_resources(tree, archive, '1.6.3', expected)
        with self.assertRaises(ValueError):
            self.verify(folder, 'f'*64)
        self.verify(folder, expected)
        self.assertEqual(json.loads((folder/'overlay.json').read_text())['resourceCount'], 25)

    def test_not_an_amd64_executable(self):
        folder = self.fixture()
        archive = next(folder.glob('*.zip'))
        with ZipFile(archive, 'a') as z:
            z.writestr('Cockpit.Tools_1.6.3_x64-portable/fake.dll', b'MZ')
        with self.assertRaises(ValueError):
            self.verify(folder)

    def test_empty_portable_marker_only(self):
        folder = self.fixture()
        with ZipFile(next(folder.glob('*.zip')), 'a') as z:
            z.writestr('Cockpit.Tools_1.6.3_x64-portable/cockpit-portable', b'')
        self.verify(folder)
        with self.assertRaises(ValueError):
            self.verify(self.fixture('cockpit-portable'))

    @unittest.skipUnless(os.environ.get('CANDIDATE_APP'), 'requires isolated upstream checkout')
    def test_candidate_zip_layout_before_native_compilation(self):
        root = Path(os.environ['CANDIDATE_APP']).resolve()
        version = json.loads((root/'package.json').read_text(encoding='utf8'))['version']
        with tempfile.TemporaryDirectory(prefix='guard-layout-') as tmp:
            release, output = Path(tmp)/'release', Path(tmp)/'out'
            release.mkdir()
            for name in ['cockpit-tools.exe', 'cockpit-cli.exe', 'WebView2Loader.dll']:
                (release/name).write_bytes(fake_pe())
            subprocess.run(['node', 'scripts/release/build_windows_portable.cjs',
                            '--release-dir', release, '--output-dir', output, '--version', version],
                           cwd=root, check=True, timeout=30)
            archive = output / f'Cockpit-Tools-Guard_{version}_x64-portable.zip'
            (output/f'Cockpit.Tools_{version}_x64-portable.zip').rename(archive)
            _, expected = pkg.resources(root)
            pkg.add_resources(root, archive, version, expected)
            digest = pkg.verify(output, version, '1'*40, '2'*40, '3'*64, 'owner/fixture', expected, release)
            self.assertEqual(digest, pkg.verify(output, version, '1'*40, '2'*40, '3'*64,
                                               'owner/fixture', expected))

    def test_unsafe_payload_or_missing_cli_rejected(self):
        for name in ['../escape', 'resources/account.sqlite', 'resources/private.key', 'setup.exe', 'resources/src.rs']:
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.verify(self.fixture(name))
        with self.assertRaises(ValueError):
            self.verify(self.fixture(cli=False))


if __name__ == '__main__':
    unittest.main()
