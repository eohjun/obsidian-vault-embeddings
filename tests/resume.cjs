// Simulate abrupt interruption between checkpoints and restart with disk contents only.
const {fixture, index} = require('./vault.cjs');
const assert = require('node:assert/strict');
const {mkdir, mkdtemp, readFile, rm, writeFile} = require('node:fs/promises');
const {join} = require('node:path');
const count = Number(process.argv[2] || 3594);
const seed = Number(process.argv[3] || 2558);
const stop = Number(process.argv[4] || 260);
assert.ok(stop > 0 && stop < count - seed);

(async () => {
  await mkdir('dist', {recursive: true});
  const dir = await mkdtemp('dist/test-recovery-');
  const file = path => join(dir, path);
  try {
    await mkdir(file('09_Embedded/embeddings'), {recursive: true});
    const v = fixture(count, seed, count < 100);
    for (const [path, text] of v.data) await writeFile(file(path), text);
    const plugin = await v.load();
    const snapshot = new Map();
    v.hooks.write = async (path, text) => {
      if (v.stats.vectorWrites === stop) return;
      await writeFile(file(path), text);
    };
    // Throw out of progress to stop immediately. Ignore writes made by finally.
    await assert.rejects(plugin.embedAllNotes(() => {
      if (v.stats.vectorWrites === stop) throw Error('interrupt');
    }), /interrupt/);
    assert.equal(v.stats.requests, stop);
    const restart = fixture(count, 0, count < 100);
    for (const path of v.data.keys()) {
      const text = await readFile(file(path), 'utf8');
      restart.put(path, text);
      snapshot.set(path, text);
    }
    assert.equal(restart.data.size, seed + stop + 1);
    restart.hooks.write = (path, text) => writeFile(file(path), text);
    const result = await (await restart.load()).embedAllNotes();
    assert.equal(result.failed, 0);
    let overwritten = 0;
    for (const [path, text] of restart.data) {
      assert.equal(await readFile(file(path), 'utf8'), text);
      if (path !== index && snapshot.has(path) && snapshot.get(path) !== text) overwritten++;
    }
    restart.verify();
    console.log({count, seed, stop, indexed: JSON.parse(snapshot.get(index)).totalNotes,
      resumedRequests: restart.stats.requests, overwritten, integrity: 'OK'});
    assert.equal(overwritten, 0);
    assert.equal(restart.stats.requests, count - seed - stop);
  } finally {
    await rm(dir, {recursive: true});
  }
})();
