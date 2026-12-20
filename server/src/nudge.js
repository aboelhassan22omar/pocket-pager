// «فكّر العميل بيك»: the loyalty card reaches out, on Apple Wallet and Google Wallet.
// - Near the branch: the card shows on the lock screen with near_text. The phone decides it
//   from the branch's place on the card; the customer's location never leaves the phone.
// - Away miss_days: a customer who said yes on their order page gets miss_text on the card,
//   again every miss_days while they stay away, only in the daytime.

import { loyaltyEnabled } from './loyalty.js';
import { stopReason } from './plans.js';

export const NUDGE_TEXT_MAX = 60;
export const MISS_DAYS = { min: 7, max: 60 };
export const NEAR_TEXT = 'انت قريب مننا، تعالى نوّرنا';
export const MISS_TEXT = 'بقالنا كتير ما شفناكش، تعالى نوّرنا';
const DAY_MS = 24 * 3600 * 1000;
// Messages go out between 11:00 and 21:00, branch time.
const HOURS = { from: 11, to: 21 };

/** What the card carries for a branch: null when the feature or the card is off. */
export function nudgeOf(shop) {
  if (!shop?.nudge || !loyaltyEnabled(shop)) return null;
  const days = Number(shop.miss_days) || 14;
  return {
    near: shop.near_text || NEAR_TEXT,
    miss: shop.miss_text || MISS_TEXT,
    days,
    place: shop.lat != null && shop.lng != null ? { lat: shop.lat, lng: shop.lng } : null,
  };
}

const hourIn = (tz, now) => Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', hour: '2-digit' }).format(now));

/**
 * One pass over every branch: the customers away long enough get «بقالنا كتير».
 * `send(branchId, pass, message)` delivers it (Apple and Google); returns how many went out.
 */
export async function runNudges({ control, tenants, config, send, now = Date.now(), log }) {
  const hour = hourIn(config.tz, now);
  if (hour < HOURS.from || hour >= HOURS.to) return 0;
  let sent = 0;
  for (const branch of control.listBranches()) {
    if (branch.deleted_at || stopReason(branch, now)) continue;
    let ctx;
    try {
      ctx = tenants.get(branch.id);
    } catch {
      continue;
    }
    const nudge = nudgeOf(ctx?.store.getShop());
    if (!nudge) continue;
    const cutoff = now - nudge.days * DAY_MS;
    for (const device of ctx.store.absentDevices(cutoff)) {
      const pass = control.walletPass(branch.id, device.token_hash);
      if (!pass) continue; // no card in a wallet: nothing to send through
      if (pass.nudged_at && pass.nudged_at > cutoff) continue; // already told within miss_days
      if (!pass.google_at && !control.walletHeld(pass.serial)) continue;
      control.setWalletNudged(pass.serial, now);
      try {
        await send(branch.id, { ...pass, nudged_at: now }, nudge.miss);
        sent++;
      } catch (err) {
        log?.warn({ err: err.message }, 'Loyalty card message failed');
      }
    }
  }
  return sent;
}
