/**
 * EmbeddingService
 * 전체 임베딩 관리 통합 서비스
 */

import type {
  EmbeddingIndex,
  NoteEmbedding,
  IEmbeddingProvider,
  IEmbeddingRepository,
  INoteRepository,
  SearchResult,
  SearchOptions,
} from '../../domain';
import { EmbeddingRequestError } from '../../domain';
import { EmbedNoteUseCase, type EmbedNoteResult } from '../use-cases/embed-note';
import { SearchSimilarUseCase } from '../use-cases/search-similar';

export interface EmbeddingStats {
  totalEmbeddings: number;
  model: string;
  provider: string;
  dimensions: number;
  lastUpdated: string | null;
}

export interface BatchEmbedProgress {
  total: number;
  completed: number;
  skipped: number;
  failed: number;
  currentNote: string | null;
}

export type ProgressCallback = (progress: BatchEmbedProgress) => void;

export class EmbeddingService {
  private embedNoteUseCase: EmbedNoteUseCase;
  private searchSimilarUseCase: SearchSimilarUseCase;

  constructor(
    private readonly embeddingProvider: IEmbeddingProvider,
    private readonly embeddingRepository: IEmbeddingRepository,
    private readonly noteRepository: INoteRepository
  ) {
    this.embedNoteUseCase = new EmbedNoteUseCase(
      embeddingProvider,
      embeddingRepository,
      noteRepository
    );
    this.searchSimilarUseCase = new SearchSimilarUseCase(embeddingProvider, embeddingRepository);
  }

  /**
   * 서비스 사용 가능 여부
   */
  isAvailable(): boolean {
    return this.embeddingProvider.isAvailable();
  }

  /**
   * 단일 노트 임베딩
   */
  async embedNote(noteId: string): Promise<EmbedNoteResult> {
    await this.embeddingRepository.reloadIndex();
    const result = await this.embedNoteUseCase.execute(noteId);
    await this.embeddingRepository.stageIndexEntry(result.embedding);
    await this.embeddingRepository.flushIndex();
    return result;
  }

  /**
   * 파일 경로로 단일 노트 임베딩 (O(1) 경로 조회)
   */
  async embedNoteByPath(filePath: string): Promise<EmbedNoteResult> {
    const note = await this.noteRepository.findByPath(filePath);
    if (!note) {
      throw new Error(`Note not found at path: ${filePath}`);
    }
    await this.embeddingRepository.reloadIndex();
    const result = await this.embedNoteUseCase.execute(note.noteId, note);
    await this.embeddingRepository.stageIndexEntry(result.embedding);
    await this.embeddingRepository.flushIndex();
    return result;
  }

  async embedPaths(
    paths: string[],
    staleOnly: boolean,
    signal: AbortSignal,
    onProgress?: ProgressCallback,
    onVerified?: (verified: number, unreadable: number, incompatible: number, outOfSync: number) => void,
    onAutoFailure?: (path: string) => void
  ): Promise<{ success: number; skipped: number; failed: number }> {
    const index = await this.embeddingRepository.reloadIndex();
    const progress: BatchEmbedProgress = {
      total: paths.length, completed: 0, skipped: 0, failed: 0, currentNote: null,
    };
    const currentModel = this.embeddingProvider.getModel();
    const currentDimensions = this.embeddingProvider.getDimensions();
    const confirmed = new Set<string>();
    let pending = 0;
    let consecutiveUnknown = 0;
    const inputErrors = new Set<number>();
    let lastYield = performance.now();
    try {
      for (const path of paths) {
        // Cached reads and promise continuations alone need not allow painting.
        if (performance.now() - lastYield >= 8) {
          await new Promise(resolve => setTimeout(resolve, 0));
          lastYield = performance.now();
        }
        if (signal.aborted) break;
        progress.currentNote = path;
        onProgress?.(progress);
        if (signal.aborted) break;
        try {
          const note = await this.noteRepository.findByPath(path);
          if (signal.aborted) break;
          if (!note) throw new Error('Cannot read note');
          const result = await this.embedNoteUseCase.execute(note.noteId, note, staleOnly, signal);
          if (result.wasUpdated) consecutiveUnknown = 0;
          const embedding = result.embedding;
          if (await this.embeddingRepository.stageIndexEntry(embedding)) pending++;
          if (embedding.model === currentModel && embedding.dimensions === currentDimensions &&
              embedding.provider === this.embeddingProvider.getProvider()) {
            confirmed.add(embedding.noteId);
          }
          if (!result.wasUpdated) progress.skipped++;
          progress.completed++;
        } catch (error) {
          if (signal.aborted) break;
          if (error instanceof EmbeddingRequestError) {
            if (error.kind === 'service') throw error;
            consecutiveUnknown = error.kind === 'unknown' ? consecutiveUnknown + 1 : 0;
            // Automatic batches often contain only one edit, so no streak survives.
            if (consecutiveUnknown >= (onAutoFailure ? 1 : 2)) throw error;
            if (error.status) inputErrors.add(error.status);
          }
          progress.failed++;
          onAutoFailure?.(path);
        }
        if (pending >= 128) {
          await this.embeddingRepository.flushIndex();
          pending = 0;
        }
      }
      // Never read unrelated vectors for a background edit.
      if (onVerified && !signal.aborted) {
        const counts = await this.verifyRemaining(index, confirmed, signal);
        if (signal.aborted) throw new Error('Embedding cancelled');
        if (confirmed.size && confirmed.size === index.totalNotes) {
          await this.embeddingRepository.setIndexModel(currentModel, currentDimensions);
        }
        await this.embeddingRepository.flushIndex();
        onVerified(confirmed.size, counts.unreadable, counts.incompatible, counts.outOfSync);
      }
    } finally {
      if (progress.failed) {
        const statuses = inputErrors.size ? ` (input HTTP errors: ${[...inputErrors].join(', ')})` : '';
        console.error(`Vault Embeddings: ${progress.failed} notes failed${statuses}`);
      }
      await this.embeddingRepository.flushIndex();
    }
    if (signal.aborted) throw new Error('Embedding cancelled');
    progress.currentNote = null;
    onProgress?.(progress);
    return {
      success: progress.completed - progress.skipped,
      skipped: progress.skipped,
      failed: progress.failed,
    };
  }

  // Excluded and orphaned entries can still contain compatible vectors.
  // Inspect stored metadata without reading source notes or making requests.
  private async verifyRemaining(index: EmbeddingIndex, confirmed: Set<string>, signal: AbortSignal) {
    let unreadable = 0;
    let incompatible = 0;
    let outOfSync = 0;
    let lastYield = performance.now();
    for (const id of Object.keys(index.notes)) {
      if (confirmed.has(id)) continue;
      if (performance.now() - lastYield >= 8) {
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
      if (signal.aborted) break;
      try {
        const vector = await this.embeddingRepository.findById(id, true);
        const entry = index.notes[id];
        if (!vector || vector.notePath !== entry.path ||
            this.noteRepository.generateNoteId(entry.path) !== id) {
          unreadable++;
        } else if (vector.model !== this.embeddingProvider.getModel() ||
            vector.provider !== this.embeddingProvider.getProvider() ||
            vector.dimensions !== this.embeddingProvider.getDimensions()) {
          incompatible++;
        } else if (vector.contentHash !== entry.contentHash) {
          outOfSync++;
        } else {
          confirmed.add(id);
        }
      } catch {
        unreadable++;
      }
    }
    return {unreadable, incompatible, outOfSync};
  }

  /**
   * 텍스트 쿼리로 유사 노트 검색
   */
  async searchSimilar(query: string, options?: SearchOptions): Promise<SearchResult[]> {
    return this.searchSimilarUseCase.execute(query, options);
  }

  /**
   * 특정 노트와 유사한 노트 검색
   */
  async findSimilarToNote(noteId: string, options?: SearchOptions): Promise<SearchResult[]> {
    return this.searchSimilarUseCase.findSimilarToNote(noteId, options);
  }

  /**
   * 임베딩 통계 조회
   */
  async getStats(): Promise<EmbeddingStats> {
    const index = await this.embeddingRepository.getIndex();
    return {
      totalEmbeddings: index.totalNotes,
      model: index.model || this.embeddingProvider.getModel(),
      provider: this.embeddingProvider.getProvider(),
      dimensions: index.dimensions || this.embeddingProvider.getDimensions(),
      lastUpdated: index.lastUpdated || null,
    };
  }

  /**
   * 특정 노트 임베딩 삭제
   */
  async deleteEmbedding(noteId: string, path: string): Promise<void> {
    const index = await this.embeddingRepository.reloadIndex();
    const existing = await this.embeddingRepository.findById(noteId, true);
    if ((existing && existing.notePath !== path) ||
        (index.notes[noteId] && index.notes[noteId].path !== path)) return;
    await this.embeddingRepository.delete(noteId);
  }

  /**
   * 모든 임베딩 삭제
   */
  async clearAllEmbeddings(): Promise<void> {
    await this.embeddingRepository.clear();
  }

  /**
   * 임베딩 존재 여부 확인
   */
  async hasEmbedding(noteId: string): Promise<boolean> {
    return this.embeddingRepository.exists(noteId);
  }

  /**
   * 특정 노트 임베딩 조회
   */
  async getEmbedding(noteId: string): Promise<NoteEmbedding | null> {
    return this.embeddingRepository.findById(noteId);
  }
}
