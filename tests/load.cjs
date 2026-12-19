// Run each case in a fresh process. BUNDLE can point to a pre-change main.js.
const {fixture} = require('./vault.cjs');
const assert = require('node:assert/strict');
const {setTimeout: sleep} = require('node:timers/promises');
const [mode = 'all', n = '3594', existing = '2558', size] = process.argv.slice(2);
assert.ok(['all', 'stale', 'auto', 'settings'].includes(mode));
const count = Number(n);
const seed = Number(existing);

(async () => {
  const v = fixture(count, seed, size === 'small');
  const plugin = await v.load();
  global.gc?.();
  const initial = process.memoryUsage();
  let peak = initial.heapUsed;
  const gaps = [];
  let last = performance.now();
  let firstRequest;
  let firstWrite;
  const sample = () => {
    const now = performance.now();
    gaps.push(now - last);
    last = now;
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  };
  const timer = setInterval(sample, 5);
  v.hooks.request = () => { firstRequest ??= performance.now() - start; };
  v.hooks.write = () => { firstWrite ??= performance.now() - start; };
  await sleep(10);
  gaps.length = 0;
  const start = last = performance.now();
  try {
    if (mode === 'settings') {
      plugin.tab.display();
      v.hooks.review = ({accept}) => accept.click();
      await v.buttons['Embed All']();
    } else if (mode === 'auto') {
      for (const f of v.notes) v.events.modify(f);
      await plugin.processAutoEmbedQueue();
    } else {
      await plugin.commands[mode === 'stale' ? 'update-stale-embeddings' : 'embed-all-notes']();
    }
  } finally {
    sample();
    clearInterval(timer);
  }
  const elapsed = performance.now() - start;
  gaps.sort((a,b) => a-b);
  console.log({mode, count, seed, elapsed, firstRequest, firstWrite, maxGap: gaps.at(-1),
    p99Gap: gaps[Math.floor(.99*gaps.length)], over50: gaps.filter(x => x > 50).length,
    peakHeapDeltaMiB: (peak-initial.heapUsed)/2**20, maxRSSMiB: process.resourceUsage().maxRSS/1024,
    ...v.stats, notices: v.notices, paints: v.hooks.paints});
  if (mode === 'settings') assert.match((v.hooks.status ?? v.hooks.modal.progressStatusEl).textContent, /Complete!/);
  if (mode === 'all' || mode === 'stale') assert.match(v.notices.at(-1), /Complete!/);
  assert.equal(v.stats.requests, count - seed);
  assert.equal(v.stats.vectorWrites, count - seed);
  v.verify();
  console.log('Integrity OK');
})();
