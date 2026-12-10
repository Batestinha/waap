"""Offline primary-registration and fail-closed routing decisions."""
import importlib.util
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('companions', Path(__file__).resolve().parents[1]/'silver-rabbit-companions.py')
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)


class Routes(unittest.TestCase):
    def setUp(self):
        self.config = {'direct':['com.whatsapp.w4b@10'], 'assign':{}, 'system':'host', 'when_full':'refuse'}
        self.up = {'west','east'}
        self.active = dict(state='registered', number='19990000001', app='business', androidUser=10)
        self.old = dict(state='logged-out', number='19990000001', app='whatsapp', androidUser=10)
        self.account = {'slot':1,'number':'19990000001','manual':None}
        self.records = {'com.whatsapp@10':{'exit':'west'}}

    def resolve(self, accounts=None, inventory=None, scope=None, reserved=None, identity_mode=None):
        return c.resolve(accounts or [self.account], [self.old,self.active] if inventory is None else inventory,
                         self.records,self.config,self.up,scope or set(), reserved, identity_mode)

    def test_registered_app_wins_over_historical_slot(self):
        routes, claims = self.resolve()
        self.assertEqual(routes['1']['route'],'host')
        self.assertEqual(claims,{})

    def test_two_accounts_in_one_app_share_just_the_primary_exit(self):
        self.config['direct'] = []
        self.records['com.whatsapp.w4b@10'] = {'exit':'east'}
        accounts = [self.account,{**self.account,'number':'19990000002','slot':2}]
        routes, claims = self.resolve(accounts,[self.active,{**self.active,'number':'19990000002'}])
        self.assertEqual([r['route'] for r in routes.values()],['east','east'])
        self.assertFalse(claims)
        self.up.remove('east')
        self.assertEqual(self.resolve()[0]['1']['state'],'blocked')

    def test_ambiguous_moved_unapplied_or_unassigned(self):
        self.assertIsNone(self.resolve(inventory=[self.active,{**self.old,'state':'registered'}])[0]['1']['route'])
        self.config['direct'] = []
        self.config['assign']['com.whatsapp.w4b@10'] = 'east'
        self.assertIsNone(self.resolve()[0]['1']['route'])
        self.config['assign'] = {}
        self.assertIsNone(self.resolve(scope={'com.whatsapp.w4b@10'})[0]['1']['route'])
        self.config['system'] = 'block'
        self.assertIsNone(self.resolve()[0]['1']['route'])

    def test_external_routes_require_manual_choice_and_do_not_steal(self):
        self.assertIsNone(self.resolve(inventory=[])[0]['1']['route'])
        entries = [{**self.account,'manual':'east'}, {**self.account,'manual':'east','slot':2}]
        routes, claims = self.resolve(entries, [], reserved={'2':'east'})
        self.assertEqual(claims,{'2':'east'})
        self.assertEqual(routes['2']['source'],'manual')
        self.assertIsNone(routes['1']['route'])
        self.assertIsNone(self.resolve([{**self.account,'manual':'west'}], [])[0]['1']['route'])
        self.up.remove('east')
        routes, claims = self.resolve(entries, [], reserved={'2':'east'})
        self.assertIsNone(routes['2']['route'])
        self.assertEqual(claims,{'2':'east'})

    def test_managed_primary_and_companions_keep_one_exit_in_every_mode(self):
        self.config['direct'] = []
        self.records['com.whatsapp.w4b@10'] = {'exit': 'east'}
        managed = {**self.account, 'manual': 'host'}
        external = {'slot': 2, 'number': '19990000002', 'manual': 'east'}
        for mode in ('never', 'until-full', 'always'):
            with self.subTest(mode=mode):
                routes, claims = self.resolve([managed, external], identity_mode=mode)
                self.assertEqual(routes['1']['route'], 'east')
                self.assertIsNone(routes['2']['route'])
                self.assertEqual(claims, {})

    def test_until_full_uses_only_free_exits_or_the_declared_host_address(self):
        self.config['when_full'] = 'share'
        tunnel = {**self.account, 'manual': 'east'}
        competing = {**tunnel, 'slot': 2}
        direct = {**self.account, 'slot': 3, 'manual': 'host'}
        routes, claims = self.resolve([tunnel, competing, direct], [], reserved={'2': 'east'},
                                     identity_mode='until-full')
        self.assertIsNone(routes['1']['route'])
        self.assertEqual(routes['2']['route'], 'east')
        self.assertEqual(routes['3']['route'], 'host')
        self.assertEqual(claims, {'2': 'east'})

    def test_never_and_always_check_external_primary_declarations(self):
        tunnel = {**self.account, 'manual': 'east'}
        direct = {**self.account, 'slot': 2, 'manual': 'host'}
        routes, claims = self.resolve([tunnel, direct], [], identity_mode='never')
        self.assertIsNone(routes['1']['route'])
        self.assertEqual(routes['2']['route'], 'host')
        self.assertFalse(claims)
        routes, claims = self.resolve([tunnel, direct], [], identity_mode='always')
        self.assertEqual(routes['1']['route'], 'east')
        self.assertIsNone(routes['2']['route'])
        self.assertEqual(claims, {'1': 'east'})

    def test_full_managed_primary_uses_its_default_route_without_a_claim(self):
        self.config['direct'] = []
        fallback, claims = self.resolve(identity_mode='until-full')
        self.assertEqual(fallback['1']['route'], 'host')
        self.assertEqual(claims, {})
        self.config['system'] = 'block'
        self.assertIsNone(self.resolve(identity_mode='until-full')[0]['1']['route'])

    def test_policy_file_leases_and_scope_paths(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            f=root/'policy.json'
            c.atomic(f, {'ok':True})
            os.utime(f,(time.time()-130,)*2)
            with self.assertRaises(ValueError): c.jsonfile(f,100,90)
            c.atomic(f,{'ok':True},renew=True)
            self.assertTrue(c.jsonfile(f,100,90)['ok'])
            link=root/'untrusted'
            link.symlink_to(f)
            with self.assertRaises(OSError): c.atomic(link,{'bad':True})
            self.assertTrue(c.jsonfile(f,100)['ok'])
            for path in ['/etc/operator-console-browser','/app/data/wwebjs_auth/../etc/operator-console-browser']:
                with self.assertRaises(ValueError): c.profile_location(path)

    def test_no_worker_started_in_report_mode(self):
        snapshot={'console':'/unused','policy':{'revision':'1','identityMode':'until-full','accounts':[{'slot':1}]},
                  'routes':{'1':{'route':'host','state':'reported'}},'exits':{}}
        with tempfile.TemporaryDirectory() as directory, patch.object(c,'STATE',Path(directory)), patch.object(c,'settings',return_value={}), patch.object(c,'describe') as docker, patch.object(c,'atomic') as write:
            c.reconcile(snapshot,{})
            docker.assert_not_called()
            self.assertEqual(write.call_args.args[1]['accounts']['1']['state'],'reported')
            self.assertEqual(write.call_args.args[1]['identityMode'], 'until-full')
