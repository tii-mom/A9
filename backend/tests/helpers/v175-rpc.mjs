import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import { cellFromBits, parseBoc, serializeBoc } from '../../src/ton-cell.mjs';
import { encodeAddressBits, deriveTicketAddress, deriveJettonWalletAddress, V175_CODE } from '../../src/v175/index.mjs';
const addr = n => '0:' + n.repeat(64);
const rc = addr('1'), master = addr('2'), owner = addr('3');
const artifact = name => JSON.parse(readFileSync(new URL('../../../contracts/v17.5/build/'+name+'.json', import.meta.url))).code_boc64;
const rcCode = artifact('RoundController'), ticketCode = artifact('StakeTicket');
const walletCode = artifact('JettonWallet'), masterCode = artifact('JettonMaster');
const num = n => ['num', String(n)];
const bits = (value, width) => BigInt(value).toString(2).padStart(width, '0');
const pack = (values, widths) => values.map((v,i) => bits(v,widths[i])).join('');
const address = async value => ['slice', { bytes: await serializeBoc(cellFromBits(encodeAddressBits(value))) }];
const now = Math.floor(Date.now()/1000);
const round = [1,174000,116000,now-50,now+86350,0,300000000000n,100000000000n,1000,0,0,0,1209600,21600,0,3,1];
const controller = async (p0=116000, min=100000000000n, teamAddress=addr('4')) => {
  const codes = cellFromBits('', [parseBoc(walletCode)[0], parseBoc(ticketCode)[0]]);
  const timing = cellFromBits(pack([86400,21600,43200,12,8,604800,1209600,172800], [32,32,32,8,8,32,32,32]));
  const econ = cellFromBits(encodeAddressBits(teamAddress)+bits(p0,128)+bits(min,128));
  const config = cellFromBits([addr('5'),addr('5'),master].map(a=>encodeAddressBits(a)).join(''), [econ,timing,codes]);
  const meta = cellFromBits(pack([0,0,3,1000,1,3], [256,16,32,128,32,32]));
  const rounds = cellFromBits('10'+bits(32,6)+bits(1,32)+pack(round.slice(0,10),[8,128,128,64,64,64,128,128,128,8]),[meta]);
  const aux = cellFromBits(bits(2435000,128)+bits(0,128)+encodeAddressBits(addr('6'))+bits(0,36));
  const pending = cellFromBits('10'+bits(64,7)+bits(4294967299n,64)+bits(1,32)+encodeAddressBits(owner)+bits(100000000000n,128)+'1');
  return serializeBoc(cellFromBits('1'+pack([1,0,2434000,0,0,0,0,0,0,0],[32,32,128,128,128,128,64,64,128,128])+'1'+bits(0,16),[config,rounds,aux,pending]));
};
async function rpcFixture({simulatedBlockTime,teamAddress}={}) {
  const data = await controller(undefined,undefined,teamAddress);
  const methods = {
    get_jetton_data: [num(0),num(0),['null'],['cell',{}],['cell',{bytes:walletCode}]],
    get_protocol_state: [1,0,2434000,0,0,0,0,0,0,0].map(num),
    get_pool_schedule: [2435,0,2435,-1,0].map(num),
    get_reward_pool_budget: [2435000,0,1000,0].map(num),
    get_round: round.map(num),
  };
  const info = { state:'active', sync_utime:now, code:rcCode, data, block_id:{ workchain:-1, seqno:123, root_hash:'B'.repeat(43)+'=', file_hash:'C'.repeat(43)+'=' } };
  return { methods, info, async request(path, opts) {
    if (path === '/getMasterchainInfo') return {ok:true,result:{init:{workchain:-1,root_hash:'F6OpKZKqvqeFp6CQmFomXNMfMj2EnaUSOXN+Mh+wVWk='}}};
    if (path.startsWith('/getAddressInformation?')) {
      const a = new URL(path, 'https://rpc.invalid').searchParams.get('address');
      if (a === master) return {ok:true,result:{state:'active',code:masterCode}};
      assert.equal(a,rc);
      // Only long-running browser scenarios opt into an advancing chain.
      // Produce distinct synthetic blocks. Never re-date an existing response.
      if (simulatedBlockTime) {
        const at = simulatedBlockTime();
        assert.ok(Number.isSafeInteger(at) && at >= now);
        const seqno = info.block_id.seqno + at - now;
        const hash = part => createHash('sha256').update('isolated:'+part+':'+seqno).digest('base64');
        return {ok:true,result:{...info,sync_utime:at,block_id:{
          workchain:-1,seqno,root_hash:hash('root'),file_hash:hash('file'),
        }}};
      }
      return {ok:true,result:info};
    }
    assert.equal(path,'/runGetMethod');
    const {method} = JSON.parse(opts.body);
    assert.ok(methods[method], method);
    return {ok:true, result:{exit_code:0, stack:methods[method]}};
  }};
}

export {addr,rc,master,owner,rpcFixture,controller,now,num,walletCode,rcCode,masterCode,ticketCode,round,pack,bits,address};
