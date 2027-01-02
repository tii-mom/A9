import {generateKeyPairSync,sign} from 'node:crypto';
import {catalogDigest} from '../../src/v175/d1-catalog.mjs';
import {verifier,genesis} from '../../db/business/continuity-proof.mjs';
import {importDecision} from '../../db/business/inventory-governance.mjs';
import {proposal,network} from '../inventory-fixture.mjs';
// Ephemeral detached evidence and a separate simulated public receipt. No network or persistent key.
export async function signed(db,fields,now=200000){
 const [a,b,c,w]=Array.from({length:4},()=>generateKeyPairSync('ed25519'));
 const scopeEvidence=await catalogDigest(['test-only',fields]);
 const doc=await proposal(db,{rule:'GENESIS_V1',...fields,scopeEvidence});
 const digest=await catalogDigest(doc);
 const receipt={network,genesis,digest,domain:'a9/realm/genesis-gate/1',rule:doc.rule,scope:doc.rare??doc.period?.basis,anchor:await catalogDigest(['mock',digest]),
  scopeEvidence,announced:doc.announced,issued:doc.issued};
 const seal=k=>sign(null,Buffer.from(JSON.stringify(receipt)),k.privateKey).toString('base64');
 const proof=JSON.stringify({receipt,independent:seal(w),signatures:[{id:'a',sig:seal(a)},{id:'b',sig:seal(b)}]});
 const {round}=await db.prepare('SELECT max(round_id) round FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=?').bind(now).first();
 const ledger={...receipt,publicationFinal:true,noticeMultisig:true,noticeDigest:digest,
  rareReview:{independent:true,legacyDropsOnly:true,evidence:scopeEvidence,digest,revoked:false},
  window:{originBasis:'FIRST_ORIGINAL_MINTS',newbieClaimsVerified:true,verified:true,final:true,round,asOf:doc.issued,thresholdAtIssue:true,noticeBeforeDeadline:true,deadline:300000,pendingRevocation:false,basis:receipt.scope,digest},
  approvalDomain:receipt.domain,signers:['a','b'],authorizedMembership:true,final:true,approved:true,published:true,revoked:false,scopeVerified:true};
 const verify=verifier({network,members:{a:a.publicKey,b:b.publicKey,c:c.publicKey},witness:w.publicKey,readFinalized:async()=>ledger});
 return {doc,proof,ledger,opts:{network,now,verify},apply:()=>importDecision(db,doc,proof,{verify,now,network})};
}
