// Offline trust roots supplied by the operator, never from a submitted document or an HTTP request.
import {verify} from 'node:crypto';
import {catalogDigest} from '../../src/v175/d1-catalog.mjs';
const attestations=new WeakSet();
export const genuine=a=>attestations.has(a);
export const genesis='8576f3b4376a84db92508581bd9c93f355ddc8e9fbfca629332d0e597ce22d05';
const keyId=k=>k.export({type:'spki',format:'der'}).toString('base64');
export function verifier({members,witness,readFinalized,network:expected}){
 members=Object.freeze({...members});
 const keys=Object.values(members);
 if(keys.length!==3||[...keys,witness].some(k=>k?.type!=='public'||k.asymmetricKeyType!=='ed25519')||
   new Set([...keys,witness].map(keyId)).size!==4)throw Error('TRUST_ROOT');
 return async({network,digest,proof})=>{
  const {receipt:r,signatures,independent}=JSON.parse(proof);
  if(network!==expected||r.network!==expected||r.genesis!==genesis||r.digest!==digest||
    r.domain!=='a9/realm/genesis-gate/1'||r.rule!=='GENESIS_V1'||!['LEGACY_ONLY','ORDER_ROUND','SIX_AND_DUAL'].includes(r.scope)||!Array.isArray(signatures)||signatures.length>3||
    !/^[a-f0-9]{64}$/.test(r.anchor)||!/^[a-f0-9]{64}$/.test(r.scopeEvidence))throw Error('GOVERNANCE_REQUIRED');
  const payload=Buffer.from(JSON.stringify(r));
  const signers=new Set();
  for(const {id,sig} of signatures){
   if(!Object.hasOwn(members,id)||signers.has(id)||!verify(null,payload,members[id],Buffer.from(sig,'base64')))
     throw Error('SIGNATURE');
   signers.add(id);
  }
  if(signers.size<2||!verify(null,payload,witness,Buffer.from(independent,'base64')))throw Error('WITNESS');
  const ledger=await readFinalized({network,anchor:r.anchor});
  if(ledger?.final!==true||ledger.approved!==true||ledger.published!==true||ledger.scopeVerified!==true||
    ledger.authorizedMembership!==true||ledger.anchor!==r.anchor||ledger.approvalDomain!==r.domain||ledger.network!==network||ledger.genesis!==genesis||
    ledger.digest!==digest||ledger.announced!==r.announced||ledger.issued!==r.issued||
    ledger.scopeEvidence!==r.scopeEvidence||ledger.revoked!==false||
    !Array.isArray(ledger.signers)||![...signers].every(id=>ledger.signers.includes(id)))throw Error('ANCHOR');
  // A general approval cannot waive the historical rare cap. The independent reader must
  // confirm the specific interpretation, not merely the existence of an anchor.
  if(ledger.rule!==r.rule||ledger.scope!==r.scope||ledger.publicationFinal!==true||
    ledger.noticeDigest!==digest||ledger.noticeMultisig!==true)throw Error('SCOPE_EVIDENCE');
  if(r.scope==='LEGACY_ONLY'&&!(ledger.rareReview?.independent===true&&
    ledger.rareReview?.legacyDropsOnly===true&&ledger.rareReview?.evidence===r.scopeEvidence&&
    ledger.rareReview?.digest===digest&&ledger.rareReview?.revoked===false))throw Error('RARE_CLEARANCE');
  const window=ledger.window;
  if(r.scope==='SIX_AND_DUAL'&&(!window||window.verified!==true||window.final!==true||
    !Number.isSafeInteger(window.round)||window.round<1||window.asOf!==r.issued||
    window.thresholdAtIssue!==true||window.noticeBeforeDeadline!==true||
    window.originBasis!=='FIRST_ORIGINAL_MINTS'||window.newbieClaimsVerified!==true||
    !Number.isSafeInteger(window.deadline)||window.deadline<=r.issued||window.deadline-r.announced<172800||
    window.pendingRevocation!==false||window.basis!==r.scope||window.digest!==digest))
   throw Error('WINDOW_EVIDENCE');
  const a=Object.freeze({network,digest,scope:r.scope,rule:r.rule,proof,round:window?.round,deadline:window?.deadline,approved:true,published:true,anchored:true,owners:3,
    verifiedOwners:[...signers],governanceScopeConfirmed:true,scopeEvidence:r.scopeEvidence,
    announced:r.announced,issued:r.issued,evidence:await catalogDigest(r)});
  attestations.add(a);
  return a;
 };
}
export function requireEvidence(db,doc,a){
 if(db.localInventoryLab===true&&a.synthetic===true&&doc.kind==='policy'&&doc.rare==='ORDER_ROUND')return;
 if(!genuine(a)||a.rule!==doc.rule||a.scope!==(doc.kind==='policy'?doc.rare:doc.period?.basis)||a.announced!==doc.announced||a.issued!==doc.issued||a.scopeEvidence!==doc.scopeEvidence)
  throw Error('GOVERNANCE_REQUIRED');
}
