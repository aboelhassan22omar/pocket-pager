// Customer loyalty card («كارت الولاء») (DESIGN §18.5): "3 من 5", and the reward when one is waiting.
// Stamps come only from staff handing over an order; nothing here depends on reviews.

import { icons } from './icons.js';
import { t, tHtml } from './texts.js';
import { esc } from './util.js';

/**
 * @param card         {every, stamps, rewardText, rewards} from GET /loyalty (or the SSE event),
 *                     plus offers ({on} when the branch's card messages are on) and google
 * @param orderReward  the reward attached to the current order ({text, redeemed}) or null
 * @param closed       the current order is closed
 * @param inWallet     the card can go to this phone's wallet: 'apple', 'google' or null
 */
export function loyaltyHtml(card, { orderReward = null, closed = false, inWallet = null } = {}) {
  const every = Math.max(1, Number(card.every) || 1);
  const stamps = Math.min(every, Math.max(0, Number(card.stamps) || 0));
  let note = '';
  if (orderReward && !orderReward.redeemed && !closed) {
    note = `<p class="loyalty-note is-reward">${icons.gift(18)}<span>${tHtml('loyalty_has', { reward: orderReward.text }, esc)}</span></p>`;
  } else if (orderReward?.redeemed) {
    note = `<p class="loyalty-note">${icons.gift(18)}<span>${esc(t('loyalty_used'))}</span></p>`;
  } else if (card.rewards > 0) {
    note = `<p class="loyalty-note is-reward">${icons.gift(18)}<span>${tHtml('loyalty_won', { reward: card.rewardText }, esc)}</span></p>`;
  }
  let dots = '';
  for (let i = 1; i <= every; i++) dots += `<i class="stamp${i <= stamps ? ' is-on' : ''}"></i>`;
  return `
    <div class="loyalty-head">
      <p class="loyalty-title">${esc(t('loyalty_title'))}</p>
      <p class="loyalty-count"><span class="num">${stamps}</span> من <span class="num">${every}</span></p>
    </div>
    <div class="stamps" role="img" aria-label="${stamps} نقطة من ${every}">${dots}</div>
    <p class="loyalty-rule">${esc(card.product
    ? t('loyalty_rule_product', { every, reward: card.rewardText, product: card.product })
    : t('loyalty_rule', { every, reward: card.rewardText }))}</p>
    ${note}
    ${inWallet === 'google' ? `<button class="btn btn-block loyalty-google" type="button" id="loyalty-google">${icons.download(18)}<span>ضيف الكارت لـ Google Wallet</span></button>` : ''}
    ${card.offers && inWallet ? `
    <label class="loyalty-offers">
      <input type="checkbox" id="loyalty-offers" ${card.offers.on ? 'checked' : ''}>
      <span>ابعتولي رسالة على الكارت لو غبت عنكم<small>تقدر تقفلها في أي وقت من هنا</small></span>
    </label>` : ''}`;
}
