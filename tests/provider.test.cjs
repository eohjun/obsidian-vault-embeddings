const {test} = require('node:test');
const assert = require('node:assert/strict');
const {fixture, index, location} = require('./vault.cjs');

test('send one complete large input, preserve the old vector on refusal and retry only on rerun', async () => {
  const v = fixture(2, 1, true);
  const plugin = await v.load();
  const path = location(v.notes[0].path);
  const previous = v.data.get(path);
  const original = v.host.requestUrl;
  const payload = '첫' + 'a'.repeat(5614518) + '끝';
  v.notes[0].override = payload;
  let first;
  v.host.requestUrl = async req => {
    if (first) return original(req);
    first = req;
    return {status: 413};
  };
  assert.deepEqual(await plugin.embedAllNotes(), {success: 1, skipped: 0, failed: 1});
  const body = JSON.parse(first.body);
  const sent = body.content.parts[0].text;
  assert.equal(Buffer.byteLength(sent), 5614524);
  assert.ok(sent === payload);
  assert.equal(body.content.parts.length, 1);
  assert.match(first.url, /gemini-embedding-001:embedContent$/);
  assert.deepEqual(Object.keys(body), ['content']);
  assert.equal(v.data.get(path), previous);
  assert.equal(v.stats.requests, 1);
  assert.equal((await plugin.embedStaleNotes()).updated, 1);
  assert.equal(v.stats.requests, 2);
  v.verify();
});

test('summarize repeated input failures without retaining provider payloads', async () => {
  const v = fixture(5, 0, true);
  const plugin = await v.load();
  const errors = [];
  v.hooks.error = (...args) => errors.push(args.join(' '));
  let calls = 0;
  v.host.requestUrl = async () => {
    calls++;
    return {status: 400, json: {error: {message: 'Input token count exceeds the maximum number of tokens allowed. private response'}}};
  };
  assert.equal((await plugin.embedAllNotes()).failed, 5);
  assert.equal(calls, 5);
  assert.equal(v.stats.vectorWrites, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /5/);
  assert.match(errors[0], /400/);
  assert.doesNotMatch(errors[0], /private response/);
});

test('service failures stop the batch and checkpoint successes without automatic retries', async () => {
  for (const status of [401, 403, 404, 429, 503, 0]) {
    const v = fixture(5, 0, true);
    const plugin = await v.load();
    const original = v.host.requestUrl;
    let calls = 0;
    v.host.requestUrl = async req => {
      if (++calls === 1) return original(req);
      if (!status) throw Error('private response');
      return {status};
    };
    await assert.rejects(plugin.embedAllNotes(), status ? new RegExp(String(status)) : /network/i);
    assert.equal(calls, 2);
    assert.equal(JSON.parse(v.data.get(index)).totalNotes, 1);
    assert.equal(v.stats.vectorWrites, 1);
    v.host.requestUrl = original;
    assert.equal((await plugin.embedAllNotes()).success, 4);
    v.verify();
  }
});

test('preserve model, full input and dimensions for OpenAI and Voyage', async () => {
  for (const [provider, model, dimensions] of [
    ['openai', 'text-embedding-3-small', 1536], ['voyageai', 'voyage-3.5-lite', 1024],
  ]) {
    const v = fixture(1, 0, true);
    v.hooks.loadData = async () => ({
      provider, model, [provider + 'ApiKey']: 'fake', excludedFolders: ['excluded'],
    });
    const plugin = await v.load();
    const payload = 'first' + 'x'.repeat(573015) + 'final';
    v.notes[0].override = payload;
    let calls = 0;
    let sent;
    v.host.requestUrl = async request => {
      calls++;
      sent = JSON.parse(request.body);
      return {status: 200, json: {data: [{embedding: Array(dimensions).fill(.1)}]}};
    };
    assert.equal((await plugin.embedAllNotes()).success, 1);
    assert.equal(sent.model, model);
    assert.ok(sent.input.length === 1 && sent.input[0] === payload);
    if (provider === 'voyageai') assert.equal(sent.truncation, false);
    assert.equal((await plugin.embedAllNotes()).skipped, 1);
    assert.equal(calls, 1);
    assert.equal(JSON.parse(v.data.get(index)).dimensions, dimensions);
  }
});

test('stop global and unknown client errors without disclosing a response', async () => {
  for (const [status, json, limit] of [
    [400, {error: {details: [{reason: 'API_KEY_INVALID'}], message: 'private response'}}, 1],
    [400, {error: {message: 'API key not valid. private response'}}, 1],
    [400, {error: {message: 'private response'}}, 2],
    [422, null, 2],
  ]) {
    const v = fixture(6, 0, true);
    const plugin = await v.load();
    let calls = 0;
    const errors = [];
    v.hooks.error = (...args) => errors.push(args.join(' '));
    v.host.requestUrl = async () => { calls++; return {status, json}; };
    await plugin.commands['embed-all-notes']();
    assert.equal(calls, limit);
    assert.match(v.notices.at(-1), new RegExp(String(status)));
    assert.doesNotMatch([...v.notices, ...errors].join(' '), /private response/);
    assert.equal(v.stats.vectorWrites, 0);
  }
});

test('known length refusals continue and an accepted request breaks the unknown streak', async () => {
  const v = fixture(9, 0, true);
  const plugin = await v.load();
  const original = v.host.requestUrl;
  const errors = [
    {status: 413},
    {status: 400, json: {error: {message: 'Request payload size exceeds the limit.'}}},
    {status: 400, json: {error: {message: 'Input exceeds maximum length of 2048 tokens'}}},
    {status: 422, json: {error: {code: 'context_length_exceeded'}}},
    {status: 400, json: {error: {message: 'The input content is too long.'}}},
    {status: 400}, null, {status: 422}, null,
  ];
  v.host.requestUrl = async req => errors.shift() ?? original(req);
  assert.deepEqual(await plugin.embedAllNotes(), {success: 2, skipped: 0, failed: 7});
  assert.equal(errors.length, 0);
});
