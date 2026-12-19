// Exercise the production bundle. Only the Obsidian host and HTTP boundary are fake.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');

const base = '09_Embedded';
const folder = base + '/embeddings';
const index = base + '/index.json';
const model = 'gemini-embedding-001';
const dimensions = 3072;
const digest = text => 'sha256:' + createHash('sha256').update(text).digest('hex');
const vector = Array.from({length: dimensions}, (_, i) => Math.round(Math.sin(i) * 1e9) / 1e10);
function vectorFor(text) {
  const values = vector.slice();
  values[0] = text.length;
  values[1] = parseInt(text.slice(-9, -3), 10) || 0;
  return values;
}
function noteId(path) {
  let h = 0;
  for (const c of path.slice(0, -3)) h = (31 * h + c.charCodeAt(0)) | 0;
  return Math.abs(h).toString(16).padStart(8, '0');
}
const location = path => folder + '/' + noteId(path) + '.json';

class TFile {
  constructor(path) {
    this.path = path;
    this.extension = path.split('.').pop();
    this.basename = path.split('/').pop().slice(0, -this.extension.length - 1);
    this.stat = {mtime: 1};
  }
}
class TFolder { children = []; }
class Plugin {
  commands = {};
  addCommand(c) { this.commands[c.id] = c.callback; }
  addSettingTab(tab) { this.tab = tab; }
  addRibbonIcon() {}
  registerEvent() {}
  async loadData() {
    return {googleApiKey: 'fake', provider: 'google', model, excludedFolders: ['excluded']};
  }
}

function fixture(count, seed, small = false) {
  const data = new Map();
  const files = new Map([[base, new TFolder()], [folder, new TFolder()]]);
  const notes = [];
  const events = {};
  const stats = {lists: 0, reads: 0, bytes: 0, vectorReads: 0, indexReads: 0,
    vectorWrites: 0, indexWrites: 0, indexBytes: 0, requests: 0};
  const mainDocument = {defaultView: new EventTarget()};
  const popout = {defaultView: new EventTarget()};
  const hooks = {modalOpens: 0, focuses: 0, prompts: 0, mainDocument, popout};
  function put(path, text) {
    if (!files.has(path)) {
      const file = new TFile(path);
      files.set(path, file);
      if (path.startsWith(folder + '/')) files.get(folder).children.push(file);
    }
    data.set(path, text);
  }
  function body(f) {
    return f.override ?? Buffer.alloc(f.size, 97).toString() + f.path;
  }
  const updatedAt = '2025-01-01T00:00:00.000Z';
  const entries = {};
  for (let i = 0; i < count; i++) {
    const path = 'synthetic/archive/knowledge-base/collection/section/' + String(i).padStart(6, '0') + '.md';
    const f = new TFile(path);
    // Approximate a heavy tail without retaining source strings in the fake host.
    const p = (i * 997 % count) / count;
    f.size = small ? 256 : i === 0 ? 5614524 : Math.round(
      p < .5 ? 5000 + 80000*p : p < .95 ? 45000 + 528000*((p-.5)/.45)**3 :
      p < .99 ? 573000 + 581000*((p-.95)/.04)**1.5 : 1154000 + 1600000*((p-.99)/.01));
    files.set(path, f);
    notes.push(f);
    if (i >= seed) continue;
    const id = noteId(path);
    assert.ok(!entries[id]);
    const contentHash = digest(body(f));
    entries[id] = {path, contentHash, updatedAt};
    put(location(path), JSON.stringify({noteId: id, notePath: path, title: f.basename,
      contentHash, vector: vectorFor(body(f)), model, provider: 'google', dimensions, createdAt: updatedAt, updatedAt}, null, 2));
  }
  put(index, JSON.stringify({version: '1.0.0', totalNotes: seed, model: seed ? model : '',
    dimensions: seed ? dimensions : 0, lastUpdated: updatedAt, notes: entries}, null, 2));

  async function read(path) {
    if (path === index) stats.indexReads++;
    else stats.vectorReads++;
    await hooks.read?.(path);
    assert.ok(data.has(path));
    return data.get(path);
  }
  async function write(path, text) {
    await hooks.write?.(path, text);
    if (path === index) {
      stats.indexWrites++;
      stats.indexBytes += text.length;
    } else stats.vectorWrites++;
    put(path, text);
  }
  const vault = {
    getAllLoadedFiles() { return [...files.values()]; },
    getMarkdownFiles() { stats.lists++; return [...notes, new TFile('excluded/test.md')]; },
    getAbstractFileByPath: path => files.get(path) ?? null,
    async cachedRead(f) {
      stats.reads++;
      await hooks.cachedRead?.(f);
      const text = body(f);
      stats.bytes += text.length;
      return text;
    },
    read: f => read(f.path),
    modify: (f, text) => write(f.path, text),
    create: write,
    async delete(f) {
      files.delete(f.path);
      data.delete(f.path);
      const dir = files.get(folder);
      dir.children = dir.children.filter(child => child !== f);
    },
    adapter: {exists: async path => data.has(path), read, write},
    on(name, fn) { events[name] = fn; },
  };
  const notices = [];
  const buttons = {};
  class Element {
    constructor(ownerDocument = popout) { this.ownerDocument = ownerDocument; }
    get isConnected() { return !this.removed; }
    style = {};
    scrollTop = 0;
    empty() { this.scrollTop = 0; this.emptied = (this.emptied ?? 0) + 1; }
    remove() { this.removed = true; }
    addClass() {}
    focus() { hooks.focuses++; }
    createDiv() { return new Element(this.ownerDocument); }
    createEl(tag, opts) {
      const child = new Element(this.ownerDocument);
      child.textContent = opts?.text;
      if (tag === 'button') {
        if (!hooks.modal) assert.equal(opts?.attr?.type, 'button');
        if (opts.text === 'Cancel') hooks.button = child;
        else {
          hooks.prompts++;
          const prompt = {accept: child, cancel: hooks.button, summary: hooks.status.textContent};
          queueMicrotask(() => hooks.review?.(prompt));
        }
      }
      if (tag === 'progress') hooks.progress = child;
      if (opts?.attr?.role === 'status') hooks.status = child;
      return child;
    }
    setCssStyles() { hooks.paints = (hooks.paints || 0) + 1; }
    addEventListener(event, fn) { this[event] = fn; }
  }
  class Setting {
    setName(name) { this.name = name; return this; }
    setDesc() { return this; }
    addText(fn) {
      if (this.name === 'Excluded Folders') {
        const inputEl = hooks.exclusions = new Element();
        fn({
          inputEl,
          setPlaceholder() { return this; },
          setValue(value) { inputEl.value = value; return this; },
          onChange(handler) { inputEl.input = () => handler(inputEl.value); return this; },
        });
      }
      return this;
    }
    addDropdown(fn) {
      if (this.name === 'Included Folder') {
        hooks.folders = [];
        fn({
          addOption(value) { hooks.folders.push(value); return this; },
          setValue(value) { hooks.folder = value; return this; },
          onChange(fn) { hooks.changeFolder = fn; return this; },
        });
      }
      return this;
    }
    addToggle() { return this; }
    addSlider() { return this; }
    addButton(fn) { fn(this); return this; }
    setButtonText(text) { this.text = text; return this; }
    setDisabled(value) { this.disabled = value; return this; }
    setCta() { return this; }
    setWarning() { return this; }
    onClick(fn) { buttons[this.text] = fn; return this; }
  }
  const host = {
    TFile, TFolder, Plugin, Setting,
    Modal: class {
      contentEl = new Element();
      open() { hooks.modalOpens++; hooks.modal = this; this.onOpen(); }
      close() { this.onClose(); }
    },
    PluginSettingTab: class { constructor(app) { this.app = app; } hide() {} containerEl = new Element(); },
    Notice: class { constructor(text) { notices.push(text); } },
    normalizePath: path => path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
    debounce: fn => { hooks.debounced = fn; return () => {}; },
    async requestUrl({body}) {
      stats.requests++;
      const text = JSON.parse(body).content.parts[0].text;
      await hooks.request?.(text);
      return {status: 200, json: {embedding: {values: hooks.vector ?? vectorFor(text)}}};
    },
  };
  async function load() {
    const mod = {};
    const source = readFileSync(process.env.BUNDLE || 'main.js', 'utf8');
    new Function('module', 'require', 'console', 'confirm', 'document', source)(mod, name => {
      assert.equal(name, 'obsidian');
      return host;
    }, {log() {}, error(...args) { hooks.error?.(...args); }}, message => hooks.confirm?.(message) ?? true, mainDocument);
    const plugin = new mod.exports.default();
    if (hooks.loadData) plugin.loadData = hooks.loadData;
    plugin.app = {vault, workspace: {onLayoutReady: fn => hooks.layout ? hooks.layout(fn) : fn(), getActiveFile: () => notes[0]}};
    await plugin.onload();
    assert.equal(plugin.isConfigured(), !hooks.noKey);
    return plugin;
  }
  function verify() {
    const saved = JSON.parse(data.get(index));
    assert.equal(saved.totalNotes, notes.length);
    assert.equal(Object.keys(saved.notes).length, notes.length);
    assert.equal(data.size, notes.length + 1);
    for (const file of notes) {
      const id = noteId(file.path);
      const row = JSON.parse(data.get(location(file.path)));
      assert.equal(row.noteId, id);
      assert.equal(row.notePath, file.path);
      assert.equal(row.contentHash, digest(body(file)));
      assert.equal(row.model, model);
      assert.equal(row.provider, 'google');
      assert.equal(row.dimensions, dimensions);
      assert.deepEqual(row.vector, vectorFor(body(file)));
      assert.deepEqual(saved.notes[id], {path: file.path, contentHash: row.contentHash, updatedAt: row.updatedAt});
    }
  }
  return {load, verify, buttons, data, files, events, stats, notes, hooks, notices, host, put};
}
module.exports = {fixture, location, index, noteId};
