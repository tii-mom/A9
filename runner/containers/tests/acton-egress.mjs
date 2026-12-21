// Run in the isolated linux/amd64 image with --network none and a loopback TonCenter.
// A disposable signer and local CA exercise compilation + TLS. No usable RPC reply is ever supplied.
import {spawnSync, execFileSync} from 'node:child_process'
import {mkdtemp, rm, readFile, stat, mkdir, writeFile} from 'node:fs/promises'
import {readFileSync} from 'node:fs'
import {createServer} from 'node:https'
import assert from 'node:assert/strict'
import {checkActonSigner, createActonPromoBroadcaster, createActonGramRefundBroadcaster} from '../../../backend/src/acton-broadcaster.mjs'
import {formatTonAddress, normalizeTonAddress, parseTonAddress} from '../../../backend/src/ton-address.mjs'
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
async function verifyMainnet(fixture, paths, ca) {
  const {kind, mnemonic, owner, raw, testRaw} = fixture
  const file = base+'/.config/acton/wallets/global.wallets.toml'
  await mkdir(base+'/.config/acton/wallets',{recursive:true,mode:0o700})
  const toml = name => `[wallets.${name}]
kind = "${kind}"
workchain = 0
keys = { mnemonic = "${mnemonic}" }
[wallets.${name}.expected]
address-mainnet = "${owner}"
`
  let stage = 'setup'
  try {
    const config = {network:'mainnet', projectRoot, hotWalletName:'presaleHotWallet',
      expectedHotWalletAddress:owner, jettonMasterAddress:pinned.A9_JETTON_MASTER_ADDRESS,
      baseEnv:{...baseEnv,A9_NETWORK:'mainnet',ACTON_WALLETS_FILE:file,SSL_CERT_FILE:ca,TONCENTER_API_KEY:'fixture'}}
    const probe = overrides => checkActonSigner({...config,...overrides})
    const save = text => writeFile(file,text,{mode:0o600})
    assert.equal(normalizeTonAddress(owner),raw)
    assert.equal((await stat(base)).mode & 0o777,0o700)
    const canonical = toml('presaleHotWallet'), imported = toml('presalehotwallet')
    await save(canonical)
    assert.equal((await stat(file)).mode & 0o777,0o600)
    stage='canonical'
    assert.equal((await probe()).signerReady,true)
    stage='multiple'
    await save(canonical + imported)
    assert.equal((await probe()).signerReady,false)
    stage='mixed-case'
    await save(toml('PresaleHotWallet'))
    assert.equal((await probe()).signerReady,false)
    stage='forged-owner'
    // A declared owner is not proof. Acton's signer must derive the same address from the fixture.
    const unrelated = pinned.A9_PRESALE_HOT_WALLET_ADDRESS
    await save(imported.replace(owner, unrelated))
    assert.equal((await probe({expectedHotWalletAddress:unrelated})).signerReady,false)
    stage='lowercase'
    // A stock import only has expected.address-testnet. Verify the actual key independently.
    await save(imported.split('[wallets.presalehotwallet.expected]')[0])
    const list=JSON.parse(launch('wallet','list','--json')).wallets
    assert.equal(list.length,1)
    assert.equal(list[0].name,'presalehotwallet')
    assert.equal(parseTonAddress(list[0].address)?.testOnly,true)
    assert.equal(normalizeTonAddress(list[0].address),testRaw ?? raw)
    await save(imported.replace('address-mainnet','address-testnet').replace(owner,list[0].address))
    assert.deepEqual(await probe(),{signerReady:true,walletMatched:true,actonVersion:'1.1.0',lastPreflightError:null})
    stage='wrong-address'
    // Use an unrelated address and a testOnly spelling of the correct raw address.
    const marked = formatTonAddress(0,parseTonAddress(owner).hash,{testOnly:true})
    for (const addr of [unrelated, marked, ...(testRaw ? [testRaw] : [])]) {
      assert.equal((await probe({expectedHotWalletAddress:addr})).signerReady,false)
    }
    stage='wrong-network'
    assert.equal((await probe({network:'testnet'})).signerReady,false)
    assert.equal((await probe({baseEnv:{...config.baseEnv,A9_NETWORK:'testnet'}})).signerReady,false)
    const instruction={queryId:'1',recipient:pinned.A9_INTERNAL_TOPUP_SENDERS,jettonAmountRaw:'1',tonNano:'1'}
    for (const create of [createActonPromoBroadcaster,createActonGramRefundBroadcaster]) {
      await assert.rejects(create({...config,expectedHotWalletAddress:marked})(instruction),{notSent:true})
      await assert.rejects(create(config)({...instruction,recipient:marked}),{notSent:true})
    }
    assert.equal(paths.length,0)
    for (const [label, create] of [['transfer',createActonPromoBroadcaster],['refund',createActonGramRefundBroadcaster]]) {
      stage=label
      // Both real scripts verify scripts.wallet(name) against the SDK owner before
      // fetching the balance. The loopback stub denies that first read; no send.
      await assert.rejects(create(config)(instruction),{code:'ACTON_BROADCAST_UNKNOWN'})
      assert.deepEqual([...new Set(paths.map(x=>x.pathname))].sort(),['/api/v2/getAddressInformation','/api/v2/getShardAccountCell'])
      assert.ok(paths.every(x=>normalizeTonAddress(x.searchParams.get('address'))===raw))
      paths.length=0
    }
    console.log('PASS',kind,'complete')
  } catch {
    console.log('FAIL',kind,stage)
    throw Error('OFFLINE_SIGNER_CHECK_FAILED')
  }
}
try {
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
    paths.push(new URL(req.url,'https://'+h))
    res.writeHead(403,{'Content-Type':'application/json'})
    res.end('{"ok":false,"error":"fixture"}')
  })
  await new Promise((res,rej)=>server.once('error',rej).listen(443,'127.0.0.1',res))
  if (mainnet) {
    for (const fixture of JSON.parse(readFileSync(0,'utf8'))) await verifyMainnet(fixture,paths,ca)
  } else {
    launch('wallet','new','--name','a9-test-c','--global','--secure=false','--version','v4r2','--json')
    const [w]=JSON.parse(launch('wallet','list','--json')).wallets
    const send=createActonPromoBroadcaster({
      projectRoot, network:pinned.A9_NETWORK, hotWalletName:'a9-test-c', expectedHotWalletAddress:w.address,
      jettonMasterAddress:pinned.A9_JETTON_MASTER_ADDRESS,
      baseEnv:{...baseEnv,SSL_CERT_FILE:ca,TONCENTER_API_KEY:'fixture'}
    })
    await assert.rejects(send({queryId:'1',recipient:pinned.A9_INTERNAL_TOPUP_SENDERS,jettonAmountRaw:'1500000000000'}),
      {code:'ACTON_BROADCAST_UNKNOWN'})
    assert.deepEqual([...new Set(paths.map(x=>x.pathname))].sort(),['/api/v2/getAddressInformation','/api/v2/getShardAccountCell'])
  }
} finally {
  server?.close()
  await rm(base,{recursive:true,force:true})
}
