"""Resolve WABP companion routes from the current registration. Runs on the primary host."""
import datetime
import fcntl
import ipaddress
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import time
import tomllib
import uuid

STATE = Path('/var/lib/silver-rabbit-net/companions')
CONFIG = Path('/etc/topomare/wabp/silver-rabbit-companions.toml')
INVENTORY = Path('/var/lib/topomare/docker/volumes/topomare-wabp-primary-device-state-v1/_data/inventory.json')
VIEWER = 'wabp-web-viewer-web-viewer-1'
EGRESS_VOLUME = 'wabp-companion-egress-v1'
VIEWER_VOLUME = 'wabp-companion-viewers-v1'
PROFILE_ROOTS = ('/app/data/wwebjs_auth', '/app/data/operator-console-whatsapp-web')
HOST_LEASE = 45
PACKAGES = {'business': 'com.whatsapp.w4b', 'whatsapp': 'com.whatsapp'}
EXIT = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')
OWNER = 'net.silver-rabbit.companion'
POLICY_AGE = 90
LEASE = 65


def command(*args, check=True, data=None, timeout=15):
    p = subprocess.run([str(a) for a in args], input=data, text=True, capture_output=True, timeout=timeout)
    if check and p.returncode:
        # Arguments can include an account capability or a provider endpoint.
        raise RuntimeError(f'{args[0]} {args[1]} failed (exit {p.returncode})')
    return p


def jsonfile(path, limit, max_age=None, with_mtime=False):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as file:
        meta = os.fstat(fd)
        if not stat.S_ISREG(meta.st_mode) or meta.st_size > limit:
            raise ValueError('invalid route input file')
        if max_age is not None and not -5 <= time.time() - meta.st_mtime <= max_age:
            raise ValueError('stale account route policy')
        payload = file.read(limit + 1)
        if len(payload) > limit:
            raise ValueError('oversize route input')
        value = json.loads(payload)
        return (value, meta.st_mtime) if with_mtime else value


def atomic(path, value, mode=0o600, renew=False):
    """The report directory is writable by the console. Never follow or open a pre-existing temp file."""
    payload = (json.dumps(value, separators=(',', ':'), sort_keys=True) + '\n').encode()
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    temp = '.' + path.name + '.' + uuid.uuid4().hex
    try:
        try:
            fd = os.open(path.name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
        except FileNotFoundError:
            fd = None
        if fd is not None:
            with os.fdopen(fd, 'rb') as previous:
                st = os.fstat(fd)
                if stat.S_ISREG(st.st_mode) and st.st_size == len(payload) and previous.read(len(payload)+1) == payload:
                    if renew:
                        os.utime(fd)
                    return
        fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, mode, dir_fd=directory)
        try:
            with os.fdopen(fd, 'wb') as stream:
                os.fchmod(fd, mode)
                stream.write(payload)
            os.replace(temp, path.name, src_dir_fd=directory, dst_dir_fd=directory)
        finally:
            try: os.unlink(temp, dir_fd=directory)
            except FileNotFoundError: pass
    finally:
        os.close(directory)


def profile_location(name):
    for root in PROFILE_ROOTS:
        if isinstance(name, str) and name.startswith(root + '/'):
            parts = name[len(root)+1:].split('/')
            if (2 <= len(parts) <= 8 and parts[-1] == 'operator-console-browser'
                    and all(re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}', item) for item in parts)):
                return root, parts
    raise ValueError('invalid browser profile path')


def inputs(console):
    policy, stamp = jsonfile(Path(console) / 'companion-policy.json', 4_000_000, POLICY_AGE, with_mtime=True)
    if not isinstance(policy, dict) or not isinstance(policy.get('accounts'), list):
        raise ValueError('invalid companion policy')
    if policy.get('format') != 1 or not re.fullmatch(r'[0-9]{1,20}', policy.get('revision', '')):
        raise ValueError('unsupported companion policy')
    if 'identityMode' in policy and policy['identityMode'] not in ('never', 'until-full', 'always'):
        raise ValueError('invalid companion identity mode')
    seen, keys, profiles = set(), set(), set()
    for entry in policy['accounts']:
        if not isinstance(entry, dict) or not isinstance(entry.get('key'), str):
            raise ValueError('invalid companion entry')
        slot, key = entry['slot'], entry['key']
        if type(slot) is not int or not 1 <= slot <= 65535 or slot in seen:
            raise ValueError('invalid companion slot')
        if str(uuid.UUID(key)) != key or key in keys:
            raise ValueError('invalid companion capability')
        if not re.fullmatch(r'(?:[0-9]{6,15})?', entry['number']):
            raise ValueError('invalid companion number')
        if entry['manual'] is not None and not EXIT.fullmatch(entry['manual']):
            raise ValueError('invalid manual exit')
        if not isinstance(entry['profiles'], list) or len(entry['profiles']) > 64:
            raise ValueError('invalid browser profile list')
        for profile in entry['profiles']:
            profile_location(profile)
            if profile in profiles:
                raise ValueError('ambiguous browser profile')
            profiles.add(profile)
        seen.add(slot)
        keys.add(key)
    inventory = jsonfile(INVENTORY, 4_000_000)['slots']
    if not isinstance(inventory, list) or not all(isinstance(s, dict) and isinstance(s.get('state'), str)
            and (s['state'] != 'registered' or (s.get('app') in PACKAGES and type(s.get('androidUser')) is int
                 and isinstance(s.get('number'), str))) for s in inventory):
        raise ValueError('invalid primary inventory')
    policy['_expires'] = stamp + POLICY_AGE
    return policy, inventory


def resolve(accounts, inventory, identities, config, up, scope, reserved=None, identity_mode=None):
    routes, claims = {}, {}
    reserved = reserved or {}
    exclusive = identity_mode is not None or config['when_full'] == 'refuse'
    assigned = set(config['assign'].values())
    occupied = {record.get('exit') for record in identities.values()}
    for entry in sorted(accounts, key=lambda a: (reserved.get(str(a['slot'])) != a['manual'], a['slot'])):
        slot = str(entry['slot'])
        matches = [s for s in inventory if s['state'] == 'registered' and entry['number']
                   and re.sub(r'[^0-9]', '', s.get('number') or '') == entry['number']]
        route, source, detail = None, 'unknown', 'Waiting for a registered primary or an explicit external exit.'
        if len(matches) > 1:
            detail = 'More than one registered primary matches.'
        elif matches:
            source = 'primary'
            primary = matches[0]
            key = PACKAGES[primary['app']] + '@' + str(primary['androidUser'])
            observed = identities.get(key, {}).get('exit')
            if key in config['direct'] and config['system'] == 'host':
                if observed:
                    detail = 'Waiting for the previous primary tunnel assignment to clear.'
                else:
                    route = 'host'
            elif config['assign'].get(key) and config['assign'][key] != observed:
                detail = 'Waiting for the primary to apply its assigned exit.'
            elif observed:
                if observed not in {'host', 'block', config['system']}:
                    route = observed
                else:
                    detail = 'Identity reports a reserved route name.'
            elif scope is not None and key not in scope and key not in identities:
                route = config['system']
            if route:
                detail = 'Current registered primary: ' + key
        elif entry['manual']:
            source, route = 'manual', entry['manual']
            detail = 'External primary; phone route unverified.'
            if identity_mode == 'never' and route != 'host':
                route, detail = None, 'The identity policy requires the external primary to use the host address.'
            elif identity_mode == 'always' and route == 'host':
                route, detail = None, 'The identity policy requires a dedicated exit for the external primary.'
            elif route != 'host':
                if route in {'block', config['system']}:
                    route, detail = None, 'Reserved system route.'
                elif route in assigned:
                    route, detail = None, 'Exit assigned to another primary.'
                elif exclusive and (route in claims.values() or route in occupied):
                    route, detail = None, 'The external primary’s exit is already reserved.'
                elif route not in up and reserved.get(slot) != route:
                    route, detail = None, 'The external primary’s exit is unavailable.'
                else:
                    claims[slot] = route
        if route == 'block' or route and route != 'host' and route not in up:
            route, detail = None, 'The primary route is blocked or its exit is down.'
        routes[slot] = {'route': route, 'source': source, 'state': 'reported' if route else 'blocked', 'detail': detail}
    return routes, claims


def locked_allocator(data):
    try:
        version = (data/'adb/modules/silver_rabbit/module.prop').read_text()
    except OSError:
        return False
    version = re.search(r'^version=v1\.7\.0-wabp\.(\d+)-x86_64$', version, re.MULTILINE)
    return bool(version and int(version[1]) >= 8)


def settings():
    if not CONFIG.exists():
        return {}
    with CONFIG.open('rb') as file:
        cfg = tomllib.load(file)
    net = ipaddress.IPv4Network(cfg['network'])
    if net.prefixlen > 29 or not any(net.subnet_of(ipaddress.IPv4Network(prefix)) for prefix in
                                      ('10.0.0.0/8','172.16.0.0/12','192.168.0.0/16')):
        raise ValueError('companion network must be a dedicated private IPv4 prefix')
    slots = cfg.get('enabled_slots', [])
    if not isinstance(slots, list) or not all(type(s) is int and 1 <= s <= 65535 for s in slots):
        raise ValueError('invalid enabled_slots')
    if type(cfg.get('all_slots', False)) is not bool: raise ValueError('invalid all_slots')
    limit = cfg.get('max_workers', max(1,len(slots)) if not cfg.get('all_slots') else 8)
    if type(limit) is not int or not 1 <= limit <= 250: raise ValueError('invalid max_workers')
    return {'network': net, 'slots': set(slots), 'all': cfg.get('all_slots', False), 'limit':limit}


def describe(name):
    value = command('docker', 'inspect', '--type', 'container', name, check=False)
    if value.returncode:
        # Verify daemon availability before treating an exact container as absent.
        if 'no such' not in value.stderr.lower(): raise RuntimeError('container engine unavailable')
        return None
    return json.loads(value.stdout)[0]


def owned(slot, key):
    container = describe(f'wabp-companion-{slot}')
    if container and (container['Config']['Labels'] or {}).get(OWNER) != key:
        raise ValueError('unrelated container holds the companion name')
    return container


def retire(slot, key):
    container = owned(slot, key)
    if container:
        if container['State']['Running']:
            command('docker', 'stop', '-t', '30', container['Id'], timeout=45)
        command('docker', 'rm', container['Id'])


def links(slot):
    return 'src' + str(slot), 'srp' + str(slot)


def owned_firewall(slot):
    name = 'sr_companion_' + str(slot)
    listed = command('nft', '-j', 'list', 'table', 'inet', name, check=False)
    if listed.returncode:
        return False
    tables = [entry['table'] for entry in json.loads(listed.stdout)['nftables'] if 'table' in entry]
    if len(tables) != 1 or tables[0].get('comment') != 'silver-rabbit-companion:' + str(slot):
        raise ValueError('unrelated firewall table holds the companion name')
    return True


def firewall(slot, outdev, source):
    veth, _ = links(slot)
    # Each account table is independent. A stopped controller cannot keep forwarding:
    # packets, including established flows, must match a non-expired interface element.
    name = 'sr_companion_' + str(slot)
    old = owned_firewall(slot)
    body = (f'delete table inet {name}\n' if old else '') + f'''table inet {name} {{
      comment "silver-rabbit-companion:{slot}"
      set live {{ type ifname; flags timeout; }}
      chain input {{ type filter hook input priority -50; policy accept; iifname "{veth}" drop; }}
      chain forward {{ type filter hook forward priority -50; policy accept;
        iifname "{veth}" jump outbound;
        oifname "{veth}" jump inbound;
      }}
      chain outbound {{
        iifname @live ip saddr {source} oifname "{outdev}" accept;
        drop;
      }}
      chain inbound {{
        oifname @live ct state established,related accept;
        drop;
      }}
      chain nat {{ type nat hook postrouting priority srcnat; policy accept;
        ip saddr {source} oifname "{outdev}" masquerade;
      }}
    }}
'''
    command('nft', '-f', '-', data=body)
    return name


def permit(slot, until=None):
    if not owned_firewall(slot): raise ValueError('companion firewall missing')
    ttl = LEASE if until is None else min(LEASE, int(until - time.time()))
    if ttl < 1:
        revoke(slot)
        raise ValueError('host route proof expired')
    name = 'sr_companion_' + str(slot)
    veth, _ = links(slot)
    command('nft', '-f', '-', data=f'flush set inet {name} live\nadd element inet {name} live {{ "{veth}" timeout {ttl}s }}\n')


def docker_forward(slot, add):
    # Docker's FORWARD policy may be DROP. Our earlier nft hook enforces the route.
    veth, _ = links(slot)
    if command('iptables', '-w', '2', '-S', 'DOCKER-USER', check=False).returncode:
        return
    for args in (['-i', veth], ['-o', veth, '-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED']):
        rule = [*args, '-m', 'comment', '--comment', f'sr-companion-{slot}', '-j', 'ACCEPT']
        exists = command('iptables', '-w', '2', '-C', 'DOCKER-USER', *rule, check=False).returncode == 0
        if exists != add:
            command('iptables', '-w', '2', '-I' if add else '-D', 'DOCKER-USER', *rule)


def setup_network(slot, container, block, table, outdev):
    pid = str(container['State']['Pid'])
    if int(pid) <= 1 or container['HostConfig']['NetworkMode'] != 'none':
        raise ValueError('worker must start network-disabled')
    veth, peer = links(slot)
    gateway, source = block.network_address + 1, block.network_address + 2
    # The route and firewall guard are in place before bringing either end up.
    firewall(slot, outdev, source)
    command('ip', 'link', 'add', veth, 'type', 'veth', 'peer', 'name', peer)
    # iproute2 can accept an alias on link add without retaining it.
    command('ip', 'link', 'set', 'dev', veth, 'alias', 'silver-rabbit-companion:' + str(slot))
    mtu = json.loads(command('ip', '-j', 'link', 'show', 'dev', outdev).stdout)[0]['mtu']
    command('ip', 'link', 'set', veth, 'mtu', mtu)
    command('ip', 'link', 'set', peer, 'mtu', mtu, 'netns', pid)
    command('ip', 'addr', 'add', f'{gateway}/30', 'dev', veth)
    command('ip', '-4', 'rule', 'add', 'pref', '5211', 'iif', veth, 'unreachable')
    command('ip', '-4', 'rule', 'add', 'pref', '5210', 'iif', veth, 'lookup', table)
    docker_forward(slot, True)
    ns = ['nsenter', '-t', pid, '-n', 'ip']
    command(*ns, 'link', 'set', peer, 'name', 'eth0')
    command(*ns, 'addr', 'add', f'{source}/30', 'dev', 'eth0')
    command(*ns, 'link', 'set', 'eth0', 'up')
    command(*ns, 'route', 'add', 'default', 'via', str(gateway))
    command('ip', 'link', 'set', veth, 'up')


def disable(slot, record):
    veth, _ = links(slot)
    name = 'sr_companion_' + str(slot)
    marked = owned_firewall(slot)
    if marked: revoke(slot)
    link = command('ip', '-j', 'link', 'show', 'dev', veth, check=False)
    if not link.returncode:
        if json.loads(link.stdout)[0].get('ifalias') != 'silver-rabbit-companion:' + str(slot):
            raise ValueError('unrelated network interface holds the companion name')
        command('ip', 'link', 'set', veth, 'down')
    docker_forward(slot, False)
    command('ip', '-4', 'rule', 'del', 'pref', '5210', 'iif', veth, 'lookup', record['table'], check=False)
    command('ip', '-4', 'rule', 'del', 'pref', '5211', 'iif', veth, 'unreachable', check=False)
    if not link.returncode:
        command('ip', 'link', 'del', veth, check=False)
    retire(slot, record['key'])
    if marked: command('nft', 'delete', 'table', 'inet', name)
    for root, names in ((record.get('viewerRoot'), ['control.sock']), (record.get('egressRoot'), ['egress.sock'])):
        if root:
            directory = Path(root) / record['key']
            for name in names:
                (directory/name).unlink(missing_ok=True)
            try: directory.rmdir()
            except FileNotFoundError: pass
            except OSError: pass  # A browser's saved crash data remains in its bounded IPC volume.
    (STATE/f'{slot}.resolv.conf').unlink(missing_ok=True)


def mkdir_worker(path, mode):
    path.mkdir(exist_ok=True, mode=mode)
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fchown(fd, 62003, 62003)
        os.fchmod(fd, mode)
    finally:
        os.close(fd)


def volume_root(name):
    volume = json.loads(command('docker', 'volume', 'inspect', name).stdout)[0]
    root = Path(volume['Mountpoint'])
    info = root.lstat()
    if (volume['Name'] != name or volume['Driver'] != 'local' or not stat.S_ISDIR(info.st_mode)
            or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o711 or not os.path.ismount(root)):
        raise ValueError('companion volume must be a mounted, root-owned mode 0711 filesystem')
    return root


def profile_mounts(profiles, mounts):
    args = []
    for profile in profiles:
        root, parts = profile_location(profile)
        mounted = mounts[root]
        if mounted['Type'] != 'volume':
            raise ValueError('expected a managed browser profile volume')
        # Docker resolves volume-subpath beneath the volume. Walk with directory FDs when
        # creating a workspace for the first time, including on volumes writable by the console.
        fd = os.open(mounted['Source'], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for part in parts:
                created = False
                try:
                    os.mkdir(part, mode=0o700, dir_fd=fd)
                    created = True
                except FileExistsError:
                    pass
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                os.close(fd)
                fd = child
                if created:
                    os.fchown(fd, 62003, 62003)
        finally:
            os.close(fd)
        sub = '/'.join(parts)
        args += ['--mount', f'type=volume,src={mounted["Name"]},volume-subpath={sub},dst={profile},volume-nocopy']
    return args


def start_worker(slot, record, block, outdev, dns, viewer):
    key = record['key']
    mounts = {m['Destination']: m for m in viewer['Mounts']}
    if mounts['/run/wabp-web/companions'].get('Name') != VIEWER_VOLUME:
        raise ValueError('active viewer lacks the companion volume')
    directory = volume_root(VIEWER_VOLUME) / key
    data = volume_root(EGRESS_VOLUME) / key
    mkdir_worker(directory, 0o700)
    mkdir_worker(data, 0o711)
    resolver = STATE / f'{slot}.resolv.conf'
    resolver.write_text(''.join(f'nameserver {address}\n' for address in dns))
    resolver.chmod(0o644)
    inside = '/run/wabp-web/companions/' + key
    security = viewer['HostConfig']['SecurityOpt'] or []
    args = ['docker','create','--pull','never','--name',f'wabp-companion-{slot}','--label',OWNER+'='+key,
            '--network','none','--hostname','wabp-whatsapp-web-runtime','--user','62003:62003',
            '--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--cgroup-parent','topomare-wabp.slice',
            '--memory','2g','--memory-swap','2560m','--cpus','2','--shm-size','128m','--pids-limit','512',
            '--tmpfs','/tmp:rw,nosuid,nodev,mode=1777,size=384m','--log-driver','local','--log-opt','max-size=2m',
            '--env','WABP_WEB_RUNTIME_SOCKET='+inside+'/control.sock','--env','WABP_COMPANION_WORKER_KEY='+key,
            '--env','WABP_COMPANION_SLOT='+str(slot),'--mount',f'type=bind,src={directory},dst={inside}',
            '--mount',f'type=bind,src={data},dst=/run/wabp-companion-egress',
            '--mount',f'type=bind,src={resolver},dst=/etc/resolv.conf,readonly']
    for option in security:
        if option.startswith('apparmor='): args += ['--security-opt', option]
    for group in viewer['HostConfig'].get('GroupAdd') or []:
        args += ['--group-add',group]
    for dev in viewer['HostConfig'].get('Devices') or []:
        if dev['PathOnHost'] == '/dev/video71': args += ['--device','/dev/video71:/dev/video71:rw']
    args += profile_mounts(record['profiles'], mounts)
    if owned(slot, key): raise ValueError('existing worker must be retired before replacement')
    cid = command(*args, viewer['Image']).stdout.strip()
    command('docker','start',cid)
    container = describe(cid)
    setup_network(slot, container, block, record['table'], outdev)
    return cid


def direct_route():
    choice = json.loads(command('ip','-j','-4','route','get','1.1.1.1').stdout)[0]['dev']
    if not re.fullmatch(r'[a-zA-Z0-9_.-]{1,15}', choice): raise ValueError('invalid direct uplink')
    for path in (Path('/run/systemd/resolve/resolv.conf'), Path('/etc/resolv.conf')):
        if path.exists():
            servers = []
            for line in path.read_text().splitlines():
                parts = line.split()
                if len(parts) == 2 and parts[0] == 'nameserver':
                    ip = ipaddress.ip_address(parts[1])
                    if ip.version == 4 and not ip.is_loopback: servers.append(str(ip))
            if servers: return 'main', choice, servers
    raise ValueError('host has no reachable IPv4 resolver')


def publish_snapshot(console, policy, routes, exits):
    # Only the successful net/Android reconciliation can renew this root-owned input.
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    atomic(STATE/'policy.json', {'console': str(console), 'policy': {
        'revision': policy['revision'],
        **({'identityMode': policy['identityMode']} if 'identityMode' in policy else {}),
        'accounts': [
            {k: a[k] for k in ('slot', 'key', 'profiles')} for a in policy['accounts']
        ]}, 'routes': routes, 'exits': exits})
    # Two independent renewals cannot extend an older upstream policy past its own expiry.
    stamp = min(time.time(), policy['_expires'] - HOST_LEASE)
    os.utime(STATE/'policy.json', (stamp, stamp), follow_symlinks=False)


def withdraw():
    (STATE/'policy.json').unlink(missing_ok=True)


def check_prefix(block, slot):
    veth, _ = links(slot)
    for route in json.loads(command('ip', '-j', '-4', 'route', 'show', 'table', 'all').stdout):
        dst = route.get('dst')
        if dst and dst != 'default' and route.get('dev') != veth and block.overlaps(ipaddress.IPv4Network(dst, strict=False)):
            raise ValueError('namespace prefix overlaps an existing network')


def admitted():
    try:
        p = jsonfile(Path('/run/topomare/pressure-state.json'), 128_000, 90)
        g = jsonfile(Path('/run/topomare/workload-summary/background-throttle.json'), 128_000, 90)
        return (p['ioFullAvg10'] < 5 and p['consecutiveIoSamples'] == 0 and p['emergencyMode'] is False
                and g['starving'] is False and g['throttled'] is False)
    except (OSError, KeyError, ValueError):
        return False


def worker_ready(slot, record, container):
    if (not container or not container['State']['Running'] or record.get('id') != container['Id']
            or record.get('pid') != container['State']['Pid'] or container['HostConfig']['NetworkMode'] != 'none'
            or os.stat(f'/proc/{container["State"]["Pid"]}/ns/net').st_ino != record.get('netns')):
        return False
    return all((root / record['key'] / sock).is_socket() for root, sock in (
        (Path(record['egressRoot']), 'egress.sock'), (Path(record['viewerRoot']), 'control.sock')))


def revoke(slot):
    if not owned_firewall(slot): return
    command('nft', 'flush', 'set', 'inet', 'sr_companion_' + slot, 'live', check=False)


def reconcile(snapshot, memo):
    ledger = STATE/'workers.json'
    previous = jsonfile(ledger, 8_000_000) if ledger.exists() else {}
    routes = snapshot['routes'] if snapshot else {}
    accounts = snapshot['policy']['accounts'] if snapshot else []
    cfg = settings()
    wanted = {str(a['slot']): a for a in accounts if (cfg.get('all') or a['slot'] in cfg.get('slots', ()))
              and routes[str(a['slot'])]['route']}
    if snapshot is None:
        for slot in previous: revoke(slot)
        return
    viewer = describe(VIEWER) if wanted else None
    changed = False
    for slot in sorted(set(previous) | set(wanted), key=int):
        record = previous.get(slot)
        try:
            candidate = wanted.get(slot)
            target = None
            if candidate and viewer and viewer['State']['Running']:
                route = routes[slot]['route']
                table, outdev, dns = direct_route() if route == 'host' else snapshot['exits'][route]
                network = cfg['network']
                block = ipaddress.IPv4Network((network.network_address + 4*(int(slot)-1), 30))
                if not block.subnet_of(network): raise ValueError('no namespace address available')
                target = {'key':candidate['key'], 'route':route, 'table':str(table), 'out':outdev, 'dns':dns,
                          'network':str(block), 'profiles':candidate['profiles'], 'image':viewer['Image']}
            if record and (not target or any(record.get(k) != v for k,v in target.items())):
                revoke(slot)
                if slot in routes and not routes[slot]['route'] and (cfg.get('all') or int(slot) in cfg.get('slots', ())):
                    continue  # Keep the existing worker fenced through a temporary primary outage.
                if not changed and admitted():
                    disable(slot, record)
                    del previous[slot]
                    atomic(ledger, previous)
                    changed = True
                if candidate: raise ValueError('worker is changing routes')
                continue
            if not target:
                if candidate: raise ValueError('viewer worker image unavailable')
                continue
            if record:
                container = owned(slot, record['key'])
                if worker_ready(slot, record, container):
                    permit(slot, snapshot['_expires'])
                    routes[slot]['state'] = 'ready'
                    continue
                revoke(slot)
                if time.time() < record.get('retryAfter', 0) or changed or not admitted():
                    raise ValueError('worker is starting or held')
                disable(slot, record)
                del previous[slot]
                atomic(ledger, previous)
                changed = True
                raise ValueError('worker requires a fresh namespace')
            if len(previous) >= cfg['limit']: raise ValueError('worker capacity is full')
            if changed or not admitted(): raise ValueError('waiting for worker admission')
            check_prefix(block, slot)
            target.update(egressRoot=str(volume_root(EGRESS_VOLUME)), viewerRoot=str(volume_root(VIEWER_VOLUME)),
                          retryAfter=int(time.time())+600)
            # Save the receipt before the first mutation. Partial starts can't repeat every pass.
            previous[slot] = target
            atomic(ledger, previous)
            changed = True
            target['id'] = start_worker(slot, target, block, outdev, dns, viewer)
            target['pid'] = describe(target['id'])['State']['Pid']
            target['netns'] = os.stat(f'/proc/{target["pid"]}/ns/net').st_ino
            atomic(ledger, previous)
            routes[slot]['state'], routes[slot]['detail'] = 'blocked', 'Waiting for account worker sockets.'
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, KeyError):
            if record: revoke(slot)
            if slot in routes:
                routes[slot]['state'], routes[slot]['detail'] = 'blocked', 'Account worker unavailable or waiting for admission.'
    if snapshot:
        policy = snapshot['policy']
        report = {'format':1, 'revision':policy['revision'], 'accounts':routes}
        if 'identityMode' in policy:
            report['identityMode'] = policy['identityMode']
        if report != memo.get('report') or time.monotonic() - memo.get('at', 0) >= 45:
            now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds').replace('+00:00','Z')
            atomic(Path(snapshot['console'])/'companion-status.json', {**report, 'at':now}, 0o644)
            memo.update(report=report, at=time.monotonic())


def run():
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE/'controller.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        memo = {}
        while True:
            try:
                snapshot, stamp = jsonfile(STATE/'policy.json', 12_000_000, HOST_LEASE, with_mtime=True)
                snapshot['_expires'] = stamp + HOST_LEASE
            except (OSError, ValueError):
                snapshot = None
            try:
                reconcile(snapshot, memo)
                memo.pop('error', None)
            except (OSError, TypeError, KeyError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                if type(error).__name__ != memo.get('error'):
                    memo['error'] = type(error).__name__
                    print('Companion reconciliation unavailable: ' + memo['error'], flush=True)
            time.sleep(15)


if __name__ == '__main__':
    run()
