// The delivery map on the customer's order page: free maps (OpenFreeMap, OpenStreetMap data,
// no key). Loaded only for a delivery order, the first time a map shows (the library is big).
//   pickMap: the customer moves the map until the pin in its middle is on their door.
//   tripMap: the way from the branch to the door, and the driver moving along it by the
//            expected time (the driver's phone sends nothing).

const STYLE = 'https://tiles.openfreemap.org/styles/dark';
const CAIRO = { lat: 30.0444, lng: 31.2357 };

let lib = null;
async function maplibre() {
  if (!lib) {
    // The styles first: the map measures its box when it starts.
    const styles = ['/vendor/maplibre/maplibre-gl.css', '/css/map.css'].map((href) => new Promise((resolve) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = href;
      css.onload = resolve;
      css.onerror = resolve;
      document.head.append(css);
    }));
    lib = Promise.all([import('/vendor/maplibre/maplibre-gl.mjs'), ...styles]).then(([ml]) => ml);
  }
  return lib;
}

const lngLat = (p) => [p.lng, p.lat];

// The map credit stays (OpenStreetMap asks for it), folded into its small «i».
function newMap(ml, container, options) {
  const map = new ml.Map({ container, style: STYLE, attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false, ...options });
  map.touchZoomRotate.disableRotation();
  map.on('load', () => container.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'));
  return map;
}

/** The pin in the middle of the map is the door. `center`: where to start (the branch, or Cairo). */
export async function pickMap(container, { center } = {}) {
  const ml = await maplibre();
  const start = center ?? CAIRO;
  const map = newMap(ml, container, { center: lngLat(start), zoom: center ? 15 : 11 });
  return {
    point: () => {
      const c = map.getCenter();
      return { lat: c.lat, lng: c.lng };
    },
    zoom: () => map.getZoom(),
    /**
     * The phone's own location (the browser asks the customer). Resolves true, or why not:
     * 'denied' (location refused for this site, or off on the device), 'failed' (no fix).
     */
    locate: () => new Promise((resolve) => {
      if (!navigator.geolocation) return resolve('failed');
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          map.flyTo({ center: [pos.coords.longitude, pos.coords.latitude], zoom: 17 });
          resolve(true);
        },
        (err) => resolve(err.code === 1 ? 'denied' : 'failed'),
        { enableHighAccuracy: true, timeout: 12_000, maximumAge: 60_000 },
      );
    }),
    destroy: () => map.remove(),
  };
}

/** A gentle arc from a to b, [lng, lat] points (no free routing service: the way, roughly). */
export function arc(a, b, n = 64) {
  const [ax, ay] = lngLat(a);
  const [bx, by] = lngLat(b);
  const c = [(ax + bx) / 2 - (by - ay) * 0.22, (ay + by) / 2 + (bx - ax) * 0.22];
  return Array.from({ length: n + 1 }, (_, i) => {
    const t = i / n;
    return [(1 - t) ** 2 * ax + 2 * (1 - t) * t * c[0] + t * t * bx, (1 - t) ** 2 * ay + 2 * (1 - t) * t * c[1] + t * t * by];
  });
}

/**
 * Where the driver is expected to be: { left: minutes still to go (0 when due), progress 0..1 }.
 * The marker stops just short of the door until the order is delivered.
 */
export function tripProgress(trip, now = Date.now()) {
  const total = trip.minutes * 60_000;
  const gone = Math.max(0, now - trip.leftAt);
  return { left: Math.max(0, Math.ceil((total - gone) / 60_000)), progress: Math.min(0.97, gone / total) };
}

function marker(className, html) {
  const el = document.createElement('div');
  el.className = className;
  el.innerHTML = html;
  return el;
}

/** The door alone (the branch is not on the map yet). */
function doorMap(ml, container, trip, homeIcon) {
  const map = newMap(ml, container, { center: lngLat(trip.to), zoom: 15, interactive: false });
  const home = new ml.Marker({ element: marker('map-mark map-mark-home', homeIcon) }).setLngLat(lngLat(trip.to)).addTo(map);
  return {
    update(next) {
      home.setLngLat(lngLat(next.to));
      map.setCenter(lngLat(next.to));
    },
    destroy: () => map.remove(),
  };
}

/**
 * The way and the moving driver. `onTick({ left, progress })` runs as the driver moves. The map
 * only shows (no drag or zoom): the page scrolls over it. Without the branch's place (`from`
 * null) it shows the door alone.
 */
export async function tripMap(container, trip, { onTick, accent = '#ff8a3d', shopIcon = '', homeIcon = '', bikeIcon = '' } = {}) {
  const ml = await maplibre();
  container.classList.add('is-still');
  if (!trip.from) return doorMap(ml, container, trip, homeIcon);
  let current = trip;
  let path = arc(current.from, current.to);
  const map = newMap(ml, container, { center: lngLat(current.from), zoom: 13, interactive: false });
  const fit = () => map.fitBounds(new ml.LngLatBounds(lngLat(current.from), lngLat(current.from)).extend(lngLat(current.to)),
    { padding: { top: 92, bottom: 44, left: 44, right: 44 }, duration: 0, maxZoom: 16 });
  const route = () => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: path } });
  // The markers, the moving driver and the time start at once, not after the map's style has
  // loaded: a slow (or down) map service must never leave the customer without them.
  fit();
  const shop = new ml.Marker({ element: marker('map-mark map-mark-shop', shopIcon) }).setLngLat(lngLat(current.from)).addTo(map);
  const home = new ml.Marker({ element: marker('map-mark map-mark-home', homeIcon) }).setLngLat(lngLat(current.to)).addTo(map);
  const bike = new ml.Marker({ element: marker('map-mark map-mark-bike', bikeIcon) }).setLngLat(path[0]).addTo(map);
  let frame = 0;
  const tick = () => {
    const p = tripProgress(current);
    const at = p.progress * (path.length - 1);
    const i = Math.floor(at);
    const f = at - i;
    const a = path[i];
    const b = path[Math.min(i + 1, path.length - 1)];
    bike.setLngLat([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
    onTick?.(p);
    frame = setTimeout(tick, 1000);
  };
  tick();
  // The way itself is a layer of the map: drawn once the style is there.
  map.on('load', () => {
    map.addSource('route', { type: 'geojson', data: route() });
    map.addLayer({ id: 'route-glow', type: 'line', source: 'route', paint: { 'line-color': accent, 'line-width': 10, 'line-opacity': 0.22, 'line-blur': 4 } });
    map.addLayer({ id: 'route', type: 'line', source: 'route', layout: { 'line-cap': 'round' }, paint: { 'line-color': accent, 'line-width': 4, 'line-dasharray': [1, 1.6] } });
  });
  return {
    update(next) {
      const moved = next.to.lat !== current.to.lat || next.to.lng !== current.to.lng || next.from.lat !== current.from.lat || next.from.lng !== current.from.lng;
      current = next;
      if (!moved) return;
      path = arc(current.from, current.to);
      map.getSource('route')?.setData(route());
      shop.setLngLat(lngLat(current.from));
      home.setLngLat(lngLat(current.to));
      fit();
    },
    destroy() {
      clearTimeout(frame);
      map.remove();
    },
  };
}
