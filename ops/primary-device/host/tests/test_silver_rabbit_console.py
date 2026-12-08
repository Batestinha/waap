"""The operator console's separate identities on the host: silver-rabbit-net applies the console's
requests (identity-policy.json) and reports back (identity-status.json); silver-rabbit-templates
reads [random] apps = "console". Run: python3 -I -B -m unittest discover -s ops/primary-device/host/tests
"""
import importlib.machinery
import importlib.util
import json
import os
import pathlib
import shutil
import tempfile
import unittest
from unittest import mock
import sys

sys.dont_write_bytecode = True  # the tools have no .py: no __pycache__ beside them

HOST = pathlib.Path(__file__).resolve().parent.parent
ROOT = pathlib.Path(tempfile.mkdtemp(prefix='silver-rabbit-console-'))
os.environ.update({
    'WABP_PRIMARY_DATA_PARENT': str(ROOT / 'parent'),
    'SILVER_RABBIT_NET_ETC': str(ROOT / 'etc'),
    'SILVER_RABBIT_NET_STATE': str(ROOT / 'state' / 'state.json'),
    'SILVER_RABBIT_NET_LOCK': str(ROOT / 'net.lock'),
    'SILVER_RABBIT_LOCK': str(ROOT / 'templates.lock'),
    'SILVER_RABBIT_TEMPLATES': str(ROOT / 'no-templates-here'),
})


def load(name, file):
    loader = importlib.machinery.SourceFileLoader(name, str(HOST / file))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(module)
    return module


net = load('silver_rabbit_net', 'silver-rabbit-net')
tpl = load('silver_rabbit_templates', 'silver-rabbit-templates')

CONFIG_DIR = net.SILVER_RABBIT
CONSOLE = ROOT / 'console'
REQUEST = 'a1b2c3d4e5f6a1b2c3d4e5f6'


def tearDownModule():
    shutil.rmtree(ROOT, ignore_errors=True)


class Base(unittest.TestCase):
    def setUp(self):
        for path in (ROOT / 'parent', ROOT / 'etc', ROOT / 'state', CONSOLE):
            shutil.rmtree(path, ignore_errors=True)
        CONFIG_DIR.mkdir(parents=True)
        (ROOT / 'etc').mkdir()
        CONSOLE.mkdir(mode=0o700)
        self.calls = []
        patches = [
            mock.patch.object(net, 'templates', side_effect=lambda *args: self.calls.append(('templates',) + args)),
            mock.patch.object(net, 'android_up', return_value=True),
            mock.patch.object(net, 'android', side_effect=lambda script, timeout=60: self.calls.append(('android', script))),
            mock.patch.object(net, 'log', side_effect=lambda message: None),
            mock.patch.object(tpl, 'log', side_effect=lambda message: None),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def config(self, **extra):
        values = {'enabled': True, 'when_full': 'refuse', 'system': 'host', 'console': str(CONSOLE),
                  'direct': ['com.whatsapp@0'], 'assign': {}}
        values.update(extra)
        lines = []
        for key, value in values.items():
            if key == 'assign':
                continue
            lines.append(f'{key} = {json.dumps(value)}')
        lines.append('[assign]')
        lines += [f'{json.dumps(key)} = {json.dumps(exit)}' for key, exit in values['assign'].items()]
        net.CONFIG.write_text('\n'.join(lines) + '\n')

    def use(self, apps='"console"'):
        (CONFIG_DIR / 'use.toml').write_text(f'[random]\nenabled = true\napps = {apps}\nexclude = []\n')

    def records(self, assignments):
        (CONFIG_DIR / 'random.json').write_text(json.dumps({'format': 3, 'assignments': assignments,
                                                            'previous': {}, 'previous_exit': {}}))

    def policy(self, apps, request=REQUEST, mode='until-full'):
        (CONSOLE / net.POLICY_FILE).write_text(json.dumps({'format': 1, 'request': request, 'writtenAt': 'x',
                                                           'mode': mode, 'apps': apps}))

    def status(self):
        return json.loads((CONSOLE / net.STATUS_FILE).read_text())

    def scope(self):
        return json.loads(net.CONSOLE_APPS.read_text())['apps']


DEVICE = {'since': 1, 'template': 'pixel_9a', 'fields': {'model': 'Pixel 9a'}}


class ConsolePass(Base):
    def setUp(self):
        super().setUp()
        self.config()
        self.use()
        # The owner's WhatsApp holds a bot (direct); user 10's WhatsApp, empty, has an identity and an exit.
        self.records({'com.whatsapp@0': dict(DEVICE), 'com.whatsapp@10': dict(DEVICE, exit='pt-lis-wg-201')})
        self.memo = {'on': True, 'up': ['es-mad-wg-101', 'pt-lis-wg-201', 'pt-lis-wg-202']}

    def test_applies_a_request_and_reports_it(self):
        self.policy({'com.whatsapp@10': {'identity': 'none'}, 'com.whatsapp.w4b@11': {'identity': 'own'},
                     'com.whatsapp@0': {'identity': 'none'}})
        net.console_pass(self.memo)
        # Before the first request the apps with a device are the console's: user 10's WhatsApp leaves,
        # Business on user 11 joins, and the direct bot stays whatever the request says.
        self.assertEqual(self.scope(), ['com.whatsapp.w4b@11', 'com.whatsapp@0'])
        self.assertIn(('templates', 'apply'), self.calls)
        # Business on user 11 has no identity yet: stopped, so it gets one at its next start.
        self.assertIn(('android', 'am force-stop --user 11 com.whatsapp.w4b'), self.calls)
        status = self.status()
        self.assertEqual(status['applied'], REQUEST)
        self.assertEqual(status['exits'], {'on': True, 'up': 3, 'free': 2, 'whenFull': 'refuse'})
        self.assertFalse(status['identities']['com.whatsapp@10']['inScope'])
        self.assertTrue(status['identities']['com.whatsapp.w4b@11']['inScope'])
        self.assertEqual(status['identities']['com.whatsapp@0'], {'inScope': True, 'device': True, 'exit': None,
                                                                 'direct': True, 'pinned': True, 'fresh': None})
        self.assertIsNone(status['problem'])
        # The same request again changes nothing.
        self.calls.clear()
        net.console_pass(self.memo)
        self.assertEqual(self.calls, [])

    def test_a_fresh_identity_rerolls_once(self):
        self.policy({'com.whatsapp@10': {'identity': 'own', 'fresh': 'tok-1'}})
        net.console_pass(self.memo)
        self.assertEqual(self.calls, [('templates', 'reroll', 'com.whatsapp@10')])
        self.assertEqual(self.status()['identities']['com.whatsapp@10']['fresh'], 'tok-1')
        self.calls.clear()
        self.policy({'com.whatsapp@10': {'identity': 'own', 'fresh': 'tok-1'}, 'com.whatsapp@11': {'identity': 'none'}},
                    request='b' * 24)
        net.console_pass(self.memo)
        self.assertNotIn(('templates', 'reroll', 'com.whatsapp@10'), self.calls)

    def test_without_apps_console_nothing_is_applied(self):
        self.use('["com.whatsapp", "com.whatsapp.w4b"]')
        self.policy({'com.whatsapp@10': {'identity': 'none'}})
        net.console_pass(self.memo)
        self.assertEqual(self.calls, [])
        status = self.status()
        self.assertIsNone(status['applied'])
        self.assertIn('"console"', status['problem'])
        self.assertFalse(net.CONSOLE_APPS.exists())

    def test_without_a_request_it_reports_only(self):
        net.console_pass(self.memo)
        self.assertEqual(self.calls, [])
        status = self.status()
        self.assertIsNone(status['applied'])
        self.assertTrue(status['identities']['com.whatsapp@10']['inScope'])
        self.assertEqual(status['identities']['com.whatsapp@10']['exit'], 'pt-lis-wg-201')

    def test_a_failed_apply_is_tried_again(self):
        self.policy({'com.whatsapp@10': {'identity': 'none'}})
        with mock.patch.object(net, 'templates', side_effect=net.Failed('silver-rabbit-templates apply failed (exit 1)')):
            net.console_pass(self.memo)
        status = self.status()
        self.assertIsNone(status['applied'])
        self.assertIn('not applied', status['problem'])
        net.console_pass(self.memo)
        self.assertEqual(self.status()['applied'], REQUEST)

    def test_exits_off_and_assigned_exits(self):
        self.config(assign={'com.whatsapp@11': 'es-mad-wg-101'})
        net.console_pass(self.memo)
        self.assertEqual(self.status()['exits']['free'], 1)
        net.console_pass({'on': False, 'up': []})
        self.assertEqual(self.status()['exits'], {'on': False, 'up': 0, 'free': 0, 'whenFull': 'refuse'})

    def test_blocked_system_traffic_is_a_problem_for_apps_without_identity(self):
        self.config(system='block', direct=[])
        self.policy({'com.whatsapp@10': {'identity': 'none'}})
        net.console_pass(self.memo)
        self.assertIn('system = "block"', self.status()['problem'])

    def test_off_without_the_console_setting(self):
        self.config(console='')
        self.policy({'com.whatsapp@10': {'identity': 'none'}})
        net.console_pass(self.memo)
        self.assertFalse((CONSOLE / net.STATUS_FILE).exists())
        self.assertEqual(self.calls, [])


class Policy(Base):
    def test_reads_a_request(self):
        self.policy({'com.whatsapp@10': {'identity': 'own', 'fresh': 'x_y-1'}})
        policy, problem = net.read_policy(str(CONSOLE))
        self.assertIsNone(problem)
        self.assertEqual(policy['apps'], {'com.whatsapp@10': {'identity': 'own', 'fresh': 'x_y-1'}})
        os.unlink(CONSOLE / net.POLICY_FILE)
        self.assertEqual(net.read_policy(str(CONSOLE)), (None, None))

    def test_refuses_what_is_not_a_request(self):
        for apps in ({'org.example@0': {'identity': 'own'}}, {'com.whatsapp': {'identity': 'own'}},
                     {'com.whatsapp@0': {'identity': 'maybe'}}, {'com.whatsapp@0': {'identity': 'own', 'extra': 1}},
                     {'com.whatsapp@0': {'identity': 'own', 'fresh': 'no spaces'}},
                     {f'com.whatsapp@{n}': {'identity': 'own'} for n in range(net.MAX_CONSOLE_APPS + 1)}):
            self.policy(apps)
            policy, problem = net.read_policy(str(CONSOLE))
            self.assertIsNone(policy)
            self.assertTrue(problem)
        self.policy({}, request='../x')
        self.assertIsNone(net.read_policy(str(CONSOLE))[0])

    def test_never_follows_a_link(self):
        target = ROOT / 'elsewhere.json'
        target.write_text(json.dumps({'format': 1, 'request': REQUEST, 'mode': 'never', 'apps': {}}))
        os.symlink(target, CONSOLE / net.POLICY_FILE)
        policy, problem = net.read_policy(str(CONSOLE))
        self.assertIsNone(policy)
        self.assertIn('does not open', problem)
        # A link where the report goes is replaced, and what it points at is left alone.
        target.write_text('kept')
        os.symlink(target, CONSOLE / net.STATUS_FILE)
        net.write_status(str(CONSOLE), {'format': 1})
        self.assertEqual(target.read_text(), 'kept')
        self.assertFalse((CONSOLE / net.STATUS_FILE).is_symlink())
        self.assertEqual(oct((CONSOLE / net.STATUS_FILE).stat().st_mode & 0o777), '0o644')

    def test_the_console_setting_is_an_absolute_path(self):
        self.config(console='relative/folder')
        with self.assertRaises(ValueError):
            net.settings()


class Templates(Base):
    def test_console_apps_are_seeded_from_the_devices_there_are(self):
        self.records({'com.whatsapp@0': dict(DEVICE), 'com.whatsapp@10': dict(DEVICE, exit='pt-lis-wg-201'),
                      'com.example@0': {'since': 1, 'template': None, 'fields': {}}})
        selection = {'random': {'apps': 'console'}}
        self.assertEqual(tpl.random_settings(dict(selection), seed=False)[1], ['com.whatsapp@0', 'com.whatsapp@10'])
        self.assertFalse(tpl.CONSOLE_APPS.exists())
        self.assertEqual(tpl.random_settings(dict(selection))[1], ['com.whatsapp@0', 'com.whatsapp@10'])
        self.assertEqual(json.loads(tpl.CONSOLE_APPS.read_text())['apps'], ['com.whatsapp@0', 'com.whatsapp@10'])
        # silver-rabbit-net reads the same list, and keeps it from here.
        self.assertEqual(net.console_scope({}), {'com.whatsapp@0', 'com.whatsapp@10'})
        tpl.CONSOLE_APPS.write_text(json.dumps({'format': 1, 'apps': ['com.whatsapp.w4b@11']}))
        self.assertEqual(tpl.random_settings(dict(selection))[1], ['com.whatsapp.w4b@11'])
        tpl.CONSOLE_APPS.write_text(json.dumps({'format': 1, 'apps': ['com.whatsapp']}))
        with self.assertRaises(ValueError):
            tpl.random_settings(dict(selection))


if __name__ == '__main__':
    unittest.main()
