import { requestUrl, type RequestUrlParam } from 'obsidian';
import { EmbeddingRequestError } from '../../core/domain';

// Inspect status without retaining error payloads, headers or note text.
export async function requestEmbedding<T>(request: RequestUrlParam): Promise<T> {
  const response = await requestUrl({ ...request, throw: false }).catch(() => {
    throw new EmbeddingRequestError();
  });
  if (response.status !== 200) throw new EmbeddingRequestError(response.status);
  return response.json as T;
}
