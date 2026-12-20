// The first-run tour, like the start of a game: the screen goes dark, one control lights up with
// a few words next to it, then the next, until the whole screen is known. Shown once per device
// and screen; the super admin can ask for it again (a newer `rev` from the server).
//
//   runTour('bar', steps, { rev })  steps: [{ el: '#count-plus' | () => Element, title, text }]
// A step whose control isn't on the screen (a feature that is off) is left out.

const KEY = (screen) => `pp.tour.${screen}`;

/** Has this device seen the tour of `screen` at this rev (0 = the first one)? */
export function tourSeen(screen, rev = 0) {
  try {
    return Number(localStorage.getItem(KEY(screen)) ?? -1) >= rev;
  } catch {
    return true; // no storage (private mode): never in the way
  }
}

function markSeen(screen, rev) {
  try {
    localStorage.setItem(KEY(screen), String(rev));
  } catch { /* no storage */ }
}

const visible = (el) => {
  if (!el || el.closest('[hidden]')) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};

const find = (step) => (typeof step.el === 'function' ? step.el() : document.querySelector(step.el));

/** Run the tour now. Resolves when it ends (done or skipped). */
export function runTour(screen, steps, { rev = 0 } = {}) {
  const shown = steps.filter((s) => visible(find(s)));
  if (!shown.length) return Promise.resolve();
  return new Promise((resolve) => {
    const root = document.createElement('div');
    root.className = 'tour';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.innerHTML = `
      <div class="tour-shade"></div>
      <div class="tour-light" aria-hidden="true"></div>
      <div class="tour-card" aria-live="polite">
        <p class="tour-count"></p>
        <h2 class="tour-title"></h2>
        <p class="tour-text"></p>
        <div class="tour-dots" aria-hidden="true">${shown.map(() => '<i></i>').join('')}</div>
        <div class="tour-actions">
          <button class="btn btn-primary tour-next" type="button"></button>
          <button class="btn tour-back" type="button">رجوع</button>
          <button class="link-btn tour-skip" type="button">تخطّي الشرح</button>
        </div>
      </div>`;
    document.body.append(root);
    const light = root.querySelector('.tour-light');
    const card = root.querySelector('.tour-card');
    const next = root.querySelector('.tour-next');
    const back = root.querySelector('.tour-back');
    let at = 0;

    const place = () => {
      const el = find(shown[at]);
      if (!el) return;
      const r = el.getBoundingClientRect();
      const pad = 8;
      Object.assign(light.style, {
        left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px`,
      });
      // The card goes under the control, or over it when there is no room below.
      const vw = document.documentElement.clientWidth;
      const vh = window.innerHeight;
      const cw = Math.min(340, vw - 24);
      card.style.width = `${cw}px`;
      const ch = card.offsetHeight;
      const below = r.bottom + pad + 14;
      const top = below + ch < vh - 12 ? below : Math.max(12, r.top - pad - 14 - ch);
      const centre = r.left + r.width / 2 - cw / 2;
      card.style.left = `${Math.max(12, Math.min(vw - cw - 12, centre))}px`;
      card.style.top = `${top}px`;
    };

    const show = () => {
      const step = shown[at];
      const el = find(step);
      el?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      root.querySelector('.tour-count').textContent = `خطوة ${at + 1} من ${shown.length}`;
      root.querySelector('.tour-title').textContent = step.title;
      root.querySelector('.tour-text').textContent = step.text;
      root.querySelectorAll('.tour-dots i').forEach((d, i) => d.classList.toggle('is-on', i <= at));
      next.textContent = at === shown.length - 1 ? 'يلا نبدأ' : 'التالي';
      back.hidden = at === 0;
      card.classList.remove('is-in');
      place();
      requestAnimationFrame(() => card.classList.add('is-in'));
      next.focus({ preventScroll: true });
    };

    const end = () => {
      markSeen(screen, rev);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      document.removeEventListener('keydown', onKey, true);
      root.classList.add('is-out');
      setTimeout(() => root.remove(), 220);
      resolve();
    };
    const go = (d) => {
      at += d;
      if (at >= shown.length) return end();
      at = Math.max(0, at);
      return show();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') end();
      else if (e.key === 'ArrowLeft') go(1); // RTL: left is forward
      else if (e.key === 'ArrowRight') go(-1);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };

    next.addEventListener('click', () => go(1));
    back.addEventListener('click', () => go(-1));
    root.querySelector('.tour-skip').addEventListener('click', end);
    // A tap on the dark part moves on too (people tap anywhere, like in a game).
    root.querySelector('.tour-shade').addEventListener('click', () => go(1));
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    document.addEventListener('keydown', onKey, true);
    show();
  });
}

let running = false;
const start = (screen, steps, rev) => {
  if (running) return;
  running = true;
  runTour(screen, steps, { rev }).finally(() => { running = false; });
};

/**
 * The tour once per device, or again when the super admin asked (`rev` newer than the one seen),
 * and at once when the super admin sends «شغّل الشرح» to this screen (staff.js: «pp:tour»).
 */
export function maybeTour(screen, steps, { rev = 0, delay = 600 } = {}) {
  let known = rev;
  window.addEventListener('pp:tour', (e) => {
    known = Math.max(known, Number(e.detail?.tourRev) || 0);
    start(screen, steps, known);
  });
  if (!tourSeen(screen, rev)) setTimeout(() => start(screen, steps, rev), delay);
}
