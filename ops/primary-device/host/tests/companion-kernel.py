"""Run under unshare -Urnm. No external interface, WireGuard credentials, Docker or WhatsApp needed."""
from contextlib import ExitStack
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import subprocess
import sys
import time

spec = importlib.util.spec_from_file_location('companions', Path(__file__).resolve().parents[1]/'silver-rabbit-companions.py')
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)
peer_server = """
import socket,selectors,sys
selector=selectors.DefaultSelector()
for kind in [socket.SOCK_STREAM,socket.SOCK_DGRAM]:
    s=socket.socket(type=kind)
    s.bind(('198.18.0.42', 443 if kind==socket.SOCK_STREAM else 53))
    if kind==socket.SOCK_STREAM: s.listen()
    selector.register(s,selectors.EVENT_READ,kind)
print('ready',flush=True)
while True:
    for key,_ in selector.select():
        if key.data==socket.SOCK_STREAM:
            conn,_=key.fileobj.accept()
            with conn: conn.sendall(sys.argv[1].encode())
        else:
            _,addr=key.fileobj.recvfrom(1024)
            key.fileobj.sendto(sys.argv[1].encode(),addr)
"""
query = """
import socket,sys
kind=socket.SOCK_STREAM if sys.argv[1]=='tcp' else socket.SOCK_DGRAM
with socket.socket(type=kind) as s:
    s.settimeout(.55)
    try:
        s.connect(('198.18.0.42',443 if kind==socket.SOCK_STREAM else 53))
        if kind==socket.SOCK_DGRAM: s.send(b'fixture')
        print(s.recv(20).decode())
    except OSError: print('blocked')
"""

def run(*args):
    return subprocess.check_output([str(x) for x in args], text=True, timeout=4).strip()


def end(child):
    if child.poll() is None: child.terminate()
    child.wait(timeout=3)


def namespace(stack):
    proc=subprocess.Popen(['unshare','-n','sleep','90'])
    stack.callback(end,proc)
    until=time.monotonic()+2
    while os.stat(f'/proc/{proc.pid}/ns/net').st_ino==os.stat('/proc/self/ns/net').st_ino:
        if time.monotonic()>until: raise RuntimeError('fixture namespace did not start')
        time.sleep(.01)
    return proc.pid


def inside(pid,*args):
    return run('nsenter','-t',pid,'-n',*args)


def main():
    # A user namespace mapping just the invoking unprivileged user, plus a pristine network.
    uid_map = Path('/proc/self/uid_map').read_text().split()
    if len(uid_map) != 3 or uid_map[0] != '0' or uid_map[1] == '0' or uid_map[2] != '1':
        raise RuntimeError('requires unshare -Urnm from an unprivileged user')
    if [link['ifname'] for link in json.loads(run('ip','-j','link'))] != ['lo']:
        raise RuntimeError('fixture namespace must contain only loopback')
    run('ip','link','set','lo','up')
    run('sysctl','-qw','net.ipv4.ip_forward=1')
    with ExitStack() as stack:
        workers={}
        for slot,mark in [(1,'west'),(2,'east')]:
            router=namespace(stack)
            dev='exit'+str(slot)
            run('ip','link','add',dev,'type','veth','peer','name','peer')
            run('ip','link','set','peer','netns',router)
            run('ip','addr','add',f'10.253.{slot}.1/30','dev',dev)
            run('ip','link','set',dev,'up')
            inside(router,'ip','addr','add',f'10.253.{slot}.2/30','dev','peer')
            inside(router,'ip','link','set','peer','up')
            inside(router,'ip','link','set','lo','up')
            inside(router,'ip','addr','add','198.18.0.42/32','dev','lo')
            table=str(52000+slot)
            run('ip','route','add','default','via',f'10.253.{slot}.2','dev',dev,'table',table)
            server=subprocess.Popen(['nsenter','-t',str(router),'-n',sys.executable,'-u','-c',peer_server,mark],stdout=subprocess.PIPE,text=True)
            stack.callback(end,server)
            assert server.stdout.readline().strip()=='ready'
            worker=workers[slot]=namespace(stack)
            c.setup_network(str(slot), {'State':{'Pid':worker},'HostConfig':{'NetworkMode':'none'}},
                            ipaddress.IPv4Network(f'10.252.{slot}.0/30'),table,dev)
            c.permit(str(slot))
        # The main-table fallback deliberately reaches east. Reverse path filtering must accept
        # asymmetric replies from the two fixture exits, as it does on a policy-routed host.
        run('ip','route','add','default','via','10.253.2.2','dev','exit2')
        for name in ['all','exit1','exit2']:
            run('sysctl','-qw',f'net.ipv4.conf.{name}.rp_filter=0')
        def check(slot, mark):
            for proto in ['tcp','udp']:
                actual=inside(workers[slot],sys.executable,'-c',query,proto)
                assert actual==mark, (slot,proto,actual,mark)
        check(1,'west'); check(2,'east')
        run('ip','route','del','default','table','52001')
        check(1,'blocked'); check(2,'east')
        run('ip','route','add','default','table','52001','via','10.253.1.2','dev','exit1')
        c.revoke('1')
        check(1,'blocked')
        c.LEASE=1
        c.permit('1')
        check(1,'west')
        time.sleep(1.2)
        check(1,'blocked'); check(2,'east')
        print('Two independent TCP and UDP paths passed, including missing-table, explicit revocation and expired-lease checks.')


if __name__=='__main__': main()
