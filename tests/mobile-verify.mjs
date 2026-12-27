import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) {
  for (let i = 0; i < 120; i++) {
    const value = await check();
    if (value) return value;
    await delay(75);
  }
  throw new Error('Timeout: ' + label);
}

const windows = process.platform === 'win32';
const python = process.env.UNIFOOD_TEST_PYTHON ?? (windows ? '.venv/Scripts/python.exe' : 'python3');
const chromeBinary = process.env.UNIFOOD_TEST_CHROME ??
  (windows ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'google-chrome');
const scratch = await mkdtemp(join(resolve(tmpdir()), 'unifood-mobile-'));
const profile = join(scratch, 'chrome');
const server = spawn(python, ['tests/mobile-verify-server.py', scratch], {windowsHide: true, stdio: 'inherit'});
const chrome = spawn(chromeBinary,
  ['--headless=new', '--remote-debugging-port=0', '--no-first-run', '--user-data-dir=' + profile, 'about:blank'],
  {windowsHide: true, stdio: 'ignore'});
function watchChild(child, name) {
  let failure;
  const closed = new Promise(resolve => child.once('close', resolve));
  child.once('error', error => { failure = error; });
  return {
    async readPortFile(file) {
      return until(async () => {
        if (failure) throw failure;
        if (child.exitCode !== null || child.signalCode !== null) throw Error(name + ' stopped during startup');
        try { return await readFile(file, 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }, name);
    },
    async stop() {
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    },
  };
}
const flaskProcess = watchChild(server, 'Flask');
const chromeProcess = watchChild(chrome, 'Chrome');
let socket;
try {
  const port = await flaskProcess.readPortFile(join(scratch, 'flask-port'));
  const origin = 'http://127.0.0.1:' + port.trim();
  const activePort = await chromeProcess.readPortFile(join(profile, 'DevToolsActivePort'));
  const [chromePort, debuggerPath] = activePort.trim().split(/\r?\n/);
  const debuggerOrigin = 'http://127.0.0.1:' + chromePort;
  const version = await fetch(debuggerOrigin + '/json/version').then(response => response.json());
  assert.equal(new URL(version.webSocketDebuggerUrl).pathname, debuggerPath);
  const target = await until(async () => {
    const tabs = await fetch(debuggerOrigin + '/json/list').then(response => response.json());
    return tabs.find(tab => tab.type === 'page');
  }, 'Chrome');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, {once: true});
    socket.addEventListener('error', reject, {once: true});
  });
  let id = 0;
  const pending = new Map();
  const errors = [];
  socket.addEventListener('message', ({data}) => {
    const message = JSON.parse(data);
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(Error(message.error.message));
    else waiter.resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, {resolve, reject});
    socket.send(JSON.stringify({id, method, params}));
  });
  async function run(expression) {
    const response = await send('Runtime.evaluate', {expression, returnByValue: true});
    if (response.exceptionDetails) throw Error(response.exceptionDetails.exception?.description ?? expression);
    return response.result.value;
  }
  const ready = () => run("document.querySelector('#search')?.disabled === false && !!document.querySelector('.card')");
  const viewport = width => send('Emulation.setDeviceMetricsOverride', {width, height: 740, deviceScaleFactor: 1, mobile: width <= 730});
  const visible = selector => run(`!!document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`);
  const tap = async selector => {
    const point = await run(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      element.scrollIntoView({block: 'center'});
      const {x,y,width,height} = element.getBoundingClientRect();
      return {x:x+width/2,y:y+height/2};
    })()`);
    await send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
    await send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
  };
  const select = (selector, value) => run(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    element.value = ${value};
    element.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  const noOverflow = () => run('document.documentElement.scrollWidth === innerWidth');
  const filterRows = () => run(`[...document.querySelectorAll('.filter-row')].map(row => ({
    labels: [...row.querySelectorAll('button')].map(button => button.dataset.category),
    fits: row.scrollWidth === row.clientWidth,
  }))`);
  const expectedFilterRows = [
    {labels: ['all', 'favorites'], fits: true},
    {labels: ['shawarma', 'market', 'coffee', 'food'], fits: true},
  ];
  await send('Runtime.enable');
  await send('Emulation.setTouchEmulationEnabled', {enabled: true});
  await viewport(320);
  await send('Page.navigate', {url: origin});
  await until(ready, 'initial results');
  const firstId = await run("document.querySelector('.place-title').dataset.detail");
  await run("document.querySelector('.place-title').focus(); load(); true");
  await until(ready, 'refreshed cards');
  assert.equal(await run('document.activeElement.dataset.detail'), firstId);
  assert.ok(await visible('#ratings-help'));
  assert.ok(await run("document.querySelector('#ratings-help').offsetHeight >= 44"));
  await tap('#ratings-help');
  await until(() => visible('#ratings-guide[open]'), 'ratings help at 320px');
  assert.ok(await run("document.querySelector('#ratings-guide').scrollWidth <= document.querySelector('#ratings-guide').clientWidth"));
  await tap('#ratings-guide .dialog-close');
  await until(() => run("document.activeElement.id === 'ratings-help'"), 'ratings help closed');
  await tap('[data-save]');
  assert.equal(await run("document.querySelector('#fav-count').textContent"), '1');
  await select('#time', "'12:30'");
  await until(ready, 'MAI plan time');
  assert.equal(await visible('#ratings-help'), false);
  assert.equal(await visible('#result-label'), true);
  // Delay delivery of a real POST response until another campus's details are open.
  await run(`(() => {
    const realFetch = window.fetch.bind(window);
    const gate = new Promise(resolve => { window.releasePlan = resolve; });
    window.fetch = async (...args) => {
      const response = await realFetch(...args);
      if (args[1]?.method === 'POST' && String(args[0]).startsWith('/api/plans?')) {
        window.fetch = realFetch;
        window.planStatusCode = response.status;
        await gate;
      }
      return response;
    };
    const button = document.querySelector('[data-plan]:enabled');
    const savePlan = button.onclick;
    button.onclick = () => savePlan().finally(() => { window.planSettled = true; });
  })()`);
  await tap('.card [data-plan]:enabled');
  await until(() => run('window.planStatusCode === 201'), 'plan written to MAI');
  await select('#university', "'mgsu'");
  await until(ready, 'other campus');
  assert.equal(await run("document.querySelector('#fav-count').textContent"), '0');
  await select('#break', "'1'");
  await until(ready, 'future MGSU slot');
  await tap('.place-title');
  assert.equal(await run("document.querySelector('#detail-check-in').disabled"), true);
  await run('window.releasePlan(); true');
  await until(() => run('window.planSettled'), 'delayed plan response');
  assert.equal(await visible('#detail[open]'), true);
  assert.equal(await run("document.querySelector('#plan-status').textContent"), '');
  assert.equal(await run("document.querySelector('#detail-check-in').disabled"), false);
  await tap('#close-dialog');
  await select('#university', "'mai'");
  await until(ready, 'return to MAI');
  assert.equal(await run("document.querySelector('#fav-count').textContent"), '1');
  await tap('[data-save][aria-pressed=true]');
  console.log('Delayed plan stays in MAI, campus favorites and keyboard focus survive refresh');
  for (const width of [320, 375, 430]) {
    await viewport(width);
    assert.equal(await run('innerWidth'), width);
    assert.equal(await visible('#place-results'), true);
    assert.equal(await visible('#place-map'), true);
    assert.equal(await run("document.querySelector('.filters').nextElementSibling.id"), 'place-map');
    assert.equal(await run("document.querySelector('.filters').getBoundingClientRect().bottom < document.querySelector('#place-map').getBoundingClientRect().top"), true);
    assert.equal(await run("document.querySelector('#place-map').getBoundingClientRect().bottom < document.querySelector('#cards').getBoundingClientRect().top"), true);
    assert.equal(await run("document.querySelector('#workspace').nextElementSibling.id"), 'map-notes');
    assert.equal(await run("document.querySelector('#map-notes').nextElementSibling.tagName"), 'FOOTER');
    assert.equal(await run("document.querySelector('#cards').getBoundingClientRect().bottom < document.querySelector('#map-notes').getBoundingClientRect().top"), true);
    assert.equal(await noOverflow(), true);
    assert.equal(await run("document.querySelector('#cards').scrollHeight > document.querySelector('#cards').clientHeight"), true);
    assert.deepEqual(await filterRows(), expectedFilterRows);
    assert.equal(await run("['#university','#break','#time','.filters button','.place-title','.heart','.locate-place'].every(s => document.querySelector(s).offsetHeight >= 44)"), true);
    assert.equal(await run("document.querySelector('#place-map').offsetWidth === document.querySelector('#workspace').offsetWidth"), true);
    console.log(width + 'px: map between filters and list, touch targets and no horizontal overflow');
  }
  await viewport(375);
  await tap('.place-title');
  assert.equal(await visible('#detail[open]'), true);
  await tap('#detail-check-in');
  assert.equal(await visible('#check-in[open]'), true);
  await tap('.check-in-close');
  const selectedTitle = await run("document.querySelector('.place-title').textContent");
  await tap('[data-locate]');
  assert.equal(await visible('#place-map'), true);
  assert.equal(await run("document.activeElement.id"), 'place-map');
  assert.equal(await run("Math.abs(document.querySelector('#place-map').getBoundingClientRect().top) < 2"), true);
  assert.equal(await run("document.querySelector('.map-place-detail').textContent"), selectedTitle);
  const markerPoint = await until(() => run(`(() => {
    const marker = document.querySelector('.load-map-icon.is-selected');
    marker.scrollIntoView({block: 'center'});
    const {x,y,width,height} = marker.getBoundingClientRect();
    const point = {x: x+width/2, y: y+height/2};
    return marker.contains(document.elementFromPoint(point.x, point.y)) ? point : null;
  })()`), 'selected marker reachable');
  await send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [markerPoint]});
  await send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
  await until(() => visible('.leaflet-popup .popup-check-in'), 'marker popup');
  await tap('.map-reset');
  const scale = await run("document.querySelector('.leaflet-image-layer').style.width");
  await tap('.leaflet-control-zoom-in');
  await until(() => run(`document.querySelector('.leaflet-image-layer').style.width !== ${JSON.stringify(scale)}`), 'map zoom');
  assert.equal(await run("document.querySelector('.map-place-detail').textContent"), selectedTitle);
  await select('#university', "'mgsu'");
  await until(ready, 'MGSU results');
  await select('#time', "document.querySelector('#time').options[1].value");
  await until(ready, 'time results');
  assert.equal(await run("document.querySelector('#visit-date') === null"), true);
  assert.equal(await run("document.querySelector('#plan-time-note').textContent"), 'Это время уже прошло. Записаться нельзя.');
  assert.equal(await visible('.card [data-plan]:enabled'), false);
  await select('#break', "'1'");
  await until(ready, 'later time results');
  assert.equal(await run("document.querySelector('#plan-time-note').textContent"), '');
  await tap('.card [data-plan]:enabled');
  await until(() => run("document.querySelector('#plan-status').textContent.includes('План сохранён')"), 'save plan');
  const cancelSelector = await run(`(() => {
    const button = [...document.querySelectorAll('[data-plan]')].find(b => b.textContent === 'Отменить план');
    return '[data-plan="' + button.dataset.plan + '"]';
  })()`);
  assert.equal(await run(`document.querySelector(${JSON.stringify(cancelSelector)}).closest('.kit-place-card').querySelector('[data-place-status]').textContent.startsWith('План на сегодня')`), true);
  await tap(cancelSelector);
  await until(() => run("document.querySelector('#plan-status').textContent === 'План отменён.'"), 'cancel plan');
  await tap('[data-category=favorites]');
  assert.equal(await visible('#empty'), true);
  const searchState = await run("['#university','#time'].map(id=>document.querySelector(id).value)");
  console.log('375px: detail, check-in, locate, zoom, university, past-time warning, save and cancel today');
  await viewport(1280);
  await until(() => run("document.querySelector('#workspace').lastElementChild.id === 'place-map'"), 'desktop reading order');
  assert.equal(await run("document.querySelector('#map-notes').parentElement.id"), 'place-map');
  assert.equal(await visible('#place-results'), true);
  assert.equal(await visible('#place-map'), true);
  assert.deepEqual(await filterRows(), expectedFilterRows);
  assert.equal(await run("getComputedStyle(document.querySelector('#workspace')).gridTemplateColumns.split(' ').length"), 12);
  assert.equal(await run("getComputedStyle(document.querySelector('#place-map')).gridColumnStart"), 'span 8');
  assert.equal(await run("getComputedStyle(document.querySelector('#place-results')).gridColumnStart"), 'span 4');
  assert.equal(await run("document.querySelector('#place-results').getBoundingClientRect().right < document.querySelector('#place-map').getBoundingClientRect().left"), true);
  assert.deepEqual(await run("['#university','#time'].map(id=>document.querySelector(id).value)"), searchState);
  assert.equal(await run("document.querySelector('[data-category=favorites]').getAttribute('aria-pressed')"), 'true');
  await tap('[data-category=all]');
  assert.equal(await visible('.card'), true);
  assert.equal(await run(`(() => {
    const cards = document.querySelector('#cards');
    const disclaimer = document.querySelector('#place-map .disclaimer');
    return cards.scrollHeight > cards.clientHeight &&
      Math.abs(cards.getBoundingClientRect().bottom - disclaimer.getBoundingClientRect().bottom) < 2;
  })()`), true);
  assert.deepEqual(errors, []);
  console.log('1280px: both columns, retained search, favorites filter and no JavaScript exceptions');

  for (const [width, columns] of [[1280, 4], [375, 2]]) {
    await viewport(width);
    await send('Page.navigate', {url: origin + '/?check-in-test=' + width});
    await until(ready, 'initial cards for check-in');
    assert.equal(await run("document.querySelector('#cards .kit-place-card').querySelectorAll('[data-place-status]').length"), 1);
    const placeId = await run("document.querySelector('#cards .place-title').dataset.detail");
    await tap('#cards .place-title');
    await tap('#detail-check-in');
    assert.equal(await visible('#check-in.kit-check-in[open]'), true);
    assert.equal(await run("document.querySelector('#check-in-submit').disabled"), true);
    assert.equal(await run("getComputedStyle(document.querySelector('.kit-check-in__options')).gridTemplateColumns.split(' ').length"), columns);
    await tap('#check-in label:nth-child(2)');
    assert.equal(await run("document.querySelector('#check-in input:checked').value"), '5-10');
    assert.equal(await run("getComputedStyle(document.querySelector('#check-in input:checked')).clipPath"), 'inset(50%)');
    await tap('#check-in-submit');
    await until(() => run("document.querySelector('#check-in-status').textContent.includes('Сообщение сохранено')"), 'check-in saved');
    await tap('.check-in-close');
    assert.equal(await run(`[...document.querySelectorAll('#cards .kit-place-card')].find(card => card.querySelector('[data-detail]').dataset.detail === ${JSON.stringify(placeId)}).querySelector('[data-place-status]').textContent.includes('Ждём подтверждения')`), true);
    assert.equal(await run("document.querySelector('#cards .place-title').dataset.detail"), placeId);
    assert.deepEqual(errors, []);
    console.log(width + 'px: shared place card and real check-in submission');
  }
  const optionLayout = () => run(`(() => {
    const dialog = document.querySelector('#check-in');
    const options = dialog.querySelector('fieldset');
    return [dialog.offsetWidth, getComputedStyle(options).gridTemplateColumns,
      [...options.querySelectorAll('label')].map(el => el.offsetHeight)];
  })()`);
  const followUpLayouts = new Map();
  // A second planned visitor must see a blind question before the place gets a colour.
  const fixture = JSON.parse(await readFile(join(scratch, 'follow-up.json'), 'utf8'));
  const targetId = JSON.stringify(fixture.id);
  const targetStatus = `[...document.querySelectorAll('.kit-place-card')].find(card =>
    card.querySelector('[data-detail]').dataset.detail === ${targetId}).querySelector('[data-place-status]')`;
  const targetMarker = `[...document.querySelectorAll('.leaflet-marker-icon')].find(el =>
    el.title.startsWith(${JSON.stringify(fixture.name + ':')}))`;
  const firstCard = () => run("document.querySelector('#cards .place-title').dataset.detail");
  const originalFirst = await firstCard();
  assert.equal(await visible('#confirm-visit'), false);
  assert.notEqual(originalFirst, fixture.id);
  assert.equal(await run(`${targetStatus}.textContent.includes('15–20')`), true);
  await send('Network.setCookie', {url: origin, name: fixture.cookie, value: fixture.value});
  await run('load(); true');
  await until(() => visible('#confirm-visit'), 'blind follow-up');
  for (const width of [375, 1280]) {
    await viewport(width);
    assert.ok(await run('document.documentElement.scrollWidth <= innerWidth'));
    const promptSize = await run(`(() => {
      const button = document.querySelector('#confirm-visit');
      return [button.offsetHeight, button.offsetWidth, button.scrollWidth];
    })()`);
    assert.ok(promptSize[0] >= 44 && promptSize[1] >= promptSize[2]);
    assert.equal(await run(`${targetStatus}.textContent.includes('15–20')`), false);
    assert.equal(await run(`${targetMarker}.textContent.includes('15–20')`), false);
    await tap('#ratings-help');
    await until(() => visible('#ratings-guide[open]'), 'ratings guide ' + width);
    assert.ok(await run(`(() => {
      const guide = document.querySelector('#ratings-guide');
      const button = document.querySelector('#ratings-help');
      const close = guide.querySelector('.dialog-close');
      return guide.matches(':modal') && guide.scrollWidth <= guide.clientWidth &&
        guide.offsetHeight <= innerHeight && button.offsetHeight >= 44 && close.offsetWidth >= 44 &&
        document.activeElement === close && button.textContent === document.querySelector('#ratings-title').textContent;
    })()`));
    const guideColors = await run(`[...document.querySelectorAll('#ratings-guide .kit-feedback')]
      .map(el => getComputedStyle(el).backgroundColor)`);
    assert.equal(guideColors.length, 3);
    assert.equal(new Set(guideColors).size, 3);
    if (width === 375) {
      await tap('#ratings-guide .dialog-close');
    } else {
      for (const type of ['keyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', {type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27});
      }
    }
    await until(() => run("!document.querySelector('#ratings-guide').open && document.activeElement.id === 'ratings-help'"),
      'ratings help focus');
    await tap('#confirm-visit');
    assert.equal(await visible('#check-in[open]'), true);
    assert.equal(await run("document.querySelector('#check-in input:checked') === null"), true);
    assert.equal(await run("document.querySelector('#check-in-name').textContent"), fixture.name);
    followUpLayouts.set(width, await optionLayout());
    if (width === 375) await tap('.check-in-close');
  }
  console.log('375px and 1280px: ratings help, map legend and focus return');
  await viewport(375);
  await tap('#check-in label:nth-child(4)');
  await tap('#check-in-submit');
  await until(() => run(`${targetStatus}.textContent.includes('15–20')`), 'confirmed card');
  await tap('.check-in-close');
  assert.equal(await visible('#confirm-visit'), false);
  assert.equal(await firstCard(), fixture.id);
  assert.equal(await run(`${targetMarker}.classList.contains('kit-feedback--failure')`), true);
  assert.equal(await run(`${targetMarker}.textContent.includes('15–20')`), true);
  await viewport(1280);
  await tap('#cards .place-title');
  await tap('#detail-check-in');
  await tap('#check-in label:nth-child(1)');
  await tap('#check-in-submit');
  await until(() => run(`${targetStatus}.textContent.includes('Оценки расходятся')`), 'conflicting reports');
  await tap('.check-in-close');
  assert.equal(await firstCard(), originalFirst);
  assert.equal(await run(`${targetMarker}.classList.contains('kit-feedback--failure')`), false);
  assert.equal(await run(`${targetMarker}.textContent.includes('15–20')`), false);
  assert.deepEqual(errors, []);
  console.log('Blind prompt, confirmation, conflict, marker colour and sort order');

  for (const width of [375, 1280]) {
    await viewport(width);
    await send('Page.navigate', {url: origin + '/ui-kit/check-in-example?width=' + width});
    await until(() => run(`location.search === '?width=${width}' && document.readyState === 'complete' &&
      document.fonts.status === 'loaded' && !!document.querySelector('#open-check-in')`), 'kit example ' + width);
    await tap('#open-check-in');
    await until(() => visible('#check-in[open]'), 'kit dialog ' + width);
    assert.deepEqual(await optionLayout(), followUpLayouts.get(width));
    await tap('.check-in-close');
    await until(async () => !await visible('#check-in[open]'), 'closed kit dialog ' + width);
  }
  assert.deepEqual(errors, []);
  console.log('375px and 1280px: follow-up dialog matches UI Kit');
} finally {
  socket?.close();
  await Promise.all([chromeProcess.stop(), flaskProcess.stop()]);
  assert.equal(dirname(scratch), resolve(tmpdir()));
  await rm(scratch, {recursive:true, force:true, maxRetries:10, retryDelay:150});
}
