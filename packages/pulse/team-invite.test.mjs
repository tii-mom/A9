import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openCandidate,wallet} from './candidate-fixture.mjs';
import {transactions} from './transactions.mjs';
import {readLaunch,teamInvite} from './transactions/launch.js';

const target='#/team?teamId=T-1005';
const team={teamId:'T-1005',name:'潮汐社',memberCount:96,t9Access:'ready',bindStatus:'bound',tgGroupHandle:'@local_group'};
const report='https://t9.example/#report/T-1005';
const shots=process.env.A9_TEAM_SHOTS;
const joinField='form[aria-label="加入战队"] input';
const submit='form[aria-label="加入战队"] button:not([type=button])';
const lang='/?lang=zh&theme=dark';
const other='0:'+'9'.repeat(64);

test('a squad target cannot silently assign an inviter or choose between IDs',()=>{
  for (const hash of [target+'X&teamId=T-1005',target+'&teamId=T-1005',target+'&ref=CAND02',
    '#/team?ref=CAND02&teamId=T-1005',target+'&startapp=invite_CAND02',target+'#fake',target+'%20',
    '#/team?teamId=t-1005','#/team?teamId=TEAM-'+'X'.repeat(33),'#/team?teamId=']) {
    assert.equal(teamInvite({hash}),'',hash);
    assert.equal(readLaunch({hash}).pendingReferral,null);
  }
  for (const search of ['?teamId=T-1006','?ref=ABC123','?startapp=invite_ABC123','?sku=chest_v3_gold','?sku=chest_bronze','?chestId=box123']) {
    assert.equal(teamInvite({hash:target,search}),'');
    assert.equal(readLaunch({hash:target,search}).pendingReferral,null);
  }
  for(const hash of ['#/team?ref=CAND02','#/squad?teamId=T-1005&ref=CAND02','#/team/profile?ref=CAND02&teamId=T-1005']) {
    const env={hash,search:hash.startsWith('#/team?')?'?teamId=T-1005':''};
    assert.equal(teamInvite(env),'');
    assert.equal(readLaunch(env).pendingReferral,null);
  }
  assert.equal(teamInvite({hash:target}),'T-1005');
  assert.equal(readLaunch({hash:'#/team?ref=CAND02'}).pendingReferral.code,'CAND02');
});

async function setup(t,width=390,height=844,enabled=false) {
  let source;
  if (enabled) {
    const dir=await mkdtemp(join(tmpdir(),'a9-squad-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    source=join(dir,'web');
    await transactions({surface:'web',out:source});
  }
  const context=await openCandidate(t,'web',{viewport:{width,height},source,deferNavigation:true});
  const {page,state}=context;
  if (enabled) {
    // Substitute only the fixed release allowlist in an isolated build.
    const js=await readFile(join(source,'live.js'),'utf8');
    const disabled='t9Origin:"",publicTeamIds:[]';
    assert.equal(js.split(disabled).length,2);
    await page.route('**/live.js*',route=>route.fulfill({contentType:'text/javascript',
      body:js.replace(disabled,'t9Origin:"https://t9.example",publicTeamIds:["T-1005"]')}));
  }
  state.joins=[];
  const respond=(route,data,status=200)=>route.fulfill({status,contentType:'application/json',
    headers:{'access-control-allow-origin':context.origin,'access-control-allow-credentials':'true'},
    body:JSON.stringify(status===200?{ok:true,data}:{ok:false,error:{code:data}})});
  await page.route('**/api/team/join',async route=>{
    if (route.request().method()!=='POST') return route.fallback();
    const body=route.request().postDataJSON();
    state.joins.push(body);
    await state.gate;
    if (state.problem) return respond(route,state.problem,409);
    state.team=team;
    return respond(route,team);
  });
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text;}}}));
  return {...context,respond,open:(hash=target,query=lang)=>page.goto(context.origin+query+hash),
    shot:async name=>{
      if (await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)) t.diagnostic(await page.evaluate(()=>
        Array.from(document.querySelectorAll('.tx-squad *')).filter(n=>n.getBoundingClientRect().right>innerWidth).slice(0,10).map(n=>[n.tagName,n.className,n.getBoundingClientRect().right])));
      await context.expectNoOverflow(name);
      if (!shots) return;
      await page.evaluate(()=>document.fonts.ready);
      await page.screenshot({path:join(shots,width+'-'+name+'.png'),animations:'disabled'});
    }};
}

for (const [width,height] of [[320,568],[390,844],[430,932]]) test(width+' × '+height+' · invited guest → sign in → confirm once → rules → quest → report',async t=>{
  const {page,state,open,shot,origin,errors}=await setup(t,width,height,true);
  await open(target,lang+'&secret=not-for-copy&returnUrl=https://other.invalid');
  await page.locator('.guest-card strong').filter({hasText:'T-1005'}).waitFor();
  assert.equal(await page.locator('.guide-invite h2').innerText(),'个人邀请规则，入队无需绑定');
  await shot('01-guest');
  await page.locator('.guest-card .url-copy').click();
  await page.waitForFunction(()=>window.copied);
  assert.equal(await page.evaluate(()=>window.copied),origin+'/'+target);
  await page.locator('.guest-card [data-connect]').click();
  await page.waitForSelector(submit+':enabled');
  assert.equal(await page.locator(joinField).inputValue(),team.teamId);
  assert.deepEqual(await page.locator('input[name=ref],form:has([name=tgChatId]) [name=teamId]').evaluateAll(ns=>ns.map(n=>n.value)),['','']);
  assert.equal(state.joins.length,0);
  const measurement=await page.evaluate(selectors=>selectors.map(s=>{
    const node=document.querySelector(s);
    const {left,top,right,bottom}=node.getBoundingClientRect();
    return {top,bottom,visible:top>=0 && bottom<=innerHeight && left>=0 && right<=innerWidth &&
      document.elementFromPoint((left+right)/2,bottom-2)===node};
  }),[joinField,submit]);
  t.diagnostic(JSON.stringify({width,height,measurement}));
  assert.ok(measurement.every(m=>m.visible));
  await shot('02-confirm');
  await page.reload();
  await page.waitForSelector(submit+':enabled');
  assert.equal(await page.locator(joinField).inputValue(),team.teamId);
  const wait=Promise.withResolvers();
  state.gate=wait.promise;
  await page.locator(submit).evaluate(b=>{b.click();b.click();b.form.requestSubmit();});
  await page.waitForSelector(submit+':disabled');
  wait.resolve();
  const ready=page.locator('.member-squad .team-return');
  await ready.waitFor();
  assert.equal(await ready.getAttribute('href'),report);
  assert.deepEqual(state.joins,[{teamId:'T-1005'}]);
  assert.equal(await page.locator(joinField).count(),0);
  assert.equal(state.requests.some(r=>r.path==='/api/referral/attribution'),false);
  await shot('03-joined');
  assert.ok(await page.locator('.squad-ready .primary').evaluate(el=>el.getBoundingClientRect().bottom<innerHeight-56));
  await page.getByText('查看冲关规则',{exact:true}).click();
  await page.locator('dialog[open] .loss-guide').waitFor();
  await shot('04-rules');
  await page.locator('#modal [data-action=close]').click();
  await page.locator('.member-squad a[href="#/round"]').click();
  await page.locator('[data-action=my-stakes]').waitFor();
  await shot('05-quest');
  await page.locator('[data-action=my-stakes]').click();
  await page.locator('.tx-list select').first().waitFor();
  await page.locator('.team-return').waitFor();
  await shot('06-stakes');
  await page.locator('a[href="#/round"].inline').first().click();
  await page.locator('[data-action=round-info]').click();
  await page.locator('#modal [data-round="1"]').first().click();
  await page.locator('#modal .team-return').waitFor();
  await page.locator('#modal .team-return').scrollIntoViewIfNeeded();
  await shot('07-report');
  assert.equal(await page.locator('#modal .team-return').getAttribute('href'),report);
  await page.route('https://t9.example/**',route=>route.fulfill({contentType:'text/plain',body:'local T9 test'}));
  const request=page.waitForRequest('https://t9.example/');
  await page.locator('#modal .team-return').click();
  assert.equal((await request).headers().referer,undefined);
  await page.waitForURL(report);
  assert.equal(state.submissions.length+state.signingActions.length,0);
  assert.deepEqual(errors,[]);
});

test('copied link in another browser and account switch re-check only the current membership',async t=>{
  const a=await setup(t), b=await setup(t,320,568,true);
  a.state.loggedIn=true;
  await a.open(target,lang+'&tgWebAppData=secret&session=private');
  await a.page.locator('.squad-target .url-copy').click();
  const copied=await a.page.evaluate(()=>window.copied);
  assert.equal(copied,a.origin+'/'+target);
  const {page,respond,state}=b;
  let active=other;
  await page.route('**/api/**',route=>{
    const request=route.request(), path=new URL(request.url()).pathname;
    if (request.method()==='GET') {
      if (path==='/api/auth/session') return respond(route,{authenticated:true,walletKey:active,network:'-239',transport:'cookie'});
      if (path==='/api/me') return respond(route,{walletKey:active,network:'-239',purpose:'cookie',referralCode:'SECOND'});
      if (path.startsWith('/api/team/')) {
        assert.equal(decodeURIComponent(path.split('/').at(-1)),active);
        return respond(route,active===other?team:null);
      }
    }
    return route.fallback();
  });
  await page.goto(copied);
  await page.locator('.squad-ready').waitFor();
  assert.equal(await page.locator('.team-return').getAttribute('href'),report);
  assert.equal(await page.locator(joinField).count(),0);
  active=wallet;
  await page.reload();
  await page.waitForSelector(submit+':enabled');
  assert.equal(await page.locator(joinField).inputValue(),team.teamId);
  assert.equal(await page.locator('.team-return,.squad-ready').count(),0);
  assert.doesNotMatch(await page.locator('body').innerText(),/潮汐社/);
  assert.deepEqual(state.joins,[]);
});

test('other team, cooldown, pilot denial and missing team never show target success',async t=>{
  const {page,open,state,shot}=await setup(t,320,568,true);
  state.loggedIn=true;
  state.team={...team,teamId:'T-999',name:'另一个队'};
  await open();
  await page.waitForSelector(submit+':enabled');
  assert.match(await page.locator('#guide-teamId').innerText(),/T-999.*7 天/);
  for(const [code,text] of [['TEAM_SWITCH_COOLDOWN','满 7 天后'],['PILOT_ACCESS_DENIED','未开放试点'],['TEAM_NOT_FOUND','找不到这支战队']]){
    state.problem=code;
    await page.locator(submit).click();
    await page.locator('#guide-teamId').filter({hasText:text}).waitFor();
    assert.equal(await page.locator('.team-return,.squad-ready,[data-action=rules]').count(),0);
    await shot(code.toLowerCase());
  }
  state.problem=null;
  await page.locator(submit).click();
  await page.locator('.squad-ready').waitFor();
  assert.equal(state.joins.length,4);
});

test('timeout requires a fresh read and a deliberate retry, including when the write actually landed',async t=>{
  const {state,page,open,respond,shot}=await setup(t);
  state.loggedIn=true;
  let writes=0,reads=0;
  await page.route('**/api/team/**',route=>{
    const method=route.request().method();
    if (method==='GET'){
      reads++;
      if(reads===2)return respond(route,'API_UNAVAILABLE',503);
      return respond(route,writes===2?team:null);
    }
    if(method==='POST'){writes++;return respond(route,'TIMEOUT',504);}
    return route.fallback();
  });
  await open();
  await page.waitForSelector(submit+':enabled');
  await page.locator(submit).click();
  await page.getByText('重新查询',{exact:true}).waitFor();
  assert.equal(await page.locator(submit).isDisabled(),true);
  assert.equal(await page.locator('.squad-ready').count(),0);
  await shot('pending');
  await page.getByText('重新查询',{exact:true}).click();
  await page.waitForSelector(submit+':enabled');
  assert.equal(writes,1);
  assert.equal(reads,3);
  await page.locator(submit).click();
  await page.locator('.squad-ready').waitFor();
  assert.equal(writes,2);
  assert.equal(reads,4);
  assert.equal(await page.locator('.team-return').count(),0);
});

test('mixed, repeated and spoofed links stay inert, manual A9 IDs and ordinary personal referrals still work',async t=>{
  const {page,open,state,shot}=await setup(t,320,568);
  await open(target+'&ref=ABC123&returnUrl=https://bad.invalid&success=1');
  await page.locator('.guest-card [data-connect]').click();
  await page.waitForSelector(submit+':enabled');
  assert.equal(await page.locator('input[name=ref]').inputValue(),'');
  assert.equal(await page.locator(joinField).inputValue(),'');
  assert.equal(state.requests.some(r=>r.path==='/api/referral/attribution'),false);
  for(const hash of [target+'&teamId=T-1006','#/team?teamId=%00bad','#/team?teamId=abc']) {
    await page.evaluate(h=>location.hash=h,hash);
    await page.locator('p').filter({hasText:'队号无效'}).waitFor();
    assert.equal(await page.locator(joinField).inputValue(),'');
    assert.equal(await page.locator('.squad-target,.team-return,.squad-ready').count(),0);
  }
  await page.locator(joinField).fill(' A9- SQUAD-01 ');
  assert.equal(await page.locator(joinField).inputValue(),'A9-SQUAD-01');
  assert.deepEqual(state.joins,[]);
  assert.equal(state.submissions.length,0);
  state.loggedIn=false;
  await open('#/team?ref=ABC123','/?lang=zh');
  await page.locator('.guest-card [data-connect]').click();
  await page.locator('.squad-invite').getByText(/已绑定邀请人/).waitFor();
  assert.deepEqual(state.requests.filter(r=>r.path==='/api/referral/attribution').map(r=>r.body),[{ref:'ABC123'}]);
  assert.equal(await page.locator(joinField).inputValue(),'');
  await open('#/team?teamId=TEAM-'+'X'.repeat(32),lang+'&theme=light');
  await page.waitForSelector(submit+':enabled');
  // Scale each computed size once, rather than compounding per nested element.
  await page.evaluate(()=>{
    const sizes=Array.from(document.querySelectorAll('.tx-squad *'),n=>[n,parseFloat(getComputedStyle(n).fontSize)]);
    for (const [n,size] of sizes) n.style.fontSize=1.45*size+'px';
  });
  assert.equal(await page.locator(joinField).inputValue(),'TEAM-'+'X'.repeat(32));
  await shot('large');
});

test('ordinary squad form supports public or private group, and return is off without both approvals',async t=>{
  const {page,state,open}=await setup(t);
  state.loggedIn=true;
  state.team=team;
  await open('#/team','/?lang=zh&returnUrl=https://bad.invalid&t9Origin=https://bad.invalid');
  await page.locator('.member-squad [data-action=rules]').waitFor();
  assert.equal(await page.locator('.team-return').count(),0);
  const captain=page.locator('form:has([name=tgChatId])');
  await captain.locator('[name=teamId]').fill('MY-SQUAD');
  await captain.locator('[name=name]').fill('测试');
  const valid=()=>captain.evaluate(form=>form.checkValidity());
  assert.equal(await valid(),false);
  await captain.locator('[name=tgGroupHandle]').fill('@public_group');
  assert.equal(await valid(),true);
  await captain.locator('[name=tgGroupHandle]').fill('');
  await captain.locator('[name=tgChatId]').fill('https://t.me/group');
  assert.equal(await valid(),false);
  await captain.locator('[name=tgChatId]').fill('-100222');
  assert.equal(await valid(),true);
  await page.locator('.member-squad a[href="#/round"]').click();
  await page.locator('[data-action=my-stakes]').click();
  await page.locator('.tx-list select').first().waitFor();
  assert.equal(await page.locator('.team-return').count(),0);
  assert.equal(state.requests.filter(r=>r.path.startsWith('/api/team/')).length,1);
});

test('a language repaint while waiting cannot re-enable or lose a confirmed join',async t=>{
  const {page,open,state}=await setup(t);
  state.loggedIn=true;
  await open();
  await page.waitForSelector(submit+':enabled');
  const wait=Promise.withResolvers();
  state.gate=wait.promise;
  const posted=page.waitForRequest(r=>r.url().endsWith('/api/team/join') && r.method()==='POST');
  await page.locator(submit).click();
  await posted;
  await page.locator('#header [data-action=language]').click();
  await page.waitForSelector('form[aria-label="Join squad"] button:disabled');
  wait.resolve();
  await page.locator('.squad-ready').waitFor();
  assert.deepEqual(state.joins,[{teamId:team.teamId}]);
});

test('wallet cancellation, corrected target and connection loss never imply success',async t=>{
  const {page,open,state,respond}=await setup(t);
  await page.addInitScript(()=>{
    const fetch=window.fetch;
    window.fetch=(url,options)=>String(url).endsWith('/api/team/join') && options.method==='POST' ?
      Promise.reject(new DOMException('timed out','TimeoutError')) : fetch(url,options);
  });
  await open();
  await page.evaluate(()=>{window.candidateConnect=()=>{throw Error('cancelled');};});
  await page.locator('.guest-card [data-connect]').click();
  await page.locator('.tx-status').filter({hasText:'取消连接'}).waitFor();
  assert.equal(await page.locator('.guest-card strong').innerText(),'受邀加入 T-1005');
  assert.deepEqual(state.joins,[]);
  state.loggedIn=true;
  await page.reload();
  await page.waitForSelector(submit+':enabled');
  await page.locator(joinField).fill('T-2006');
  await page.route('**/api/team/**',route=>respond(route,{...team,teamId:'T-2006',name:'新队'}));
  await page.locator(submit).click();
  await page.locator('.member-squad').getByText('新队').waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(),/未查到本次入队/);
  assert.equal(await page.evaluate(()=>location.hash),'#/team');
  assert.equal(await page.locator(joinField).inputValue(),'');
  assert.equal(await page.locator('.team-return,.squad-ready').count(),0);
});

test('a delayed rejection cannot strand the next invitation or show a stale failure',async t=>{
  const {state,page,open}=await setup(t);
  state.loggedIn=true;
  state.problem='TEAM_NOT_FOUND';
  const wait=Promise.withResolvers();
  state.gate=wait.promise;
  await open();
  await page.waitForSelector(submit+':enabled');
  const posted=page.waitForRequest(r=>r.url().endsWith('/api/team/join') && r.method()==='POST');
  await page.locator(submit).click();
  await posted;
  await page.evaluate(()=>location.hash='/team?teamId=T-2006');
  await page.waitForFunction(()=>document.querySelector('.squad-target input')?.value==='T-2006');
  wait.resolve();
  await page.waitForSelector(submit+':enabled');
  assert.equal(await page.locator(joinField).inputValue(),'T-2006');
  assert.doesNotMatch(await page.locator('body').innerText(),/找不到这支战队|已在本队/);
  assert.deepEqual(state.joins,[{teamId:team.teamId}]);
});

test('only authorized current membership controls return during pending or exited stakes',async t=>{
  const {page,state,open,shot}=await setup(t,390,844,true);
  state.loggedIn=true;
  state.team={...team,bindStatus:'expired'};
  await open();
  await page.locator('.squad-ready').waitFor();
  assert.equal(await page.locator('.team-return').count(),0);
  state.team=team;
  await open('#/team?teamId=T-2006');
  await page.waitForSelector(submit+':enabled');
  assert.equal(await page.locator('.team-return').count(),0);
  assert.equal(await page.locator('.squad-ready').count(),0);
  for (const exited of [false,true]) {
    state.tickets=[{...state.exitTicket,pending:!exited,exited}];
    await open('#/round?view=stakes&success=1&paid=1&teamId=T-2006&returnUrl=https://bad.invalid',lang+'&test='+Number(exited));
    await page.getByText(exited?/已提前解押/:/正在等网络确认/).waitFor();
    assert.equal(await page.locator('.team-return').getAttribute('href'),report);
    assert.doesNotMatch(await page.locator('#app').innerText(),/已计分|支付成功|冲关成功/);
    await shot(exited?'exited':'unsettled');
  }
  assert.equal(state.submissions.length,0);
});

test('private or revoked team and stale return cannot transfer identity to T9',async t=>{
  const {page,open,state}=await setup(t,390,844,true);
  state.loggedIn=true;
  state.team={...team,tgGroupHandle:null};
  await open();
  await page.locator('.squad-ready').waitFor();
  assert.equal(await page.locator('.team-return').count(),0);
  state.team=team;
  await page.reload();
  await page.locator('.team-return').waitFor();
  state.team={...team,bindStatus:'expired'};
  await page.locator('.team-return').click();
  await page.locator('.team-return').waitFor({state:'detached'});
  assert.equal(new URL(page.url()).hash,target);
  await open('#/team');
  await page.locator('.member-squad').waitFor();
  assert.equal(await page.locator('.team-return').count(),0);
  state.loggedIn=false;
  await page.reload();
  await page.locator('.guest-card').waitFor();
  assert.equal(await page.locator('.guide-invite h2').innerText(),'邀请规则');
});
test('T9 requires current permission, including after a previously visible link is pressed',async t=>{
  const {page,open,state}=await setup(t,320,568,true);
  state.loggedIn=true;
  for (const access of [undefined,'closed','unavailable','invalid']) {
    state.team={...team,t9Access:access};
    await open(); await page.reload();
    await page.locator('.squad-ready').waitFor();
    assert.equal(await page.locator('.team-return').count(),0);
    if (access==='unavailable') assert.match(await page.locator('.squad-ready').innerText(),/群权限暂时无法确认/);
    if (access==='invalid') assert.match(await page.locator('.squad-ready').innerText(),/联系队长重新核验/);
  }
  state.team=team; await page.reload();
  const link=page.locator('.team-return');
  await link.waitFor();
  state.team={...team,t9Access:'unavailable'};
  await link.click();
  await link.waitFor({state:'detached'});
  assert.equal(new URL(page.url()).hash,target);
  assert.match(await page.locator('.tx-status').innerText(),/群权限暂时无法确认/);
});
