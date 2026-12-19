const {test} = require('node:test');
const assert = require('node:assert/strict');
const {fixture, location, index, noteId} = require('./vault.cjs');

test('cancel after an in-flight save, then restart without paying twice', async () => {
  const v = fixture(160, 2, true);
  const plugin = await v.load();
  const original = v.data.get(location(v.notes[0].path));
  v.hooks.request = () => {
    if (v.stats.requests === 133) plugin.commands['cancel-embedding']?.();
  };
  await plugin.commands['embed-all-notes']();
  assert.equal(v.stats.requests, 133);
  assert.match(v.notices.at(-1), /cancel/i);
  assert.equal(JSON.parse(v.data.get(index)).totalNotes, 135);
  assert.equal(v.stats.indexWrites, 2);
  await (await v.load()).embedStaleNotes();
  assert.equal(v.stats.requests, 158);
  assert.equal(v.stats.vectorWrites, 158);
  assert.equal(v.data.get(location(v.notes[0].path)), original);
  v.verify();
});

test('reuse orphaned vectors even when the previous index write failed', async () => {
  const v = fixture(5, 2, true);
  const plugin = await v.load();
  const old = v.data.get(index);
  v.hooks.write = path => { if (path === index) throw Error('storage full'); };
  await assert.rejects(plugin.embedAllNotes(), /storage full/);
  assert.equal(v.data.get(index), old);
  v.hooks.write = undefined;
  await (await v.load()).embedAllNotes();
  assert.equal(v.stats.requests, 3);
  v.verify();
});

test('stale run repairs a missing file, a changed note and index drift only', async () => {
  const v = fixture(6, 6, true);
  const missing = location(v.notes[1].path);
  v.data.delete(missing);
  v.files.delete(missing);
  v.notes[2].override = 'edited';
  const saved = JSON.parse(v.data.get(index));
  saved.notes[noteId(v.notes[3].path)].contentHash = 'old';
  v.put(index, JSON.stringify(saved));
  const plugin = await v.load();
  assert.deepEqual(await plugin.embedStaleNotes(), {updated: 2, skipped: 4, failed: 0});
  assert.equal(v.stats.requests, 2);
  assert.equal(v.stats.lists, 1);
  assert.equal(v.stats.reads, 6);
  assert.equal(v.stats.indexWrites, 1);
  v.verify();
  await plugin.embedAllNotes();
  assert.equal(v.stats.indexWrites, 1);
  assert.equal(v.stats.requests, 2);
});

test('read failures, invalid responses and failed saves are retryable', async () => {
  const v = fixture(5, 1, true);
  const plugin = await v.load();
  v.hooks.cachedRead = f => { if (f === v.notes[1]) throw Error('read'); };
  v.hooks.write = path => { if (path === location(v.notes[2].path)) throw Error('write'); };
  v.hooks.request = text => {
    v.hooks.vector = text.endsWith(v.notes[3].path) ? [NaN] : undefined;
  };
  assert.deepEqual(await plugin.embedAllNotes(), {success: 1, skipped: 1, failed: 3});
  assert.equal(JSON.parse(v.data.get(index)).totalNotes, 2);
  v.hooks.cachedRead = v.hooks.write = v.hooks.request = undefined;
  assert.equal((await plugin.embedAllNotes()).success, 3);
  v.verify();
});

test('a corrupt index never becomes an empty successful update', async () => {
  const v = fixture(4, 3, true);
  v.put(index, '{');
  const plugin = await v.load();
  await assert.rejects(plugin.embedAllNotes());
  assert.equal(v.stats.requests, 0);
  assert.equal(v.data.get(index), '{');
});

test('inline cancellation and leaving settings stop the batch, with no work after unload', async () => {
  for (const action of ['button', 'hide', 'unload']) {
    const v = fixture(12, 0, true);
    const plugin = await v.load();
    plugin.tab.display();
    v.hooks.review = ({accept}) => accept.click();
    let unloading;
    v.hooks.request = () => {
      if (action === 'button') v.hooks.button.click();
      if (action === 'hide') plugin.tab.hide();
      if (action === 'unload') unloading = plugin.onunload();
    };
    await v.buttons[action === 'button' ? 'Embed All' : 'Update Stale']();
    await unloading;
    assert.equal(v.stats.requests, 1);
    assert.equal(JSON.parse(v.data.get(index)).totalNotes, 1);
    if (action !== 'hide') assert.match(v.hooks.status.textContent, /Cancelled/);
    assert.equal(v.hooks.modalOpens, 0);
  }
});

test('startup replay, duplicate batches, deferred edits and deletion', async () => {
  const v = fixture(10, 2, true);
  let ready;
  v.hooks.layout = fn => { ready = fn; };
  const plugin = await v.load();
  assert.equal(v.events.create, undefined);
  ready();
  let deletion;
  v.hooks.request = async () => {
    if (v.stats.requests !== 1) return;
    await assert.rejects(plugin.embedStaleNotes(), /already running/);
    await assert.rejects(plugin.clearAllEmbeddings(), /Cancel/);
    v.notes[0].override = 'modified after embedding';
    v.events.modify(v.notes[0]);
    v.events.create(v.notes[0]);
    await plugin.processAutoEmbedQueue();
    deletion = v.events.delete(v.notes[1]);
  };
  await plugin.embedAllNotes();
  await deletion;
  assert.ok(!v.data.has(location(v.notes[1].path)));
  v.notes.splice(1, 1);
  await plugin.processAutoEmbedQueue();
  assert.equal(v.stats.requests, 9);
  v.verify();
});

test('a path collision cannot overwrite or delete the original vector', async () => {
  const v = fixture(1, 1, true);
  const plugin = await v.load();
  const path = v.notes[0].path;
  const other = path.replace('00.md', '1\u0011.md');
  assert.equal(noteId(path), noteId(other));
  const file = new v.host.TFile(other);
  file.override = 'other note';
  v.files.set(other, file);
  v.events.modify(file);
  await plugin.processAutoEmbedQueue();
  await v.events.delete(file);
  assert.equal(v.stats.requests, 0);
  v.verify();
});

test('preserve stale-only semantics and migrate only mismatched vectors on Embed All', async () => {
  const v = fixture(4, 4, true);
  const path = location(v.notes[3].path);
  const old = JSON.parse(v.data.get(path));
  old.model = 'text-embedding-004';
  old.vector = old.vector.slice(0, 768);
  old.dimensions = 768;
  v.put(path, JSON.stringify(old));
  const previous = JSON.parse(v.data.get(index));
  previous.model = old.model;
  previous.dimensions = old.dimensions;
  v.put(index, JSON.stringify(previous));
  const plugin = await v.load();
  assert.equal((await plugin.embedStaleNotes()).skipped, 4);
  assert.equal(v.stats.requests, 0);
  assert.equal((await plugin.hasProviderMismatch()).mismatch, true);
  assert.equal((await plugin.embedAllNotes()).success, 1);
  assert.equal(v.stats.requests, 1);
  assert.equal((await plugin.hasProviderMismatch()).mismatch, false);
  v.verify();
});

test('do not replace unreadable vectors or continue a cancelled read', async () => {
  const v = fixture(4, 2, true);
  const plugin = await v.load();
  const path = location(v.notes[0].path);
  v.hooks.read = p => { if (p === path) throw Error('read denied'); };
  await plugin.commands['embed-current-note']();
  assert.match(v.notices.at(-1), /failed/);
  v.hooks.read = undefined;
  const controller = new AbortController();
  v.hooks.cachedRead = () => controller.abort();
  await assert.rejects(plugin.embedAllNotes(undefined, controller.signal), /cancelled/);
  assert.equal(v.stats.reads, 2);
  assert.equal(v.stats.requests, 0);
  assert.equal(v.stats.vectorWrites, 0);
  v.hooks.cachedRead = undefined;
  v.notes[0].override = 'modified';
  await plugin.commands['embed-current-note']();
  assert.equal(v.stats.requests, 1);
  assert.equal(v.stats.indexWrites, 1);
  await plugin.embedAllNotes();
  assert.equal(v.stats.requests, 3);
  v.verify();
});
