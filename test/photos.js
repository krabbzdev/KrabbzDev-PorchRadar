// Runs the page's own photo code (from index.html) with pretend pictures: some load, some are refused, some never answer.
// Airport-Data.com began listing photos while refusing the pictures (January 2027), which left empty photo boxes.
// Usage: node test/photos.js      Exits 0 when everything passes.
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const from = html.indexOf('// ---------- photo / info / route lookups'), to = html.indexOf('// photo credit overlay', from);
assert(from > 0 && to > from, 'the photo code was not found in index.html');

const P = name => ({ src: 'https://pics.example/' + name });
let answer = {}, renders = 0;
class Image { set src(u) { if (u.includes('hang')) return; setTimeout(() => u.includes('ok') ? this.onload() : this.onerror(), 1); } }
const page = { Image, clearTimeout, lookups: new Map(), tracks: new Map(), DEMO_NO_SERVER: false, encodeURIComponent,
  setTimeout: f => setTimeout(f, 50), // the page's 6-second limit, shortened
  render: () => { renders++; }, fetch: async () => { if (answer === 'down') throw new Error('offline'); return { ok: true, json: async () => answer }; } };
vm.createContext(page);
vm.runInContext(html.slice(from, to) + '\nthis.requestLookup = requestLookup; this.look = look; this.workingPhotos = workingPhotos;', page);

let n = 0;
async function check(name, reply, photo, photos) {
  const hex = 'h' + n++; answer = reply; renders = 0;
  await page.requestLookup(hex);
  if (reply.info) assert.strictEqual(page.look(hex).info, reply.info, name + ': the details wait for the photo');
  await page.look(hex).checking;
  const L = page.look(hex);
  assert.strictEqual(L.photo?.src, photo && P(photo).src, name + ': wrong photo');
  assert.deepStrictEqual(L.photos && [...L.photos].map(x => x.src), photos && photos.map(x => P(x).src), name + ': wrong photo list');
  assert(!L.checking && renders > 0, name + ': never finished');
  console.log('  ok    ' + name);
}
(async () => {
  await check('a photo that loads is shown', { info: {}, photo: P('ok1') }, 'ok1');
  await check('a refused photo gives way to the model photo', { info: {}, photo: P('no1'), stock: P('ok-model') }, 'ok-model');
  await check('a photo that never answers gives way too', { photo: P('hang'), stock: P('ok-model') }, 'ok-model');
  await check('nothing loads: no photo, not an empty box', { photo: P('no1'), stock: P('no2') });
  await check('only the photos that load stay in the set', { photo: P('no1'), photos: [P('no1'), P('ok2'), P('ok3')] }, 'ok2', ['ok2', 'ok3']);
  await check('no photo listed', { info: {}, photo: null });
  await check('the app is not answering', 'down');
  assert.deepStrictEqual([...await page.workingPhotos([P('no1'), P('ok1'), null, {}])].map(x => x.src), [P('ok1').src]);
  console.log('  ok    extra photos are checked the same way');

  // the stock photo of a model, from server.js, with the titles Wikipedia's search really gives (January 2027)
  const code = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = code.indexOf('const wikiPhoto ='), z = code.indexOf('// Military serials like', a);
  assert(a > 0 && z > a, 'the stock photo code was not found in server.js');
  let titles = [];
  const server = { loadTypeIndex: async () => ({}), encodeURIComponent, get: async () => ({ status: 200, body: JSON.stringify({ query: { pages: titles.map((title, index) =>
    ({ index, title, fullurl: 'https://wiki.example/' + index, thumbnail: { source: 'https://pics.example/' + index } })) } }) }) };
  vm.createContext(server); vm.runInContext(code.slice(a, z) + '\nthis.stockPhoto = stockPhoto;', server);
  for (const [mfr, model, type, found, want] of [
    ['Mooney', 'M20E', 'M20P', ['Blackwater (company)', 'Mooney M22 Mustang', 'Mooney M20'], 'Mooney M20'],
    ['Cessna', '172S', 'C172', ['Suicide by aircraft', 'Cessna 172'], 'Cessna 172'],
    ['Piper', 'PA-28-140', 'P28A', ['Piper Aircraft', 'Piper PA-28 Cherokee'], 'Piper PA-28 Cherokee'],
    ['Cessna', '172S', 'C17A', ['Cessna 172', 'Cessna 172S Skyhawk'], 'Cessna 172S Skyhawk'], // the exact model wins
    ['Mooney', 'M20E', 'M20X', ['Blackwater (company)', 'M20 motorway'], undefined], // the right number, something else entirely
  ]) { titles = found; assert.strictEqual((await server.stockPhoto(model, mfr, type))?.title, want, `stock photo of a ${mfr} ${model}`); }
  console.log('  ok    the model photo is the right family of plane');
})().catch(e => { console.error('  FAIL  ' + e.message); process.exit(1); });
