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

### Limit this vault to the wiki

Select `01_Wiki` in **Included Folder**. The selection applies to that folder
and its descendants. `01_Wiki-old` stays outside. **Excluded Folders** always
wins. Existing installations default to **All folders**. A missing or invalid
restriction never falls back to the whole vault. Changing scope retains vectors.

Use **Verify stored vectors** to check coverage locally, then **Update stale
embeddings** to repair the wiki. The settings buttons and batch commands show
the scope and estimated requests before transmission. Declining cancels the
batch. Opening the vault, saving settings and verifying do not start a backfill.
Search filters paths before reading vectors. It can send one query and never
embeds source notes. **Clear All** deletes only indexed vectors in scope.

## Commands

| Command | Description |
|---------|-------------|
| **Embed current note** | Generate embedding for active note |
| **Embed all notes** | Repair the active scope, including provider and model changes |
| **Verify stored vectors (no API requests)** | Check source hashes, stored vectors and index locally |
| **Update stale embeddings** | Repair missing and modified notes and index drift |
| **Resume pending auto-embeddings** | Resume paused edits or retry failed edits |
| **Cancel current embedding batch** | Finish the current request and stop before starting another |
| **Show embedding statistics** | Display embedding coverage stats |

In Settings, confirmations, progress and results appear below the selected
action, including in a separate Settings window. Review the scope and request
estimate before choosing **Send**. **Clear All** requires a separate
**Delete scoped embeddings** click. **Cancel** keeps the tab open.
Changing settings or leaving the tab discards a pending confirmation.
Leaving the tab also cancels an embedding batch started there. A request already sent may still complete.
Run the same action again to resume. A batch checks each stored vector
against its note and can recover saved vectors that
were missing from the last index checkpoint. With an included folder, **Update
Stale** also repairs provider, model and dimension changes. In **All folders**
mode it retains the previous behavior for unchanged content. Use **Embed All**
for a vault-wide model migration. Both actions respect exclusions.

Each note uses one request. Google keeps its 0.3.2 request defaults. It may
embed only part of a long note or reject it. A successful response does not
guarantee full coverage. The plugin never splits the input into extra requests.
Explicit length refusals and HTTP 413 count as failures and leave previous
vectors intact. Network, authentication, rate-limit and server errors stop
the batch after saving progress. Unclassified HTTP 400 or 422 responses pause
automatic embedding on the first occurrence and stop a manual batch after two
consecutive failures. There are no automatic request retries.

### Recovering incomplete work

- Verification compares each allowed Markdown file's current content hash to
  the vector at its existing path-derived ID. It works without a configured key
  and writes nothing. It cannot determine how much text a provider processed.
- Missing vectors, changed content and incompatible models or dimensions need
  requests. Matching vectors with missing or outdated index entries need only
  a local checkpoint. An unreadable file, malformed vector or conflicting path
  is blocked to avoid overwriting data. Check those files against backups.
  Index entries without source notes are reported separately and retained.
- An invalid index stops the batch. Restore it from a known good backup.
  If the index is absent, explicit repair can reindex intact scoped vectors.
  The model label describes the whole store. It may remain unchanged when
  excluded or orphaned entries prevent checking the entire store.
- More than ten edits in one automatic batch pause the queue. Review the
  pending count before resuming. A request already sent can still incur a
  charge if its note leaves scope while the request is running.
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
| Included Folder | One vault-relative folder including descendants | All folders |
| Excluded Folders | Folders to skip embedding | `06_Meta`, `Templates` |
| Auto Embed | Enable auto-embedding on note change | true |
| Auto Embed Delay | Debounce delay in ms | 5000 |
| Embedding Model | OpenAI embedding model | `text-embedding-3-small` |

## API for Consumer Plugins

Use the plugin instance to respect this vault's scope. The optional
`includeFolder` in search narrows it further. `isPathAllowed` checks Markdown
paths against the settings, independent of file existence. Check the source
path before passing text to a free-text query method.

```typescript
if (plugin.isPathAllowed(path)) {
  const results = await plugin.searchSimilar(query, { includeFolder: '01_Wiki', limit: 5 });
}
const report = await plugin.verifyStoredVectors();
```

`report.total` counts allowed source notes. The mutually exclusive outcomes
are `current`, `missing`, `incompatible`, `stale`, `indexOnly` and `blocked`.
`orphaned` counts extra indexed paths. `indexModelMismatch` refers to the
storage-wide label. `estimatedRequests` estimates **Embed All** with the
current settings. Direct calls to `embedAllNotes()` or `embedStaleNotes()`
explicitly start an update without a UI prompt. Use verification first.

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
