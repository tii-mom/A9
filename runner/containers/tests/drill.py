"""Local Docker drill. No external network, production data, signed messages or secrets."""
import json, pathlib, re, secrets, subprocess, tempfile, time

ROOT = pathlib.Path(__file__).resolve().parents[3]
SRC = ROOT / 'runner/containers'
IMAGE = 'a9-v175-testnet-staging-runner:local'
PREFIX = 'a9-p02b-' + secrets.token_hex(5)
NET, DB, A, B = [PREFIX + '-' + s for s in ['net', 'db', 'a', 'b']]
APP = '/app/runner/containers/'
created = []

def docker(*args, check=True):
    r = subprocess.run(['docker',*args], capture_output=True,text=True,timeout=55)
    if check and r.returncode:
        category = re.findall(r'permission denied|[Pp]ort is already allocated|[Nn]o such file|[Nn]o such container|[Ii]nvalid mount|[Nn]ot running', r.stderr)
        raise RuntimeError((args[0],r.returncode,category[:1]))
    return r.stdout.strip()

def mount(local,target):
    return ['--mount',f'type=bind,src={local},dst={target},readonly']

def launch(name, script, *extra):
    limits = [x for x in COMMON if name != DB or not x.startswith('--cpus=')]
    container = docker('run','-d','--name',name,*limits,*extra,
        *mount(SRC/'tests'/script,APP+'tests/'+script),
        '--entrypoint','node', IMAGE,APP+'tests/'+script)
    created.append(container)

def state(path='state'):
    raw = docker('exec',DB,'node','-e',
        "require('node:http').get('http://127.0.0.1/"+path+"',r=>r.pipe(process.stdout))",check=False)
    return json.loads(raw) if raw.startswith('{') else {}

def wait(predicate, timeout=28):
    end = time.monotonic()+timeout
    while time.monotonic()<end:
        result=state()
        if result and predicate(result): return result
        time.sleep(.45)
    raise RuntimeError('Timed out waiting for fixture')

COMMON = ['--network',NET,'--platform','linux/amd64','--read-only','--cap-drop=ALL',
    '--security-opt','no-new-privileges','--memory=1g','--cpus=0.25','--tmpfs','/tmp:rw,nosuid,nodev']
temp = tempfile.TemporaryDirectory(dir=ROOT)
fixture = pathlib.Path(temp.name) / 'schema.sql'
subprocess.run(['node', str(ROOT/'backend/db/build-fresh.mjs'), '--out', str(fixture)], check=True, timeout=30)
docker('network','create','--internal',NET)
try:
    assert docker('network','inspect','-f','{{.Internal}}',NET)=='true'
    launch(DB,'ledger.mjs','--network-alias','ledger.a9.internal',
        *mount(fixture,'/fixtures/schema.sql'),*mount(SRC/'d1-bridge.mjs',APP+'d1-bridge.mjs'))
    wait(lambda row: row['sends']==0)
    result=docker('run','--rm',*COMMON,'-e','CLOUDFLARE_APPLICATION_ID=local-metadata',IMAGE,'--once')
    assert json.loads(result)['status']=='probe-ok'
    print('PASS read-only private probe, internal network, no published ports',flush=True)
    launch(A,'daemon.mjs','--restart=on-failure:2')
    wait(lambda r:r['boots']==1)
    launch(B,'daemon.mjs')
    wait(lambda r:r['boots']==2 and r['standby']>0)
    assert 'drill ready' in docker('logs',A)
    assert 'drill standby' in docker('logs',B)
    assert 'drill ready' not in docker('logs',B)
    docker('stop','-t','10',B)
    print('PASS concurrent standby cannot process a tick',flush=True)
    state('unlock')
    pending=wait(lambda r:r['sends']>0)
    assert pending['payout']=='BROADCASTING' and pending['cursor']=='101'
    final=wait(lambda r:r['status']=='COMPLETED' and r['cards']==3,55)
    restarts=int(docker('inspect','-f','{{.RestartCount}}',A))
    assert restarts==1 and final['boots']==3 and final['resumed']==1
    assert final['sends']==final['attempts']==1 and final['payout']=='CONFIRMED'
    docker('stop','-t','15',A)
    assert docker('inspect','-f','{{.State.ExitCode}}',A)=='0'
    print('PASS restart=1 cursor=101 attempts=1 simulated_credits=1 CONFIRMED COMPLETED T2=3 graceful_stop=1')
except Exception:
    for name in (DB,A,B):
        log=docker('logs','--tail','12',name,check=False)
        print(name[-1], [s for s in log.splitlines() if re.fullmatch(r'(?:fixture (?:ready|status \d+ [a-zA-Z_,]+)|drill \w+)',s)][-4:])
        if log: print('state',docker('inspect','-f','{{.State.Status}} {{.State.ExitCode}}',name,check=False))
    print('fixture',state())
    raise
finally:
    for cid in reversed(created): docker('rm','-f',cid,check=False)
    docker('network','rm',NET,check=False)
    temp.cleanup()
