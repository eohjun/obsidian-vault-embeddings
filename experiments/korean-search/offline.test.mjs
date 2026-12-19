import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decode, evaluate, models, plan, rank } from './evaluate.mjs';
import { notes, questions } from './sample.mjs';
import { run } from './run.mjs';

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'synthetic-search-'));
  t.after(() => rmSync(root, {recursive: true}));
  const log = [];
  const calls = [];
  const io = {
    root, log: x => log.push(x), stopped: () => false,
    env: {GEMINI_API_KEY: 'mock-google', VOYAGE_API_KEY: 'mock-voyage'},
    transport: async (url, options) => {
      calls.push({url, ...options, body: JSON.parse(options.body)});
      const voyage = url.startsWith('https://api.voyageai.com/');
      const vector = Array(voyage ? 1024 : 3072).fill(0);
      vector[0] = 1;
      const result = voyage
        ? {model: 'voyage-4-large', data: [{index: 0, embedding: vector}], usage: {total_tokens: 7}}
        : {embedding: {values: vector}, usageMetadata: {promptTokenCount: 5}};
      return {status: 200, json: async () => result};
    },
  };
  return {io, log, calls, execute: (...args) => run(args, io)};
}

test('dry plans and invalid options cannot send, write or read a key', async t => {
  const {io, log, calls, execute} = sandbox(t);
  io.env = new Proxy({}, {get() { throw Error('unexpected key read'); }});
  for (const model of models) {
    await execute('--model', model);
    assert.equal(log.at(-1).planned.requests, 20);
    await execute('--model', model, '--pilot');
    assert.deepEqual(log.at(-1).ids, ['Q1', 'N02']);
  }
  for (const args of [
    [], ['--compare','--send'], ['--model','all'], ['--model', models[0], '--model', models[1]],
    ['--model', models[0], '--send'], ['--model', models[0], '--send', '--limit', '21'],
    ['--model', models[0], '--limit','0'], ['--model', models[0], '--key', 'sensitive'],
  ]) await assert.rejects(execute(...args), /Use --compare|Invalid arguments/);
  await execute('--compare');
  assert.ok(log.at(-1).results.every(x => x.missing.length === 20 && !x.whole));
  assert.deepEqual(readdirSync(io.root), []);
  assert.equal(calls.length, 0);
});

test('two-role pilot, bounded resume, token accounting and isolation for all three models', async t => {
  const {io, log, calls, execute} = sandbox(t);
  for (const model of models) {
    const start = calls.length;
    const send = (...options) => execute('--model', model, '--send', ...options);
    await send('--pilot', '--limit', '2');
    const [query, doc] = calls.slice(start);
    assert.equal(calls.length - start, 2);
    assert.equal(query.redirect, 'error');
    const q = questions[0].text, d = notes.find(n => n.id === 'N02').text;
    if (model === 'voyage-4-large') {
      assert.equal(query.url, 'https://api.voyageai.com/v1/embeddings');
      assert.equal(query.headers.Authorization, 'Bearer mock-voyage');
      assert.deepEqual(query.body, {model, input: [q], input_type: 'query', truncation: false});
      assert.deepEqual(doc.body, {model, input: [d], input_type: 'document', truncation: false});
    } else {
      assert.equal(query.headers['x-goog-api-key'], 'mock-google');
      assert.equal(query.url, 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':embedContent');
      if (model === 'gemini-embedding-001') {
        assert.equal(query.body.taskType, 'RETRIEVAL_QUERY');
        assert.equal(doc.body.taskType, 'RETRIEVAL_DOCUMENT');
        assert.deepEqual(doc.body.content.parts, [{text: d}]);
      } else {
        assert.equal(query.body.taskType, undefined);
        assert.deepEqual(query.body.content.parts, [{text: 'task: search result | query: ' + q}]);
        assert.deepEqual(doc.body.content.parts, [{text: 'title: none | text: ' + d}]);
      }
    }
    await send('--pilot', '--limit', '2');
    assert.equal(calls.length - start, 2);
    await send('--limit','18');
    const total = model === 'voyage-4-large' ? 7 : 5;
    assert.equal(calls.length - start, 20);
    assert.equal(log.at(-1).unique.tokens, 20 * total);
    assert.equal(log.at(-1).whole.total.tokens, 14 * total);
    assert.equal(log.at(-1).split.total.tokens, 18 * total);
    await send('--limit','20');
    assert.equal(calls.length - start, 20);
    for (const file of readdirSync(join(io.root, model))) {
      assert.doesNotMatch(readFileSync(join(io.root,model,file),'utf8'), /mock-google|mock-voyage/);
    }
  }
  await execute('--compare');
  assert.equal(log.at(-1).results.filter(x => x.whole && x.split).length, 3);
  assert.doesNotMatch(JSON.stringify(log), /mock-google|mock-voyage/);
});

test('max per note before top five, cosine normalization, full-rank MRR, missing usage', () => {
  const spec = plan(models[0]);
  const vectors = new Map();
  const add = (id, vector) => vectors.set(id, {vector, tokens: null});
  for (const q of questions) add(q.id, [1, 0]);
  // Whole-note descending order: N01..N10. Q1 gold ranks 2, Q2 8, Q3 7, Q4 4.
  for (const [i, note] of notes.entries()) add(note.id, [1, i + 1]);
  for (const [i, part] of spec.split.entries()) {
    if (part.id.includes('.')) add(part.id, [100, 5000 + i]);
  }
  add('N02.1', [1, .4]);
  add('N02.2', [1, .3]);
  add('N02.3', [1, .1]);
  add('N08.3', [1, .2]);
  const result = evaluate(spec, vectors);
  assert.equal(result.whole.hitAt5, .5);
  assert.equal(result.whole.top1, 0);
  assert.equal(result.whole.mrr, (.5 + 1/8 + 1/7 + .25) / 4);
  assert.equal(result.split.top1, .25);
  assert.equal(result.split.hitAt5, .75);
  assert.deepEqual(result.split.rows[0].top5, ['N02','N08','N01','N03','N04']);
  assert.equal(result.split.rows[1].bestGoldPart, 'N08.3');
  assert.equal(rank([1,0], spec.split, vectors).length, notes.length);
  assert.equal(result.whole.total.tokens, null);
  assert.equal(result.unique.missing, 20);
  assert.equal(decode({embedding: {values: Array(3072).fill(1)}}, spec).tokens, null);
  assert.throws(() => decode({embedding: {values: [0]}}, spec));
  assert.throws(() => decode({embedding: {values: Array(3072).fill(0)}}, spec));
});

test('stop after current request, reuse it, refuse ambiguous replay and corrupt cache', async t => {
  const {io, log, calls, execute} = sandbox(t);
  const send = () => execute('--model',models[0],'--limit','2','--send');
  io.stopped = () => calls.length > 0;
  await send();
  assert.equal(calls.length, 1);
  assert.equal(log.at(-1).stopped, true);
  io.stopped = () => false;
  io.transport = async () => { throw Error('mock-google'); };
  await assert.rejects(send(), /N02: Network failure/);
  await assert.rejects(send(), /Unresolved/);
  const dir = join(io.root, models[0]);
  const cached = readdirSync(dir).find(f => f.endsWith('.json'));
  writeFileSync(join(dir, cached), '{}');
  await assert.rejects(send(), /Invalid cached/);
});

test('missing key, one-request cap and provider failure cannot leak secrets or trigger retries', async t => {
  const {io, calls, execute, log} = sandbox(t);
  const send = () => execute('--model', 'voyage-4-large', '--send', '--limit', '1');
  io.env = {};
  await assert.rejects(send(), /Missing VOYAGE_API_KEY/);
  assert.deepEqual(readdirSync(io.root), []);
  io.env.VOYAGE_API_KEY = 'mock-voyage';
  await send();
  assert.equal(calls.length, 1);
  assert.equal(log.at(-1).remaining, 19);
  let failed = 0;
  io.transport = async () => {
    failed++;
    return {status: 429, json: async () => { throw Error('private response'); }};
  };
  await assert.rejects(send(), /N02: HTTP 429/);
  await assert.rejects(send(), /Unresolved/);
  assert.equal(failed, 1);
  assert.doesNotMatch(JSON.stringify(log), /private response|mock-voyage/);
});

test('both long answers are in the last paragraph and all near misses are distinct candidates', () => {
  const spec = plan('gemini-embedding-001');
  const ids = new Set(notes.map(n => n.id));
  assert.equal(ids.size, 10);
  for (const q of questions) {
    assert.ok(ids.has(q.gold));
    assert.ok(q.near.length && q.near.every(id => id !== q.gold && ids.has(id)));
  }
  for (const [id, clue] of [['N02','하루를 더 허용'], ['N08','회차 음원 전체']]) {
    const parts = spec.split.filter(p => p.note === id)
      .map(p => spec.jobs.find(j => j.id === p.id).body.content.parts[0].text);
    assert.equal(parts.length, 3);
    assert.deepEqual(parts.map(p => p.includes(clue)), [false, false, true]);
    assert.equal(parts.join('\n\n'), notes.find(n => n.id === id).text);
  }
});

test('journal enforces a two-role first run, budgets exact inputs, resumes and scores only complete models', async t => {
  const {io, log, calls, execute} = sandbox(t);
  const args = ['--long', '--model'];
  for (const invalid of [
    [...args, models[0]], ['--long', '--compare', '--send'], [...args, models[1], '--file', 'x'],
    [...args, models[1], '--limit', '21'], ['--long', '--long', '--compare'],
  ]) await assert.rejects(execute(...invalid), /Use --compare|Invalid arguments/);
  for (const [model, bytes, pilotBytes] of [[models[1],134894,2143], [models[2],133280,2094]]) {
    const offset = calls.length;
    const send = (...extra) => execute(...args, model, '--send', '--limit', '20', ...extra);
    await execute(...args, model);
    const {planned, total, sourceBytes} = log.at(-1);
    assert.equal(sourceBytes, 132482);
    assert.equal(total.requests, 78);
    assert.equal(total.utf8Bytes, bytes);
    assert.equal(planned.utf8Bytes, pilotBytes);
    assert.equal(planned.requests, 2);
    assert.equal(calls.length, offset);
    await send();
    await send('--pilot');
    assert.equal(calls.length - offset, 2);
    assert.equal(log.at(-1).remaining, 76);
    await execute('--long', '--compare');
    assert.equal(log.at(-1).results.find(r => r.model === model).missing.length, 76);
    for (const count of [22,42,62,78]) {
      await send();
      assert.equal(calls.length - offset, count);
    }
    const inputs = calls.slice(offset).map(({body}) => body.input?.[0] ?? body.content.parts[0].text);
    assert.equal(new Set(inputs).size, 78);
    assert.equal(Buffer.byteLength(inputs.join('')), bytes);
    assert.equal(Buffer.byteLength(inputs.slice(0,2).join('')), pilotBytes);
    assert.ok(inputs.every(s => Buffer.byteLength(s) <= total.largestInputBytes));
    await send();
    assert.equal(calls.length - offset, 78);
  }
  assert.deepEqual(readdirSync(io.root), ['long']);
  await execute('--long', '--compare');
  const {results} = log.at(-1);
  assert.deepEqual(results.map(r => r.model), models.slice(1));
  assert.deepEqual(results.map(r => r.unique.tokens), [78 * 5, 78 * 7]);
  assert.ok(results.every(r => r.rows.length === 6 && r.documents.inputs === 72));
  await execute('--compare');
  assert.ok(log.at(-1).results.every(r => r.missing.length === 20));
});

test('interrupted journal pilot finishes only the missing role and blocks a failed continuation', async t => {
  const {io, log, calls, execute} = sandbox(t);
  const send = () => execute('--long','--model',models[1],'--send','--limit','20');
  io.stopped = () => calls.length === 1;
  await send();
  assert.equal(log.at(-1).stopped, true);
  io.stopped = () => false;
  await send();
  assert.equal(calls.length, 2);
  assert.equal(log.at(-1).remaining, 76);
  let attempts = 0;
  io.transport = async () => { attempts++; return {status: 429}; };
  await assert.rejects(send(), /P02: HTTP 429/);
  await assert.rejects(send(), /Unresolved/);
  assert.equal(attempts, 1);
});
