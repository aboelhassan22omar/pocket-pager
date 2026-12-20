import { tx } from './db.js';
import { HttpError } from './errors.js';
import { MAX_POS_NUMBER } from './pos.js';
import { branchTz, businessDay, randomId, safeEqual } from './util.js';

export const OPEN_STATUSES = ['preparing', 'ready', 'out_for_delivery'];
export const ORDER_TYPES = ['pickup', 'delivery'];
// Delivery: an order on its way closes by itself after this many minutes (owner setting).
export const DELIVERY_CLOSE_MINUTES = { min: 15, max: 240 };
export const DRIVER_NAME_MAX = 40;
export const CLOSED_STATUSES = ['picked', 'expired', 'cancelled'];
export const QR_MODES = ['dynamic', 'static', 'both'];
export const SHOP_ID_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
export const ORDER_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

// Branch settings columns staff may change. The display name lives in the control DB.
const SETTING_COLUMNS = new Set([
  'logo', 'pin_hash', 'pin_sealed', 'qr_mode', 'static_key', 'max_number', 'expire_hours',
  'preparing_message', 'ready_message', 'accent_color', 'google_review_url', 'late_after_minutes',
  'google_place_id', 'loyalty_every', 'loyalty_reward_text', 'loyalty_product',
  'promo_text', 'promo_image', 'promo_starts_at', 'promo_ends_at',
  'pos_token', 'pos_last_event', 'theme_version', 'pos_only', 'order_qr', 'order_share',
  'manual_numbers', 'print_agent', 'print_last', 'message_box', 'delivery', 'delivery_close_minutes', 'paused',
  'lat', 'lng', 'tour_rev', 'nudge', 'near_text', 'miss_text', 'miss_days',
]);
export const FEEDBACK_WINDOW_MS = 48 * 3600 * 1000;
// Closed orders hold no personal data and feed analytics for 90 days; push subscriptions
// (device endpoints / tokens) still go 24h after their order closed.
const ORDER_RETENTION_MS = 90 * 24 * 3600 * 1000;
const SUBSCRIPTION_RETENTION_MS = 24 * 3600 * 1000;
// A number from the POS nobody scanned stops being offered to customers after this.
const POS_WAITING_MS = 20 * 60_000;
const POS_RETENTION_MS = 3 * 24 * 3600 * 1000;
// A POS number this far below our count means the POS restarted its numbering (not a late call).
const POS_RESTART_GAP = 50;

export const newNonce = () => randomId(12);
export const newStaticKey = () => randomId(18);

/**
 * Store for ONE branch, bound to that branch's own database file. It cannot reach
 * another branch: there is no branch id in its queries, the file is the boundary.
 * `getShop()` merges the branch settings with its control-DB registry row (id, name,
 * brand) so views keep the v1 "shop" shape.
 */
export class BranchStore {
  constructor(db, { branchId, control, config }) {
    this.db = db;
    this.branchId = branchId;
    this.control = control;
    this.config = config;
    const p = (sql) => db.prepare(sql);
    this.sql = {
      settings: p('SELECT * FROM branch_settings WHERE id = 1'),
      insertSettings: p(`INSERT INTO branch_settings (id, pin_hash, pin_sealed, qr_mode, qr_nonce, qr_rotated_at, static_key, created_at)
                         VALUES (1, ?, ?, ?, ?, ?, ?, ?)`),
      rotate: p('UPDATE branch_settings SET qr_prev_nonce = qr_nonce, qr_nonce = ?, qr_rotated_at = ? WHERE id = 1'),
      openNumbers: p(`SELECT number, ref, receipt FROM orders WHERE status IN ('preparing', 'ready', 'out_for_delivery')`),
      setCounter: p('UPDATE branch_settings SET next_number = ?, number_day = ? WHERE id = 1'),
      insertOrder: p(`INSERT INTO orders (id, number, ref, status, created_at, receipt, order_type, customer_phone)
                      VALUES (?, ?, ?, 'preparing', ?, ?, ?, ?)`),
      // Order reads carry the attached reward's state (loyalty) for the bar and customer views.
      order: p(`SELECT o.*, r.redeemed_at AS reward_redeemed_at FROM orders o
                LEFT JOIN loyalty_rewards r ON r.id = o.reward_id WHERE o.id = ?`),
      openOrders: p(`SELECT o.*, r.redeemed_at AS reward_redeemed_at FROM orders o
                     LEFT JOIN loyalty_rewards r ON r.id = o.reward_id
                     WHERE o.status IN ('preparing', 'ready', 'out_for_delivery') ORDER BY o.created_at`),
      detachReward: p('UPDATE loyalty_rewards SET attached_order_id = NULL WHERE attached_order_id = ? AND redeemed_at IS NULL'),
      clearOrderReward: p('UPDATE orders SET reward_id = NULL WHERE id = ? AND reward_id IN (SELECT id FROM loyalty_rewards WHERE redeemed_at IS NULL)'),
      setStatus: p('UPDATE orders SET status = ?, ready_at = ?, closed_at = ? WHERE id = ?'),
      bumpNotify: p('UPDATE orders SET notify_count = notify_count + 1 WHERE id = ?'),
      markReviewClick: p('UPDATE orders SET review_clicked_at = ? WHERE id = ? AND review_clicked_at IS NULL'),
      bumpReviewClicks: p('UPDATE branch_settings SET review_clicks = review_clicks + 1 WHERE id = 1'),
      subs: p('SELECT * FROM subscriptions WHERE order_id = ?'),
      countSubs: p('SELECT COUNT(*) AS c FROM subscriptions WHERE order_id = ?'),
      insertSub: p('INSERT OR IGNORE INTO subscriptions (order_id, kind, payload, created_at) VALUES (?, ?, ?, ?)'),
      deleteSub: p('DELETE FROM subscriptions WHERE id = ?'),
      dueExpire: p(`SELECT * FROM orders WHERE status IN ('preparing', 'ready') AND created_at <= ?`),
      dueDelivered: p(`SELECT * FROM orders WHERE status = 'out_for_delivery' AND out_at <= ?`),
      drivers: p('SELECT id, name, phone FROM drivers WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE, id'),
      driver: p('SELECT id, name, phone FROM drivers WHERE id = ? AND deleted_at IS NULL'),
      purge: p('DELETE FROM orders WHERE closed_at IS NOT NULL AND closed_at <= ?'),
      purgeSubs: p(`DELETE FROM subscriptions WHERE order_id IN
                    (SELECT id FROM orders WHERE closed_at IS NOT NULL AND closed_at <= ?)`),
    };
  }

  ping() {
    return this.db.prepare('SELECT 1 AS ok').get().ok === 1;
  }

  // ---- settings ----

  getShop() {
    const settings = this.sql.settings.get();
    const branch = this.control.getBranch(this.branchId);
    if (!settings || !branch) return undefined;
    return {
      ...settings,
      id: branch.id,
      name: branch.name,
      brand_id: branch.brand_id,
      area: branch.area,
      // Feature flags live on the control row (owner toggles, super can force off).
      ff_review: branch.ff_review,
      ff_loyalty: branch.ff_loyalty,
      ff_promo: branch.ff_promo,
      forced_off: branch.forced_off,
      tz: branch.tz,
      day_start_hour: branch.day_start_hour,
    };
  }

  initSettings({ pinHash, pinSealed = null, qrMode = 'dynamic', createdAt = Date.now() }) {
    this.sql.insertSettings.run(pinHash, pinSealed, qrMode, newNonce(), Date.now(), newStaticKey(), createdAt);
    return this.getShop();
  }

  updateShop(fields) {
    if (typeof fields.name === 'string') this.control.renameBranch(this.branchId, fields.name);
    const keys = Object.keys(fields).filter((k) => SETTING_COLUMNS.has(k));
    if (keys.length) {
      const set = keys.map((k) => `${k} = ?`).join(', ');
      this.db.prepare(`UPDATE branch_settings SET ${set} WHERE id = 1`).run(...keys.map((k) => fields[k]));
    }
    return this.getShop();
  }

  rotateNonce() {
    this.sql.rotate.run(newNonce(), Date.now());
    return this.getShop();
  }

  nonceDue(now = Date.now()) {
    const s = this.sql.settings.get();
    return Boolean(s) && s.qr_mode !== 'static' && now - s.qr_rotated_at >= this.config.nonceRotateSeconds * 1000;
  }

  // ---- business day ----

  /** The branch's own day (YYYY-MM-DD): its timezone, starting at its "day starts at" hour. */
  today(now = Date.now()) {
    const branch = this.control.getBranch(this.branchId);
    return businessDay(branchTz(branch, this.config), branch?.day_start_hour ?? 0, now);
  }

  /** New timezone and/or start hour, without restarting the count of the day in progress. */
  setDay({ tz, dayStartHour }) {
    return tx(this.db, () => {
      const before = this.today();
      if (tz !== undefined) this.control.setBranchTz(this.branchId, tz);
      if (dayStartHour !== undefined) this.control.setDayStart(this.branchId, dayStartHour);
      const after = this.today();
      if (after !== before) {
        this.db.prepare('UPDATE branch_settings SET number_day = ? WHERE id = 1 AND number_day = ?').run(after, before);
        this.db.prepare('UPDATE OR IGNORE pos_numbers SET day = ? WHERE day = ?').run(after, before);
      }
      return this.getShop();
    });
  }

  // ---- orders ----

  /** `deviceHash` (loyalty on): the order is tied to the device and takes its oldest free reward. */
  claim({ n, k, pick, receipt = null }, { deviceHash = null, canPick = false } = {}) {
    return tx(this.db, () => {
      const shop = this.getShop();
      if (!shop) throw new HttpError(404, 'المحل ده مش موجود');

      // The current nonce is valid for 2 rotation periods, the previous one for 1, measured
      // from the last rotation. Branches without an open QR screen are not rotated, so this
      // age check is what keeps an old photo of the QR from working.
      const period = this.config.nonceRotateSeconds * 1000;
      const age = Date.now() - shop.qr_rotated_at;
      const dynamic = shop.qr_mode !== 'static';
      const dynamicOk = dynamic && ((age < 2 * period && safeEqual(n, shop.qr_nonce))
        || (age < period && safeEqual(n, shop.qr_prev_nonce)));
      // A receipt's QR carries the static key whatever the screen's QR mode is.
      const staticOk = (shop.qr_mode !== 'dynamic' || Boolean(receipt)) && safeEqual(k, shop.static_key);
      if (!dynamicOk && !staticOk) {
        throw new HttpError(403, 'الكود ده انتهى. امسح الكود اللي عند الكاشير تاني');
      }

      const fromPos = receipt ? this.#fromReceipt(shop, receipt) : this.#fromPos(shop, pick, canPick);
      if (fromPos?.choose) return fromPos;
      const number = fromPos?.number ?? this.#allocateNumber(shop);
      // Claimed from a receipt: the receipt is its ref, so other phones holding the same receipt
      // find it (and only by that receipt, never by a guessed number).
      const ref = fromPos?.ref ?? (receipt ? String(receipt) : null);
      if (shop.pos_token || shop.manual_numbers) this.#markPos(fromPos?.key ?? ref ?? String(number), number);
      const id = randomId(16);
      this.sql.insertOrder.run(id, number, ref, Date.now(), fromPos?.receipt ?? null, 'pickup', null);
      if (deviceHash) this.#attachDevice(id, deviceHash);
      if (dynamicOk) this.sql.rotate.run(newNonce(), Date.now());
      return { order: this.sql.order.get(id), shop: this.getShop(), rotated: dynamicOk };
    });
  }

  /**
   * An order rung up at the counter (order QR mode): no code to check, the customer joins it
   * by scanning its own QR. `number`/`ref` come from the POS; without them, the next number.
   * `type` 'delivery': rung up by the cashier with the customer's mobile (2010xxxxxxxx).
   */
  createOrder({ number = null, ref = null, type = 'pickup', customerPhone = null } = {}) {
    return tx(this.db, () => {
      const shop = this.getShop();
      const n = number ?? this.#allocateNumber(shop);
      if (shop.pos_token) this.#markPos(ref ?? String(n), n);
      const id = randomId(16);
      this.sql.insertOrder.run(id, n, ref, Date.now(), null, type, customerPhone);
      return { order: this.sql.order.get(id), shop: this.getShop() };
    });
  }

  /**
   * A phone opens an order from its QR. The first one is remembered; with sharing off another
   * phone is turned away. Returns false when it is.
   */
  joinOrder(order, clientId, { share }) {
    if (!order.viewer) {
      if (clientId) this.db.prepare('UPDATE orders SET viewer = ? WHERE id = ? AND viewer IS NULL').run(clientId, order.id);
      return true;
    }
    return share || !clientId || order.viewer === clientId;
  }

  /** Loyalty on a joined order: the first phone with a device token takes it. */
  attachDeviceIfFree(orderId, deviceHash) {
    const order = this.sql.order.get(orderId);
    if (order && !order.device_hash) this.#attachDevice(orderId, deviceHash);
  }

  // The number the next customer gets: daily reset, wrap after max_number, skip open numbers.
  #nextFree(shop, today, open) {
    const max = shop.max_number;
    let n = shop.number_day === today ? shop.next_number : 1;
    if (n < 1 || n > max) n = 1;
    for (let i = 0; i < max; i++) {
      if (!open.has(n)) return n;
      n = n >= max ? 1 : n + 1;
    }
    return null;
  }

  /**
   * With a POS linked, the customer gets the number on their receipt: the only one waiting,
   * or the one they pick when there are several (someone before them didn't scan). Apps that
   * can't show a choice get the newest. In POS-only mode there is no number without the POS:
   * the customer waits for it. Returns { number, ref }, { choose }, or null for the count.
   */
  #fromPos(shop, pick, canPick) {
    const manual = Boolean(shop.manual_numbers);
    const waiting = shop.pos_token || manual ? this.#posWaiting() : [];
    const posOnly = Boolean(shop.pos_token && shop.pos_only);
    const wait = () => new HttpError(409, 'طلبك لسه موصلش من الكاشير. ثواني وهيظهر', { wait: true });
    // Takeaway receipts typed by the cashier: the next customer to scan gets the oldest one
    // straight away, nothing to choose. None typed: a number from the count, as always.
    const typed = pick == null ? waiting.find((w) => w.receipt) : null;
    if (typed) return typed;
    if (!waiting.length || pick === 'new') {
      if (posOnly) throw wait();
      return null;
    }
    const labels = waiting.map((w) => w.key);
    if (pick != null) {
      const hit = waiting.find((w) => w.key === String(pick));
      if (hit) return hit;
      throw new HttpError(409, 'الرقم ده حد تاني أخده. اختار رقم طلبك تاني', { choose: labels });
    }
    if (waiting.length === 1) return waiting[0];
    return canPick ? { choose: labels } : waiting.at(-1);
  }

  /**
   * The QR printed on a receipt carries its number. With a POS that sends its orders, it is the
   * waiting POS number (or a short wait for it to arrive); without one, the receipt number is
   * the order number. Returns { number, ref }.
   */
  #fromReceipt(shop, receipt) {
    const linked = Boolean(shop.pos_token && shop.pos_last_event);
    const hit = linked || shop.manual_numbers ? this.#printedWaiting(receipt) ?? this.#posWaiting().find((w) => w.key === receipt) : null;
    if (hit) return hit;
    // Seen today and no longer waiting, with no open order: voided at the POS, or its order is
    // over. Waiting would never end, so the customer is told and sent to the cashier.
    const seen = linked && this.db.prepare(`SELECT state FROM pos_numbers WHERE day = ? AND ref = ?`).get(this.today(), receipt);
    if (seen && seen.state !== 'waiting') throw new HttpError(410, 'الفاتورة دي اتلغت أو اتقفلت. لو ليك طلب، اسأل الكاشير');
    if (linked) throw new HttpError(409, 'طلبك لسه موصلش من الكاشير. ثواني وهيظهر', { wait: true });
    const number = Number(receipt.match(/(\d+)$/)[1]);
    if (number > MAX_POS_NUMBER) throw new HttpError(400, 'رقم الفاتورة مش مظبوط', { field: 'receipt' });
    return { number, ref: receipt === String(number) ? null : receipt };
  }

  /**
   * A receipt with its own QR, still waiting for its customer's scan, however long ago it was
   * printed (the paper is in their hand; the 20 minutes are for the shop's shared code only).
   */
  #printedWaiting(key) {
    const row = this.db.prepare(`SELECT ref, number FROM pos_numbers WHERE day = ? AND ref = ? AND state = 'waiting'`).get(this.today(), key);
    if (!row || this.#openKeys().has(key)) return null;
    // `receipt`: other phones scanning the same paper find this order by it.
    return { key, number: row.number, ref: key === String(row.number) ? null : key, receipt: key };
  }

  /**
   * A receipt printed without a number the agent could read: it gets the next number now
   * (printed big above its QR), waiting for its customer's scan like a POS number. Returns it.
   */
  posPrinted() {
    return tx(this.db, () => {
      const number = this.#allocateNumber(this.getShop());
      this.db.prepare(`INSERT INTO pos_numbers (day, ref, number, state, created_at) VALUES (?, ?, ?, 'waiting', ?)
                       ON CONFLICT (day, ref) DO UPDATE SET state = 'waiting', number = excluded.number, created_at = excluded.created_at`)
        .run(this.today(), String(number), number, Date.now());
      return number;
    });
  }

  /** The open order a receipt number belongs to (several phones scan one receipt), or null. */
  openOrderByReceipt(receipt) {
    // By its plain number only while no phone holds it (rung up at the counter, waiting for its
    // scan): an order a customer already has is reachable by its own receipt only, so a number
    // guessed with the branch's static key never leads to someone else's order.
    const row = this.db.prepare(`SELECT id FROM orders WHERE status IN ('preparing', 'ready')
      AND (receipt = ? OR (receipt IS NULL AND (ref = ? OR (ref IS NULL AND viewer IS NULL AND CAST(number AS TEXT) = ?))))
      ORDER BY created_at DESC LIMIT 1`).get(receipt, receipt, receipt);
    return row ? this.getOrder(row.id) : null;
  }

  /**
   * Waiting POS numbers, oldest first: [{ key, number, ref }] (ref only with a terminal prefix).
   * A receipt typed by the cashier: { key: the receipt, number: its takeaway number, receipt }.
   */
  #posWaiting(now = Date.now()) {
    const open = this.#openKeys();
    return this.db.prepare(`SELECT ref, number, manual FROM pos_numbers WHERE day = ? AND state = 'waiting' AND created_at >= ?
                            ORDER BY created_at, number`)
      .all(this.today(now), now - POS_WAITING_MS)
      .filter((r) => !open.has(r.ref))
      .map((r) => (r.manual
        ? { key: r.ref, number: r.number, ref: null, receipt: r.ref }
        : { key: r.ref, number: r.number, ref: r.ref === String(r.number) ? null : r.ref }));
  }

  /**
   * Takeaway numbers typed by the cashier: the receipt says 27 (the POS counts dine-in and
   * delivery too), the order gets the next takeaway number, 3, and waits for its customer's scan.
   * `create` (order QR mode): the order exists now. The same receipt again today: its number.
   */
  /**
   * A typed receipt the customer won't come for (cancelled at the POS, typed by mistake): not
   * scanned yet, it stops waiting; scanned, its order is returned to be cancelled. Null: unknown.
   */
  cancelManualReceipt(receipt) {
    const today = this.today();
    const row = this.db.prepare(`SELECT number, state FROM pos_numbers WHERE day = ? AND ref = ? AND manual = 1`).get(today, receipt);
    const order = this.db.prepare(`SELECT id FROM orders WHERE receipt = ? AND status IN ('preparing', 'ready') ORDER BY created_at DESC LIMIT 1`).get(receipt);
    if (order) return { order: this.getOrder(order.id) };
    if (row?.state === 'waiting') {
      this.db.prepare('DELETE FROM pos_numbers WHERE day = ? AND ref = ? AND manual = 1').run(today, receipt);
      return { removed: true, number: row.number };
    }
    return null;
  }

  manualReceipt(receipt, { create = false } = {}) {
    return tx(this.db, () => {
      const shop = this.getShop();
      const today = this.today();
      const now = Date.now();
      const seen = this.db.prepare('SELECT number FROM pos_numbers WHERE day = ? AND ref = ?').get(today, receipt);
      if (seen) {
        // Typed again after it stopped being offered: offered again (its place in line kept otherwise).
        this.db.prepare(`UPDATE pos_numbers SET created_at = ? WHERE day = ? AND ref = ? AND state = 'waiting' AND created_at < ?`)
          .run(now, today, receipt, now - POS_WAITING_MS);
        return { number: seen.number, repeated: true, order: null };
      }
      const number = this.#allocateNumber(shop);
      let order = null;
      if (create) {
        const id = randomId(16);
        this.sql.insertOrder.run(id, number, null, now, receipt, 'pickup', null);
        order = this.sql.order.get(id);
      }
      this.db.prepare(`INSERT INTO pos_numbers (day, ref, number, state, created_at, manual) VALUES (?, ?, ?, ?, ?, 1)`)
        .run(today, receipt, number, create ? 'done' : 'waiting', now);
      return { number, repeated: false, order };
    });
  }

  #markPos(key, number) {
    this.db.prepare(`INSERT INTO pos_numbers (day, ref, number, state, created_at) VALUES (?, ?, ?, 'done', ?)
                     ON CONFLICT (day, ref) DO UPDATE SET state = 'done'`).run(this.today(), key, number, Date.now());
  }

  /**
   * One order from the POS. Every number moves the count past it; a delivery ends there, and any
   * other order waits for its customer's scan. Systems call again when an order changes, so a
   * number already seen today does nothing. `ref` ("2-1008") tells terminals apart.
   * Returns what happened to it.
   */
  posOrder({ number, ref = null, delivery = false, cancelled = false }) {
    return tx(this.db, () => {
      const today = this.today();
      const now = Date.now();
      const key = ref ?? String(number);
      const seen = this.db.prepare('SELECT state FROM pos_numbers WHERE day = ? AND ref = ?').get(today, key);
      if (cancelled) {
        // The POS doesn't reuse a cancelled number, so the count stays where it is.
        if (seen) this.#markPos(key, number);
        return 'cancelled';
      }
      if (seen) return 'repeated';

      const shop = this.sql.settings.get();
      const updates = number > shop.max_number ? { max_number: MAX_POS_NUMBER } : null;
      if (updates) this.updateShop(updates);
      const max = updates ? MAX_POS_NUMBER : shop.max_number;
      const count = shop.number_day === today ? shop.next_number : 1;
      if (number >= count || count - number > POS_RESTART_GAP) this.sql.setCounter.run(number >= max ? 1 : number + 1, today);

      const taken = this.#openKeys().has(key);
      const state = delivery || taken ? 'done' : 'waiting';
      this.db.prepare('INSERT INTO pos_numbers (day, ref, number, state, created_at) VALUES (?, ?, ?, ?, ?)').run(today, key, number, state, now);
      if (delivery) return 'delivery';
      return taken ? 'matched' : 'waiting';
    });
  }

  #openNumbers() {
    return new Set(this.sql.openNumbers.all().map((r) => r.number));
  }

  /** Open orders by what the receipt says ("2-1008", or the plain number). */
  #openKeys() {
    return new Set(this.sql.openNumbers.all().map((r) => r.receipt ?? r.ref ?? String(r.number)));
  }

  #allocateNumber(shop) {
    const today = this.today();
    const n = this.#nextFree(shop, today, this.#openNumbers());
    if (n == null) throw new HttpError(503, 'كل الأرقام مشغولة دلوقتي. كلّم الكاشير');
    this.sql.setCounter.run(n >= shop.max_number ? 1 : n + 1, today);
    return n;
  }

  /**
   * Wipes what the branch did (orders, analytics, ratings, stamp cards, POS numbers) and starts
   * the count at 1 again, as after a test run. Settings, PIN, logo, texts and links stay.
   */
  resetActivity() {
    return tx(this.db, () => {
      for (const table of ['subscriptions', 'feedback', 'messages', 'loyalty_rewards', 'loyalty_devices', 'orders', 'hourly_stats', 'pos_numbers']) {
        this.db.exec(`DELETE FROM ${table}`);
      }
      this.db.exec("DELETE FROM meta WHERE key = 'rollup_at'");
      this.db.exec('UPDATE branch_settings SET next_number = 1, number_day = NULL, review_clicks = 0, pos_last_event = NULL');
    });
  }

  /** What the cashier sees: the next number and the one before it (null at the start of the count). */
  counter() {
    const shop = this.sql.settings.get();
    const next = this.#nextFree(shop, this.today(), this.#openNumbers());
    const counter = { next, last: next > 1 ? next - 1 : null };
    const waiting = shop.pos_token || shop.manual_numbers ? this.#posWaiting().length : 0;
    return waiting ? { ...counter, waiting } : counter;
  }

  /**
   * +1: skips a number that went to an order outside the pager (delivery, a takeaway that
   * won't scan), so the count stays the same as the POS. -1: takes one back after a mistake.
   */
  adjustCounter(delta) {
    return tx(this.db, () => {
      const shop = this.sql.settings.get();
      const today = this.today();
      const open = this.#openNumbers();
      const next = this.#nextFree(shop, today, open);
      if (next == null) throw new HttpError(503, 'كل الأرقام مشغولة دلوقتي. كلّم الكاشير');
      if (delta > 0) {
        this.sql.setCounter.run(next >= shop.max_number ? 1 : next + 1, today);
      } else {
        const back = next - 1;
        if (back < 1) throw new HttpError(409, 'العد لسه في أوله، مفيش رقم نرجع له');
        if (open.has(back)) throw new HttpError(409, `رقم ${back} عليه طلب مفتوح. لو طلع بالغلط، ألغيه من شاشة الطلبات`);
        this.sql.setCounter.run(back, today);
        // A number taken back isn't offered to customers any more (a typed receipt: by its number).
        this.db.prepare('DELETE FROM pos_numbers WHERE day = ? AND (ref = ? OR (manual = 1 AND number = ?))').run(today, String(back), back);
      }
      return this.counter();
    });
  }

  #attachDevice(orderId, deviceHash) {
    const now = Date.now();
    this.db.prepare(`INSERT INTO loyalty_devices (token_hash, created_at, last_seen_at) VALUES (?, ?, ?)
                     ON CONFLICT (token_hash) DO UPDATE SET last_seen_at = excluded.last_seen_at`).run(deviceHash, now, now);
    const reward = this.db.prepare(`SELECT id FROM loyalty_rewards
      WHERE token_hash = ? AND redeemed_at IS NULL AND attached_order_id IS NULL ORDER BY earned_at, id LIMIT 1`).get(deviceHash);
    if (reward) this.db.prepare('UPDATE loyalty_rewards SET attached_order_id = ? WHERE id = ?').run(orderId, reward.id);
    this.db.prepare('UPDATE orders SET device_hash = ?, reward_id = ? WHERE id = ?').run(deviceHash, reward?.id ?? null, orderId);
  }

  getOrder(id) {
    return typeof id === 'string' && ORDER_ID_RE.test(id) ? this.sql.order.get(id) : undefined;
  }

  openOrders() {
    return this.sql.openOrders.all();
  }

  setStatus(order, status) {
    const now = Date.now();
    let readyAt = order.ready_at;
    if (status === 'ready' && order.status !== 'ready') readyAt = now;
    if (status === 'preparing') readyAt = null;
    const closedAt = CLOSED_STATUSES.includes(status) ? now : null;
    tx(this.db, () => {
      this.sql.setStatus.run(status, readyAt, closedAt, order.id);
      this.db.prepare('UPDATE orders SET rev = rev + 1 WHERE id = ?').run(order.id);
      // Back from the road: no driver any more. Closed: the phone numbers go (personal data).
      if (status === 'preparing') this.db.prepare('UPDATE orders SET out_at = NULL, driver_id = NULL, driver_name = NULL, driver_phone = NULL WHERE id = ?').run(order.id);
      // The customer's mobile and door are kept only while the order is open.
      if (closedAt) this.db.prepare('UPDATE orders SET customer_phone = NULL, driver_phone = NULL, dest_lat = NULL, dest_lng = NULL WHERE id = ?').run(order.id);
      if (status === 'ready' && order.status !== 'ready') this.sql.bumpNotify.run(order.id);
      // Closed without redeeming: the reward goes back to the device for its next order.
      if (closedAt && order.reward_id) {
        this.sql.detachReward.run(order.id);
        this.sql.clearOrderReward.run(order.id);
      }
    });
    return this.sql.order.get(order.id);
  }

  /**
   * A delivery order leaves with a driver: their name and phone are copied onto it. ready_at
   * is when it left, so prep time and "late" count the same as for pickup.
   */
  dispatch(order, driver) {
    const now = Date.now();
    this.db.prepare(`UPDATE orders SET status = 'out_for_delivery', out_at = ?, ready_at = ?, driver_id = ?, driver_name = ?,
                     driver_phone = ?, rev = rev + 1 WHERE id = ?`).run(now, now, driver.id, driver.name, driver.phone, order.id);
    return this.sql.order.get(order.id);
  }

  /** A delivery order's door, from its customer's map (null clears it). */
  setDestination(order, point) {
    this.db.prepare('UPDATE orders SET dest_lat = ?, dest_lng = ?, rev = rev + 1 WHERE id = ?').run(point?.lat ?? null, point?.lng ?? null, order.id);
    return this.sql.order.get(order.id);
  }

  /** Orders on their way longer than the branch's delivery time: they close as delivered. */
  dueDelivered(now = Date.now()) {
    const shop = this.sql.settings.get();
    return shop ? this.sql.dueDelivered.all(now - shop.delivery_close_minutes * 60_000) : [];
  }

  // ---- drivers (this branch's own) ----

  // ---- cashiers with their own PIN ----

  listStaff() {
    return this.db.prepare('SELECT * FROM staff WHERE deleted_at IS NULL ORDER BY id').all();
  }

  getStaff(id) {
    return this.db.prepare('SELECT * FROM staff WHERE id = ? AND deleted_at IS NULL').get(id);
  }

  addStaff({ name, pinHash, pinSealed = null }) {
    const res = this.db.prepare('INSERT INTO staff (name, pin_hash, pin_sealed, created_at) VALUES (?, ?, ?, ?)')
      .run(name, pinHash, pinSealed, Date.now());
    return this.getStaff(Number(res.lastInsertRowid));
  }

  setStaffPin(id, { pinHash, pinSealed = null }) {
    this.db.prepare('UPDATE staff SET pin_hash = ?, pin_sealed = ? WHERE id = ?').run(pinHash, pinSealed, id);
    return this.getStaff(id);
  }

  deleteStaff(id) {
    this.db.prepare('UPDATE staff SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(Date.now(), id);
  }

  listDrivers() {
    return this.sql.drivers.all();
  }

  /** A driver of this branch, not deleted; undefined otherwise. */
  getDriver(id) {
    return Number.isInteger(id) ? this.sql.driver.get(id) : undefined;
  }

  addDriver({ name, phone }) {
    const res = this.db.prepare('INSERT INTO drivers (name, phone, created_at) VALUES (?, ?, ?)').run(name, phone, Date.now());
    return this.getDriver(Number(res.lastInsertRowid));
  }

  updateDriver(id, { name, phone }) {
    this.db.prepare('UPDATE drivers SET name = ?, phone = ? WHERE id = ? AND deleted_at IS NULL').run(name, phone, id);
    return this.getDriver(id);
  }

  /** Gone from the list; orders already on their way keep the driver's name and phone. */
  deleteDriver(id) {
    return Number(this.db.prepare('UPDATE drivers SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(Date.now(), id).changes) === 1;
  }

  bumpNotify(order) {
    this.sql.bumpNotify.run(order.id);
    this.db.prepare('UPDATE orders SET rev = rev + 1 WHERE id = ?').run(order.id);
    return this.sql.order.get(order.id);
  }

  // Counts a "rate us on Google" tap once per order.
  recordReviewClick(order) {
    return tx(this.db, () => {
      const first = Number(this.sql.markReviewClick.run(Date.now(), order.id).changes) === 1;
      if (first) this.sql.bumpReviewClicks.run();
      return first;
    });
  }

  dueForExpiry(now = Date.now()) {
    const shop = this.sql.settings.get();
    return shop ? this.sql.dueExpire.all(now - shop.expire_hours * 3600_000) : [];
  }

  /** Returns { orders, subscriptions } removed. */
  purgeClosed(now = Date.now()) {
    const subscriptions = Number(this.sql.purgeSubs.run(now - SUBSCRIPTION_RETENTION_MS).changes);
    const orders = Number(this.sql.purge.run(now - ORDER_RETENTION_MS).changes);
    this.db.prepare('DELETE FROM pos_numbers WHERE created_at < ?').run(now - POS_RETENTION_MS);
    this.db.prepare('DELETE FROM messages WHERE created_at <= ?').run(now - ORDER_RETENTION_MS);
    return { orders, subscriptions };
  }

  // ---- loyalty ----

  /** True when this device took a number here (so it may have a Wallet card). */
  hasLoyaltyDevice(deviceHash) {
    return Boolean(this.db.prepare('SELECT 1 FROM loyalty_devices WHERE token_hash = ?').get(deviceHash));
  }

  /** The customer said yes to the card's messages («بقالنا كتير ما شفناكش»): when, else null. */
  offersOf(deviceHash) {
    return this.db.prepare('SELECT offers_at FROM loyalty_devices WHERE token_hash = ?').get(deviceHash)?.offers_at ?? null;
  }

  /** Yes or no to the card's messages; false for a device that never took a number here. */
  setOffers(deviceHash, on, at = Date.now()) {
    return this.db.prepare('UPDATE loyalty_devices SET offers_at = ? WHERE token_hash = ?').run(on ? at : null, deviceHash).changes > 0;
  }

  /** Devices that said yes to messages and took no number here since `before` (ms). */
  absentDevices(before) {
    return this.db.prepare('SELECT token_hash, last_seen_at FROM loyalty_devices WHERE offers_at IS NOT NULL AND last_seen_at < ?')
      .all(before);
  }

  /** {stamps, rewards (unredeemed)} for one device; zeros for an unknown one. */
  loyaltyCard(deviceHash) {
    const device = deviceHash ? this.db.prepare('SELECT stamps FROM loyalty_devices WHERE token_hash = ?').get(deviceHash) : null;
    const rewards = device
      ? Number(this.db.prepare('SELECT COUNT(*) AS n FROM loyalty_rewards WHERE token_hash = ? AND redeemed_at IS NULL').get(deviceHash).n)
      : 0;
    return { stamps: device?.stamps ?? 0, rewards };
  }

  /**
   * One stamp for a picked-up order (staff action), at most once per order. Reaching
   * `every` creates a reward and resets the stamps. Returns true when a reward was earned.
   */
  stamp(order, every) {
    if (!order.device_hash || order.stamped) return false;
    return tx(this.db, () => {
      if (Number(this.db.prepare('UPDATE orders SET stamped = 1 WHERE id = ? AND stamped = 0').run(order.id).changes) !== 1) return false;
      const { stamps } = this.db.prepare('UPDATE loyalty_devices SET stamps = stamps + 1 WHERE token_hash = ? RETURNING stamps')
        .get(order.device_hash);
      if (stamps < every) return false;
      this.db.prepare('UPDATE loyalty_devices SET stamps = 0 WHERE token_hash = ?').run(order.device_hash);
      this.db.prepare('INSERT INTO loyalty_rewards (token_hash, earned_at) VALUES (?, ?)').run(order.device_hash, Date.now());
      return true;
    });
  }

  /** Staff confirm the reward attached to an open order. False when there is none to redeem. */
  redeem(order) {
    if (!order.reward_id || order.reward_redeemed_at) return false;
    const res = this.db.prepare('UPDATE loyalty_rewards SET redeemed_at = ? WHERE id = ? AND redeemed_at IS NULL AND attached_order_id = ?')
      .run(Date.now(), order.reward_id, order.id);
    return Number(res.changes) === 1;
  }

  // ---- feedback ----

  getFeedback(orderId) {
    return this.db.prepare('SELECT * FROM feedback WHERE order_id = ?').get(orderId);
  }

  /** One per order; returns false if it already exists. */
  addFeedback(orderId, { rating, comment }) {
    const res = this.db.prepare('INSERT OR IGNORE INTO feedback (order_id, rating, comment, created_at) VALUES (?, ?, ?, ?)')
      .run(orderId, rating, comment, Date.now());
    return Number(res.changes) === 1;
  }

  // ---- «رسالة للإدارة» ----

  /** One per order; false if it was sent already. */
  addMessage(orderId, text) {
    return Number(this.db.prepare('INSERT OR IGNORE INTO messages (order_id, text, created_at) VALUES (?, ?, ?)')
      .run(orderId, text, Date.now()).changes) === 1;
  }

  hasMessage(orderId) {
    return Boolean(this.db.prepare('SELECT 1 FROM messages WHERE order_id = ?').get(orderId));
  }

  messagesSince(since, until = Date.now()) {
    return this.db.prepare('SELECT * FROM messages WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC').all(since, until);
  }

  feedbackSince(since, until = Date.now()) {
    return this.db.prepare('SELECT * FROM feedback WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC')
      .all(since, until);
  }

  // ---- subscriptions ----

  subscriptions(orderId) {
    return this.sql.subs.all(orderId).map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
  }

  countSubscriptions(orderId) {
    return Number(this.sql.countSubs.get(orderId).c);
  }

  addSubscription(orderId, kind, payload) {
    const res = this.sql.insertSub.run(orderId, kind, JSON.stringify(payload), Date.now());
    if (!Number(res.changes)) return null;
    return { id: Number(res.lastInsertRowid), order_id: orderId, kind, payload };
  }

  deleteSubscription(id) {
    this.sql.deleteSub.run(id);
  }
}
