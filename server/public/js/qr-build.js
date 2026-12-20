// The QR on the customer screen builds itself: its dots fly in from around it and settle into
// the code («نقط بتتجمّع»), in about a second. The real <img> shows the moment it ends, so what a
// phone scans is always the crisp SVG. Same code again (a reload): no animation. Phones that ask
// for less motion get the code at once.

const DURATION = 0.75; // seconds for one dot to reach its place
const SPREAD = 0.3; // seconds between the first dot leaving and the last
const runs = new WeakMap(); // img -> its animation in progress (a newer one stops it)
const shown = new WeakMap(); // img -> the SVG text it shows

const clamp = (v) => Math.max(0, Math.min(1, v));
const easeOutCubic = (t) => 1 - (1 - t) ** 3;

/** The dark modules of a QR SVG from the qrcode package: { size, modules: [{x, y}], dark }. */
export function parseQrSvg(svg) {
  const view = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
  const path = svg.match(/<path[^>]*stroke="([^"]+)"[^>]*\sd="([^"]+)"/);
  if (!view || !path) return null;
  const size = Number(view[1]);
  const modules = [];
  let x = 0;
  let y = 0;
  for (const [, cmd, args] of path[2].matchAll(/([MmHh])([^MmHh]*)/g)) {
    const n = args.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (cmd === 'M') [x, y] = n;
    else if (cmd === 'm') {
      x += n[0];
      y += n[1];
    } else {
      for (let i = 0; i < n[0]; i++) modules.push({ x: x + i, y: Math.floor(y) });
      x += n[0];
    }
  }
  return modules.length ? { size, modules, dark: path[1] } : null;
}

// Any CSS colour as [r, g, b] (the brand accent is a CSS variable).
function rgbOf(color, fallback) {
  const c = document.createElement('canvas').getContext('2d');
  c.fillStyle = fallback;
  c.fillStyle = color || fallback;
  const hex = c.fillStyle;
  if (!hex.startsWith('#')) return rgbOf(fallback, '#000000');
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

const mix = (a, b, t) => `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * t)).join(',')})`;

const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function animate(img, qr) {
  const box = img.getBoundingClientRect();
  if (!box.width) return Promise.resolve();
  const canvas = document.createElement('canvas');
  canvas.className = 'qr-build';
  canvas.setAttribute('aria-hidden', 'true');
  const dpr = globalThis.devicePixelRatio || 1;
  canvas.width = Math.round(box.width * dpr);
  canvas.height = Math.round(box.height * dpr);
  canvas.style.width = `${box.width}px`;
  canvas.style.height = `${box.height}px`;
  canvas.style.left = `${img.offsetLeft}px`;
  canvas.style.top = `${img.offsetTop}px`;
  img.after(canvas);
  img.classList.add('is-building');

  const ctx = canvas.getContext('2d');
  const accent = rgbOf(getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(), '#ff8a3d');
  const dark = rgbOf(qr.dark, '#111214');
  const mid = qr.size / 2;
  const dots = qr.modules.map((m) => {
    const angle = Math.random() * Math.PI * 2;
    const r = qr.size * (0.15 + Math.random() * 0.55);
    return { ...m, sx: mid + Math.cos(angle) * r, sy: mid + Math.sin(angle) * r, delay: Math.random() * SPREAD };
  });

  return new Promise((resolve) => {
    const run = { stop: null };
    const finish = () => {
      canvas.remove();
      img.classList.remove('is-building');
      if (runs.get(img) === run) runs.delete(img);
      resolve();
    };
    run.stop = finish;
    runs.set(img, run);
    const start = performance.now();
    const frame = (now) => {
      if (runs.get(img) !== run) return;
      const t = (now - start) / 1000;
      const cell = canvas.width / qr.size;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      for (const d of dots) {
        const k = clamp((t - d.delay) / DURATION);
        const e = easeOutCubic(k);
        const s = cell * (0.45 + 0.55 * e);
        ctx.globalAlpha = 0.25 + 0.75 * clamp(k * 2);
        ctx.fillStyle = mix(accent, dark, clamp((k - 0.6) / 0.4));
        ctx.fillRect((d.sx + (d.x - d.sx) * e + 0.5) * cell - s / 2, (d.sy + (d.y - d.sy) * e + 0.5) * cell - s / 2, s, s);
      }
      ctx.globalAlpha = 1;
      if (t >= DURATION + SPREAD) finish();
      else requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
}

/**
 * Shows the QR at `src` (an SVG) in `img`, built by its dots when it is a new code.
 * `animate: false`: shown at once. Falls back to a plain image swap when the SVG can't be read.
 */
export async function showQr(img, src, { animate: wanted = true } = {}) {
  let svg;
  try {
    const res = await fetch(src, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(String(res.status));
    svg = await res.text();
  } catch {
    img.src = src;
    return;
  }
  if (shown.get(img) === svg) return;
  shown.set(img, svg);
  runs.get(img)?.stop();
  const qr = parseQrSvg(svg);
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  // Decoded before it shows, so the end of the animation is never a blank frame.
  const next = new Image();
  next.src = url;
  await next.decode().catch(() => {});
  if (!qr || !wanted || reducedMotion() || img.closest('[hidden]')) {
    img.src = url;
    return;
  }
  img.src = url;
  await animate(img, qr);
}
