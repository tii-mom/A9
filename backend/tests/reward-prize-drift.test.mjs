import assert from 'node:assert/strict';
import test from 'node:test';
import {D1V17RewardEngine} from '../src/v17-rewards.mjs';
import {D1PromoBudgetLedger} from '../src/promo-budget.mjs';
import {createSqliteD1, FRESH_SCHEMA} from './helpers/test-env.mjs';

for (const atomic of [true, false]) {
  test(`changed pending prize aborts stale ${atomic ? 'atomic' : 'external'} credit and releases budget`, async () => {
    const db = createSqliteD1(FRESH_SCHEMA);
    const engine = new D1V17RewardEngine({db});
    const ledger = new D1PromoBudgetLedger({db});
    const wallet = '0:' + '1'.repeat(64);
    let external = 0n;
    const promoEngine = {
      db: atomic ? db : null,
      async creditReward(recipient, amount) {
        assert.equal(recipient, wallet);
        external += amount;
      },
    };
    const method = atomic ? 'prepareAtomicReserve' : 'reserve';
    const reserve = ledger[method].bind(ledger);
    ledger[method] = async (...args) => {
      const prepared = await reserve(...args);
      // Simulate a new amount committed while the original caller was waiting.
      await db.prepare("UPDATE round_jackpot_draws SET prize_raw='5' WHERE round_id=1 AND status='PENDING'").run();
      return prepared;
    };
    const draw = prizeRaw => engine.drawRoundAirdrop({
      roundId:1, participants:[wallet], seedHash:'seed', prizeRaw, promoEngine, budgetLedger:ledger,
    }, 1000);
    const check = async (status, amount) => {
      assert.deepEqual(await db.prepare('SELECT prize_raw, status FROM round_jackpot_draws').first(), {prize_raw:'5',status});
      const spent = await db.prepare("SELECT spent_raw FROM promo_budget_ledger WHERE bucket_key='round_airdrop'").first();
      assert.equal(spent.spent_raw, amount);
      const balance = await db.prepare('SELECT claimable_raw FROM promo_balances').first();
      assert.equal(balance?.claimable_raw ?? '0', atomic ? amount : '0');
      assert.equal(external, atomic ? 0n : BigInt(amount));
    };
    await assert.rejects(draw('10'), {code:'CONFLICT'});
    await check('PENDING', '0');
    ledger[method] = reserve;
    assert.equal((await draw('5')).duplicate, false);
    assert.equal((await draw('10')).duplicate, true);
    await check('CREDITED', '5');
  });
}
