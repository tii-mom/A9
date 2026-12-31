import test from 'node:test'
import assert from 'node:assert/strict'
import {signingFixture} from './signing-fixture.mjs'
import {createPublicKey,verify} from 'node:crypto'
test('Bound private Workers enforce independent signing roles and reject foreign requests',async t=>{
 const {A9,T9}=await signingFixture(t)
 assert.notEqual(A9.publicKey,T9.publicKey)
 const at=Date.now(),user='80402',wallet='0:'+'1'.repeat(64)
 const terms={v:1,network:'-239',domain:'t9.lat',room:1,wallet,at,user}
 const alloc={...terms,purpose:'T9_ALLOCATION',iss:'T9',aud:'A9',kind:'starter',club:'solo:80402',amount:'100000000000',
  card:null,round:1,expires:at+60000,subject:'3'.repeat(64),ref:'4'.repeat(32)}
 const account={...terms,purpose:'A9_ACCOUNT',iss:'A9',aud:'T9',starterEligible:true,starterTeam:'solo:80402'}
 for(const [signer,record,other] of [[T9,alloc,A9],[A9,account,T9]]){
  const s=JSON.stringify(record),sig=Buffer.from(await signer.sign(s),'base64url')
  const key=k=>createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:k.publicKey}})
  assert(verify(null,Buffer.from(s),key(signer),sig));assert(!verify(null,Buffer.from(s),key(other),sig))
  assert(!verify(null,Buffer.from(s+' '),key(signer),sig))
  await assert.rejects(other.sign(s))
  for(const update of [{network:'-3'},{domain:'bad.invalid'},{room:2},{at:at-90000},{amount:'999'},{transaction:'no'}])
    await assert.rejects(signer.sign(JSON.stringify({...record,...update})))
 }
})
