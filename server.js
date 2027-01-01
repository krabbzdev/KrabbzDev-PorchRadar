// KrabbzDev's Porch Radar - tiny local server for the dashboard.
// Serves index.html and proxies the public adsb.fi feed plus aircraft photo/info lookups
// so the browser never hits CORS problems.
//
// Usage:  node server.js   (home, office and FlightAware username are set on the page under Settings)
//         PORT=8090 node server.js

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

// When built into a single .exe (see build-exe.cmd), the page is bundled inside it and
// files like the airport cache live next to the .exe instead of next to this script.
let sea = null;
try { sea = require('node:sea'); if (!sea.isSea()) sea = null; } catch (e) {}
// The exe is a console program, so Windows opens a console window for it. Start again hidden (the tray icon and the
// dashboard window are all anyone needs) and let this visible copy go.
if (sea && process.platform === 'win32' && !process.env.FT_HIDDEN) {
  try {
    require('child_process').spawn(process.execPath, process.argv.filter(a => a.startsWith('--')), { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, FT_HIDDEN: '1' } }).unref();
    process.exit(0);
  } catch (e) {}
}
const APP_DIR = sea ? path.dirname(process.execPath) : __dirname;
const appFile = name => sea ? Buffer.from(sea.getAsset(name)) : fs.readFileSync(path.join(__dirname, name)); // a file shipped inside the app
const indexHtml = () => appFile('index.html');
// The map library (Leaflet 1.9.4, unchanged), so the dashboard opens with no internet. Each file is also listed in sea-config.json.
const LIB = { '/lib/leaflet.js': 'text/javascript; charset=utf-8', '/lib/leaflet.css': 'text/css; charset=utf-8', '/lib/leaflet-LICENSE.txt': 'text/plain; charset=utf-8' };
// version + build number, bumped by build-exe.cmd on every build and baked into the .exe
let VERSION = { version: '1.0', build: 'dev', date: null };
try { VERSION = JSON.parse(sea ? Buffer.from(sea.getAsset('version.json')).toString() : fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8')); } catch (e) {}

// builds go by day: 67 for the day's first release, then 67.1, 67.2... (release.cmd); shown and compared as "67.2"
if (VERSION.patch) VERSION.build = `${VERSION.build}.${VERSION.patch}`;
// the build code: the commit it was built from (stamped in by GitHub's build; from git when running from source)
if (!VERSION.commit && !sea) {
  try { VERSION.commit = require('child_process').execSync('git rev-parse --short=7 HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch (e) {}
}

// ---------- debug log: app.log next to the app (the previous one kept as app.old.log) ----------
// Everything the app prints, plus errors from the dashboard page, with the time. "Email debug log" (Settings > More,
// or the tray menu) puts it in one file with the app's details and opens an email with it attached.
const DEBUG_LOG = path.join(APP_DIR, 'app.log'), DEBUG_LOG_OLD = path.join(APP_DIR, 'app.old.log');
function debugLog(level, msg) {
  try {
    if (fs.existsSync(DEBUG_LOG) && fs.statSync(DEBUG_LOG).size > 1e6) fs.renameSync(DEBUG_LOG, DEBUG_LOG_OLD); // keep it under ~1 MB
    fs.appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${level.padEnd(5)} ${String(msg).replace(/\r?\n/g, '\n      ')}\n`);
  } catch (e) {}
}
const consoleLog = console.log.bind(console), consoleError = console.error.bind(console);
const asText = a => a.map(x => x instanceof Error ? x.stack || x.message : typeof x === 'string' ? x : JSON.stringify(x)).join(' ');
console.log = (...a) => { consoleLog(...a); debugLog('INFO', asText(a)); };
console.error = (...a) => { consoleError(...a); debugLog('ERROR', asText(a)); };
process.on('uncaughtException', e => { debugLog('CRASH', e && e.stack || e); consoleError(e); process.exit(1); });

let PORT = Number(process.env.PORT || 8090); // moves to another port if this one is taken by some other program (see the listen code at the bottom)
// Shown in Settings -> Your accounts until someone changes or clears it there.
const DEFAULT_CONTACT = 'noreply@loves3d.com'; // contact Planespotters asks every app for
const contactSetting = () => 'contact' in settings ? settings.contact : DEFAULT_CONTACT;

const lookupCache = new Map(); // hex|callsign -> {photo, info, flight}
const firstSeen = new Map();   // hex -> {first, last} (ms)
let speaker = null; // { id, at, score }: the dashboard page that makes the sounds (/api/speaker)
const posLog = [], POS_LOG_MS = 3 * 3600e3; // [hex, lat, lon, alt, time, label] of every plane for the last 3 hours: map trails and replay
const trackHist = new Map();   // hex -> [[lat, lon, alt, time, speed], ...] while the aircraft is in range: a point every 5 seconds

// Always finishes, one way or the other: a connection dropped halfway, an answer that only trickles in and a redirect that
// goes in circles all count as failures. (A request that never finished used to stop the background feed until a restart.)
function get(url, timeoutMs = 6000, hops = 0) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    // Planespotters requires a contact URL or email in the User-Agent: the user's own contact (Settings),
    // else their FlightAware page. Without one, photos fall back to stock model photos.
    const contact = process.env.CONTACT || contactSetting() || (faUser() ? 'https://www.flightaware.com/adsb/stats/user/' + faUser() : '');
    const ua = `KrabbzDevPorchRadar/1.0 (${contact ? '+' + contact : 'home dashboard'})`;
    let req;
    const fail = e => { clearTimeout(limit); reject(e); if (req) req.destroy(); };
    // timeoutMs is how long it may stay silent; this is the limit for the whole answer (30 minutes for the big downloads)
    const limit = setTimeout(() => fail(new Error('timeout')), timeoutMs >= 30000 ? 30 * 60000 : timeoutMs * 3);
    req = lib.get(url, { headers: { 'User-Agent': ua }, timeout: timeoutMs }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume(); clearTimeout(limit);
        if (hops >= 5) return reject(new Error('too many redirects'));
        return resolve(get(new URL(res.headers.location, url).toString(), timeoutMs, hops + 1));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => { clearTimeout(limit); resolve({ status: res.statusCode, body: Buffer.concat(chunks) }); });
      res.on('error', fail);
      res.on('close', () => { if (!res.complete) fail(new Error('connection dropped')); });
    });
    req.on('timeout', () => fail(new Error('timeout')));
    req.on('error', fail);
  });
}
// Saves a file whole or not at all: written beside the old one, then swapped in, so a power cut or crash mid-save can't
// leave half a file. If something holds the old file for a moment (an antivirus scan), it is written directly instead.
function writeSafe(file, text) {
  const tmp = file + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) { fs.writeFileSync(file, text); }
}
let settingsSaved = ''; // what settings.json holds now, so saving the same thing again doesn't touch the disk
function saveSettings() {
  const text = JSON.stringify(settings, null, 1);
  if (text === settingsSaved) return;
  writeSafe(SETTINGS_FILE, text); settingsSaved = text;
}

// Airport-Data.com's public photo API: a real photo of this plane, with its photographer and a link back,
// used when Planespotters has none. By tail number when known (transponder codes get reassigned), else by hex.
async function airportDataPhoto(reg, hex) {
  try {
    const r = await get('https://airport-data.com/api/ac_thumb.json?n=1&' + (reg ? 'r=' + encodeURIComponent(reg) : 'm=' + hex.toUpperCase()));
    if (r.status !== 200) return null;
    const p = (JSON.parse(r.body).data || [])[0];
    return p && String(p.image).startsWith('https://') ? { src: p.image, link: p.link, credit: p.photographer || 'Airport-Data.com', site: 'Airport-Data.com' } : null;
  } catch (e) { return null; }
}

// Up to 5 photos of one plane from Airport-Data.com, for the photo strip on the overhead close-up. Kept an hour.
const photosCache = new Map();
async function morePhotos(reg, hex) {
  const key = reg || hex, hit = photosCache.get(key);
  if (hit && Date.now() - hit.at < 3600e3) return hit.data;
  let data = [];
  try {
    const r = await get('https://airport-data.com/api/ac_thumb.json?n=5&' + (reg ? 'r=' + encodeURIComponent(reg) : 'm=' + hex.toUpperCase()));
    if (r.status === 200) data = (JSON.parse(r.body).data || []).filter(p => String(p.image).startsWith('https://') && String(p.link).startsWith('https://'))
      .map(p => ({ src: p.image, link: p.link, credit: p.photographer || 'Airport-Data.com' }));
  } catch (e) { return hit ? hit.data : []; }
  photosCache.set(key, { at: Date.now(), data });
  if (photosCache.size > 300) photosCache.delete(photosCache.keys().next().value);
  return data;
}
// Tail numbers get reused too (N865PA was a DHL A300 before it was a Cessna 172), so check the photo's
// Planespotters link (".../n865pa-dhl-aviation-airbus-a300b4-203") names the same maker as the live aircraft.
const MAKERS = ['airbus', 'boeing', 'cessna', 'piper', 'embraer', 'bombardier', 'canadair', 'cirrus', 'beech', 'hawker', 'gulfstream',
  'dassault', 'pilatus', 'diamond', 'mooney', 'robinson', 'bell', 'eurocopter', 'de-havilland', 'atr', 'mcdonnell', 'learjet',
  'daher', 'socata', 'honda', 'vans', 'lockheed', 'sikorsky', 'agusta', 'leonardo', 'grumman', 'textron', 'raytheon'];
const MAKER_GROUPS = [['cessna', 'textron'], ['beech', 'hawker', 'raytheon', 'textron'], ['bombardier', 'canadair', 'learjet', 'de-havilland'],
  ['airbus', 'eurocopter'], ['daher', 'socata'], ['agusta', 'leonardo']];
function photoMatches(link, mfr) {
  const want = (mfr || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!want) return true;
  const found = MAKERS.filter(m => (link || '').toLowerCase().includes('-' + m));
  if (!found.length) return true; // the link doesn't say, so we can't tell
  return found.some(m => { const k = m.replace(/-/g, ''); return want.includes(k) || k.includes(want) || MAKER_GROUPS.some(g => g.includes(m) && g.some(x => want.includes(x.replace(/-/g, '')))); });
}

// Stock photo of the aircraft model from Wikipedia (freely licensed), used when there's no photo of the actual plane.
// 1. By ICAO type code (GL7T, C25B, B738...): Wikipedia's "List of aircraft type designators" names the exact
//    article for each code, so that's tried first. The list is fetched once and cached for a week.
// 2. Otherwise a search: "maker model" (hyphens dropped: "Cirrus SF50 Vision"), the base model ("Piper PA28"
//    for "PA-28-140/150/160/180"), then "model aircraft". A page counts only if its title names the model number,
//    since the top hit is often the maker's page with no picture, or something unrelated.
const TYPES_CACHE = path.join(APP_DIR, 'aircraft-types-cache.json');
let typeIndex = null, typeIndexLoading = null;
function loadTypeIndex() {
  if (typeIndex) return Promise.resolve(typeIndex);
  if (typeIndexLoading) return typeIndexLoading;
  return typeIndexLoading = (async () => {
    try {
      const c = JSON.parse(fs.readFileSync(TYPES_CACHE, 'utf8'));
      if (Date.now() - c.at < 7 * 86400000) return (typeIndex = c.types);
    } catch (e) {}
    try {
      const r = await get('https://en.wikipedia.org/w/index.php?title=List_of_aircraft_type_designators&action=raw', 15000);
      if (r.status !== 200) throw new Error('HTTP ' + r.status);
      const types = {};
      // rows look like: | GL7T || CCX || [[Bombardier Global 7500|Bombardier Global 7500 / Global 8000]]
      for (const m of r.body.toString().matchAll(/^\|\s*([A-Z0-9]{2,4})\s*\|\|[^\n]*?\[\[([^\]|#]+)/gm)) types[m[1]] = types[m[1]] || m[2].trim();
      fs.writeFileSync(TYPES_CACHE, JSON.stringify({ at: Date.now(), types }));
      return (typeIndex = types);
    } catch (e) { return {}; } // try again next time
    finally { typeIndexLoading = null; }
  })();
}

const wikiPhoto = p => p?.thumbnail?.source ? { src: p.thumbnail.source, link: p.fullurl, credit: 'Wikipedia', stock: true, title: p.title } : null;
const stockCache = new Map();
async function stockPhoto(model, mfr = '', type = '') {
  const key = [mfr, model, type].join('|');
  if (stockCache.has(key)) return stockCache.get(key);
  let out = null, failed = false;
  const WIKI = 'https://en.wikipedia.org/w/api.php?action=query&format=json&redirects=1&prop=pageimages|info&inprop=url&piprop=thumbnail&pithumbsize=480';

  const TYPE_ALIAS = { S22T: 'Cirrus SR22' }; // type codes the Wikipedia list doesn't match to a photo
  const article = type && (TYPE_ALIAS[type.toUpperCase()] || (await loadTypeIndex())[type.toUpperCase()]);
  if (article) {
    try {
      const r = await get(WIKI + '&titles=' + encodeURIComponent(article));
      out = wikiPhoto(Object.values(JSON.parse(r.body).query?.pages || {})[0]);
    } catch (e) { failed = true; }
  }

  if (!out && model) {
    const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    // model numbers to look for in a title: "PA-28-140/150/160/180" gives pa28140 and its base model pa28
    const tokens = [...new Set(model.split(/\s+/).flatMap(w => {
      const first = w.split('/')[0], parts = first.split('-');
      return [norm(first), parts.length > 2 ? norm(parts.slice(0, 2).join('-')) : ''];
    }).filter(t => /\d/.test(t) && t.length >= 2))];
    // Articles cover a whole family, so "172S" and "M20E" are under "Cessna 172" and "Mooney M20": without the last letter a
    // title counts too, when it also names the maker
    const family = tokens.map(t => (t.match(/^(.*\d\d)[a-z]{1,2}$/) || [])[1]).filter(Boolean), makerWord = norm((mfr || '').split(/\s+/)[0]);
    const inFamily = title => makerWord && norm(title).includes(makerWord) && family.some(t => norm(title).includes(t));
    const plain = model.replace(/(\w)-(\w)/g, '$1$2');
    const maker = mfr && !norm(model).startsWith(norm(mfr)) ? mfr + ' ' : '';
    const base = (model.split(/\s+/)[0].split('/')[0].match(/^[A-Za-z]+-?\d+/) || [''])[0];
    const queries = [...new Set([maker + plain, base && base !== model ? maker + base : '', model + ' aircraft'].filter(Boolean))];
    let fallback = null;
    for (const q of queries) {
      try {
        const r = await get(WIKI + '&generator=search&gsrlimit=5&gsrsearch=' + encodeURIComponent(q));
        const pages = Object.values(JSON.parse(r.body).query?.pages || {})
          .filter(p => !/^List of/i.test(p.title)).sort((a, b) => a.index - b.index);
        const pics = pages.filter(p => p.thumbnail?.source);
        const hit = pics.find(p => tokens.some(t => norm(p.title).includes(t))) || pics.find(p => inFamily(p.title));
        if (hit) { out = wikiPhoto(hit); break; }
        if (!fallback && pages[0]?.thumbnail?.source) fallback = wikiPhoto(pages[0]);
      } catch (e) { failed = true; }
    }
    out = out || (tokens.length ? null : fallback); // with a model number, a picture of something else is worse than none
  }
  if (out || !failed) stockCache.set(key, out); // a network hiccup shouldn't stick as "no photo"
  return out;
}

// Military serials like "6064" have no letters and are reused by other countries, so a photo search by that number can
// return another air force's plane. For those, search by the plane's own transponder code (hex) instead.
const photoReg = reg => /[A-Za-z]/.test(reg || '') ? reg : '';
// Who flies each 3-letter callsign code (SFY -> Skyborne Airline Academy): tar1090's operator list, the one ADS-B Exchange
// shows as "Airline". Fresher than adsbdb for flight schools and charter firms. Loaded once, refreshed daily.
let opsDb = {}, opsAt = 0;
function loadOps() {
  if (Date.now() - opsAt < 864e5) return; opsAt = Date.now();
  get('https://raw.githubusercontent.com/wiedehopf/tar1090-db/master/db/operators.js', 30000).then(r => {
    if (r.status === 200) opsDb = JSON.parse(require('zlib').gunzipSync(r.body));
  }).catch(() => { opsAt = 0; });
}
setTimeout(loadOps, 2000); setInterval(loadOps, 3600e3).unref(); // after startup: get() reads settings that aren't loaded yet
const operatorOf = cs => /^[A-Z]{3}\d/.test(cs || '') ? opsDb[cs.slice(0, 3)]?.n || null : null;
async function lookup(hex, cs, reg, mfr = '', model = '', type = '') {
  reg = photoReg(reg) || ''; // used only to find photos; the reg shown on the card comes from the feed
  const key = [hex, cs, reg, mfr, model, type].join('|');
  if (lookupCache.has(key)) return lookupCache.get(key);
  const out = { photo: null, info: null, flight: null };
  // Airline + route by callsign; skip private tail-number callsigns, which never have one.
  const hasRoute = cs && /^[A-Z]{3}[0-9]/.test(cs);
  const [ps, db, route, vrs] = await Promise.allSettled([
    // by tail number when known: transponder codes get reassigned, so a hex lookup can return another plane's photo
    get(reg ? 'https://api.planespotters.net/pub/photos/reg/' + encodeURIComponent(reg) : 'https://api.planespotters.net/pub/photos/hex/' + hex),
    get('https://api.adsbdb.com/v0/aircraft/' + hex),
    hasRoute ? get('https://api.adsbdb.com/v0/callsign/' + encodeURIComponent(cs)) : Promise.reject(),
    // adsb.lol standing data (same source tar1090 uses) - fresher routes than adsbdb
    hasRoute ? get(`https://vrs-standing-data.adsb.lol/routes/${cs.slice(0, 2)}/${cs}.json`) : Promise.reject(),
  ]);
  const port = (city, code, lat, lon, icao) => ({ label: `${city} (${code})`, pos: [lat, lon], icao: icao || null });
  try {
    const f = JSON.parse(route.value.body).response?.flightroute;
    if (f) out.flight = {
      airline: operatorOf(cs) || f.airline?.name || null,
      airports: [f.origin, f.destination].filter(Boolean).map(p => port(p.municipality, p.iata_code || p.icao_code, p.latitude, p.longitude, p.icao_code)),
    };
  } catch (e) {}
  if (!out.flight?.airline && operatorOf(cs)) out.flight = { ...out.flight, airline: operatorOf(cs) };
  try {
    const v = JSON.parse(vrs.value.body);
    if (v._airports?.length >= 2) {
      out.flight = out.flight || { airline: null };
      out.flight.airports = v._airports.map(p => port(p.location || p.name, p.iata || p.icao, p.lat, p.lon, p.icao));
    }
  } catch (e) {}
  try {
    // every matching photo of this plane (the Flight Wall flips through them); the first is the one everything else uses
    const all = (JSON.parse(ps.value.body).photos || []).filter(x => photoMatches(x.link, mfr))
      .map(p => ({ src: p.thumbnail_large?.src || p.thumbnail?.src, link: p.link, credit: p.photographer })).filter(p => p.src).slice(0, 6);
    if (all.length) { out.photo = all[0]; out.photos = all; }
  } catch (e) {}
  if (!out.photo) out.photo = await airportDataPhoto(reg, hex); // second choice: Airport-Data.com's photo API
  // Airport-Data.com sometimes lists a photo but refuses the picture itself, so the page also gets a model photo to fall back on
  if (out.photo?.site === 'Airport-Data.com' && (model || type)) out.stock = await stockPhoto(model, mfr, type);
  if (!out.photo && (model || type)) out.photo = await stockPhoto(model, mfr, type);
  try {
    const a = JSON.parse(db.value.body).response?.aircraft;
    if (a) {
      out.info = { type: a.type, manufacturer: a.manufacturer, icao_type: a.icao_type, reg: a.registration, owner: a.registered_owner, country: a.registered_owner_country_name };
      // adsbdb's photo links point at a host that refuses third-party use, so photos come from Planespotters only
    }
  } catch (e) {}
  const settled = out.photo && (out.stock || out.photo.site !== 'Airport-Data.com');
  if (settled || !(model || type)) lookupCache.set(key, out); // no photo yet: try again next time (stockPhoto caches real misses)
  return out;
}

// Airports from OurAirports (public domain). Downloaded once, then cached next to this file.
const AIRPORTS_CACHE = path.join(APP_DIR, 'airports-cache.json');
let airports = null;
function parseCsvLine(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
async function loadAirports() {
  if (airports) return airports;
  if (fs.existsSync(AIRPORTS_CACHE)) return (airports = JSON.parse(fs.readFileSync(AIRPORTS_CACHE, 'utf8')));
  const r = await get('https://davidmegginson.github.io/ourairports-data/airports.csv', 60000);
  if (r.status !== 200) throw new Error('Airport list download failed');
  const lines = r.body.toString('utf8').split('\n');
  const h = parseCsvLine(lines[0]), col = n => h.indexOf(n);
  const want = new Set(['large_airport', 'medium_airport', 'small_airport', 'heliport', 'seaplane_base']);
  airports = [];
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const f = parseCsvLine(line);
    if (!want.has(f[col('type')])) continue;
    airports.push([f[col('type')], f[col('ident')], f[col('iata_code')], f[col('name')], +f[col('latitude_deg')], +f[col('longitude_deg')], +f[col('elevation_ft')] || 0, f[col('municipality')]]);
  }
  fs.writeFileSync(AIRPORTS_CACHE, JSON.stringify(airports));
  return airports;
}
function airportsNear(lat, lon, mi) {
  const dLat = mi / 69, dLon = mi / (69 * Math.cos(lat * Math.PI / 180));
  return airports
    .filter(a => Math.abs(a[4] - lat) < dLat && Math.abs(a[5] - lon) < dLon)
    .map(([type, ident, iata, name, la, lo, elev, city]) => ({ type, ident, iata, name, lat: la, lon: lo, elev, city }));
}

// Everything known about one airport, heliport or seaplane base, for the panel shown when it's clicked on the map:
// runways or helipads, radio frequencies, region and links from OurAirports (downloaded once, refreshed monthly),
// a Wikipedia summary when OurAirports links one, and the latest weather report from aviationweather.gov (NOAA).
const AIRPORT_DETAILS_CACHE = path.join(APP_DIR, 'airport-details-cache.json');
let airportDetails = null; // Promise of { ident: {...} }
function loadAirportDetails() {
  if (!airportDetails) airportDetails = (async () => {
    try {
      const c = JSON.parse(fs.readFileSync(AIRPORT_DETAILS_CACHE, 'utf8'));
      if (c.v === 2 && Date.now() - c.at < 30 * 86400e3) return c.byIdent; // v2 added runway ends
    } catch (e) {}
    const csv = async name => {
      const r = await get('https://davidmegginson.github.io/ourairports-data/' + name, 90000);
      if (r.status !== 200) throw new Error(name + ' download failed');
      const lines = r.body.toString('utf8').split('\n').filter(Boolean), h = parseCsvLine(lines[0]);
      return lines.slice(1).map(l => { const f = parseCsvLine(l), o = {}; h.forEach((k, i) => o[k] = f[i]); return o; });
    };
    const [apts, rwys, freqs, regions, countries] = await Promise.all(
      ['airports.csv', 'runways.csv', 'airport-frequencies.csv', 'regions.csv', 'countries.csv'].map(csv));
    const regionName = Object.fromEntries(regions.map(r => [r.code, r.name]));
    const countryName = Object.fromEntries(countries.map(c => [c.code, c.name]));
    const want = new Set(['large_airport', 'medium_airport', 'small_airport', 'heliport', 'seaplane_base']);
    const byIdent = {};
    for (const a of apts) {
      if (!want.has(a.type)) continue;
      byIdent[a.ident] = { region: regionName[a.iso_region] || '', country: countryName[a.iso_country] || a.iso_country, cc: a.iso_country,
        scheduled: a.scheduled_service === 'yes', icao: a.icao_code || '', gps: a.gps_code || '', local: a.local_code || '',
        web: a.home_link || '', wiki: a.wikipedia_link || '', keywords: a.keywords || '', runways: [], freqs: [] };
    }
    for (const r of rwys) {
      const d = byIdent[r.airport_ident];
      if (d) d.runways.push({ name: [r.le_ident, r.he_ident].filter(Boolean).join('/'), len: +r.length_ft || 0, width: +r.width_ft || 0,
        surface: r.surface || '', lit: r.lighted === '1', closed: r.closed === '1', heading: r.le_heading_degT ? Math.round(+r.le_heading_degT) : null,
        ends: r.le_latitude_deg && r.he_latitude_deg ? [+(+r.le_latitude_deg).toFixed(5), +(+r.le_longitude_deg).toFixed(5), +(+r.he_latitude_deg).toFixed(5), +(+r.he_longitude_deg).toFixed(5)] : null });
    }
    for (const f of freqs) {
      const d = byIdent[f.airport_ident];
      if (d) d.freqs.push({ type: f.type || '', desc: f.description || '', mhz: f.frequency_mhz || '' });
    }
    fs.writeFileSync(AIRPORT_DETAILS_CACHE, JSON.stringify({ v: 2, at: Date.now(), byIdent }));
    return byIdent;
  })().catch(e => { airportDetails = null; throw e; });
  return airportDetails;
}

// The forecast (TAF) for a weather station, as the raw text pilots read; only larger airports have one. Kept 30 minutes.
const tafCache = new Map();
async function tafFor(id) {
  const hit = tafCache.get(id);
  if (hit && Date.now() - hit.at < 30 * 60e3) return hit.data;
  let data = '';
  try {
    const r = await get('https://aviationweather.gov/api/data/taf?format=json&ids=' + encodeURIComponent(id), 8000);
    data = r.status === 200 && r.body.length ? String((JSON.parse(r.body)[0] || {}).rawTAF || '') : '';
  } catch (e) { return hit ? hit.data : ''; }
  tafCache.set(id, { at: Date.now(), data });
  if (tafCache.size > 200) tafCache.delete(tafCache.keys().next().value);
  return data;
}
const metarCache = new Map(); // ident -> { at, data }
async function metarFor(codes, lat, lon) {
  const key = codes.join(',') || `${lat},${lon}`, hit = metarCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60e3) return hit.data;
  const fetchJson = async q => {
    const r = await get('https://aviationweather.gov/api/data/metar?format=json&' + q, 8000);
    return r.status === 200 && r.body.length ? JSON.parse(r.body) : [];
  };
  let list = [];
  try {
    if (codes.length) list = await fetchJson('ids=' + codes.map(encodeURIComponent).join(','));
    // no weather station of its own (most heliports): the closest one within about 25 miles
    if (!list.length) list = await fetchJson(`bbox=${(lat - .4).toFixed(2)},${(lon - .45).toFixed(2)},${(lat + .4).toFixed(2)},${(lon + .45).toFixed(2)}`);
  } catch (e) { return null; }
  const dist = m => Math.hypot(m.lat - lat, (m.lon - lon) * Math.cos(lat * Math.PI / 180)) * 69;
  const m = list.filter(m => m.lat != null).sort((a, b) => dist(a) - dist(b))[0];
  const data = m ? { station: m.icaoId, stationName: m.name || '', miAway: +dist(m).toFixed(1), time: m.obsTime ? m.obsTime * 1000 : null,
    tempC: m.temp, dewC: m.dewp, wdir: m.wdir, wspd: m.wspd, wgst: m.wgst, visib: m.visib, altimHpa: m.altim,
    clouds: m.clouds || [], cat: m.fltCat || '', raw: m.rawOb || '' } : null;
  metarCache.set(key, { at: Date.now(), data });
  return data;
}

// Every weather report (METAR) in an area, for the coloured flying-conditions dots on the map. Asked for in
// blocks of whole degrees so nearby views share them, and kept 5 minutes (reports come out about once an hour).
const metarAreaCache = new Map(); // "s,w,n,e" -> { at, data }
async function metarsIn(s, w, n, e) {
  const key = [s, w, n, e].join(','), hit = metarAreaCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60e3) return hit.data;
  const r = await get(`https://aviationweather.gov/api/data/metar?format=json&bbox=${s},${w},${n},${e}`, 10000);
  if (r.status !== 200) return hit ? hit.data : [];
  const data = (r.body.length ? JSON.parse(r.body) : []).filter(m => m.lat != null).map(m => ({
    id: m.icaoId, name: m.name || '', lat: m.lat, lon: m.lon, cat: m.fltCat || '', time: m.obsTime ? m.obsTime * 1000 : null,
    tempC: m.temp, dewC: m.dewp, wdir: m.wdir, wspd: m.wspd, wgst: m.wgst, visib: m.visib, altimHpa: m.altim, clouds: m.clouds || [], raw: m.rawOb || '' }));
  metarAreaCache.set(key, { at: Date.now(), data });
  if (metarAreaCache.size > 30) metarAreaCache.delete(metarAreaCache.keys().next().value);
  return data;
}

// Temporary flight restrictions (TFRs: VIP visits, stadiums, fires, space launches...) from the FAA, for the
// red areas on the map. The whole US list is small, so it's fetched at most every 10 minutes and shared.
let tfrCache = null;
async function tfrs() {
  if (tfrCache && Date.now() - tfrCache.at < 10 * 60e3) return tfrCache.data;
  const r = await get('https://tfr.faa.gov/geoserver/TFR/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=TFR:V_TFR_LOC'
    + '&maxFeatures=1000&outputFormat=application/json&srsname=EPSG:4326', 20000);
  if (r.status !== 200) { if (tfrCache) return tfrCache.data; throw new Error('FAA TFR list unavailable (HTTP ' + r.status + ')'); }
  const round = c => Array.isArray(c[0]) ? c.map(round) : [+c[0].toFixed(4), +c[1].toFixed(4)];
  const data = (JSON.parse(r.body).features || []).filter(f => f.geometry && /Polygon/.test(f.geometry.type)).map(f => {
    const p = f.properties || {}, key = String(p.NOTAM_KEY || ''), m = key.match(/^(\d+)\/(\d+)/);
    return { id: key.split('-')[0], title: p.TITLE || '', type: p.LEGAL || '', state: p.STATE || '', center: p.CNS_LOCATION_ID || '', modified: p.LAST_MODIFICATION_DATETIME || '',
      link: m ? `https://tfr.faa.gov/tfr3/?page=detail_${m[1]}_${m[2]}` : 'https://tfr.faa.gov/',
      geometry: { type: f.geometry.type, coordinates: round(f.geometry.coordinates) } };
  });
  tfrCache = { at: Date.now(), data };
  return data;
}

// The air traffic control center (ARTCC) over a spot, with its low and high altitude layers, from the FAA's airspace
// boundaries (public). Remembered for an hour per tenth of a degree.
const artccCache = new Map();
// FlightAware AeroAPI (the user's own key, from Settings): the flight plan's real from/to and times.
// It bills per request, so a flight is asked about at most once every 10 minutes.
const aeroCache = new Map();
// A monthly cap on AeroAPI requests, so the app can't run up a bill. The default fits the free personal allowance
// (US$5 a month at US$0.005 a request). shortcut: FlightAware's prices can change; the cap is editable in Settings.
const AERO_CAP_DEFAULT = 1000;
const aeroCap = () => Number.isFinite(settings.aeroCap) ? settings.aeroCap : AERO_CAP_DEFAULT;
function aeroUsage() {
  const m = new Date().toISOString().slice(0, 7);
  if (settings.aeroUsage?.m !== m) settings.aeroUsage = { m, n: 0 };
  return settings.aeroUsage;
}
async function aeroFlight(ident) {
  const hit = aeroCache.get(ident);
  if (hit && Date.now() - hit.at < 600e3) return hit.v;
  const use = aeroUsage();
  if (use.n >= aeroCap()) return { error: 'limit', limit: true };
  const r = await fetch('https://aeroapi.flightaware.com/aeroapi/flights/' + encodeURIComponent(ident) + '?max_pages=1', { headers: { 'x-apikey': settings.aeroKey }, signal: AbortSignal.timeout(10000) });
  if (r.status === 401 || r.status === 403) return { error: 'FlightAware did not accept the key' };
  if (!r.ok) return { error: 'FlightAware answered ' + r.status };
  use.n++; // only answered requests are billed, so only they count toward the monthly limit
  saveSettings();
  const list = (await r.json()).flights || [];
  const f = list.find(x => x.actual_off && !x.actual_on) || list.find(x => !x.actual_on && !x.cancelled) || list[0];
  let v = { none: true };
  if (f) {
    await loadAirports();
    const end = p => {
      if (!p) return null;
      const a = airports.find(x => x[1] === p.code_icao || x[1] === p.code);
      return { label: (p.city ? p.city + ' ' : '') + '(' + (p.code_iata || p.code_icao || p.code) + ')', pos: a ? [a[4], a[5]] : null, icao: p.code_icao || p.code || null };
    };
    v = { from: end(f.origin), to: end(f.destination), status: f.status, type: f.aircraft_type, reg: f.registration, progress: f.progress_percent,
      out: f.actual_out || f.estimated_out || f.scheduled_out, in: f.actual_in || f.estimated_in || f.scheduled_in,
      outKind: f.actual_out ? 'Departed' : f.estimated_out ? 'Estimated departure' : 'Scheduled departure',
      inKind: f.actual_in ? 'Arrived' : f.estimated_in ? 'Estimated arrival' : 'Scheduled arrival' };
  }
  aeroCache.set(ident, { at: Date.now(), v });
  return v;
}
async function artccAt(lat, lon) {
  const key = lat.toFixed(1) + ',' + lon.toFixed(1), hit = artccCache.get(key);
  if (hit && Date.now() - hit.at < 3600e3) return hit.list;
  const r = await get('https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/arcgis/rest/services/Boundary_Airspace/FeatureServer/0/query?where='
    + encodeURIComponent("TYPE_CODE='ARTCC'") + `&geometry=${lon},${lat}&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects`
    + '&outFields=IDENT,NAME,LOCAL_TYPE&returnGeometry=false&f=json', 10000);
  if (r.status !== 200) return hit ? hit.list : [];
  const list = (JSON.parse(r.body).features || []).map(f => ({ ident: f.attributes.IDENT, name: f.attributes.NAME, level: /_H$/.test(f.attributes.LOCAL_TYPE || '') ? 'H' : 'L' }));
  artccCache.set(key, { at: Date.now(), list });
  if (artccCache.size > 500) artccCache.delete(artccCache.keys().next().value);
  return list;
}

// ---------- Airspace outlines: the FAA's Special Use Airspace and ARTCC (air route traffic control center) boundaries ----------
// One download from the FAA's open data service, simplified and kept in airspace-cache.json for a week. The FAA's service is
// shared by everyone and limits requests per minute, so the page asks us, never the FAA, and a busy answer just waits a minute.
const AIRSPACE_FILE = path.join(APP_DIR, 'airspace-cache.json'), FAA_GIS = 'https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/arcgis/rest/services/';
let airspaceData = null, airspaceBuilding = false;
try { airspaceData = JSON.parse(fs.readFileSync(AIRSPACE_FILE, 'utf8')); } catch (e) {}
async function faaFeatures(service, where, fields) {
  const q = new URLSearchParams({ where, outFields: fields, outSR: '4326', maxAllowableOffset: '0.01', geometryPrecision: '3', resultRecordCount: '2000', f: 'geojson' });
  for (let tries = 0; tries < 4; tries++) {
    const r = await get(FAA_GIS + service + '/FeatureServer/0/query?' + q, 60000);
    let j = null; try { j = JSON.parse(r.body); } catch (e) {}
    if (j && Array.isArray(j.features)) return j.features;
    if (r.status === 429 || j?.error?.code === 429) { await new Promise(ok => setTimeout(ok, 62000)); continue; } // too many requests this minute
    throw new Error('FAA airspace data unavailable (HTTP ' + r.status + ')');
  }
  throw new Error('FAA airspace data is busy');
}
async function buildAirspace() {
  if (airspaceBuilding) return;
  airspaceBuilding = true;
  try {
    const sua = await faaFeatures('Special_Use_Airspace', '1=1', 'NAME,TYPE_CODE,UPPER_VAL,UPPER_UOM,LOWER_VAL,LOWER_UOM,TIMESOFUSE');
    const artcc = await faaFeatures('Boundary_Airspace', "TYPE_CODE='ARTCC' AND LOCAL_TYPE='ARTCC_H'", 'IDENT,NAME');
    if (sua.length && artcc.length) {
      airspaceData = { built: Date.now(), sua: { type: 'FeatureCollection', features: sua }, artcc: { type: 'FeatureCollection', features: artcc } };
      fs.writeFileSync(AIRSPACE_FILE + '.tmp', JSON.stringify(airspaceData)); fs.renameSync(AIRSPACE_FILE + '.tmp', AIRSPACE_FILE);
    }
  } catch (e) { console.log('Airspace outlines: ' + e.message); }
  airspaceBuilding = false;
}
function airspace() { // the page's answer; starts a download when there is none, or when it is over a week old
  if (!airspaceData || Date.now() - airspaceData.built > 7 * 864e5) buildAirspace();
  return airspaceData || { building: true };
}

const airportWikiCache = new Map();
async function airportWiki(link) {
  const m = String(link).match(/^https?:\/\/([a-z-]+)\.wikipedia\.org\/wiki\/([^?#]+)/);
  if (!m) return null;
  if (airportWikiCache.has(link)) return airportWikiCache.get(link);
  let out = null;
  try {
    const r = await get(`https://${m[1]}.wikipedia.org/api/rest_v1/page/summary/${m[2]}`);
    if (r.status !== 200) return null; // retried next time
    const p = JSON.parse(r.body);
    out = { title: p.title, extract: (p.extract || '').slice(0, 700), thumb: p.thumbnail?.source || null, url: p.content_urls?.desktop?.page || link };
  } catch (e) { return null; }
  airportWikiCache.set(link, out);
  return out;
}

async function airportInfo(ident) {
  await loadAirports();
  const row = airports.find(a => a[1] === ident);
  if (!row) return null;
  const [type, , iata, name, lat, lon, elev, city] = row;
  const d = (await loadAirportDetails().catch(() => ({})))[ident] || { runways: [], freqs: [] };
  const [weather, wiki] = await Promise.all([
    metarFor([...new Set([d.icao, d.gps, /^[A-Z]{4}$/.test(ident) ? ident : ''].filter(Boolean))], lat, lon),
    d.wiki ? airportWiki(d.wiki) : null,
  ]);
  const taf = weather && /^[A-Z]{4}$/.test(weather.station || '') ? await tafFor(weather.station) : '';
  return { ident, type, iata, name, lat, lon, elev, city, ...d, weather, taf, wikiInfo: wiki };
}

// ---------- aircraft data: adsb.fi public feed ----------
// adsb.fi open data: free for personal, non-commercial use, 1 request/sec max, attribution required.
const PUBLIC_NAME = 'adsb.fi', PUBLIC_LINK = 'https://adsb.fi';
const PUBLIC_RADIUS_NM = 55; // a bit more than the biggest Tracker Radius (50 nm), so the whole circle is filled
let lastPublic = null;
// adsb.fi allows one request a second. Everything that asks it (home feed, exploring, favourites, the plane
// finder) queues here, so requests are always at least 1.1 s apart.
let adsbfiNext = 0;
function adsbfiGet(apiPath, timeoutMs = 8000) {
  const at = Math.max(Date.now(), adsbfiNext);
  adsbfiNext = at + 1100;
  return new Promise(r => setTimeout(r, at - Date.now())).then(() => get('https://opendata.adsb.fi/api/v2/' + apiPath, timeoutMs));
}
// Backup feed: OpenSky (optional, the user's own API client). Used only when adsb.fi fails. A map search of the Tracker
// Radius costs 1 credit, and a standard account has 4,000 a day, so at most one call every 30 s (~2,900 a day).
const openskyKeySet = () => !!(settings.openskyId && settings.openskySecret);
const OS_TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
let osToken = null, osLast = null, osBlockedUntil = 0;
async function openskyAircraft(c) {
  if (osLast && Date.now() - osLast.at < 30000) return osLast.json;
  if (Date.now() < osBlockedUntil) throw new Error('daily credits used up, waiting');
  if (!osToken || osToken.exp < Date.now() + 60000) {
    const r = await fetch(OS_TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: settings.openskyId, client_secret: settings.openskySecret }) });
    if (!r.ok) throw new Error(`sign-in failed (HTTP ${r.status}); check the client ID and secret`);
    const t = await r.json();
    osToken = { value: t.access_token, exp: Date.now() + (t.expires_in || 1800) * 1000 };
  }
  const dLat = PUBLIC_RADIUS_NM / 60, dLon = dLat / Math.max(0.2, Math.cos(c[0] * Math.PI / 180));
  const q = new URLSearchParams({ lamin: c[0] - dLat, lamax: c[0] + dLat, lomin: c[1] - dLon, lomax: c[1] + dLon });
  const r = await fetch('https://opensky-network.org/api/states/all?' + q, { headers: { authorization: 'Bearer ' + osToken.value }, signal: AbortSignal.timeout(10000) });
  if (r.status === 401) { osToken = null; throw new Error('token expired, retrying'); }
  if (r.status === 429) { osBlockedUntil = Date.now() + (Number(r.headers.get('x-rate-limit-retry-after-seconds')) || 3600) * 1000; throw new Error('daily credits used up'); }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json(), now = Date.now();
  // state vector -> the same fields adsb.fi uses (metres -> feet, m/s -> knots / feet per minute)
  const aircraft = (j.states || []).filter(v => v[5] != null && v[6] != null).map(v => ({
    hex: v[0], flight: (v[1] || '').trim(), lat: v[6], lon: v[5],
    alt_baro: v[8] ? 'ground' : v[7] != null ? Math.round(v[7] * 3.28084) : null,
    alt_geom: v[13] != null ? Math.round(v[13] * 3.28084) : undefined,
    gs: v[9] != null ? +(v[9] * 1.94384).toFixed(1) : undefined, track: v[10] ?? undefined,
    baro_rate: v[11] != null ? Math.round(v[11] * 196.85) : undefined, squawk: v[14] || undefined,
    seen_pos: v[3] ? Math.max(0, Math.round(now / 1000 - v[3])) : 0 }));
  const json = { now: j.time ? j.time * 1000 : now, aircraft, attribution: { name: 'OpenSky Network', link: 'https://opensky-network.org' } };
  osLast = { at: now, json };
  return json;
}
const planesIn = list => (Array.isArray(list) ? list : []).filter(a => a && typeof a.hex === 'string'); // one broken entry must not stop the rest
const FEED_MS = 2000; // how often the home feed asks adsb.fi for new positions

// ---------- your own receiver (PiAware, dump1090, readsb, tar1090) on the home network: optional, Settings > Feeder ----------
// Read every second; its positions win over the internet's when it hears a plane, and the internet still fills in tail
// numbers, types and planes the antenna can't hear. Only addresses on the home network are accepted, so this can't be
// pointed at other websites.
const isLanIp = h => /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i.test(h);
// A name counts as home network when it points only at home-network addresses (adsb.im's "adsb1-6.l.adsb.im" is a public
// name for a 10.x address, so the name alone can't tell).
async function isLanHost(h) {
  if (isLanIp(h)) return true;
  try { const all = await require('dns').promises.lookup(h, { all: true }); return all.length > 0 && all.every(x => isLanIp(x.address)); } catch (e) { return false; }
}
async function localRxBase(s) {
  s = String(s || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  try { const u = new URL(s); return await isLanHost(u.hostname) ? u.href.replace(/\/+$/, '') : null; } catch (e) { return null; }
}
const RX_PATHS = ['/skyaware/data/aircraft.json', '/tar1090/data/aircraft.json', '/map/data/aircraft.json', '/data/aircraft.json', '/dump1090-fa/data/aircraft.json', '/dump1090/data/aircraft.json'];
let rxUrl = null, rxStatus = { ok: false }; // rxUrl: the address that answered last time
let rxFound = null, rxMisses = 0; // a receiver found on its own (Settings left empty), and how many reads in a row it has missed
const rxTries = base => /\.json$/i.test(base) ? [base]
  : [...RX_PATHS.map(p => base + p), ...(new URL(base).port ? [] : [base.replace(/^(https?:\/\/[^/]+).*$/, '$1:8080/data/aircraft.json')])];
// With no address in Settings, look for a receiver under the names the common feeder images use, at start and every
// 10 minutes. If none answers, the internet feeds carry on as before.
const RX_GUESS = ['adsb-feeder.local', 'piaware.local', 'ultrafeeder.local', 'readsb.local', 'raspberrypi.local', 'localhost:8080'];
async function findReceiver() {
  if (settings.localRx || settings.localRxAuto === false || rxFound) return;
  // all names at once (a name that doesn't exist takes ~5 s to fail); the first in the list that answers wins
  const hits = await Promise.all(RX_GUESS.map(async h => {
    const base = 'http://' + h;
    if (!await isLanHost(new URL(base).hostname)) return null; // the name doesn't exist on this network
    const ok = await Promise.all(rxTries(base).map(async u => {
      try { const r = await get(u, 1500); return r.status === 200 && Array.isArray(JSON.parse(r.body).aircraft) ? u : null; } catch (e) { return null; }
    }));
    const u = ok.find(Boolean);
    return u ? { base, u } : null;
  }));
  const hit = hits.find(Boolean);
  if (hit && !settings.localRx && !rxFound) { rxFound = hit.base; rxUrl = hit.u; rxMisses = 0; console.log('Found a receiver at ' + hit.u); }
}
setTimeout(findReceiver, 3000); setInterval(findReceiver, 10 * 60000);

// ---------- ACARS Hub: the text messages planes send (ACARS, VDL2, HFDL), from the user's own ACARS Hub at home ----------
// ACARS Hub has no web API for messages: it pushes them over Socket.IO (namespace /main), and sends its last 250 on
// connect. Node's WebSocket speaks the few Engine.IO frames needed: 0 open, 2 ping / 3 pong, 40/main, join,
// 42/main,[event, data]. Only listens; never sends anything that changes the hub. With no address in Settings it tries
// the receiver's own machine on port 8090 (ACARS Hub's usual port).
const acarsBy = new Map(); // 'H:hex' / 'T:tail' / 'F:flight' -> messages, oldest first
let acarsWs = null, acarsTimer = null, acarsFails = 0, acarsStatus = { ok: false, url: '' };
const ACARS_KEEP_MS = 6 * 3600e3;
async function acarsBase() {
  if (settings.acarsHub) return localRxBase(settings.acarsHub);
  const rx = settings.localRx || rxFound;
  if (!rx || settings.acarsAuto === false) return '';
  try { return localRxBase(new URL(rx).hostname + ':8090'); } catch (e) { return ''; }
}
function acarsAdd(m) {
  const text = String(m?.text || '').trim();
  if (!m || !text) return; // most messages are data-only with no readable text
  const msg = { t: Math.round((+m.timestamp || Date.now() / 1000) * 1000), type: m.message_type || '', label: m.label || '', text: text.slice(0, 2000),
    freq: m.freq || '', flight: String(m.flight || '').trim(), tail: String(m.tail || '').replace(/^\./, '').trim(), from: m.depa || '', to: m.dsta || '' };
  if (Date.now() - msg.t > ACARS_KEEP_MS) return;
  acarsStatus.count = (acarsStatus.count || 0) + 1; acarsStatus.last = Date.now();
  const keys = [m.icao_hex && 'H:' + String(m.icao_hex).toLowerCase(), msg.tail && 'T:' + msg.tail.toUpperCase(), msg.flight && 'F:' + msg.flight.toUpperCase()].filter(Boolean);
  for (const k of keys) {
    const list = acarsBy.get(k) || [];
    if (list.some(x => x.t === msg.t && x.text === msg.text)) continue; // the connect batch repeats what we already have
    list.push(msg); if (list.length > 30) list.shift();
    acarsBy.set(k, list);
  }
  if (acarsBy.size > 5000) for (const [k, list] of acarsBy) if (Date.now() - list[list.length - 1].t > ACARS_KEEP_MS) acarsBy.delete(k);
}
function acarsFor(hex, tail, flight) {
  const all = [hex && 'H:' + hex.toLowerCase(), tail && 'T:' + tail.toUpperCase(), flight && 'F:' + flight.toUpperCase()].filter(Boolean).flatMap(k => acarsBy.get(k) || []);
  const seen = new Set();
  return all.filter(m => Date.now() - m.t < ACARS_KEEP_MS && !seen.has(m.t + m.text) && seen.add(m.t + m.text)).sort((a, b) => b.t - a.t).slice(0, 20);
}
async function acarsConnect() {
  clearTimeout(acarsTimer);
  if (acarsWs) { const old = acarsWs; acarsWs = null; try { old.close(); } catch (e) {} }
  const base = typeof WebSocket === 'function' ? await acarsBase() : '';
  if (!base) { acarsStatus = { ok: false, url: '' }; acarsTimer = setTimeout(acarsConnect, 60000); return; }
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/socket.io/?EIO=4&transport=websocket');
  acarsWs = ws; acarsStatus = { ...acarsStatus, ok: false, url: base };
  ws.onmessage = e => {
    const d = String(e.data);
    if (d[0] === '0') ws.send('40/main,');
    else if (d === '2') ws.send('3');
    else if (d.startsWith('40/main')) { acarsFails = 0; acarsStatus = { ...acarsStatus, ok: true, error: '' }; console.log('Connected to ACARS Hub at ' + base); }
    else if (d.startsWith('44/main')) acarsStatus = { ...acarsStatus, ok: false, error: 'ACARS Hub refused the connection' };
    else if (d.startsWith('42/main,')) {
      try {
        const [ev, data] = JSON.parse(d.slice(d.indexOf('['))); // an ack id may sit between the comma and the [
        if (ev === 'acars_msg') acarsAdd(data?.msghtml);
        else if (ev === 'acars_msg_batch') (data?.messages || []).forEach(acarsAdd);
      } catch (err) {}
    }
  };
  ws.onerror = () => {};
  ws.onclose = () => {
    if (acarsWs !== ws) return; // replaced by a newer connection
    acarsWs = null;
    acarsStatus = { ...acarsStatus, ok: false, error: acarsStatus.error || 'No ACARS Hub answering at ' + base };
    acarsTimer = setTimeout(acarsConnect, Math.min(300000, 30000 * 2 ** acarsFails++)); // 30 s, then slower up to 5 minutes
  };
}
acarsTimer = setTimeout(acarsConnect, 8000); // after the receiver search has had a go (a Settings save cancels this)
async function localAircraft() {
  const base = settings.localRx || (settings.localRxAuto === false ? '' : rxFound);
  if (!base) { rxStatus = { ok: false, searching: settings.localRxAuto !== false }; return null; }
  if (!await isLanHost(new URL(base).hostname)) { rxStatus = { ok: false, at: Date.now(), error: `${base} is not on your home network` }; return null; } // the name could point elsewhere later
  const tries = rxUrl ? [rxUrl] : rxTries(base);
  for (const u of tries) {
    try {
      const r = await get(u, 1500);
      if (r.status !== 200) continue;
      const j = JSON.parse(r.body);
      if (!Array.isArray(j.aircraft)) continue;
      rxUrl = u; rxMisses = 0;
      rxStatus = { ok: true, auto: !settings.localRx, at: Date.now(), url: u, heard: planesIn(j.aircraft).filter(a => a.lat != null && (a.seen_pos ?? 99) < 60).length };
      return planesIn(j.aircraft);
    } catch (e) {}
  }
  rxUrl = null; // look in all the usual places again next time
  if (!settings.localRx && ++rxMisses >= 10) { rxFound = null; rxStatus = { ok: false, searching: true }; return null; } // the found one has gone: search again later
  rxStatus = { ok: false, at: Date.now(), error: `No receiver data found at ${base}` };
  return null;
}
// what changes second to second: taken from your receiver when it has a fresher position than the internet
const RX_LIVE = ['lat', 'lon', 'alt_baro', 'alt_geom', 'gs', 'track', 'baro_rate', 'geom_rate', 'squawk', 'seen_pos', 'seen', 'nav_altitude_mcp', 'nav_qnh', 'roll', 'track_rate', 'ias', 'tas', 'mach', 'emergency', 'rssi'];
let rxStats = null; // what the last update took from your receiver, for Settings > Feeder > Test receiver
function mergeLocal(json, loc) {
  const netCount = json.aircraft.length, st = { at: Date.now(), both: 0, newer: 0, gain: 0, onlyRx: 0, netOnly: 0, total: 0 };
  const byHex = new Map(json.aircraft.map(a => [String(a.hex).toLowerCase(), a]));
  const home = settings.home, netNow = json.now > 1e12 ? json.now / 1000 : json.now || Date.now() / 1000;
  const netLag = Math.max(0, Date.now() / 1000 - netNow); // the internet snapshot is this many seconds old already
  let n = 0;
  for (const l of loc) {
    if (l.lat == null || (l.seen_pos ?? 99) > 15 || !l.hex) continue; // only planes it has a recent position for
    const net = byHex.get(String(l.hex).toLowerCase());
    if (net) {
      st.both++;
      const ahead = netLag + (net.seen_pos ?? 99) - (l.seen_pos ?? 0); // how many seconds newer your receiver's position is
      if (ahead >= 0) { st.newer++; st.gain += Math.min(ahead, 60); for (const k of RX_LIVE) if (l[k] != null) net[k] = l[k]; }
      if (!net.flight && l.flight) net.flight = l.flight;
      net.rx = 1; n++;
    } else if (home && distMi(home, [l.lat, l.lon]) <= PUBLIC_RADIUS_NM * 1.15078) { json.aircraft.push({ ...l, rx: 1 }); n++; st.onlyRx++; }
  }
  st.netOnly = netCount - st.both; st.total = json.aircraft.length; rxStats = st;
  json.localRx = n; // how many planes your receiver is supplying right now
}

async function fetchAircraft() {
  // under the 1/sec limit: at most one request every 2 s, shared by everyone viewing (a 429 falls through to adsb.lol)
  const loc = await localAircraft();
  let netErr = null;
  if (!lastPublic || Date.now() - lastPublic.at >= FEED_MS) try {
    const c = settings.home;
    if (!c) throw new Error('Set your home location (Settings) so we know where to look');
    let json;
    try {
      const r = await adsbfiGet(`lat/${c[0].toFixed(4)}/lon/${c[1].toFixed(4)}/dist/${PUBLIC_RADIUS_NM}`);
      if (r.status === 429) throw new Error('Public data rate limit hit - retrying shortly');
      if (r.status !== 200) throw new Error(`Public data unavailable (HTTP ${r.status})`);
      const j = JSON.parse(r.body);
      json = { now: j.now, aircraft: planesIn(j.aircraft || j.ac) };
    } catch (e) {
      // backup 1: adsb.lol, open data in the same format, no account needed (credited on the page as the source)
      try {
        const r = await get(`https://api.adsb.lol/v2/point/${c[0].toFixed(4)}/${c[1].toFixed(4)}/${PUBLIC_RADIUS_NM}`, 8000);
        if (r.status !== 200) throw new Error('HTTP ' + r.status);
        const j = JSON.parse(r.body);
        if (!Array.isArray(j.ac)) throw new Error('no aircraft list');
        json = { now: j.now, aircraft: planesIn(j.ac), attribution: { name: 'adsb.lol', link: 'https://adsb.lol' } };
      } catch (e1) {
        // backup 2: OpenSky, only when the owner has added their own client
        if (!openskyKeySet()) throw new Error(`${e.message}; adsb.lol backup: ${e1.message}`);
        json = await openskyAircraft(c).catch(e2 => { throw new Error(`${e.message}; adsb.lol backup: ${e1.message}; OpenSky backup: ${e2.message}`); });
      }
    }
    lastPublic = { at: Date.now(), json };
  } catch (e) { netErr = e; }
  if (netErr && !loc) throw netErr;
  // copy: we stamp fields onto it below. With the internet down, your receiver alone keeps the map going.
  const out = netErr || !lastPublic ? { now: Date.now() / 1000, aircraft: [], attribution: { name: 'your receiver', link: settings.localRx } } : JSON.parse(JSON.stringify(lastPublic.json));
  if (loc) mergeLocal(out, loc);
  return out;
}

// Polled in the background so "first seen" keeps counting even when no browser is open.
let latest = null;
// ---------- Plane-alert list: interesting planes (governments, military, police, medical, historic, odd) ----------
// sdr-enthusiasts/plane-alert-db, under the Open Database License (credit: SDR-Enthusiasts and contributors). Downloaded
// from GitHub at most once a day to plane-alert-db.csv next to the app; a failed download keeps the copy already there.
const PA_URL = 'https://raw.githubusercontent.com/sdr-enthusiasts/plane-alert-db/main/plane-alert-db.csv', PA_FILE = path.join(APP_DIR, 'plane-alert-db.csv');
let paDb = new Map(); // hex -> [operator, tags, category, kind (Mil, Civ, Gov, Pol)]
function csvLine(line) { // quoted fields may hold commas
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; } else if (c === ',' && !q) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur); return out;
}
function loadPlaneAlert() {
  try {
    const m = new Map(), lines = fs.readFileSync(PA_FILE, 'utf8').split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
      const f = csvLine(lines[i]), hex = (f[0] || '').toLowerCase();
      if (/^[0-9a-f]{6}$/.test(hex)) m.set(hex, [f[2] || '', [f[6], f[7], f[8]].filter(Boolean).join(' · '), f[9] || '', f[5] || '']);
    }
    if (m.size) paDb = m;
  } catch (e) {} // no list yet: planes just aren't marked
}
async function updatePlaneAlert() {
  try {
    if (fs.existsSync(PA_FILE) && Date.now() - fs.statSync(PA_FILE).mtimeMs < 24 * 3600e3) return;
    const r = await get(PA_URL, 60000);
    if (r.status !== 200 || r.body.length < 100000) return; // not the list (an error page): keep what we have
    fs.writeFileSync(PA_FILE + '.tmp', r.body); fs.renameSync(PA_FILE + '.tmp', PA_FILE);
    loadPlaneAlert();
  } catch (e) {}
}
loadPlaneAlert(); setTimeout(updatePlaneAlert, 5000); setInterval(updatePlaneAlert, 6 * 3600e3); // a moment after start, once the rest of the file has loaded

async function refreshAircraft() {
  const j = await fetchAircraft();
  j.attribution = j.attribution || { name: PUBLIC_NAME, link: PUBLIC_LINK }; // adsb.fi asks to be credited (OpenSky sets its own when it is the backup)
  const now = Date.now();
  for (const a of j.aircraft) {
    let f = firstSeen.get(a.hex);
    if (!f || now - f.last > 10 * 60000) firstSeen.set(a.hex, f = { first: now, last: now, pos: null, nw: !planesSeen[String(a.hex).toLowerCase()] });
    else f.last = now;
    // first position we heard, used by the page to work out where a local flight departed from
    if (!f.pos && a.lat != null) f.pos = [a.lat, a.lon, a.alt_baro ?? null];
    rememberPlane(a, now);
    { // count this as one more visit, once per time in range, and tell the page how many there have been
      const seen = planesSeen[String(a.hex).toLowerCase()];
      if (seen && !f.counted) { f.counted = true; seen.n = (seen.n || 0) + 1; }
      if (seen && seen.n) a.vis = seen.n;
      if (seen && seen.prev) a.vprev = seen.prev; // when it was last here before this visit
    }
    a.first_seen = f.first;
    const pa = paDb.get(String(a.hex).toLowerCase().replace('~', '')); if (pa) a.pa = pa; // on the plane-alert list
    if (f.nw) a.nw = 1; // not seen here in the last 30 days (planes-last-seen.json)
    a.first_pos = f.pos;
    // flight path for the tail-number panel: a point (with its speed) for every feed update (adsb.fi refreshes about every 4 s). The 3-hour log behind the map trails
    // and replay keeps its old pace, a point every ~20 s or ~0.2 mi, so it doesn't grow four times over.
    if (a.lat != null && (a.seen_pos ?? 0) < 60) {
      let h = trackHist.get(a.hex);
      if (!h) trackHist.set(a.hex, h = []);
      const last = h[h.length - 1];
      if (!last || now - last[3] >= 3000) {
        const pt = [+a.lat.toFixed(5), +a.lon.toFixed(5), a.alt_baro ?? null, now, a.gs != null ? Math.round(a.gs) : null];
        h.push(pt);
        if (h.length > 4000) h.shift();
        const lg = h.lg;
        if (!lg || now - lg[3] > 20000 || Math.abs(pt[0] - lg[0]) + Math.abs(pt[1] - lg[1]) > 0.003) {
          h.lg = pt;
          posLog.push([a.hex, pt[0], pt[1], a.alt_baro ?? null, now, (a.flight || '').trim() || a.r || '']);
        }
      }
    }
  }
  for (const [hex, f] of firstSeen) if (now - f.last > 10 * 60000) { firstSeen.delete(hex); trackHist.delete(hex); }
  while (posLog.length && now - posLog[0][4] > POS_LOG_MS) posLog.shift();
  latest = { at: now, body: JSON.stringify(j) };
  logAircraft(j.aircraft, now);
  watchOverhead(j.aircraft, now); // first, so a favorite that is overhead gets one notification
  watchHot(j.aircraft, now);
}
// The background feed and every open page share one refresh, instead of each starting its own
let refreshRun = null;
const refreshShared = () => refreshRun || (refreshRun = refreshAircraft().finally(() => { refreshRun = null; }));
let refreshing = false, lastTick = 0; // a slow/unreachable source must not stack up overlapping refreshes
setInterval(() => {
  if (refreshing || (!settings.localRx && !rxFound && Date.now() - lastTick < 1900)) return; // every second with your own receiver, else every 2
  lastTick = Date.now();
  refreshing = true;
  refreshShared().catch(() => {}).finally(() => { refreshing = false; });
}, 1000);

// ---------- exploring: live aircraft and ships wherever the map is scrolled to ----------
// The home feed above only covers ~46 miles around home. When the page is looking somewhere else, it asks
// /api/area for the planes there (and adds that area to the ship subscription). These never feed the
// daily log or the overhead alerts.
let areaCache = null, areaLast = 0;
async function areaAircraft(lat, lon, nm) {
  const key = `${lat.toFixed(1)},${lon.toFixed(1)},${nm}`;
  if (areaCache && areaCache.key === key && Date.now() - areaCache.at < 5000) return areaCache.data;
  // adsb.fi allows one request a second: the home feed uses one every 2 s, exploring at most one every 3 s
  const wait = 3000 - (Date.now() - areaLast);
  if (wait > 0) {
    if (areaCache && areaCache.key === key) return areaCache.data;
    await new Promise(r => setTimeout(r, wait));
  }
  areaLast = Date.now();
  const r = await adsbfiGet(`lat/${lat.toFixed(4)}/lon/${lon.toFixed(4)}/dist/${nm}`, 10000);
  if (r.status === 429) throw new Error('Public data rate limit hit - retrying shortly');
  if (r.status !== 200) throw new Error(`Public data unavailable (HTTP ${r.status})`);
  const j = JSON.parse(r.body);
  const data = { now: j.now, aircraft: planesIn(j.aircraft || j.ac), attribution: { name: PUBLIC_NAME, link: PUBLIC_LINK } };
  areaCache = { key, at: Date.now(), data };
  const now = Date.now();
  for (const a of data.aircraft) rememberPlane(a, now);
  return data;
}

// ---------- planes: where each was last heard, favourites, and the plane finder ----------
// Every plane the home feed or exploring hears is remembered with where and when it was last heard, in
// planes-last-seen.json (kept 30 days, up to 20,000 planes). Favourite planes (settings.favorites) are also
// looked up worldwide on adsb.fi, one every 8 s in turn, so their last position stays current even far from home.
const PLANES_SEEN_FILE = path.join(APP_DIR, 'planes-last-seen.json');
let planesSeen = {}; // hex -> { reg, flight, type, desc, lat, lon, alt, gs, track, seen }
try { planesSeen = JSON.parse(fs.readFileSync(PLANES_SEEN_FILE, 'utf8')); } catch (e) {}
let seenAtStart = { ...planesSeen }; // as it was before this start, for watchHot
let planesSeenDirty = false;
function rememberPlane(a, now) {
  if (a.lat == null || (a.seen_pos ?? 0) > 60 || !/^[0-9a-f]{6}$/i.test(a.hex || '')) return;
  const hex = a.hex.toLowerCase(), old = planesSeen[hex] || {};
  planesSeen[hex] = { reg: a.r || old.reg || '', flight: (a.flight || '').trim() || old.flight || '', type: a.t || old.type || '', desc: a.desc || old.desc || '',
    n: old.n || 0, prev: old.seen && now - old.seen > 10 * 60000 ? old.seen : (old.prev || 0), owner: a.ownOp || old.owner || '', lat: +a.lat.toFixed(4), lon: +a.lon.toFixed(4), alt: a.alt_baro ?? null, gs: a.gs ?? null, track: a.track ?? null,
    seen: now - Math.round((a.seen_pos || 0) * 1000) };
  planesSeenDirty = true;
}
function savePlanesSeen() {
  if (!planesSeenDirty) return;
  planesSeenDirty = false;
  const cutoff = Date.now() - 30 * 86400e3, favs = new Set((settings.favorites || []).map(f => f.hex));
  let list = Object.entries(planesSeen).filter(([hex, p]) => p.seen > cutoff || favs.has(hex)); // favourites are kept however old
  if (list.length > 20000) list = list.sort((x, y) => y[1].seen - x[1].seen).slice(0, 20000);
  planesSeen = Object.fromEntries(list);
  try { writeSafe(PLANES_SEEN_FILE, JSON.stringify(planesSeen)); } catch (e) {}
}
setInterval(savePlanesSeen, 5 * 60000); // every 5 minutes: with a month of planes this file is several MB

// Normalise what someone typed: a tail number ("n1932k", "G-EUPT") or a 6-character ICAO hex code ("a175f8")
function planeQuery(q) {
  const s = String(q || '').trim().toUpperCase().replace(/\s+/g, '');
  if (/^[0-9A-F]{6}$/.test(s) && /[0-9]/.test(s) && !/^N[1-9]/.test(s)) return { hex: s.toLowerCase() };
  if (/^[A-Z0-9][A-Z0-9-]{1,9}$/.test(s) && /[0-9]/.test(s) || /^[A-Z0-9]{1,2}-[A-Z0-9]{2,5}$/.test(s)) return { reg: s };
  return null;
}
const looksLikeTail = q => { const s = String(q || '').trim().toUpperCase(); return /^N[1-9][0-9A-Z]{0,4}$/.test(s) || /^[A-Z0-9]{1,2}-[A-Z0-9]{2,5}$/.test(s) || /^(?=.*[0-9])[0-9A-F]{6}$/.test(s); };

// What adsbdb knows about a plane (by tail number or hex): its hex, type and owner. Remembered for the session.
const planeDbCache = new Map();
async function planeDb(id) {
  if (planeDbCache.has(id)) return planeDbCache.get(id);
  let out = null;
  try {
    const r = await get('https://api.adsbdb.com/v0/aircraft/' + encodeURIComponent(id));
    if (r.status === 200) {
      const a = JSON.parse(r.body).response?.aircraft;
      if (a) out = { hex: (a.mode_s || '').toLowerCase(), reg: a.registration || '', type: [a.manufacturer, a.type].filter(Boolean).join(' '),
        icaoType: a.icao_type || '', owner: a.registered_owner || '', country: a.registered_owner_country_name || '', photo: a.url_photo_thumbnail || '' };
    } else if (r.status !== 404) return null; // try again next time
  } catch (e) { return null; }
  planeDbCache.set(id, out);
  return out;
}

// Live position from adsb.fi, worldwide
async function planeLive(q) {
  try {
    const r = await adsbfiGet(q.hex ? 'hex/' + q.hex : 'registration/' + encodeURIComponent(q.reg));
    if (r.status !== 200) return null;
    const now = Date.now(), a = (JSON.parse(r.body).ac || []).find(x => x.lat != null);
    if (a) rememberPlane(a, now);
    return a ? planesSeen[a.hex.toLowerCase()] && { hex: a.hex.toLowerCase(), ...planesSeen[a.hex.toLowerCase()] } : null;
  } catch (e) { return null; }
}

// Where to describe a position: the nearest sizeable airport's town within 60 miles, else any airfield within 25
function placeNear(lat, lon) {
  const big = nearPlace(lat, lon);
  if (big) return big;
  if (!airports) return null;
  let best = null, bestD = 25;
  for (const a of airports) {
    if (a[0] === 'heliport' || Math.abs(a[4] - lat) > .5 || Math.abs(a[5] - lon) > .6) continue;
    const d = distMi([lat, lon], [a[4], a[5]]);
    if (d < bestD) { bestD = d; best = a[7] || a[3]; }
  }
  return best;
}
const planeOut = (hex, p) => p && { hex, ...p, ago: agoText(p.seen), place: placeNear(p.lat, p.lon), live: Date.now() - p.seen < 3 * 60000 };

// The plane finder: live now, else where this app last heard it, else what we know about it
async function findPlane(text) {
  const q = planeQuery(text);
  if (!q) return { status: 'bad' };
  const live = await planeLive(q);
  if (live) return { status: 'live', reg: live.reg || q.reg || '', plane: planeOut(live.hex, live), info: await planeDb(live.reg || live.hex) };
  const info = await planeDb(q.reg || q.hex);
  const hex = q.hex || info?.hex || Object.keys(planesSeen).find(h => planesSeen[h].reg === q.reg);
  const reg = info?.reg || q.reg || (hex && planesSeen[hex]?.reg) || '';
  if (hex && planesSeen[hex]) return { status: 'lastseen', reg, hex, plane: planeOut(hex, planesSeen[hex]), info };
  return { status: info || hex ? 'notseen' : 'unknown', reg, hex: hex || '', info };
}

// Favourites, saved in settings.json: [{ reg, hex, type, owner, added, note }]; the note is optional
function favoritesOut() {
  return (settings.favorites || []).map(f => ({ ...f, plane: planeOut(f.hex, planesSeen[f.hex]) }));
}
const NOTE_MAX = 60;
// A note as typed, made one plain line. The page escapes it when showing it. An empty note removes it.
function cleanNote(v) {
  if (typeof v !== 'string') throw new Error('The note must be text');
  const note = v.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  if (note.length > NOTE_MAX) throw new Error(`Please keep the note to ${NOTE_MAX} characters`);
  return note;
}
function setFavoriteNote(hex, text) {
  const note = cleanNote(text), f = (settings.favorites || []).find(f => f.hex === hex);
  if (!f) throw new Error('That plane is not in your favorites');
  if (note) f.note = note; else delete f.note;
  saveSettings();
}
const FAV_MAX = 50;
async function addFavorite(text, noteText = '', starter = false) {
  const note = cleanNote(noteText); // checked first, so a bad note adds nothing
  const q = planeQuery(text);
  if (!q) throw new Error("That doesn't look like a tail number");
  const info = await planeDb(q.reg || q.hex);
  const hex = q.hex || info?.hex || Object.keys(planesSeen).find(h => planesSeen[h].reg === q.reg);
  if (!hex) throw new Error(`Couldn't find a plane registered ${q.reg}. Check the tail number.`);
  const list = settings.favorites || [];
  if (starter && (list.length >= FAV_MAX || list.some(f => f.hex === hex))) return; // a starting plane never changes or pushes out one of yours
  if (!list.some(f => f.hex === hex)) list.push({ reg: info?.reg || q.reg || planesSeen[hex]?.reg || hex.toUpperCase(), hex, type: info?.type || planesSeen[hex]?.desc || '', owner: info?.owner || '', added: Date.now() });
  if (note) list.find(f => f.hex === hex).note = note; // adding a plane again with a note updates the note
  settings.favorites = list.slice(-FAV_MAX);
  saveSettings();
  favNext = Math.max(0, settings.favorites.findIndex(f => f.hex === hex)); // check the new one first
}
// Planes everyone starts with in Favorite planes. Each is added once per install (remembered in settings.json), so
// removing one sticks; if the lookup fails (offline) it is tried again at the next start.
// ADFDF8 and ADFDF9 are the two Air Force One jets (VC-25A 82-8000 and 92-9000), added by transponder code
const DEFAULT_FAVORITES = ['N29UB', 'N247WE', 'N628TS', 'N711MG', 'N7478D', 'ADFDF8', 'ADFDF9', 'N9FJ'];
const DEFAULT_NOTES = { N9FJ: 'Tom Cruise' };
async function addDefaultFavorites() {
  const done = settings.defaultFavs || [];
  for (const reg of DEFAULT_FAVORITES) {
    if (done.includes(reg)) continue;
    try { await addFavorite(reg, DEFAULT_NOTES[reg], true); } catch (e) { console.log(`Default favorite ${reg} not added: ${e.message}`); continue; }
    settings.defaultFavs = [...(settings.defaultFavs || []), reg];
    saveSettings();
    console.log(`Default favorite added: ${reg}`);
  }
}
function removeFavorite(hex) {
  settings.favorites = (settings.favorites || []).filter(f => f.hex !== hex);
  saveSettings();
}
let favNext = 0;
setInterval(() => {
  const list = settings.favorites || [];
  if (!list.length) return;
  const f = list[favNext++ % list.length];
  if (Date.now() - (planesSeen[f.hex]?.seen || 0) > 60000) planeLive({ hex: f.hex }); // not just heard by the home feed
}, 8000);

// ---------- daily log: every aircraft heard today, kept in daily-log.json next to the app ----------
const LOG_FILE = path.join(APP_DIR, 'daily-log.json');
const SETTINGS_FILE = path.join(APP_DIR, 'settings.json');
let settings = {};
if (fs.existsSync(SETTINGS_FILE)) {
  // files saved by some Windows editors start with a byte-order mark, which JSON.parse rejects
  try { settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8').replace(/^﻿/, '')); }
  catch (e) {
    // never silently overwrite someone's settings: keep the unreadable file aside and start fresh
    try { fs.copyFileSync(SETTINGS_FILE, SETTINGS_FILE + '.bad'); } catch (e2) {}
    console.log('settings.json could not be read; a copy was saved as settings.json.bad');
  }
}
// Up to build 84 every install started with the developer's FlightAware username, and saving Settings stored it. It is
// taken out once; faUserOwn marks a username entered since then, which always stays. (Kept here only as a fingerprint.)
const OLD_FA_USER = '1e868c0fac4d1318ea1b1b801e725721a1cdd70887546539122b28d27c73caf2';
if (!settings.faUserOwn && typeof settings.faUser === 'string' && require('crypto').createHash('sha256').update(settings.faUser.toLowerCase()).digest('hex') === OLD_FA_USER) {
  delete settings.faUser;
  try { saveSettings(); } catch (e) { console.error('settings.json could not be saved: ' + e.message); } // tried again at the next start
}

function distMi(a, b) {
  const R = Math.PI / 180, dLat = (b[0] - a[0]) * R, dLon = (b[1] - a[1]) * R;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * R) * Math.cos(b[0] * R) * Math.sin(dLon / 2) ** 2;
  return 2 * 3958.8 * Math.asin(Math.sqrt(h));
}
const localDay = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dayTotals = l => { const P = Object.values(l.planes); return { day: l.day, unique: P.length, military: P.filter(p => p.m & 1).length }; };

let log = { day: localDay(), planes: {} }, history = [];
try {
  const saved = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'));
  history = saved.history || [];
  if (saved.today?.day === localDay()) log = saved.today;
  else if (saved.today) history.push(dayTotals(saved.today));
} catch (e) {}
// All-time bests and the first day each aircraft type was seen (records.json next to the app).
const RECORDS_FILE = path.join(APP_DIR, 'records.json');
let records = { since: localDay(), best: {}, types: {} }, recordsDirty = false;
try { records = { ...records, ...JSON.parse(fs.readFileSync(RECORDS_FILE, 'utf8')) }; } catch (e) {}
function record(key, value, lower, p, hex, now) {
  const b = records.best[key];
  if (b && (lower ? value >= b.v : value <= b.v)) return;
  records.best[key] = { v: value, label: p.f || p.r || hex.toUpperCase(), desc: p.d || p.t || '', day: localDay(now) };
  recordsDirty = true;
}
const saveLog = () => {
  try { writeSafe(LOG_FILE, JSON.stringify({ today: log, history })); } catch (e) {}
  if (recordsDirty) { recordsDirty = false; try { writeSafe(RECORDS_FILE, JSON.stringify(records)); } catch (e) {} }
};
setInterval(saveLog, 60000);

// Per aircraft we keep only its personal bests, so leaderboards don't repeat the same plane.
function logAircraft(list, now) {
  if (localDay(now) !== log.day) { history.push(dayTotals(log)); history = history.slice(-30); log = { day: localDay(now), planes: {} }; saveLog(); }
  const home = settings.home;
  const hour = new Date(now).getHours();
  for (const a of list) {
    if (a.lat == null || (a.seen_pos ?? 0) > 60) continue;
    const p = log.planes[a.hex] || (log.planes[a.hex] = { first: now, hours: 0 });
    p.last = now; p.hours |= 1 << hour;
    if (a.flight && a.flight.trim()) p.f = a.flight.trim();
    if (a.r) p.r = a.r; if (a.t) p.t = a.t; if (a.desc) p.d = a.desc; if (a.ownOp) p.o = a.ownOp;
    if (a.t && !records.types[a.t]) { records.types[a.t] = log.day; if (records.since !== log.day) p.nt = 1; recordsDirty = true; } // (not on the very first day, when every type is new) // first time this type was ever seen here
    if (a.dbFlags & 3) p.m = a.dbFlags & 3; // 1 = military, 2 = interesting (privacy flags ignored)
    const alt = typeof a.alt_baro === 'number' ? a.alt_baro : null;
    if (a.gs != null && a.gs < 800 && (p.gs ?? 0) < a.gs) p.gs = Math.round(a.gs); // cap filters glitches
    if (alt != null && alt < 60000 && (p.alt ?? -1) < alt) p.alt = alt;
    if (home) {
      const d = distMi(home, [a.lat, a.lon]);
      if (p.cd == null || d < p.cd) { p.cd = +d.toFixed(2); p.cda = a.alt_baro ?? null; p.cdt = now; }
      // "lowest pass" only counts flights within 2 mi of home, so nearby airport landings don't dominate
      if (alt != null && alt > 0 && d <= 2 && (p.la == null || alt < p.la)) { p.la = alt; p.lat_ = now; }
      record('closest', p.cd, true, p, a.hex, now);
      if (p.la != null) record('lowest', p.la, true, p, a.hex, now);
    }
    if (p.gs != null) record('fastest', p.gs, false, p, a.hex, now);
    if (p.alt != null) record('highest', p.alt, false, p, a.hex, now);
  }
}

// ---------- overhead passes: watched here, so they count with no dashboard open ----------
// The close-up and the voice belong to an open dashboard page. This notices the same passes in the background, keeps them
// in overhead-log.json (30 days) for Today's log > Overhead, and, when nobody has a dashboard in view on this PC, asks the
// tray helper to show a Windows notification. It follows the page's own choices (the overhead distance, Overhead Plane
// Alert, quiet hours, which kinds of planes are shown, units), which the page mirrors into settings.json.
const PASS_FILE = path.join(APP_DIR, 'overhead-log.json'), PASS_GAP_MS = 2 * 60000; // out of the circle this long, then back: a new pass (as on the page)
let passes = [], passesDirty = false; // { hex, f, r, t, d, o, at, last, cd, alt, gs, air, from, to }, oldest first
try { const p = JSON.parse(fs.readFileSync(PASS_FILE, 'utf8')); if (Array.isArray(p)) passes = p; } catch (e) {}
function savePasses() {
  if (!passesDirty) return;
  passesDirty = false;
  const cutoff = Date.now() - 30 * 86400e3;
  passes = passes.filter(p => p.at > cutoff).slice(-5000);
  try { writeSafe(PASS_FILE, JSON.stringify(passes)); } catch (e) {}
}
setInterval(savePasses, 60000);
function pagePref(key, fallback) { try { const v = settings.mirror?.[key]; return v == null ? fallback : JSON.parse(v); } catch (e) { return fallback; } }
function quietNow(now) { // the page's isQuiet()
  if (!pagePref('skyQuiet', true)) return false;
  const mins = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
  const d = new Date(now), t = d.getHours() * 60 + d.getMinutes(), a = mins(pagePref('skyQuietFrom', '22:00')), b = mins(pagePref('skyQuietTo', '07:00'));
  return a === b ? false : a < b ? t >= a && t < b : t >= a || t < b;
}
function typeHidden(a) { // the page's type filter (Settings > Planes > Aircraft types); keep in step with setTypes in index.html
  const mode = pagePref('skyTypeMode', 'all');
  if (mode !== 'only' && mode !== 'hide') return false;
  const codes = String(pagePref('skyTypeList', '')).toUpperCase().split(/[\s,;]+/).filter(c => /^[A-Z0-9*]{2,8}$/.test(c) && /[A-Z0-9]/.test(c));
  if (!codes.length) return false;
  return new RegExp('^(' + codes.map(c => c.replace(/\*+/g, '.*')).join('|') + ')$').test(String(a.t || '').toUpperCase()) === (mode === 'hide');
}
function hiddenOnPage(a) { // planes switched off with the Personal / Commercial / Military buttons or the type filter (never emergencies, favorites or Watch list planes), and airport vehicles
  if (/^C[12]$/.test(a.category || '') && !pagePref('skyGround', true)) return true;
  if (/^7[567]00$/.test(a.squawk || '') || (a.emergency && a.emergency !== 'none') || hotOf(a)) return false;
  const kind = a.dbFlags & 1 || (a.pa?.[3] === 'Mil' && pagePref('skyPlaneAlert', true)) ? 'skyKindMilitary' : /^[A-Z]{3}\d/.test((a.flight || '').trim()) ? 'skyKindCommercial' : 'skyKindPersonal';
  return !pagePref(kind, true) || typeHidden(a);
}
const overNow = new Map(); // hex -> its pass, while it is in the circle or left under 2 minutes ago
for (const p of passes) if (Date.now() - p.last < PASS_GAP_MS) overNow.set(p.hex, p); // carry on after a restart
function watchOverhead(list, now) {
  const home = settings.home;
  if (!home) return;
  const mi = Number(pagePref('skyAlertMi', 2.3)) || 2.3;
  for (const [hex, p] of overNow) if (now - p.last > PASS_GAP_MS) overNow.delete(hex);
  for (const a of list) {
    if (a.lat == null || a.lon == null || (a.seen_pos ?? 0) > 30 || a.alt_baro === 'ground') continue;
    const d = distMi(home, [a.lat, a.lon]);
    if (d >= mi || hiddenOnPage(a)) continue;
    let p = overNow.get(a.hex);
    const isNew = !p;
    if (isNew) { p = { hex: a.hex, at: now, cd: Infinity }; overNow.set(a.hex, p); passes.push(p); }
    p.last = now; passesDirty = true;
    if (a.flight && a.flight.trim()) p.f = a.flight.trim();
    if (a.r) p.r = a.r; if (a.t) p.t = a.t; if (a.desc) p.d = a.desc; if (a.ownOp) p.o = a.ownOp;
    if (d < p.cd) { p.cd = +d.toFixed(2); p.alt = typeof a.alt_baro === 'number' ? a.alt_baro : a.alt_geom ?? null; p.gs = a.gs ?? null; }
    if (isNew) passStarted(p, a).catch(() => {});
  }
}
// ---------- favorites and Watch list planes in range, noticed the same way ----------
// The page shows these as pop-ups; with no dashboard in view they become a Windows notification: one per plane per visit
// (it has to be out of range for 30 minutes to count as a new one). One that is overhead gets the overhead notification only.
const HELI_CODES = /^(R22|R44|R66|EC(20|25|30|35|45|55|75)|AS(32|50|55|65)|H(47|53|60|64|65|125|135|145|155|160|175)|B(06|05|212|222|230|407|412|427|429|430|505|525)|BK17|S(61|64|70|76|92)|A(109|119|129|139|149|169|189)|MD(52|60|90)|H500|UH1|UH60|CH47|AH64|EH10|NH90|MI(8|17|24|26)|KA(32|50|52)|G2CA|EN28|EN48|CABR|S300)$/; // the page's HELI_TYPES
function hotOf(a) { // 'favorite', the Watch list words it matches (the page's watchOf), or null
  const reg = (a.r || '').toUpperCase(), cs = (a.flight || '').trim();
  if ((settings.favorites || []).some(f => f.hex === a.hex || (reg && (f.reg || '').toUpperCase() === reg))) return { favorite: true };
  const terms = String(pagePref('skyWatch', 'SPAR24')).toLowerCase().split(/[,\n]+/).map(t => t.trim()).filter(Boolean);
  if (!terms.length) return null;
  const hay = [cs, a.r, a.t, a.desc, a.ownOp, operatorOf(cs)].filter(Boolean).join(' | ').toLowerCase();
  const term = terms.find(t => t === 'military' ? a.dbFlags & 1 : t === 'helicopter' ? a.category === 'A7' || HELI_CODES.test(a.t || '') || /HELICOPTER|COPTER|ROTORCRAFT/i.test(a.desc || '') : hay.includes(t));
  return term ? { term } : null;
}
const HOT_GAP_MS = 30 * 60000;
let hotSeen = null; // hex -> when it was last in range; null until the first look
function watchHot(list, now) {
  const home = settings.home;
  if (!home) return;
  const first = !hotSeen;
  if (first) { // after a restart (an update, say), planes that were in range just before it are not news
    hotSeen = new Map();
    for (const [hex, s] of Object.entries(seenAtStart)) if (now - s.seen < HOT_GAP_MS && distMi(home, [s.lat, s.lon]) <= PUBLIC_RADIUS_NM * 1.15078) hotSeen.set(hex, s.seen);
    seenAtStart = {};
  }
  for (const [hex, t] of hotSeen) if (now - t > HOT_GAP_MS) hotSeen.delete(hex);
  for (const a of list) {
    if (a.lat == null || a.lon == null || (a.seen_pos ?? 0) > 60) continue;
    const hot = hotOf(a);
    if (!hot) continue;
    const isNew = !hotSeen.has(a.hex);
    hotSeen.set(a.hex, now);
    if (isNew && (hot.favorite || !first)) hotArrived(a, hot).catch(() => {}); // Watch list planes already there at the first look are left alone, as on the page
  }
}
async function hotArrived(a, hot) {
  if (!mayNotify()) return;
  const d = distMi(settings.home, [a.lat, a.lon]), y = a.lat - settings.home[0], x = (a.lon - settings.home[1]) * Math.cos(settings.home[0] * Math.PI / 180);
  const p = { hex: a.hex, f: (a.flight || '').trim(), r: a.r, t: a.t, d: a.desc, o: a.ownOp, alt: typeof a.alt_baro === 'number' ? a.alt_baro : a.alt_geom ?? null, gs: a.gs ?? null, ground: a.alt_baro === 'ground' };
  await flightDetails(p);
  if (overNow.has(a.hex) && pagePref('skyTakeover', true)) return; // it is overhead: that notification says it all
  const units = pageUnits(), far = units === 'pilot' ? +(d / 1.15078).toFixed(1) + ' nm' : units === 'metric' ? +(d * 1.609344).toFixed(1) + ' km' : +d.toFixed(1) + ' mi';
  const dir = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round((Math.atan2(x, y) * 180 / Math.PI + 360) / 45) % 8];
  notify(`${hot.favorite ? '⭐ Favorite in range' : '👀 On your watch list'}: ${(hot.favorite && p.r) || p.f || p.r || p.hex.toUpperCase()}`, p, `${far} ${dir}`);
}

// who flies it and where it's going, waiting at most 4 s so the notification still comes while the plane is up there
async function flightDetails(p) {
  const known = lookup(String(p.hex).toLowerCase().replace('~', ''), p.f || '', p.r || '', '', '', p.t || '').then(L => {
    const ports = L.flight?.airports || [];
    if (L.flight?.airline) p.air = L.flight.airline;
    if (ports.length >= 2) { p.from = ports[0].label; p.to = ports[ports.length - 1].label; }
    if (!p.d && L.info) p.d = [L.info.manufacturer, L.info.type].filter(Boolean).join(' ');
  }).catch(() => {});
  await Promise.race([known, new Promise(r => setTimeout(r, 4000))]);
}
async function passStarted(p, a) {
  const hot = hotOf(a);
  await flightDetails(p);
  passesDirty = true;
  if (pagePref('skyTakeover', true)) notify(`${hot?.favorite ? '⭐ Favorite overhead' : hot ? '👀 Watch list plane overhead' : 'Overhead now'}: ${(hot?.favorite && p.r) || p.f || p.r || p.hex.toUpperCase()}`, p);
}
const mayNotify = () => settings.bgAlerts !== false && !quietNow(Date.now()) && Date.now() - dashSeen >= 10000;
const pageUnits = () => pagePref('skyUnits', pagePref('skyNautical', true) ? 'pilot' : 'everyday');
function notify(head, p, where = '') {
  if (!mayNotify()) return;
  const units = pageUnits(), title = s => String(s).toLowerCase().replace(/(^|[\s\-/(])([a-z])/g, (m, x, c) => x + c.toUpperCase());
  const speed = p.gs == null || p.ground ? '' : units === 'pilot' ? Math.round(p.gs) + ' kt' : units === 'metric' ? Math.round(p.gs * 1.852) + ' km/h' : Math.round(p.gs * 1.15078) + ' mph';
  trayAlerts.push({ seq: ++alertSeq, at: Date.now(), title: head,
    text: [p.air || (p.d ? '' : p.o && title(p.o)), p.d ? title(p.d) : p.t].filter(Boolean).join(' · ') + '\n'
      + [where, p.ground ? 'on the ground' : p.alt != null ? p.alt.toLocaleString('en-US') + ' ft' : '', speed].filter(Boolean).join(' · ') + (p.from ? `\n${p.from} to ${p.to}` : '') });
  if (trayAlerts.length > 20) trayAlerts.shift();
}
// what the tray helper picks up (/api/alerts). alertSeq starts at the clock so it keeps counting up across restarts
let alertSeq = Date.now(), dashSeen = 0; const trayAlerts = []; // dashSeen: when a dashboard was last in view on this PC (/api/speaker)

function logSummary() {
  const P = Object.entries(log.planes).map(([hex, p]) => ({ hex, ...p }));
  const base = p => ({ hex: p.hex, flight: p.f || '', reg: p.r || '', type: p.t || '', desc: p.d || '', owner: p.o || '', mil: p.m || 0 });
  const top = (key, dir, extra = () => ({})) => P.filter(p => p[key] != null).sort((a, b) => dir * (a[key] - b[key])).slice(0, 5).map(p => ({ ...base(p), value: p[key], ...extra(p) }));
  const countBy = fn => {
    const m = new Map();
    for (const p of P) { const k = fn(p); if (k) m.set(k, (m.get(k) || 0) + 1); }
    return [...m].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([key, count]) => ({ key, count }));
  };
  return {
    day: log.day,
    unique: P.length,
    military: P.filter(p => p.m & 1).length,
    hourly: Array.from({ length: 24 }, (_, h) => P.filter(p => p.hours & (1 << h)).length),
    closest: top('cd', 1, p => ({ alt: p.cda, at: p.cdt })),
    lowest: top('la', 1, p => ({ at: p.lat_ })),
    fastest: top('gs', -1),
    highest: top('alt', -1),
    airlines: countBy(p => /^[A-Z]{3}[0-9]/.test(p.f || '') ? p.f.slice(0, 3) : null),
    types: countBy(p => p.d || p.t),
    special: P.filter(p => p.m).sort((a, b) => b.first - a.first).slice(0, 12).map(p => ({ ...base(p), first: p.first, cd: p.cd })),
    history: history.slice(-7),
    passes: passes.filter(p => p.at > Date.now() - 24 * 3600e3).slice(-60).reverse(), // through the last 24 hours, newest first
    records: { since: records.since, best: records.best, typesEver: Object.keys(records.types).length,
      newTypes: P.filter(p => p.nt).map(p => ({ ...base(p), first: p.first })).slice(-12).reverse() },
  };
}

// ---------- FAA aircraft registry (optional) ----------
// The FAA blocks automated downloads, so the user downloads ReleasableAircraft.zip once in a browser
// (https://registry.faa.gov/database/ReleasableAircraft.zip) and drops it next to the app. We index it locally.
const FAA_ZIP = path.join(APP_DIR, 'ReleasableAircraft.zip');
const FAA_INDEX = path.join(APP_DIR, 'faa-index.json');
let faa = null; // { built, fileDate, master: { '367FX': [...] }, acft: { code: [...] } }

// Minimal zip reader (central directory + deflate), enough for the FAA file; no dependencies.
function unzipEntries(buf, wanted) {
  const zlib = require('zlib');
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('Not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen).split('/').pop().toUpperCase();
    if (wanted.includes(name)) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + csize);
      out[name] = method === 8 ? zlib.inflateRawSync(data) : data;
    }
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

function buildFaaIndex(zip = FAA_ZIP, keep = true) { // keep: set it as the app's registry and save it; false: just return it (tools/publish-faa-data.sh)
  const files = unzipEntries(fs.readFileSync(zip), ['MASTER.TXT', 'ACFTREF.TXT']);
  if (!files['MASTER.TXT']) throw new Error('MASTER.txt not found in ReleasableAircraft.zip');
  const rows = buf => {
    // FAA files may start with a UTF-8 byte-order mark (which reads as "ï»¿" in latin1)
    const lines = buf.toString('latin1').replace(/^(﻿|ï»¿)/, '').split(/\r?\n/);
    const head = lines[0].split(',').map(h => h.trim().toUpperCase());
    return { col: n => head.indexOf(n), lines: lines.slice(1).filter(Boolean).map(l => l.split(',').map(f => f.trim())) };
  };
  const m = rows(files['MASTER.TXT']), c = m.col;
  const master = {};
  for (const f of m.lines) {
    const others = [1, 2, 3, 4, 5].map(i => f[c(`OTHER NAMES(${i})`)]).filter(Boolean);
    // Street addresses deliberately not kept: city/state is enough and many owners are private individuals.
    master[f[c('N-NUMBER')]] = [f[c('SERIAL NUMBER')], f[c('MFR MDL CODE')], f[c('YEAR MFR')], f[c('TYPE REGISTRANT')], f[c('NAME')],
      f[c('CITY')], f[c('STATE')], f[c('COUNTRY')], f[c('CERT ISSUE DATE')], f[c('AIR WORTH DATE')], f[c('EXPIRATION DATE')],
      f[c('FRACT OWNER')], others, f[c('MODE S CODE HEX')], f[c('STATUS CODE')]];
  }
  const acft = {};
  if (files['ACFTREF.TXT']) {
    const a = rows(files['ACFTREF.TXT']), ac = a.col;
    for (const f of a.lines) acft[f[ac('CODE')]] = [f[ac('MFR')], f[ac('MODEL')], f[ac('NO-SEATS')], f[ac('NO-ENG')], f[ac('TYPE-ACFT')]];
  }
  const idx = { built: Date.now(), fileDate: fs.statSync(zip).mtimeMs, master, acft };
  if (keep) { faa = idx; fs.writeFileSync(FAA_INDEX, JSON.stringify(faa)); }
  console.log(`FAA registry indexed: ${Object.keys(master).length.toLocaleString()} aircraft`);
  return idx;
}
// node server.js --build-faa-index ReleasableAircraft.zip faa-index.json.gz : used by tools/publish-faa-data.sh, which the maintainer runs by hand to refresh the small file on GitHub
if (process.argv[2] === '--build-faa-index') {
  fs.writeFileSync(process.argv[4], require('zlib').gzipSync(JSON.stringify(buildFaaIndex(process.argv[3], false)), { level: 9 }));
  process.exit(0);
}

function loadFaa() {
  if (faa) return faa;
  const hasZip = fs.existsSync(FAA_ZIP);
  try {
    if (fs.existsSync(FAA_INDEX)) {
      const idx = JSON.parse(fs.readFileSync(FAA_INDEX, 'utf8'));
      // rebuild if a newer zip was dropped in
      if (!hasZip || fs.statSync(FAA_ZIP).mtimeMs <= idx.fileDate) return (faa = idx);
    }
    if (hasZip) buildFaaIndex();
  } catch (e) { console.log('FAA registry not loaded: ' + e.message); }
  return faa;
}

// One-click download: the page's "Download the FAA registry" / "Update now" button. It happens once, when asked for, and is
// never repeated by the app on its own; the person presses the button again whenever they want fresher records.
const FAA_URL = 'https://registry.faa.gov/database/ReleasableAircraft.zip';
const FAA_GITHUB = 'https://github.com/krabbzdev/KrabbzDev-PorchRadar/releases/download/faa-data/faa-index.json.gz'; // built from the FAA file by the maintainer, with no street addresses
let faaDl = { state: 'idle', got: 0, total: 0, error: '' }; // idle | downloading | indexing | done | error
function downloadFaa() {
  if (faaDl.state === 'downloading' || faaDl.state === 'indexing') return;
  faaDl = { state: 'downloading', got: 0, total: 0, error: '' };
  // first the small ready-made file from our GitHub (about a tenth of the size); if it isn't there yet, the FAA's own zip
  get(FAA_GITHUB, 120000).then(r => {
    if (r.status !== 200 || r.body.length < 1e5) throw new Error('not on GitHub yet');
    faaDl.state = 'indexing';
    const idx = JSON.parse(require('zlib').gunzipSync(r.body));
    if (!idx.master || !idx.acft) throw new Error('not a registry file');
    faa = idx; fs.writeFileSync(FAA_INDEX, JSON.stringify(faa)); faaDl.state = 'done';
  }).catch(() => downloadFaaFromFaa());
}
function downloadFaaFromFaa() {
  faaDl = { state: 'downloading', got: 0, total: 0, error: '' };
  const tmp = FAA_ZIP + '.tmp';
  const fail = e => { faaDl = { state: 'error', got: 0, total: 0, error: String(e.message || e) }; console.log('FAA registry download: ' + faaDl.error); try { fs.unlinkSync(tmp); } catch (x) {} };
  const req = https.get(FAA_URL, { headers: { 'User-Agent': 'KrabbzDevPorchRadar/1.0 (home dashboard)' }, timeout: 30000 }, res => {
    if (res.statusCode !== 200) { res.resume(); return fail(new Error('The FAA site answered HTTP ' + res.statusCode)); }
    faaDl.total = +res.headers['content-length'] || 0;
    const out = fs.createWriteStream(tmp);
    res.on('data', c => { faaDl.got += c.length; });
    res.on('error', fail); out.on('error', fail);
    out.on('finish', () => {
      try {
        if (faaDl.got < 1e6 || (faaDl.total && faaDl.got < faaDl.total)) throw new Error('The download did not finish');
        fs.renameSync(tmp, FAA_ZIP); faaDl.state = 'indexing';
        setImmediate(() => { try { faa = null; buildFaaIndex(); faaDl.state = 'done'; } catch (e) { fail(e); } });
      } catch (e) { fail(e); }
    });
    res.pipe(out);
  });
  req.on('timeout', () => req.destroy(new Error('The FAA site timed out'))); req.on('error', fail);
}

const REGISTRANT = { 1: 'Individual', 2: 'Partnership', 3: 'Corporation', 4: 'Co-owned', 5: 'Government', 7: 'LLC', 8: 'Non-citizen corporation', 9: 'Non-citizen co-owned' };
const faaDate = s => s && s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : null;
function registry(reg) {
  const out = { reg, faaLoaded: false, faa: null };
  if (!/^N[0-9A-Z]{1,5}$/.test(reg)) return out; // FAA covers US (N-) registrations only
  const db = loadFaa();
  if (!db) return out;
  out.faaLoaded = true;
  const r = db.master[reg.slice(1)];
  if (!r) return out;
  const [serial, mfrCode, year, type, name, city, state, country, cert, airworth, expires, fract, others, modeS, status] = r;
  const a = db.acft[mfrCode] || [];
  out.faa = {
    owner: name, otherOwners: others, fractional: fract === 'Y', registrantType: REGISTRANT[type] || null,
    city, state, country, manufacturer: a[0] || null, model: a[1] || null, seats: +a[2] || null, engines: +a[3] || null,
    year: year || null, serial, certIssued: faaDate(cert), airworthiness: faaDate(airworth), expires: faaDate(expires),
    status: status === 'V' ? 'Valid' : status || null, modeSHex: modeS ? modeS.toLowerCase() : null,
    fileDate: new Date(db.fileDate).toISOString().slice(0, 10),
  };
  return out;
}

// ---------- FlightAware feeder stats (your own public stats page), fetched at most every 30 minutes ----------
const faUser = () => settings.faUser || ''; // empty until someone enters their own
let faCache = null;
async function faStats() {
  if (!faUser()) return { notSet: true };
  if (faCache && faCache.user === faUser() && Date.now() - faCache.at < 30 * 60000) return faCache.data;
  const url = `https://www.flightaware.com/adsb/stats/user/${encodeURIComponent(faUser())}`;
  const r = await get(url, 15000);
  if (r.status !== 200) throw new Error(`FlightAware stats unavailable (HTTP ${r.status})`);
  // the page embeds its numbers as `var data = {...};</script>`
  const m = r.body.toString('utf8').match(/var data = (\{[\s\S]*?\});\s*<\/script>/);
  if (!m) throw new Error('FlightAware page format changed');
  const d = JSON.parse(m[1]);
  const site = Object.values(d.sites || {})[0] || {};
  const days = Object.values(site.daily_stats || {}).sort((a, b) => a.date - b.date)
    .map(x => ({ date: +x.date, aircraft: x.idents || 0, positions: x.positions || 0 }));
  const data = {
    user: d.username, link: url, fetchedAt: Date.now(),
    lastCheckin: +site.last_checkin * 1000 || null,
    rank: +site.current_ranking || null, bestRank: d.top_user_ranking || null,
    airport: site.last_nearby_airport ? `${site.airport_fullname} (${site.last_nearby_airport})` : null,
    feeder: site.feeder_type || null, upToDate: site.up_to_date_piaware ?? null, latestVersion: site.current_piaware_version || null,
    mlat: site.mlat_enabled ?? null, mode: site.adsb_mode || null,
    totalAircraft: site.total_idents || null, totalPositions: site.total_positions || null,
    longestStreak: +site.longest_streak_days || null, memberSince: d.user?.joindate ? +d.user.joindate * 1000 : null,
    days: days.slice(-14),
  };
  faCache = { at: Date.now(), user: faUser(), data };
  return data;
}

// ---------- cruise brands in Jump to: "MSC", "Carnival", "Royal Caribbean" list that line's ships ----------
// Ships of the line on the map right now come first; then its fleet from Wikipedia's "Ships of ..." category
// (only names that fit the line's current naming, and no historic ships with a year in the title).
const CRUISE_BRANDS = [
  // [what people type, line, name pattern, Wikipedia category]
  [/^carnival( cruises?( line)?)?$/i, 'Carnival Cruise Line', /^Carnival /, 'Ships of Carnival Cruise Line'],
  [/^(royal caribbean( international)?|royal|rccl|rcl|rci)$/i, 'Royal Caribbean', / of the Seas$/, 'Ships of Royal Caribbean International'],
  [/^(norwegian( cruise( line)?)?|ncl)$/i, 'Norwegian Cruise Line', /^Norwegian /, 'Ships of Norwegian Cruise Line'],
  [/^msc( cruises?)?$/i, 'MSC Cruises', /^MSC /, 'Ships of MSC Cruises'],
  [/^celebrity( cruises?)?$/i, 'Celebrity Cruises', /^Celebrity /, 'Ships of Celebrity Cruises'],
  [/^disney( cruises?( line)?)?$/i, 'Disney Cruise Line', /^Disney /, 'Ships of Disney Cruise Line'],
  [/^princess( cruises?)?$/i, 'Princess Cruises', / Princess$/, 'Ships of Princess Cruises'],
  [/^(holland america( line)?|hal)$/i, 'Holland America Line', /^(Nieuw (Amsterdam|Statendam)|Koningsdam|Rotterdam|Zuiderdam|Oosterdam|Westerdam|Noordam|Eurodam|Volendam|Zaandam)$/, 'Ships of the Holland America Line'],
  [/^virgin( voyages)?$/i, 'Virgin Voyages', /^(Scarlet|Valiant|Resilient|Brilliant) Lady$/, 'Virgin Voyages'],
  [/^cunard( line)?$/i, 'Cunard', /^Queen (Mary 2|Anne|Victoria|Elizabeth)$/, 'Ships of the Cunard Line'],
  [/^azamara( cruises)?$/i, 'Azamara', /^Azamara /, 'Ships of Azamara Cruises'],
  [/^costa( cruises)?$/i, 'Costa Cruises', /^Costa /, 'Ships of Costa Cruises'],
  [/^aida( cruises)?$/i, 'AIDA Cruises', /^AIDA/, 'Ships of AIDA Cruises'],
  [/^seabourn( cruise line)?$/i, 'Seabourn', /^Seabourn /, 'Ships of Seabourn Cruise Line'],
  [/^viking( ocean)?( cruises)?$/i, 'Viking', /^Viking /, null],
  [/^oceania( cruises)?$/i, 'Oceania Cruises', /^(Marina|Riviera|Insignia|Sirena|Regatta|Nautica|Vista|Allura)$/, null],
  [/^(regent( seven seas)?( cruises)?|rssc)$/i, 'Regent Seven Seas Cruises', /^Seven Seas /, null],
  [/^silversea( cruises)?$/i, 'Silversea', /^Silver /, null],
  // no Wikipedia category for this line: a list of its ships' articles instead
  [/^margaritaville( at sea)?$/i, 'Margaritaville at Sea', /^Margaritaville/, ['Margaritaville at Sea Paradise', 'Margaritaville at Sea Islander']],
  [/^explora( journeys)?$/i, 'Explora Journeys', /^Explora /, null],
];
const cleanShipTitle = t => t.replace(/^(MS|MV|SS|RMS|GTS|MSC|MTS)\s+(?=\S)/, m => m.trim() === 'MSC' ? m : '').replace(/\s*\(ship\)$/i, '').trim();
const fleetCache = new Map();
// Forgiving ship search: "Canival breeze" finds Carnival Breeze. The fleet ship whose name is closest to what was
// typed, if it's within about one typo in five letters (and the name is long enough that this can't match by chance).
function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]; row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const old = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = old;
    }
  }
  return row[b.length];
}
function fuzzyShip(q, bare) {
  const want = bare(q);
  if (want.length < 8) return null;
  let best = null;
  for (const s of fleet) {
    const d = Math.min(editDistance(want, bare(s.name)), editDistance(want, bare(s.title || s.name)));
    if (d <= Math.max(1, Math.floor(want.length * 0.2)) && (!best || d < best.d)) best = { s, d };
  }
  return best && best.s;
}

async function cruiseFleet(category, pattern) {
  if (!category) return [];
  if (Array.isArray(category)) return category.map(title => ({ name: cleanShipTitle(title), title })); // a fixed list of ship articles
  const c = fleetCache.get(category);
  if (c && Date.now() - c.at < 86400000) return c.list;
  const r = await get('https://en.wikipedia.org/w/api.php?action=query&list=categorymembers&cmtype=page&cmlimit=200&format=json&cmtitle='
    + encodeURIComponent('Category:' + category), 10000);
  if (r.status !== 200) return c ? c.list : [];
  const seen = new Set(), list = [];
  for (const { title } of JSON.parse(r.body).query?.categorymembers || []) {
    if (/\(\d{4}\)/.test(title) || /^(Template|List) /i.test(title)) continue; // historic ships and lists
    const name = cleanShipTitle(title);
    if (!pattern.test(name) || seen.has(name.toUpperCase())) continue;
    seen.add(name.toUpperCase());
    list.push({ name, title });
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  fleetCache.set(category, { at: Date.now(), list });
  return list;
}
async function brandSearch(q) {
  const brand = CRUISE_BRANDS.find(([re]) => re.test(q.trim()));
  if (!brand) return null;
  const [, line, pattern, category] = brand, out = [];
  const titleCase = s => s.toLowerCase().replace(/\b\w/g, c => c.toUpperCase()).replace(/\bMsc\b/, 'MSC').replace(/\bAida/, 'AIDA');
  const live = [...ships.values()].filter(s => s.lat != null && s.name && (!s.type || (s.type >= 60 && s.type <= 69)) && pattern.test(titleCase(s.name)));
  for (const s of live) out.push({ ship: s.mmsi, lat: s.lat, lon: s.lon, zoom: 12, label: `🚢 ${titleCase(s.name)} · live now` });
  try {
    const liveNames = new Set(live.map(s => s.name.toUpperCase()));
    for (const f of await cruiseFleet(category, pattern)) {
      if (liveNames.has(f.name.toUpperCase())) continue;
      const known = fleet.find(x => x.title === f.title), last = known && lastSeenInfo(known.mmsi);
      out.push(last ? { ship: known.mmsi, lastSeen: last, name: f.name, imo: known.imo, label: `🚢 ${f.name} · last seen ${last.ago}` }
        : { findTitle: f.title, name: f.name, label: `🚢 ${f.name} · find it` });
    }
  } catch (e) {}
  if (!out.length) out.push({ info: true, label: `No ${line} ships on the map right now. Type a ship's full name, like "${line === 'Viking' ? 'Viking Star' : line.split(' ')[0] + ' ...'}"` });
  return out;
}

// ---------- Jump to: find any place in the world for the map's search box ----------
// A 3-4 letter airport code ("MIA", "KJFK", "NAS") goes straight to the airport (OurAirports list); anything else
// is a worldwide OpenStreetMap search ("Miami", "NYC", "Nassau, Bahamas"). Only runs when someone searches.
async function placeSearch(q) {
  const out = [], code = q.trim().toUpperCase();
  const brand = await brandSearch(q); // a cruise line name lists its ships
  if (brand) return brand;
  // a tail number ("N1932K", "G-EUPT") or hex code: the plane finder, plus an airfield with that code if there is one
  if (looksLikeTail(q)) {
    out.push({ plane: code.replace(/\s+/g, ''), label: `✈ Find the plane ${code}` });
    try {
      await loadAirports();
      const a = airports.find(r => r[1] === code || r[2] === code);
      if (a) out.push({ lat: a[4], lon: a[5], label: `✈ ${a[3]} (${a[2] || a[1]})${a[7] ? ', ' + a[7] : ''}`, zoom: 12 });
    } catch (e) {}
    return out;
  }
  // ships: one already on the map whose name matches, else one from the cruise watch's fleet list (any capitals),
  // else a ship Wikipedia knows by that name (Cruise Finder)
  if (code.length >= 4) {
    for (const sh of ships.values()) {
      if (sh.lat != null && sh.name && sh.name.toUpperCase().includes(code) && out.length < 3)
        out.push({ ship: sh.mmsi, lat: sh.lat, lon: sh.lon, label: `🚢 ${sh.name} (live now)`, zoom: 12 });
    }
    if (!out.length && /[A-Z]{3}/.test(code) && /\s/.test(code)) {
      const bare = s => s.toUpperCase().replace(/^(MS|MV|SS|RMS)\s+/, '').replace(/\s+/g, ' ').trim();
      const known = fleet.find(s => bare(s.name) === bare(q) || bare(s.title) === bare(q)) || fuzzyShip(q, bare);
      // Wikipedia titles are case-sensitive after the first letter: "Carnival pride" -> "Carnival Pride"
      const titled = q.trim().replace(/\s+/g, ' ').replace(/\b[a-z]/g, c => c.toUpperCase());
      const id = known ? { title: known.title || known.name, mmsi: known.mmsi, imo: known.imo } : await shipIds(titled);
      if (id) {
        const sh = isLiveShip(id.mmsi), last = lastSeenInfo(id.mmsi);
        out.push(sh ? { ship: id.mmsi, lat: sh.lat, lon: sh.lon, label: `🚢 ${sh.name || id.title} (live now)`, zoom: 12 }
          : last ? { ship: id.mmsi, lastSeen: last, name: id.title, imo: id.imo, label: `🚢 ${id.title} · last seen ${last.ago}` }
          : { ship: id.mmsi, find: true, name: id.title, imo: id.imo, label: `🚢 Find ${id.title} (ship)` });
      }
    }
    if (out.length) return out; // a ship name: go straight to it rather than listing look-alike places
  }
  if (/^[A-Z0-9]{3,4}$/.test(code)) {
    try {
      await loadAirports();
      const rank = { large_airport: 0, medium_airport: 1, small_airport: 2, seaplane_base: 3, heliport: 4 };
      const a = airports.filter(r => r[2] === code || r[1] === code).sort((x, y) => rank[x[0]] - rank[y[0]])[0];
      if (a) out.push({ lat: a[4], lon: a[5], label: `✈ ${a[3]} (${a[2] || a[1]})${a[7] ? ', ' + a[7] : ''}`, zoom: 12 });
    } catch (e) {}
  }
  const r = await get('https://nominatim.openstreetmap.org/search?format=json&limit=5&q=' + encodeURIComponent(q), 8000);
  if (r.status !== 200) {
    if (out.length) return out;
    throw new Error('Place search is unavailable right now (HTTP ' + r.status + ')');
  }
  for (const h of JSON.parse(r.body)) {
    const parts = String(h.display_name || '').split(', ');
    const label = parts.length > 3 ? [parts[0], ...parts.slice(-2)].join(', ') : parts.join(', '); // "Miami, Florida, United States"
    const b = (h.boundingbox || []).map(Number); // south, north, west, east
    out.push({ lat: +h.lat, lon: +h.lon, label, bbox: b.length === 4 && b.every(isFinite) ? b : null });
  }
  return out.slice(0, 6);
}

// ---------- place search for Settings ----------
// A US ZIP code ("33606" or "33606-1234") goes to Zippopotam.us, which knows every ZIP's town and centre;
// anything else is an address search on OpenStreetMap Nominatim (US only), returning up to 5 matches.
// With a current home, address matches near it are preferred and listed closest first
// (so "100 Main St Clearwater" finds the one in Florida, not Nebraska).
async function geocode(q, near) {
  const zip = q.match(/^(\d{5})(?:-\d{4})?$/);
  if (zip) {
    try {
      const r = await get('https://api.zippopotam.us/us/' + zip[1], 8000);
      const p = r.status === 200 && JSON.parse(r.body).places?.[0];
      if (p) return { zip: true, results: [{ lat: +p.latitude, lon: +p.longitude, label: `${p['place name']}, ${p['state abbreviation']} ${zip[1]}` }] };
    } catch (e) {}
  }
  const bias = near ? `&viewbox=${near[1] - 1.5},${near[0] + 1.5},${near[1] + 1.5},${near[0] - 1.5}` : '';
  const r = await get('https://nominatim.openstreetmap.org/search?format=json&limit=5&countrycodes=us&addressdetails=1' + bias + '&'
    + (zip ? 'postalcode=' + zip[1] : 'q=' + encodeURIComponent(q)), 8000);
  if (r.status !== 200) throw new Error('Address search is unavailable right now (HTTP ' + r.status + ')');
  const results = JSON.parse(r.body).map(h => {
    const a = h.address || {};
    const street = [a.house_number, a.road].filter(Boolean).join(' ');
    const town = a.city || a.town || a.village || a.hamlet || a.suburb || a.county;
    const label = [street, town, [a.state, a.postcode].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    return { lat: +h.lat, lon: +h.lon, label: label || h.display_name };
  });
  if (near) results.sort((a, b) => distMi(near, [a.lat, a.lon]) - distMi(near, [b.lat, b.lon]));
  return { zip: !!zip, results };
}

const readBody = req => new Promise(resolve => { let s = ''; req.on('data', d => s += d); req.on('end', () => resolve(s)); });

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

const MIRROR_SKIP = ['skyAnnounced', 'skyTraySync']; // the page's running notes, not choices: they change every few seconds
let clientLogAt = 0, clientLogCount = 0;
const isLocalReq = req => /^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress || '');
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    // With network access on, other devices can watch but not change anything: settings, favorites, updates,
    // the debug log and the tray's controls stay with this PC.
    if (!isLocalReq(req) && (req.method !== 'GET' || /^\/api\/(debuglog|update|alerts)/.test(url.pathname)))
      return send(res, 403, '{"error":"Only the PC running the app can change this"}');
    // Another website open in the browser must not be able to drive the app. A browser names the page that sent a
    // request in Origin (on anything but a plain GET) and marks it cross-site in Sec-Fetch-Site; the app's own page
    // has the same host as the request, and the tray helper sends neither.
    // A website can point a name it owns at this PC and so pose as the app's own page. Answer only under the app's
    // real names: localhost, a plain number address (a website's name can never be one), or this PC's name.
    const host = (req.headers.host || '').replace(/:\d+$/, '').toLowerCase(), pc = require('os').hostname().toLowerCase();
    if (host && !/^(localhost|[\d.]+|\[[0-9a-f:.]+\])$/.test(host) && host !== pc && host !== pc + '.local')
      return send(res, 403, '{"error":"Open the app at http://localhost or by this PC\'s address"}');
    const origin = req.headers.origin, isApi = url.pathname.startsWith('/api/');
    if ((req.method !== 'GET' && origin && origin.replace(/^https?:\/\//, '') !== req.headers.host) || (isApi && req.headers['sec-fetch-site'] === 'cross-site'))
      return send(res, 403, '{"error":"Requests from other websites are not allowed"}');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return send(res, 200, indexHtml(), 'text/html; charset=utf-8');
    }
    if (Object.hasOwn(LIB, url.pathname)) return send(res, 200, appFile(url.pathname.slice(1)), LIB[url.pathname]);
    if (url.pathname === '/api/debuglog') {
      // ?email=1 (POST): open an email with it attached; otherwise download it
      if (req.method === 'POST') return send(res, 200, JSON.stringify({ ok: true, file: emailDebugReport() }));
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="PorchRadar-debug-log.txt"` });
      return res.end(debugReport());
    }
    if (url.pathname === '/api/prefs') {
      if (req.method === 'POST') { // the dashboard's list of settings
        const list = JSON.parse(await readBody(req) || '[]');
        if (Array.isArray(list)) {
          settings.pagePrefs = list.slice(0, 200).filter(p => p && /^[A-Za-z0-9_-]{1,40}$/.test(p.key)).map(p => ({
            key: p.key, label: String(p.label || p.key).slice(0, 60), group: String(p.group || 'Settings').slice(0, 30), type: p.type,
            options: Array.isArray(p.options) ? p.options.slice(0, 60).map(o => [String(o[0]).slice(0, 80), String(o[1]).slice(0, 80)]) : undefined,
            min: p.min, max: p.max, step: p.step, unit: String(p.unit || '').slice(0, 6), scale: +p.scale || 1, value: p.value }));
          saveSettings();
        }
        return send(res, 200, '{"ok":true}');
      }
      return send(res, 200, JSON.stringify({ prefs: [...(settings.pagePrefs || []), ...appPrefs()] }));
    }
    if (url.pathname === '/api/speaker' && req.method === 'POST') {
      // Only one dashboard page should speak and chime, however many are open (tabs, windows, phones). Each page asks
      // every few seconds; the one holding the lease is "the speaker". A visible page beats a hidden one, and one on
      // this PC beats one on another device; otherwise the first page keeps it until it stops asking (8 s).
      const b = JSON.parse(await readBody(req) || '{}'), now = Date.now(), id = String(b.id || '').slice(0, 40);
      const score = (b.vis ? 2 : 0) + (isLocalReq(req) ? 1 : 0);
      if (b.vis && isLocalReq(req)) dashSeen = now;
      if (id && (!speaker || speaker.id === id || now - speaker.at > 8000 || score > speaker.score)) speaker = { id, at: now, score };
      return send(res, 200, JSON.stringify({ owner: !!id && speaker.id === id }));
    }
    if (url.pathname === '/api/alerts') { // the tray helper asks every 2 s: what to show as a Windows notification
      const since = Number(url.searchParams.get('since')) || 0;
      return send(res, 200, JSON.stringify({ seq: alertSeq, alerts: since ? trayAlerts.filter(x => x.seq > since && Date.now() - x.at < 30000) : [] }));
    }
    if (url.pathname === '/api/mirror') { // this PC's copy of the dashboard's saved choices (the page's save() in index.html)
      if (!isLocalReq(req)) return send(res, 403, '{}'); // phones and tablets keep their own
      for (const k of MIRROR_SKIP) if (settings.mirror) delete settings.mirror[k];
      if (req.method === 'POST') {
        const b = JSON.parse(await readBody(req) || '{}');
        settings.mirror = settings.mirror || {};
        for (const [k, v] of Object.entries(b)) if (/^sky\w{1,60}$/.test(k) && !MIRROR_SKIP.includes(k) && typeof v === 'string' && v.length < 20000) settings.mirror[k] = v;
        saveSettings();
        return send(res, 200, '{"ok":true}');
      }
      return send(res, 200, JSON.stringify(settings.mirror || {}));
    }
    if (url.pathname === '/api/reset' && req.method === 'POST') {
      // Settings > More > Reset settings to default: every option back to how a fresh install starts. Home, office,
      // accounts, the ship key, cruise lines and favorites are kept unless "everything" is asked for.
      const b = JSON.parse(await readBody(req) || '{}');
      const keep = b.everything ? [] : ['home', 'homeLabel', 'homeName', 'office', 'faUser', 'faUserOwn', 'localRx', 'localRxAuto', 'startZoom', 'contact', 'aisKey', 'aishubUser', 'aeroKey', 'aeroCap', 'aeroUsage', 'openaipKey', 'cartoKey', 'acarsHub', 'acarsAuto', 'openskyId', 'openskySecret', 'cruiseLines', 'favorites'];
      const wasLan = !!settings.lanAccess;
      settings = Object.fromEntries(Object.entries(settings).filter(([k]) => keep.includes(k)));
      saveSettings();
      console.log('Settings reset to default' + (b.everything ? ', including home, accounts and favorites' : ''));
      if (wasLan) setTimeout(relisten, 500);
      if (b.everything) { setTimeout(aisRefresh, 500); setTimeout(watchConnect, 1000); }
      return send(res, 200, '{"ok":true}');
    }
    if (url.pathname === '/api/prefs/set' && req.method === 'POST') { // picked in the tray menu
      const b = JSON.parse(await readBody(req) || '{}');
      return send(res, setPref(String(b.key || ''), b.value) ? 200 : 400, '{"ok":true}');
    }
    if (url.pathname === '/api/prefs/changes') {
      const since = Number(url.searchParams.get('since'));
      return send(res, 200, JSON.stringify({ seq: prefSeq, now: Date.now(), changes: trayChanges.filter(c => since < 0 || c.seq > since || since > prefSeq) }));
    }
    if (url.pathname === '/api/clientlog' && req.method === 'POST') {
      // errors from the dashboard page, for the debug log (at most a few a minute)
      if ((clientLogCount = Date.now() - clientLogAt > 60000 ? 0 : clientLogCount + 1) < 10) {
        if (!clientLogCount) clientLogAt = Date.now();
        debugLog('PAGE', String(await readBody(req)).slice(0, 2000));
      }
      return send(res, 200, '{"ok":true}');
    }
    if (url.pathname === '/api/aircraft') {
      if (!latest || Date.now() - latest.at > (settings.localRx || rxFound ? 1000 : FEED_MS)) await refreshShared();
      return send(res, 200, latest.body);
    }
    if (url.pathname === '/api/shipinfo') {
      const name = (url.searchParams.get('name') || '').trim();
      return send(res, 200, JSON.stringify(/^[A-Za-z0-9 .'&-]{2,60}$/.test(name) ? await shipWiki(name) : null));
    }
    if (url.pathname === '/api/area') {
      const n = k => Number(url.searchParams.get(k));
      const lat = n('lat'), lon = n('lon'), nm = Math.round(Math.min(250, Math.max(10, n('nm') || 40)));
      if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return send(res, 400, '{"error":"bad position"}');
      return send(res, 200, JSON.stringify(await areaAircraft(lat, lon, nm)));
    }
    if (url.pathname === '/api/ships') {
      // ?explore=south,west,north,east adds the area being looked at; ?explore=off stops it
      const ex = url.searchParams.get('explore');
      if (ex === 'off') setAisExplore(null);
      else if (ex) {
        const [s0, w0, n0, e0] = ex.split(',').map(Number);
        if ([s0, w0, n0, e0].every(isFinite) && n0 > s0 && e0 > w0) {
          // at most about 4 x 6 degrees, around the middle of what was asked for
          const cy = (s0 + n0) / 2, cx = (w0 + e0) / 2, hy = Math.min(2, (n0 - s0) / 2), hx = Math.min(3, (e0 - w0) / 2);
          const r4 = v => +v.toFixed(2);
          setAisExplore([[r4(Math.min(90, cy + hy)), r4(cx - hx)], [r4(Math.max(-90, cy - hy)), r4(cx + hx)]]);
        }
      }
      const live = ais.status === 'live' || aishub.ok;
      return send(res, 200, JSON.stringify({ keySet: !!aisKey() || !!aishubUser(), status: live ? 'live' : aisKey() ? ais.status : 'connecting',
        error: live ? null : ais.error || aishub.error, aishub: aishubUser() ? { ok: aishub.ok, error: aishub.error, at: aishub.at, ships: aishub.n } : null,
        watch: { ships: watchSet.size, seen: Object.keys(lastSeen).filter(k => watchSet.has(k)).length },
        ships: [...ships.values()].filter(x => x.lat != null) }));
    }
    if (url.pathname === '/api/fastats') return send(res, 200, JSON.stringify(await faStats()));
    // Quit from the tray icon: only from this PC, and the custom header keeps other web pages from triggering it
    if (url.pathname === '/api/quit' && req.method === 'POST') {
      const local = /^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress || '');
      if (!local || req.headers['x-ft-tray'] !== '1') return send(res, 403, '{"error":"forbidden"}');
      send(res, 200, '{"ok":true}');
      saveLog(); saveLastSeen(); savePlanesSeen(); savePasses();
      return setTimeout(() => process.exit(0), 300);
    }
    if (url.pathname === '/api/open' && req.method === 'POST') {
      // the tray icon's "Open": the dashboard in the normal browser
      const local = /^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress || '');
      if (!local || req.headers['x-ft-tray'] !== '1') return send(res, 403, '{"error":"forbidden"}');
      openDashboard();
      return send(res, 200, '{"ok":true}');
    }
    const tk = url.pathname.match(/^\/api\/track\/([0-9a-f~]{6,7})$/i);
    if (tk) return send(res, 200, JSON.stringify({ points: trackHist.get(tk[1].toLowerCase()) || [] }));
    if (url.pathname === '/api/settings') {
      // Everything personal lives here (settings.json next to the app), so each person sets up their own copy.
      if (req.method === 'POST') {
        const b = JSON.parse(await readBody(req));
        const pt = p => Array.isArray(p) && isFinite(p[0]) && isFinite(p[1]) ? [+p[0], +p[1]] : null;
        if ('home' in b && pt(b.home)) settings.home = pt(b.home);
        if ('homeLabel' in b) settings.homeLabel = String(b.homeLabel || '').slice(0, 120);
        if ('homeName' in b) settings.homeName = String(b.homeName || '').slice(0, 40);
        if ('office' in b) settings.office = b.office && pt(b.office.pos)
          ? { name: String(b.office.name || 'Office').slice(0, 40), pos: pt(b.office.pos), label: String(b.office.label || '').slice(0, 120) } : null;
        if ('faUser' in b && /^[A-Za-z0-9_.-]{0,40}$/.test(b.faUser || '')) { settings.faUser = b.faUser || ''; settings.faUserOwn = true; faCache = null; }
        if ('localRx' in b) { const v = await localRxBase(b.localRx); if (v !== null) { settings.localRx = v; rxUrl = null; rxFound = null; rxStatus = { ok: false }; if (!v) setTimeout(findReceiver, 500); } }
        if ('startZoom' in b && [0, 1, 2, 3].includes(+b.startZoom)) settings.startZoom = +b.startZoom; // Settings > Look > Start zoom, for every browser
        if ('localRxAuto' in b) { settings.localRxAuto = !!b.localRxAuto; if (!settings.localRxAuto) rxFound = null; else setTimeout(findReceiver, 500); }
        if ('contact' in b) settings.contact = String(b.contact || '').slice(0, 100);
        if ('cruiseLines' in b) {
          settings.cruiseLines = Array.isArray(b.cruiseLines) ? b.cruiseLines.filter(n => CRUISE_BRANDS.some(x => x[1] === n)) : undefined;
          setTimeout(watchRefresh, 500);
        }
        if ('aisKey' in b) { settings.aisKey = String(b.aisKey || '').trim().slice(0, 100); setTimeout(watchConnect, 2000); }
        if ('aishubUser' in b && /^[A-Za-z0-9_.@-]{0,60}$/.test(b.aishubUser || '')) { const changed = (b.aishubUser || '') !== aishubUser(); settings.aishubUser = b.aishubUser || ''; if (changed) setTimeout(aishubPoll, 1000); }
        if ('aeroKey' in b) { settings.aeroKey = String(b.aeroKey || '').trim().slice(0, 100); aeroCache.clear(); }
        if ('acarsHub' in b) { const v = await localRxBase(b.acarsHub); if (v !== null) { settings.acarsHub = v; acarsFails = 0; clearTimeout(acarsTimer); acarsTimer = setTimeout(acarsConnect, 500); } }
        if ('acarsAuto' in b) { settings.acarsAuto = !!b.acarsAuto; acarsFails = 0; clearTimeout(acarsTimer); acarsTimer = setTimeout(acarsConnect, 500); }
        if ('cartoKey' in b) settings.cartoKey = String(b.cartoKey || '').trim().slice(0, 100);
        if ('openaipKey' in b) settings.openaipKey = String(b.openaipKey || '').trim().slice(0, 100);
        if ('aeroCap' in b) { const n = Math.round(Number(b.aeroCap)); if (Number.isFinite(n) && n >= 0) settings.aeroCap = Math.min(n, 1000000); }
        if ('openskyId' in b) { settings.openskyId = String(b.openskyId || '').trim().slice(0, 100); osToken = osLast = null; osBlockedUntil = 0; }
        if ('openskySecret' in b) { settings.openskySecret = String(b.openskySecret || '').trim().slice(0, 100); osToken = osLast = null; osBlockedUntil = 0; }
        if ('bgAlerts' in b) settings.bgAlerts = !!b.bgAlerts;
        if ('lanAccess' in b &&!!b.lanAccess !== !!settings.lanAccess) { settings.lanAccess = !!b.lanAccess; setTimeout(relisten, 500); }
        saveSettings();
        aisRefresh();
        latest = null; // next page poll fetches for the new location
        lastPublic = null;
        await refreshAircraft().catch(() => {});
      }
      return send(res, 200, JSON.stringify({
        home: settings.home || null, homeLabel: settings.homeLabel || '', homeName: settings.homeName || '', office: settings.office || null,
        faUser: faUser(), contact: contactSetting() || '',
        startZoom: settings.startZoom ?? null, localRx: settings.localRx || '', localRxAuto: settings.localRxAuto !== false, localRxStatus: rxStatus,
        cruiseLines: Array.isArray(settings.cruiseLines) ? settings.cruiseLines : null,
        cruiseLineOptions: CRUISE_BRANDS.filter(x => x[3]).map(x => x[1]), // lines with a fleet list to watch
        aeroUsed: aeroUsage().n, aeroCap: aeroCap(),
        acarsHub: settings.acarsHub || '', acarsAuto: settings.acarsAuto !== false, acars: acarsStatus,
        cartoSet: !!settings.cartoKey, cartoHint: settings.cartoKey && isLocalReq(req) ? '••••' + settings.cartoKey.slice(-4) : '',
        openaipSet: !!settings.openaipKey, openaipHint: settings.openaipKey && isLocalReq(req) ? '••••' + settings.openaipKey.slice(-4) : '',
        aeroKeySet: !!settings.aeroKey, aeroKeyHint: settings.aeroKey && isLocalReq(req) ? '••••' + settings.aeroKey.slice(-4) : '',
        openskySet: openskyKeySet(), openskyHint: settings.openskyId && isLocalReq(req) ? '••••' + settings.openskyId.slice(-4) : '',
        aishubUser: aishubUser(), aisKeySet: !!aisKey(), aisKeyHint: aisKey() && isLocalReq(req) ? '••••' + aisKey().slice(-4) : '',
        bgAlerts: settings.bgAlerts !== false,
        lanAccess: !!settings.lanAccess, lanUrls: lanUrls(), thisPc: isLocalReq(req),
        localUrl: `http://localhost:${PORT}`, networkUrls: isLocalReq(req) ? networkUrls() : [],
      }));
    }
    if (url.pathname === '/api/version') return send(res, 200, JSON.stringify({ ...VERSION, exe: !!sea }));
    if (url.pathname === '/api/update') {
      if (req.method === 'POST') {
        const b = JSON.parse((await readBody(req)) || '{}');
        if ('autoUpdate' in b) { settings.autoUpdate = !!b.autoUpdate; saveSettings(); }
        if (b.check) await checkForUpdate();
        if (b.install) applyUpdate().catch(() => {});
      }
      return send(res, 200, JSON.stringify({ current: VERSION, exe: !!sea, autoUpdate: autoUpdate(), repo: REPO, ...updateState }));
    }
    if (url.pathname === '/api/photos') { // more photos of one plane (the overhead close-up's photo strip)
      const hex = (url.searchParams.get('hex') || '').toLowerCase(), reg = (url.searchParams.get('reg') || '').toUpperCase();
      if (!/^[0-9a-f]{6}$/.test(hex) || !/^[A-Z0-9-]{0,10}$/.test(reg)) return send(res, 400, '[]');
      return send(res, 200, JSON.stringify(await morePhotos(photoReg(reg), hex)));
    }
    if (url.pathname === '/api/log') return send(res, 200, JSON.stringify(logSummary()));
    if (url.pathname === '/api/log.csv') { // today's log as a spreadsheet file (Today's log > CSV)
      const q = v => '"' + String(v ?? '').replace(/"/g, '""') + '"', t = ms => ms ? new Date(ms).toLocaleTimeString() : '';
      const rows = Object.entries(log.planes).sort((x, y) => x[1].first - y[1].first).map(([hex, p]) =>
        [hex.toUpperCase(), p.f, p.r, p.t, p.d, p.o, t(p.first), t(p.last), p.cd, p.cda, p.gs, p.alt, p.la, p.m & 1 ? 'yes' : '', p.nt ? 'yes' : ''].map(q).join(','));
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="PorchRadar-log-${log.day}.csv"` });
      return res.end('\ufeffHex,Flight,Registration,Type code,Type,Owner,First seen,Last seen,Closest (mi),Altitude at closest (ft),Top speed (kt),Top altitude (ft),Lowest within 2 mi (ft),Military,First of its type\r\n' + rows.join('\r\n'));
    }
    if (url.pathname === '/api/trails') { // where every plane has been in the last N minutes (map trails and replay)
      const since = Date.now() - Math.min(180, Math.max(1, +url.searchParams.get('mins') || 60)) * 60e3, planes = {};
      for (const [hex, lat, lon, alt, t, label] of posLog) {
        if (t < since) continue;
        const p = planes[hex] || (planes[hex] = { f: label, p: [] });
        if (label) p.f = label;
        p.p.push([lat, lon, alt, t]);
      }
      return send(res, 200, JSON.stringify({ now: Date.now(), planes }));
    }
    const rg = url.pathname.match(/^\/api\/registry\/([A-Z0-9-]{2,10})$/i);
    if (rg) return send(res, 200, JSON.stringify(registry(rg[1].toUpperCase().replace(/-/g, ''))));
    if (url.pathname === '/api/home' && req.method === 'POST') {
      // the page tells us where home is, so the daily log's "closest pass" uses the right spot
      const h = JSON.parse(await readBody(req));
      if (isFinite(h.lat) && isFinite(h.lon)) { settings.home = [+h.lat, +h.lon]; saveSettings(); aisRefresh(); }
      return send(res, 200, '{"ok":true}');
    }
    if (url.pathname === '/api/findship') {
      const mmsi = String(url.searchParams.get('mmsi') || '');
      if (!/^\d{9}$/.test(mmsi)) return send(res, 400, '{"error":"bad MMSI"}');
      if (!aisKey()) return send(res, 200, '{"status":"nokey"}');
      findShip(mmsi);
      const sh = isLiveShip(mmsi), last = lastSeenInfo(mmsi);
      return send(res, 200, JSON.stringify(sh ? { status: 'found', ship: sh }
        : last ? { status: 'lastseen', last }
        : { status: 'searching', seconds: Math.round((Date.now() - finder.started) / 1000), connected: !!finder.ws && finder.ws.readyState === 1, confirmed: finder.confirmed, heard: finder.heard }));
    }
    if (url.pathname === '/api/places') {
      const q = (url.searchParams.get('q') || '').trim().slice(0, 120);
      return send(res, 200, JSON.stringify(q ? await placeSearch(q) : []));
    }
    if (url.pathname === '/api/geocode') {
      // ZIP code or address -> up to 5 places to choose from. Only runs when someone clicks Search in Settings.
      const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
      const near = (url.searchParams.get('near') || '').split(',').map(Number);
      return send(res, 200, JSON.stringify(q ? await geocode(q, near.length === 2 && near.every(isFinite) ? near : settings.home) : { results: [] }));
    }
    if (url.pathname === '/api/airports') {
      await loadAirports();
      const q = k => Number(url.searchParams.get(k));
      return send(res, 200, JSON.stringify(airportsNear(q('lat'), q('lon'), Math.min(q('r') || 40, 150))));
    }
    if (url.pathname === '/api/rx/test' && req.method === 'POST') { // Settings > Feeder > Test receiver: read it once now and report
      const b = JSON.parse((await readBody(req)) || '{}');
      const base = b.addr ? await localRxBase(b.addr) : (settings.localRx || rxFound || '');
      if (base === null) return send(res, 200, JSON.stringify({ ok: false, error: 'That address is not on your home network' }));
      if (!base) return send(res, 200, JSON.stringify({ ok: false, error: 'No receiver set or found yet. Enter its address above.' }));
      const t0 = Date.now(), tries = rxTries(base);
      let hit = null;
      for (const u of tries) {
        try { const r = await get(u, 3000); if (r.status === 200) { const j = JSON.parse(r.body); if (Array.isArray(j.aircraft)) { hit = { u, j }; break; } } } catch (e) {}
      }
      if (!hit) return send(res, 200, JSON.stringify({ ok: false, error: `No receiver data at ${base}`, tried: tries }));
      const pos = hit.j.aircraft.filter(a => a.lat != null && (a.seen_pos ?? 99) < 60), h = settings.home;
      const far = h && pos.length ? Math.max(...pos.map(a => distMi(h, [a.lat, a.lon]))) / 1.15078 : null;
      return send(res, 200, JSON.stringify({ ok: true, url: hit.u, ms: Date.now() - t0, total: hit.j.aircraft.length, withPos: pos.length,
        mlat: pos.filter(a => Array.isArray(a.mlat) && a.mlat.length).length, farthestNm: far, inUse: base === (settings.localRx || rxFound),
        live: rxStats && Date.now() - rxStats.at < 10000 ? rxStats : null }));
    }
    if (url.pathname === '/api/aero') { // the real flight plan from FlightAware, when the user saved a key
      const id = (url.searchParams.get('ident') || '').trim().toUpperCase();
      if (!settings.aeroKey) return send(res, 200, '{"error":"nokey"}');
      if (!/^[A-Z0-9]{2,8}$/.test(id)) return send(res, 400, '{"error":"bad flight"}');
      return send(res, 200, JSON.stringify(await aeroFlight(id).catch(e => ({ error: 'FlightAware not reachable' }))));
    }
    if (url.pathname === '/api/whatsnew') { // the notes of the latest releases, from GitHub, kept for an hour
      if (!whatsNew || Date.now() - whatsNew.at > 3600e3) {
        const r = await get(`https://api.github.com/repos/${REPO}/releases?per_page=8`, 10000);
        if (r.status !== 200) return send(res, 502, '{"error":"GitHub did not answer"}');
        whatsNew = { at: Date.now(), list: JSON.parse(r.body).map(x => ({ build: buildOf(x.tag_name), date: (x.published_at || '').slice(0, 10), notes: (x.body || '').slice(0, 1500) })) };
      }
      return send(res, 200, JSON.stringify(whatsNew.list));
    }
    if (url.pathname === '/api/artcc') { // which air traffic control center is over a spot
      const lat = Number(url.searchParams.get('lat')), lon = Number(url.searchParams.get('lon'));
      if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return send(res, 400, '{"error":"bad position"}');
      return send(res, 200, JSON.stringify(await artccAt(lat, lon)));
    }
    if (url.pathname === '/api/tfrs') return send(res, 200, JSON.stringify(await tfrs()));
    if (url.pathname === '/api/faa/download' && req.method === 'POST') { downloadFaa(); return send(res, 200, JSON.stringify(faaDl)); }
    if (url.pathname === '/api/faa/status') { const f = loadFaa(); return send(res, 200, JSON.stringify({ ...faaDl, loaded: !!f, built: f ? f.built : null, dataDate: f ? f.fileDate : null })); }
    if (url.pathname === '/api/airspace') return send(res, 200, JSON.stringify(airspace()));
    if (url.pathname === '/api/acars') { // a plane's recent ACARS messages from the user's ACARS Hub, newest first
      const q = k => String(url.searchParams.get(k) || '').trim().slice(0, 12);
      return send(res, 200, JSON.stringify({ ok: acarsStatus.ok, messages: acarsFor(q('hex'), q('tail'), q('flight')) }));
    }
    const carto = url.pathname.match(/^\/api\/carto\/(voyager|positron|darkmatter)\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})@2x\.png$/);
    if (carto) { // CARTO basemaps, passed through so the key stays in settings.json (without one CARTO marks its tiles "API key required")
      const path = { voyager: "rastertiles/voyager", positron: "light_all", darkmatter: "dark_all" }[carto[1]];
      const tile = `https://basemaps.cartocdn.com/${path}/${carto[2]}/${carto[3]}/${carto[4]}@2x.png`;
      let r = await get(tile + (settings.cartoKey ? "?key=" + encodeURIComponent(settings.cartoKey) : ""), 10000).catch(() => null);
      if (settings.cartoKey && r?.status !== 200) r = await get(tile, 10000).catch(() => null); // a refused key must not blank the map: CARTO still serves the tile without one
      if (!r || r.status !== 200) return send(res, r?.status === 403 || r?.status === 401 ? 403 : 502, "");
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=86400" });
      return res.end(r.body);
    }
    const aip = url.pathname.match(/^\/api\/openaip\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.png$/);
    if (aip) { // openAIP airspace tiles, passed through so the key stays in settings.json
      if (!settings.openaipKey) return send(res, 404, '');
      const r = await get(`https://api.tiles.openaip.net/api/data/openaip/${aip[1]}/${aip[2]}/${aip[3]}.png?apiKey=${encodeURIComponent(settings.openaipKey)}`, 10000).catch(() => null);
      if (!r || r.status !== 200) return send(res, r?.status === 403 || r?.status === 401 ? 403 : 502, '');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' });
      return res.end(r.body);
    }
    if (url.pathname === '/api/metars') {
      // ?bbox=south,west,north,east, rounded out to whole degrees and capped at about 8 x 10 degrees
      const [s, w, n, e] = (url.searchParams.get('bbox') || '').split(',').map(Number);
      if (![s, w, n, e].every(isFinite) || n <= s || e <= w) return send(res, 400, '{"error":"bad area"}');
      const cy = (s + n) / 2, cx = (w + e) / 2, hy = Math.min(4, (n - s) / 2), hx = Math.min(5, (e - w) / 2);
      const box = [Math.floor(Math.max(-90, cy - hy)), Math.floor(cx - hx), Math.ceil(Math.min(90, cy + hy)), Math.ceil(cx + hx)];
      return send(res, 200, JSON.stringify(await metarsIn(...box)));
    }
    if (url.pathname === '/api/findplane') return send(res, 200, JSON.stringify(await findPlane(url.searchParams.get('q'))));
    if (url.pathname === '/api/favorites') {
      if (req.method === 'POST') {
        const b = JSON.parse(await readBody(req) || '{}');
        try {
          if (b.remove) removeFavorite(String(b.remove).toLowerCase());
          else if (b.note !== undefined && b.hex) setFavoriteNote(String(b.hex).toLowerCase(), b.note);
          else await addFavorite(b.add, b.note);
        } catch (e) { return send(res, 400, JSON.stringify({ error: e.message })); }
      }
      return send(res, 200, JSON.stringify(favoritesOut()));
    }
    if (url.pathname === '/api/runways') { // the runways of the airports near a spot, drawn on the overhead close-up
      const lat = Number(url.searchParams.get('lat')), lon = Number(url.searchParams.get('lon'));
      if (!isFinite(lat) || !isFinite(lon)) return send(res, 400, '{"error":"bad position"}');
      await loadAirports();
      const det = await loadAirportDetails().catch(() => ({}));
      const out = airportsNear(lat, lon, 10).filter(a => a.type !== 'heliport').map(a => ({ ident: a.ident, iata: a.iata, name: a.name, type: a.type, lat: a.lat, lon: a.lon, elev: a.elev,
        runways: (det[a.ident]?.runways || []).filter(r => r.ends && !r.closed).map(r => ({ name: r.name, len: r.len, width: r.width, surface: r.surface, ends: r.ends, water: /water/i.test(r.surface) })),
        freqs: (det[a.ident]?.freqs || []).slice(0, 12) }))
        .filter(a => a.runways.length);
      return send(res, 200, JSON.stringify(out));
    }
    if (url.pathname === '/api/airportinfo') {
      const ident = (url.searchParams.get('ident') || '').trim().toUpperCase();
      return send(res, 200, JSON.stringify(/^[A-Z0-9-]{2,12}$/.test(ident) ? await airportInfo(ident) : null));
    }
    const m = url.pathname.match(/^\/api\/lookup\/([0-9a-f]{6})$/i);
    if (m) {
      const q = k => (url.searchParams.get(k) || '').trim().toUpperCase();
      const reg = /^[A-Z0-9-]{2,10}$/.test(q('reg')) ? q('reg') : '';
      const txt = k => (url.searchParams.get(k) || '').trim().slice(0, 80);
      return send(res, 200, JSON.stringify(await lookup(m[1].toLowerCase(), q('cs'), reg, txt('mfr'), txt('model'), /^[A-Z0-9]{2,4}$/.test(q('type')) ? q('type') : '')));
    }
    send(res, 404, '{"error":"not found"}');
  } catch (e) {
    send(res, 502, JSON.stringify({ error: e.message }));
  }
});

process.on('unhandledRejection', e => console.log('Background task failed: ' + (e && e.message || e)));

// --background (used by the "start with Windows" shortcut): run quietly in the tray without opening the browser
const openBrowser = () => {
  if (process.env.NO_BROWSER || process.argv.includes('--background')) return;
  openDashboard();
};
// Opens the dashboard in the user's normal browser.
function openDashboard() { require('child_process').exec(`start "" http://localhost:${PORT}/`); }
// ---------- ships: live AIS positions from AISStream.io (optional, needs a free API key) ----------
// AISStream only accepts server connections (never straight from a browser), so this keeps one WebSocket open for
// the area around home and the page reads /api/ships. Ships report positions over AIS, the ship version of ADS-B.
// The key is kept in settings.json and is never sent to the page.
const ships = new Map(); // MMSI -> { mmsi, name, lat, lon, sog, cog, heading, nav, type, length, beam, destination, eta, imo, callsign, seen }
const ais = { status: 'off', error: null, ws: null, timer: null, tries: 0, sub: '', lastMsg: 0 };
const aisKey = () => String(settings.aisKey || process.env.AISSTREAM_API_KEY || '').trim();
// JSON keys are capitalised (Name, Sog...) but the published models are camelCase; accept either
const pick = (o, k) => o == null ? undefined : o[k] ?? o[k[0].toLowerCase() + k.slice(1)];
const AIS_BOX_DEG = 0.6; // ~40 miles north/south of home, so ships show up before they reach the Tracker Radius
function aisBox() {
  const h = settings.home;
  if (!h) return null;
  const dLon = AIS_BOX_DEG / Math.max(0.2, Math.cos(h[0] * Math.PI / 180));
  return [[+(h[0] + AIS_BOX_DEG).toFixed(4), +(h[1] - dLon).toFixed(4)], [+(h[0] - AIS_BOX_DEG).toFixed(4), +(h[1] + dLon).toFixed(4)]];
}

function aisConnect() {
  clearTimeout(ais.timer);
  if (ais.ws) { const old = ais.ws; ais.ws = null; try { old.close(); } catch (e) {} }
  const key = aisKey(), box = aisBox();
  ais.sub = key + '|' + JSON.stringify(box);
  if (!key || !box) { ais.status = key ? 'waiting for home' : 'off'; ais.error = null; return; }
  if (typeof WebSocket !== 'function') { ais.status = 'off'; ais.error = 'This version of Node.js has no WebSocket support'; return; }
  ais.status = 'connecting';
  const ws = new WebSocket('wss://stream.aisstream.io/v0/stream'); // compression is negotiated automatically
  ws.binaryType = 'arraybuffer';
  ais.ws = ws;
  const opened = Date.now();
  let confirmed = false;
  // the subscription must arrive within 3 seconds of connecting
  ws.onopen = () => { aisSubSent = Date.now(); ws.send(aisSubscription()); };
  ws.onmessage = e => {
    let m;
    try { m = JSON.parse(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString('utf8')); } catch (err) { return; }
    if (m.error) { ais.error = 'AISStream: ' + m.error; return; }
    if (!confirmed) { confirmed = true; ais.status = 'live'; ais.error = null; ais.tries = 0; }
    ais.lastMsg = Date.now();
    if (m.MessageType !== 'SubscriptionConfirmation') onAisMessage(m);
  };
  ws.onerror = () => {};
  ws.onclose = () => {
    if (ais.ws !== ws) return; // replaced on purpose
    ais.ws = null;
    // closed within seconds, before any data: almost always a wrong or disabled key
    if (!confirmed && Date.now() - opened < 15000) ais.error = ais.error || 'AISStream closed the connection right away. Check that the API key is correct.';
    ais.status = 'reconnecting';
    ais.tries++;
    const wait = Math.min(300000, 2000 * 2 ** Math.min(ais.tries, 8)) * (0.8 + Math.random() * 0.4); // backoff with jitter
    ais.timer = setTimeout(aisConnect, wait);
  };
}
// reconnect when the key or home changes (the subscription covers the area around home)
const aisRefresh = () => { if (ais.sub !== aisKey() + '|' + JSON.stringify(aisBox())) { ais.tries = 0; ships.clear(); aisConnect(); } };
// While someone is exploring, the area they're looking at is added to the subscription (alongside home).
// AISStream replaces the subscription when it's sent again, at most once a second.
let aisExplore = null; // { box, until }
let aisSubTimer = null, aisSubSent = 0;
const aisSubscription = () => JSON.stringify({ APIKey: aisKey(), BoundingBoxes: [aisBox(), ...(aisExplore ? [aisExplore.box] : [])],
  FilterMessageTypes: ['PositionReport', 'StandardClassBPositionReport', 'ShipStaticData'] });
function aisResubscribe() {
  clearTimeout(aisSubTimer);
  const ws = ais.ws;
  if (!ws || ws.readyState !== 1) return; // not open yet: it sends the current subscription when it opens
  const wait = 1500 - (Date.now() - aisSubSent);
  if (wait > 0) { aisSubTimer = setTimeout(aisResubscribe, wait); return; }
  aisSubSent = Date.now();
  ws.send(aisSubscription());
}
function setAisExplore(box) {
  const same = JSON.stringify(box) === JSON.stringify(aisExplore?.box);
  aisExplore = box ? { box, until: Date.now() + 120000 } : null;
  if (!same) aisResubscribe();
}
// stop watching an explored area 2 minutes after the page stops asking for it
setInterval(() => { if (aisExplore && Date.now() > aisExplore.until) setAisExplore(null); }, 30000);
// a connection that has gone silent for 10 minutes is replaced
setInterval(() => { if (ais.status === 'live' && Date.now() - ais.lastMsg > 600000) aisConnect(); }, 60000);
// forget ships not heard from for 30 minutes
setInterval(() => { const cut = Date.now() - 1800000; for (const [k, s] of ships) if ((s.seen || s.static || 0) < cut) ships.delete(k); }, 60000);

// Wikipedia photo and summary for a named ship (used for cruise ships in the ship card). Only an article whose title
// is the ship's name counts ("Carnival Paradise", "MS Nieuw Statendam"), so a different ship is never shown.
const shipInfoCache = new Map();
async function shipWiki(name) {
  const key = name.toUpperCase();
  if (shipInfoCache.has(key)) return shipInfoCache.get(key);
  const norm = s => s.toLowerCase().replace(/^(ms|mv|ss|rms|mts|mscs)\s+/, '').replace(/\s*\([^)]*\)\s*$/, '').replace(/[^a-z0-9]/g, '');
  let out = null, failed = false;
  try {
    const r = await get('https://en.wikipedia.org/w/api.php?action=query&format=json&redirects=1&generator=search&gsrlimit=5'
      + '&prop=pageimages|extracts|info&exintro=1&explaintext=1&exsentences=3&inprop=url&piprop=thumbnail&pithumbsize=480&gsrsearch='
      + encodeURIComponent(`"${name}" ship`));
    if (r.status !== 200) throw new Error('HTTP ' + r.status);
    const want = norm(name);
    const p = Object.values(JSON.parse(r.body).query?.pages || {}).sort((a, b) => a.index - b.index).find(p => norm(p.title) === want);
    if (p) out = { title: p.title, extract: (p.extract || '').slice(0, 600), thumb: p.thumbnail?.source || null, url: p.fullurl, specs: await shipSpecs(p.title) };
  } catch (e) { failed = true; }
  if (!failed) shipInfoCache.set(key, out); // a network hiccup is retried next time
  return out;
}

// The specifications from the ship's Wikipedia infobox (year built, builder, class, size, passengers, crew...),
// as [label, value] pairs for the ship card. Wikipedia's markup is turned into plain text.
function wikiPlain(v) {
  const conv = (n, u) => {
    const x = parseFloat(String(n).replace(/,/g, ''));
    const other = { m: [3.28084, 'ft'], ft: [0.3048, 'm'], kn: [1.15078, 'mph'], km: [0.621371, 'mi'] }[u];
    return other && isFinite(x) ? `${n} ${u} (${Math.round(x * other[0]).toLocaleString('en-US')} ${other[1]})` : `${n} ${u}`;
  };
  return String(v)
    .replace(/<ref[^>]*\/>/gi, '').replace(/<ref[\s\S]*?<\/ref>/gi, '').replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\[\[(?:File|Image):[^\]]*\]\]/gi, '')
    .replace(/\{\{(?:shipboxflag|flag|flagcountry|flagicon|flagu)\|([^|}]+)[^}]*\}\}/gi, '$1')
    .replace(/\{\{GT\|([^|}]+)[^}]*\}\}/gi, '$1 GT')
    .replace(/\{\{convert\|([\d.,]+)\|([a-z]+)[^}]*\}\}/gi, (m, n, u) => conv(n, u))
    .replace(/\{\{(?:sclass|sclass2)[^|]*\|([^|}]+)[^}]*\}\}/gi, '$1 class')
    .replace(/\{\{(?:nbsp|snd|spaced ndash)\}\}/gi, ' ').replace(/&nbsp;/g, ' ').replace(/&ndash;|–/g, '–')
    .replace(/\{\{(?:ubl|unbulleted list|plainlist|flatlist|hlist)\|([^{}]*)\}\}/gi, (m, l) => l.split('|').join(', '))
    .replace(/\{\{[^{}]*\}\}/g, '').replace(/\{\{[^{}]*\}\}/g, '') // anything else (nested ones too)
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, '$1').replace(/\[https?:\S+\s([^\]]+)\]/g, '$1')
    .replace(/'{2,}/g, '').replace(/<br\s*\/?>/gi, ', ').replace(/<[^>]+>/g, '')
    .replace(/\n\s*\*\s*/g, ', ').replace(/^\s*\*\s*/, '').replace(/\s+/g, ' ').replace(/,\s*(,\s*)+/g, ', ').replace(/^[,\s]+|[,\s]+$/g, '').trim(); // ",," left by removed bits (not "88,500")
}
const SHIP_SPECS = [ // [infobox field(s), label]
  [['completed', 'launched'], 'Year built'], [['flag', 'country', 'registry'], 'Flag'], [['builder'], 'Builder'], [['class'], 'Class'],
  [['original_cost', 'cost'], 'Building cost'], [['speed'], 'Speed'], [['length'], 'Length'], [['beam'], 'Beam (width)'],
  [['tonnage'], 'Gross tonnage'], [['capacity'], 'Passengers'], [['crew'], 'Crew'], [['decks'], 'Decks'],
  [['refit'], 'Last refurbishment'], [['sponsor', 'christened'], 'Christened by'], [['owner'], 'Owner'], [['operator'], 'Operator'],
];
async function shipSpecs(title) {
  try {
    const r = await get('https://en.wikipedia.org/w/api.php?action=query&prop=revisions&rvprop=content&rvslots=main&format=json&redirects=1&titles='
      + encodeURIComponent(title), 10000);
    if (r.status !== 200) return [];
    const text = Object.values(JSON.parse(r.body).query?.pages || {})[0]?.revisions?.[0]?.slots?.main?.['*'] || '';
    const fields = {};
    for (const m of text.matchAll(/^\s*\|\s*(?:Ship\s+)?([A-Za-z_ ]+?)\s*=([\s\S]*?)(?=^\s*\||^\s*\}\})/gm)) {
      const k = m[1].toLowerCase().replace(/\s+/g, '_'), v = wikiPlain(m[2]);
      if (v && !fields[k]) fields[k] = v;
    }
    const out = [];
    for (const [keys, label] of SHIP_SPECS) {
      let v = keys.map(k => fields[k]).find(Boolean);
      if (!v) continue;
      if (label === 'Year built') { const y = (v.match(/\b(19|20)\d{2}\b/) || [])[0]; if (!y) continue; v = `${y} (${new Date().getFullYear() - y} years old)`; }
      if (label === 'Christened by' && fields.christened && fields.sponsor && keys[0] === 'sponsor') v = fields.sponsor;
      if (label === 'Flag') v = v.split(',').pop().trim(); // "Valletta, Malta" -> "Malta"
      out.push([label, v.slice(0, 160)]);
    }
    return out;
  } catch (e) { return []; }
}

const aisText = s => String(s || '').replace(/@+/g, ' ').replace(/\s+/g, ' ').trim();
function onAisMessage(m) {
  const meta = m.MetaData || {}, mmsi = String(pick(meta, 'MMSI') ?? '');
  if (!/^\d{9}$/.test(mmsi)) return;
  const s = ships.get(mmsi) || { mmsi };
  ships.set(mmsi, s);
  const body = m.Message?.[m.MessageType] || {};
  if (!s.name) s.name = aisText(pick(meta, 'ShipName'));
  if (m.MessageType === 'ShipStaticData') {
    s.name = aisText(pick(body, 'Name')) || s.name;
    s.type = pick(body, 'Type') ?? s.type;
    s.imo = pick(body, 'ImoNumber') || s.imo;
    s.callsign = aisText(pick(body, 'CallSign')) || s.callsign;
    const d = pick(body, 'Dimension') || {};
    const len = (d.A || 0) + (d.B || 0), beam = (d.C || 0) + (d.D || 0);
    if (len > 0 && len < 500) s.length = len;
    if (beam > 0 && beam < 80) s.beam = beam;
    const draught = pick(body, 'MaximumStaticDraught');
    if (draught > 0 && draught < 30) s.draught = draught;
    s.destination = aisText(pick(body, 'Destination'));
    const eta = pick(body, 'Eta');
    s.eta = eta && pick(eta, 'Month') && pick(eta, 'Day') ? { month: pick(eta, 'Month'), day: pick(eta, 'Day'), hour: pick(eta, 'Hour'), minute: pick(eta, 'Minute') } : null;
    s.static = Date.now();
    rememberShip(s);
    return;
  }
  const lat = pick(body, 'Latitude') ?? pick(meta, 'Latitude'), lon = pick(body, 'Longitude') ?? pick(meta, 'Longitude');
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) { if (typeof rememberShip === 'function') rememberShip(s); return; } // 91 / 181 mean "not available"
  s.lat = lat; s.lon = lon;
  const sog = pick(body, 'Sog'), cog = pick(body, 'Cog'), hdg = pick(body, 'TrueHeading');
  s.sog = sog != null && sog < 102.3 ? sog : null;   // knots; 102.3 = not available
  s.cog = cog != null && cog < 360 ? cog : null;
  s.heading = hdg != null && hdg < 360 ? hdg : null;  // 511 = not available
  const nav = pick(body, 'NavigationalStatus');
  if (nav != null) s.nav = nav;
  s.seen = Date.now();
  rememberShip(s);
}

// ---------- AISHub (optional, your own AISHub username from Settings > Ships) ----------
// AISHub shares ship positions between members who feed it their own AIS receiver. The app asks for the ships around home
// once a minute (AISHub asks members not to ask more often) and merges them with AISStream's: a ship's newer report wins.
// shortcut: written from AISHub's published web-service format (format=1, JSON); adjust fields here if theirs differ.
const aishub = { ok: false, error: null, at: 0, n: 0 };
const aishubUser = () => String(settings.aishubUser || '').trim();
async function aishubPoll() {
  const user = aishubUser(), box = aisBox();
  if (!user || !box) { Object.assign(aishub, { ok: false, error: null, n: 0 }); return; }
  try {
    const [[north, west], [south, east]] = box;
    const r = await get(`https://data.aishub.net/ws.php?username=${encodeURIComponent(user)}&format=1&output=json&compress=0`
      + `&latmin=${south}&latmax=${north}&lonmin=${west}&lonmax=${east}`, 20000);
    if (r.status !== 200) throw new Error('AISHub answered ' + r.status);
    const j = JSON.parse(r.body), head = Array.isArray(j) ? j[0] : j;
    if (head?.ERROR) throw new Error('AISHub: ' + (head.ERROR_MESSAGE || 'request refused'));
    const list = Array.isArray(j) && Array.isArray(j[1]) ? j[1] : [];
    for (const v of list) aishubShip(v);
    Object.assign(aishub, { ok: true, error: null, at: Date.now(), n: list.length });
  } catch (e) { Object.assign(aishub, { ok: false, error: e.message, at: Date.now() }); }
}
function aishubShip(v) {
  const mmsi = String(v.MMSI ?? '');
  if (!/^\d{9}$/.test(mmsi)) return;
  const t = typeof v.TIME === 'number' ? v.TIME * 1000 : Date.parse(String(v.TIME || '').replace(' GMT', 'Z').replace(' ', 'T')) || Date.now();
  const s = ships.get(mmsi) || { mmsi };
  ships.set(mmsi, s);
  // what doesn't change: fill in whatever AISStream hasn't told us yet
  s.name = s.name || aisText(v.NAME);
  s.callsign = s.callsign || aisText(v.CALLSIGN);
  if (!s.imo && v.IMO > 0) s.imo = v.IMO;
  if (s.type == null && v.TYPE > 0) s.type = v.TYPE;
  const len = (+v.A || 0) + (+v.B || 0), beam = (+v.C || 0) + (+v.D || 0);
  if (!s.length && len > 0 && len < 500) s.length = len;
  if (!s.beam && beam > 0 && beam < 80) s.beam = beam;
  if (!s.destination && v.DEST) s.destination = aisText(v.DEST);
  // the position: only when it is newer than the one we have
  const lat = +v.LATITUDE, lon = +v.LONGITUDE;
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180) || (s.seen && s.seen >= t)) { rememberShip(s); return; }
  s.lat = lat; s.lon = lon;
  s.sog = v.SOG != null && v.SOG < 102.3 ? +v.SOG : null;
  s.cog = v.COG != null && v.COG < 360 ? +v.COG : null;
  s.heading = v.HEADING != null && v.HEADING < 360 ? +v.HEADING : null;
  if (v.NAVSTAT != null) s.nav = +v.NAVSTAT;
  s.seen = Math.min(t, Date.now());
  rememberShip(s);
}
setTimeout(() => { aishubPoll(); setInterval(aishubPoll, 60000); }, 8000);

// ---------- Cruise Finder: a ship's radio ID from its name ----------
// Type a ship's name in the Jump to box: if it isn't already on the map, the ship's radio ID (MMSI) is read from its
// Wikipedia article and a second AISStream connection asks for just that ship, worldwide. It's found as soon as
// it reports (every few seconds when moving, every few minutes in port), but only near coasts with receivers.
const shipIdCache = new Map();
async function shipIds(name) {
  const key = name.toUpperCase();
  if (shipIdCache.has(key)) return shipIdCache.get(key);
  let out = null;
  try {
    const r = await get('https://en.wikipedia.org/w/api.php?action=query&prop=revisions&rvprop=content&rvslots=main&format=json&redirects=1&titles='
      + encodeURIComponent(name), 10000);
    if (r.status !== 200) return null; // not cached: try again next time
    const p = Object.values(JSON.parse(r.body).query?.pages || {})[0];
    const text = p?.revisions?.[0]?.slots?.main?.['*'] || '';
    const mmsi = (text.match(/MMSI[^\d\n]{0,40}(\d{9})/) || [])[1];
    if (mmsi) out = { title: p.title, mmsi, imo: (text.match(/IMO[^\d\n]{0,30}(\d{7})/i) || [])[1] || null };
  } catch (e) { return null; }
  shipIdCache.set(key, out);
  return out;
}

// ---------- cruise watch: remember where every cruise ship was last seen, worldwide ----------
// AISStream only hears ships near a coast and keeps no history, so the app keeps its own: one AISStream connection
// watches the whole fleet of the big cruise lines (up to AISStream's 200 ships per connection) anywhere in the world,
// and every time a ship is heard its position is saved to cruise-last-seen.json. Searching a ship's name then goes to
// it live, or to where it was last seen. Ships searched for that aren't in the fleet list are added to the watch too.
// The fleet (names + radio IDs from Wikipedia) is built once in the background and saved to cruise-fleet.json.
const FLEET_FILE = path.join(APP_DIR, 'cruise-fleet.json');
const LASTSEEN_FILE = path.join(APP_DIR, 'cruise-last-seen.json');
const WATCH_MAX = 200, WATCH_EXTRA = 10; // AISStream: up to 200 radio IDs per subscription; 10 kept for searched ships
let fleet = [];      // [{ name, title, mmsi, imo, line }]
let lastSeen = {};   // mmsi -> { name, lat, lon, sog, cog, heading, nav, destination, eta, seen }
try { lastSeen = JSON.parse(fs.readFileSync(LASTSEEN_FILE, 'utf8')); } catch (e) {}
let lastSeenDirty = false;
const saveLastSeen = () => { if (!lastSeenDirty) return; lastSeenDirty = false; try { fs.writeFileSync(LASTSEEN_FILE, JSON.stringify(lastSeen)); } catch (e) {} };
setInterval(saveLastSeen, 60000);

async function buildFleet() {
  let cached = null;
  try { cached = JSON.parse(fs.readFileSync(FLEET_FILE, 'utf8')); } catch (e) {}
  if (cached?.ships?.length) { fleet = cached.ships; watchRefresh(); }
  // rebuilt weekly, or right away when a cruise line has been added that the saved list doesn't have yet
  const missingLine = CRUISE_BRANDS.some(([, line, , cat]) => cat && !(cached?.ships || []).some(s => s.line === line));
  if (cached && !missingLine && Date.now() - cached.at < 7 * 86400000) return;
  const out = [], seen = new Set();
  for (const [, line, pattern, category] of CRUISE_BRANDS) {
    if (!category) continue;
    let list = [];
    try { list = await cruiseFleet(category, pattern); } catch (e) {}
    for (const f of list) {
      const id = await shipIds(f.title);
      await new Promise(r => setTimeout(r, 300)); // go easy on Wikipedia
      if (id?.mmsi && !seen.has(id.mmsi)) { seen.add(id.mmsi); out.push({ name: f.name, title: f.title, mmsi: id.mmsi, imo: id.imo, line }); }
    }
  }
  if (out.length < 20) return; // something went wrong (offline?): keep what we had
  fleet = out;
  try { fs.writeFileSync(FLEET_FILE, JSON.stringify({ at: Date.now(), ships: fleet })); } catch (e) {}
  watchRefresh();
}

const finder = { ws: null, extra: [], started: 0, heard: 0, confirmed: false, timer: null, tries: 0, sentAt: 0, subTimer: null };
let watchSet = new Set();
// Settings > More > cruise lines to watch (none chosen = all of them)
const watchedLine = line => !Array.isArray(settings.cruiseLines) || settings.cruiseLines.includes(line);
const watchList = () => [...new Set([...fleet.filter(f => watchedLine(f.line)).map(f => f.mmsi).slice(0, WATCH_MAX - WATCH_EXTRA), ...finder.extra])].slice(0, WATCH_MAX);
const watchSub = () => JSON.stringify({ APIKey: aisKey(), BoundingBoxes: [[[-90, -180], [90, 180]]], FiltersShipMMSI: watchList(),
  FilterMessageTypes: ['PositionReport', 'StandardClassBPositionReport', 'ShipStaticData'] });
function watchConnect() {
  clearTimeout(finder.timer);
  if (finder.ws) { const w = finder.ws; finder.ws = null; try { w.close(); } catch (e) {} }
  watchSet = new Set(watchList());
  if (!aisKey() || !watchSet.size || typeof WebSocket !== 'function') return;
  finder.confirmed = false;
  const ws = finder.ws = new WebSocket('wss://stream.aisstream.io/v0/stream');
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { finder.sentAt = Date.now(); ws.send(watchSub()); };
  ws.onmessage = e => {
    try {
      const m = JSON.parse(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString('utf8'));
      if (m.MessageType === 'SubscriptionConfirmation') { finder.confirmed = true; finder.tries = 0; }
      else if (m.MessageType) { finder.heard++; finder.tries = 0; onAisMessage(m); } // joins the ship list (and lastSeen)
    } catch (err) {}
  };
  ws.onerror = () => {};
  ws.onclose = () => {
    if (finder.ws !== ws) return;
    finder.ws = null; finder.tries++;
    finder.timer = setTimeout(watchConnect, Math.min(300000, 5000 * 2 ** Math.min(finder.tries, 6)) * (0.8 + Math.random() * 0.4));
  };
}
// send the new list on the open connection (at most once a second), or connect
function watchRefresh() {
  clearTimeout(finder.subTimer);
  watchSet = new Set(watchList());
  const ws = finder.ws;
  if (!ws || ws.readyState !== 1) { if (!ws) watchConnect(); return; }
  const wait = 1500 - (Date.now() - finder.sentAt);
  if (wait > 0) { finder.subTimer = setTimeout(watchRefresh, wait); return; }
  finder.sentAt = Date.now();
  ws.send(watchSub());
}
// a searched ship that isn't in the fleet list joins the watch (the 10 most recent searches are kept)
function findShip(mmsi) {
  finder.started = finder.started && watchSet.has(mmsi) ? finder.started : Date.now();
  if (watchSet.has(mmsi)) { if (!finder.ws) watchConnect(); return; }
  finder.extra = [...finder.extra.filter(x => x !== mmsi), mmsi].slice(-WATCH_EXTRA);
  finder.started = Date.now();
  watchRefresh();
}
// called for every AIS message: remember watched ships' latest position
function rememberShip(s) {
  if (!watchSet.has(s.mmsi) || s.lat == null) return;
  const prev = lastSeen[s.mmsi];
  lastSeen[s.mmsi] = { name: s.name || prev?.name || '', lat: s.lat, lon: s.lon, sog: s.sog, cog: s.cog, heading: s.heading, nav: s.nav,
    destination: s.destination || prev?.destination || '', eta: s.eta || prev?.eta || null, length: s.length || prev?.length, seen: s.seen || Date.now() };
  lastSeenDirty = true;
}
// "near Cozumel" from the nearest sizeable airport within 60 miles, else "at sea"
function nearPlace(lat, lon) {
  if (!airports) return null;
  let best = null, bestD = 60;
  for (const a of airports) {
    if (a[0] !== 'large_airport' && a[0] !== 'medium_airport') continue;
    if (Math.abs(a[4] - lat) > 1 || Math.abs(a[5] - lon) > 1.2) continue;
    const d = distMi([lat, lon], [a[4], a[5]]);
    if (d < bestD) { bestD = d; best = a[7] || a[3]; }
  }
  return best;
}
const agoText = t => { const m = Math.round((Date.now() - t) / 60000); return m < 2 ? 'just now' : m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
const lastSeenInfo = mmsi => { const l = lastSeen[mmsi]; return l ? { ...l, mmsi, place: nearPlace(l.lat, l.lon), ago: agoText(l.seen) } : null; };
const isLiveShip = mmsi => { const s = ships.get(mmsi); return s && s.lat != null && Date.now() - (s.seen || 0) < 900000 ? s : null; };
setTimeout(() => { loadAirports().catch(() => {}); loadAirportDetails().catch(e => console.log('Airport details not loaded: ' + e.message)); buildFleet().catch(e => console.log('Cruise fleet list not built: ' + e.message)); }, 5000);

// ---------- self-update from GitHub Releases (only when running as the .exe) ----------
// Each release carries KrabbzDev-PorchRadar.exe; the tag ends in the build number (e.g. v1.0.4). Until build 72.8 the
// files were called Krabbz9999-FlightTracker*: releases still carry the .exe under that name too, so older copies
// keep updating, and a copy installed under the old name keeps its file name (the update replaces it in place).
const REPO = VERSION.repo || 'krabbzdev/KrabbzDev-PorchRadar';
const EXE_NAME = 'KrabbzDev-PorchRadar.exe', OLD_EXE_NAME = 'Krabbz9999-FlightTracker.exe';
let updateState = { checkedAt: null, latest: null, available: false, status: 'idle', error: null };
// "v1.0.67.2" -> "67.2", "v1.0.67" -> 67
const buildOf = tag => { const m = String(tag || '').trim().match(/^v?\d+\.\d+\.(\d+)(?:\.(\d+))?$/); return !m ? 0 : m[2] ? `${m[1]}.${m[2]}` : +m[1]; };
// for comparing: 67.2 -> 67.002, so 67.10 comes after 67.9
const buildNum = b => { const [whole, part] = String(b).split('.'); return (+whole || 0) + (+part || 0) / 1000; };

let whatsNew = null;
async function checkForUpdate() {
  try {
    const r = await get(`https://api.github.com/repos/${REPO}/releases/latest`, 10000);
    if (r.status === 404) throw new Error('No releases published yet');
    if (r.status !== 200) throw new Error(`GitHub answered HTTP ${r.status}`);
    const rel = JSON.parse(r.body);
    const asset = (rel.assets || []).find(a => a.name === EXE_NAME) || (rel.assets || []).find(a => a.name === OLD_EXE_NAME);
    const latest = buildOf(rel.tag_name);
    updateState = { ...updateState, checkedAt: Date.now(), error: null,
      latest: { build: latest, tag: rel.tag_name, url: rel.html_url, notes: (rel.body || '').slice(0, 2000) },
      available: !!asset && buildNum(latest) > buildNum(VERSION.build) };
    return { rel, asset };
  } catch (e) {
    updateState = { ...updateState, checkedAt: Date.now(), error: e.message };
    return {};
  }
}

async function applyUpdate() {
  if (!sea) throw new Error('Updates install only when running as the .exe');
  if (updateState.status === 'installing') return;
  const { asset } = await checkForUpdate();
  if (!updateState.available || !asset) return;
  updateState.status = 'installing';
  try {
    console.log(`Updating to build ${updateState.latest.build}...`);
    const dl = await get(asset.browser_download_url, 120000);
    if (dl.status !== 200) throw new Error(`Download failed (HTTP ${dl.status})`);
    if (dl.body.length !== asset.size) throw new Error('Download was incomplete');
    // GitHub publishes a SHA-256 for release assets; check it when present
    if (asset.digest && asset.digest.startsWith('sha256:')) {
      const sum = require('crypto').createHash('sha256').update(dl.body).digest('hex');
      if ('sha256:' + sum !== asset.digest) throw new Error('Checksum did not match');
    }
    // Windows can't overwrite a running .exe, but it can rename it: swap, start the new one, exit.
    const exe = process.execPath, old = exe + '.old', fresh = exe + '.new';
    fs.writeFileSync(fresh, dl.body);
    try { fs.unlinkSync(old); } catch (e) {}
    fs.renameSync(exe, old);
    try { fs.renameSync(fresh, exe); } catch (e) { fs.renameSync(old, exe); throw e; } // couldn't put the new one in: put this one back, so the app still starts next time
    saveLog(); savePlanesSeen(); savePasses();
    require('child_process').spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: true, cwd: APP_DIR, env: { ...process.env, FT_RESTART: '1', FT_HIDDEN: '1', NO_BROWSER: '1' } }).unref();
    console.log('Update installed - restarting.');
    setTimeout(() => process.exit(0), 500);
  } catch (e) {
    updateState.status = 'idle'; updateState.error = e.message;
    console.log('Update failed: ' + e.message);
  }
}
const autoUpdate = () => settings.autoUpdate !== false;
if (sea) {
  try { fs.unlinkSync(process.execPath + '.old'); } catch (e) {} // leftover from the last update
  const tick = () => (autoUpdate() ? applyUpdate() : checkForUpdate()).catch(() => {});
  setTimeout(tick, 60000);
  setInterval(tick, 3600000); // hourly: well inside GitHub's 60 checks an hour, and a new build arrives the same afternoon
}

// ---------- system tray icon (Windows .exe only) ----------
// Node has no tray support, so the .exe carries a tiny helper (tray/Tray.cs, compiled at build time)
// that shows a ✈ icon with Open / Quit. It's unpacked next to the app and closes itself when this
// process exits (including when an update restarts it; the new copy starts its own).
const TRAY_EXE = path.join(APP_DIR, 'KrabbzDev-PorchRadar-Tray.exe');
setTimeout(() => { try { fs.unlinkSync(path.join(APP_DIR, 'Krabbz9999-FlightTracker-Tray.exe')); } catch (e) {} }, 15000); // the helper's name before build 72.8
function startTray(tries = 0) {
  if (!sea || process.platform !== 'win32' || process.env.NO_TRAY) return;
  let bin;
  try { bin = Buffer.from(sea.getAsset('tray.exe')); } catch (e) { return; } // built without the helper
  try {
    let current = null;
    try { current = fs.readFileSync(TRAY_EXE); } catch (e) {}
    if (!current || !current.equals(bin)) fs.writeFileSync(TRAY_EXE, bin);
  } catch (e) {
    // just updated: the old copy's helper may still be closing and holding the file
    if (tries < 5) return setTimeout(() => startTray(tries + 1), 2000);
    return console.log('Tray icon unavailable: ' + e.message);
  }
  try {
    require('child_process').spawn(TRAY_EXE, [String(PORT), String(process.pid), `KrabbzDev's Porch Radar (build ${VERSION.build})`],
      { detached: true, stdio: 'ignore', cwd: APP_DIR }).unref();
  } catch (e) { console.log('Tray icon unavailable: ' + e.message); }
}

// ---------- the debug report: app details + both logs in one file, attached to an email ----------
function debugReport() {
  const os = require('os'), yes = v => v ? 'yes' : 'no';
  const lines = [
    `KrabbzDev's Porch Radar ${VERSION.version} build ${VERSION.build} (${VERSION.date || 'from source'})`,
    `Windows ${os.release()} ${os.arch()} · Node ${process.versions.node} · ${sea ? 'installed .exe' : 'running from source'} · up ${Math.round(process.uptime() / 60)} min`,
    `Saved ${new Date().toString()}`,
    '',
    // settings in outline only: no addresses, usernames or keys
    `Home set: ${yes(settings.home)} · office: ${yes(settings.office)} · ship key: ${yes(aisKey())} · auto-update: ${yes(autoUpdate())} · network access: ${yes(settings.lanAccess)} · own window: ${yes(settings.appWindow)} · favorites: ${(settings.favorites || []).length}`,
    `Aircraft feed: ${latest ? `${Math.round((Date.now() - latest.at) / 1000)} s old` : 'none yet'} · ships: ${ais.status}${ais.error ? ' (' + ais.error + ')' : ''}, ${ships.size} known · cruise watch: ${watchSet.size} watched`,
    `Update check: ${JSON.stringify(updateState).slice(0, 300)}`,
  ];
  for (const f of [DEBUG_LOG_OLD, DEBUG_LOG]) {
    lines.push('', `===== ${path.basename(f)} =====`);
    try { lines.push(fs.readFileSync(f, 'utf8')); } catch (e) { lines.push('(none)'); }
  }
  return lines.join('\n');
}
function writeDebugReport() {
  const d = new Date(), stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  const file = path.join(require('os').tmpdir(), `PorchRadar-debug-log-${stamp}.txt`);
  fs.writeFileSync(file, debugReport());
  return file;
}
// Opens a new email with the report attached. The tray helper does the attaching (Windows' Simple MAPI, like the
// BusyLightz app); if it can't (no helper, or a mail app like the new Outlook that doesn't take attachments that way)
// it shows the file in its folder and starts an email to drag it into.
function emailDebugReport() {
  const file = writeDebugReport(), subject = `Porch Radar debug log (build ${VERSION.build})`;
  const cp = require('child_process');
  if (process.platform === 'win32' && fs.existsSync(TRAY_EXE)) {
    cp.spawn(TRAY_EXE, ['--email', file, subject], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'win32') {
    cp.spawn('explorer.exe', ['/select,', file], { detached: true, stdio: 'ignore' }).unref();
    cp.exec(`start "" "mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent('Please attach the log file from the folder that just opened:\r\n' + file)}"`);
  }
  console.log('Debug log emailed from ' + file);
  return file;
}

// ---------- settings for the tray icon's Settings menu ----------
// The dashboard sends its list of settings (anything marked data-pref on the page) with their current values; the
// tray reads the list to build its menu and sends back what's picked; open dashboards apply those changes. The
// app's own settings (updates and network access) are listed and changed here directly. The page's list
// is kept in settings.json so the tray menu is complete even before a dashboard has been opened.
let prefSeq = 0;
const trayChanges = []; // { seq, at, key, value }: the last 100 changes picked in the tray
const appPrefs = () => [
  { key: 'app:autoUpdate', label: 'Install updates automatically', group: 'App', type: 'bool', value: autoUpdate() },
  { key: 'app:bgAlerts', label: 'Notifications when the dashboard is closed', group: 'App', type: 'bool', value: settings.bgAlerts !== false },
  { key: 'app:lanAccess', label: 'Network access (other devices can watch)', group: 'App', type: 'bool', value: !!settings.lanAccess },
];
function setPref(key, value) {
  if (key.startsWith('app:')) {
    const k = key.slice(4), on = !!value;
    if (!['autoUpdate', 'lanAccess', 'bgAlerts'].includes(k)) return false;
    const was = !!settings[k];
    settings[k] = on;
    saveSettings();
    if (k === 'lanAccess' && was !== on) setTimeout(relisten, 500);
    console.log(`Tray: ${k} ${on ? 'on' : 'off'}`);
    return true;
  }
  const p = (settings.pagePrefs || []).find(x => x.key === key);
  if (!p) return false;
  p.value = value;
  saveSettings();
  trayChanges.push({ seq: ++prefSeq, at: Date.now(), key, value });
  if (trayChanges.length > 100) trayChanges.shift();
  return true;
}

// ---------- listening: this PC only, or (Settings > More > Network) other devices on the home network too ----------
const lanHost = () => settings.lanAccess ? '0.0.0.0' : '127.0.0.1';
// the addresses other devices are let in at (none while network access is off)
const lanUrls = () => settings.lanAccess ? networkUrls() : [];
// this PC's addresses on its networks, whether or not network access is on
function networkUrls() {
  // real network adapters only: not VPN tunnels (a single-address network, 255.255.255.255) or virtual
  // adapters for virtual machines and WSL, which other devices on the home network can't reach
  return Object.entries(require('os').networkInterfaces())
    .filter(([name]) => !/vEthernet|WSL|Hyper-V|VirtualBox|VMware|Loopback/i.test(name))
    .flatMap(([, list]) => list)
    .filter(n => n && n.family === 'IPv4' && !n.internal && n.netmask !== '255.255.255.255' && !/^169\.254\./.test(n.address))
    .map(n => `http://${n.address}:${PORT}`);
}
// switch between the two without restarting the app
let relistening = 0;
function relisten() {
  relistening = 1;
  server.close();
  if (server.closeAllConnections) server.closeAllConnections();
  setTimeout(() => server.listen(PORT, lanHost(), () => {
    relistening = 0;
    console.log(settings.lanAccess ? 'Network access on: ' + lanUrls().join(', ') : 'Network access off: this PC only');
  }), 300);
}

let listenTries = 0;
server.on('error', e => {
  // switching network access: the port may take a moment to free up, so keep trying (never quit over it)
  if (relistening) {
    console.log('Network access switch: ' + e.message + (relistening < 10 ? ', trying again' : ''));
    if (relistening++ < 10) return setTimeout(() => server.listen(PORT, lanHost()), 1000);
    relistening = 0; settings.lanAccess = false; return setTimeout(() => server.listen(PORT, lanHost()), 1000);
  }
  if (e.code !== 'EADDRINUSE') throw e;
  // just updated: the old copy may still be letting go of the port, so wait for it
  if (process.env.FT_RESTART && ++listenTries < 20) return setTimeout(() => server.listen(PORT, lanHost()), 1000);
  // our own app already running (e.g. double-clicked twice): just open the existing dashboard.
  // Some other program using the port: move to the next free one (then any port Windows picks) and remember it.
  isOurApp(PORT).then(ours => {
    if (ours) {
      console.log('Already running - opening its dashboard.');
      if (sea && !process.argv.includes('--background') && !process.env.NO_BROWSER) { // the running copy opens or raises the one window
        const r = http.request({ host: '127.0.0.1', port: PORT, path: '/api/open', method: 'POST', headers: { 'x-ft-tray': '1' } });
        r.on('error', () => {}); r.end();
      }
      return setTimeout(() => process.exit(0), 1500);
    }
    const was = PORT; PORT = portTries++ < 10 ? PORT + 1 : 0;
    console.log(`Port ${was} is in use by another program, trying ${PORT || 'one Windows picks'}`);
    server.listen(PORT, lanHost(), startedUp);
  });
});
const isOurApp = port => new Promise(done => {
  const r = http.get({ host: '127.0.0.1', port, path: '/api/version', timeout: 1500 }, res => {
    let b = ''; res.on('data', d => b += d); res.on('end', () => { try { done(!!JSON.parse(b).repo); } catch (e) { done(false); } });
  });
  r.on('error', () => done(false)); r.on('timeout', () => { r.destroy(); done(false); });
});
let started = false, portTries = 0;
if (!process.env.PORT && settings.port) PORT = Number(settings.port) || PORT; // the port picked last time, so bookmarks keep working
server.listen(PORT, lanHost(), startedUp);
function startedUp() {
  if (started) return;
  started = true;
  PORT = server.address().port;
  if (!process.env.PORT && PORT !== (Number(settings.port) || 8090)) { // remember a moved port; the default needs no saving
    settings.port = PORT;
    try { saveSettings(); } catch (e) {}
  }
  setTimeout(addDefaultFavorites, 6000);
  aisConnect();
  console.log(`KrabbzDev's Porch Radar v${VERSION.version} build ${VERSION.build} running at http://localhost:${PORT}${settings.lanAccess ? ' and ' + lanUrls().join(', ') : ''}`);
  if (sea) { console.log('To stop it, right-click the plane icon in the system tray and choose Quit.'); openBrowser(); startTray(); }
}
