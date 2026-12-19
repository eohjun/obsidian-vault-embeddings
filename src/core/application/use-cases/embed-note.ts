/**
 * EmbedNote Use Case
 * 노트 임베딩 생성 및 저장
 */

import type {
  NoteEmbedding,
  NoteContent,
  IEmbeddingProvider,
  IEmbeddingRepository,
  INoteRepository,
} from '../../domain';
import { createNoteEmbedding, generateContentHash, isHashEqual } from '../../domain';

export interface EmbedNoteResult {
  embedding: NoteEmbedding;
  wasUpdated: boolean;
  reason: 'new' | 'stale' | 'skipped';
}

export class EmbedNoteUseCase {
  constructor(
    private readonly embeddingProvider: IEmbeddingProvider,
    private readonly embeddingRepository: IEmbeddingRepository,
    private readonly noteRepository: INoteRepository
  ) {}

  async inspect(note: NoteContent) {
    const {noteId, path} = note;
    const indexed = (await this.embeddingRepository.getIndex()).notes[noteId];
    if (indexed && indexed.path !== path) throw new Error('Embedding ID belongs to another note');
    const currentHash = await generateContentHash(note.content);
    if (!this.noteRepository.hasFile(path)) throw new Error('Note unavailable');
    const existing = await this.embeddingRepository.findById(noteId, true);
    if (existing && existing.notePath !== path) throw new Error('Embedding ID belongs to another note');
    const incompatible = !!existing && (existing.model !== this.embeddingProvider.getModel() ||
      existing.provider !== this.embeddingProvider.getProvider() ||
      existing.dimensions !== this.embeddingProvider.getDimensions());
    const stale = !!existing && !isHashEqual(existing.contentHash, currentHash);
    const indexOnly = !!existing && !stale && !incompatible &&
      (!indexed || indexed.contentHash !== currentHash || indexed.updatedAt !== existing.updatedAt.toISOString());
    return {existing, currentHash, incompatible, stale, indexOnly};
  }

  async execute(
    noteId: string,
    preloadedNote?: NoteContent,
    staleOnly = false,
    signal?: AbortSignal,
    allowRequest = true
  ): Promise<EmbedNoteResult> {
    const note = preloadedNote ?? await this.noteRepository.findById(noteId);
    if (!note) throw new Error('Note not found');
    const {existing, currentHash, incompatible, stale} = await this.inspect(note);
    if (existing && !stale && (staleOnly || !incompatible)) {
      return {embedding: existing, wasUpdated: false, reason: 'skipped'};
    }
    if (!allowRequest || !this.noteRepository.hasFile(note.path)) {
      throw new Error('Note changed since verification. Verify again.');
    }
    if (signal?.aborted) throw new Error('Embedding cancelled');
    const vector = await this.embeddingProvider.embed(note.content);
    if (!Array.isArray(vector) || vector.length !== this.embeddingProvider.getDimensions() ||
        !vector.every(Number.isFinite) || !vector.some(value => value !== 0)) {
      throw new Error('Invalid embedding response');
    }

    // NoteEmbedding 엔티티 생성
    const embedding = createNoteEmbedding({
      noteId,
      notePath: note.path,
      title: note.title,
      contentHash: currentHash,
      vector,
      model: this.embeddingProvider.getModel(),
      provider: this.embeddingProvider.getProvider(),
      dimensions: this.embeddingProvider.getDimensions(),
    });

    // 저장
    await this.embeddingRepository.save(embedding);

    return {
      embedding,
      wasUpdated: true,
      reason: existing ? 'stale' : 'new',
    };
  }

  /**
   * 조건부 임베딩 (stale인 경우만)
   */
  async embedIfStale(noteId: string, currentHash: string): Promise<NoteEmbedding | null> {
    const existingHash = await this.embeddingRepository.getContentHash(noteId);

    if (existingHash && isHashEqual(existingHash, currentHash)) {
      return null; // 변경 없음
    }

    const result = await this.execute(noteId);
    return result.embedding;
  }

  /**
   * 강제 재임베딩
   */
  async forceEmbed(noteId: string): Promise<NoteEmbedding> {
    const note = await this.noteRepository.findById(noteId);
    if (!note) {
      throw new Error(`Note not found: ${noteId}`);
    }

    const currentHash = await generateContentHash(note.content);
    const vector = await this.embeddingProvider.embed(note.content);

    const embedding = createNoteEmbedding({
      noteId,
      notePath: note.path,
      title: note.title,
      contentHash: currentHash,
      vector,
      model: this.embeddingProvider.getModel(),
      provider: this.embeddingProvider.getProvider(),
      dimensions: this.embeddingProvider.getDimensions(),
    });

    await this.embeddingRepository.save(embedding);
    return embedding;
  }
}
