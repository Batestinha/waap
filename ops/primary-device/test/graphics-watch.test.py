import json
from datetime import datetime
from pathlib import Path
import runpy
from types import SimpleNamespace
import unittest
from unittest.mock import patch


WATCHDOG = Path(__file__).resolve().parents[1] / 'host' / 'wabp-primary-graphics-watch'
SURFACE_ERROR = ('adb shell am exited 255: Exception occurred while executing start:\n'
                 'android.view.Surface$OutOfResourcesException: DEAD_OBJECT\n'
                 '\tat android.view.SurfaceControl.nativeCreate(Native Method)')


def viewport(at, outcome, detail=''):
    return json.dumps({'at': f'2026-12-21T02:{at}:00.000Z', 'op': 'viewport', 'outcome': outcome, 'detail': detail})


class GraphicsWatchTest(unittest.TestCase):
    def setUp(self):
        self.watch = runpy.run_path(str(WATCHDOG))

    def test_surface_failures_are_consecutive_and_from_current_boot(self):
        count = self.watch['surface_failures']
        boot = datetime.fromisoformat('2026-12-21T02:20:00+00:00').timestamp()
        previous = viewport('15', 'show-failed', SURFACE_ERROR)
        first = viewport('21', 'show-failed', SURFACE_ERROR)
        second = viewport('24', 'show-failed', SURFACE_ERROR)
        self.assertEqual(count([previous, first], boot), 1)
        self.assertEqual(count([previous, first, 'partial line', second], boot), 2)
        self.assertEqual(count([first, viewport('22', 'shown'), second], boot), 1)
        self.assertEqual(count([first, viewport('22', 'show-failed', 'Account unavailable'), second], boot), 1)

    def test_repeat_surface_fault_can_request_recovery_with_healthy_allocator_status(self):
        probe = self.watch['probe']
        for failures in (0, 1, 2):
            with self.subTest(failures=failures), patch.dict(probe.__globals__, {
                'active': lambda service: True,
                'sidecar_get': lambda endpoint: (200, {'state': 'ok'}),
                'recent_surface_failures': lambda now: failures,
            }):
                reason, adb = probe({}, 1000)
                self.assertIsNone(adb)
                if failures < 2:
                    self.assertIsNone(reason)
                else:
                    self.assertIn('2 consecutive opens', reason)

    def test_surface_faults_allow_the_same_boot_settling_time_as_allocator_faults(self):
        read_failures = self.watch['recent_surface_failures']
        with patch.dict(read_failures.__globals__, {
            'time': SimpleNamespace(monotonic=lambda: 1200),
            'run': lambda *args, **kwargs: SimpleNamespace(stdout='1000000000'),
        }):
            self.assertEqual(read_failures(1797810000), 0)


if __name__ == '__main__':
    unittest.main()
