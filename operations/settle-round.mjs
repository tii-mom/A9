#!/usr/bin/env node
// Offline review. Only an explicit evidence digest and a fresh independent controller
// snapshot unlock an unsigned message for a multisig. There is no submission path.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { oracleConfig, replayEvidence } from '../backend/src/v175/round-oracle.mjs';
import { encodeMessage } from '../backend/src/v175/codec.mjs';
import { V175_CODE } from '../backend/src/v175/constants.mjs';
import { serializeBoc } from '../backend/src/ton-cell.mjs';
import { canonicalJson, normalizeRoundView, queryIdFromEvidenceHash } from './lib/market-oracle.mjs';

export async function reviewSettlement({config, row, roundId, snapshot, approve, nowSec=Math.floor(Date.now()/1000)}) {
  const cfg = oracleConfig(config);
  const evidence = replayEvidence(cfg,row);
  const { round, observation, network, controller, signers } = evidence;
  if (roundId !== evidence.roundId || !Number.isSafeInteger(nowSec) || nowSec < observation.windowEndSec
      || evidence.samples.some(s=>s.fetched_at>nowSec)) throw Error('ROUND_MISMATCH');
  const result = { network, controller, roundId, signers, evidenceDigest:row.evidence_digest,
    observation, manualReviewRequired:true, authorized:false };
  if (approve === undefined) return result;
  if (approve !== row.evidence_digest || snapshot?.network !== network || snapshot.controller !== controller
      || snapshot.protocolVersion !== 'v17.5' || snapshot.codeVerified !== true
      || snapshot.codeHash !== V175_CODE.roundController || snapshot.currentRoundId !== roundId
      || snapshot.round?.roundId !== roundId || snapshot.keeper !== signers[0] || snapshot.roundOpener !== signers[1]
      || !Number.isSafeInteger(snapshot.syncedAt) || snapshot.syncedAt > nowSec*1000
      || nowSec*1000-snapshot.syncedAt > 15000 || snapshot.syncedAt < observation.windowEndSec*1000
      || Object.entries(cfg.policy.timing).some(([k,v])=>snapshot.timing?.[k]!==v)
      || canonicalJson(normalizeRoundView(snapshot.round)) !== canonicalJson(round)) {
    throw Error('REVIEW_MISMATCH');
  }
  const queryId = queryIdFromEvidenceHash(row.evidence_digest);
  const cell = encodeMessage('SettleRound',{queryId:BigInt(queryId),roundId:BigInt(roundId),
    qualifiedCandles:BigInt(observation.qualifiedCandles),candleHash:BigInt(observation.candleHash)});
  return {...result,unsigned:{destination:controller,amountNano:'350000000',queryId,bodyBocBase64:await serializeBoc(cell),
    bodyCellHash:await cell.hashHex(),reviewExpiresAt:nowSec+cfg.policy.validitySeconds}};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values} = parseArgs({options:Object.fromEntries(
      ['config','row','round','snapshot','approve'].map(k=>[k,{type:'string'}]))});
    const read = path => JSON.parse(readFileSync(path,'utf8'));
    const result = await reviewSettlement({config:read(values.config),row:read(values.row),roundId:Number(values.round),
      snapshot:values.snapshot ? read(values.snapshot) : undefined,approve:values.approve});
    console.log(JSON.stringify(result,null,2));
  } catch {
    console.error('SETTLEMENT_REVIEW_BLOCKED');
    process.exitCode=1;
  }
}
