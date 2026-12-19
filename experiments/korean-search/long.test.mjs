import test from 'node:test';
import assert from 'node:assert/strict';
import { journal, probes } from './long-sample.mjs';
import { evaluateLong, longModels, longPlan } from './long.mjs';
import { maxBytes, split } from './split.mjs';

test('both models see the same ordered journal and probes, excluding evaluation labels', async () => {
  const text = journal();
  const paragraphs = text.split('\n\n');
  assert.equal(paragraphs.length, 72);
  const paragraph = id => paragraphs[Number(id.slice(1)) - 1];
  assert.deepEqual(probes.map(q => q.gold), ['P01','P08','P33','P40','P65','P72']);
  for (const q of probes) {
    assert.equal(text.split(q.answer).length, 2);
    assert.ok(paragraph(q.gold).includes(q.answer));
    assert.equal(new Set([q.gold, ...q.near]).size, 4);
    const desk = p => p.split(' · ')[1].split('**')[0];
    assert.ok(q.near.every(id => desk(paragraph(id)) === desk(paragraph(q.gold))));
  }
  for (const model of longModels) {
    const spec = await longPlan(model);
    const raw = (job, query) => {
      if (model === 'voyage-4-large') {
        assert.equal(job.body.input_type, query ? 'query' : 'document');
        assert.equal(job.body.truncation, false);
        return job.body.input[0];
      }
      const input = job.body.content.parts[0].text;
      const prefix = query ? 'task: search result | query: ' : 'title: none | text: ';
      assert.ok(input.startsWith(prefix));
      return input.slice(prefix.length);
    };
    assert.deepEqual(spec.jobs.filter(j => j.id.startsWith('P')).map(j => raw(j,false)), paragraphs);
    assert.deepEqual(spec.jobs.filter(j => j.id.startsWith('L')).map(j => raw(j,true)), probes.map(q => q.text));
  }
});

test('paragraph ranks distinguish first, fifth, sixth and last with full MRR', async () => {
  const spec = await longPlan(longModels[0]);
  const vectors = new Map();
  const add = (id, vector) => vectors.set(id, {vector, tokens: null});
  for (const q of probes) add(q.id, [1,0]);
  const ids = spec.candidates.map(c => c.id).filter(id => !probes.some(q => q.gold === id));
  const ranks = [1, 2, 5, 6, 25, 72];
  probes.forEach((q, i) => ids.splice(ranks[i] - 1, 0, q.gold));
  ids.forEach((id, i) => add(id, [1,i]));
  const result = evaluateLong(spec, vectors);
  assert.deepEqual(result.rows.map(r => r.rank), ranks);
  assert.deepEqual(result.rows[2].top5, ids.slice(0, 5));
  assert.equal(result.top1, 1 / 6);
  assert.equal(result.hitAt5, .5);
  assert.equal(result.mrr, (1 + .5 + .2 + 1/6 + 1/25 + 1/72) / 6);
  assert.equal(result.unique.tokens, null);
});

test('blank lines and hard cuts preserve Unicode exactly and give another callback time to run', async () => {
  const head = '가나다\r\n\r\n마바\n\n';
  const text = head + 'x'.repeat(maxBytes - 1) + '📝한글'.repeat(9000);
  let ran = false;
  setImmediate(() => { ran = true; });
  const {parts, yields} = await split(text);
  assert.ok(ran && yields >= 2);
  assert.deepEqual(parts.slice(0,2), ['가나다\r\n\r\n', '마바\n\n']);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every(p => p.length && p.isWellFormed() && Buffer.byteLength(p) <= maxBytes));
  assert.deepEqual((await split('')).parts, []);
});
