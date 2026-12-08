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


try:
    import cryptography  # noqa: F401  (on the host: python3-cryptography)
    HAVE_CRYPTO = True
except ImportError:
    HAVE_CRYPTO = False

PEER = ('[Interface]\nAddress = 10.64.1.2/32\nDNS = 10.64.0.1\n\n[Peer]\n'
        'PublicKey = ' + 'B' * 42 + 'A=\nAllowedIPs = 0.0.0.0/0\nEndpoint = 198.51.100.7:51820\n')
PRIVATE = 'A' * 43 + '='
HOST_MADE = 'C' * 42 + 'E='


def seal(text, request_id, name):
    """As the console seals a config (primaryDeviceExits.ts)."""
    import base64
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    host = X25519PublicKey.from_public_bytes(net.seal_key()[1])
    ephemeral = X25519PrivateKey.generate()
    epk = ephemeral.public_key().public_bytes_raw()
    key = HKDF(algorithm=hashes.SHA256(), length=32, salt=epk + host.public_bytes_raw(), info=net.SEAL_INFO) \
        .derive(ephemeral.exchange(host))
    nonce = os.urandom(12)
    sealed = AESGCM(key).encrypt(nonce, text.encode(), f'{request_id}:{name}'.encode())
    return {'alg': 'x25519-hkdf-sha256-aes256gcm', 'epk': base64.b64encode(epk).decode(),
            'nonce': base64.b64encode(nonce).decode(), 'ct': base64.b64encode(sealed).decode()}


class Exits(Base):
    def setUp(self):
        super().setUp()
        self.config(assign={'com.whatsapp@11': 'es-mad-wg-101'})
        self.use()
        self.records({'com.whatsapp@10': dict(DEVICE, exit='pt-lis-wg-201')})
        net.EXITS.mkdir(mode=0o700)
        for name in ('es-mad-wg-101', 'pt-lis-wg-201', 'spare'):
            (net.EXITS / f'{name}.conf').write_text(PEER.replace('[Interface]\n', f'[Interface]\nPrivateKey = {PRIVATE}\n'))
            os.chmod(net.EXITS / f'{name}.conf', 0o600)
        shutil.rmtree(net.HOST_KEYS, ignore_errors=True)

        def sh(*command, input=None, netns=None, check=True):
            if command[:2] == ('wg', 'genkey'):
                return HOST_MADE + '\n'
            if command[:2] == ('wg', 'pubkey'):
                return 'P' * 43 + '=\n'
            return ''
        patch = mock.patch.object(net, 'sh', side_effect=sh)
        patch.start()
        self.addCleanup(patch.stop)

    def request(self, request_id, **body):
        folder = CONSOLE / net.EXIT_REQUESTS
        folder.mkdir(exist_ok=True)
        (folder / f'{request_id}.json').write_text(json.dumps(dict({'format': 1, 'id': request_id}, **body)))

    def results(self):
        return self.status()['requests']

    def test_the_config_keeps_its_lines_and_comments(self):
        text = ('enabled = true\nwhen_full = "refuse"\nsystem = "host"\n\n[assign]\n# by hand\n'
                '"com.whatsapp@10" = "pt-lis-wg-201"\n')
        edited = net.edit_config(text, {'when_full': 'share', 'assign': {'com.whatsapp@11': 'spare'}})
        self.assertEqual(edited, 'enabled = true\nwhen_full = "share"\nsystem = "host"\n\n[assign]\n# by hand\n'
                                 '"com.whatsapp@11" = "spare"\n')
        self.assertIn('[assign]\n"com.whatsapp@0" = "x"', net.edit_config('enabled = true\n', {'assign': {'com.whatsapp@0': 'x'}}))
        for change in ({'system': 'block'}, {'direct': []}, {}, {'assign': {'com.whatsapp': 'x'}}, {'when_full': 'maybe'}):
            with self.assertRaises(ValueError):
                net.edit_config(text, change)

    def test_a_key_made_by_the_host_then_the_providers_config_without_one(self):
        self.request('1700000000000-a', op='key', name='lisbon-3')
        net.console_pass({'on': True, 'up': []})
        result = self.results()['1700000000000-a']
        self.assertTrue(result['ok'], result)
        self.assertIn('P' * 43 + '=', result['message'])
        self.assertEqual(self.status()['keys'], {'lisbon-3': 'P' * 43 + '='})
        self.assertEqual(oct((net.HOST_KEYS / 'lisbon-3.key').stat().st_mode & 0o777), '0o600')
        self.assertFalse((CONSOLE / net.EXIT_REQUESTS / '1700000000000-a.json').exists())

    @unittest.skipUnless(HAVE_CRYPTO, 'python3-cryptography (on the host)')
    def test_adds_a_sealed_config_with_its_own_key_or_the_hosts(self):
        self.request('1700000000001-b', op='add', name='lisbon-4',
                     sealed=seal(PEER.replace('[Interface]\n', f'[Interface]\nPrivateKey = {PRIVATE}\n'), '1700000000001-b', 'lisbon-4'))
        net.host_key('lisbon-5', make=True)
        self.request('1700000000002-c', op='add', name='lisbon-5', sealed=seal(PEER, '1700000000002-c', 'lisbon-5'))
        # Sealed for another request: refused, and nothing written.
        self.request('1700000000003-d', op='add', name='lisbon-6', sealed=seal(PEER, 'another', 'lisbon-6'))
        self.request('1700000000004-e', op='add', name='lisbon-7', sealed=seal(PEER, '1700000000004-e', 'lisbon-7'))
        self.request('1700000000005-f', op='add', name='lisbon-8',
                     sealed=seal(PEER + 'PostUp = touch /tmp/x\n', '1700000000005-f', 'lisbon-8'))
        net.console_pass({'on': True, 'up': []})
        results = self.results()
        self.assertTrue(results['1700000000001-b']['ok'], results)
        self.assertEqual(oct((net.EXITS / 'lisbon-4.conf').stat().st_mode & 0o777), '0o600')
        self.assertTrue(results['1700000000002-c']['ok'], results)
        self.assertIn(f'PrivateKey = {HOST_MADE}', (net.EXITS / 'lisbon-5.conf').read_text())
        self.assertFalse((net.HOST_KEYS / 'lisbon-5.key').exists())
        self.assertIn('does not open', results['1700000000003-d']['message'])
        self.assertIn('no PrivateKey', results['1700000000004-e']['message'])
        self.assertIn('PostUp', results['1700000000005-f']['message'])
        for name in ('lisbon-6', 'lisbon-7', 'lisbon-8'):
            self.assertFalse((net.EXITS / f'{name}.conf').exists())
        # No config text in what the console reads back.
        self.assertNotIn(PRIVATE, json.dumps(self.status()))
        self.assertNotIn(HOST_MADE, json.dumps(self.status()))
        self.assertEqual(len(self.status()['sealKey']), 44)

    def test_removes_only_an_exit_no_identity_uses(self):
        self.request('1700000000010-a', op='remove', name='pt-lis-wg-201')
        self.request('1700000000011-b', op='remove', name='es-mad-wg-101')
        self.request('1700000000012-c', op='remove', name='spare')
        self.request('1700000000013-d', op='remove', name='../etc')
        net.console_pass({'on': True, 'up': ['spare']})
        results = self.results()
        self.assertIn('com.whatsapp@10', results['1700000000010-a']['message'])
        self.assertIn('assigned to com.whatsapp@11', results['1700000000011-b']['message'])
        self.assertTrue(results['1700000000012-c']['ok'])
        self.assertFalse((net.EXITS / 'spare.conf').exists())
        self.assertEqual(len(list(net.REMOVED.glob('spare.conf.*'))), 1)
        self.assertFalse(results['1700000000013-d']['ok'])
        listed = {entry['name']: entry for entry in self.status()['exitList']}
        self.assertEqual(sorted(listed), ['es-mad-wg-101', 'pt-lis-wg-201'])
        self.assertEqual(listed['pt-lis-wg-201']['identities'], ['com.whatsapp@10'])
        self.assertEqual(listed['es-mad-wg-101']['assigned'], ['com.whatsapp@11'])

    def test_settings_from_the_console(self):
        self.request('1700000000020-a', op='settings', settings={'when_full': 'share', 'assign': {'com.whatsapp@12': 'spare'}})
        self.request('1700000000021-b', op='settings', settings={'system': 'block'})
        self.request('1700000000022-c', op='settings', settings={'assign': {'com.whatsapp@0': 'spare'}})
        net.console_pass({'on': True, 'up': []})
        results = self.results()
        self.assertTrue(results['1700000000020-a']['ok'], results)
        self.assertFalse(results['1700000000021-b']['ok'])
        # A direct identity cannot be assigned an exit: settings() refuses it, and the file stays.
        self.assertFalse(results['1700000000022-c']['ok'])
        config = net.settings()
        self.assertEqual(config['when_full'], 'share')
        self.assertEqual(config['assign'], {'com.whatsapp@12': 'spare'})
        self.assertEqual(self.status()['settings']['assign'], {'com.whatsapp@12': 'spare'})

    def test_requests_are_files_not_links_and_are_read_once(self):
        folder = CONSOLE / net.EXIT_REQUESTS
        folder.mkdir()
        target = ROOT / 'request.json'
        target.write_text(json.dumps({'format': 1, 'id': '1700000000030-a', 'op': 'key', 'name': 'x'}))
        os.symlink(target, folder / '1700000000030-a.json')
        (folder / 'not-a-request.json').write_text('{}')
        net.console_pass({'on': True, 'up': []})
        self.assertEqual(self.results(), {})
        self.assertTrue(target.exists())
        self.assertFalse((folder / '1700000000030-a.json').is_symlink())
        self.assertTrue((folder / 'not-a-request.json').exists())
