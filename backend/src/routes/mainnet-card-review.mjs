import { parseAdminOperatorAllowlist } from '../admin-session.mjs';
import { createVerifiedAuditStatement } from '../audit-log.mjs';
import { sha256HexAsync } from '../v17-finality-verifier.mjs';
import { MAINNET_ROUND_CONTROLLER, previewMainnetRewards, settleMainnetRewards } from '../v17-mainnet-settlement.mjs';

const MASTER = 'EQDyBUBbZ40uzMoLd5LU-WJsn4H1dbHoVNSMXvAsN7PNCsI2';
const REVIEW_SECONDS = 300;
const approvalAction = 'v17.card.approve';
const approvalLookup = `SELECT DISTINCT a.operator_id,
    max(min(s.expires_at,a.created_at+${REVIEW_SECONDS})) AS valid_until
  FROM admin_audit_logs a JOIN admin_sessions s ON s.jti=a.jti AND s.operator_id=a.operator_id
  WHERE a.action=? AND a.method='POST' AND a.status_code=200
    AND json_extract(a.detail_json,'$.approvalId')=? AND s.scope='admin:write'
    AND s.issued_at<=a.created_at AND s.revoked_at IS NULL AND s.expires_at>max(?,unixepoch())
    AND a.created_at>max(?,unixepoch()-${REVIEW_SECONDS}) AND a.created_at<=? AND a.operator_id<>? GROUP BY a.operator_id`;

// Use the same verified Telegram operator mapping at preview, approval and execution.
// The approval key includes the deployment revision. No client-supplied recipient,
// operator, random seed or allocation is accepted.
export async function handleMainnetCardReview(ctx, admin, audit, action, stage) {
  const {env, body, ok, err, nowSec, questCardEngine, socialStore, rewardChainReader} = ctx;
  const db = questCardEngine?.db;
  const operators = [...(parseAdminOperatorAllowlist(env)?.values() || [])]
    .filter(o => o.scope === 'admin:write').map(o => o.operatorId);
  const writers = new Set(operators);
  if (env.A9_NETWORK !== 'mainnet' || env.A9_ENVIRONMENT !== 'production' || env.A9_PROTOCOL_VERSION !== 'v17' ||
      env.A9_ROUND_CONTROLLER_ADDRESS !== MAINNET_ROUND_CONTROLLER || env.A9_JETTON_MASTER_ADDRESS !== MASTER ||
      env.A9_V17_CARD_SETTLEMENT !== 'reviewed' || !/^[0-9a-f]{40}$/.test(env.A9_V17_RELEASE_SHA || '') ||
      !db || !rewardChainReader || socialStore?.db !== db || writers.size < 3 || writers.size !== operators.length) {
    return err('V17_CHAIN_SETTLEMENT_UNAVAILABLE', 'Mainnet card settlement is unavailable', 503);
  }
  const refused = () => err('MAINNET_APPROVAL_REQUIRED', 'Two independent current approvals and a separate executor are required', 403);
  if (admin.source !== 'session' || !admin.jti || admin.scope !== 'admin:write' || !writers.has(admin.operatorId)) return refused();
  const {roundId, evidenceHash} = body || {};
  const preview = stage === 'preview';
  if (!Number.isSafeInteger(roundId) || roundId < 1 || roundId > 0xffffffff ||
      Object.keys(body).sort().join(',') !== (preview ? 'roundId' : 'evidenceHash,roundId') ||
      (!preview && (typeof evidenceHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(evidenceHash)))) {
    return err('BAD_REQUEST','Supply the round number and, after preview, its evidence hash only',400);
  }
  const input = {action, roundId, db, questCardEngine, chainReader:rewardChainReader, nowSec};
  const reviewId = hash => sha256HexAsync({domain:'a9.production.v17.card.review.v1', revision:env.A9_V17_RELEASE_SHA,
    master:MASTER, controller:MAINNET_ROUND_CONTROLLER, action, roundId, evidenceHash:hash});
  const now = () => Math.max(nowSec, Math.floor(Date.now()/1000));
  const active = async () => {
    const current = await ctx.authorizeAdmin(ctx.headers,env,{nowSec:now()});
    return current.authorized && current.source === 'session' && current.operatorId === admin.operatorId && current.jti === admin.jti;
  };
  if (preview || stage === 'approve') {
    const plan = await previewMainnetRewards(input);
    if (!await active()) return refused();
    const approvalId = await reviewId(plan.evidenceHash);
    if (preview) {
      const cardCounts = {};
      for (const item of plan.allocations) {
        for (const c of item.cards) cardCounts[c.tier] = (cardCounts[c.tier] || 0) + c.count;
      }
      return ok({action,roundId,approvalId,evidenceHash:plan.evidenceHash,snapshotHash:plan.snapshotHash,
        release:env.A9_V17_RELEASE_SHA,eligibleCount:plan.participants.filter(p=>p.intents.length).length,
        allocationCount:plan.allocations.length,cardCounts,reviewSeconds:REVIEW_SECONDS});
    }
    if (plan.evidenceHash !== evidenceHash) return err('MAINNET_EVIDENCE_MISMATCH','Preview has changed',409);
    const createdAt = now();
    const session = await db.prepare('SELECT expires_at FROM admin_sessions WHERE jti=? AND operator_id=? AND revoked_at IS NULL AND expires_at>?')
      .bind(admin.jti,admin.operatorId,createdAt).first();
    if (!session) return refused();
    await db.batch([createVerifiedAuditStatement(db,{...audit,action:approvalAction,method:'POST',statusCode:200,createdAt,
      detail:{network:'mainnet',roundId,target:action,approvalId,payloadSha256:evidenceHash,decision:'approve'}})]);
    return ok({action,roundId,approvalId,evidenceHash,reviewed:true,expiresAt:Math.min(session.expires_at,createdAt+REVIEW_SECONDS)});
  }
  const approvalId = await reviewId(evidenceHash);
  const reviewers = async () => {
    const t = now();
    const {results} = await db.prepare(approvalLookup+' ORDER BY valid_until DESC, a.operator_id')
      .bind(approvalAction,approvalId,t,t-REVIEW_SECONDS,t,admin.operatorId).all();
    return results.filter(row=>writers.has(row.operator_id));
  };
  const selected = (await reviewers()).slice(0,2);
  if (selected.length !== 2) return refused();
  const pair = selected.map(row => row.operator_id);
  const expiresAt = Math.min(admin.expiresAt, ...selected.map(row => row.valid_until));
  if (!Number.isSafeInteger(expiresAt)) return refused();
  // Optimistic floor only. Never replace the fresh checks below with this estimate.
  const reviewBudgetMs = nowMs => expiresAt * 1000 - Math.max(nowSec * 1000, nowMs);

  // Check again inside the batch to close the gap between the network reads
  // and committing the cards. A revoked or expired session rolls back every row.
  const reviewGuard = () => {
    const t = now();
    return db.prepare(`INSERT INTO quest_card_events(event_id,event_type,detail_json,created_at)
      VALUES (?,CASE WHEN (SELECT count(*) FROM (${approvalLookup}) WHERE operator_id IN (?,?))=2
        AND EXISTS(SELECT 1 FROM admin_sessions WHERE operator_id=? AND jti=? AND scope='admin:write'
          AND revoked_at IS NULL AND expires_at>max(?,unixepoch()))
        THEN 'MAINNET_REVIEW_CHECK' ELSE NULL END,?,?)`)
      .bind('review:'+crypto.randomUUID(),approvalAction,approvalId,t,t-REVIEW_SECONDS,t,admin.operatorId,
        ...pair,admin.operatorId,admin.jti,t,JSON.stringify({approvalId}),t);
  };
  try {
    return ok(await settleMainnetRewards({...input,reviewBudgetMs,expectedEvidenceHash:evidenceHash,
      audit:{...audit,approvalId,reviewerKeyIds:pair},reviewGuard,
      verifyBeforeWrite:async () => {
        const ids = (await reviewers()).map(row => row.operator_id);
        return pair.every(id=>ids.includes(id)) && await active();
      }}));
  } catch (error) {
    if (error.code === 'MAINNET_REVIEW_TIME_INSUFFICIENT') {
      return err(error.code,'Remaining review time cannot cover ticket reads. Check RPC capacity and renew approvals.',409);
    }
    if (error.code === 'MAINNET_APPROVAL_REQUIRED') return refused();
    if (error.code === 'MAINNET_EVIDENCE_MISMATCH') return err(error.code,'Preview has changed',409);
    // The atomic guards deliberately fail this constraint to roll back the
    // entire batch on changed review, card, quota or attribution inputs.
    if (/NOT NULL constraint failed: quest_card_events\.event_type\b/.test(error.message || '')) {
      return err('MAINNET_REVIEW_CONFLICT','Settlement checks changed. Reconcile before retrying.',409);
    }
    throw error;
  }
}
