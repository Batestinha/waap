#!/usr/bin/env python3
"""Bounded, repeatable Android UI journeys over an explicitly selected ADB device."""
import argparse
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import time
import uuid
import xml.etree.ElementTree as ET


class UiError(RuntimeError):
    pass


def nodes_from_xml(xml):
    nodes = []
    for element in ET.fromstring(xml).iter('node'):
        bounds = re.fullmatch(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', element.get('bounds', ''))
        if not bounds:
            continue
        x1, y1, x2, y2 = map(int, bounds.groups())
        if x2 <= x1 or y2 <= y1:
            continue
        nodes.append({
            'id': element.get('resource-id', ''), 'text': element.get('text', ''),
            'desc': element.get('content-desc', ''), 'package': element.get('package', ''),
            'class': element.get('class', ''), 'clickable': element.get('clickable') == 'true',
            'enabled': element.get('enabled') == 'true', 'password': element.get('password') == 'true',
            'bounds': [x1, y1, x2, y2],
        })
    return nodes


def select_node(nodes, selector):
    if not selector or not set(selector) <= {'id', 'text', 'desc', 'class', 'package'}:
        raise UiError('Use an exact id, text, desc, class, or package selector.')
    matches = [n for n in nodes if n['enabled'] and all(n.get(k) == v for k, v in selector.items())]
    clickable = [n for n in matches if n['clickable']]
    if clickable:
        matches = clickable
    # Accessibility labels can appear on both a container and its child.
    unique = {tuple(n['bounds']): n for n in matches}
    if len(unique) > 1:
        raise UiError('Ambiguous selector; add an id or description. Nothing was tapped.')
    return next(iter(unique.values()), None)


def public_snapshot(nodes):
    pairing = any(n['text'] in {'Enter code', 'Scan QR code'} for n in nodes)
    result = []
    for node in nodes:
        if not (node['text'] or node['desc'] or node['class'] == 'android.widget.EditText'):
            continue
        row = {k: node[k] for k in ['id', 'text', 'desc', 'package', 'bounds', 'clickable']}
        if node['password'] or (pairing and ('EditText' in node['class'] or '8-character code' in node['desc'])):
            row['text'] = '[redacted]'
        result.append(row)
    return result


class Phone:
    def __init__(self, adb, serial, expected_model, timeout=20, snapshot_helper=None):
        self.adb, self.serial, self.expected_model, self.timeout = adb, serial, expected_model, timeout
        self.snapshot_helper = snapshot_helper
        self.remote_helper = None

    def command(self, *args, input_text=None, binary=False):
        try:
            stdin = {'input': input_text} if input_text is not None else {'stdin': subprocess.DEVNULL}
            result = subprocess.run([self.adb, '-s', self.serial, *args], **stdin,
                                    capture_output=True, text=not binary, timeout=self.timeout)
        except (subprocess.TimeoutExpired, OSError) as exc:
            raise UiError('ADB command failed or timed out; no action was retried.') from exc
        if result.returncode:
            # Neither command arguments nor stderr are printed: either may contain typed secrets.
            operation = 'private input' if input_text is not None else ' '.join(args[:3])
            raise UiError(f'ADB {operation} failed with status {result.returncode}; no action was retried.')
        return result.stdout

    def verify(self):
        if self.command('get-state').strip() != 'device':
            raise UiError('The selected ADB device is not ready.')
        model = self.command('shell', 'getprop', 'ro.product.model').strip()
        if model != self.expected_model:
            raise UiError(f'Wrong device model: expected {self.expected_model!r}, got {model!r}.')
        return {'serial': self.serial, 'model': model}

    def snapshot(self):
        if self.snapshot_helper:
            if not self.remote_helper:
                self.remote_helper = '/data/local/tmp/wabp-phone-ui-' + uuid.uuid4().hex + '.jar'
                self.command('push', str(self.snapshot_helper), self.remote_helper)
            xml = self.command('shell', 'CLASSPATH=' + self.remote_helper, 'app_process', '/', 'de.topomare.phoneui.UiSnapshot')
            start = xml.find('<?xml')
            if start < 0:
                raise UiError('The accessibility helper returned no XML.')
            return nodes_from_xml(xml[start:])
        remote = '/sdcard/wabp-phone-ui-' + uuid.uuid4().hex + '.xml'
        try:
            output = self.command('shell', 'uiautomator', 'dump', remote)
            if remote not in output:
                raise UiError('Android UI Automator could not capture an idle screen. Dismiss animations or overlays and inspect again.')
            xml = self.command('shell', 'cat', remote)
            return nodes_from_xml(xml)
        finally:
            # Only the exact file created by this call is removed, even on a failed dump.
            self.command('shell', 'rm', '-f', remote)

    def close(self):
        if self.remote_helper:
            self.command('shell', 'rm', '-f', self.remote_helper)
            self.remote_helper = None

    def wait(self, selectors, timeout=20):
        deadline = time.monotonic() + timeout
        while True:
            nodes = self.snapshot()
            for selector in selectors:
                node = select_node(nodes, selector)
                if node:
                    return node
            if time.monotonic() >= deadline:
                raise UiError('Expected UI did not appear before the deadline. Nothing was tapped.')
            time.sleep(min(1.5, max(0, deadline - time.monotonic())))

    def tap(self, selector, timeout=20):
        node = self.wait([selector], timeout)
        x1, y1, x2, y2 = node['bounds']
        self.command('shell', 'input', 'tap', str((x1+x2)//2), str((y1+y2)//2))

    def key(self, key):
        if not re.fullmatch(r'KEYCODE_[A-Z0-9_]+|\d{1,3}', key):
            raise UiError('Invalid Android key code.')
        self.command('shell', 'input', 'keyevent', key)

    def type_private(self, value):
        if not value or len(value) > 4096 or not value.isascii() or any(ord(c)<32 for c in value):
            raise UiError('ADB text input requires 1–4096 printable ASCII characters.')
        # Text is sent over stdin, never in local process arguments, logs or receipts.
        if '%' in value:
            raise UiError('ADB text input does not support literal percent signs.')
        encoded = value.replace(' ', '%s')
        self.command('shell', input_text='input text ' + shlex.quote(encoded) + '\n')

    def wait_for_link_code(self):
        node = self.wait([
            {'text': 'Enter code', 'package': 'com.whatsapp'},
            {'id': 'com.x8bit.bitwarden:id/title', 'text': 'Bitwarden'},
        ])
        if node['package'] == 'com.x8bit.bitwarden':
            self.key('KEYCODE_BACK')
            self.wait([{'text': 'Enter code', 'package': 'com.whatsapp'}])

    def prepare_whatsapp_link(self, name, phone):
        self.key('KEYCODE_WAKEUP')
        self.command('shell', 'am', 'start', '-n', 'com.whatsapp/.Main')
        for _ in range(8):
            nodes = self.snapshot()
            if select_node(nodes, {'id': 'com.whatsapp:id/settings_linked_devices_row'}):
                break
            settings = select_node(nodes, {'id': 'com.whatsapp:id/menuitem_settings'})
            more = select_node(nodes, {'id': 'com.whatsapp:id/menuitem_overflow'})
            if settings:
                self.tap({'id': settings['id']})
            elif more:
                self.tap({'id': more['id']})
            else:
                self.key('KEYCODE_BACK')
        else:
            raise UiError('Could not reach WhatsApp settings. Unlock the phone and inspect its UI.')
        self.tap({'id': 'com.whatsapp:id/menuitem_edit_profile'})
        self.wait([{'text': 'Phone'}])
        nodes = self.snapshot()
        texts = [n['text'] for n in nodes if n['id'] == 'com.whatsapp:id/profile_settings_row_subtext']
        digits = lambda value: re.sub(r'\D', '', value)
        if name not in texts or not any(digits(t) == digits(phone) for t in texts):
            raise UiError('WhatsApp profile does not match the expected account. Linking was not started.')
        self.key('KEYCODE_BACK')
        self.tap({'id': 'com.whatsapp:id/settings_linked_devices_row'})
        self.tap({'id': 'com.whatsapp:id/link_device_button'})
        # The phone-number option works directly, including on the QR tutorial screen.
        self.tap({'id': 'com.whatsapp:id/bottom_banner'})
        self.wait_for_link_code()
        return {'accountVerified': True, 'readyForPairingCode': True}

    def enter_link_code(self, value):
        code = re.sub(r'[-\s]', '', value).upper()
        if not re.fullmatch(r'[A-Z0-9]{8}', code):
            raise UiError('Expected an eight-character WhatsApp pairing code on stdin.')
        self.wait_for_link_code()
        if any(n['text'] for n in self.snapshot() if 'Enter 8-character code' in n['desc']):
            raise UiError('Pairing inputs are not empty. Run prepare-link again before entering a fresh code.')
        # WhatsApp moves focus between eight separate inputs. Fast bulk key
        # injection can lose a character during that focus change.
        for index, character in enumerate(code, 1):
            selector = {'desc': f'Enter 8-character code, {index} of 8', 'package': 'com.whatsapp'}
            self.tap(selector)
            self.type_private(character)
            time.sleep(0.3)
            node = select_node(self.snapshot(), selector)
            if node is None and index == 8:
                break  # Completing the final field can navigate immediately.
            if node is None or node['text'].upper() != character:
                raise UiError(f'Phone did not accept pairing position {index}; stopped without retrying.')
        return {'codeEntered': True, **self.finish_whatsapp_link()}

    def finish_whatsapp_link(self):
        node = self.wait([
            {'text': 'Linked devices', 'package': 'com.whatsapp'},
            {'text': 'No, thanks'},
        ], timeout=45)
        if node['text'] == 'No, thanks':
            if not any(n['text'] == 'Save password to Bitwarden' for n in self.snapshot()):
                raise UiError('Unexpected save dialog; stopped without dismissing it.')
            self.tap({'text': 'No, thanks'})
            self.wait([{'text': 'Linked devices', 'package': 'com.whatsapp'}], timeout=45)
        devices = [n['text'] for n in self.snapshot() if n['id'] == 'com.whatsapp:id/name']
        return {'phoneLinkedDevices': devices, 'consoleVerificationRequired': True}

    def screenshot(self, target):
        nodes = self.snapshot()
        if any(n['password'] or n['text'] in {'Enter code', 'Scan QR code'} for n in nodes):
            raise UiError('Screenshots of pairing or password screens are disabled.')
        target = Path(target)
        data = self.command('exec-out', 'screencap', '-p', binary=True)
        if not data.startswith(b'\x89PNG\r\n\x1a\n'):
            raise UiError('The device did not return a PNG.')
        with os.fdopen(os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'wb') as handle:
            handle.write(data)
        return {'screenshot': str(target)}

    def replay(self, scenario, secret, parameters=None):
        parameters = parameters or {}
        def parameter(value):
            match = re.fullmatch(r'\$\{([A-Za-z][A-Za-z0-9_]*)\}', str(value))
            if not match:
                return value
            if match[1] not in parameters:
                raise UiError('Missing scenario parameter: ' + match[1])
            return parameters[match[1]]
        steps = scenario.get('steps', [])
        if not isinstance(steps, list) or not 1 <= len(steps) <= 100:
            raise UiError('A scenario requires 1–100 steps.')
        completed = []
        for index, step in enumerate(steps):
            action = step['action']
            if action == 'wait':
                self.wait([{key: parameter(value) for key, value in step['selector'].items()}], min(45, max(1, step.get('timeout', 20))))
            elif action == 'tap':
                self.tap({key: parameter(value) for key, value in step['selector'].items()})
            elif action == 'key':
                self.key(step['key'])
            elif action == 'prepare-link':
                self.prepare_whatsapp_link(parameter(step['expectedName']), parameter(step['expectedPhone']))
            elif action == 'enter-link-code':
                self.enter_link_code(secret)
            else:
                raise UiError(f'Unsupported scenario action: {action}')
            completed.append({'step': index + 1, 'action': action, 'status': 'pass'})
        return {'steps': completed}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--adb', default=os.environ.get('ADB', 'adb'))
    parser.add_argument('--serial', required=True, help='Exact serial or TCP address:port; never inferred.')
    parser.add_argument('--expected-model', default='Pixel 7a')
    parser.add_argument('--snapshot-helper', type=Path, default=os.environ.get('PHONE_UI_HELPER'),
                        help='One-shot helper JAR for screens that never become idle.')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('check')
    sub.add_parser('inspect')
    for action in ['tap', 'wait']:
        item = sub.add_parser(action)
        group = item.add_mutually_exclusive_group(required=True)
        for field in ['id', 'text', 'desc']:
            group.add_argument('--' + field)
    item = sub.add_parser('key'); item.add_argument('key')
    item = sub.add_parser('screenshot'); item.add_argument('path')
    item = sub.add_parser('prepare-link')
    item.add_argument('--expected-name', required=True)
    item.add_argument('--expected-phone', required=True)
    sub.add_parser('enter-link-code', help='Reads the code from stdin, never from an argument.')
    item = sub.add_parser('run'); item.add_argument('scenario'); item.add_argument('--secret-stdin', action='store_true')
    item.add_argument('--param', action='append', default=[], metavar='NAME=VALUE')
    args = parser.parse_args()
    phone = Phone(args.adb, args.serial, args.expected_model, snapshot_helper=args.snapshot_helper)
    try:
        return execute(args, phone)
    finally:
        phone.close()


def execute(args, phone):
    result = phone.verify()
    if args.command == 'inspect':
        result['nodes'] = public_snapshot(phone.snapshot())
    elif args.command in {'tap', 'wait'}:
        selector = {k: getattr(args, k) for k in ['id', 'text', 'desc'] if getattr(args, k)}
        getattr(phone, args.command)(selector if args.command == 'tap' else [selector])
        result['status'] = 'pass'
    elif args.command == 'key':
        phone.key(args.key)
    elif args.command == 'prepare-link':
        result.update(phone.prepare_whatsapp_link(args.expected_name, args.expected_phone))
    elif args.command == 'enter-link-code':
        result.update(phone.enter_link_code(sys.stdin.read(128)))
    elif args.command == 'screenshot':
        result.update(phone.screenshot(args.path))
    elif args.command == 'run':
        parameters = dict(value.split('=', 1) for value in args.param)
        result.update(phone.replay(json.loads(Path(args.scenario).read_text()), sys.stdin.read(128) if args.secret_stdin else '', parameters))
    print(json.dumps({'ok': True, **result}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    try:
        main()
    except (UiError, ValueError, KeyError, ET.ParseError) as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
