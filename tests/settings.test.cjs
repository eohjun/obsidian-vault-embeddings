const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, index, location } = require('./vault.cjs');

async function open(count, seed) {
  const v = fixture(count, seed, true);
  const plugin = await v.load();
  const { tab } = plugin;
  tab.display();
  const root = tab.containerEl;
  root.scrollTop = 510;
  const settings = JSON.stringify(plugin.settings);
  function stayed() {
    assert.equal(v.hooks.modalOpens, 0, 'opened another Obsidian modal');
    assert.equal(v.hooks.focuses, 0, 'forced focus');
    assert.equal(root.emptied, 1);
    assert.equal(root.scrollTop, 510);
    assert.equal(JSON.stringify(plugin.settings), settings);
  }
  return {...v, plugin, tab, stayed};
}

for (const action of ['Update Stale', 'Embed All']) {
  test(action + ' stays in settings on acceptance, refusal and zero requests', async () => {
    const v = await open(3, 1);
    const initial = new Map(v.data);
    const previews = [];
    v.hooks.confirm = text => { previews.push(text); return false; };
    await v.buttons[action]();
    assert.equal(v.stats.requests, 0);
    assert.deepEqual(v.data, initial);
    assert.match(previews[0], /All folders.*exclusions applied.*Estimated API requests: 2/s);
    v.stayed();
    assert.match(v.hooks.status.textContent, /Cancelled/);
    v.hooks.confirm = text => { previews.push(text); return true; };
    await v.buttons[action]();
    assert.equal(previews.length, 2);
    assert.equal(v.stats.requests, 2);
    assert.match(v.hooks.status.textContent, /Complete!.*2 .*1 skipped/);
    v.verify();
    v.stayed();
    const complete = new Map(v.data);
    await v.buttons[action]();
    assert.equal(previews.length, 2);
    assert.equal(v.stats.requests, 2);
    assert.deepEqual(v.data, complete);
    assert.match(v.hooks.status.textContent, /3 skipped/);
    v.stayed();
  });
}

test('Verify, Test and Clear All keep their own confirmation and request behavior', async () => {
  const v = await open(2, 2);
  const initial = new Map(v.data);
  await v.buttons.Verify();
  assert.match(v.notices.at(-1), /2 verified/);
  assert.equal(v.stats.requests, 0);
  await v.buttons.Test();
  assert.equal(v.stats.requests, 1);
  assert.match(v.notices.at(-1), /valid!/);
  v.hooks.confirm = () => false;
  await v.buttons['Clear All']();
  assert.deepEqual(v.data, initial);
  v.hooks.confirm = () => true;
  await v.buttons['Clear All']();
  assert.equal(JSON.parse(v.data.get(index)).totalNotes, 0);
  assert.equal(v.stats.requests, 1);
  v.stayed();
});

test('a second click or Clear All cannot take over an active inline batch', async () => {
  const v = await open(4, 1);
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  let confirmations = 0;
  v.hooks.confirm = () => { confirmations++; return true; };
  v.hooks.request = async () => { entered.resolve(); await response.promise; };
  const active = v.buttons['Update Stale']();
  await entered.promise;
  const {progress, button, status} = v.hooks;
  assert.equal(progress.max, 4);
  assert.equal(progress.value, 1);
  assert.equal(button.textContent, 'Cancel');
  assert.match(status.textContent, /1 \/ 4 checked/);
  for (const label of ['Update Stale', 'Embed All', 'Verify', 'Clear All', 'Test']) await v.buttons[label]();
  assert.equal(confirmations, 1);
  assert.equal(v.stats.requests, 1);
  assert.equal(v.hooks.status, status);
  button.click();
  assert.equal(button.disabled, true);
  response.resolve();
  await active;
  assert.match(status.textContent, /Cancelled/);
  assert.ok(progress.removed && button.removed);
  assert.equal(v.stats.requests, 1);
  assert.equal(JSON.parse(v.data.get(index)).totalNotes, 2);
  await v.buttons['Update Stale']();
  assert.equal(v.stats.requests, 3);
  assert.equal(confirmations, 2);
  v.verify();
  v.stayed();
});

test('hiding or redisplaying settings during preview cancels before confirmation', async () => {
  for (const leave of ['hide', 'display']) {
    const v = await open(3, 1);
    const initial = new Map(v.data);
    let confirmations = 0;
    v.hooks.confirm = () => { confirmations++; return true; };
    v.hooks.cachedRead = () => v.tab[leave]();
    const start = v.buttons['Embed All'];
    await start();
    await start();
    assert.equal(confirmations, 0);
    assert.equal(v.stats.requests, 0);
    assert.deepEqual(v.data, initial);
    assert.equal(v.tab.containerEl.emptied, leave === 'hide' ? 1 : 2);
    assert.equal(v.hooks.focuses + v.hooks.modalOpens, 0);
  }
});

test('a late response checkpoints once without refocusing or repainting a retired view', async () => {
  const v = await open(3, 0);
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  v.hooks.request = async () => { entered.resolve(); await response.promise; };
  const active = v.buttons['Embed All']();
  await entered.promise;
  const old = v.hooks.status;
  const previous = old.textContent;
  v.tab.hide();
  v.tab.display();
  v.tab.containerEl.scrollTop = 73;
  response.resolve();
  await active;
  assert.equal(v.stats.requests, 1);
  assert.equal(JSON.parse(v.data.get(index)).totalNotes, 1);
  assert.equal(old.textContent, previous);
  assert.equal(v.tab.containerEl.scrollTop, 73);
  assert.equal(v.tab.containerEl.emptied, 2);
  assert.equal(v.hooks.focuses + v.hooks.modalOpens, 0);
  await v.buttons['Update Stale']();
  assert.equal(v.stats.requests, 3);
  assert.notEqual(old, v.hooks.status);
  v.verify();
});

test('a provider failure leaves settings and prior data in place for a manual retry', async () => {
  const v = await open(2, 1);
  const initial = new Map(v.data);
  const send = v.host.requestUrl;
  let attempts = 0;
  v.host.requestUrl = async () => { attempts++; return { status: 429 }; };
  await v.buttons['Update Stale']();
  assert.equal(attempts, 1);
  assert.match(v.hooks.status.textContent, /Failed: .*429/);
  assert.deepEqual(v.data, initial);
  v.stayed();
  v.host.requestUrl = send;
  await v.buttons['Update Stale']();
  assert.equal(v.stats.requests, 1);
  v.verify();
  v.stayed();
});

test('blocked vectors are retained without asking to send or making a request', async () => {
  const v = await open(2, 2);
  const corrupt = location(v.notes[0].path);
  v.put(corrupt, '{');
  const initial = new Map(v.data);
  let confirmations = 0;
  v.hooks.confirm = () => { confirmations++; return true; };
  await v.buttons['Embed All']();
  assert.equal(confirmations, 0);
  assert.equal(v.stats.requests, 0);
  assert.match(v.notices.at(-1), /1 unreadable.*Estimated API requests: 0/s);
  assert.match(v.hooks.status.textContent, /Finished with errors.*1 failed/);
  assert.deepEqual(v.data, initial);
  v.stayed();
});
