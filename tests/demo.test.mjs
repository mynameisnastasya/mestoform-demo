// Browser test of the public demo. No packages: Node 22+ and an installed Chrome.
//   node --test tests/demo.test.mjs
// Optional: CHROME_PATH=/path/to/chrome   SHOTS=/dir/for/screenshots
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { inflateSync } from 'node:zlib';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const chromePath = process.env.CHROME_PATH || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].find(existsSync);
const shots = process.env.SHOTS;
const types = { '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.pdf': 'application/pdf' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

let server, origin, chrome, profile, socket, nextId = 0;
const waiting = new Map(), listeners = new Set();

function send(method, params = {}, sessionId) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject, method });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
}

before(async () => {
  assert.ok(chromePath, 'Chrome not found: set CHROME_PATH');
  if (shots) await mkdir(shots, { recursive: true });
  server = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
    try {
      const body = await readFile(join(root, path === '/' ? 'index.html' : path));
      res.writeHead(200, { 'content-type': types[extname(path)] || types['.html'] }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
  profile = await mkdtemp(join(tmpdir(), 'mestoform-test-'));
  chrome = spawn(chromePath, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--disable-extensions', '--hide-scrollbars',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const endpoint = await new Promise((resolve, reject) => {
    let log = '';
    chrome.stderr.on('data', d => { log += d; const m = log.match(/ws:\/\/\S+/); if (m) resolve(m[0]); });
    chrome.on('exit', () => reject(new Error('Chrome exited: ' + log)));
    setTimeout(() => reject(new Error('Chrome did not start: ' + log)), 20000).unref();
  });
  socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (!m.id) { listeners.forEach(fn => fn(m)); return; }
    const w = waiting.get(m.id); waiting.delete(m.id);
    m.error ? w.reject(new Error(`${w.method}: ${m.error.message}`)) : w.resolve(m.result);
  };
}, { timeout: 40000 });

after(async () => {
  socket?.close();
  if (chrome && chrome.exitCode === null) { const gone = new Promise(r => chrome.once('exit', r)); chrome.kill(); await gone; }
  server?.closeAllConnections(); server?.close();
  if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const keys = { Tab: 9, ArrowRight: 39, ArrowLeft: 37, ArrowDown: 40, ArrowUp: 38, Enter: 13, Escape: 27, ' ': 32, w: 87 };

async function open({ width = 1440, height = 900, reduced = false, init } = {}) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const call = (method, params) => send(method, params, sessionId);
  const requests = [], errors = [];
  const listener = m => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Network.requestWillBeSent') requests.push({ url: m.params.request.url, method: m.params.request.method });
    if (m.method === 'Network.webSocketCreated') requests.push({ url: m.params.url, method: 'WS' });
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(JSON.stringify(m.params.args));
  };
  listeners.add(listener);
  for (const domain of ['Page', 'Runtime', 'Network']) await call(`${domain}.enable`);
  await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 700 });
  await call('Emulation.setFocusEmulationEnabled', { enabled: true });
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }] });
  if (init) await call('Page.addScriptToEvaluateOnNewDocument', { source: init });
  const js = async expression => {
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (expression, label = expression) => {
    for (let i = 0; i < 100; i++) { if (await js(expression)) return; await sleep(50); }
    assert.fail('Timed out: ' + label);
  };
  await call('Page.navigate', { url: origin + '/' });
  await until(`location.origin==='${origin}'&&document.readyState==='complete'`);
  return {
    js, until, call, requests, errors,
    // A real mouse click in the middle of the element, so covered or off-screen targets fail.
    // Mouse input counts from the visual viewport, which shifts when a page is wider than the phone.
    async click(selector) {
      const p = await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'center',behavior:'instant'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,t=document.elementFromPoint(x,y),v=visualViewport;return {x:x-v.offsetLeft,y:y-v.offsetTop,ok:!!t&&(t===e||e.contains(t)||t.contains(e))}})()`);
      assert.ok(p.ok, `${selector} is not clickable`);
      for (const type of ['mousePressed', 'mouseReleased']) await call('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 });
    },
    async drag(selector, dx, dy) {
      const p = await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'center',behavior:'instant'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 5; i++) await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x + dx * i / 5, y: p.y + dy * i / 5, button: 'left', buttons: 1 });
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x + dx, y: p.y + dy, button: 'left', clickCount: 1 });
    },
    async press(key, times = 1) {
      const base = { key, code: key.length === 1 && key !== ' ' ? 'Key' + key.toUpperCase() : key === ' ' ? 'Space' : key, windowsVirtualKeyCode: keys[key] };
      const text = key === 'Enter' ? '\r' : key.length === 1 ? key : undefined;
      for (let i = 0; i < times; i++) { await call('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', text, ...base }); await call('Input.dispatchKeyEvent', { type: 'keyUp', ...base }); }
    },
    sheet: () => js(`({fit:document.getElementById('sheet').dataset.fit,name:document.getElementById('sheet-name').textContent,material:document.getElementById('sheet-material').textContent,gain:document.getElementById('sheet-gain').textContent,cost:document.getElementById('sheet-cost').textContent,plan:document.getElementById('sheet-plan-use').getAttribute('href'),layout:document.getElementById('plan').dataset.layout,checks:[...document.querySelectorAll('.sheet-next li')].map(e=>e.textContent).join('|')})`),
    // The rendered canvas area, as pixels: equal strings mean an unchanged picture.
    async picture(selector) {
      await js(`new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(1))))`);
      const clip = await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});const r=e.getBoundingClientRect();return {x:r.x+scrollX,y:r.y+scrollY,width:r.width,height:r.height,scale:1}})()`);
      return (await call('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: true })).data;
    },
    async shot(name, selector = 'body') { if (shots) await writeFile(join(shots, name + '.png'), Buffer.from(await this.picture(selector), 'base64')); },
    async close() { listeners.delete(listener); await send('Target.closeTarget', { targetId }); },
  };
}

const answer = (name, value) => `input[name="${name}"][value="${value}"]`;

test('answers drive the viewer and all 8 combinations have their own trade-off', async () => {
  const p = await open();
  const first = await p.sheet();
  assert.deepEqual([first.fit, first.layout, first.plan], ['fit', 'a', '#mf-plan-a']);

  await p.click(answer('ask-task', 'work'));
  let s = await p.sheet();
  assert.deepEqual([s.layout, s.plan, s.fit], ['b', '#mf-plan-b', 'partial'], 'work for three: B, with a concession');
  assert.match(s.cost, /ни A, ни B/);
  assert.equal(await p.js(`document.querySelector('[data-layout-preview=b]').getAttribute('aria-pressed')`), 'true');
  assert.match(await p.js(`document.getElementById('sheet-announce').textContent`), /Вариант B/);

  const expected = { 'a-dining-3': 'fit', 'a-dining-2': 'fit', 'a-work-3': 'partial', 'a-work-2': 'miss', 'b-dining-3': 'miss', 'b-dining-2': 'partial', 'b-work-3': 'partial', 'b-work-2': 'fit' };
  const costs = new Set();
  for (const [key, fit] of Object.entries(expected)) {
    const [layout, task, seats] = key.split('-');
    await p.click(answer('ask-task', task)); await p.click(answer('ask-seats', seats));
    await p.click(`[data-layout-preview=${layout}]`);
    s = await p.sheet();
    assert.deepEqual([s.layout, s.fit], [layout, fit], key);
    assert.equal(await p.js(`document.querySelector('input[name=ask-task]:checked').value`), task, 'viewer must not rewrite the answer');
    costs.add(s.cost);
  }
  assert.equal(costs.size, 8);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test('viewer choices update the sheet, and the sheet updates the viewer', async () => {
  const p = await open();
  await p.click('[data-layout-preview=b]');
  let s = await p.sheet();
  assert.deepEqual([s.name, s.fit], ['B. Работа у окна', 'miss']);
  assert.equal(await p.js(`[...document.querySelectorAll('.is-current')].every(e=>e.dataset.diff==='b')`), true);

  await p.click('[data-mode=photo]'); await p.click('[data-photo-palette=green]');
  s = await p.sheet();
  assert.equal(s.material, 'Шалфей и дуб'); assert.match(s.checks, /дуба и шалфейной/);
  assert.equal(await p.js(`document.querySelector('${answer('ask-palette', 'green')}').checked`), true);

  await p.click(answer('ask-palette', 'city'));
  assert.equal(await p.js(`document.querySelector('[data-photo-palette=city]').getAttribute('aria-pressed')`), 'true');

  await p.click('#sheet-swap');
  assert.equal((await p.sheet()).layout, 'a');
  assert.equal(await p.js(`document.getElementById('sheet-swap').textContent`), 'Примерить вариант B');

  await p.click('#sheet-show');
  assert.equal(await p.js(`document.querySelector('[data-mode=walk]').getAttribute('aria-pressed')`), 'true');
  await p.until(`Math.abs(document.getElementById('viewer').getBoundingClientRect().top-90)<4`, 'viewer scrolled into view');
  assert.deepEqual(p.errors, []);
  await p.close();
});

test('palette recolours the plans in the viewer and in the sheet, in every mode', async () => {
  const p = await open();
  const viewerPlan = await p.picture('.plan-preview-art'), sheetPlan = await p.picture('#sheet-plan');
  await p.click(answer('ask-palette', 'green'));
  assert.notEqual(await p.picture('.plan-preview-art'), viewerPlan);
  assert.notEqual(await p.picture('#sheet-plan'), sheetPlan);
  await p.click(answer('ask-palette', 'city'));
  const patternVisible = `(()=>{const r=document.querySelector('#mf-floor-lines');return !!r&&!r.closest('[hidden]')})()`;
  await p.click('[data-mode=photo]');
  assert.equal(await p.js(patternVisible), true, 'shared plan pattern must stay outside hidden panels');
  await p.close();
});

test('keyboard only: reach the answers, change them, open the walk view, leave it', async () => {
  const p = await open({ reduced: true });
  await p.js(`document.querySelector('.decide-link').focus()`);
  await p.press('Tab');
  assert.equal(await p.js(`document.activeElement.name`), 'ask-task');
  assert.notEqual(await p.js(`getComputedStyle(document.activeElement.closest('label')).outlineStyle`), 'none', 'visible focus');
  await p.press('ArrowRight');
  assert.equal((await p.sheet()).layout, 'b');
  await p.press('Tab'); await p.press('ArrowLeft');
  assert.equal((await p.sheet()).fit, 'fit');
  await p.press('Tab'); await p.press('ArrowRight');
  assert.equal((await p.sheet()).material, 'Шалфей и дуб');
  await p.press('Tab');
  assert.equal(await p.js(`document.activeElement.id`), 'sheet-show');
  await p.press('Enter');
  assert.equal(await p.js(`document.activeElement.dataset.mode`), 'walk');
  assert.ok(Math.abs(await p.js(`document.getElementById('viewer').getBoundingClientRect().top`) - 90) < 4, 'reduced motion: jump, no animated scroll');
  await p.js(`document.getElementById('studio-canvas').focus({preventScroll:true})`);
  const still = await p.picture('#studio-canvas');
  await p.press('ArrowLeft', 2);
  assert.notEqual(await p.picture('#studio-canvas'), still);
  await p.press('Escape');
  assert.equal(await p.js(`document.activeElement.dataset.mode`), 'plan');
  assert.equal(await p.js(`[...document.querySelectorAll('.decide *')].every(e=>getComputedStyle(e).transitionDuration.split(',').every(t=>parseFloat(t)===0))`), true);
  await p.close();
});

test('photo A/B: both images load, slider moves by mouse and keyboard', async () => {
  const p = await open();
  await p.click('[data-mode=photo]');
  await p.until(`['material-sage','material-walnut'].every(id=>{const i=document.getElementById(id);return i.complete&&i.naturalWidth>0})`, 'photos');
  const split = () => p.js(`document.getElementById('material-stage').style.getPropertyValue('--split')`);
  await p.click('[data-photo-palette=city]'); assert.equal(await split(), '100%');
  const walnut = await p.picture('#material-stage');
  await p.click('[data-photo-palette=green]'); assert.equal(await split(), '0%');
  assert.notEqual(await p.picture('#material-stage'), walnut);
  await p.click('#material-reset'); assert.equal(await split(), '50%');
  await p.js(`document.getElementById('material-range').focus()`); await p.press('ArrowRight', 3);
  assert.equal(await split(), '53%');
  await p.shot('photo-1440', '#demo');
  await p.shot('decision-green-1440', '#decision');
  await p.close();
});

test('3D: orbit and walk render, respond to buttons, drag and keys, and follow the layout', async () => {
  const p = await open();
  for (const mode of ['orbit', 'walk']) {
    await p.click(`[data-mode=${mode}]`);
    const start = await p.picture('#studio-canvas');
    assert.ok(start.length > 8000, 'canvas is not blank');
    await p.click('[data-camera=left]');
    const turned = await p.picture('#studio-canvas'); assert.notEqual(turned, start, mode + ' button');
    await p.drag('#studio-canvas', 90, 10);
    const dragged = await p.picture('#studio-canvas'); assert.notEqual(dragged, turned, mode + ' drag');
    await p.press('w');
    assert.notEqual(await p.picture('#studio-canvas'), dragged, mode + ' key');
    await p.click('[data-camera=reset]');
    const a = await p.picture('#studio-canvas');
    await p.click(answer('ask-task', 'work'));
    await p.click('[data-camera=reset]');
    assert.notEqual(await p.picture('#studio-canvas'), a, mode + ' follows A/B');
    await p.shot(`${mode}-b-1440`, '#demo');
    await p.click(answer('ask-task', 'dining'));
  }
  assert.match(await p.js(`document.getElementById('viewer-notice').textContent`), /WebGL|Canvas/);
  assert.deepEqual(p.errors, []);
  await p.close();
});

// Layout A geometry, read from what the page really draws: SVG attributes, WebGL model matrices, the walk code.
// Units are the model's own conditional units, not a building measurement.
const captureModel = `(()=>{const P=WebGLRenderingContext.prototype,name=P.getUniformLocation,set=P.uniformMatrix4fv,clear=P.clear;
  P.getUniformLocation=function(p,n){const l=name.call(this,p,n);if(l)l.uname=n;return l};
  P.clear=function(...a){window.drawn=[];return clear.apply(this,a)};
  P.uniformMatrix4fv=function(l,t,m){if(l.uname==='uModel')window.drawn.push([...m]);else window.view=[...m];return set.call(this,l,t,m)}})()`;
const chairParts = ['0.49,0.07,0.43', '0.47,0.4,0.07', '0.48,0.1,0.11', '0.055,0.44,0.055'];
const mediaParts = ['1.46,0.4,0.4', '1.49,0.06,0.42', '0.02,0.25,0.02', '1.19,0.68,0.055', '1.08,0.57,0.014'];
const footprint = (cx, cz, w, d, c, s) => { const x = (Math.abs(c) * w + Math.abs(s) * d) / 2, z = (Math.abs(s) * w + Math.abs(c) * d) / 2; return { x0: cx - x, x1: cx + x, z0: cz - z, z1: cz + z }; };
const union = list => list.reduce((a, b) => ({ x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1), z0: Math.min(a.z0, b.z0), z1: Math.max(a.z1, b.z1) }));
// Positive: free space between two footprints. Negative: they intersect by that much.
const gap = (a, b) => Math.max(a.x0 - b.x1, b.x0 - a.x1, a.z0 - b.z1, b.z0 - a.z1);
const same = (a, b, label) => Object.keys(a).forEach(k => assert.ok(Math.abs(a[k] - b[k]) < .002, `${label}: ${k} ${a[k].toFixed(3)} against ${b[k].toFixed(3)}`));
const westFirst = list => list.sort((a, b) => a.x0 - b.x0 || a.z0 - b.z0);

async function layoutA(p) {
  const flat = await p.js(`(()=>{const g=document.getElementById('mf-plan-a'),n=(e,...k)=>k.map(i=>+e.getAttribute(i));
    const f=n(document.querySelector('#mf-plan-base .mf-floor'),'x','y','width','height'),unit=f[2]/6.6,ox=f[0]+f[2]/2,oy=f[1]+f[3]/2;
    const rect=e=>{const [x,y,w,h]=n(e,'x','y','width','height'),t=e.transform.baseVal.consolidate(),m=t?t.matrix:{a:1,b:0,c:0,d:1,e:0,f:0},X=x+w/2,Y=y+h/2;return [(m.a*X+m.c*Y+m.e-ox)/unit,(m.b*X+m.d*Y+m.f-oy)/unit,w/unit,h/unit,m.a,m.b]};
    const t=n(g.querySelector('.mf-feature'),'cx','cy','rx','ry'),dot=n(g.querySelector('circle'),'cx','cy'),key=n(g.querySelector('.mf-key'),'x','y');
    return {unit,ox,oy,chairs:[...g.querySelectorAll('.mf-chair')].map(rect),media:rect(g.querySelector('rect.mf-wood')),counter:rect(document.querySelector('#mf-plan-base .mf-cabinet')),
      table:[(t[0]-ox)/unit,(t[1]-oy)/unit,2*t[2]/unit,2*t[3]/unit,1,0],dot:[(dot[0]-ox)/unit,(dot[1]-oy)/unit],key:[(key[0]-ox)/unit,(key[1]-oy)/unit]}})()`);
  const plan = { ...flat, chairs: westFirst(flat.chairs.map(r => footprint(...r))), media: footprint(...flat.media), counter: footprint(...flat.counter), table: footprint(...flat.table) };

  await p.click('[data-mode=orbit]');
  await p.until('window.drawn&&window.drawn.length>50', 'WebGL scene');
  const parts = (await p.js('window.drawn')).map(m => {
    const size = [Math.hypot(m[0], m[1], m[2]), Math.hypot(m[4], m[5], m[6]), Math.hypot(m[8], m[9], m[10])];
    return { size: size.map(v => +v.toFixed(3)).join(), x: m[12], z: m[14], box: footprint(m[12], m[14], size[0], size[2], m[0] / size[0], m[2] / size[0]) };
  });
  const named = (...sizes) => parts.filter(q => sizes.includes(q.size));
  const seats = named(chairParts[0]);
  const model = {
    seats: westFirst(seats.map(s => s.box)),
    chairs: westFirst(seats.map(s => union(named(...chairParts).filter(q => Math.hypot(q.x - s.x, q.z - s.z) < .26).map(q => q.box)))),
    mediaTop: named(mediaParts[1])[0].box, media: union(named(...mediaParts).map(q => q.box)),
    table: named('1.05,0.09,0.92')[0].box, counter: named('0.74,0.075,2.48')[0].box,
  };

  const source = await readFile(join(root, 'index.html'), 'utf8');
  const canStand = source.match(/function canStand\(x,z\)\{[\s\S]*?\n\}/)[0];
  const obstacles = new Function(`return ${canStand.match(/var a=(\[\[.*\]\]);/)[1]}`)();
  const walk = {
    boxes: obstacles.map(([x, z, w, d, a]) => footprint(x, z, w, d, Math.cos(a), Math.sin(a))),
    canStand: new Function('plan', `${canStand};return canStand`)({ getAttribute: () => 'a' }),
  };
  return { plan, model, walk };
}

test('layout A: three chairs, none of them inside the TV unit, the table or the kitchen', async () => {
  const p = await open({ init: captureModel });
  const { plan, model } = await layoutA(p);
  for (const [name, view] of Object.entries({ '2D': plan, '3D': model })) {
    assert.equal(view.chairs.length, 3, name + ': table for three');
    view.chairs.forEach((chair, i) => {
      assert.ok(gap(chair, view.media) > .1, `${name}: chair ${i} to TV unit ${gap(chair, view.media).toFixed(3)}`);
      assert.ok(gap(chair, view.counter) > .8, `${name}: chair ${i} to kitchen ${gap(chair, view.counter).toFixed(3)}`);
      view.chairs.slice(i + 1).forEach(other => assert.ok(gap(chair, other) > 0, name + ': chairs apart'));
    });
    assert.ok(gap(view.table, view.media) > .5, name + ': table to TV unit');
    assert.ok(gap(view.table, view.counter) > .8, `${name}: table to kitchen ${gap(view.table, view.counter).toFixed(3)}`);
  }
  await p.close();
});

test('layout A: plan, 3D and walk collisions share one geometry, labels point at the table', async () => {
  const p = await open({ init: captureModel });
  const { plan, model, walk } = await layoutA(p);
  same(plan.media, model.mediaTop, 'TV unit 2D/3D'); same(plan.table, model.table, 'table 2D/3D');
  plan.chairs.forEach((c, i) => same(c, model.seats[i], `chair ${i} 2D/3D`));
  for (const [name, box] of [['TV unit', model.mediaTop], ['table', model.table], ...model.seats.map((s, i) => ['chair ' + i, s])]) {
    const hit = walk.boxes.reduce((a, b) => Math.hypot(b.x0 - box.x0, b.z0 - box.z0) < Math.hypot(a.x0 - box.x0, a.z0 - box.z0) ? b : a);
    same(box, hit, name + ' 3D/walk');
  }
  for (const box of [model.media, model.table, ...model.chairs]) for (const x of [box.x0, (box.x0 + box.x1) / 2, box.x1]) for (const z of [box.z0, (box.z0 + box.z1) / 2, box.z1])
    assert.equal(walk.canStand(x, z), false, `walk goes through furniture at ${x.toFixed(2)}, ${z.toFixed(2)}`);
  const aisle = (model.table.x1 + model.counter.x0) / 2;
  for (let z = -1.9; z < 1.2; z += .05) assert.ok(walk.canStand(aisle, z), `kitchen aisle closed at z ${z.toFixed(2)}`);

  const mid = (plan.table.x0 + plan.table.x1) / 2;
  assert.ok(Math.abs(plan.dot[0] - mid) < .05 && plan.dot[1] > plan.table.z0 && plan.dot[1] < plan.table.z1, 'marker on the table');
  assert.ok(Math.abs(plan.key[0] - plan.dot[0]) < .001, 'label lined up with its marker');

  // The same through the real controls: keep walking forward, never end up inside furniture.
  await p.click('[data-mode=walk]'); await p.js(`document.getElementById('studio-canvas').focus({preventScroll:true})`);
  await p.press('w', 20);
  await p.js(`new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(1))))`);
  const m = await p.js('window.view');
  // The eye is the point whose clip x and w are zero at eye height 1.52.
  const [a, b, c, d] = [m[0], m[8], m[3], m[11]], e = -(m[4] * 1.52 + m[12]), f = -(m[7] * 1.52 + m[15]), det = a * d - b * c;
  const eye = { x: (e * d - b * f) / det, z: (a * f - e * c) / det };
  assert.ok(eye.z < 1.4, 'walked forward');
  assert.ok(walk.canStand(eye.x, eye.z), `stopped inside furniture at ${eye.x.toFixed(2)}, ${eye.z.toFixed(2)}`);
  assert.match(await p.js(`document.getElementById('camera-status').textContent`), /На пути мебель/);
  assert.deepEqual(p.errors, []);
  await p.close();
});

test('layout A: visible gap and readable label on every screen, in both palettes', async () => {
  for (const width of [320, 390, 768, 1440]) {
    const p = await open({ width, height: width < 700 ? 844 : 900, reduced: true, init: captureModel });
    for (const palette of ['city', 'green']) {
      await p.click('[data-mode=plan]'); await p.click(answer('ask-palette', palette));
      assert.ok(await p.js(`document.getElementById('plan').classList.contains('layout-${palette}')`), `${width}: palette ${palette} applied`);
      // Every plan on screen comes from the same drawing, so measure it at its real size in each place.
      const views = await p.js(`[...document.querySelectorAll('svg:has(use[href="#mf-plan-a"])')].filter(e=>e.getBoundingClientRect().width>0).map(svg=>{
        const v=svg.cloneNode(false),k=svg.getBoundingClientRect().width/560,box=e=>{const r=e.getBoundingClientRect();return {x0:r.left,x1:r.right,z0:r.top,z1:r.bottom}};v.removeAttribute('id');
        v.append(document.getElementById('mf-plan-base').cloneNode(true),document.getElementById('mf-plan-a').cloneNode(true));v.style.cssText='display:block;position:fixed;left:0;top:0;width:'+560*k+'px;height:'+402*k+'px';svg.parentNode.append(v);
        const g=v.lastChild,out={k,chairs:[...g.querySelectorAll('.mf-chair')].map(box),media:box(g.querySelector('rect.mf-wood')),key:box(g.querySelector('.mf-key')),kitchen:[...v.firstChild.querySelectorAll('.mf-cabinet,.mf-appliance')].map(box)};v.remove();return out})`);
      assert.ok(views.length >= 2, `${width}: plan in the viewer and in the sheet`);
      for (const v of views) {
        const free = Math.min(...v.chairs.map(c => gap(c, v.media)));
        assert.ok(free > 3, `${width} ${palette}: ${free.toFixed(1)} px between chair and TV unit`);
        for (const other of [...v.chairs, ...v.kitchen, v.media]) assert.ok(gap(v.key, other) > 0, `${width} ${palette}: label covers furniture`);
      }
      await p.click('[data-mode=orbit]'); await p.until('window.drawn&&window.drawn.length>50', 'WebGL scene');
      if (width === 390 || width === 1440) await p.shot(`a-orbit-${palette}-${width}`, '#viewer');
      if (palette === 'city' && width === 1440) { await p.click('[data-mode=walk]'); await p.shot('a-walk-1440', '#viewer'); }
      await p.click('[data-mode=plan]'); await p.shot(`a-plan-${palette}-${width}`, '#viewer');
    }
    assert.deepEqual(p.errors, []);
    await p.close();
  }
});

test('layout A: the sample PDF and its page preview show the same dining group', async () => {
  const p = await open({ init: captureModel });
  const { plan } = await layoutA(p);
  const chairZ = (plan.chairs[0].z0 + plan.chairs[0].z1) / 2;
  const probes = [
    ['TV unit next to the chair', plan.media.x1 - .04, 'wood'],
    ['floor just outside the table rim', plan.table.x0 - .025, 'floor', -.28],
    ['east side of the table', plan.table.x1 - .08, 'table'],
    ['floor east of the table', plan.table.x1 + .1, 'floor'],
  ].map(([label, x, is, dz = 0]) => ({ label, is, x: x * plan.unit + plan.ox, y: (chairZ + dz) * plan.unit + plan.oy }));
  const colours = { wood: [187, 160, 132], floor: [238, 232, 219], table: [204, 225, 199] };
  const check = (where, pixel) => probes.forEach(q => {
    const got = pixel(q.x, q.y), off = Math.max(...colours[q.is].map((v, i) => Math.abs(v - got[i])));
    assert.ok(off < 22, `${where}, ${q.label}: ${got} is not ${q.is}`);
  });

  // Plan A is the first of the two 1900 px drawings in the PDF: ASCII85 + Flate, 8-bit RGB.
  const pdf = (await readFile(join(root, 'sample-mestoform-v1.pdf'))).toString('latin1');
  const at = pdf.search(/\/ColorSpace \/DeviceRGB[^>]*\/Width 1900/), from = pdf.indexOf('stream', at) + 6;
  const text = pdf.slice(from, pdf.indexOf('~>', from)).replace(/\s/g, '').replace(/z/g, '!!!!!');
  const bytes = Buffer.alloc(Math.ceil(text.length / 5) * 4);
  for (let i = 0; i < text.length; i += 5) { let n = 0; for (let k = 0; k < 5; k++) n = n * 85 + (i + k < text.length ? text.charCodeAt(i + k) - 33 : 84); bytes.writeUInt32BE(n % 2 ** 32, i / 5 * 4); }
  const raster = inflateSync(bytes.subarray(0, Math.floor(text.length * 4 / 5)));
  check('PDF page 2', (x, y) => { const i = (Math.round(y * 1900 / 560) * 1900 + Math.round(x * 1900 / 560)) * 3; return [...raster.subarray(i, i + 3)]; });

  // The preview is page 2 (841.89 x 595.28 pt) at 880 px; the drawing sits at 66, 200.45 pt and is 323.94 pt wide.
  const image = await p.js(`(async()=>{const i=new Image();i.src=document.querySelector('.specimen-art img').src;await i.decode();const c=document.createElement('canvas');c.width=i.naturalWidth;c.height=i.naturalHeight;const g=c.getContext('2d');g.drawImage(i,0,0);
    return ${JSON.stringify(probes)}.map(q=>[...g.getImageData(Math.round((66+q.x*323.94/560)*880/841.89),Math.round((200.45+q.y*323.94/560)*880/841.89),1,1).data].slice(0,3))})()`);
  check('preview', (x, y) => image[probes.findIndex(q => q.x === x && q.y === y)]);
  await p.close();
});

test('without 3D the sheet offers the plan instead of a dead button', async () => {
  const p = await open({ init: `HTMLCanvasElement.prototype.getContext=()=>null` });
  assert.match(await p.js(`document.getElementById('sheet-show-label').textContent`), /план A/);
  await p.click('#sheet-show');
  assert.equal(await p.js(`document.querySelector('[data-mode=plan]').getAttribute('aria-pressed')`), 'true');
  assert.deepEqual(p.errors, []);
  await p.close();
});

test('no horizontal overflow, clipped text or small targets at 320, 390, 768 and 1440', async () => {
  for (const width of [320, 390, 768, 1440]) {
    const p = await open({ width, height: width < 700 ? 844 : 900 });
    await p.js(`document.querySelectorAll('img').forEach(i=>i.loading='eager')`);
    for (const mode of ['plan', 'photo', 'orbit', 'walk']) {
      await p.click(`[data-mode=${mode}]`);
      assert.ok(await p.js(`document.documentElement.scrollWidth<=innerWidth`), `${width} ${mode}: page overflow`);
    }
    await p.click('[data-mode=plan]'); await p.click(answer('ask-task', 'work'));
    const bad = await p.js(`[...document.querySelectorAll('.decide *')].filter(e=>!e.closest('.sr-only,svg')&&(e.scrollWidth>e.clientWidth+1&&e.clientWidth>0||e.getBoundingClientRect().right>innerWidth+.5)).map(e=>e.className||e.tagName)`);
    assert.deepEqual(bad, [], `${width}: clipped`);
    const small = await p.js(`[...document.querySelectorAll('.ask-option,.decide button,.decide-link')].filter(e=>e.getBoundingClientRect().height<44).length`);
    assert.equal(small, 0, `${width}: targets under 44px`);
    await p.shot(`decision-${width}`, '#decision');
    if (width !== 320) await p.shot(`page-${width}`);
    await p.close();
  }
});

test('header fits the first screen at 320, 350, 360 and 390: logo, button, no sideways scroll', async () => {
  const problems = [];
  for (const width of [320, 350, 360, 390]) {
    const p = await open({ width, height: 844 });
    const check = (ok, text) => { if (!ok) problems.push(`${width}: ${text}`); };
    await p.until(`document.querySelector('.brand-lockup').complete`, 'logo');
    const h = await p.js(`(()=>{
      const box=e=>{const r=e.getBoundingClientRect();return {l:r.left,r:r.right,t:r.top,b:r.bottom,w:r.width,h:r.height}};
      const header=document.querySelector('.header'),logo=document.querySelector('.brand-lockup'),cta=document.querySelector('.head-cta'),v=visualViewport;
      const label=document.createRange();label.selectNodeContents(cta.firstChild);const c=box(cta),css=getComputedStyle(cta);
      const hit=[[c.l+2,c.t+1],[c.r-2,c.t+1],[c.l+2,c.b-1],[c.r-2,c.b-1]].every(([x,y])=>cta.contains(document.elementFromPoint(x,y)));
      const out={view:[innerWidth,v.width,v.scale,v.offsetLeft,v.offsetTop,scrollY],page:document.documentElement.scrollWidth,
        header:box(header),logo:box(logo),cta:c,label:box(label),lines:new Set([...label.getClientRects()].map(r=>Math.round(r.top))).size,
        ratio:logo.naturalWidth/logo.naturalHeight,text:cta.textContent.trim(),href:cta.getAttribute('href'),font:parseFloat(css.fontSize),hit,
        shown:css.visibility==='visible'&&+css.opacity===1,masked:[document.documentElement,document.body,header,header.firstElementChild,cta].filter(e=>getComputedStyle(e).overflowX!=='visible').length};return out})()`);
    // innerWidth itself grows with an overflowing page on phones, so compare with the requested width only.
    check(h.view.join() === [width, width, 1, 0, 0, 0].join(), `first screen is ${h.view}`);
    check(h.page === width, `page is ${h.page} px wide`);
    check(h.masked === 0, 'overflow is hidden instead of fixed');
    check(h.header.l === 0 && h.header.r === width, `header ends at ${h.header.r}`);
    const margin = width < 360 ? 12 : 0;
    for (const name of ['logo', 'cta']) check(h[name].l >= margin && h[name].r <= width - margin && h[name].t >= h.header.t && h[name].b <= h.header.b, `${name} spans ${h[name].l.toFixed(1)} to ${h[name].r.toFixed(1)}`);
    check(h.cta.l - h.logo.r >= 8, `logo and button are ${(h.cta.l - h.logo.r).toFixed(1)} px apart`);
    check(h.logo.w >= 130 && Math.abs(h.logo.w / h.logo.h - h.ratio) < .1, `logo is ${h.logo.w.toFixed(1)} x ${h.logo.h.toFixed(1)}`);
    check(h.text === 'Посмотреть пример ↗' && h.href === '#example' && h.shown, `button is "${h.text}" to ${h.href}`);
    check(h.font >= 12 && h.lines === 1 && h.label.l >= h.cta.l && h.label.r <= h.cta.r, `button label: ${h.font} px, ${h.lines} lines`);
    check(h.hit && (width >= 360 || h.cta.h >= 44), `button target is ${h.cta.h.toFixed(1)} px high`);
    await p.shot(`header-${width}`, '.header');
    await p.click('.head-cta');
    await p.until(`location.hash==='#example'`, 'button opens the example');
    await p.close();
  }
  assert.deepEqual(problems, []);
});

test('PDF opens and is labelled as a general sample', async () => {
  const p = await open();
  assert.match(await p.js(`document.querySelector('.specimen-copy').textContent`), /Общий образец[\s\S]*Файл один для всех/);
  const href = await p.js(`document.querySelector('.specimen-link').href`);
  const res = await fetch(href), body = Buffer.from(await res.arrayBuffer());
  assert.equal(res.status, 200); assert.equal(body.subarray(0, 5).toString(), '%PDF-');
  await p.close();
});

test('nothing leaves the page: no foreign requests, storage, personal fields or forms', async () => {
  const p = await open();
  for (const s of ['[data-mode=photo]', '[data-photo-palette=green]', '[data-mode=orbit]', '[data-mode=walk]', answer('ask-task', 'work'), answer('ask-seats', '2'), '#sheet-swap', '#sheet-show']) await p.click(s);
  await sleep(500);
  assert.ok(p.requests.length > 1);
  assert.deepEqual(p.requests.filter(r => r.method !== 'GET' || !(r.url.startsWith(origin + '/') || r.url.startsWith('data:'))), []);
  assert.deepEqual(p.requests.filter(r => new URL(r.url).search), [], 'no data in URLs');
  assert.deepEqual(await p.js(`(async()=>({local:localStorage.length,session:sessionStorage.length,cookie:document.cookie,db:(await indexedDB.databases()).length,url:location.pathname+location.search}))()`), { local: 0, session: 0, cookie: '', db: 0, url: '/' });
  assert.deepEqual(await p.js(`[...document.querySelectorAll('form,textarea,select,input:not([type=radio]):not([type=range])')].length`), 0);
  const source = await readFile(join(root, 'index.html'), 'utf8');
  assert.doesNotMatch(source, /fetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|localStorage|sessionStorage|indexedDB|document\.cookie/);
  await p.close();
});
