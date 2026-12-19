const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, index, location, noteId } = require('./vault.cjs');

const wiki = '01_Wiki';
const other = '01_Wiki-old/a.md';
const secret = '01_Wiki/Private/b.md';
const excludedFolders = ['01_Wiki/Private', 'excluded'];
const config = {googleApiKey: 'fake', provider: 'google', model: 'gemini-embedding-001', excludedFolders};

function sample(n = 3) {
  const v = fixture(0, 0, true);
  const folder = new v.host.TFolder();
  folder.path = wiki;
  v.files.set(wiki, folder);
  const paths = [other, secret, ...Array.from({length:n}, (_,i) => wiki + (i ? '/Sub/' : '/') + i + '.md')];
  for (const path of paths) {
    const note = new v.host.TFile(path);
    note.override = '합성 ' + path;
    v.files.set(path, note);
    v.notes.push(note);
  }
  v.hooks.loadData = async () => ({...config, includeFolder: wiki});
  return v;
}

async function seeded(n) {
  const v = sample(n);
  const loadScope = v.hooks.loadData;
  v.hooks.loadData = async () => ({...config, excludedFolders: ['excluded']});
  await (await v.load()).embedAllNotes();
  v.verify();
  v.hooks.loadData = loadScope;
  const original = [other,secret].map(p => v.data.get(location(p)));
  for (const key in v.stats) v.stats[key] = 0;
  const touched = [];
  v.hooks.cachedRead = f => touched.push(f.path);
  v.hooks.read = p => { if (p !== index) touched.push(p); };
  v.hooks.request = text => touched.push(text);
  v.checkBoundary = () => {
    for (const p of [other, secret]) {
      assert.ok(!touched.some(s => s.includes(p) || s === location(p)), 'unexpected I/O');
    }
    assert.deepEqual([other,secret].map(p => v.data.get(location(p))), original);
  };
  return v;
}

test('folder selector preserves flat settings, rejects unsafe scope and never queues startup work', async () => {
  const v = sample();
  let ready;
  v.hooks.layout = fn => { ready = fn; };
  v.hooks.loadData = async () => ({...config, extra: 'keep'});
  const plugin = await v.load();
  assert.equal(v.events.create, undefined);
  assert.equal(v.events.modify, undefined);
  ready();
  assert.equal(plugin.isPathAllowed(other), true);
  assert.equal(plugin.isPathAllowed(secret), false);
  plugin.tab.display();
  assert.equal(v.hooks.folder, '');
  assert.ok(v.hooks.folders.includes(wiki));
  let snapshot;
  plugin.saveData = async data => { snapshot = data; };
  v.events.modify(v.notes[0]);
  await v.hooks.changeFolder(wiki);
  assert.deepEqual(snapshot, {...plugin.settings, includeFolder: wiki, extra: 'keep'});
  assert.equal(plugin.isPathAllowed(other), false);
  assert.equal(plugin.isPathAllowed(secret), false);
  assert.equal(plugin.isPathAllowed(v.notes[3].path), true);
  for (const path of ['01_Wiki/../x.md','/01_Wiki/x.md','01_Wiki//x.md','01_Wiki/./x.md','01_Wiki/Private\\x.md']) {
    assert.equal(plugin.isPathAllowed(path), false);
  }
  await plugin.commands['resume-auto-embedding']();
  for (const folder of ['/', '../', '  ', './', '01_Wiki//', '/01_Wiki', '01_Wiki/..', 'missing', null]) {
    plugin.settings.includeFolder = folder;
    assert.equal((await plugin.verifyStoredVectors()).total, 0);
    assert.equal((await plugin.embedAllNotes()).success, 0);
  }
  assert.equal(v.stats.reads + v.stats.vectorReads + v.stats.requests, 0);
});

test('search intersects both scopes before I/O and skips orphans, excluded IDs and empty queries', async () => {
  const v = await seeded();
  const plugin = await v.load();
  const [, , root, sub, last] = v.notes;
  const options = {includeFolder: wiki + '/Sub', threshold: -1, excludeNoteIds: [noteId(last.path)]};
  assert.deepEqual((await plugin.searchSimilar('query', options)).map(r => r.notePath), [sub.path]);
  assert.equal(v.stats.vectorReads, 1);
  assert.equal(v.stats.requests, 1);
  assert.deepEqual(await plugin.findSimilarToNote(other), []);
  assert.deepEqual(await plugin.findSimilarToNote(root.path, options), []);
  for (const folder of ['/', '../', '01_Wiki-old', '01_Wiki/Private']) {
    assert.deepEqual(await plugin.searchSimilar('query', {includeFolder: folder}), []);
  }
  assert.deepEqual(await plugin.searchSimilar('query', {excludeFolders: [wiki]}), []);
  assert.equal(v.stats.vectorReads, 1);
  assert.equal(v.stats.requests, 1);
  v.files.delete(last.path);
  assert.deepEqual((await plugin.findSimilarToNote(root.path, {threshold:-1})).map(r => r.notePath), [sub.path]);
  assert.equal(v.stats.vectorReads, 3);
  assert.equal(v.stats.reads, 0);
  v.checkBoundary();
});

test('local audit, refusal, exact repair, reuse and repeat with a mixed global index', async () => {
  const v = await seeded(10);
  const plugin = await v.load();
  const [current, missing, changed, model, dim, lag, unlisted, corrupt, orphan, fresh] = v.notes.slice(2);
  const saved = JSON.parse(v.data.get(index));
  for (const f of [missing, fresh]) {
    v.data.delete(location(f.path));
    v.files.delete(location(f.path));
  }
  changed.override = 'same mtime, new content';
  const edit = (f, mutate) => {
    const row = JSON.parse(v.data.get(location(f.path)));
    mutate(row);
    v.put(location(f.path), JSON.stringify(row));
  };
  edit(model, row => { row.model = 'previous'; });
  edit(dim, row => { row.dimensions = 2; row.vector = [1,2]; });
  saved.notes[noteId(lag.path)].contentHash = 'behind';
  for (const f of [unlisted, fresh]) delete saved.notes[noteId(f.path)];
  saved.totalNotes -= 2;
  v.put(index, JSON.stringify(saved));
  v.put(location(corrupt.path), '{');
  v.files.delete(orphan.path);
  v.notes.splice(v.notes.indexOf(orphan), 1);
  const keep = [current, lag, unlisted, corrupt, orphan].map(f => [location(f.path), v.data.get(location(f.path))]);
  assert.deepEqual(await plugin.verifyStoredVectors(), {
    total:9, current:1, missing:2, stale:1, incompatible:2, indexOnly:2, blocked:1, orphaned:1,
    estimatedRequests:5, indexModelMismatch:false,
  });
  assert.equal(v.stats.requests + v.stats.indexWrites + v.stats.vectorWrites, 0);
  v.hooks.confirm = message => { v.preview = message; return false; };
  await plugin.commands['update-stale-embeddings']();
  assert.match(v.preview, /01_Wiki.*Estimated API requests: 5/s);
  assert.equal(v.stats.requests + v.stats.indexWrites + v.stats.vectorWrites, 0);
  v.hooks.confirm = () => true;
  await plugin.commands['update-stale-embeddings']();
  assert.equal(v.stats.requests, 5);
  assert.equal(v.stats.vectorWrites, 5);
  assert.equal(v.stats.indexWrites, 1);
  const report = await plugin.verifyStoredVectors();
  assert.equal(report.estimatedRequests, 0);
  assert.equal(report.current, 8);
  assert.equal(report.blocked, 1);
  await plugin.commands['update-stale-embeddings']();
  assert.equal(v.stats.requests, 5);
  assert.equal(v.stats.indexWrites, 1);
  for (const [p, original] of keep) assert.equal(v.data.get(p), original);
  v.checkBoundary();
});

test('excluded current, edit, deletion, rename and clear never touch retained vectors', async () => {
  const v = await seeded();
  const plugin = await v.load();
  await plugin.commands['embed-current-note']();
  for (const f of v.notes.slice(0,2)) {
    v.events.modify(f);
    v.events.create(f);
    await v.events.delete(f);
  }
  await v.events.rename(v.notes[1], other);
  await plugin.processAutoEmbedQueue();
  assert.equal(v.stats.reads + v.stats.vectorReads + v.stats.requests, 0);
  v.notes[2].override = 'updated';
  v.events.modify(v.notes[2]);
  await plugin.processAutoEmbedQueue();
  assert.equal(v.stats.requests, 1);
  await plugin.clearAllEmbeddings();
  assert.equal(JSON.parse(v.data.get(index)).totalNotes, 2);
  assert.equal(v.data.size, 3);
  v.checkBoundary();
});

test('local inspection works without a configured key, yields, and cancels without sending', async () => {
  const v = sample(70);
  v.hooks.noKey = true;
  v.hooks.loadData = async () => ({...config, includeFolder:wiki, googleApiKey:''});
  v.files.delete(index);
  v.data.delete(index);
  const plugin = await v.load();
  let ran = false;
  setTimeout(() => { ran = true; }, 0);
  assert.equal((await plugin.verifyStoredVectors()).estimatedRequests, 70);
  assert.ok(ran);
  v.hooks.cachedRead = () => plugin.commands['cancel-embedding']();
  await assert.rejects(plugin.verifyStoredVectors(), /cancelled/);
  assert.equal(v.stats.requests + v.stats.vectorWrites + v.stats.indexWrites, 0);
});

test('a cancelled scoped repair resumes with exactly the remaining inputs', async () => {
  const v = sample();
  const plugin = await v.load();
  v.hooks.request = () => plugin.commands['cancel-embedding']();
  await plugin.commands['update-stale-embeddings']();
  assert.equal(v.stats.requests, 1);
  assert.equal((await plugin.verifyStoredVectors()).estimatedRequests, 2);
  delete v.hooks.request;
  assert.deepEqual(await plugin.embedStaleNotes(), {updated:2, skipped:1, failed:0});
  assert.deepEqual(await plugin.embedStaleNotes(), {updated:0, skipped:3, failed:0});
  assert.equal(v.stats.requests, 3);
});

test('a sync burst stays paused across settings and verification until explicitly resumed', async () => {
  const v = sample(11);
  const plugin = await v.load();
  plugin.saveData = async () => {};
  for (const f of v.notes) v.events.modify(f);
  await plugin.saveSettings();
  await plugin.verifyStoredVectors();
  await plugin.processAutoEmbedQueue();
  assert.equal(v.stats.requests, 0);
  assert.match(v.notices.at(-1), /paused/i);
  v.hooks.confirm = () => false;
  await plugin.commands['resume-auto-embedding']();
  assert.equal(v.stats.requests, 0);
  v.hooks.confirm = () => true;
  await plugin.commands['resume-auto-embedding']();
  assert.equal(v.stats.requests, 11);
  assert.equal((await plugin.getStats()).totalEmbeddings, 11);
});

test('a missing index is recoverable from in-scope files without rewriting any vector', async () => {
  const v = await seeded();
  const plugin = await v.load();
  v.files.delete(index);
  v.data.delete(index);
  assert.equal((await plugin.verifyStoredVectors()).indexOnly, 3);
  assert.equal(v.stats.indexWrites, 0);
  await plugin.commands['update-stale-embeddings']();
  assert.equal(v.stats.indexWrites, 1);
  assert.equal(JSON.parse(v.data.get(index)).totalNotes, 3);
  const report = await plugin.verifyStoredVectors();
  assert.equal(report.current, 3);
  assert.equal(v.stats.requests + v.stats.vectorWrites, 0);
  v.checkBoundary();
});

test('a scope change while verifying or searching stops further reads', async () => {
  for (const action of ['search', 'verify']) {
    const v = await seeded();
    const plugin = await v.load();
    plugin.saveData = async () => {};
    let saving;
    v.hooks.read = path => {
      if (path === index || saving) return;
      plugin.settings.includeFolder = 'other';
      saving = plugin.saveSettings();
    };
    if (action === 'search') assert.deepEqual(await plugin.searchSimilar('query'), []);
    else await assert.rejects(plugin.verifyStoredVectors(), /cancelled/);
    await saving;
    assert.equal(v.stats.vectorReads, 1);
    assert.equal(v.stats.requests + v.stats.vectorWrites, 0);
  }
});

test('a checkpoint-only repair cannot gain a paid request between preview and execution', async () => {
  const v = await seeded(2);
  const plugin = await v.load();
  const [a, b] = v.notes.slice(2);
  const saved = JSON.parse(v.data.get(index));
  saved.notes[noteId(a.path)].contentHash = 'older';
  v.put(index, JSON.stringify(saved));
  b.override = 'edited';
  v.hooks.confirm = message => {
    v.preview = message;
    a.override = 'edit since preview';
    return true;
  };
  await plugin.commands['embed-all-notes']();
  assert.match(v.preview, /Estimated API requests: 1/);
  assert.equal(v.stats.requests, 1);
  assert.equal((await plugin.verifyStoredVectors()).stale, 1);
  v.checkBoundary();
});

test('narrowing scope cannot overwrite a retained vector when an old request finishes', async () => {
  const v = await seeded(1);
  const plugin = await v.load();
  const note = v.notes[2];
  const old = v.data.get(location(note.path));
  note.override = 'updated';
  plugin.saveData = async () => {};
  let saving;
  v.hooks.request = () => {
    plugin.settings.includeFolder = 'elsewhere';
    saving = plugin.saveSettings();
  };
  await assert.rejects(plugin.embedAllNotes(), /cancelled/);
  await saving;
  assert.equal(v.stats.requests, 1);
  assert.equal(v.data.get(location(note.path)), old);
  assert.equal(v.stats.indexWrites + v.stats.vectorWrites, 0);
});

test('pending and failed edits survive an intermediate parent exclusion just like a direct edit', async () => {
  for (const intermediate of [false, true]) {
    const v = sample(2);
    v.hooks.loadData = async () => ({...config, includeFolder: wiki, excludedFolders: []});
    const plugin = await v.load();
    plugin.saveData = async () => {};
    const [, privateNote, failed, pending] = v.notes;
    const request = v.host.requestUrl;
    for (const [file, status] of [[failed, 413], [pending, 429]]) {
      v.host.requestUrl = async () => ({status});
      v.events.modify(file);
      await plugin.processAutoEmbedQueue();
    }
    assert.ok(plugin.failedAutoEmbedFiles.has(failed.path));
    assert.ok(plugin.pendingAutoEmbedFiles.has(pending.path));
    assert.equal(plugin.autoPaused, true);
    v.events.modify(privateNote);
    v.host.requestUrl = request;
    const reads = [], sent = [];
    v.hooks.cachedRead = f => reads.push(f.path);
    v.hooks.request = text => sent.push(text);
    if (intermediate) {
      plugin.settings.excludedFolders = [wiki];
      await plugin.saveSettings();
    }
    plugin.settings.excludedFolders = [wiki + '/Private'];
    await plugin.saveSettings();
    await plugin.processAutoEmbedQueue();
    assert.deepEqual(reads, []);
    await plugin.commands['resume-auto-embedding']();
    await plugin.commands['resume-auto-embedding']();
    assert.deepEqual(sent.sort(), [pending.override, failed.override].sort());
    assert.deepEqual(reads.sort(), [pending.path, failed.path].sort());
  }
});

test('an interrupted automatic batch rechecks scope when resumed after editing exclusions', async () => {
  const v = sample(2);
  const plugin = await v.load();
  plugin.saveData = async () => {};
  const [first, second] = v.notes.slice(2);
  v.events.modify(first);
  v.events.modify(second);
  let saving;
  v.hooks.cachedRead = () => {
    plugin.settings.excludedFolders = [wiki];
    saving = plugin.saveSettings();
  };
  await plugin.processAutoEmbedQueue();
  await saving;
  delete v.hooks.cachedRead;
  plugin.settings.excludedFolders = [wiki + '/Sub'];
  await plugin.saveSettings();
  assert.equal(v.stats.requests, 0);
  await plugin.commands['resume-auto-embedding']();
  assert.equal(v.stats.requests, 1);
  assert.ok(v.data.has(location(first.path)));
  assert.ok(!v.data.has(location(second.path)));
});

test('deferred deletes survive an interrupted save and never touch a finally excluded path', async () => {
  const v = await seeded(2);
  const plugin = await v.load();
  const [allowed, excluded] = v.notes.slice(2);
  plugin.saveData = async () => {
    for (const file of [allowed, excluded]) {
      v.files.delete(file.path);
      await v.events.delete(file);
    }
    throw Error('save interrupted');
  };
  await assert.rejects(plugin.saveSettings(), /save interrupted/);
  plugin.saveData = async () => {};
  const checks = [], reads = [];
  const exists = plugin.app.vault.adapter.exists;
  plugin.app.vault.adapter.exists = path => { checks.push(path); return exists(path); };
  v.hooks.read = path => { if (path !== index) reads.push(path); };
  plugin.settings.excludedFolders = [wiki];
  await plugin.saveSettings();
  assert.deepEqual(reads, []);
  plugin.settings.excludedFolders = [wiki + '/Sub', ...excludedFolders];
  await plugin.saveSettings();
  assert.deepEqual(reads, [location(allowed.path)]);
  assert.ok(!checks.includes(excluded.path));
  assert.ok(v.data.has(location(excluded.path)));
  assert.ok(!v.data.has(location(allowed.path)));
  assert.equal(v.stats.requests, 0);
});

test('the exclusions field commits once and ignores partial input', async () => {
  const v = sample(1);
  const plugin = await v.load();
  const saves = [];
  plugin.saveData = async snapshot => saves.push(snapshot.excludedFolders);
  plugin.tab.display();
  const input = v.hooks.exclusions;
  for (const text of ['', wiki, wiki + '/Priv', '01_Wiki/Private, 01_Wiki/Drafts']) {
    input.value = text;
    await input.input?.();
    assert.equal(plugin.isPathAllowed(secret), false);
    assert.equal(plugin.isPathAllowed(v.notes[2].path), true);
    assert.equal(saves.length, 0);
  }
  await input.change();
  assert.deepEqual(saves, [['01_Wiki/Private', '01_Wiki/Drafts']]);
  assert.equal(v.stats.requests, 0);
});

test('a deferred deletion cannot migrate stores and survives a failed switch', async () => {
  for (const fail of [false, true]) {
    const v = await seeded(1);
    const plugin = await v.load();
    const file = v.notes[2];
    const old = location(file.path);
    const next = old.replace('09_Embedded', 'other-store');
    const saved = v.data.get(old);
    for (const dir of ['other-store', 'other-store/embeddings']) v.files.set(dir, new v.host.TFolder());
    v.put(next, saved);
    v.put('other-store/index.json', v.data.get(index));
    plugin.saveData = async () => {
      v.files.delete(file.path);
      await v.events.delete(file);
      throw Error('interrupted');
    };
    await assert.rejects(plugin.saveSettings(), /interrupted/);
    plugin.settings.storagePath = 'other-store';
    plugin.saveData = async () => { if (fail) throw Error('switch failed'); };
    if (fail) await assert.rejects(plugin.saveSettings(), /switch failed/);
    else await plugin.saveSettings();
    assert.equal(v.stats.vectorReads, 0);
    plugin.saveData = async () => {};
    plugin.settings.storagePath = '09_Embedded';
    await plugin.saveSettings();
    assert.equal(v.data.get(next), saved);
    assert.equal(v.data.has(old), !fail);
    assert.equal(v.stats.requests, 0);
  }
});

test('a save interrupting a deletion already reading its vector defers the same-store cleanup', async () => {
  const v = await seeded(1);
  const plugin = await v.load();
  const file = v.notes[2];
  v.files.delete(file.path);
  plugin.saveData = async () => {};
  let saving;
  v.hooks.read = path => {
    if (path !== location(file.path) || saving) return;
    plugin.settings.excludedFolders = [wiki];
    saving = plugin.saveSettings();
  };
  await v.events.delete(file);
  await saving;
  assert.equal(v.stats.vectorReads, 1);
  assert.ok(v.data.has(location(file.path)));
  plugin.settings.excludedFolders = excludedFolders;
  await plugin.saveSettings();
  assert.ok(!v.data.has(location(file.path)));
  assert.equal(v.stats.requests, 0);
});

test('an excluded pending path alone does not pause subsequent allowed edits', async () => {
  const v = sample(2);
  const plugin = await v.load();
  plugin.saveData = async () => {};
  const [allowed, excluded] = v.notes.slice(2);
  v.events.modify(excluded);
  plugin.settings.excludedFolders = [...excludedFolders, wiki + '/Sub'];
  await plugin.saveSettings();
  v.events.modify(allowed);
  await plugin.processAutoEmbedQueue();
  assert.equal(v.stats.requests, 1);
  assert.equal(v.stats.reads, 1);
  assert.ok(v.data.has(location(allowed.path)));
  assert.ok(!v.data.has(location(excluded.path)));
});
