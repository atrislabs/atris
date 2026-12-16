"""Run with python3 -B -m unittest discover -s test -p mac_idle_caches_test.py."""
from pathlib import Path
import os
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import mac_idle_caches as m

EMPTY = (set(), set())


class IdleCacheTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name).resolve()
        self.now = time.time() + 8 * m.HOUR

    def modules(self, name='ModuleCache'):
        path = self.base / name
        path.mkdir()
        (path / 'Swift.swiftmodule').write_bytes(b'x' * (9 << 20))
        return m.Target(path, 'modules', path)

    def sweep(self, *items, inventory=lambda: EMPTY, apply=True, pressure=True):
        return m.sweep(items, apply, pressure, inventory, self.now, lambda line: None)[0]

    def test_preview_idle_pressure_and_repeat(self):
        c = self.modules()
        self.assertEqual(self.sweep(c, apply=False), 1)
        self.assertEqual(self.sweep(c, pressure=False), 0)
        self.assertTrue(c.path.exists())
        self.assertEqual(self.sweep(c), 1)
        self.assertFalse(c.path.exists())
        self.assertEqual(self.sweep(c), 0)

    def test_data_links_and_recent_writes_block_removal(self):
        c = self.modules()
        f = c.path / '.env.local'
        f.write_text('keep')
        self.assertEqual(self.sweep(c), 0)
        f.unlink()
        outside = self.base / 'outside'
        outside.write_text('keep')
        link = c.path / 'x.pcm'
        link.symlink_to(outside)
        self.assertEqual(self.sweep(c), 0)
        link.unlink()
        path = self.base / 'linked'
        path.symlink_to(c.path)
        self.assertEqual(self.sweep(m.Target(path, 'modules', path)), 0)
        os.utime(c.path / 'Swift.swiftmodule', (self.now, self.now))
        self.assertEqual(self.sweep(c), 0)
        self.assertEqual(outside.read_text(), 'keep')

    def test_unknown_activity_build_or_new_open_file_keeps_cache(self):
        c = self.modules()
        with self.assertRaises(ValueError):
            self.sweep(c, inventory=self.fail_scan)
        self.assertEqual(self.sweep(c, inventory=lambda: (set(), {'swift-frontend'})), 0)
        scans = iter([EMPTY, EMPTY, ({str(c.path / 'x')}, set())])
        self.assertEqual(self.sweep(c, inventory=lambda: next(scans)), 0)
        self.assertTrue(c.path.exists())

    @staticmethod
    def fail_scan():
        raise ValueError('no inventory')

    def test_new_content_before_delete_survives(self):
        c = self.modules()
        def change():
            (c.path / 'x.pcm').write_text('new')
            return EMPTY
        self.assertEqual(self.sweep(c, inventory=change), 0)
        self.assertTrue(c.path.exists())

    def test_both_budget_limits(self):
        a, b = self.modules('first'), self.modules('second')
        with patch.object(m, 'MAX_ITEMS', 1):
            self.assertEqual(self.sweep(a, b, apply=False), 1)
        with patch.object(m, 'LIMIT', 12 << 20):
            self.assertEqual(self.sweep(a, b), 1)
        self.assertNotEqual(a.path.exists(), b.path.exists())

    def test_only_ignored_unlocked_registered_builds(self):
        repo = self.base / 'repo'
        def git(*args):
            subprocess.run(['git', '-C', repo, *args], check=True, capture_output=True)
        repo.mkdir()
        git('init')
        (repo / '.gitignore').write_text('.next/\n')
        git('add', '.gitignore')
        git('-c', 'user.email=test@example.org', '-c', 'user.name=test', '-c', 'commit.gpgsign=false',
            'commit', '-m', 'init')
        wt = self.base / 'side'
        git('worktree', 'add', '--detach', str(wt))
        p = wt / '.next/cache/turbopack'
        p.mkdir(parents=True)
        (p / '001.sst').write_bytes(b'x' * (9 << 20))
        c = m.Target(p, 'turbo', wt, True)
        self.assertEqual(self.sweep(c, apply=False), 1)
        (wt / '.gitignore').write_text('')
        self.assertEqual(self.sweep(c), 0)
        (wt / '.gitignore').write_text('.next/\n')
        git('worktree', 'lock', '--reason', 'initializing', str(wt))
        self.assertEqual(self.sweep(c), 0)
        self.assertTrue(p.exists())

    def test_archive_required_and_byte_identical(self):
        p = self.base / 'mac-arm64'
        app = p / 'Atris.app/Contents/MacOS/Atris'
        app.parent.mkdir(parents=True)
        app.write_bytes(b'a' * (9 << 20))
        item = m.Target(p, 'desktop', self.base)
        self.assertEqual(self.sweep(item), 0)
        z = self.base / 'Atris-1-arm64-mac.zip'
        with zipfile.ZipFile(z, 'w') as archive:
            archive.write(app, app.relative_to(p))
        app.write_bytes(b'b' * (9 << 20))
        self.assertEqual(self.sweep(item), 0)
        app.write_bytes(b'a' * (9 << 20))
        self.assertEqual(self.sweep(item), 1)
        self.assertTrue(z.exists())

    def test_last_scan_change_keeps_cache(self):
        item = self.modules()
        scans = iter([False, False, True])
        def scan():
            if next(scans):
                (item.path / 'notes').write_text('keep')
            return EMPTY
        self.assertEqual(self.sweep(item, inventory=scan), 0)
        self.assertTrue(item.path.exists())

    def test_hourly_gate_and_preview(self):
        state = self.base / 'state'
        with patch.object(m, 'STATE', state), patch.object(m, 'LOG', self.base / 'log'), \
                patch.object(m.sys, 'platform', 'darwin'), patch.object(m, 'run', return_value=b'/tmp'), \
                patch.object(m, 'sweep', return_value=(0, 0)) as sweep, patch('builtins.print'), \
                patch.object(m.sys, 'argv', ['cleaner', '--apply']):
            m.main()
            m.main()
            self.assertEqual(sweep.call_count, 1)
            original = state.read_bytes()
            with patch.object(m.sys, 'argv', ['cleaner', '--dry-run']):
                m.main()
            self.assertFalse(sweep.call_args.args[1])
            self.assertEqual(state.read_bytes(), original)
            with patch.object(m.time, 'time', return_value=time.time() + m.HOUR):
                m.main()
            self.assertEqual(sweep.call_count, 3)

    def test_general_temp_files_and_project_root_are_never_targets(self):
        workspace = self.base / 'arena'
        workspace.mkdir()
        temp = self.base / 'T'
        temp.mkdir()
        precious = temp / 'notes'
        precious.write_text('keep')
        targets = list(m.discover(workspace, self.base / 'DerivedData', temp, self.base / 'shared'))
        self.assertEqual(self.sweep(*targets, apply=False), 0)
        self.assertEqual(precious.read_text(), 'keep')


if __name__ == '__main__':
    unittest.main()
