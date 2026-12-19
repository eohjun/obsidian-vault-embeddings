const {test} = require('node:test');
const assert = require('node:assert/strict');
const {fixture, index, location} = require('./vault.cjs');

test('unverified excluded and orphaned entries preserve the global model label', async () => {
  const v = fixture(3, 3, true);
  const previous = JSON.parse(v.data.get(index));
  previous.model = 'text-embedding-004';
  previous.dimensions = 768;
  v.put(index, JSON.stringify(previous));
  const orphan = v.notes.pop();
  v.files.delete(orphan.path);
  const plugin = await v.load();
  plugin.settings.excludedFolders.push(v.notes[1].path);
  assert.equal((await plugin.embedAllNotes()).skipped, 1);
  assert.equal((await plugin.hasProviderMismatch()).mismatch, true);
  assert.equal(v.stats.vectorReads, 1);
  assert.equal(v.stats.requests, 0);
  assert.equal(v.stats.reads, 1);
  assert.equal(JSON.parse(v.data.get(index)).totalNotes, 3);
  assert.equal(v.stats.vectorWrites, 0);
});

test('a damaged or incompatible vector is preserved and cannot contaminate search', async () => {
  const v = fixture(3, 3, true);
  const plugin = await v.load();
  const damaged = location(v.notes[1].path);
  const backup = v.data.get(damaged);
  v.put(damaged, '{');
  const other = location(v.notes[2].path);
  const good = v.data.get(other);
  const foreign = JSON.parse(good);
  foreign.model = 'another-model';
  v.put(other, JSON.stringify(foreign));
  plugin.settings.excludedFolders.push(v.notes[2].path);
  await plugin.commands['embed-all-notes']();
  assert.match(v.notices.join(' '), /0 incompatible.*1 unreadable/s);
  assert.equal(v.data.get(damaged), '{');
  assert.equal(v.data.get(other), JSON.stringify(foreign));
  assert.deepEqual(await plugin.findSimilarToNote(v.notes[0].path, {threshold: -1}), []);
  v.put(damaged, backup);
  v.put(other, good);
  await plugin.commands['verify-stored-vectors']();
  assert.match(v.notices.at(-1), /2 verified/);
  assert.equal(v.stats.requests, 0);
  assert.equal(v.stats.vectorWrites, 0);
  v.verify();
});

test('failed automatic work requires explicit resume and keeps later edits', async () => {
  const v = fixture(4, 0, true);
  const plugin = await v.load();
  for (const f of v.notes.slice(0, 3)) v.events.modify(f);
  const original = v.host.requestUrl;
  let calls = 0;
  v.host.requestUrl = async req => ++calls === 1 ? original(req) : {status: 429};
  await plugin.processAutoEmbedQueue();
  assert.match(v.notices.at(-1) ?? '', /paused/i);
  v.events.modify(v.notes[3]);
  await plugin.processAutoEmbedQueue();
  assert.equal(calls, 2);
  v.host.requestUrl = original;
  await plugin.commands['resume-auto-embedding']();
  assert.equal(v.stats.requests, 4);
  v.verify();
});

test('edits before and during saving settings are retained', async () => {
  const v = fixture(2, 0, true);
  const plugin = await v.load();
  v.events.modify(v.notes[0]);
  plugin.saveData = async () => v.events.create(v.notes[1]);
  await plugin.saveSettings();
  await plugin.processAutoEmbedQueue();
  assert.equal(v.stats.requests, 2);
  v.verify();
});

test('a refused note waits for manual resume while fresh edits proceed', async () => {
  const v = fixture(2, 0, true);
  const plugin = await v.load();
  const original = v.host.requestUrl;
  let calls = 0;
  v.host.requestUrl = async req => ++calls === 1 ? {status: 413} : original(req);
  v.events.modify(v.notes[0]);
  await plugin.processAutoEmbedQueue();
  await plugin.processAutoEmbedQueue();
  assert.equal(calls, 1);
  v.events.modify(v.notes[1]);
  await plugin.processAutoEmbedQueue();
  assert.equal(calls, 2);
  assert.equal(v.data.has(location(v.notes[0].path)), false);
  await plugin.commands['resume-auto-embedding']();
  assert.equal(calls, 3);
  v.verify();
});

test('an automatic checkpoint failure resumes without buying another vector', async () => {
  const v = fixture(1, 0, true);
  const plugin = await v.load();
  v.hooks.write = path => { if (path === index) throw Error('disk full'); };
  v.events.create(v.notes[0]);
  await plugin.processAutoEmbedQueue();
  assert.equal(JSON.parse(v.data.get(index)).totalNotes, 0);
  v.hooks.write = undefined;
  await plugin.commands['resume-auto-embedding']();
  assert.equal(v.stats.requests, 1);
  assert.equal(v.stats.vectorWrites, 1);
  v.verify();
});

test('verification leaves a missing orphan and its previous model declaration intact', async () => {
  const v = fixture(2, 2, true);
  const orphan = v.notes.pop();
  v.files.delete(orphan.path);
  v.files.delete(location(orphan.path));
  v.data.delete(location(orphan.path));
  const previous = JSON.parse(v.data.get(index));
  previous.model = 'previous-model';
  v.put(index, JSON.stringify(previous));
  const plugin = await v.load();
  await plugin.commands['verify-stored-vectors']();
  assert.match(v.notices.at(-1), /1 orphaned/);
  assert.equal(v.stats.reads, 1);
  assert.equal(v.stats.requests + v.stats.indexWrites, 0);
  assert.deepEqual(JSON.parse(v.data.get(index)), previous);
  assert.equal((await plugin.hasProviderMismatch()).mismatch, true);
});

test('a valid vector ahead of its checkpoint is reused after verification', async () => {
  const v = fixture(1, 1, true);
  const plugin = await v.load();
  v.notes[0].override = 'edit before checkpoint failure';
  v.hooks.write = path => { if (path === index) throw Error('checkpoint interrupted'); };
  await assert.rejects(plugin.embedAllNotes(), /checkpoint interrupted/);
  v.hooks.write = undefined;
  const reloaded = await v.load();
  await reloaded.commands['verify-stored-vectors']();
  assert.match(v.notices.at(-1), /1 out of sync/);
  assert.doesNotMatch(v.notices.at(-1), /backup|restore|damaged/i);
  assert.equal(v.stats.indexWrites, 0);
  assert.equal((await reloaded.embedStaleNotes()).skipped, 1);
  assert.equal(v.stats.requests, 1);
  assert.equal(v.stats.vectorWrites, 1);
  v.verify();
});

test('an unclassified single automatic 400 pauses before another edit', async () => {
  const v = fixture(2, 0, true);
  const plugin = await v.load();
  const original = v.host.requestUrl;
  let calls = 0;
  v.host.requestUrl = async () => { calls++; return {status: 400}; };
  for (const note of v.notes) {
    v.events.modify(note);
    await plugin.processAutoEmbedQueue();
  }
  assert.equal(calls, 1);
  assert.match(v.notices.at(-1), /paused/i);
  v.host.requestUrl = original;
  await plugin.commands['resume-auto-embedding']();
  v.verify();
});

test('overlapping settings saves retain edits and same-storage deletions in order', async () => {
  const v = fixture(3, 1, true);
  const plugin = await v.load();
  const deleted = v.notes.shift();
  v.files.delete(deleted.path);
  const first = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const order = [];
  plugin.saveData = async settings => {
    if (!order.length && settings.autoEmbedDelay === 2000) {
      entered.resolve();
      await first.promise;
    }
    order.push(settings.autoEmbedDelay);
  };
  plugin.settings.autoEmbedDelay = 2000;
  const a = plugin.saveSettings();
  await entered.promise;
  plugin.settings.autoEmbedDelay = 3000;
  const b = plugin.saveSettings();
  v.events.modify(v.notes[0]);
  await v.events.delete(deleted);
  first.resolve();
  await Promise.all([a, b]);
  assert.deepEqual(order, [2000, 3000]);
  assert.equal(v.data.has(location(deleted.path)), false);
  v.events.modify(v.notes[1]);
  await plugin.processAutoEmbedQueue();
  v.verify();
});

test('no edits are accumulated while unconfigured or during first setup', async () => {
  const v = fixture(3, 0, true);
  const plugin = await v.load();
  plugin.settings.googleApiKey = '';
  plugin.saveData = async () => v.events.modify(v.notes[0]);
  await plugin.saveSettings();
  v.events.modify(v.notes[1]);
  plugin.settings.googleApiKey = 'fake';
  plugin.saveData = async () => v.events.create(v.notes[2]);
  await plugin.saveSettings();
  await plugin.processAutoEmbedQueue();
  await plugin.commands['resume-auto-embedding']();
  assert.equal(v.stats.requests, 0);
  v.events.modify(v.notes[0]);
  await plugin.processAutoEmbedQueue();
  assert.equal(v.stats.requests, 1);
});

test('a model change holds queued edits until explicit resume', async () => {
  const v = fixture(1, 0, true);
  const plugin = await v.load();
  plugin.saveData = async () => {};
  v.events.modify(v.notes[0]);
  plugin.settings.model = 'text-embedding-004';
  await plugin.saveSettings();
  await plugin.processAutoEmbedQueue();
  assert.equal(v.stats.requests, 0);
  assert.match(v.notices.at(-1), /paused/i);
  v.hooks.vector = Array(768).fill(.1);
  await plugin.commands['resume-auto-embedding']();
  assert.equal(v.stats.requests, 1);
  assert.equal(JSON.parse(v.data.get(index)).dimensions, 768);
});

test('a recreated note keeps its vector across a deferred deletion', async () => {
  const v = fixture(1, 1, true);
  const plugin = await v.load();
  const note = v.notes[0];
  plugin.saveData = async () => {
    v.files.delete(note.path);
    await v.events.delete(note);
    v.files.set(note.path, note);
    v.events.create(note);
  };
  await plugin.saveSettings();
  await plugin.processAutoEmbedQueue();
  assert.equal(v.stats.requests + v.stats.vectorWrites + v.stats.indexWrites, 0);
  v.verify();
});

test('an edit during temporary service failure is retained for the same configured storage', async () => {
  const v = fixture(1, 0, true);
  const plugin = await v.load();
  plugin.saveData = async () => { throw Error('temporary settings failure'); };
  await assert.rejects(plugin.saveSettings(), /temporary/);
  v.events.modify(v.notes[0]);
  assert.equal(v.stats.requests, 0);
  plugin.saveData = async () => {};
  await plugin.saveSettings();
  await plugin.processAutoEmbedQueue();
  v.verify();
});

test('a deletion queued immediately before a settings save still reaches the same storage', async () => {
  const v = fixture(1, 1, true);
  const plugin = await v.load();
  plugin.saveData = async () => {};
  const deleted = v.notes.shift();
  v.files.delete(deleted.path);
  await Promise.all([v.events.delete(deleted), plugin.saveSettings()]);
  assert.equal(v.data.has(location(deleted.path)), false);
  assert.equal(JSON.parse(v.data.get(index)).totalNotes, 0);
});
