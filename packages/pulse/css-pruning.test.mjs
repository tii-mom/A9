import assert from 'node:assert/strict';
import test from 'node:test';
import {transactionPruner} from './transaction-pruning.mjs';

test('transaction CSS keeps mixed lists, negative matches, unknown syntax and dynamic classes',()=>{
  const prune=transactionPruner('','');
  const keep=[
    '.social,.tx-quest', '.new-screen', '.tx-vault:not(.social)', '.tx-list:has(.row)',
    '.tx-vault:is(.social,.offer)', '.tx-vault:where(.hero,.field)', '.panel:not(:is(.prize,.row))',
    '.panel[data-label=".social"]', '.offer-new', '.socialite', '.panel:future(.social)',
  ].map(s=>s+'{color:red}').join('');
  const drop='.social #mast,.rankrow{color:red}.vault-account{display:flex}';
  assert.equal(prune('@media(max-width:760px){'+drop+keep+'}'),'@media(max-width:760px){'+keep+'}');
  for (const css of ['/* keep */'+drop,'.a\\:b{top:0}'+drop,'.label:after{content:"{}"}'+drop])
    assert.equal(prune(css),css);
  const dynamic='.m-trade{top:0}.vault-account{top:1px}.pass-hour{top:2px}';
  for (const code of ['m-trade vault-account pass-hour','m-${mode} vault-${tab} pass-${state}',
    '"m-"+mode;"vault-"+tab;"pass-"+state'])
    assert.equal(transactionPruner(code,'')(dynamic),dynamic);
  assert.equal(transactionPruner('','<section class="social rankrow vault-account">')(drop),drop);
});

test('transaction CSS preserves the offline ticket, details dialog and home fan independently',()=>{
  const prune=transactionPruner('','');
  const live=[
    '.public-ticket .ticket-hero', '.public-ticket .entry-risk', '.quest-grid:not(.mini-round) .ticket-hero',
    '.quest-notice .public-info', '.quest-grid .entry-risk', '.mini-round .quest-facts', '.mini-round .past',
    '.tx-quest .quest-entry', '.tx-quest .quest-stage .fan', '.quest-grid .chart-legend',
    '.mini-round .quest-stage,.tx-quest .quest-stage', '.mini-round:not(.quest-stage)', '.public-chart .public-bars',
  ].map(s=>s+'{display:grid}').join('');
  const old='.mini-round .quest-stage .fan{top:1px}.mini-round .ticket-hero{top:2px}'+
    '.quest-grid .quest-entry{top:3px}.quest-entry .entry-risk{top:4px}.public-ticket .quest-facts{top:5px}';
  assert.equal(prune(old+live),live);
});

test('SVG references and tag names never hide actual strip and legend classes',()=>{
  const art='id="strip" url(#strip) document.createElement("legend")';
  const legacy='.strip{color:red}.legend{color:blue}';
  assert.equal(transactionPruner(art,'')(legacy),'');
  assert.equal(transactionPruner(art,'<div class="legend strip">')(legacy),legacy);
});
