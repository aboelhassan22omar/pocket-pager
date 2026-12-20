import fs from 'node:fs';
import { HttpError } from './errors.js';

// The receipt printer agent: a small Windows program on the cashier PC that sits between the
// POS and its receipt printer. Every receipt the POS prints passes through it; it asks the
// server for that order's QR and adds it before the paper cut. The scripts are in
// native/printer/; this file holds the branch's settings and what the server does per receipt.
//
// Each printed receipt is an order: the one with the receipt's number when the receipt's text
// can be read (and an open order with that number joins it), else the next number, printed big
// above the QR. Reports (Z / X / shift) are left alone.

const SCRIPTS = new URL('./native/printer/', import.meta.url);
const script = (name) => fs.readFileSync(new URL(name, SCRIPTS), 'utf8');

const PATTERN_MAX = 200;
const PRINTER_MAX = 120;

// Read from a receipt's text. A keyword before the number: random bytes of a printed image
// never spell one, so a receipt printed as a picture gives no false number.
const NUMBER_PATTERNS = [
  /(?:order|invoice|receipt|bill|check|cheque|ticket|trans(?:action)?)\s*(?:no\.?|num(?:ber)?\.?|#)?\s*[:#.-]?\s*(\d{1,6})\b/i,
  /(?:رقم\s*(?:الفاتورة|الفاتوره|الطلب|الأوردر|الاوردر|الشيك|الإيصال|الايصال)|(?:فاتورة|فاتوره|طلب|أوردر|اوردر|إيصال|ايصال)\s*رقم)\s*[:#.-]?\s*(\d{1,6})/,
];
const SKIP_DEFAULT = /\b(?:z|x)[\s-]*report\b|shift\s*(?:report|close)|end\s*of\s*day|تقرير|إغلاق|اغلاق|وردية|تقفيل/i;

// A void / cancel / refund slip for a receipt already printed. Strict on purpose: footers like
// "no refunds" or "لا يرد ولا يستبدل" are on ordinary receipts.
const CANCEL_DEFAULT = /\b(?:void(?:ed)?|cancell?ed)\b|\brefund\s*(?:receipt|invoice|slip|bill)\b|(?:فاتورة|فاتوره)\s*(?:مرتجع|ملغ)|مرتجع\s*(?:مبيعات|فاتورة|فاتوره)|(?:^|\s)ملغ(?:ي|ى|اة|اه)(?:\s|$)/i;

const latinDigits = (s) => s.replace(/[٠-٩۰-۹]/g, (d) => String(d.charCodeAt(0) & 0xf));

function userRegex(source, field) {
  if (!source) return null;
  try {
    return new RegExp(source, 'i');
  } catch {
    throw new HttpError(400, 'النمط ده مش مظبوط', { field });
  }
}

// ---- what the agent does with a receipt: two features, each on its own, for chosen order types ----

/** The order types a receipt can say it is. */
export const ORDER_TYPES = ['dine_in', 'takeaway', 'delivery'];

// Words a receipt uses for its type, Arabic (as Egyptian POS systems print them) and English.
// The first type found wins in this order: delivery receipts often also say «سفري» or «تيك أواي».
const TYPE_WORDS = {
  delivery: /دليفري|ديليفري|دلفري|توصيل|\bdelivery\b|\bdelivered\b/i,
  dine_in: /صال[ةه]|ترابيز[ةه]|طاول[ةه]|\bdine[\s-]*in\b|\btable\s*(?:no\.?|#|:)?\s*\d/i,
  takeaway: /تيك\s*[أا]واي|تيكاواي|سفري|استلام|\btake[\s-]*away\b|\bto[\s-]*go\b|\bpick[\s-]*up\b|\bcarry[\s-]*out\b/i,
};

/**
 * The receipt's order type from its words, or null when it says none. A receipt that says none
 * counts as takeaway (orderTypeHandled): most counters print nothing for an ordinary order.
 */
export function orderTypeOf(text) {
  for (const type of ['delivery', 'dine_in', 'takeaway']) if (TYPE_WORDS[type].test(text ?? '')) return type;
  return null;
}

/** Does this branch act on a receipt of this type? (null: no type word: takeaway.) */
export const orderTypeHandled = (type, config) => (config?.types ?? ORDER_TYPES).includes(type ?? 'takeaway');

/**
 * The branch's printer settings, or null when the agent does nothing for it. `qr`: a QR at the
 * end of each receipt (the agent from the start: on for settings saved before the switches).
 * `numbers`: the receipt's number becomes the order the customer gets by scanning the branch's
 * code, with nothing added to the paper. `types`: the order types it does this for.
 */
export function printerConfig(shop) {
  if (!shop?.print_agent) return null;
  try {
    const c = JSON.parse(shop.print_agent);
    const out = {
      ...c,
      qr: c.qr ?? true,
      numbers: Boolean(c.numbers),
      types: Array.isArray(c.types) ? c.types.filter((t) => ORDER_TYPES.includes(t)) : [...ORDER_TYPES],
    };
    return out.qr || out.numbers ? out : null;
  } catch {
    return null;
  }
}

/**
 * The owner's switches (body.printAgent = { qr, numbers, types }) on top of what is stored, the
 * super's reading patterns kept. Returns the JSON to store; both off keeps the patterns, off.
 */
export function ownerPrinterFields(input, stored) {
  if (!input || typeof input !== 'object') throw new HttpError(400, 'إعدادات الربط مش مظبوطة', { field: 'printAgent' });
  let current = {};
  try {
    current = stored ? JSON.parse(stored) : {};
  } catch {
    current = {};
  }
  const types = Array.isArray(input.types) ? [...new Set(input.types.filter((t) => ORDER_TYPES.includes(t)))] : current.types ?? [...ORDER_TYPES];
  const next = {
    ...current,
    qr: 'qr' in input ? input.qr === true : current.qr ?? false,
    numbers: 'numbers' in input ? input.numbers === true : Boolean(current.numbers),
    types,
  };
  if ((next.qr || next.numbers) && !types.length) {
    throw new HttpError(400, 'اختار نوع طلب واحد على الأقل (صالة، تيك أواي، أو دليفري)', { field: 'types' });
  }
  return JSON.stringify(next);
}

/** The super's form -> the stored settings (null: off). */
export function cleanPrinterConfig(body) {
  if (body?.enabled === false) return null;
  const text = (key, max) => (typeof body?.[key] === 'string' ? body[key].trim().slice(0, max) : '');
  const config = {
    pattern: text('pattern', PATTERN_MAX) || null,
    skip: text('skip', PATTERN_MAX) || null,
    cancel: text('cancel', PATTERN_MAX) || null,
    printer: text('printer', PRINTER_MAX) || null,
  };
  for (const field of ['pattern', 'skip', 'cancel']) userRegex(config[field], field);
  return config;
}

/** The receipt's number in its text, or null. */
export function findNumber(text, config) {
  const plain = latinDigits(text);
  const own = userRegex(config?.pattern, 'pattern');
  for (const re of own ? [own] : NUMBER_PATTERNS) {
    const m = plain.match(re);
    const digits = m && (m[1] ?? m[0]).match(/\d+/)?.[0];
    if (digits && Number(digits) > 0) return digits;
  }
  return null;
}

/** A slip that cancels a receipt printed before. */
export function isCancel(text, config) {
  return (userRegex(config?.cancel, 'cancel') ?? CANCEL_DEFAULT).test(text);
}

/** A report or anything else that isn't a customer's receipt. */
export function isSkipped(text, config) {
  return (userRegex(config?.skip, 'skip') ?? SKIP_DEFAULT).test(text);
}

const psQuote = (s) => String(s ?? '').replace(/'/g, "''");

/** The installer, ready to run on the branch's PC (it asks for admin by itself). */
export function installScript({ server, branch, token, printer, quiet = false }) {
  return script('install.ps1')
    .replace("'__QUIET__'", quiet ? "'1'" : "'0'")
    .replace("'__SERVER__'", `'${psQuote(server)}'`)
    .replace("'__BRANCH__'", `'${psQuote(branch)}'`)
    .replace("'__TOKEN__'", `'${psQuote(token)}'`)
    .replace("'__PRINTER__'", `'${psQuote(printer)}'`);
}

export function removeScript({ server, branch, token }) {
  return script('remove.ps1')
    .replace("'__SELF__'", `'${psQuote(`${server}/api/pos/${branch}/${token}/printer-remove.ps1`)}'`);
}

export const agentScript = () => script('agent.ps1');

/** What the super copies and runs (or sends) for a branch. */
export function printerCommands({ server, branch, token }) {
  const run = (file) => `powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol='Tls12'; irm '${server}/api/pos/${branch}/${token}/${file}' | iex"`;
  return { install: run('printer.ps1'), remove: run('printer-remove.ps1') };
}
