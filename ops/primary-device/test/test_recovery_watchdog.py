import contextlib
import io
import pathlib
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch


SCRIPT = pathlib.Path(__file__).resolve().parents[1] / 'host/wabp-primary-graphics-watch'


class RecoveryWatchdogTest(unittest.TestCase):
    def setUp(self):
        self.main = runpy.run_path(str(SCRIPT))['main']
        self.watch = self.main.__globals__
        self.now = 50_000
        self.session = 'first-session'
        self.graphics = {'state': 'ok', 'error': 'ADB shell failed'}
        self.hello = {'device': {'reachable': False}, 'holder': None}
        self.backup = False
        self.restart = Mock(return_value=True)
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(self.watch, {
            'STATE': pathlib.Path(directory) / 'state.json',
            'PRESSURE': '',
            'time': Mock(wraps=self.watch['time'], time=lambda: self.now),
            'active': self.active,
            'sidecar_get': self.get,
            'run': lambda *args, **kwargs: subprocess.CompletedProcess(args, 0, stdout=self.session),
            'restart_android': self.restart,
        }))

    def active(self, unit):
        return unit != self.watch['BACKUP'] or self.backup

    def get(self, path):
        return 200, self.graphics if path == '/graphics' else self.hello

    def check(self, offset=0, *args):
        self.now += offset
        with patch('sys.argv', [str(SCRIPT), *args]), contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(self.main(), 0)
        return output.getvalue()

    def test_sustained_outage_uses_existing_restart_budget(self):
        self.check()
        self.check(120)
        self.restart.assert_not_called()
        self.assertIn('unreachable over ADB for 240 s', self.check(120))
        self.restart.assert_called_once()
        self.assertEqual(self.watch['read_state'](), {'restarts': [self.now]})

        self.check(120)
        self.check(120)
        self.assertIn('WARNING', self.check(120))
        self.assertNotIn('WARNING', self.check(120))
        self.restart.assert_called_once()

    def test_transient_outage_and_missing_evidence_clear_observation(self):
        for hello in ({'device': {'reachable': True, 'booted': False}}, {'device': {}}):
            with self.subTest(hello=hello):
                self.hello = {'device': {'reachable': False}}
                self.check()
                self.hello = hello
                self.check(120)
                self.assertEqual(self.watch['read_state'](), {})
        self.restart.assert_not_called()

    def test_new_session_and_missed_check_restart_observation(self):
        self.check()
        self.check(120)
        self.session = 'new-session'
        self.check(120)
        self.assertEqual(self.watch['read_state']()['adbOffline']['since'], self.now)
        self.check(360)
        self.assertEqual(self.watch['read_state']()['adbOffline']['since'], self.now)
        self.restart.assert_not_called()

    def test_backup_busy_and_recovered_device_block_restart(self):
        self.check()
        self.check(120)
        self.backup = True
        self.assertIn('a backup runs', self.check(120))
        self.backup = False
        self.hello['holder'] = 'journey'
        self.assertIn('the sidecar is running a step', self.check(120))

        with patch.dict(self.watch, {'sidecar_get': Mock(side_effect=[
                (200, self.graphics), (200, self.hello), (200, {'device': {'reachable': True}})])}):
            self.assertIn('no longer reports ADB offline', self.check(120))
        self.assertEqual(self.watch['read_state'](), {})
        self.restart.assert_not_called()

    def test_graphics_failure_uses_existing_trigger(self):
        self.graphics = {'state': 'failing', 'failures': 4, 'androidSeconds': 1700}
        self.assertIn('graphics buffers keep failing', self.check())
        self.restart.assert_called_once()

    def test_pressure_blocks_restart(self):
        self.check()
        self.check(120)
        pressure = self.watch['STATE'].parent / 'pressure.json'
        pressure.write_text('{"ioFullAvg10": 5}')
        with patch.dict(self.watch, {'PRESSURE': str(pressure)}):
            self.assertIn('host I/O pressure', self.check(120))
        self.restart.assert_not_called()

    def test_dry_run_does_not_change_state_or_restart(self):
        self.check()
        self.check(120)
        state = self.watch['read_state']()
        self.assertIn('would restart Android now', self.check(120, '--dry-run'))
        self.assertEqual(self.watch['read_state'](), state)
        self.restart.assert_not_called()


if __name__ == '__main__':
    unittest.main()
