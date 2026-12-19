import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from 'obsidian';
import { EmbeddingRequestError } from '../../core/domain';

// Retain only the classification. Error bodies can echo keys and note text.
function classify(response: RequestUrlResponse): EmbeddingRequestError['kind'] {
  if (response.status === 413) return 'length';
  if (response.status !== 400 && response.status !== 422) return 'service';
  try {
    const error = response.json?.error;
    const details = Array.isArray(error?.details) ? error.details : [];
    const reasons = [error?.code, error?.status, error?.reason,
      ...details.map((item: { reason?: string }) => item?.reason)].join(' ');
    const message = typeof error?.message === 'string' ? error.message.slice(0, 1024) : '';
    if (/API_KEY|UNAUTHENTICATED|PERMISSION_DENIED|SERVICE_DISABLED|RESOURCE_EXHAUSTED/i.test(reasons) ||
        /api[ _-]?key|invalid credentials|permission denied|quota exceeded|model .+ not found/i.test(message)) {
      return 'service';
    }
    if (/context_length_exceeded|input_too_long|too_many_tokens/i.test(reasons) ||
        /(?:input|content|text|payload|request body).{0,80}too (?:long|large)|too many tokens|maximum context length/i.test(message) ||
        /(?:token count|input tokens?|payload size).{0,60}exceed|exceeds?.{0,40}(?:token limit|maximum length)/i.test(message)) {
      return 'length';
    }
  } catch {
    // A proxy may return a non-JSON error page.
  }
  return 'unknown';
}

export async function requestEmbedding<T>(request: RequestUrlParam): Promise<T> {
  const response = await requestUrl({ ...request, throw: false }).catch(() => {
    throw new EmbeddingRequestError();
  });
  if (response.status !== 200) throw new EmbeddingRequestError(response.status, classify(response));
  return response.json as T;
}
