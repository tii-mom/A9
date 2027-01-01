export function ledgerPath(category='all',cursor='') {
  const chain=category==='chain';
  return '/api/cards/'+(chain?'chain-activity':'activity')+'?view=ledger&limit=6'+
    (chain?'':'&category='+category)+(cursor?'&cursor='+encodeURIComponent(cursor):'');
}
