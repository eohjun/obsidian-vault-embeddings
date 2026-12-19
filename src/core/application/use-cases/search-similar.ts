/**
 * SearchSimilar Use Case
 * 유사 노트 검색
 */

import type {
  NoteEmbedding,
  INoteRepository,
  IEmbeddingProvider,
  IEmbeddingRepository,
  SearchResult,
  SearchOptions,
} from '../../domain';
import { inScope } from '../../domain/value-objects/scope';
import { yieldWhenBusy } from '../services/yield';
import { sortBySimilarity, limitResults } from '../../domain';

export class SearchSimilarUseCase {
  constructor(
    private readonly embeddingProvider: IEmbeddingProvider,
    private readonly embeddingRepository: IEmbeddingRepository,
    private readonly noteRepository: INoteRepository
  ) {}

  private compatible(embedding: NoteEmbedding): boolean {
    return embedding.provider === this.embeddingProvider.getProvider() &&
      embedding.model === this.embeddingProvider.getModel() &&
      embedding.dimensions === this.embeddingProvider.getDimensions();
  }

  async execute(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    return this.search(options, () => this.embeddingProvider.embed(query));
  }

  async findSimilarToNote(path: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const noteId = this.noteRepository.generateNoteId(path);
    const index = await this.embeddingRepository.getIndex();
    const entry = index.notes[noteId];
    if (!entry || entry.path !== path || !this.allowed(noteId, path, options)) return [];
    const source = await this.embeddingRepository.findById(noteId);
    if (!source || !this.compatible(source) || source.notePath !== entry.path ||
        source.contentHash !== entry.contentHash || !this.noteRepository.hasFile(entry.path)) return [];
    return this.search(options, async () => source.vector, noteId);
  }

  private allowed(id: string, path: string, options: SearchOptions): boolean {
    const {includeFolder = '', excludeFolders = []} = options;
    return inScope(path, includeFolder, excludeFolders) &&
      this.noteRepository.hasFile(path) && this.noteRepository.generateNoteId(path) === id;
  }

  private async search(options: SearchOptions, query: () => Promise<number[]>, sourceId?: string) {
    const {limit = 10, threshold = 0.3} = options;
    const index = await this.embeddingRepository.getIndex();
    const results: SearchResult[] = [];
    const excluded = new Set(options.excludeNoteIds);
    const pause = yieldWhenBusy();
    let vector: number[] | undefined;
    for (const id of Object.keys(index.notes)) {
      await pause();
      const entry = index.notes[id];
      if (!entry || sourceId === id || excluded.has(id) || !this.allowed(id, entry.path, options)) continue;
      const item = await this.embeddingRepository.findById(id);
      if (!item || !this.compatible(item) || item.notePath !== entry.path ||
          item.contentHash !== entry.contentHash || !this.noteRepository.hasFile(entry.path)) continue;
      if (!vector) vector = await query();
      const similarity = this.cosineSimilarity(vector, item.vector);
      if (similarity >= threshold) {
        results.push({noteId: id, notePath: item.notePath, title: item.title, similarity});
      }
    }
    return limitResults(sortBySimilarity(results), limit);
  }

  private cosineSimilarity(a: number[], b: number[]): number {
    if (a.length !== b.length) {
      throw new Error('Vector dimensions must match');
    }

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }

    const denominator = Math.sqrt(normA) * Math.sqrt(normB);
    if (denominator === 0) {
      return 0;
    }

    return dotProduct / denominator;
  }
}
