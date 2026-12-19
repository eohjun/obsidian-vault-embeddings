import { rank, requestPlan, usage } from './evaluate.mjs';
import { journal, probes } from './long-sample.mjs';
import { split } from './split.mjs';

export const longModels = ['gemini-embedding-2', 'voyage-4-large'];

export async function longPlan(model) {
  if (!longModels.includes(model)) throw Error('Unsupported journal model.');
  const text = journal();
  const sourceBytes = Buffer.byteLength(text);
  if (sourceBytes < 128 * 1024 || sourceBytes > 180 * 1024) throw Error('Invalid journal size.');
  const {parts} = await split(text);
  const paragraphs = parts.map(p => p.replace(/\n\n$/, ''));
  if (paragraphs.join('\n\n') !== text || paragraphs.some(p => !p || p.includes('\n\n'))) {
    throw Error('Each journal paragraph must be one complete input.');
  }

  const {add, ...spec} = requestPlan(model);
  add(probes[0].id, 'query', probes[0].text);
  const candidates = paragraphs.map((paragraph, i) => {
    const id = add('P' + String(i + 1).padStart(2, '0'), 'document', paragraph);
    // The retrieval unit is one paragraph, so never collapse two paragraphs of this note.
    return {note: id, id};
  });
  for (const q of probes.slice(1)) add(q.id, 'query', q.text);
  const {jobs} = spec;
  if (jobs.length > 90 || jobs.reduce((sum, j) => sum + j.bytes, 0) > 180 * 1024 ||
      new Set(jobs.map(j => j.hash)).size !== jobs.length ||
      probes.some(q => !candidates.some(p => p.id === q.gold))) {
    throw Error('Check journal inputs and budget.');
  }
  return {...spec, candidates, sourceBytes};
}

export function evaluateLong(spec, vectors) {
  const rows = probes.map(q => {
    const order = rank(vectors.get(q.id).vector, spec.candidates, vectors).map(p => p.id);
    return {question: q.id, gold: q.gold, rank: order.indexOf(q.gold) + 1,
      first: order[0], top5: order.slice(0, 5)};
  });
  return {
    model: spec.model, sourceBytes: spec.sourceBytes,
    top1: rows.filter(r => r.rank === 1).length / rows.length,
    hitAt5: rows.filter(r => r.rank <= 5).length / rows.length,
    mrr: rows.reduce((sum, r) => sum + 1 / r.rank, 0) / rows.length,
    queries: usage(probes.map(q => q.id), vectors),
    documents: usage(spec.candidates.map(p => p.id), vectors),
    unique: usage(spec.jobs.map(j => j.id), vectors), rows,
  };
}
