import {syncAvailable} from './balance-sync.mjs';
// Bootstrap once from an authoritative opening balance, never from the POST or
// from a wallet balance on top of previously booked grants / pending deliveries.
export async function ensureOpeningBalance(db,env,account,network,now){
 if(network==='mainnet'||env.A9_LEDGER)return syncAvailable(db,env,account,network,now);
 const bound=()=>db.prepare('SELECT 1 AS present FROM p0_balances WHERE account=? AND wallet=?').bind(account,account).first();
 if(await bound())return true;
 const book=env.A9_OPENING_LEDGER;
 if(!book?.read)return false;
 const row=await book.read({wallet:account,network});
 if(row?.wallet!==account||row.network!==network||row.reconciled!==true||!Number.isSafeInteger(row.at)||
   row.at>now||row.at<now-60||typeof row.available!=='string'||!/^(0|[1-9][0-9]{0,18})$/.test(row.available)||
   BigInt(row.available)>9223372036854775807n)return false;
 await db.prepare(`INSERT INTO p0_balances(account,wallet,available)
   SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM business_profile WHERE id=1 AND network=?)
    AND NOT EXISTS(SELECT 1 FROM p0_receipts WHERE wallet=?)
    AND NOT EXISTS(SELECT 1 FROM p0_box_credits WHERE account=?)
    AND NOT EXISTS(SELECT 1 FROM p1_deferred_credit WHERE account=? AND posted=0)
    AND NOT EXISTS(SELECT 1 FROM p0_fills WHERE buyer=? OR seller=?)
    ON CONFLICT DO NOTHING`).bind(account,account,row.available,network,account,account,account,account,account).run();
 return !!await bound();
}
