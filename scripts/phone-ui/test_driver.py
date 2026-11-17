import unittest
from unittest.mock import patch

from driver import Phone, UiError, nodes_from_xml, public_snapshot, select_node


class PhoneUiTests(unittest.TestCase):
    def test_clickable_parent_wins_over_duplicate_label(self):
        nodes = nodes_from_xml('<hierarchy><node text="Settings" enabled="true" clickable="true" bounds="[0,0][100,100]"/><node text="Settings" enabled="true" bounds="[10,10][90,90]"/></hierarchy>')
        self.assertEqual(select_node(nodes, {'text': 'Settings'})['bounds'], [0,0,100,100])

    def test_ambiguous_buttons_are_not_tapped(self):
        nodes = nodes_from_xml('<hierarchy><node text="Delete" enabled="true" clickable="true" bounds="[0,0][100,100]"/><node text="Delete" enabled="true" clickable="true" bounds="[0,200][100,300]"/></hierarchy>')
        with self.assertRaises(UiError): select_node(nodes, {'text': 'Delete'})

    def test_pairing_characters_and_passwords_are_redacted(self):
        nodes = nodes_from_xml('<hierarchy><node text="Enter code" enabled="true" bounds="[0,0][100,100]"/><node text="A" content-desc="Enter 8-character code, 1 of 8" enabled="true" bounds="[0,100][100,200]"/><node text="secret" password="true" enabled="true" bounds="[0,200][100,300]"/></hierarchy>')
        self.assertEqual([n['text'] for n in public_snapshot(nodes)], ['Enter code','[redacted]','[redacted]'])

    def test_failed_dump_still_removes_only_its_exact_file(self):
        phone = Phone('adb','test:5555','Pixel 7a')
        calls=[]
        def command(*args, **kwargs):
            calls.append(args)
            if 'dump' in args: raise UiError('dump failed')
            return ''
        with patch.object(phone, 'command', side_effect=command):
            with self.assertRaises(UiError): phone.snapshot()
        self.assertEqual(calls[-1][:3], ('shell','rm','-f'))
        self.assertEqual(calls[0][-1], calls[-1][-1])

    def test_secret_input_uses_stdin_and_shell_quoting(self):
        phone=Phone('adb','test:5555','Pixel 7a')
        with patch.object(phone,'command') as command:
            phone.type_private('ABCD1234')
        self.assertEqual(command.call_args.args, ('shell',))
        self.assertEqual(command.call_args.kwargs['input_text'], 'input text ABCD1234\n')

    def test_inspection_cannot_consume_pending_private_input(self):
        import subprocess
        phone=Phone('adb','test:5555','Pixel 7a')
        with patch('driver.subprocess.run',return_value=subprocess.CompletedProcess([],0,'device','')) as run:
            phone.command('get-state')
        self.assertEqual(run.call_args.kwargs['stdin'],subprocess.DEVNULL)
        self.assertNotIn('input',run.call_args.kwargs)

    def test_wrong_model_stops_before_ui_commands(self):
        phone=Phone('adb','test:5555','Pixel 7a')
        with patch.object(phone,'command',side_effect=['device','Different phone']) as command:
            with self.assertRaises(UiError): phone.verify()
        self.assertEqual(command.call_count,2)

    def test_helper_upload_is_reused_and_exact_path_removed(self):
        phone=Phone('adb','test:5555','Pixel 7a',snapshot_helper='/private/helper.jar')
        calls=[]
        def command(*args, **kwargs):
            calls.append(args)
            return '<?xml version="1.0"?><hierarchy/>' if 'app_process' in args else ''
        with patch.object(phone,'command',side_effect=command):
            phone.snapshot()
            phone.snapshot()
            phone.close()
        self.assertEqual(sum(c[0]=='push' for c in calls),1)
        self.assertEqual(calls[-1],('shell','rm','-f',calls[0][-1]))

    def test_pairing_wait_dismisses_autofill_without_opening_vault(self):
        phone=Phone('adb','test:5555','Pixel 7a')
        with patch.object(phone,'wait',side_effect=[{'package':'com.x8bit.bitwarden'},{}]) as wait, patch.object(phone,'key') as key:
            phone.wait_for_link_code()
        key.assert_called_once_with('KEYCODE_BACK')
        self.assertEqual(wait.call_count,2)

    def test_scenario_selectors_use_private_run_parameters(self):
        phone=Phone('adb','test:5555','Pixel 7a')
        scenario={'steps':[{'action':'wait','selector':{'package':'com.whatsapp','text':'${fixture}'}},
                           {'action':'tap','selector':{'text':'${fixture}'}}]}
        with patch.object(phone,'wait') as wait, patch.object(phone,'tap') as tap:
            result=phone.replay(scenario,'',{'fixture':'Disposable test group'})
        wait.assert_called_once_with([{'package':'com.whatsapp','text':'Disposable test group'}],20)
        tap.assert_called_once_with({'text':'Disposable test group'})
        self.assertEqual(len(result['steps']),2)

    def test_missing_selector_parameter_stops_before_tapping(self):
        phone=Phone('adb','test:5555','Pixel 7a')
        with patch.object(phone,'tap') as tap:
            with self.assertRaises(UiError):
                phone.replay({'steps':[{'action':'tap','selector':{'text':'${fixture}'}}]},'')
        tap.assert_not_called()


if __name__=='__main__': unittest.main()
