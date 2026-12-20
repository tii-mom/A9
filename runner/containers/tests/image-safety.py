"""Audit the final image and all application layers, without dumping metadata or process output."""
import argparse, hashlib, json, os, pathlib, re, secrets, subprocess, tarfile, tempfile

ROOT = pathlib.Path(__file__).resolve().parents[3]
STAGING = 'a9-v175-testnet-staging-runner:local'
PRODUCTION = 'a9-v175-prod-runner:local'
CONTAINERS = ROOT/'runner/containers'
PEM_HEADER = b'-----BEGIN ' b'PRIVATE KEY-----'

def verify_source(rel,contents,prod):
    profile='production' if prod else 'staging'
    assert re.fullmatch(r'backend/src/[\w/-]+\.mjs|runner/containers/(runtime|'+profile+r'|entrypoint)\.mjs|contracts/v17\.5/(Acton\.toml|scripts/presale-(refund|transfer)\.tolk|contracts/(types|jetton/storage)\.tolk|\.acton/([\w/-]+\.tolk|\.version))',rel)
    source=ROOT/rel
    assert source.resolve()==source and source.is_file()
    assert PEM_HEADER not in contents
    assert hashlib.sha256(contents).digest()==hashlib.sha256(source.read_bytes()).digest()

def production_context():
    context=CONTAINERS/'.context-production'
    assert context.resolve()==context and context.is_dir()
    # Use the actual daemon dependency graph; even unrelated backend sources are forbidden.
    graph=subprocess.run(['node','--input-type=module','-e',"""
        import {registerHooks} from 'node:module';
        import {fileURLToPath} from 'node:url';
        import {relative} from 'node:path';
        const paths = new Set();
        registerHooks({resolve(specifier,ctx,next){
            const r=next(specifier,ctx);
            if(!r.url.startsWith('node:')) paths.add(relative(process.cwd(),fileURLToPath(r.url)));
            return r;
        }});
        await import('./backend/src/payout-daemon.mjs');
        console.log(JSON.stringify([...paths]));
    """],cwd=ROOT,capture_output=True,timeout=30,env={'PATH':os.environ['PATH']})
    assert graph.returncode==0
    expected=set(json.loads(graph.stdout))
    assert 'backend/src/payout-daemon.mjs' in expected
    expected.update('runner/containers/'+name+'.mjs' for name in ('entrypoint','runtime','production'))
    contract=ROOT/'contracts/v17.5'
    expected.update(str((contract/name).relative_to(ROOT)) for name in (
        'Acton.toml','scripts/presale-transfer.tolk','scripts/presale-refund.tolk',
        'contracts/types.tolk','contracts/jetton/storage.tolk','.acton/.version'))
    expected.update(str(p.relative_to(ROOT)) for p in (contract/'.acton').rglob('*.tolk')
                    if re.fullmatch(r'[\w/-]+\.tolk',str(p.relative_to(contract/'.acton'))))
    paths={context/'app'/rel for rel in expected} | {context/'Dockerfile',context/'acton.tar.gz'}
    dirs={p for f in paths for p in f.parents if context in p.parents}
    actual=set(context.rglob('*'))
    assert actual==paths|dirs and not any(p.is_symlink() for p in actual)
    assert all(p.is_file() for p in paths) and all(p.is_dir() for p in dirs)
    for rel in expected:
        verify_source(rel,(context/'app'/rel).read_bytes(),True)
    assert hashlib.sha256((context/'acton.tar.gz').read_bytes()).hexdigest()=='c2e640eacbb5b6ece1c343cab2ab6d2db74643d0706777aad181ed7e6e1bfc16'
    recipe=(context/'Dockerfile').read_bytes()
    assert recipe==(CONTAINERS/'Dockerfile').read_bytes()
    assert re.findall(rb'(?im)^USER\s+([^\n]+)',recipe)[-1]==b'node'
    assert b'install -d -m 0700 -o node -g node /app/contracts/v17.5/build' in recipe
    assert re.findall(rb'(?im)^ENV\s+([^\n]+)',recipe)==[b'NODE_ENV=production HOME=/tmp/runner']
    print('PASS production context, dependency and source hashes:',len(expected),'files + Dockerfile and pinned Acton')
    return expected
def run(args, **kwargs):
    return subprocess.run(['docker',*args],capture_output=True,timeout=90,**kwargs)

def inspect(image,expected):
    info = json.loads(run(['image','inspect',image]).stdout)[0]
    assert image in info['RepoTags']
    image_id=info['Id']
    assert info['Architecture']=='amd64' and info['Os']=='linux'
    assert info['Config']['User']=='node' and not info['Config'].get('ExposedPorts')
    assert not any(re.search(r'(?i)wallet|token|secret|pass|credential|auth|key|mnemonic|seed|private',x.split('=')[0])
                   for x in info['Config']['Env'])
    if expected:
        assert all(x.split('=',1)[0] in {'PATH','NODE_VERSION','YARN_VERSION','HOME','NODE_ENV'}
                   for x in info['Config']['Env'])
    # Scan layers even if a later layer deleted a file.
    files=set()
    with tempfile.TemporaryDirectory() as d:
        path=pathlib.Path(d)/'image.tar'
        assert run(['image','save','-o',str(path),image_id]).returncode==0
        with tarfile.open(path) as bundle:
            layers=json.load(bundle.extractfile('manifest.json'))[0]['Layers']
            for name in layers:
                with tarfile.open(fileobj=bundle.extractfile(name),mode='r|*') as layer:
                    for f in layer:
                        n=f.name.removeprefix('./')
                        assert not re.search(r'(^|/)(\.env(?:\..*)?|\.dev\.vars.*|\.wrangler|\.ssh|\.git|[^/]*wallets\.toml|id_rsa|id_ed25519|acton\.tar\.gz)(/|$)',n)
                        if not n.startswith('app/') or f.isdir(): continue
                        assert f.isfile()
                        rel=n[4:]
                        contents=layer.extractfile(f).read()
                        verify_source(rel,contents,image==PRODUCTION)
                        files.add(rel)
    assert 'runner/containers/entrypoint.mjs' in files
    assert files==expected if expected else 'runner/containers/staging.mjs' in files
    print('PASS image layers, allowlist and source hashes:',len(files),'files, non-root amd64')
    return image_id

def check(image,prod):
    base=['run','--pull=never','--rm','--network','none','--read-only','--tmpfs','/tmp:rw,nosuid,nodev',
          '--cap-drop=ALL','--security-opt','no-new-privileges','--platform','linux/amd64']
    command='mkdir -p "$HOME" && cd /app/contracts/v17.5 && test "$(stat -c %u:%a build)" = "$(id -u):700" && acton check scripts/presale-transfer.tolk && acton check scripts/presale-refund.tolk'
    assert run([*base,'--entrypoint','sh',image,'-ec',command]).returncode==0
    print('PASS both Acton scripts checked offline')
    fixture='runner/containers/tests/acton-egress.mjs'
    # Only scratch directories are writable. Acton creates its compiler output under build/.
    host='toncenter.com' if prod else 'testnet.toncenter.com'
    args=[*base,'--tmpfs','/app/contracts/v17.5/build:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700',
          '--log-driver=none','--ulimit','core=0:0','--add-host',host+':127.0.0.1',
          '-v',f'{ROOT/fixture}:/app/{fixture}:ro','--entrypoint','node','-i',image,f'/app/{fixture}']
    if prod:
        result=subprocess.run(['node',str(CONTAINERS/'tests/acton-mainnet-fixtures.mjs'),*args,'--mainnet-loopback'],
                              capture_output=True,timeout=200)
        for line in result.stdout.splitlines():
            if re.fullmatch(rb'(PASS|FAIL) v[345]r[12] [a-z-]+',line): print(line.decode())
    else:
        result=run(args)
    assert result.returncode==0
    print('PASS non-root Acton script, TLS and request headers on loopback:',host)
    marker='invalid-'+secrets.token_hex(16)
    # Intentionally malformed local data only, never run the signer.
    for values in [{'CLOUDFLARE_API_TOKEN':marker},{'RUNNER_MODE':'live'},
                   {'RUNNER_MODE':'probe','TONCENTER_API_KEY':marker},{'A9_NETWORK':'testnet' if prod else 'mainnet'},
                   {'RUNNER_MODE':'live','RUNNER_CONFIRM':(PRODUCTION if prod else STAGING).split(':')[0],
                    'TONCENTER_API_KEY':marker,'A9_ACTON_WALLET':marker}]:
        if prod: values.setdefault('A9_NETWORK','mainnet')
        flags=[opt for k in values for opt in ['--env',k]]
        result=run([*base,*flags,image,'--once'],env={**os.environ,**values})
        assert result.returncode==1 and b'startup-or-runtime-failed' in result.stdout
        assert marker.encode() not in result.stdout+result.stderr
    print('PASS 5 fail-closed configuration and output checks')

if __name__=='__main__':
    if not __debug__: raise SystemExit('Assertions required')
    parser=argparse.ArgumentParser()
    parser.add_argument('--production',action='store_true')
    parser.add_argument('--context-only',action='store_true')
    args=parser.parse_args()
    if args.context_only and not args.production: parser.error('--context-only requires --production')
    expected=production_context() if args.production else None
    if not args.context_only:
        check(inspect(PRODUCTION if args.production else STAGING,expected),args.production)
