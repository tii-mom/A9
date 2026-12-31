// For the minified transaction surface only. Never run on public or demo CSS.
// These names are from the old practice, social, account and mock order views.
// A matching token in either the entry or markup vetoes pruning. Dynamic
// prefixes are protected as well (pass-* includes two non-rank names).
const legacyViews = (
  'unread plot cross trace arrow show meter bounds expanded chart-source ticket-caption ' +
  'm-money m-order world-metrics quest-route vault-account offer m-card m-qty over-limit m-entry ' +
  'm-remainder m-input world-desk mint awaiting quest-target vault-sample m-compact choice ' +
  'squad-invitation to-a9 t9-switch ticket-info ticket-phase try-round entry-info entry-limit ' +
  'social round-label roundstrip headline hero orbit fireworks progress-caption mutelink row ' +
  'field prizeglow prize side-link eyebrow board rankrow podium-rank section-title section-head ' +
  'launch-tag launch-line launch-links vault-tools vault-identity m-filters m-stage m-info m-trade ' +
  'a-packet b-packet loss-preview loss-lines keyline progress-box focus-value box-stored identity ' +
  'account-links preview rewardline info inside m-fusion starter-info stake-estimate cost-missing ' +
  'pass-hour pass-goal strip legend'
).split(' ');

export function transactionPruner(entry, markup) {
  const source = entry + '\n' + markup;
  // An SVG gradient ID and the fieldset tag do not create classes.
  const tokens = new Set(source.replace(/id="strip"|url\(#strip\)|createElement\("legend"\)/g,'').match(/[\w-]+/g));
  const prefixes = source.replace(/\bpass-\$\{[\w$]+\[1\]\}/g,'').match(/\b[a-z][\w-]*-(?=\$\{|["'`]\s*\+)/g) || [];
  const unused = new Set(legacyViews.filter(name => !tokens.has(name) &&
    !prefixes.some(prefix => name.startsWith(prefix))));
  function stale(selector) {
    // Strip functions and attributes before considering a positive class.
    // Ignore unrecognised syntax and all selector lists with a live branch.
    if (!/^[\w. >+~:#*-]+$/.test(selector)) return false;
    if (selector.match(/\.[\w-]+/g)?.some(token => unused.has(token.slice(1)))) return true;
    // In transactions .mini-round is only the round-information sheet.
    // The fan and CTA live in .tx-quest. Error views keep their own ticket.
    return /\.mini-round +\.(?:chart|entry-risk|quest-entry|quest-stage|ticket-hero|strip|legend|pass-goal)(?![\w-])/.test(selector)
      || /\.quest-grid +\.(?:chart|quote|quest-entry|pass-goal|strip|legend)(?![\w-])/.test(selector)
      || /\.quest-entry +\.entry-risk(?![\w-])|\.public-ticket +\.quest-facts(?![\w-])/.test(selector);
  }
  return css => {
    if (css.includes('\\') || css.includes('/*')) return css;
    for (const [text] of css.matchAll(/"[^"]*"|'[^']*'/g)) if (/[{}]/.test(text)) return css;
    return css.replace(/([^{}]+)\{[^{}]*\}/g, (rule, selectors) => {
      const plain = selectors.replace(/:(?:not|is|has|where|nth-child|lang)\([^()]*\)|\[[^\]]+\]/g, '');
      return !/[()]/.test(plain) && plain.split(',').every(stale) ? '' : rule;
    });
  };
}
