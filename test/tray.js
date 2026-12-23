// Windows only: starts the tray helper against a pretend app and checks that it asks for overhead notifications, takes
// one, keeps running and closes when the app goes away.   Usage: node test/tray.js <KrabbzDev-PorchRadar-Tray.exe>
const http = require('http'), cp = require('child_process'), path = require('path');
const asked = []; let served = false;
const fail = m => { console.log('  FAIL  ' + m); process.exit(1); };
const s = http.createServer((q, r) => {
  const since = Number(new URL(q.url, 'http://x').searchParams.get('since'));
  if (q.url.startsWith('/api/alerts')) asked.push(since);
  const alerts = since === 100 ? [{ seq: 101, at: Date.now(), title: 'Overhead now: SWA123', text: 'Southwest Airlines · Boeing 737-800\n3,400 ft · 250 kt' }] : [];
  if (alerts.length) served = true;
  r.end(JSON.stringify({ seq: served ? 101 : 100, alerts }));
}).listen(0, '127.0.0.1', () => {
  const app = cp.spawn(process.execPath, ['-e', 'setTimeout(()=>{},12000)']); // stands in for the app's process
  const tray = cp.spawn(path.resolve(process.argv[2]), [String(s.address().port), String(app.pid), 'Porch Radar test']);
  let gone = false; tray.on('exit', () => { gone = true; }); tray.on('error', e => fail(e.message));
  setTimeout(() => {
    if (gone) fail('the tray helper stopped by itself; asked: ' + asked);
    if (asked[0] !== 0 || !asked.includes(100) || asked.filter(x => x === 101).length < 2) fail('unexpected questions from the tray helper: ' + asked);
    console.log('  ok    the tray helper takes a notification and carries on');
  }, 11000);
  setTimeout(() => { if (!gone) { tray.kill(); fail('the tray helper stayed open after the app closed'); } console.log('  ok    it closes with the app'); process.exit(0); }, 18000);
});
