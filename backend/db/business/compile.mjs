// Compile the reviewed closed schema into network-specific, opt-in migration batches.
import {readFileSync} from 'node:fs';
import {hash} from 'node:crypto';
import {P3} from '../../src/v175/p3-pins.mjs';
const read=file=>readFileSync(new URL(file,import.meta.url),'utf8');
export const releaseName='0013_business.sql';
export function statements(network){
 if(!['mainnet','testnet'].includes(network))throw Error('NETWORK');
 const frozen=read('../p3/statements.json');
 if(hash('sha256',frozen)!==P3.batch)throw Error('P3_SOURCE');
 const base=JSON.parse(frozen).map(q=>q.replaceAll("'testnet'","'"+network+"'"));
 const extra=read('extra.sql').trim().split(/\n(?=CREATE )/);
 return [...base,...extra,"INSERT INTO business_profile(id,network) VALUES(1,'"+network+"')",
 "UPDATE p0_season SET accepting=0","UPDATE p0_market SET active=0"];
}
