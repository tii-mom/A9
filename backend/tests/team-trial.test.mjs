import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { MemoryIdentityStore } from '../src/auth.mjs';
import { SocialStore } from '../src/social-store.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { addressAliases } from '../src/ton-address.mjs';
import { TEST_APP_ORIGIN, createSqliteD1, FRESH_SCHEMA, makeV4R2Wallet, proveWalletSession } from './helpers/test-env.mjs';

const teamId = 'T-1005', captainWallet = '0:' + 'ac'.repeat(32), referrer = '0:' + 'ab'.repeat(32);
const group = { chatId: '-100526', groupHandle: '@trial_group', operatorIsAdmin: true, botInGroup: true };
const denied = result => assert.ok((result.status >= 400 && result.status < 500) || result.status === 503,
  'Expected a controlled rejection, got ' + result.status);

async function setup(make, mode = 'allowlist', asCaptain = false) {
  const store = make(), identityStore = new MemoryIdentityStore();
  const user = await makeV4R2Wallet(), alias = addressAliases(user.address)[1];
  const grant = (wallets = [alias], until = 1100) => JSON.stringify({ [teamId]: { wallets, until } });
  const env = {
    A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_NETWORK: 'testnet',
    A9_PILOT_MODE: mode, A9_PILOT_ALLOWLIST_WALLETS: '',
    A9_RESTRICTED_TEAM_IDS: teamId + ',G-2', A9_TEAM_JOIN_GRANTS: grant(),
  };
  const owner = { teamId, captainWallet: asCaptain ? user.address : captainWallet };
  await identityStore.bindWallet('7', owner.captainWallet, 800);
  await store.createOrBindTeamGroup({ ...owner, tgGroupHandle: group.groupHandle }, 801);
  const verify = patch => store.verifyTeamGroupBinding({ ...owner, telegramUserId: '7',
    telegramVerifier: async () => ({ ...group, ...patch }) }, 802);
  await verify();
  const state = { check: async () => group, checks: 0, actions: 0 };
  const action = async () => { state.actions++; };
  const route = createApiRouter({
    env, socialStore: store, identityStore,
    telegramGroupVerifier: async request => {
      state.checks++;
      assert.equal(request.telegramUserId, '7');
      assert.equal(request.tgChatId, group.chatId);
      return state.check();
    },
    chestEngine: { grantCaptainFoundingBonus: action },
    questCardEngine: { claimNewbieCards: action },
    presaleEngine: { createOrderIntent: action },
  });
  const headers = await proveWalletSession(route, user);
  const post = (body = {teamId}, nowSec = 1001, pathname = '/api/team/join', h = headers) =>
    route({ method: 'POST', pathname, headers: h, body, nowSec });
  const read = async (nowSec = 1002) => {
    const result = await route({ method: 'GET', pathname: '/api/team/' + user.address, headers, nowSec });
    assert.equal(result.status, 200);
    const view = result.body.data;
    if (view) assert.equal('tgChatId' in view, asCaptain);
    return view;
  };
  return { env, store, identityStore, grant, user, alias, verify, post, read, state };
}

for (const [label, make] of [['memory', () => new SocialStore()], ['D1', () => new D1SocialStore({ db: createSqliteD1(FRESH_SCHEMA) })]]) {
  test(label + ' trial · allowlisted team-only join preserves existing referral and never expands other grants', async () => {
    const { store, user, alias, post, read, state } = await setup(make);
    assert.equal((await post({teamId}, 1001, '/api/team/join', {origin: TEST_APP_ORIGIN})).status, 401);
    for (const extra of [{referrerId:referrer}, {walletAddress:user.address}, {success:true}]) denied(await post({teamId, ...extra}));
    assert.equal(await read(), null);
    assert.equal(await store.getReferrer(user.address), null);
    await store.bindReferral(alias, referrer, 990);
    const attempts = await Promise.all(Array.from({length:8}, () => post()));
    assert.ok(attempts.every(r => r.status === 200 && r.body.data.memberCount === 2));
    assert.equal((await store.listTeamMemberWallets(teamId)).length, 2);
    assert.equal((await read()).t9Access, 'ready');
    assert.equal(await store.getReferrer(user.address), referrer);
    for (const path of ['/api/team/bind-tg','/api/team/verify-tg','/api/cards/claim-newbie','/api/presale/intent']) {
      assert.equal((await post({teamId}, 1003, path)).body.error.code, 'PILOT_ACCESS_DENIED');
    }
    assert.equal(state.actions, 0);
  });

  test(label + ' trial · missing, invalid, revoked and expired grants cannot fall back to public', async () => {
    const { env, grant, alias, store, user, post, read } = await setup(make, 'public');
    await store.createOrBindTeamGroup({teamId:'G-2', captainWallet:'other'}, 900);
    denied(await post({teamId:'G-2'}));
    for (const grants of [undefined, '', '{', '{}', grant([]), grant([referrer]), grant([alias,'invalid']),
      grant([alias], '1100'), grant([alias], 1001)]) {
      env.A9_TEAM_JOIN_GRANTS = grants;
      denied(await post());
    }
    assert.equal(await read(), null);
    env.A9_TEAM_JOIN_GRANTS = grant();
    for (const scope of [undefined, '', 'G-2', 'G-2,bad']) {
      env.A9_RESTRICTED_TEAM_IDS = scope;
      denied(await post());
    }
    assert.equal(await read(), null);
    env.A9_RESTRICTED_TEAM_IDS = teamId;
    assert.equal((await post({teamId},1099)).status, 200);
    assert.equal((await read(1099)).t9Access, 'ready');
    denied(await post({teamId},1100));
    assert.notEqual((await read(1100)).t9Access, 'ready');
    env.A9_TEAM_JOIN_GRANTS = grant([],1200);
    denied(await post({teamId},1101));
    const prior = await read(1101);
    assert.equal(prior.teamId, teamId);
    assert.notEqual(prior.t9Access, 'ready');
    assert.equal(prior.tgGroupHandle, null);
    assert.equal(await store.getReferrer(user.address), null);
  });

  test(label + ' trial · every access checks bot, captain and exact public group without deleting membership', async () => {
    const { state, store, user, post, read, verify, identityStore } = await setup(make, 'public');
    state.check = async () => { throw Error('offline'); };
    assert.equal((await post()).status, 503);
    assert.equal(await read(), null);
    state.check = async () => group;
    assert.equal((await post()).status, 200);
    const bound = await store.getTeamByWallet(user.address);
    for (const patch of [null, {operatorIsAdmin:false}, {botInGroup:false}, {chatId:'-100999'},
      {groupHandle:null}, {groupHandle:'@wrong_group'}]) {
      state.check = async () => {
        if (!patch) throw Error('offline');
        return { ...group, ...patch };
      };
      const view = await read();
      assert.equal(view.teamId, teamId);
      assert.equal(view.t9Access, patch ? 'invalid' : 'unavailable');
      assert.equal(view.tgGroupHandle, null);
      assert.equal((await post()).status, patch ? 409 : 503);
    }
    assert.deepEqual(await store.getTeamByWallet(user.address), bound);
    state.check = async () => group;
    assert.equal((await read()).t9Access, 'ready');
    await identityStore.unbindWallet('7');
    denied(await post());
    assert.notEqual((await read()).t9Access, 'ready');
    await identityStore.bindWallet('7', captainWallet, 1004);
    await verify({groupHandle:null});
    denied(await post());
    assert.notEqual((await read()).t9Access, 'ready');
    await assert.rejects(verify({operatorIsAdmin:false}), {code:'NOT_GROUP_ADMIN'});
    denied(await post());
    assert.notEqual((await read()).t9Access, 'ready');
  });

  test(label + ' trial · changing the binding during a live group check prevents a stale write', async () => {
    const { state, store, post, read } = await setup(make, 'public');
    state.check = async () => {
      await store.createOrBindTeamGroup({teamId, captainWallet, tgChatId:'-100999'}, 1001);
      return group;
    };
    denied(await post());
    assert.equal(state.checks, 1);
    assert.equal(await read(), null);
    assert.equal((await store.getTeamByWallet(captainWallet)).memberCount, 1);
  });

  test(label + ' trial · withdrawing a grant during the group check stops the pending join', async () => {
    const { env, state, post, read } = await setup(make, 'public');
    state.check = async () => {
      env.A9_TEAM_JOIN_GRANTS = '{}';
      return group;
    };
    denied(await post());
    assert.equal(state.checks, 1);
    assert.equal(await read(), null);
  });

  test(label + ' trial · unlinking the captain during verification invalidates the pending join', async () => {
    const { identityStore, state, post, read } = await setup(make, 'public');
    state.check = async () => {
      await identityStore.unbindWallet('7');
      return group;
    };
    denied(await post());
    assert.equal(state.checks, 1);
    assert.equal(await read(), null);
  });

  test(label + ' trial · regular teams retain ordinary public access without checking Telegram', async () => {
    const { store, state, post, read } = await setup(make, 'public');
    await store.createOrBindTeamGroup({teamId:'TM-3', captainWallet:'ordinary'}, 900);
    assert.equal((await post({teamId:'TM-3'})).status, 200);
    const view = await read();
    assert.equal(view.teamId, 'TM-3');
    assert.notEqual(view.t9Access, 'ready');
    assert.equal(state.checks, 0);
  });

  test(label + ' trial · even public captains cannot rebind a restricted group or trigger a bonus', async () => {
    const { env, post, state, read } = await setup(make, 'public', true);
    env.A9_CHEST_OPEN_ENABLED = '1';
    denied(await post({teamId, tgChatId:'-100999'}, 1001, '/api/team/bind-tg'));
    const check = await post({teamId}, 1002, '/api/team/verify-tg');
    assert.equal(check.status, 200);
    assert.equal((await read(1003)).t9Access, 'ready');
    assert.equal(state.actions, 0);
  });
}

test('D1 trial · revoked before batch commit leaves both teams and referral unchanged', async () => {
  const { store, user } = await setup(() => new D1SocialStore({ db: createSqliteD1(FRESH_SCHEMA) }));
  await store.createOrBindTeamGroup({teamId:'G-1', captainWallet:'other'}, 900);
  await store.joinTeam({teamId:'G-1', walletAddress:user.address}, 901);
  const verifiedGroup = await store.getTeamById(teamId);
  const batch = store.db.batch;
  store.db.batch = async statements => {
    await store.db.prepare("UPDATE team_groups SET bind_status = 'expired' WHERE team_id = ?").bind(teamId).run();
    return batch(statements);
  };
  await assert.rejects(store.joinTeam({teamId, walletAddress:user.address, verifiedGroup, referrerId:referrer}, 700000),
    {code:'GROUP_CHANGED'});
  assert.equal((await store.getTeamByWallet(user.address)).teamId, 'G-1');
  assert.equal((await store.getTeamById('G-1')).memberCount, 2);
  assert.equal((await store.getTeamById(teamId)).memberCount, 1);
  assert.equal(await store.getReferrer(user.address), null);
});
