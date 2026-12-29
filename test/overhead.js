// Checks the background overhead watch from end to end: a copy of the app in a temporary folder reads a pretend
// receiver whose planes this script moves, and its answers are checked.
//   - a plane entering the circle gives one Windows notification and one line in the log
//   - a favorite or Watch list plane coming in range gives one, and only the overhead one when it is overhead
//   - none with a dashboard in view, in quiet hours or with the setting off, but the pass is still logged
//   - a broken entry, a connection dropped halfway and an answer that never ends don't stop the feed
//   - settings.json isn't rewritten when nothing changed
//   - a note on a favorite can be added, changed and removed, and a bad one is refused
//   - no FlightAware feeder stats until someone enters a username
// Usage: node test/overhead.js [folder with server.js]      Exits 0 when everything passes.
const fs = require('fs'), path = require('path'), http = require('http'), cp = require('child_process'), os = require('os');
const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..')), HOME = [0.5, -30]; // mid-Atlantic: no real planes
const fails = [], check = (ok, m) => { console.log((ok ? '  ok    ' : '  FAIL  ') + m); if (!ok) fails.push(m); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

let planes = [], mode = 'ok';
const at = (hex, flight, miles, alt) => ({ hex, flight, r: 'N' + hex.slice(0, 3).toUpperCase(), t: 'B738', desc: 'BOEING 737-800', lat: HOME[0] + miles / 69.05, lon: HOME[1], alt_baro: alt, gs: 250, track: 180, seen_pos: 0, seen: 0 });
const rx = http.createServer((q, r) => {
  r.writeHead(200, { 'Content-Type': 'application/json', ...(mode === 'cut' ? { 'Content-Length': 5000 } : {}) });
  if (mode === 'cut') { r.write('{"aircraft":['); return setTimeout(() => r.destroy(), 50); }
  if (mode === 'drip') { const t = setInterval(() => r.write(' '), 200); return r.on('close', () => clearInterval(t)); }
  r.end(JSON.stringify({ now: Date.now() / 1000, aircraft: [{ lat: 1, lon: 1 }, null, ...planes] }));
});

(async () => {
  await new Promise(r => rx.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-overhead-')), file = path.join(dir, 'settings.json');
  for (const f of ['server.js', 'index.html', 'version.json']) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  fs.writeFileSync(file, JSON.stringify({ home: HOME, favorites: [{ hex: 'fff001', reg: 'NFFF' }, { hex: 'fff002', reg: 'N2' }, { hex: 'fff009', reg: 'N9' }], defaultFavs: ['N711MG', 'N29UB', 'N247WE', 'N628TS', 'N7478D', 'ADFDF8', 'ADFDF9', 'N9FJ'], localRx: `http://127.0.0.1:${rx.address().port}/data/aircraft.json`, mirror: { skyQuiet: 'false', skyAlertMi: '2', skyWatch: '"blimp, wch77"' } }));
  const port = 8098, B = `http://127.0.0.1:${port}`;
  const app = cp.spawn(process.execPath, ['server.js'], { cwd: dir, env: { ...process.env, PORT: String(port), NO_BROWSER: '1' }, stdio: 'ignore' });
  const finish = () => { app.kill(); rx.close(); rx.closeAllConnections(); setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} process.exit(fails.length ? 1 : 0); }, 500); };
  const j = async (p, body) => (await fetch(B + p, { signal: AbortSignal.timeout(20000), ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) })).json();
  const until = async (fn, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) { const v = await fn().catch(() => null); if (v) return v; } return null; };
  try {
    if (!await until(() => j('/api/version'), 15000)) throw new Error('the app did not start');
    check((await j('/api/settings')).faUser === '' && (await j('/api/fastats')).notSet === true, 'no FlightAware feeder stats until a username is entered');
    const note = async body => { const r = await fetch(B + '/api/favorites', { method: 'POST', body: JSON.stringify(body) }), list = await r.json(); return r.status === 200 ? String(list.find(f => f.hex === 'fff009').note) : r.status; };
    const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')).favorites;
    const n = [await note({ hex: 'FFF009', note: '  <b>Test\n plane</b> ' }), saved()[2].note, await note({ hex: 'fff009', note: 'x'.repeat(61) }), await note({ hex: 'fff009', note: 5 }), await note({ hex: 'abc123', note: 'x' }), saved()[2].note, await note({ hex: 'fff009', note: ' ' })];
    check(n.join('|') === '<b>Test plane</b>|<b>Test plane</b>|400|400|400|<b>Test plane</b>|undefined' && saved().length === 3 && !saved().some(f => 'note' in f), 'a favorite\'s note is saved, kept when a bad one is refused, and removed when emptied: ' + n);
    let seq = (await j('/api/alerts')).seq;
    const alerts = async () => { const r = await j('/api/alerts?since=' + seq); if (r.alerts.length) seq = r.seq; return r.alerts; };
    const passed = async hex => (await j('/api/log')).passes.filter(p => p.hex === hex);

    planes = [at('aaa001', 'SWA123', 6, 3000)]; await sleep(5000);
    check(!(await alerts()).length && !(await passed('aaa001')).length, 'a plane 6 miles away is left alone');
    planes = [at('aaa001', 'SWA123', 1.5, 3400)];
    const got = await until(async () => { const a = await alerts(); return a.length && a; }, 25000);
    check(got?.length === 1 && /SWA123/.test(got[0].title) && /3,400 ft/.test(got[0].text), 'a plane overhead gives one notification: ' + JSON.stringify(got));
    planes = [at('aaa001', 'SWA123', 0.4, 3300)]; await sleep(6000);
    const p1 = await passed('aaa001');
    check(p1.length === 1 && Math.abs(p1[0].cd - 0.4) < 0.05 && p1[0].alt === 3300 && !(await alerts()).length, 'one log line with its closest point, and no second notification');

    const ding = async (list, want, why) => {
      planes = list; const a = await until(async () => { const x = await alerts(); return x.length && x; }, 20000) || [];
      await sleep(7000); a.push(...await alerts());
      check(a.length === 1 && want.test(a[0].title), why + ': ' + JSON.stringify(a.map(x => x.title + ' | ' + x.text)));
    };
    const quietly = async (list, why) => { planes = list; await sleep(8000); const a = await alerts(); check(!a.length, why + (a.length ? ': ' + JSON.stringify(a) : '')); };
    const fav = [at('fff001', 'FAV1', 20, 9000)], both = [...fav, at('ddd001', 'WCH77', 15, 8000)];
    await ding(fav, /Favorite in range: NFFF/, 'a favorite in range gives one notification');
    await ding(both, /watch list: WCH77/, 'a Watch list plane gives one, and the favorite still there none');
    planes = []; await sleep(5000); await quietly(both, 'the same planes back after a short gap give none');
    await ding([at('fff002', 'FAV2', 1, 3000)], /Favorite overhead: NFFF/, 'a favorite that is overhead gives only the overhead notification');

    for (const m of ['cut', 'drip']) {
      mode = m; await sleep(5000); mode = 'ok';
      const alt = m === 'cut' ? 4100 : 4200; planes = [at('bbb00' + (m === 'cut' ? 1 : 2), 'TST' + alt, 9, alt)];
      // looked at through the log, which only the background feed fills
      check(await until(async () => (await j('/api/log')).highest.some(p => p.value === alt), 30000), m === 'cut' ? 'the feed carries on after connections dropped halfway' : 'the feed carries on after answers that never end');
    }

    const quiet = async (hex, why) => {
      planes = [at(hex, 'TST' + hex.slice(-1), 1, 2000)];
      const logged = await until(async () => (await passed(hex)).length, 25000); await sleep(6000);
      check(logged && !(await alerts()).length, why + ': logged, no notification');
    };
    const watching0 = setInterval(() => j('/api/speaker', { id: 'test', vis: true }).catch(() => {}), 1000); await sleep(1500);
    await quietly([at('fff009', 'FAV9', 20, 9000)], 'a favorite in range with a dashboard in view gives none'); clearInterval(watching0);
    const watching = setInterval(() => j('/api/speaker', { id: 'test', vis: true }).catch(() => {}), 1000); await sleep(1500);
    await quiet('ccc001', 'with a dashboard in view'); clearInterval(watching);
    await j('/api/mirror', { skyQuiet: 'true', skyQuietFrom: '"00:00"', skyQuietTo: '"23:59"' }); await sleep(10000);
    await quiet('ccc002', 'in quiet hours');
    await j('/api/mirror', { skyQuiet: 'false' }); await j('/api/settings', { bgAlerts: false });
    await quiet('ccc003', 'with the setting off');

    await j('/api/mirror', { skyQuiet: 'false' }); // picks up the usage counter the settings answer above started
    // the type filter: every pretend plane is a B738
    const logs = async (hex, mode, list) => { await j('/api/mirror', { skyTypeMode: JSON.stringify(mode), skyTypeList: JSON.stringify(list) }); planes = [at(hex, 'TYP' + hex.slice(-1), 1, 2000)]; return !!await until(async () => (await passed(hex)).length, 5000); };
    const got4 = [await logs('eee001', 'hide', 'c172, b73*'), await logs('eee002', 'only', 'A320 C172'), await logs('eee003', 'only', 'C172, b738'), await logs('eee004', 'only', ' ,, !! '), await logs('fff009', 'hide', 'B738')];
    check(got4.join() === 'false,false,true,true,true', 'the type filter hides, shows, ignores an empty list and never hides a favorite: ' + got4);
    await j('/api/mirror', { skyTypeMode: '"all"', skyQuiet: 'false' });

    const before = fs.statSync(file).mtimeMs;
    for (let i = 0; i < 5; i++) await j('/api/mirror', { skyTraySync: String(Date.now()), skyAnnounced: `[["a",${i}]]`, skyQuiet: 'false' });
    check(JSON.parse(fs.readFileSync(file, 'utf8')).bgAlerts === false && !fs.existsSync(file + '.tmp'), 'settings.json is saved whole');
    check(fs.statSync(file).mtimeMs === before, 'settings.json is not rewritten when nothing changed');
  } catch (e) { check(false, e.message); }
  finish();
})();
