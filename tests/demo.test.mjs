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
    async click(selector) {
      const p = await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'center',behavior:'instant'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,t=document.elementFromPoint(x,y);return {x,y,ok:!!t&&(t===e||e.contains(t)||t.contains(e))}})()`);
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
