#!/usr/bin/env python3
"""Measure public WhatsApp client surfaces at fixed upstream revisions."""
import argparse
import concurrent.futures
import itertools
import json
import re
import subprocess
import tarfile
import tempfile
import urllib.request
from pathlib import Path, PurePosixPath

# A wrapper contributes symbols to the same linked provider family.
SOURCES = {
    "tulir/whatsmeow": ("whatsmeow", "f9f3b1a41006e943fb35f90a72958c2415ec9a9c", "MPL-2.0"),
    "asternic/wuzapi": ("whatsmeow", "a911bd3b5b01122443078be67a8863694c243e09", "MIT"),
    "WhiskeySockets/Baileys": ("baileys", "6ac63d574da524cbe508ad92cd88bbad9fffa2ec", "MIT"),
    "wwebjs/whatsapp-web.js": ("web", "38eb45b2759450cc6fccb6a7a3f2cbc3bdb87db2", "Apache-2.0"),
    "wppconnect-team/wa-js": ("web", "6a3dfa03bae8e1704546c2310bdff0d4173f280b", "Apache-2.0"),
    "vinikjkkj/zapo": ("zapo", "702fefc7de5cab0eedd43a24fbeb359caf6160ef", "MIT"),
    "rafaelsantana6/zapo-rest": ("zapo", "1ba06a8260dbfd3378629a74773ac2e8218c83c3", "MIT"),
    "raoltech/baileys": ("raoltech", "85683979188851789af85f0aec609bd3ca03cc41", "GPL-3.0-or-later"),
    "Yudzxml/Baileys": ("yudzxml", "68cd37932048a0b1ebf70d6f05fd84326b7d1d7e", "MIT with additional MessageBuilder notice"),
    "oxidezap/whatsapp-rust": ("rust", "d1e0791fa3722f9d1664cefc4b0d51beef104aa0", "MIT"),
}

def useful(path):
    if any(part in ('vendor','__tests__','tests','WAProto','spec') for part in path.parts):
        return False
    return (path.suffix in ('.go','.js','.ts','.rs') or str(path)=='openapi.json') and not path.name.endswith(('_test.go','.pb.go','.test.ts'))

def download(root, repo):
    rev=SOURCES[repo][1]
    destination=root/repo
    url=f'https://codeload.github.com/{repo}/tar.gz/{rev}'
    with urllib.request.urlopen(url,timeout=60) as stream,tarfile.open(fileobj=stream,mode='r|gz') as archive:
        for member in archive:
            path=PurePosixPath(*PurePosixPath(member.name).parts[1:])
            if member.isfile() and member.size<7_000_000 and not path.is_absolute() and '..' not in path.parts and useful(path):
                target=destination/path
                target.parent.mkdir(parents=True,exist_ok=True)
                target.write_bytes(archive.extractfile(member).read())

def collect(root, repo):
    base=root/repo
    records={}
    def add(path,line,name):
        if name not in records:
            records[name]=[str(path.relative_to(base)),line]
    def lines(path):
        return path.read_text().splitlines()
    def match_files(paths,regex,prefix=''):
        for path in sorted(paths):
            if useful(path.relative_to(base)):
                for no,line in enumerate(lines(path),1):
                    m=re.search(regex,line)
                    if m:add(path,no,prefix+m.group(1))
    if repo=='tulir/whatsmeow':
        match_files(base.glob('*.go'),r'^func \(\w+ \*Client\) ([A-Z]\w*)\(')
    elif repo=='asternic/wuzapi':
        path=base/'routes.go'
        for no,line in enumerate(lines(path),1):
            m=re.search(r's\.router\.Handle\("([^"]+)".*?s\.(\w+)\(\).*?Methods\("(\w+)"',line)
            if m:add(path,no,m[3]+' '+m[1]+ ' '+m[2])
    elif repo=='wwebjs/whatsapp-web.js':
        path=base/'index.d.ts';owner=''
        for no,line in enumerate(lines(path),1):
            m=re.match(r'    export (?:abstract )?(?:class|interface) (\w+)',line)
            if m:owner=m[1]
            elif re.match(r'^    }',line):owner=''
            elif owner:
                m=re.match(r'^        (?:static )?(\w+)(?:\(|:\s*\()',line)
                if m and m[1]!='constructor':add(path,no,owner+'.'+m[1])
    elif repo=='wppconnect-team/wa-js':
        for directory in sorted((base/'src').iterdir()):
            if directory.name in ('whatsapp','loader','assert','util','config','gtag','enums'):continue
            index=directory/'functions/index.ts'
            if not index.exists():continue
            exports=index.read_text()
            for path in sorted(directory.glob('functions/*.ts')):
                if path.stem=='index' or not re.search(r"from ['\"]\./"+re.escape(path.stem)+r"['\"]",exports):continue
                match_files([path],r'^export (?:async )?function (\w+)\b',directory.name+'.')
    elif repo=='rafaelsantana6/zapo-rest':
        path=base/'openapi.json'
        file_lines=lines(path)
        # Exact source line of each path, including documents with several HTTP verbs.
        positions={m[1]:n for n,s in enumerate(file_lines,1) if (m:=re.match(r'^    "(/[^"]+)":',s))}
        for route,verbs in json.loads(path.read_text())['paths'].items():
            for verb,op in verbs.items():
                if verb in ('get','post','patch','put','delete'):
                    add(path,positions[route],verb.upper()+' '+route+' '+op.get('summary',''))
    elif repo=='vinikjkkj/zapo':
        path=base/'src/client/WaClient.ts'
        match_files([path],r'^    public (?:async )?(\w+)\(')
        for namespace,interface in re.findall(r'public get (\w+)\(\): (Wa\w+)',path.read_text()):
            candidates=list((base/'src').glob('**/'+interface+'.ts'))
            if not candidates:continue
            p=candidates[0];active=False
            for no,line in enumerate(lines(p),1):
                if re.match(r'export (?:interface|class) '+interface+r'\b',line):active=True
                elif line.startswith('}'):active=False
                elif active:
                    m=re.match(r'    (?:readonly |public (?:async )?)(\w+)(?::\s*(?:<|\()|\()',line)
                    if m:add(p,no,namespace+'.'+m[1])
    elif repo=='oxidezap/whatsapp-rust':
        paths=list((base/'src/features').rglob('*.rs'))+list((base/'src/client').rglob('*.rs'))+[base/'src/client.rs']
        public_types=set()
        for path in paths:
            public_types.update(re.findall(r'^pub (?:struct|enum|type) (\w+)', path.read_text(), re.M))
        for path in sorted(paths):
            owner=''
            for no,line in enumerate(lines(path),1):
                m=re.match(r"impl(?:<[^>]*>)?\s+(\w+)",line)
                if m:owner=m[1]
                elif line.startswith('}'):owner=''
                elif owner:
                    m=re.match(r'    pub (?:async )?fn (\w+)',line)
                    if m and owner in public_types:add(path,no,owner+'.'+m[1])
    elif repo=='Yudzxml/Baileys':
        match_files([base/'lib/Socket/index.d.ts'],r'^    (\w+): \(')
        for path in sorted((base/'lib/MessageBuilder').glob('*.d.ts')):
            owner=''
            for no,line in enumerate(lines(path),1):
                m=re.match(r'export declare class (\w+)',line)
                if m:owner=m[1]
                elif line.startswith('}'):owner=''
                elif owner:
                    m=re.match(r'^  (?:static )?(\w+)\(',line)
                    if m and m[1]!='constructor':add(path,no,owner+'.'+m[1])
    else:
        directory=base/'src/Socket'
        for path in sorted(directory.glob('*')):
            if path.suffix not in ('.ts','.js'):continue
            if path.stem=='message-builders':
                match_files([path],r'^    (?:async )?(\w+)\(','MessageBuilder.');continue
            source=lines(path)
            indexes=[i for i,line in enumerate(source) if re.match(r'^(?:\t|    )return \{',line)]
            if not indexes:continue
            i=indexes[-1]
            for no,line in enumerate(source[i+1:],i+2):
                if re.match(r'^(?:\t|    )}',line):break
                m=re.match(r'^(?:\t\t|        )(\w+)\s*(?:[:,]|$)',line)
                if m:add(path,no,m[1])
    if repo=='raoltech/baileys':
        path=base/'src/Builders/index.js'
        owner=''
        for no,line in enumerate(lines(path),1):
            m=re.match(r'class (BaseBuilder|Button|ButtonV2|Carousel|AIRich)\b',line)
            if m:owner=m[1]
            elif line.startswith('}'):owner=''
            elif owner:
                m=re.match(r'    (?:(?:static|async) )*(\w+)\(',line)
                if m and m[1]!='constructor':add(path,no,owner+'.'+m[1])
    # A single sendMessage entry selects distinct wire operations. Retain the
    # discriminator's exact source location as well as the generic entry point.
    if repo=='WhiskeySockets/Baileys':
        message_types=base/'src/Types/Message.ts'
        content=lines(message_types)
        start=next(i for i,s in enumerate(content) if 'export type AnyMediaMessageContent' in s)
        end=next(i for i,s in enumerate(content) if 'export type AnyMessageContent' in s)
        for i in range(start,end):
            m=re.search(r'(?:^\s*|\{\s*)(text|image|video|document|audio|sticker|poll|event|album|contacts|location):\s',content[i])
            if m:add(message_types,i+1,'sendMessage('+m[1]+')')
    if not records: raise ValueError(f'No public operations found for {repo}')
    return dict(sorted(records.items()))

def fold(value):
    return re.sub(r'[^a-z0-9]','',value.lower())

# The upstream families WABP runs on: whatsmeow is its only transport, and whatsapp-web.js stays for Web-only
# feature gaps and private probes. Baileys was removed on 12-09.
RETAINED={'web','whatsmeow'}
RETIRED={'baileys'}

# WABP's own implementations of reviewed operations that the retained upstream surfaces lack. They run on whatsmeow,
# through its daemon or its protocol bridge (/v1/protocol/iq), under WABP's own names, so the upstream name survey
# cannot see them. Each port names the WABP control or transport method, the file that implements it, a symbol that
# must appear in that file, and how the port was qualified. They are host integrations, recorded separately from
# upstream name matches.
NATIVE_ACCOUNT='src/platform/transport/whatsmeow/internal/daemon/native_account.go'
PORTS={
    'account.defaultTimer.read':('timer.read',NATIVE_ACCOUNT,'GetOwnDefaultTimer','fixture-read'),
    'account.username.available':('username.check',NATIVE_ACCOUNT,'CheckUsernameAvailability','fixture-read'),
    'account.username.self':('username.read',NATIVE_ACCOUNT,'GetUserInfo','fixture-read-unassigned'),
    'account.username.set':('username.claim',NATIVE_ACCOUNT,'SetOwnUsername','eligibility-required'),
    'account.username.remove':('username.release',NATIVE_ACCOUNT,'SetOwnUsername','eligibility-required'),
    'account.username.resolve':('username.resolve',NATIVE_ACCOUNT,'ResolveNativeUsername','eligibility-required'),
    # R1 (12-09) moved it from Baileys to the protocol bridge. Its IQ stanzas equal the Baileys encoder's
    # (ops/parity/protocol-bridge-fixtures.mts, protocol_bridge_test.go).
    'catalog.read':('getBusinessCatalog','src/platform/transport/protocol/businessCatalog.ts','readBusinessCatalog','wire-parity'),
    # whatsmeow has no album call: the daemon sends the parent and its items. A recipient's Pixel showed one native
    # album grid on 12-05 (docs/native-whatsapp-controls.md).
    'message.send.album':('sendNativeAlbumPart','src/platform/transport/whatsmeow/internal/daemon/native_album.go','handleNativeAlbumPart','device-recipient'),
}

def check_ports(operations,upstream_covered):
    """Fail when a port's evidence is gone, or when it is no longer needed."""
    repo_root=Path(__file__).resolve().parent.parent
    for operation,(control,source,symbol,_evidence) in PORTS.items():
        if operation not in operations:
            raise ValueError(f'Port {operation} is not a reviewed operation')
        if operation in upstream_covered:
            raise ValueError(f'Port {operation} is covered upstream by {sorted(RETAINED)}: remove the port')
        path=repo_root/source
        if not path.is_file():
            raise ValueError(f'Port {operation}: {source} does not exist')
        if not re.search(r'\b'+re.escape(symbol)+r'\b',path.read_text()):
            raise ValueError(f'Port {operation}: {symbol} is not in {source}')

def survey(root):
    """The public names of each pinned upstream, from source trees at root/owner/repo."""
    return {repo:collect(root,repo) for repo in SOURCES}

def stored_survey(inventory_path):
    """The public names a previous run recorded, for regenerating the report offline."""
    stored=json.loads(inventory_path.read_text())['sources']
    symbols={}
    for repo,(family,rev,license_name) in SOURCES.items():
        entry=stored.get(repo)
        if not entry or (entry['family'],entry['revision'],entry['license'])!=(family,rev,license_name):
            raise ValueError(f'{inventory_path} has no survey of {repo} at {rev}: run the survey again')
        symbols[repo]={name:(value[0],value[1]) for name,value in entry['symbols'].items()}
    return symbols

def run(symbols_by_repo,output):
    aliases=json.loads(Path(__file__).with_name('native-provider-operations.json').read_text())
    known={fold(alias):operation for operation,values in aliases.items() for alias in values}
    seen={}; sources={}
    for repo,(family,rev,license_name) in SOURCES.items():
        symbols=symbols_by_repo[repo];mapped={}
        for name,(path,line) in symbols.items():
            short=name.split(' ',2)[-1] if ' /' in name else name
            keys=[fold(short),fold(short.split('.')[-1])]
            operation=next((known[k] for k in keys if k in known),None)
            if operation:seen.setdefault(family,set()).add(operation)
            mapped[name]=[path,line]+([operation] if operation else [])
        sources[repo]={'family':family,'revision':rev,'license':license_name,'symbols':mapped}
    sets={f:seen.get(f,set()) for f,_,_ in SOURCES.values()}
    ranked=[]
    for f,ops in sorted(sets.items()):
        others=set.union(*(s for k,s in sets.items() if k!=f))
        ranked.append({'provider':f,'publicEntries':sum(len(v['symbols']) for v in sources.values() if v['family']==f),
                       'unmappedEntries':sum(1 for v in sources.values() if v['family']==f for symbol in v['symbols'].values() if len(symbol)==2),
                       'reviewedOperations':len(ops),'exclusiveReviewed':sorted(ops-others)})
    universe=set.union(*sets.values())
    trios=[]
    for trio in itertools.combinations(sorted(sets),3):
        union=set.union(*(sets[f] for f in trio))
        trios.append({'providers':list(trio),'covered':len(union),'missing':sorted(universe-union)})
    trios.sort(key=lambda t:(-t['covered'],-len(set(t['providers'])&RETAINED),t['providers']))
    upstream=set.union(*(sets[f] for f in RETAINED))
    check_ports(set(aliases),upstream)
    covered=upstream|PORTS.keys()
    retained_report={'providers':sorted(RETAINED),'upstreamCovered':len(upstream),
        'upstreamMissing':sorted(universe-upstream),
        'reviewedUniverse':len(universe),
        'ports':{op:{'control':p[0],'provider':'whatsmeow','source':p[1],'method':p[2],'evidence':p[3]} for op,p in PORTS.items()},
        'coveredWithPorts':len(covered),
        'remainingSourceGaps':sorted(universe-covered),
        # What each retired family reviewed beyond the retained upstreams, and whether a port took it over.
        'retired':{f:{'exclusive':sorted(sets[f]-upstream),'uncovered':sorted(sets[f]-covered)} for f in sorted(RETIRED)},
        'uniqueSourceNames':len(set.union(*(set(v['symbols']) for v in sources.values())))}
    output.write_text(json.dumps({'sources':sources,'ranking':ranked,'trios':trios,'retained':retained_report},ensure_ascii=False,separators=(',',':'),sort_keys=True)+'\n')

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    source=parser.add_mutually_exclusive_group()
    source.add_argument('--checkouts',type=Path,help='directory of Git checkouts at owner/repo')
    source.add_argument('--from-inventory',type=Path,help='reuse the upstream names of a previous inventory (offline); '
                        'recomputes the mappings, ranking, trios and retained coverage')
    parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args()
    if args.from_inventory:
        run(stored_survey(args.from_inventory),args.output)
    elif args.checkouts:
        for repo,(_,rev,_) in SOURCES.items():
            actual=subprocess.check_output(['git','-C',str(args.checkouts/repo),'rev-parse','HEAD'],text=True).strip()
            if actual!=rev: raise ValueError(f'Revision mismatch for {repo}')
        run(survey(args.checkouts),args.output)
    else:
        with tempfile.TemporaryDirectory(prefix='wabp-provider-api-') as name:
            root=Path(name)
            with concurrent.futures.ThreadPoolExecutor(2) as pool:list(pool.map(lambda repo:download(root,repo),SOURCES))
            run(survey(root),args.output)
