import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { decode, evaluate, maxRequests, models, plan, usage, validate } from './evaluate.mjs';
import { notes, questions } from './sample.mjs';
import { evaluateLong, longModels, longPlan } from './long.mjs';
import { probes } from './long-sample.mjs';

function options(args) {
  let parsed;
  try {
    parsed = parseArgs({args, options: {
      long: {type: 'boolean'}, model: {type: 'string'}, limit: {type: 'string'},
      send: {type: 'boolean'}, compare: {type: 'boolean'}, pilot: {type: 'boolean'},
    }, tokens: true});
  } catch {
    throw Error('Invalid arguments. See README.md.');
  }
  const {model, send, compare, limit, pilot, long} = parsed.values;
  if (parsed.tokens.length !== Object.keys(parsed.values).length ||
      (compare && args.length !== (long ? 2 : 1)) ||
      (!compare && !(long ? longModels : models).includes(model)) ||
      (send && !limit) || (limit !== undefined && (!/^[1-9]\d*$/.test(limit) || Number(limit) > maxRequests))) {
    throw Error('Use --compare or --model MODEL [--pilot] [--limit 1..20] [--send]. Add --long for the journal.');
  }
  return {model, compare, send, pilot, long, limit: Number(limit ?? maxRequests)};
}

function inspect(spec, root) {
  const vectors = new Map();
  const missing = [];
  const dir = join(root, spec.model);
  for (const job of spec.jobs) {
    const file = join(dir, job.hash + '.json');
    if (!existsSync(file)) {
      missing.push({...job, file});
      continue;
    }
    try {
      const record = JSON.parse(readFileSync(file, 'utf8'));
      if (record.hash !== job.hash || record.model !== spec.model) throw Error();
      vectors.set(job.id, validate(record, spec.dimensions));
    } catch {
      throw Error(`Invalid cached result for ${spec.model} ${job.id}. Inspect ${file}.`);
    }
  }
  return {vectors, missing, dir};
}

async function request(spec, job, key, transport) {
  const auth = spec.model === 'voyage-4-large'
    ? {Authorization: 'Bearer ' + key} : {'x-goog-api-key': key};
  let response;
  try {
    response = await transport(spec.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: {'Content-Type': 'application/json', ...auth}, body: JSON.stringify(job.body),
    });
  } catch {
    throw Error('Network failure or timeout');
  }
  if (response.status !== 200) throw Error('HTTP ' + response.status);
  try {
    return decode(await response.json(), spec);
  } catch {
    throw Error('Invalid response');
  }
}

function size(jobs) {
  return {
    requests: jobs.length,
    characters: jobs.reduce((s, x) => s + x.chars, 0),
    utf8Bytes: jobs.reduce((s, x) => s + x.bytes, 0),
    largestInputBytes: Math.max(0, ...jobs.map(x => x.bytes)),
  };
}

// Tests supply an isolated cache, environment and transport.
export async function run(args, {root, env, transport, log, stopped}) {
  const {model, compare, send, pilot, long, limit} = options(args);
  const makePlan = long ? longPlan : plan;
  const score = long ? evaluateLong : evaluate;
  if (long) root = join(root, 'long');
  if (compare) {
    const results = [];
    for (const name of long ? longModels : models) {
      const spec = await makePlan(name);
      const {vectors, missing} = inspect(spec, root);
      results.push(missing.length ? {model: name, missing: missing.map(j => j.id)} : score(spec, vectors));
    }
    log(long ? {task: 'paragraph', questions: probes, results}
      : {notes: notes.map(({id, title}) => ({id, title})), questions, results});
    return;
  }
  const spec = await makePlan(model);
  const {vectors, missing, dir} = inspect(spec, root);
  const pilotIds = spec.jobs.slice(0, 2).map(j => j.id);
  const pilotOnly = pilot || (long && pilotIds.some(id => !vectors.has(id)));
  const scope = pilotOnly ? missing.filter(j => pilotIds.includes(j.id)) : missing;
  const selected = scope.slice(0, limit);
  const pending = missing.find(j => existsSync(j.file + '.pending'));
  log({mode: send ? 'send' : 'offline', scope: pilotOnly ? 'pilot' : 'full',
    ...(long && {task: 'paragraph', sourceBytes: spec.sourceBytes}), model, keyName: spec.keyName,
    dimensions: spec.dimensions, total: size(spec.jobs), cached: usage([...vectors.keys()], vectors),
    remaining: size(missing), planned: size(selected), ids: selected.map(j => j.id),
    pilotUsage: pilotIds.filter(id => vectors.has(id)).map(id => ({id, tokens: vectors.get(id).tokens})),
    unresolved: pending?.file && pending.file + '.pending'});
  if (!send) {
    if (!missing.length) log(score(spec, vectors));
    return;
  }
  if (pending) throw Error('Unresolved prior attempt. Check the pending file before proceeding.');
  if (selected.length && !env[spec.keyName]?.trim()) throw Error('Missing ' + spec.keyName);
  const sent = [];
  for (const job of selected) {
    if (stopped()) break;
    mkdirSync(dir, {recursive: true, mode: 0o700});
    const marker = job.file + '.pending';
    const metadata = {model, id: job.id, hash: job.hash, started: new Date().toISOString()};
    // Reserve before dispatch. Never automatically replay a possibly billed input.
    writeFileSync(marker, JSON.stringify(metadata), {flag: 'wx', mode: 0o600});
    if (existsSync(job.file)) throw Error('Cache changed during execution. Inspect ' + marker);
    let record;
    try {
      record = await request(spec, job, env[spec.keyName].trim(), transport);
    } catch (error) {
      throw Error(`${job.id}: ${error.message}. Stopped without retry. Inspect ${marker}`);
    }
    writeFileSync(marker, JSON.stringify({...metadata, ...record}));
    renameSync(marker, job.file);
    vectors.set(job.id, record);
    sent.push(job.id);
    log({saved: job.id, tokens: record.tokens, sent: sent.length});
  }
  log({currentRun: usage(sent, vectors), remaining: spec.jobs.length - vectors.size,
    stopped: stopped(), cache: dir});
  if (vectors.size === spec.jobs.length) log(score(spec, vectors));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let stop = false;
  process.once('SIGINT', () => { stop = true; });
  process.once('SIGTERM', () => { stop = true; });
  try {
    await run(process.argv.slice(2), {
      root: join(import.meta.dirname, '.runs'), env: process.env, transport: fetch,
      log: data => console.log(JSON.stringify(data, null, 2)), stopped: () => stop,
    });
    if (stop) process.exitCode = 130;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
