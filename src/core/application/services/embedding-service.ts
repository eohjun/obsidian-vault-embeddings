/**
 * EmbeddingService
 * 전체 임베딩 관리 통합 서비스
 */

import type {
  NoteEmbedding,
  IEmbeddingProvider,
  IEmbeddingRepository,
  INoteRepository,
  SearchResult,
  SearchOptions,
} from '../../domain';
import { yieldWhenBusy } from './yield';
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

export interface Verification {
  total: number;
  current: number;
  missing: number;
  stale: number;
  incompatible: number;
  indexOnly: number;
  blocked: number;
  orphaned: number;
  estimatedRequests: number;
  indexModelMismatch: boolean;
}

export interface RepairPlan {
  report: Verification;
  targets: string[];
  requests: Set<string>;
  confirmed: Set<string>;
}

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
    this.searchSimilarUseCase = new SearchSimilarUseCase(embeddingProvider, embeddingRepository, noteRepository);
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

  // Keep only paths and IDs. Never hold the vault's contents or vectors in a plan.
  async inspect(signal: AbortSignal, staleOnly = false): Promise<RepairPlan> {
    const index = await this.embeddingRepository.reloadIndex(true);
    const paths = await this.noteRepository.listPaths(signal);
    const report: Verification = {
      total: paths.length, current: 0, missing: 0, stale: 0, incompatible: 0,
      indexOnly: 0, blocked: 0, orphaned: 0, estimatedRequests: 0,
      indexModelMismatch: !!index.totalNotes && (index.model !== this.embeddingProvider.getModel() ||
        index.dimensions !== this.embeddingProvider.getDimensions()),
    };
    const pause = yieldWhenBusy();
    const targets: string[] = [];
    const requests = new Set<string>();
    const confirmed = new Set<string>();
    const sources = new Set(paths);
    for (const path of paths) {
      await pause();
      if (signal.aborted) throw new Error('Embedding cancelled');
      try {
        const note = await this.noteRepository.findByPath(path);
        if (!note) throw new Error('Note unavailable');
        const {existing, stale, incompatible, indexOnly} = await this.embedNoteUseCase.inspect(note);
        if (!existing) report.missing++;
        else if (incompatible) report.incompatible++;
        else if (stale) report.stale++;
        else if (indexOnly) report.indexOnly++;
        else {
          report.current++;
          confirmed.add(note.noteId);
          continue;
        }
        if (staleOnly && incompatible && !stale) continue;
        targets.push(path);
        if (!indexOnly) requests.add(path);
      } catch {
        report.blocked++;
      }
    }
    for (const id of Object.keys(index.notes)) {
      await pause();
      if (signal.aborted) throw new Error('Embedding cancelled');
      const path = index.notes[id].path;
      if (this.noteRepository.allows(path) && !sources.has(path)) report.orphaned++;
    }
    if (signal.aborted) throw new Error('Embedding cancelled');
    report.estimatedRequests = requests.size;
    return {report, targets, requests, confirmed};
  }

  async embedPaths(
    paths: string[],
    staleOnly: boolean,
    signal: AbortSignal,
    onProgress?: ProgressCallback,
    plan?: RepairPlan,
    onAutoFailure?: (path: string) => void
  ): Promise<{ success: number; skipped: number; failed: number }> {
    const index = await this.embeddingRepository.reloadIndex(!onAutoFailure);
    const progress: BatchEmbedProgress = {
      total: plan?.report.total ?? paths.length, completed: 0, skipped: 0,
      failed: plan?.report.blocked ?? 0, currentNote: null,
    };
    progress.completed = progress.skipped = progress.total - paths.length - progress.failed;
    const currentModel = this.embeddingProvider.getModel();
    const currentDimensions = this.embeddingProvider.getDimensions();
    const confirmed = plan?.confirmed ?? new Set<string>();
    let pending = 0;
    let consecutiveUnknown = 0;
    const inputErrors = new Set<number>();
    const pause = yieldWhenBusy();
    try {
      for (const path of paths) {
        await pause();
        if (signal.aborted) break;
        progress.currentNote = path;
        onProgress?.(progress);
        if (signal.aborted) break;
        try {
          const note = await this.noteRepository.findByPath(path);
          if (signal.aborted) break;
          if (!note) throw new Error('Cannot read note');
          const result = await this.embedNoteUseCase.execute(
            note.noteId, note, staleOnly, signal, plan?.requests.has(path)
          );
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
      // A partial scan cannot establish a global model for retained out-of-scope entries.
      if (!onAutoFailure && !signal.aborted && confirmed.size && confirmed.size === index.totalNotes &&
          Object.keys(index.notes).every(id => confirmed.has(id))) {
        await this.embeddingRepository.setIndexModel(currentModel, currentDimensions);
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

  /**
   * 텍스트 쿼리로 유사 노트 검색
   */
  async searchSimilar(query: string, options?: SearchOptions): Promise<SearchResult[]> {
    return this.searchSimilarUseCase.execute(query, options);
  }

  /**
   * 특정 노트와 유사한 노트 검색
   */
  async findSimilarToNote(notePath: string, options?: SearchOptions): Promise<SearchResult[]> {
    return this.searchSimilarUseCase.findSimilarToNote(notePath, options);
  }

  /**
   * 임베딩 통계 조회
   */
  async getStats(): Promise<EmbeddingStats> {
    const index = await this.embeddingRepository.getIndex();
    const pause = yieldWhenBusy();
    let totalEmbeddings = 0;
    for (const id of Object.keys(index.notes)) {
      await pause();
      const entry = index.notes[id];
      if (entry && this.noteRepository.allows(entry.path)) totalEmbeddings++;
    }
    return {
      totalEmbeddings,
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
    if (!this.noteRepository.allows(path) ||
        (index.notes[noteId] && index.notes[noteId].path !== path)) return;
    const existing = await this.embeddingRepository.findById(noteId, true);
    if ((existing && existing.notePath !== path) || !this.noteRepository.allows(path)) return;
    await this.embeddingRepository.delete(noteId);
  }

  /**
   * 모든 임베딩 삭제
   */
  async clearAllEmbeddings(): Promise<void> {
    const index = await this.embeddingRepository.reloadIndex();
    const pause = yieldWhenBusy();
    try {
      for (const id of Object.keys(index.notes)) {
        await pause();
        const path = index.notes[id].path;
        if (!this.noteRepository.allows(path) || this.noteRepository.generateNoteId(path) !== id) continue;
        const stored = await this.embeddingRepository.findById(id, true);
        if ((!stored || stored.notePath === path) && this.noteRepository.allows(path)) {
          await this.embeddingRepository.delete(id, false);
        }
      }
    } finally {
      await this.embeddingRepository.flushIndex();
    }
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
