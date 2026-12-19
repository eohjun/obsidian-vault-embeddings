/**
 * Progress Modal
 * Simple progress bar modal for batch operations
 */

import { Modal, App } from 'obsidian';

export interface ProgressUpdate {
  current: number;
  total: number;
  message: string;
  percentage: number;
}

export class ProgressModal extends Modal {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private finished = false;
  private lastPaint = -Infinity;
  private modalTitle: string;
  private progressEl: HTMLElement | null = null;
  private progressFillEl: HTMLElement | null = null;
  private progressStatusEl: HTMLElement | null = null;
  private progressPercentEl: HTMLElement | null = null;
  private closeBtn: HTMLButtonElement | null = null;

  constructor(app: App, title: string) {
    super(app);
    this.modalTitle = title;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('vault-embeddings-progress-modal');

    // Modal Header
    contentEl.createEl('h2', { text: this.modalTitle });

    // Progress Section
    this.progressEl = contentEl.createDiv({ cls: 'progress-section' });
    this.createProgressUI();

    // Closing the modal also cancels its own batch.
    const buttonContainer = contentEl.createDiv({ cls: 'progress-buttons' });
    buttonContainer.style.marginTop = '20px';
    buttonContainer.style.textAlign = 'center';

    this.closeBtn = buttonContainer.createEl('button', { text: 'Cancel' });
    this.closeBtn.addEventListener('click', () => {
      if (this.finished) {
        this.close();
        return;
      }
      this.controller.abort();
      if (this.closeBtn) this.closeBtn.disabled = true;
      if (this.progressStatusEl) this.progressStatusEl.textContent = 'Stopping after the current note…';
    });
  }

  private createProgressUI(): void {
    if (!this.progressEl) return;
    this.progressEl.empty();

    const container = this.progressEl.createDiv({ cls: 'progress-container' });
    container.style.marginTop = '15px';

    // Status text
    this.progressStatusEl = container.createEl('p', { text: 'Preparing...' });
    this.progressStatusEl.style.marginBottom = '10px';

    // Progress bar container
    const progressBar = container.createDiv({ cls: 'progress-bar' });
    progressBar.style.width = '100%';
    progressBar.style.height = '20px';
    progressBar.style.backgroundColor = 'var(--background-modifier-border)';
    progressBar.style.borderRadius = '10px';
    progressBar.style.overflow = 'hidden';
    progressBar.style.position = 'relative';

    // Progress fill (left→right animation)
    this.progressFillEl = progressBar.createDiv({ cls: 'progress-fill' });
    this.progressFillEl.setCssStyles({
      width: '0%',
      height: '100%',
      backgroundColor: 'var(--interactive-accent)',
      transition: 'width 0.3s ease',
      position: 'absolute',
      left: '0',
      top: '0',
    });

    // Percentage text
    this.progressPercentEl = container.createEl('p', { text: '0%' });
    this.progressPercentEl.style.textAlign = 'center';
    this.progressPercentEl.style.marginTop = '10px';
  }

  updateProgress(progress: ProgressUpdate): void {
    const now = performance.now();
    if (this.signal.aborted || (progress.current < progress.total && now - this.lastPaint < 80)) return;
    this.lastPaint = now;
    if (this.progressFillEl) {
      this.progressFillEl.setCssStyles({ width: `${progress.percentage}%` });
    }
    if (this.progressStatusEl) {
      this.progressStatusEl.textContent = progress.message;
    }
    if (this.progressPercentEl) {
      this.progressPercentEl.textContent =
        `${progress.current} / ${progress.total} (${progress.percentage}%)`;
    }
  }

  setComplete(message: string): void {
    if (this.progressStatusEl) {
      this.progressStatusEl.textContent = message;
    }
    if (this.progressFillEl) {
      this.progressFillEl.setCssStyles({
        width: '100%',
        backgroundColor: 'var(--interactive-success)',
      });
    }
    if (this.progressPercentEl) {
      this.progressPercentEl.textContent = '100%';
    }
    this.enableClose();
  }

  setError(message: string): void {
    if (this.progressStatusEl) {
      this.progressStatusEl.textContent = message;
      this.progressStatusEl.style.color = 'var(--text-error)';
    }
    if (this.progressFillEl) {
      this.progressFillEl.setCssStyles({
        backgroundColor: 'var(--text-error)',
      });
    }
    this.enableClose();
  }

  private enableClose(): void {
    this.finished = true;
    if (this.closeBtn) {
      this.closeBtn.textContent = 'Close';
      this.closeBtn.disabled = false;
      this.closeBtn.focus();
    }
  }

  onClose(): void {
    this.controller.abort();
    this.contentEl.empty();
  }
}
