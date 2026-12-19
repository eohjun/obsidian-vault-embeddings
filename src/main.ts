/**
 * Vault Embeddings Plugin
 * Centralized embedding storage for Obsidian vault
 */

import { Plugin, TFile, Notice, debounce } from 'obsidian';

// Domain
import type { IEmbeddingProvider, SearchResult, SearchOptions } from './core/domain';

// Application
import {
  EmbeddingService,
  type EmbeddingStats,
  type ProgressCallback,
} from './core/application';

// Adapters
import {
  createEmbeddingProvider,
  getActiveApiKey,
  getModelDimensions,
  VaultEmbeddingRepository,
  ObsidianNoteRepository,
} from './adapters';

// Settings
import { VaultEmbeddingsSettings, DEFAULT_SETTINGS } from './settings/settings';
import { VaultEmbeddingsSettingTab } from './settings/settings-tab';

export default class VaultEmbeddingsPlugin extends Plugin {
  settings!: VaultEmbeddingsSettings;

  // Services
  private embeddingProvider: IEmbeddingProvider | null = null;
  private embeddingRepository: VaultEmbeddingRepository | null = null;
  private noteRepository: ObsidianNoteRepository | null = null;
  private embeddingService: EmbeddingService | null = null;

  // Auto-embed batch queue
  private pendingAutoEmbedFiles = new Set<string>();
  private failedAutoEmbedFiles = new Set<string>();
  private autoPaused = false;
  private autoTarget = '';
  private settingsWrites = Promise.resolve();
  private settingsRevision = 0;
  private activeStorage: string | null = null;
  private deferredDeletes = new Set<string>();
  private processAutoEmbedDebounced: (() => void) | null = null;
  private batch: AbortController | null = null;
  private writes: Promise<void> = Promise.resolve();
  private unloaded = false;

  // Keep vector writes and index checkpoints ordered across vault events and commands.
  private write<T>(operation: (service: EmbeddingService) => Promise<T>): Promise<T> {
    const service = this.embeddingService;
    const result = this.writes.then(() => {
      if (!service || service !== this.embeddingService) throw new Error('Embedding service unavailable');
      return operation(service);
    });
    this.writes = result.then(() => {}, () => {});
    return result;
  }

  async onload(): Promise<void> {
    console.log('Loading Vault Embeddings Plugin');

    // Load settings
    await this.loadSettings();

    // Initialize services
    await this.initializeServices();

    // Register commands
    this.addCommand({
      id: 'embed-current-note',
      name: 'Embed current note',
      callback: () => this.embedCurrentNote(),
    });

    this.addCommand({
      id: 'embed-all-notes',
      name: 'Embed all notes',
      callback: () => this.embedAllNotesCommand(),
    });

    this.addCommand({
      id: 'update-stale-embeddings',
      name: 'Update stale embeddings',
      callback: () => this.updateStaleCommand(),
    });

    this.addCommand({
      id: 'resume-auto-embedding',
      name: 'Resume pending auto-embeddings',
      callback: async () => {
        if (this.batch || !this.processAutoEmbedDebounced) {
          new Notice('Enable auto-embedding and wait for the current batch to finish.');
          return;
        }
        this.autoPaused = false;
        for (const path of this.failedAutoEmbedFiles) this.pendingAutoEmbedFiles.add(path);
        this.failedAutoEmbedFiles.clear();
        await this.processAutoEmbedQueue();
      },
    });

    this.addCommand({
      id: 'verify-stored-vectors',
      name: 'Verify stored vectors (no API requests)',
      callback: async () => {
        try {
          await this.runBatch('verify');
        } catch {
          new Notice('Vector verification stopped. Check the index and restore from backup if damaged.');
        }
      },
    });

    this.addCommand({
      id: 'cancel-embedding',
      name: 'Cancel current embedding batch',
      callback: () => this.batch?.abort(),
    });

    this.addCommand({
      id: 'show-embedding-stats',
      name: 'Show embedding statistics',
      callback: () => this.showStatsCommand(),
    });

    // Register settings tab
    this.addSettingTab(new VaultEmbeddingsSettingTab(this.app, this));

    // Register vault events for auto-embedding
    this.registerVaultEvents();

    // Ribbon icon
    this.addRibbonIcon('database', 'Vault Embeddings', () => {
      this.showStatsCommand();
    });
  }

  async onunload(): Promise<void> {
    console.log('Unloading Vault Embeddings Plugin');
    this.processAutoEmbedDebounced = null;
    this.pendingAutoEmbedFiles.clear();
    this.failedAutoEmbedFiles.clear();
    this.unloaded = true;
    this.deferredDeletes.clear();
    this.batch?.abort();
    this.embeddingService = null;
    this.embeddingRepository = null;
    this.embeddingProvider = null;
    this.noteRepository = null;
    await this.settingsWrites;
    await this.writes;
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    const revision = ++this.settingsRevision;
    const snapshot = { ...this.settings, excludedFolders: [...this.settings.excludedFolders] };
    this.batch?.abort();
    this.processAutoEmbedDebounced = null;
    this.embeddingService = null;
    this.embeddingProvider = null;
    if (!getActiveApiKey(snapshot)?.trim()) {
      this.activeStorage = null;
      if (this.pendingAutoEmbedFiles.size) this.pauseAutoEmbed();
    }
    if (this.deferredDeletes.size && this.activeStorage !== snapshot.storagePath) {
      this.deferredDeletes.clear();
      new Notice('Storage changed. Old vectors were retained. Verify stored vectors.');
    }

    // Persist snapshots in order. Only the newest save may publish services.
    const saved = this.settingsWrites.then(async () => {
      await this.saveData(snapshot);
      await this.writes;
      if (!this.unloaded && revision === this.settingsRevision) await this.initializeServices(revision);
    });
    this.settingsWrites = saved.catch(() => {});
    await saved;
  }

  /** 초기화 에러 메시지 (디버깅용) */
  private initError: string | null = null;

  /**
   * 초기화 에러 조회
   */
  getInitError(): string | null {
    return this.initError;
  }

  /**
   * 서비스 초기화
   */
  private async initializeServices(revision = this.settingsRevision): Promise<void> {
    this.initError = null;
    
    // API 키가 없으면 서비스 초기화하지 않음
    if (!getActiveApiKey(this.settings)?.trim()) {
      console.log('Vault Embeddings: API key not configured');
      this.initError = 'API key not configured';
      new Notice('Vault Embeddings: API key not configured. Set it in Settings → Vault Embeddings.');
      return;
    }

    try {
      // Step 1: Embedding Provider
      console.log('Vault Embeddings: Initializing provider...');
      const provider = createEmbeddingProvider(this.settings);
      console.log('Vault Embeddings: Provider initialized');

      // Step 2: Embedding Repository
      console.log('Vault Embeddings: Creating repository...');
      const repository = new VaultEmbeddingRepository(this.app, {
        storagePath: this.settings.storagePath,
      });
      
      console.log('Vault Embeddings: Initializing storage...');
      try {
        await repository.initialize();
        if (this.unloaded || revision !== this.settingsRevision) return;
        console.log('Vault Embeddings: Storage initialized');
      } catch (storageError) {
        const msg = storageError instanceof Error ? storageError.message : 'Unknown storage error';
        console.error('Vault Embeddings: Storage initialization failed:', msg);
        this.initError = `Storage initialization failed: ${msg}`;
        new Notice(`Vault Embeddings: Storage initialization failed — ${msg}`);
        return;
      }

      const notes = new ObsidianNoteRepository(this.app);
      const service = new EmbeddingService(provider, repository, notes);
      for (const path of this.deferredDeletes) {
        try {
          // Sync or recreation can make a deferred delete obsolete.
          const exists = await this.app.vault.adapter.exists(path);
          if (this.unloaded || revision !== this.settingsRevision) return;
          if (!exists && !this.app.vault.getAbstractFileByPath(path)) {
            await service.deleteEmbedding(notes.generateNoteId(path), path);
          }
        } catch {
          new Notice('Could not remove an old vector. Verify stored vectors.');
        }
        this.deferredDeletes.delete(path);
        if (this.unloaded || revision !== this.settingsRevision) return;
      }
      this.embeddingProvider = provider;
      this.embeddingRepository = repository;
      this.noteRepository = notes;
      this.embeddingService = service;
      this.activeStorage = this.settings.storagePath;

      // Auto-embed debounce 설정
      this.setupAutoEmbed();

      console.log('Vault Embeddings: All services initialized successfully');
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      console.error('Vault Embeddings: Failed to initialize services:', msg);
      this.initError = msg;
    }
  }

  /**
   * Auto-embed 설정
   */
  private setupAutoEmbed(): void {
    const target = JSON.stringify([this.settings.provider, this.settings.model, this.settings.storagePath]);
    if (this.pendingAutoEmbedFiles.size && (!this.settings.autoEmbed || (this.autoTarget && this.autoTarget !== target))) {
      this.pauseAutoEmbed();
    }
    this.autoTarget = target;
    if (this.settings.autoEmbed && this.embeddingService) {
      this.processAutoEmbedDebounced = debounce(
        () => { this.processAutoEmbedQueue(); },
        this.settings.autoEmbedDelay,
        false
      );
      if (!this.autoPaused && this.pendingAutoEmbedFiles.size) this.processAutoEmbedDebounced();
    }
  }

  private pauseAutoEmbed(): void {
    this.autoPaused = true;
    new Notice('Auto-embedding paused. Check settings and storage, then run "Resume pending auto-embeddings".', 10000);
  }

  private queueAutoEmbed(file: TFile): void {
    if (this.unloaded || !this.settings.autoEmbed || file.extension !== 'md') return;
    // Buffer through a reconnect, never through unconfigured use or first setup.
    if (this.activeStorage === null || !getActiveApiKey(this.settings)?.trim()) return;
    this.failedAutoEmbedFiles.delete(file.path);
    this.pendingAutoEmbedFiles.add(file.path);
    if (!this.autoPaused) this.processAutoEmbedDebounced?.();
  }

  private async processAutoEmbedQueue(): Promise<void> {
    if (this.autoPaused || !this.embeddingService || !this.noteRepository) return;
    if (this.batch || !this.processAutoEmbedDebounced || !this.pendingAutoEmbedFiles.size) return;
    const paths = [...this.pendingAutoEmbedFiles];
    this.pendingAutoEmbedFiles.clear();
    try {
      const result = await this.runBatch('all', undefined, undefined, paths);
      if (result.failed) {
        new Notice(`${result.failed} auto-embeddings failed. Check the files before running "Resume pending auto-embeddings".`);
      }
    } catch {
      if (this.unloaded) return;
      // A checkpoint may have failed. Reconcile saved vectors on explicit resume.
      for (const path of paths) {
        if (this.app.vault.getAbstractFileByPath(path) instanceof TFile) this.pendingAutoEmbedFiles.add(path);
      }
      this.pauseAutoEmbed();
    }
  }

  private async runBatch(
    mode: 'all' | 'stale' | 'verify',
    onProgress?: ProgressCallback,
    signal?: AbortSignal,
    queuedPaths?: string[]
  ) {
    if (this.batch) throw new Error('An embedding batch is already running');
    if (!this.noteRepository || !this.embeddingService) throw new Error('Embedding service not initialized');
    const controller = new AbortController();
    this.batch = controller;
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel);
    try {
      if (signal?.aborted) throw new Error('Embedding cancelled');
      const paths = mode === 'verify' ? [] : this.noteRepository.listPaths(this.settings.excludedFolders, queuedPaths);
      const report = (verified: number, unreadable: number, incompatible: number, outOfSync: number) => {
        const counts = `${verified} verified, ${unreadable} unreadable, ${incompatible} incompatible, ${outOfSync} out of sync`;
        if (unreadable || incompatible || outOfSync) {
          const advice = [
            unreadable && 'Check missing or unreadable files against backups.',
            incompatible && 'Check model settings and exclusions.',
            outOfSync && 'Index hashes differ. Processing the note again reuses a matching saved vector.',
          ].filter(Boolean).join(' ');
          new Notice(`Index verification incomplete. ${counts}. ${advice}`, 12000);
        } else if (mode === 'verify') {
          new Notice(`Stored vectors: ${counts}`);
        }
      };
      return await this.write(service => service.embedPaths(
        paths, mode === 'stale', controller.signal, onProgress, queuedPaths ? undefined : report,
        queuedPaths ? path => this.failedAutoEmbedFiles.add(path) : undefined
      ));
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.batch = null;
      if (!this.autoPaused && this.pendingAutoEmbedFiles.size) this.processAutoEmbedDebounced?.();
    }
  }

  /**
   * Vault 이벤트 등록
   */
  private registerVaultEvents(): void {
    // 노트 수정 시
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (file instanceof TFile) this.queueAutoEmbed(file);
      })
    );

    // Obsidian emits create for every existing file during initial vault load.
    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      this.registerEvent(
        this.app.vault.on('create', (file) => {
          if (file instanceof TFile) this.queueAutoEmbed(file);
        })
      );
    });

    this.registerEvent(
      this.app.vault.on('delete', async file => {
        if (file instanceof TFile && file.extension === 'md') await this.removeOldPath(file.path);
      })
    );

    this.registerEvent(
      this.app.vault.on('rename', async (file, oldPath) => {
        if (file instanceof TFile && file.extension === 'md') {
          this.queueAutoEmbed(file);
          await this.removeOldPath(oldPath);
        }
      })
    );
  }

  private async removeOldPath(path: string): Promise<void> {
    this.pendingAutoEmbedFiles.delete(path);
    this.failedAutoEmbedFiles.delete(path);
    if (this.embeddingService && this.noteRepository) {
      try {
        const id = this.noteRepository.generateNoteId(path);
        await this.write(service => service.deleteEmbedding(id, path));
        return;
      } catch {
        // A settings save may have invalidated the writer before it started.
        if (this.embeddingService) {
          new Notice('Could not remove an old vector. Verify stored vectors.');
          return;
        }
      }
    }
    if (this.unloaded || this.activeStorage === null || !getActiveApiKey(this.settings)?.trim()) return;
    if (this.activeStorage === this.settings.storagePath) this.deferredDeletes.add(path);
    else new Notice('Storage is changing. The old vector was retained. Verify stored vectors.');
  }

  // ==================== Public API ====================

  /**
   * 플러그인 설정 여부
   */
  isConfigured(): boolean {
    return !!getActiveApiKey(this.settings) && !!this.embeddingService;
  }

  /**
   * API 키 테스트
   */
  async testApiKey(): Promise<boolean> {
    if (!this.embeddingProvider) {
      return false;
    }
    return this.embeddingProvider.testApiKey(getActiveApiKey(this.settings));
  }

  /**
   * 모든 노트 임베딩
   */
  async embedAllNotes(onProgress?: ProgressCallback, signal?: AbortSignal) {
    return this.runBatch('all', onProgress, signal);
  }

  async embedStaleNotes(onProgress?: ProgressCallback, signal?: AbortSignal) {
    const { success, skipped, failed } = await this.runBatch('stale', onProgress, signal);
    return { updated: success, skipped, failed };
  }

  /**
   * 모든 임베딩 삭제
   */
  async clearAllEmbeddings(): Promise<void> {
    if (!this.embeddingService) {
      throw new Error('Embedding service not initialized');
    }
    if (this.batch) throw new Error('Cancel the embedding batch before clearing');
    await this.write(service => service.clearAllEmbeddings());
  }

  /**
   * 통계 조회
   */
  async getStats(): Promise<EmbeddingStats> {
    if (!this.embeddingService) {
      return {
        totalEmbeddings: 0,
        model: this.settings.model,
        provider: this.settings.provider,
        dimensions: getModelDimensions(this.settings.provider, this.settings.model),
        lastUpdated: null,
      };
    }
    return this.embeddingService.getStats();
  }

  /**
   * 저장된 임베딩과 현재 프로바이더의 차원 불일치 확인
   */
  async hasProviderMismatch(): Promise<{ mismatch: boolean; storedDimensions?: number; currentDimensions?: number }> {
    const stats = await this.getStats();
    if (stats.totalEmbeddings === 0) {
      return { mismatch: false };
    }
    const currentDimensions = getModelDimensions(this.settings.provider, this.settings.model);
    if (stats.model !== this.settings.model || (stats.dimensions && stats.dimensions !== currentDimensions)) {
      return { mismatch: true, storedDimensions: stats.dimensions, currentDimensions };
    }
    return { mismatch: false };
  }

  /**
   * 쿼리 텍스트를 현재 프로바이더로 임베딩 (소비자 플러그인용)
   */
  async embedQuery(text: string): Promise<number[]> {
    if (!this.embeddingProvider) {
      throw new Error('Embedding provider not initialized');
    }
    return this.embeddingProvider.embed(text);
  }

  /**
   * 현재 임베딩 프로바이더 정보 (소비자 플러그인용)
   */
  getProviderInfo(): { provider: string; model: string; dimensions: number } | null {
    if (!this.embeddingProvider) return null;
    return {
      provider: this.embeddingProvider.getProvider(),
      model: this.embeddingProvider.getModel(),
      dimensions: this.embeddingProvider.getDimensions(),
    };
  }

  /**
   * 유사 노트 검색 (다른 플러그인에서 사용)
   */
  async searchSimilar(query: string, options?: SearchOptions): Promise<SearchResult[]> {
    if (!this.embeddingService) {
      return [];
    }
    return this.embeddingService.searchSimilar(query, options);
  }

  /**
   * 특정 노트와 유사한 노트 검색
   */
  async findSimilarToNote(notePath: string, options?: SearchOptions): Promise<SearchResult[]> {
    if (!this.embeddingService || !this.noteRepository) {
      return [];
    }
    const noteId = this.noteRepository.generateNoteId(notePath);
    return this.embeddingService.findSimilarToNote(noteId, options);
  }

  // ==================== Commands ====================

  private async embedCurrentNote(): Promise<void> {
    if (!this.embeddingService || !this.noteRepository) {
      new Notice('Embedding service not configured');
      return;
    }

    const activeFile = this.app.workspace.getActiveFile();
    if (!activeFile || activeFile.extension !== 'md') {
      new Notice('No markdown file active');
      return;
    }

    try {
      const result = await this.write(service => service.embedNoteByPath(activeFile.path));

      if (result.wasUpdated) {
        new Notice(`Embedded: ${activeFile.basename}`);
      } else {
        new Notice(`Already up to date: ${activeFile.basename}`);
      }
    } catch (error) {
      new Notice('Embedding failed: ' + (error instanceof Error ? error.message : 'Unknown error'));
    }
  }

  private async embedAllNotesCommand(): Promise<void> {
    if (!this.isConfigured()) {
      const error = this.getInitError();
      if (error) {
        new Notice(`Configuration error: ${error}`);
      } else {
        new Notice('Please configure API key first');
      }
      return;
    }

    new Notice('Starting embedding...');

    try {
      const result = await this.embedAllNotes();

      new Notice(
        `Complete! ${result.success} embedded, ${result.skipped} skipped, ${result.failed} failed`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      new Notice(message === 'Embedding cancelled' ? message : 'Embedding failed: ' + message);
    }
  }

  private async updateStaleCommand(): Promise<void> {
    if (!this.isConfigured()) {
      new Notice('Please configure API key first');
      return;
    }

    new Notice('Updating stale embeddings...');

    try {
      const result = await this.embedStaleNotes();
      new Notice(
        `Complete! ${result.updated} updated, ${result.skipped} skipped, ${result.failed} failed`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      new Notice(message === 'Embedding cancelled' ? message : 'Update failed: ' + message);
    }
  }

  private async showStatsCommand(): Promise<void> {
    const stats = await this.getStats();
    new Notice(
      `Embeddings: ${stats.totalEmbeddings}\nModel: ${stats.model}\nLast updated: ${stats.lastUpdated || 'Never'}`
    );
  }
}
