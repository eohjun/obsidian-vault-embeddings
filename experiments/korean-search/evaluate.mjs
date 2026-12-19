import { createHash } from 'node:crypto';
import { notes, questions } from './sample.mjs';

export const models = ['gemini-embedding-001', 'gemini-embedding-2', 'voyage-4-large'];
export const maxRequests = 20;
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function requestPlan(model) {
  if (!models.includes(model)) throw Error('Choose exactly one supported model.');
  const voyage = model === 'voyage-4-large';
  const url = voyage ? 'https://api.voyageai.com/v1/embeddings'
    : `https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent`;
  const jobs = [];
  function add(id, role, text) {
    const query = role === 'query';
    let input = text;
    let body;
    if (voyage) {
      body = {model, input: [text], input_type: role, truncation: false};
    } else {
      if (model === 'gemini-embedding-2') {
        input = (query ? 'task: search result | query: ' : 'title: none | text: ') + text;
      }
      body = {model: 'models/' + model, content: {parts: [{text: input}]}};
      if (model === 'gemini-embedding-001') {
        body.taskType = query ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT';
      }
    }
    jobs.push({id, body, bytes: Buffer.byteLength(input), chars: [...input].length,
      hash: sha([url, body])});
    return id;
  }

  return {model, url, jobs, add, dimensions: voyage ? 1024 : 3072,
    keyName: voyage ? 'VOYAGE_API_KEY' : 'GEMINI_API_KEY'};
}

export function plan(model) {
  const {add, ...spec} = requestPlan(model);
  const {jobs} = spec;
  // The pilot covers both roles, including one long document.
  const first = questions[0];
  add(first.id, 'query', first.text);
  add(first.gold, 'document', notes.find(n => n.id === first.gold).text);
  const whole = [], split = [];
  for (const note of notes) {
    if (note.id !== first.gold) add(note.id, 'document', note.text);
    whole.push({note: note.id, id: note.id});
    const parts = note.text.split('\n\n');
    parts.forEach((part, i) => {
      const id = parts.length === 1 ? note.id : add(note.id + '.' + (i + 1), 'document', part);
      split.push({note: note.id, id});
    });
  }
  for (const q of questions.slice(1)) add(q.id, 'query', q.text);
  if (jobs.length > maxRequests || new Set(jobs.map(j => j.hash)).size !== jobs.length) {
    throw Error('Check sample size or duplicate inputs.');
  }
  return {...spec, whole, split};
}

export function validate(record, dimensions) {
  const {vector, tokens} = record;
  if (!Array.isArray(vector) || vector.length !== dimensions || !vector.every(Number.isFinite) ||
      !Number.isFinite(Math.hypot(...vector)) || !vector.some(x => x !== 0) ||
      !(tokens === null || (Number.isSafeInteger(tokens) && tokens > 0))) {
    throw Error('Invalid vector or token count.');
  }
  return record;
}

export function decode(payload, spec) {
  if (spec.model === 'voyage-4-large') {
    if (payload.model !== spec.model || payload.data?.length !== 1 || payload.data[0].index !== 0) {
      throw Error('Unexpected Voyage response.');
    }
    return validate({vector: payload.data[0].embedding, tokens: payload.usage?.total_tokens ?? null}, spec.dimensions);
  }
  return validate({vector: payload.embedding?.values,
    tokens: payload.usageMetadata?.promptTokenCount ?? null}, spec.dimensions);
}

function unit(v) {
  const norm = Math.hypot(...v);
  return v.map(x => x / norm);
}

export function rank(query, candidates, vectors) {
  const q = unit(query);
  const best = new Map();
  for (const {note, id} of candidates) {
    const v = unit(vectors.get(id).vector);
    const score = v.reduce((sum, x, i) => sum + x * q[i], 0);
    if (!best.has(note) || score > best.get(note).score) best.set(note, {note, id, score});
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.note.localeCompare(b.note));
}

export function usage(ids, vectors) {
  const counts = ids.map(id => vectors.get(id).tokens);
  const missing = counts.filter(t => t === null).length;
  return {inputs: ids.length, tokens: missing ? null : counts.reduce((a, b) => a + b, 0), missing};
}

export function evaluate(spec, vectors) {
  const queries = questions.map(q => q.id);
  function condition(entries) {
    const rows = questions.map(q => {
      const order = rank(vectors.get(q.id).vector, entries, vectors);
      const position = order.findIndex(x => x.note === q.gold) + 1;
      if (!position) throw Error('Missing gold note.');
      return {question: q.id, gold: q.gold, rank: position, first: order[0].note,
        top5: order.slice(0, 5).map(x => x.note), bestGoldPart: order[position - 1].id};
    });
    const docs = entries.map(x => x.id);
    return {
      hitAt5: rows.filter(x => x.rank <= 5).length / rows.length,
      mrr: rows.reduce((sum, x) => sum + 1 / x.rank, 0) / rows.length,
      top1: rows.filter(x => x.rank === 1).length / rows.length,
      documents: usage(docs, vectors), total: usage([...queries, ...docs], vectors), rows,
    };
  }
  return {model: spec.model, queries: usage(queries, vectors),
    unique: usage(spec.jobs.map(j => j.id), vectors),
    whole: condition(spec.whole), split: condition(spec.split)};
}
