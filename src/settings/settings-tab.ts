/**
 * Settings Tab
 */

import { App, PluginSettingTab, Setting, TFolder, type ButtonComponent } from 'obsidian';
import type VaultEmbeddingsPlugin from '../main';
import type { ProgressCallback } from '../core/application';
import {
  PROVIDER_CONFIGS,
  getActiveApiKey,
  getDefaultModel,
  type EmbeddingProviderType,
} from '../adapters/embedding/provider-config';

// Only an explicit click accepts. The first control is always Cancel.
function ask(output: HTMLElement, signal: AbortSignal, label: string, destructive = false): Promise<boolean> {
  if (signal.aborted || !output.isConnected) return Promise.resolve(false);
  const owner = output.ownerDocument;
  const accept = output.createEl('button', {
    text: label, cls: destructive ? 'mod-warning' : 'mod-cta', attr: { type: 'button' },
  });
  return new Promise(resolve => {
    const decline = () => finish(false);
    const finish = (accepted: boolean) => {
      accept.disabled = true;
      accept.remove();
      signal.removeEventListener('abort', decline);
      resolve(accepted);
    };
    signal.addEventListener('abort', decline, { once: true });
    accept.addEventListener('click', () => {
      if (!accept.disabled) finish(!signal.aborted && output.isConnected && output.ownerDocument === owner);
    }, { once: true });
  });
}

interface ActionUI {
  output: HTMLElement;
  status: HTMLElement;
  controller: AbortController;
}

export class VaultEmbeddingsSettingTab extends PluginSettingTab {
  plugin: VaultEmbeddingsPlugin;
  private viewGeneration = 0;
  private batch?: AbortController;

  constructor(app: App, plugin: VaultEmbeddingsPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  hide(): void {
    this.viewGeneration++;
    this.batch?.abort();
    super.hide();
  }

  display(): void {
    this.batch?.abort();
    const view = ++this.viewGeneration;
    const current = () => this.viewGeneration === view;
    const { containerEl } = this;
    containerEl.empty();

    // A nested modal used to prevent clicks on the underlying action buttons.
    const controls: ButtonComponent[] = [];
    let busy = false;
    const action = (button: ButtonComponent, run: (ui: ActionUI) => Promise<string>) => {
      const output = containerEl.createDiv({ cls: 'vault-embeddings-progress' });
      controls.push(button);
      button.onClick(async () => {
        if (busy || !current() || !output.isConnected) return;
        busy = true;
        controls.forEach(control => control.setDisabled(true));
        output.empty();
        const status = output.createEl('span', { attr: { role: 'status' } });
        const controller = new AbortController();
        this.batch = controller;
        // A Settings popout can close independently of the main workspace.
        const owner = output.ownerDocument.defaultView;
        const leave = () => {
          if (current()) this.viewGeneration++;
          controller.abort();
        };
        owner?.addEventListener('pagehide', leave, { once: true });
        try {
          const message = await run({output, status, controller});
          if (current() && output.isConnected) status.textContent = message;
        } catch (error) {
          if (!current() || !output.isConnected) return;
          const message = error instanceof Error ? error.message : 'Unknown error';
          status.textContent = message === 'Embedding cancelled' ? 'Cancelled. Run again to resume.' : `Failed: ${message}`;
        } finally {
          owner?.removeEventListener('pagehide', leave);
          if (this.batch === controller) this.batch = undefined;
          busy = false;
          if (current()) controls.forEach(control => control.setDisabled(false));
        }
      });
    };

    containerEl.createEl('h2', { text: 'Vault Embeddings Settings' });

    // Dimension mismatch warning (async — inserted at top if needed)
    this.displayMismatchWarning(containerEl, view);

    // API Settings Section
    containerEl.createEl('h3', { text: 'API Settings' });

    // Provider dropdown
    new Setting(containerEl)
      .setName('Embedding Provider')
      .setDesc('Select the embedding provider to use')
      .addDropdown((dropdown) => {
        for (const [key, config] of Object.entries(PROVIDER_CONFIGS)) {
          dropdown.addOption(key, config.name);
        }
        dropdown.setValue(this.plugin.settings.provider);
        dropdown.onChange(async (value) => {
          const provider = value as EmbeddingProviderType;
          this.plugin.settings.provider = provider;
          this.plugin.settings.model = getDefaultModel(provider);
          await this.plugin.saveSettings();
          if (current()) this.display(); // re-render for conditional fields
        });
      });

    // Active provider's API key
    const providerConfig = PROVIDER_CONFIGS[this.plugin.settings.provider];

    new Setting(containerEl)
      .setName(`${providerConfig.name} API Key`)
      .setDesc(`API key for ${providerConfig.name} embeddings`)
      .addText((text) => {
        text
          .setPlaceholder(providerConfig.apiKeyPlaceholder)
          .setValue(getActiveApiKey(this.plugin.settings))
          .onChange(async (value) => {
            switch (this.plugin.settings.provider) {
              case 'openai':
                this.plugin.settings.openaiApiKey = value;
                break;
              case 'google':
                this.plugin.settings.googleApiKey = value;
                break;
              case 'voyageai':
                this.plugin.settings.voyageaiApiKey = value;
                break;
            }
            await this.plugin.saveSettings();
          });
        text.inputEl.type = 'password';
        text.inputEl.style.width = '300px';
      })
      .addButton((button) => {
        action(button.setButtonText('Test'), async ({status}) => {
          if (!getActiveApiKey(this.plugin.settings)) return 'Please enter an API key first';
          status.textContent = 'Testing…';
          return await this.plugin.testApiKey() ? 'API key is valid!' : 'API key is invalid';
        });
      });

    // Model dropdown
    new Setting(containerEl)
      .setName('Embedding Model')
      .setDesc('Select the model to use for generating embeddings')
      .addDropdown((dropdown) => {
        for (const model of providerConfig.models) {
          dropdown.addOption(model.id, model.name);
        }
        dropdown.setValue(this.plugin.settings.model);
        dropdown.onChange(async (value) => {
          this.plugin.settings.model = value;
          await this.plugin.saveSettings();
          if (current()) this.display(); // re-render to update mismatch warning
        });
      });

    if (this.plugin.settings.provider === 'google') {
      containerEl.createEl('p', {
        text: 'Google receives one request per note. Long notes may be partially embedded or rejected. The plugin does not split them into extra requests.',
      });
    }

    // Storage Settings Section
    containerEl.createEl('h3', { text: 'Storage Settings' });

    new Setting(containerEl)
      .setName('Storage Folder')
      .setDesc('Folder to store embedding data (will be created if not exists)')
      .addText((text) =>
        text
          .setPlaceholder('09_Embedded')
          .setValue(this.plugin.settings.storagePath)
          .onChange(async (value) => {
            this.plugin.settings.storagePath = value || '09_Embedded';
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Included Folder')
      .setDesc('Embed and search one folder and its subfolders. Exclusions win. Changing scope keeps saved vectors.')
      .addDropdown(dropdown => {
        const current = this.plugin.settings.includeFolder;
        dropdown.addOption('', 'All folders');
        const paths = this.app.vault.getAllLoadedFiles()
          .filter(file => file instanceof TFolder && file.path !== '/')
          .map(file => file.path).sort();
        for (const path of paths) dropdown.addOption(path, path);
        if (current !== '' && !paths.includes(current)) {
          dropdown.addOption(current, 'Unavailable folder (no expansion)');
        }
        dropdown.setValue(current).onChange(async value => {
          this.plugin.settings.includeFolder = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Excluded Folders')
      .setDesc('Comma-separated folders. Leave the field to apply changes.')
      .addText(text => {
        text.setPlaceholder('06_Meta, Templates').setValue(this.plugin.settings.excludedFolders.join(', '));
        // A partial path can temporarily include or exclude an entire subtree.
        text.inputEl.addEventListener('change', async () => {
          exclusionError.textContent = '';
          this.plugin.settings.excludedFolders = text.inputEl.value
            .split(',').map(folder => folder.trim()).filter(Boolean);
          try {
            await this.plugin.saveSettings();
          } catch {
            if (current()) exclusionError.textContent = 'Could not save exclusions. Check storage and save again.';
          }
        });
      });

    const exclusionError = containerEl.createDiv({ cls: 'mod-warning' });

    // Auto Embedding Section
    containerEl.createEl('h3', { text: 'Auto Embedding' });

    new Setting(containerEl)
      .setName('Auto Embed')
      .setDesc('Automatically create/update embeddings when notes are created or modified')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoEmbed).onChange(async (value) => {
          this.plugin.settings.autoEmbed = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('Auto Embed Delay')
      .setDesc('Delay before auto-embedding after modification (in seconds)')
      .addSlider((slider) =>
        slider
          .setLimits(1, 30, 1)
          .setValue(this.plugin.settings.autoEmbedDelay / 1000)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.autoEmbedDelay = value * 1000;
            await this.plugin.saveSettings();
          })
      );

    // Actions Section
    containerEl.createEl('h3', { text: 'Actions' });

    new Setting(containerEl)
      .setName('Verify stored vectors')
      .setDesc('Compare current notes, vectors and index locally. Estimate requests for Embed All without sending data.')
      .addButton(button => action(button.setButtonText('Verify'), async ({status, controller}) => {
        status.textContent = 'Verifying local vectors…';
        return this.plugin.verificationSummary(controller.signal);
      }));

    const batchAction = (stale: boolean) => {
      const setting = new Setting(containerEl)
        .setName(stale ? 'Update Stale Embeddings' : 'Embed All Notes')
        .setDesc(stale
          ? 'Repair missing and modified notes. With an included folder, also repair incompatible vectors.'
          : 'Preview the active scope and repair missing, modified or incompatible embeddings.');
      setting.addButton(button => {
        button.setButtonText(stale ? 'Update Stale' : 'Embed All');
        if (!stale) button.setCta();
        action(button, ui => this.runBatch(stale, ui));
      });
    };
    batchAction(false);
    batchAction(true);

    new Setting(containerEl)
      .setName('Clear All Embeddings')
      .setDesc('Delete indexed embeddings in the active scope only. Excluded vectors are retained.')
      .addButton(button => action(button.setButtonText('Clear All').setWarning(), async ui => {
        const {output, status, controller} = ui;
        const cleared = await this.plugin.clearFromSettings(controller.signal, async (summary, stop) => {
          status.textContent = summary;
          const cancel = this.cancelButton(ui);
          const accepted = await ask(output, stop, 'Delete scoped embeddings', true);
          cancel.remove();
          if (accepted && !stop.aborted) status.textContent = 'Clearing scoped embeddings…';
          return accepted;
        });
        return cleared ? 'Scoped embeddings cleared' : 'Deletion cancelled.';
      }));

    // Statistics Section
    containerEl.createEl('h3', { text: 'Statistics' });

    const statsEl = containerEl.createDiv({ cls: 'vault-embeddings-stats' });
    this.displayStats(statsEl);
  }

  private cancelButton({output, controller, status}: ActionUI) {
    const cancel = output.createEl('button', { text: 'Cancel', attr: { type: 'button' } });
    cancel.addEventListener('click', () => {
      controller.abort();
      cancel.disabled = true;
      status.textContent = 'Stopping…';
    }, { once: true });
    return cancel;
  }

  private async runBatch(stale: boolean, ui: ActionUI): Promise<string> {
    if (!this.plugin.isConfigured()) return 'Please configure API key first';
    const {output, controller, status} = ui;
    status.textContent = 'Checking scope and estimating requests…';
    const bar = output.createEl('progress', { attr: { 'aria-label': 'Embedding progress' } });
    const cancel = this.cancelButton(ui);
    let localSummary = '';

    let lastPaint = -Infinity;
    const progress: ProgressCallback = ({ completed, failed, skipped, total }) => {
      const now = performance.now();
      const attempted = completed + failed;
      if (controller.signal.aborted || (attempted < total && now - lastPaint < 80)) return;
      lastPaint = now;
      bar.max = Math.max(1, total);
      bar.value = attempted;
      status.textContent = `${attempted} / ${total} checked · ${completed - skipped} embedded, ${skipped} skipped, ${failed} failed`;
    };

    try {
      const result = await this.plugin.runSettingsBatch(stale, progress, controller.signal,
        async (summary, requests, stop) => {
          if (!requests) {
            localSummary = summary + '\n';
            return true;
          }
          bar.hidden = true;
          const {provider, model, excludedFolders} = this.plugin.settings;
          status.textContent = [
            summary,
            `Excluded: ${excludedFolders.join(', ') || 'None'}`,
            `${provider} · ${model} — these API requests may incur charges.`,
          ].join('\n');
          const accepted = await ask(output, stop, `Send ${requests} request${requests === 1 ? '' : 's'}`);
          if (accepted && !stop.aborted) bar.hidden = false;
          return accepted;
        });
      const outcome = result.failed ? 'Finished with errors.' : 'Complete!';
      return localSummary + `${outcome} ${result.success} embedded, ${result.skipped} skipped, ${result.failed} failed`;
    } finally {
      bar.remove();
      cancel.remove();
    }
  }

  /**
   * 차원 불일치 경고 배너 (비동기)
   */
  private async displayMismatchWarning(container: HTMLElement, view: number): Promise<void> {
    try {
      const result = await this.plugin.hasProviderMismatch();
      if (view === this.viewGeneration && result.mismatch) {
        const warningEl = container.createDiv({ cls: 'vault-embeddings-mismatch-warning' });
        warningEl.style.padding = '12px';
        warningEl.style.marginBottom = '12px';
        warningEl.style.backgroundColor = 'var(--background-modifier-error)';
        warningEl.style.borderRadius = '8px';
        warningEl.style.color = 'var(--text-on-accent)';

        warningEl.createEl('strong', { text: 'Stored model or dimensions differ' });
        warningEl.createEl('p', {
          text: `Stored embeddings use ${result.storedDimensions}d vectors. ` +
            `Current provider/model uses ${result.currentDimensions}d. ` +
            'The label covers the whole storage folder. Verify the active scope before updating. ' +
            '"Embed All" may incur charges and cannot migrate excluded or orphaned notes.',
        });

        // Move warning to right after the h2
        const h2 = container.querySelector('h2');
        if (h2 && h2.nextSibling) {
          container.insertBefore(warningEl, h2.nextSibling);
        }
      }
    } catch {
      // silently ignore — stats may not be available yet
    }
  }

  private async displayStats(container: HTMLElement): Promise<void> {
    container.empty();

    try {
      const stats = await this.plugin.getStats();

      container.createEl('p', {
        text: `Indexed in scope: ${stats.totalEmbeddings}`,
      });
      container.createEl('p', {
        text: `Storage model label: ${stats.model || 'Not set'}`,
      });
      container.createEl('p', {
        text: `Provider: ${stats.provider || 'Not set'}`,
      });
      container.createEl('p', {
        text: `Dimensions: ${stats.dimensions || 'Not set'}`,
      });
      container.createEl('p', {
        text: `Last updated: ${stats.lastUpdated || 'Never'}`,
      });
    } catch {
      container.createEl('p', { text: 'Unable to load statistics' });
    }
  }
}
