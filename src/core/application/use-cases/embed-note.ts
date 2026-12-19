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

  /**
   * 노트 임베딩 생성 (신규 또는 업데이트)
   */
  async execute(
    noteId: string,
    preloadedNote?: NoteContent,
    staleOnly = false,
    signal?: AbortSignal
  ): Promise<EmbedNoteResult> {
    // 노트 내용 조회
    const note = preloadedNote ?? await this.noteRepository.findById(noteId);
    if (!note) {
      throw new Error(`Note not found: ${noteId}`);
    }

    // contentHash 계산
    const currentHash = await generateContentHash(note.content);

    // The vector can be newer than the last successful index checkpoint.
    const indexed = (await this.embeddingRepository.getIndex()).notes[noteId];
    const existing = await this.embeddingRepository.findById(noteId, true);
    if ((existing && existing.notePath !== note.path) || (indexed && indexed.path !== note.path)) {
      throw new Error('Embedding ID belongs to another note');
    }
    if (existing && existing.model === this.embeddingProvider.getModel() &&
        existing.provider === this.embeddingProvider.getProvider() &&
        existing.dimensions !== this.embeddingProvider.getDimensions()) {
      throw new Error('Unexpected stored vector dimensions. Verify stored vectors before retrying.');
    }
    if (existing && isHashEqual(existing.contentHash, currentHash) &&
        (staleOnly || (existing.provider === this.embeddingProvider.getProvider() &&
          existing.model === this.embeddingProvider.getModel()))) {
      return {embedding: existing, wasUpdated: false, reason: 'skipped'};
    }

    if (signal?.aborted) throw new Error('Embedding cancelled');
    const vector = await this.embeddingProvider.embed(note.content);
    if (!Array.isArray(vector) || vector.length !== this.embeddingProvider.getDimensions() ||
        !vector.every(Number.isFinite)) {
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
