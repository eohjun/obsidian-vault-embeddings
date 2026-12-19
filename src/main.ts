/**
 * Vault Embeddings Plugin
 * Centralized embedding storage for Obsidian vault
 */

import { Plugin, TFile, Notice, debounce, normalizePath } from 'obsidian';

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
    this.unloaded = true;
    this.batch?.abort();
    this.embeddingService = null;
    this.embeddingRepository = null;
    this.embeddingProvider = null;
    this.noteRepository = null;
    await this.writes;
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    this.batch?.abort();
    this.processAutoEmbedDebounced = null;
    this.embeddingService = null;
    this.embeddingProvider = null;
    await this.saveData(this.settings);
    await this.writes;
    if (!this.unloaded) await this.initializeServices();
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
  private async initializeServices(): Promise<void> {
    this.initError = null;
    
    // API 키가 없으면 서비스 초기화하지 않음
    if (!getActiveApiKey(this.settings)) {
      console.log('Vault Embeddings: API key not configured');
      this.initError = 'API key not configured';
      new Notice('Vault Embeddings: API key not configured. Set it in Settings → Vault Embeddings.');
      return;
    }

    try {
      // Step 1: Embedding Provider
      console.log('Vault Embeddings: Initializing provider...');
      this.embeddingProvider = createEmbeddingProvider(this.settings);
      console.log('Vault Embeddings: Provider initialized');

      // Step 2: Embedding Repository
      console.log('Vault Embeddings: Creating repository...');
      this.embeddingRepository = new VaultEmbeddingRepository(this.app, {
        storagePath: this.settings.storagePath,
      });
      
      console.log('Vault Embeddings: Initializing storage...');
      try {
        await this.embeddingRepository.initialize();
        console.log('Vault Embeddings: Storage initialized');
      } catch (storageError) {
        const msg = storageError instanceof Error ? storageError.message : 'Unknown storage error';
        console.error('Vault Embeddings: Storage initialization failed:', msg);
        this.initError = `Storage initialization failed: ${msg}`;
        new Notice(`Vault Embeddings: Storage initialization failed — ${msg}`);
        return;
      }

      // Step 3: Note Repository
      this.noteRepository = new ObsidianNoteRepository(this.app);

      // Step 4: Embedding Service
      this.embeddingService = new EmbeddingService(
        this.embeddingProvider,
        this.embeddingRepository,
        this.noteRepository
      );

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
    if (this.processAutoEmbedDebounced) {
      this.processAutoEmbedDebounced = null;
    }
    this.pendingAutoEmbedFiles.clear();

    if (this.settings.autoEmbed && this.embeddingService) {
      this.processAutoEmbedDebounced = debounce(
        () => { this.processAutoEmbedQueue(); },
        this.settings.autoEmbedDelay,
        false // trailing edge: process batch after edits settle
      );
    }
  }

  private async processAutoEmbedQueue(): Promise<void> {
    if (!this.embeddingService || !this.noteRepository) return;
    if (this.batch || !this.processAutoEmbedDebounced || !this.pendingAutoEmbedFiles.size) return;
    const paths = [...this.pendingAutoEmbedFiles];
    this.pendingAutoEmbedFiles.clear();
    try {
      await this.runBatch(false, undefined, undefined, paths);
    } catch (error) {
      console.error('Auto-embedding stopped:', error);
    }
  }

  private async runBatch(
    staleOnly: boolean,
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
      const paths = this.noteRepository.listPaths(this.settings.excludedFolders, queuedPaths);
      return await this.write(service => service.embedPaths(paths, staleOnly, controller.signal, onProgress));
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.batch = null;
      if (this.pendingAutoEmbedFiles.size) this.processAutoEmbedDebounced?.();
    }
  }

  /**
   * Vault 이벤트 등록
   */
  private registerVaultEvents(): void {
    // 노트 수정 시
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (file instanceof TFile && file.extension === 'md') {
          if (this.processAutoEmbedDebounced) {
            this.pendingAutoEmbedFiles.add(file.path);
            this.processAutoEmbedDebounced();
          }
        }
      })
    );

    // Obsidian emits create for every existing file during initial vault load.
    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      this.registerEvent(
        this.app.vault.on('create', (file) => {
          if (file instanceof TFile && file.extension === 'md' && this.processAutoEmbedDebounced) {
            this.pendingAutoEmbedFiles.add(file.path);
            this.processAutoEmbedDebounced();
          }
        })
      );
    });

    // 노트 삭제 시
    this.registerEvent(
      this.app.vault.on('delete', async (file) => {
        if (file instanceof TFile && file.extension === 'md') {
          if (this.embeddingService && this.noteRepository) {
            try {
              const noteId = this.noteRepository.generateNoteId(file.path);
              const path = file.path;
              this.pendingAutoEmbedFiles.delete(path);
              await this.write(service => service.deleteEmbedding(noteId, path));
              console.log(`Deleted embedding: ${file.path}`);
            } catch (error) {
              console.error(`Failed to delete embedding for ${file.path}:`, error);
            }
          }
        }
      })
    );

    // 노트 이름 변경 시
    this.registerEvent(
      this.app.vault.on('rename', async (file, oldPath) => {
        if (file instanceof TFile && file.extension === 'md') {
          if (this.embeddingService && this.noteRepository) {
            try {
              // 이전 임베딩 삭제
              const oldNoteId = this.noteRepository.generateNoteId(oldPath);
              this.pendingAutoEmbedFiles.delete(oldPath);
              await this.write(service => service.deleteEmbedding(oldNoteId, oldPath));

              // 새 임베딩 생성
              if (this.processAutoEmbedDebounced) {
                this.pendingAutoEmbedFiles.add(file.path);
                this.processAutoEmbedDebounced();
              }
            } catch (error) {
              console.error(`Failed to handle rename for ${file.path}:`, error);
            }
          }
        }
      })
    );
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
    return this.runBatch(false, onProgress, signal);
  }

  async embedStaleNotes(onProgress?: ProgressCallback, signal?: AbortSignal) {
    const { success, skipped, failed } = await this.runBatch(true, onProgress, signal);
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
    if (stats.dimensions && stats.dimensions !== currentDimensions) {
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
