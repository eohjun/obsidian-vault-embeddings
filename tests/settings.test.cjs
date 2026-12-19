const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, index, location } = require('./vault.cjs');

async function open(t, count, seed) {
  const v = fixture(count, seed, true);
  const plugin = await v.load();
  let globals = 0;
  v.hooks.confirm = () => { globals++; throw Error('global confirm forbidden'); };
  v.hooks.review = ({accept}) => accept.click();
  t.after(() => {
    assert.equal(globals, 0, 'settings opened a global confirm');
    assert.deepEqual(v.notices, [], 'settings sent a global notice');
    assert.equal(v.hooks.modalOpens + v.hooks.focuses, 0);
  });
  const { tab } = plugin;
  tab.display();
  const root = tab.containerEl;
  assert.notEqual(root.ownerDocument, v.hooks.mainDocument);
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
  test(action + ' stays in settings on acceptance, refusal and zero requests', async t => {
    const v = await open(t, 3, 1);
    const initial = new Map(v.data);
    const previews = [];
    v.hooks.review = ({summary, cancel}) => { previews.push(summary); cancel.click(); };
    await v.buttons[action]();
    assert.equal(v.stats.requests, 0);
    assert.deepEqual(v.data, initial);
    assert.match(previews[0], /All folders.*exclusions applied.*Estimated API requests: 2/s);
    v.stayed();
    assert.match(v.hooks.status.textContent, /Cancelled/);
    v.hooks.review = ({summary, accept}) => { previews.push(summary); accept.click(); };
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

test('Verify, Test and Clear All keep their own confirmation and request behavior', async t => {
  const v = await open(t, 2, 2);
  const initial = new Map(v.data);
  await v.buttons.Verify();
  assert.match(v.hooks.status.textContent, /2 verified/);
  assert.equal(v.stats.requests, 0);
  await v.buttons.Test();
  assert.equal(v.stats.requests, 1);
  assert.match(v.hooks.status.textContent, /valid!/);
  v.hooks.review = ({cancel}) => cancel.click();
  await v.buttons['Clear All']();
  assert.deepEqual(v.data, initial);
  v.hooks.review = ({accept}) => accept.click();
  await v.buttons['Clear All']();
  assert.equal(JSON.parse(v.data.get(index)).totalNotes, 0);
  assert.equal(v.stats.requests, 1);
  v.stayed();
});

test('a second click or Clear All cannot take over an active inline batch', async t => {
  const v = await open(t, 4, 1);
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  v.hooks.request = async () => { entered.resolve(); await response.promise; };
  const active = v.buttons['Update Stale']();
  await entered.promise;
  const {progress, button, status} = v.hooks;
  assert.equal(progress.max, 4);
  assert.equal(progress.value, 1);
  assert.equal(button.textContent, 'Cancel');
  assert.match(status.textContent, /1 \/ 4 checked/);
  for (const label of ['Update Stale', 'Embed All', 'Verify', 'Clear All', 'Test']) await v.buttons[label]();
  assert.equal(v.hooks.prompts, 1);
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
  assert.equal(v.hooks.prompts, 2);
  v.verify();
  v.stayed();
});

test('hiding or redisplaying settings during preview cancels before confirmation', async t => {
  for (const leave of ['hide', 'display']) {
    const v = await open(t, 3, 1);
    const initial = new Map(v.data);
    v.hooks.cachedRead = () => v.tab[leave]();
    const start = v.buttons['Embed All'];
    await start();
    await start();
    assert.equal(v.hooks.prompts, 0);
    assert.equal(v.stats.requests, 0);
    assert.deepEqual(v.data, initial);
    assert.equal(v.tab.containerEl.emptied, leave === 'hide' ? 1 : 2);
    assert.equal(v.hooks.focuses + v.hooks.modalOpens, 0);
  }
});

test('a late response checkpoints once without refocusing or repainting a retired view', async t => {
  const v = await open(t, 3, 0);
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

test('a provider failure leaves settings and prior data in place for a manual retry', async t => {
  const v = await open(t, 2, 1);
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

test('blocked vectors are retained without asking to send or making a request', async t => {
  const v = await open(t, 2, 2);
  const corrupt = location(v.notes[0].path);
  v.put(corrupt, '{');
  const initial = new Map(v.data);
  await v.buttons['Embed All']();
  assert.equal(v.hooks.prompts, 0);
  assert.equal(v.stats.requests, 0);
  assert.match(v.hooks.status.textContent, /1 unreadable.*Estimated API requests: 0/s);
  assert.match(v.hooks.status.textContent, /Finished with errors.*1 failed/);
  assert.deepEqual(v.data, initial);
  v.stayed();
});

for (const action of ['Clear All', 'Update Stale', 'Embed All']) {
  test(action + ' requires explicit popout approval and rejects stale clicks', async t => {
    for (const leave of ['cancel', 'hide', 'pagehide', 'save', 'scope', 'hideAfterClick']) {
      const v = await open(t, 2, 1);
      const before = new Map(v.data);
      const gate = Promise.withResolvers();
      v.hooks.review = gate.resolve;
      const running = v.buttons[action]();
      const {accept, cancel, summary} = await gate.promise;
      assert.equal(cancel.textContent, 'Cancel');
      assert.equal(v.hooks.prompts, 1);
      for (const el of [accept, cancel, v.hooks.status]) {
        assert.equal(el.ownerDocument, v.hooks.popout);
      }
      if (action === 'Clear All') {
        assert.match(accept.textContent, /Delete/);
        assert.match(summary, /cannot be undone.*09_Embedded.*All folders.*excluded/s);
      } else {
        assert.match(accept.textContent, /Send 1 request/);
        assert.match(summary, /All folders.*Estimated API requests: 1.*charges/s);
      }
      await v.buttons[action]();
      assert.equal(v.hooks.prompts, 1);
      assert.equal(v.stats.requests, 0);
      assert.deepEqual(v.data, before);

      if (leave === 'cancel') cancel.click();
      if (leave === 'hide') v.tab.hide();
      if (leave === 'pagehide') v.hooks.popout.defaultView.dispatchEvent(new Event('pagehide'));
      if (leave === 'save') {
        v.plugin.saveData = async () => {};
        v.plugin.settings.autoEmbedDelay += 100;
        await v.plugin.saveSettings();
      }
      if (leave === 'scope') v.plugin.settings.excludedFolders = [];
      if (leave === 'hideAfterClick') {
        accept.click();
        v.tab.hide();
      }
      accept.click();
      await running;
      assert.equal(v.stats.requests + v.stats.indexWrites + v.stats.vectorWrites, 0);
      assert.deepEqual(v.data, before);
    }
  });
}

test('double approval clears only the displayed scope once', async t => {
  const v = await open(t, 2, 2);
  const [retained, cleared] = v.notes;
  v.plugin.settings.excludedFolders.push(retained.path);
  const stored = v.data.get(location(retained.path));
  const gate = Promise.withResolvers();
  v.hooks.review = gate.resolve;
  const running = v.buttons['Clear All']();
  const {accept, summary} = await gate.promise;
  assert.ok(summary.includes(retained.path));
  accept.click();
  accept.click();
  await running;
  assert.equal(v.stats.indexWrites, 1);
  assert.equal(v.stats.vectorReads, 1);
  assert.equal(v.data.get(location(retained.path)), stored);
  assert.ok(!v.data.has(location(cleared.path)));
  assert.match(v.hooks.status.textContent, /cleared/);
});

test('the command palette still asks before sending and the public API keeps its default', async () => {
  const v = fixture(2, 0, true);
  const plugin = await v.load();
  let confirmations = 0;
  v.hooks.confirm = () => { confirmations++; return false; };
  await plugin.commands['update-stale-embeddings']();
  assert.equal(confirmations, 1);
  assert.equal(v.stats.requests, 0);
  await plugin.commands['verify-stored-vectors']();
  assert.match(v.notices.at(-1), /Estimated API requests: 2/);
  assert.equal((await plugin.embedAllNotes()).success, 2);
  assert.equal(confirmations, 1);
  assert.equal(v.hooks.prompts, 0);
  v.verify();
});
