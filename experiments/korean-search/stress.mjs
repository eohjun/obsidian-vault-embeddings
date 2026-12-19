import assert from 'node:assert/strict';
import { journal } from './long-sample.mjs';
import { maxBytes, split } from './split.mjs';

// Local only. No transport, model, cache or external input.
if (process.argv.length !== 2) throw Error('Run stress.mjs without options.');
const target = 5_614_524;
const prefix = (journal() + '\n\n').repeat(21);
const tailBytes = target - Buffer.byteLength(prefix);
const unit = '기록📝';
const width = Buffer.byteLength(unit);
const text = prefix + unit.repeat(Math.floor(tailBytes / width)) + '.'.repeat(tailBytes % width);
assert.equal(Buffer.byteLength(text), target);

function memory() {
  const {heapUsed, rss} = process.memoryUsage();
  return {heapUsed, rss};
}
const before = memory();
const peak = {...before};
const intervalMs = 1;
let ticks = 0, maxGapMs = 0;
const start = performance.now();
let previous = start;
function sample() {
  const now = performance.now();
  maxGapMs = Math.max(maxGapMs, now - previous);
  previous = now;
  const current = memory();
  for (const key of Object.keys(peak)) peak[key] = Math.max(peak[key], current[key]);
  return current;
}
const timer = setInterval(() => { ticks++; sample(); }, intervalMs);
const {parts, yields} = await split(text);
clearInterval(timer);
const end = sample();
const elapsedMs = previous - start;

// Verify outside the measured region so reconstruction does not count as splitting.
assert.ok(ticks > 0 && yields > 0);
assert.equal(parts.join(''), text);
const largestBytes = Math.max(...parts.map(p => Buffer.byteLength(p)));
assert.ok(largestBytes <= maxBytes);
const delta = value => ({heapUsed: value.heapUsed - before.heapUsed, rss: value.rss - before.rss});
console.log(JSON.stringify({
  sourceBytes: target, singleParagraphBytes: tailBytes, parts: parts.length, largestBytes,
  lossless: true, yields, ticks, intervalMs, elapsedMs, maxGapMs, maxDelayMs: maxGapMs - intervalMs,
  memoryBytes: {before, sampledPeak: peak, end, peakDelta: delta(peak), endDelta: delta(end)},
}, null, 2));
