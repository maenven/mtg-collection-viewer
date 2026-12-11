// Collection storage: multiple owners, CSV uploads, trade edits, GitHub publishing.
// No DOM access at load time so any page (and the test runner) can include it.

const COLLECTIONS_INDEX = 'data/collections.json';
const DEFAULT_COLLECTIONS = { collections: [{ owner: 'Ian', file: 'data/Collection.csv' }] };
const PUBLISHED_OVERRIDE_TTL = 30 * 60 * 1000; // Pages usually redeploys within a few minutes
const TRADE_BINDER_NAME = 'Trades';

// === CSV HELPERS ===

// Full CSV parser: handles quoted commas, escaped quotes ("") and quoted newlines
function parseCsvRows(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(f => f.trim() !== ''));
}

function csvEscape(value) {
  const s = value === undefined || value === null ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvLine(fields) {
  return fields.map(csvEscape).join(',');
}

// Header aliases so ManaBox, Moxfield-style and hand-made CSVs all work
const CSV_COLUMNS = {
  owner: ['owner'],
  name: ['name'],
  setCode: ['set code', 'edition code', 'set'],
  setName: ['set name', 'edition'],
  binderName: ['binder name'],
  binderType: ['binder type'],
  collectorNumber: ['collector number', 'card number'],
  foil: ['foil'],
  rarity: ['rarity'],
  quantity: ['quantity', 'count'],
  manaboxId: ['manabox id'],
  scryfallId: ['scryfall id'],
  price: ['purchase price', 'price'],
  misprint: ['misprint'],
  altered: ['altered'],
  condition: ['condition'],
  language: ['language'],
  currency: ['purchase price currency', 'currency'],
  added: ['added']
};

function mapCsvColumns(headerFields) {
  const headers = headerFields.map(h => h.trim().toLowerCase());
  const col = {};
  for (const [key, aliases] of Object.entries(CSV_COLUMNS)) {
    col[key] = headers.findIndex(h => aliases.includes(h));
  }
  return col;
}

function rowToCard(parts, col, owner) {
  const get = key => (col[key] >= 0 ? (parts[col[key]] || '').trim() : '');
  return {
    owner: get('owner') || owner || '',
    name: get('name'),
    setCode: get('setCode'),
    setName: get('setName'),
    binderName: get('binderName'),
    binderType: get('binderType'),
    collectorNumber: get('collectorNumber'),
    foil: get('foil') || 'normal',
    rarity: get('rarity') || 'common',
    quantity: parseInt(get('quantity')) || 1,
    scryfallId: get('scryfallId'),
    price: parseFloat(get('price')) || 0,
    condition: get('condition'),
    language: get('language'),
    currency: get('currency') || 'USD'
  };
}

// Parse a collection CSV into card objects tagged with their owner and source file
function parseCollectionCsv(text, owner = '', file = '') {
  const rows = parseCsvRows(text || '');
  if (!rows.length) return [];
  const col = mapCsvColumns(rows[0]);
  return rows.slice(1)
    .map((parts, i) => {
      const card = rowToCard(parts, col, owner);
      card.sourceFile = file;
      card.uid = `${file}#${i}`;
      card.rowKey = rowKey(card);
      return card;
    })
    .filter(card => card.name && card.scryfallId);
}

// Identifies a row for trade edits even if line order changed since the page loaded
function rowKey(card) {
  return [card.scryfallId, card.foil || 'normal', card.binderName || '', card.condition || '', card.language || ''].join('|');
}

// Check an uploaded file looks like a collection export before saving it
function validateCollectionCsv(text) {
  const rows = parseCsvRows(text || '');
  if (rows.length < 2) return { ok: false, error: 'The file has no card rows.' };
  const col = mapCsvColumns(rows[0]);
  if (col.name < 0) return { ok: false, error: 'No "Name" column found. Export the collection from ManaBox as CSV.' };
  if (col.scryfallId < 0) return { ok: false, error: 'No "Scryfall ID" column found. Export the collection from ManaBox as CSV.' };
  const cards = parseCollectionCsv(text);
  const total = cards.reduce((sum, c) => sum + c.quantity, 0);
  return { ok: true, rows: cards.length, total, unique: new Set(cards.map(c => c.name)).size };
}

function ownerFileName(owner) {
  const slug = owner.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'owner';
  return `data/collections/${slug}.csv`;
}

// === TRADE EDITS ===

// Apply a trade to one owner's CSV text. Only changed lines are rewritten so git diffs stay small.
// giving:    [{ rowKey, qty }]  (rowKey from parseCollectionCsv)
// receiving: [{ name, setCode, setName, collectorNumber, foil (bool|string), rarity, qty, scryfallId, price, currency }]
function applyTradeToCsv(text, giving, receiving, now = new Date()) {
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const endsWithNewline = /\r?\n$/.test(text);
  const rows = parseCsvRows(text);
  if (!rows.length) throw new Error('Collection file is empty');
  const header = rows[0];
  const col = mapCsvColumns(header);
  const body = rows.slice(1).map(parts => ({ parts, card: rowToCard(parts, col, ''), changed: false, removed: false }));
  const missing = [];
  const setField = (parts, key, value) => { if (col[key] >= 0) parts[col[key]] = String(value); };

  for (const g of giving) {
    let left = g.qty;
    for (const row of body) {
      if (left <= 0) break;
      if (row.removed || rowKey(row.card) !== g.rowKey) continue;
      const take = Math.min(left, row.card.quantity);
      row.card.quantity -= take;
      left -= take;
      if (row.card.quantity <= 0) row.removed = true;
      else { setField(row.parts, 'quantity', row.card.quantity); row.changed = true; }
    }
    if (left > 0) missing.push({ rowKey: g.rowKey, qty: left });
  }

  let added = 0;
  for (const r of receiving) {
    const foil = r.foil === true ? 'foil' : (r.foil || 'normal');
    const key = rowKey({ scryfallId: r.scryfallId, foil, binderName: TRADE_BINDER_NAME, condition: 'near_mint', language: 'en' });
    const existing = body.find(row => !row.removed && rowKey(row.card) === key);
    if (existing) {
      existing.card.quantity += r.qty;
      setField(existing.parts, 'quantity', existing.card.quantity);
      existing.changed = true;
    } else {
      const parts = header.map(() => '');
      setField(parts, 'binderName', TRADE_BINDER_NAME);
      setField(parts, 'binderType', 'binder');
      setField(parts, 'name', r.name);
      setField(parts, 'setCode', (r.setCode || '').toUpperCase());
      setField(parts, 'setName', r.setName || '');
      setField(parts, 'collectorNumber', r.collectorNumber || '');
      setField(parts, 'foil', foil);
      setField(parts, 'rarity', r.rarity || 'common');
      setField(parts, 'quantity', r.qty);
      setField(parts, 'scryfallId', r.scryfallId);
      setField(parts, 'price', (r.price || 0).toFixed(2));
      setField(parts, 'misprint', 'false');
      setField(parts, 'altered', 'false');
      setField(parts, 'condition', 'near_mint');
      setField(parts, 'language', 'en');
      setField(parts, 'currency', r.currency || 'USD');
      setField(parts, 'added', now.toISOString());
      body.push({ parts, card: rowToCard(parts, col, ''), changed: true, removed: false });
    }
    added += r.qty;
  }

  // Keep untouched lines byte-for-byte by re-reading them from the original text
  const originalLines = splitCsvRecords(text);
  const out = [originalLines[0]];
  body.forEach((row, i) => {
    if (row.removed) return;
    out.push(row.changed || i + 1 >= originalLines.length ? csvLine(row.parts) : originalLines[i + 1]);
  });
  const removed = giving.reduce((s, g) => s + g.qty, 0) - missing.reduce((s, m) => s + m.qty, 0);
  return { text: out.join(newline) + (endsWithNewline ? newline : ''), removed, added, missing };
}

// Editable view of a CSV that rewrites only the rows it changes
function openCsvForEdit(text) {
  const rows = parseCsvRows(text);
  if (!rows.length) throw new Error('Collection file is empty');
  const header = rows[0];
  const headersLower = header.map(h => h.trim().toLowerCase());
  const col = mapCsvColumns(header);
  const originalLines = splitCsvRecords(text);
  const body = rows.slice(1).map((parts, i) => ({ parts, card: rowToCard(parts, col, ''), changed: false, removed: false, line: originalLines[i + 1] }));
  return {
    header, headersLower, col, body,
    setQuantity(row, qty) {
      row.card.quantity = qty;
      if (qty <= 0) row.removed = true;
      else { if (col.quantity >= 0) row.parts[col.quantity] = String(qty); row.changed = true; }
    },
    // Field values keyed by lower-case header name, so rows can move between files with different columns
    rowFields(row) {
      const out = {};
      headersLower.forEach((h, i) => { out[h] = row.parts[i] ?? ''; });
      return out;
    },
    addRow(fields) {
      const parts = headersLower.map(h => fields[h] ?? '');
      const row = { parts, card: rowToCard(parts, col, ''), changed: true, removed: false };
      body.push(row);
      return row;
    },
    serialize() {
      const newline = text.includes('\r\n') ? '\r\n' : '\n';
      const out = [originalLines[0]];
      for (const row of body) if (!row.removed) out.push(row.changed || row.line === undefined ? csvLine(row.parts) : row.line);
      return out.join(newline) + (/\r?\n$/.test(text) ? newline : '');
    }
  };
}

// Move rows from one owner's CSV to another's, keeping every field (price, condition, date added).
// items: [{ rowKey, qty }]. Quantities merge into an identical row the receiver already has.
function moveRowsBetweenCsv(fromText, toText, items) {
  const from = openCsvForEdit(fromText);
  const to = openCsvForEdit(toText);
  const missing = [];
  let moved = 0;
  for (const item of items) {
    let left = item.qty;
    for (const row of from.body) {
      if (left <= 0) break;
      if (row.removed || rowKey(row.card) !== item.rowKey) continue;
      const take = Math.min(left, row.card.quantity);
      const fields = from.rowFields(row);
      from.setQuantity(row, row.card.quantity - take);
      left -= take;
      moved += take;
      delete fields.owner;
      // The receiving file may lack some columns (e.g. binder), so compare keys as that file sees them
      const destKey = rowKey(rowToCard(to.headersLower.map(h => fields[h] ?? ''), to.col, ''));
      const existing = to.body.find(r => !r.removed && rowKey(r.card) === destKey);
      if (existing) to.setQuantity(existing, existing.card.quantity + take);
      else {
        fields.quantity = String(take);
        fields.count = String(take);
        to.addRow(fields);
      }
    }
    if (left > 0) missing.push({ rowKey: item.rowKey, qty: left });
  }
  return { fromText: from.serialize(), toText: to.serialize(), moved, missing };
}

// Split CSV text into raw record strings (respecting quoted newlines), skipping blank lines
function splitCsvRecords(text) {
  const records = [];
  let start = 0, inQuotes = false;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (i === text.length || (!inQuotes && (ch === '\n' || ch === '\r'))) {
      const rec = text.slice(start, i);
      if (rec.trim()) records.push(rec);
      if (ch === '\r' && text[i + 1] === '\n') i++;
      start = i + 1;
    }
  }
  return records;
}

// === LOCAL COPIES (IndexedDB) ===
// Every save lands here first so the site updates right away, before GitHub Pages redeploys.

const localFilesDb = typeof indexedDB === 'undefined' ? null : new Promise((resolve, reject) => {
  const req = indexedDB.open('mtg-collections', 1);
  req.onupgradeneeded = e => e.target.result.createObjectStore('files', { keyPath: 'path' });
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

async function localFileOp(mode, fn) {
  const db = await localFilesDb;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('files', mode);
    const req = fn(tx.objectStore('files'));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}

const getLocalFile = path => localFileOp('readonly', s => s.get(path)).catch(() => null);
const putLocalFile = (path, text, published) => localFileOp('readwrite', s => s.put({ path, text, published, savedAt: Date.now() }));
const deleteLocalFile = path => localFileOp('readwrite', s => s.delete(path)).catch(() => {});
const listLocalFiles = () => localFileOp('readonly', s => s.getAll()).catch(() => []);

const sameText = (a, b) => (a || '').replace(/\r/g, '').trim() === (b || '').replace(/\r/g, '').trim();

// Read a data file: a local copy wins until the deployed site catches up with it
async function readDataFile(path) {
  let deployed = null;
  try {
    const res = await fetch(`${path}?t=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) deployed = await res.text();
  } catch (e) { /* offline or missing */ }

  const local = await getLocalFile(path);
  if (local) {
    if (local.deleted) {
      if (local.published && (deployed === null || Date.now() - local.savedAt > PUBLISHED_OVERRIDE_TTL)) await deleteLocalFile(path);
      else return null;
    }
    const caughtUp = deployed !== null && sameText(deployed, local.text);
    const expired = local.published && Date.now() - local.savedAt > PUBLISHED_OVERRIDE_TTL;
    if (!local.deleted && (caughtUp || expired)) await deleteLocalFile(path);
    else if (!local.deleted) return local.text;
  }
  return deployed;
}

async function loadCollectionsIndex(latest = false) {
  const text = latest ? await readLatest(COLLECTIONS_INDEX) : await readDataFile(COLLECTIONS_INDEX);
  try {
    const data = text ? JSON.parse(text) : null;
    if (data && Array.isArray(data.collections)) return data;
  } catch (e) { console.error('Bad collections.json:', e); }
  return JSON.parse(JSON.stringify(DEFAULT_COLLECTIONS));
}

// Returns [{ owner, file, text }] for every owner whose file could be read
async function loadCollectionSources() {
  const index = await loadCollectionsIndex();
  const sources = await Promise.all(index.collections.map(async entry => {
    let text = await readDataFile(entry.file);
    if (text === null && entry.file === 'data/Collection.csv') text = await readDataFile('data/collection.csv');
    return text === null ? null : { owner: entry.owner, file: entry.file, text };
  }));
  return sources.filter(Boolean);
}

async function loadAllCollectionCards() {
  const sources = await loadCollectionSources();
  return sources.flatMap(s => parseCollectionCsv(s.text, s.owner, s.file));
}

function getCollectionOwners(cards) {
  return [...new Set(cards.map(c => c.owner).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

// === GITHUB PUBLISHING ===

function getGithubSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('githubSettings') || '{}'); } catch (e) {}
  return { token: saved.token || '', repo: saved.repo || detectGithubRepo(), branch: saved.branch || 'main' };
}

function saveGithubSettings(settings) {
  localStorage.setItem('githubSettings', JSON.stringify(settings));
}

// owner.github.io/repo/ -> owner/repo
function detectGithubRepo() {
  if (typeof location === 'undefined') return '';
  const m = location.hostname.match(/^([^.]+)\.github\.io$/i);
  const repo = location.pathname.split('/').filter(Boolean)[0];
  return m && repo && !repo.includes('.') ? `${m[1]}/${repo}` : '';
}

const canPublish = () => { const s = getGithubSettings(); return !!(s.token && s.repo); };

async function githubRequest(path, options = {}) {
  const s = getGithubSettings();
  const res = await fetch(`https://api.github.com/repos/${s.repo}/contents/${path}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${s.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.headers || {})
    }
  });
  if (res.status === 404 && (!options.method || options.method === 'GET')) return null;
  if (!res.ok) {
    let msg = `GitHub said ${res.status}`;
    try { msg += `: ${(await res.json()).message}`; } catch (e) {}
    if (res.status === 401) msg = 'GitHub token is invalid or expired.';
    if (res.status === 403 || res.status === 404) msg += ' (check the token has Contents: read and write on this repo)';
    throw new Error(msg);
  }
  return res;
}

async function githubGetSha(path) {
  const s = getGithubSettings();
  const res = await githubRequest(`${path}?ref=${encodeURIComponent(s.branch)}`, { headers: { Accept: 'application/vnd.github.object' } });
  return res ? (await res.json()).sha : null;
}

async function githubGetText(path) {
  const s = getGithubSettings();
  const res = await githubRequest(`${path}?ref=${encodeURIComponent(s.branch)}`, { headers: { Accept: 'application/vnd.github.raw' } });
  return res ? res.text() : null;
}

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

async function githubPutText(path, text, message) {
  const s = getGithubSettings();
  const sha = await githubGetSha(path);
  await githubRequest(path, {
    method: 'PUT',
    body: JSON.stringify({ message, content: utf8ToBase64(text), branch: s.branch, ...(sha ? { sha } : {}) })
  });
}

async function githubDelete(path, message) {
  const s = getGithubSettings();
  const sha = await githubGetSha(path);
  if (!sha) return;
  await githubRequest(path, { method: 'DELETE', body: JSON.stringify({ message, sha, branch: s.branch }) });
}

// Latest text of a file: straight from GitHub when we can publish, otherwise what the site serves
async function readLatest(path) {
  if (canPublish()) {
    const text = await githubGetText(path);
    if (text !== null) return text;
  }
  return readDataFile(path);
}

// Save a file locally, and to GitHub when a token is set. Returns { published }.
async function saveDataFile(path, text, message) {
  const publish = canPublish();
  if (publish) await githubPutText(path, text, message);
  await putLocalFile(path, text, publish);
  return { published: publish };
}

// === HIGH-LEVEL OPERATIONS ===

async function saveCollectionsIndex(index, message) {
  return saveDataFile(COLLECTIONS_INDEX, JSON.stringify(index, null, 2) + '\n', message);
}

// Upload (or replace) one owner's collection CSV
async function uploadOwnerCollection(owner, csvText) {
  owner = owner.trim();
  if (!owner) throw new Error('Enter an owner name.');
  const check = validateCollectionCsv(csvText);
  if (!check.ok) throw new Error(check.error);

  const index = await loadCollectionsIndex(true); // freshest copy so parallel uploads don't clobber each other
  let entry = index.collections.find(c => c.owner.toLowerCase() === owner.toLowerCase());
  const isNew = !entry;
  if (isNew) {
    let file = ownerFileName(owner), n = 2;
    while (index.collections.some(c => c.file === file)) file = ownerFileName(`${owner}-${n++}`);
    entry = { owner, file };
    index.collections.push(entry);
  }
  entry.updated = new Date().toISOString();

  const result = await saveDataFile(entry.file, csvText, `Update ${owner}'s collection (${check.total} cards)`);
  await saveCollectionsIndex(index, isNew ? `Add collection owner ${owner}` : `Update ${owner}'s collection date`);
  return { ...result, ...check, owner: entry.owner, file: entry.file, isNew };
}

async function removeOwnerCollection(owner) {
  const index = await loadCollectionsIndex(true); // freshest copy so parallel uploads don't clobber each other
  const entry = index.collections.find(c => c.owner === owner);
  if (!entry) return;
  index.collections = index.collections.filter(c => c !== entry);
  await saveCollectionsIndex(index, `Remove collection owner ${owner}`);
  if (canPublish()) await githubDelete(entry.file, `Remove ${owner}'s collection`);
  await localFileOp('readwrite', s => s.put({ path: entry.file, text: '', deleted: true, published: canPublish(), savedAt: Date.now() }));
}

// Apply a completed trade to one owner's file
async function completeTradeForOwner(owner, giving, receiving) {
  const index = await loadCollectionsIndex(true); // freshest copy so parallel uploads don't clobber each other
  const entry = index.collections.find(c => c.owner === owner);
  if (!entry) throw new Error(`No collection found for ${owner}.`);
  const text = await readLatest(entry.file);
  if (text === null) throw new Error(`Could not read ${owner}'s collection file.`);
  const result = applyTradeToCsv(text, giving, receiving);
  const saved = await saveDataFile(entry.file, result.text,
    `Trade for ${owner}: -${result.removed} / +${result.added} cards`);
  return { ...result, ...saved };
}

// Drop local copies that were never published (browser-only changes)
async function discardLocalChanges() {
  const files = await listLocalFiles();
  await Promise.all(files.filter(f => !f.published).map(f => deleteLocalFile(f.path)));
  return files.filter(f => !f.published).length;
}

// Trade between two owners on the site: cards change owner, nothing is deleted or duplicated
async function transferBetweenOwners(ownerA, ownerB, aToB, bToA) {
  const index = await loadCollectionsIndex(true);
  const entryA = index.collections.find(c => c.owner === ownerA);
  const entryB = index.collections.find(c => c.owner === ownerB);
  if (!entryA || !entryB) throw new Error('Both owners need a collection on the site.');
  if (entryA.file === entryB.file) throw new Error('Pick two different owners.');
  let textA = await readLatest(entryA.file);
  let textB = await readLatest(entryB.file);
  if (textA === null || textB === null) throw new Error('Could not read both collection files.');

  const first = moveRowsBetweenCsv(textA, textB, aToB);
  const second = moveRowsBetweenCsv(first.toText, first.fromText, bToA);
  textB = second.fromText;
  textA = second.toText;

  const message = `Trade: ${ownerA} gave ${first.moved}, ${ownerB} gave ${second.moved} cards`;
  const savedA = await saveDataFile(entryA.file, textA, message);
  await saveDataFile(entryB.file, textB, message);
  return { movedAtoB: first.moved, movedBtoA: second.moved, missing: [...first.missing, ...second.missing], published: savedA.published };
}
