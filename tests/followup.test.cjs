const {test} = require('node:test');
const assert = require('node:assert/strict');
const {fixture, index, location} = require('./vault.cjs');

test('compatible orphaned and excluded entries do not block model metadata repair', async () => {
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
  assert.equal((await plugin.hasProviderMismatch()).mismatch, false);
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
  assert.match(v.notices.join(' '), /1 unreadable.*1 incompatible/);
  assert.equal(v.data.get(damaged), '{');
  assert.equal(v.data.get(other), JSON.stringify(foreign));
  assert.deepEqual(await plugin.findSimilarToNote(v.notes[0].path, {threshold: -1}), []);
  v.put(damaged, backup);
  v.put(other, good);
  await plugin.commands['verify-stored-vectors']();
  assert.match(v.notices.at(-1), /3 verified/);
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
  assert.match(v.notices.at(-1), /1 unreadable/);
  assert.equal(v.stats.requests + v.stats.reads + v.stats.indexWrites, 0);
  assert.deepEqual(JSON.parse(v.data.get(index)), previous);
  assert.equal((await plugin.hasProviderMismatch()).mismatch, true);
});
