// How the page labels an answer. The page checks a receipt with its own arithmetic first,
// then asks a BNB Chain node to run the contract. Until the node agrees, the answer is a
// local check only and must say so in the headline, not in small print.
export const SAID = {
  Valid: 'Gate open',
  NotInPool: 'Gate shut: no such payment',
  AlreadyUsed: 'Gate shut: receipt already used',
};

/** state: 'local' (node not asked yet / still waiting), 'confirmed', 'silent' (no node answered), 'differs'. */
export function verdictText(status, state) {
  const base = SAID[status] ?? status;
  return state === 'confirmed' ? base : `${base} (local check only)`;
}

export const STALE_VERDICT = 'Result cleared: the address changed';
export const STALE_BANNER = 'That answer was for the previous address. Press "Pay privately" to check the new one.';

export function bannerText(state) {
  switch (state) {
    case 'local': return 'Local check only — asking a BNB Chain node to run the contract…';
    case 'silent': return 'No BNB Chain node answered. This is a local check only, not confirmed on chain.';
    case 'differs': return 'The contract on a BNB Chain node disagrees with this page. Trust the node, not the headline.';
    default: return '';
  }
}
