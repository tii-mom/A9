// Run in the isolated linux/amd64 image with --network none and a loopback TonCenter.
// A disposable signer and local CA exercise compilation + TLS. No usable RPC reply is ever supplied.
import {spawnSync, execFileSync} from 'node:child_process'
import {mkdtemp, rm, readFile, stat} from 'node:fs/promises'
import {createServer} from 'node:https'
import assert from 'node:assert/strict'
import {createActonPromoBroadcaster} from '../../../backend/src/acton-broadcaster.mjs'
const mainnet = process.argv.includes('--mainnet-loopback');
const pinned = mainnet ? (await import('../production.mjs')).PRODUCTION : (await import('../staging.mjs')).STAGING

process.umask(0o077)
assert.notEqual(process.getuid(),0)
const projectRoot='/app/contracts/v17.5'
const build=await stat(projectRoot+'/build')
assert.equal(build.uid,process.getuid())
assert.equal(build.mode & 0o777,0o700)
assert.equal((await stat(projectRoot)).uid,0)
const base=await mkdtemp('/dev/shm/fixture-')
const baseEnv={PATH:'/usr/local/bin:/usr/bin:/bin',HOME:base,ACTON_LOG_DIR:base,OPS_CONFIRM:'YES'}
function launch(...args){
  const p=spawnSync('acton',args,{encoding:'utf8',env:baseEnv,cwd:projectRoot,timeout:20000})
  assert.equal(p.status,0)
  return p.stdout
}
let server
try {
  launch('wallet','new','--name','a9-test-c','--global','--secure=false','--version','v4r2','--json')
  const [w]=JSON.parse(launch('wallet','list','--json')).wallets
  const h=mainnet?'toncenter.com':'testnet.toncenter.com'
  const {lookup} = await import('node:dns/promises')
  assert.deepEqual((await lookup(h,{all:true})).map(x=>x.address),['127.0.0.1'])
  if (mainnet) baseEnv.OPS_CONFIRM_MAINNET='YES'
  const ca=base+'/ca.crt', key=base+'/ca.key'
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-subj','/CN='+h,'-addext','subjectAltName=DNS:'+h,'-days','1','-keyout',key,'-out',ca],{stdio:'pipe'})
  const paths=[]
  server=createServer({key:await readFile(key),cert:await readFile(ca)},(req,res)=>{
    assert.ok(req.headers.host===h && req.headers['x-api-key']==='fixture')
    assert.equal(req.method,'GET')
    paths.push(new URL(req.url,'https://'+h).pathname)
    res.writeHead(403,{'Content-Type':'application/json'})
    res.end('{"ok":false,"error":"fixture"}')
  })
  await new Promise((res,rej)=>server.once('error',rej).listen(443,'127.0.0.1',res))
  const send=createActonPromoBroadcaster({
    projectRoot, network:pinned.A9_NETWORK, hotWalletName:'a9-test-c', expectedHotWalletAddress:w.address,
    jettonMasterAddress:pinned.A9_JETTON_MASTER_ADDRESS,
    baseEnv:{...baseEnv,SSL_CERT_FILE:ca,TONCENTER_API_KEY:'fixture'}
  })
  await assert.rejects(send({queryId:'1',recipient:pinned.A9_INTERNAL_TOPUP_SENDERS,jettonAmountRaw:'1500000000000'}),
    {code:'ACTON_BROADCAST_UNKNOWN'})
  assert.deepEqual([...new Set(paths)].sort(),['/api/v2/getAddressInformation','/api/v2/getShardAccountCell'])
} finally {
  server?.close()
  await rm(base,{recursive:true,force:true})
}
