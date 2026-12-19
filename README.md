# Vault Embeddings

A centralized embedding storage plugin for Obsidian vault - embed once, use everywhere.

## Overview

Vault Embeddings provides shared embedding infrastructure for the PKM plugin ecosystem. Instead of each plugin managing embeddings independently (causing duplication and storage waste), all plugins can use this centralized embedding service.

## Features

- **Centralized Storage**: Single embedding storage (`09_Embedded/`) for all plugins
- **Auto Embedding**: Automatically embeds notes on creation/modification
- **Content Hash Detection**: Detects stale embeddings via contentHash comparison
- **Cosine Similarity Search**: API for semantic similarity search
- **Cross-Device Sync**: Embedding data stored in vault folder for sync compatibility
- **Batch Processing**: Embed all notes or update only stale ones

## PKM Workflow

```
All Notes → Vault Embeddings → Embedding Data (09_Embedded/)
                    ↓
    ┌───────────────┼───────────────┐
    ↓               ↓               ↓
PKM Note      Learning Path    Knowledge
Recommender   Generator        Synthesizer
    ↓               ↓               ↓
Cross-Domain  AI Canvas       Knowledge Gap
Connector     Architect       Detector
```

## Supported AI Providers

| Provider | Model | Notes |
|----------|-------|-------|
| **OpenAI** | text-embedding-3-small | Default, cost-effective |
| **OpenAI** | text-embedding-3-large | Higher quality embeddings |

## Installation

### BRAT (Recommended)

1. Install [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin
2. Open BRAT settings
3. Click "Add Beta plugin"
4. Enter: `eohjun/obsidian-vault-embeddings`
5. Enable the plugin

### Manual

1. Download `main.js`, `manifest.json`, `styles.css` from the latest release
2. Create folder: `<vault>/.obsidian/plugins/vault-embeddings/`
3. Copy downloaded files to the folder
4. Enable the plugin in Obsidian settings

## Setup

### API Key Configuration

1. Open Settings → Vault Embeddings
2. Enter your OpenAI API key
3. Configure storage path and exclusions

## Commands

| Command | Description |
|---------|-------------|
| **Embed current note** | Generate embedding for active note |
| **Embed all notes** | Embed all notes in vault (batch) |
| **Update stale embeddings** | Re-embed only modified notes |
| **Cancel current embedding batch** | Finish the current request and stop before starting another |
| **Show embedding statistics** | Display embedding coverage stats |

In Settings, use **Cancel** or close the progress dialog to stop. A request
already sent may still complete. Run the same action again to resume. A batch
checks each stored vector against its note and can recover saved vectors that
were missing from the last index checkpoint. **Update Stale** checks content
changes. **Embed All** also checks for a provider or model change.

Each note uses one request. Google keeps its 0.3.2 request defaults. It may
embed only part of a long note or reject it. A successful response does not
guarantee full coverage. The plugin never splits the input into extra requests.
Explicit length refusals and HTTP 413 count as failures and leave previous
vectors intact. Network, authentication, rate-limit and server errors stop
the batch after saving progress. Unclassified HTTP 400 or 422 responses pause
automatic embedding on the first occurrence and stop a manual batch after two
consecutive failures. There are no automatic request retries.

### Recovering incomplete work

- Use **Verify stored vectors (no API requests)** to check indexed files against
  the selected model and dimensions, including excluded notes and entries whose
  source notes are gone. It reads stored vectors only. It corrects the model and
  dimension labels only when every indexed vector matches. It cannot determine
  whether Google used a whole note.
- **Out of sync** means a readable, compatible vector has a different content
  hash from its index entry. A checkpoint may have been interrupted. Processing
  the note again reuses the vector if its hash matches the note and updates
  the index. A changed note may require a new request.
- For unreadable, missing or incompatible entries, back up the storage folder.
  Restore matching vector files and index entries from a known good backup,
  then verify again. Excluded and orphaned notes are never sent for verification.
  If compatible data is unavailable, leave the migration incomplete. Neither
  clearing storage nor retrying the whole vault is required to check it.
- **Resume pending auto-embeddings** retries interrupted work and individual
  failures after you correct the problem. A provider outage pauses the queue.
  A length refusal leaves other edits running. Pending paths live in memory
  until unload. After restart, verify storage first. Embedding commands may
  incur charges for missing, modified or incompatible vectors.

## Consumer Plugins

The following plugins use Vault Embeddings:

| Plugin | Usage |
|--------|-------|
| **PKM Note Recommender** | Semantic similarity for note recommendations |
| **Learning Path Generator** | Prerequisite analysis via embeddings |
| **Knowledge Synthesizer** | Cluster similarity calculation |
| **Knowledge Gap Detector** | K-means clustering for sparse area detection |
| **Cross-Domain Connector** | Domain distance calculation |
| **AI Canvas Architect** | MDS layout coordinate calculation |

## Settings

| Setting | Description | Default |
|---------|-------------|---------|
| OpenAI API Key | API key for embedding generation | - |
| Storage Path | Folder for embedding data | `09_Embedded` |
| Excluded Folders | Folders to skip embedding | `06_Meta`, `Templates` |
| Auto Embed | Enable auto-embedding on note change | true |
| Auto Embed Delay | Debounce delay in ms | 5000 |
| Embedding Model | OpenAI embedding model | `text-embedding-3-small` |

## API for Consumer Plugins

Consumer plugins can access embeddings via file system:

```typescript
// Read embedding data from 09_Embedded/
const embeddingPath = '09_Embedded/embeddings.json';
const data = await this.app.vault.adapter.read(embeddingPath);
const embeddings = JSON.parse(data);

// Search similar notes
const results = embeddings.filter(e =>
  cosineSimilarity(queryVector, e.vector) > threshold
);
```

## Development

```bash
# Install dependencies
npm install

# Development with watch mode
npm run dev

# Production build
npm run build
```

### Offline regression tests

Build first. These tests load the production bundle with a synthetic Obsidian
host and intercept provider requests locally. The load probe samples a 5 ms
timer in Node. Run each case in a fresh process. Set `BUNDLE` to a saved
pre-change bundle to measure a baseline. The disk recovery test writes only
to a temporary directory under `dist/`.

```bash
node --test tests/*.test.cjs
node --expose-gc tests/load.cjs settings 3594 2558
node --expose-gc tests/load.cjs auto 3594 2558
node --expose-gc tests/load.cjs all 3594 2558 small
node --expose-gc tests/load.cjs stale 3594 3594
node tests/resume.cjs 3594 2558 260
```

## License

MIT
