import assert from 'node:assert/strict';

// The card art has pointer-events:none but must not paint over the tap cue.
export async function checkTicketCue(page) {
  const cue=page.locator('.ticket-info .ticket-phase svg');
  const arrow=await cue.boundingBox();
  const card=await page.locator('.ticket-hero .fan .pass').first().boundingBox();
  const label=page.viewportSize().width+'px ticket arrow';
  assert.ok(arrow && arrow.width>=12 && arrow.height>=12,label+' missing');
  assert.ok(arrow.x+arrow.width<=card.x,label+' overlaps card art');
  assert.ok(await cue.evaluate(node=>{
    const box=node.getBoundingClientRect();
    const hit=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);
    return node.closest('button').contains(hit);
  }),label+' not tappable');
}

// Chromium-only fixture. Exercise real CSS env() values, including both landscape cutouts.
export async function checkSafeHeader(page) {
  const cdp=await page.context().newCDPSession(page);
  for (const [width,height,top,bottom,edge] of [[375,812,44,34,0],[812,375,0,21,44],[844,390,0,21,47]]) {
    await page.setViewportSize({width,height});
    await cdp.send('Emulation.setSafeAreaInsetsOverride',{insets:{top,bottom,left:edge,right:edge}});
    await page.evaluate(()=>document.fonts.ready);
    const issues=await page.evaluate(({edge,top,bottom})=>{
      const buttons=[...document.querySelectorAll('header a,header button')].filter(el=>el.getClientRects().length);
      const defects=[];
      for (const el of buttons) {
        const box=el.getBoundingClientRect();
        const label=el.getAttribute('aria-label')||el.textContent.trim();
        if(box.left<edge-0.5 || box.right>innerWidth-edge+0.5 ||
           box.top<top-0.5 || box.bottom>innerHeight-bottom+0.5) defects.push(label+' outside safe area');
        const hit=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);
        if(!el.contains(hit))defects.push(label+' covered');
      }
      if(buttons.length<6 || document.querySelectorAll('header nav a').length!==3)defects.push('missing controls');
      if(document.documentElement.scrollWidth>innerWidth)defects.push('horizontal overflow');
      return defects;
    },{edge,top,bottom});
    assert.deepEqual(issues,[],width+'×'+height+' '+issues.join(', '));
  }
  await cdp.detach();
}
