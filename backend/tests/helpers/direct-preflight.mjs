// Disposable ledgers only. Never change a quoted identity or guess a missing address.
import {parseTonAddress,normalizeTonAddress} from '../../src/ton-address.mjs';
export async function normalizeFixture(db){
  const {results}=await db.prepare('SELECT order_id,wallet_address,wallet_key FROM presale_orders WHERE wallet_address IS NOT wallet_key').all();
  const statements=results.map(row=>{
    const a=parseTonAddress(row.wallet_address);
    const key=normalizeTonAddress(row.wallet_address);
    if(!a || a.workchain!==0 || a.testOnly || (row.wallet_key!==null && row.wallet_key!==key))
      throw Error('UNVERIFIED_HISTORY');
    return db.prepare('UPDATE presale_orders SET wallet_key=?,wallet_address=? WHERE order_id=? AND wallet_key IS ? AND wallet_address=? AND direct_entry=0')
      .bind(key,key,row.order_id,row.wallet_key,row.wallet_address);
  });
  if(statements.length) await db.batch(statements);
}
