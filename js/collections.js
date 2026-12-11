// Collection storage: multiple owners, CSV uploads and trades, saved in Supabase behind sign-in.
// No DOM access at load time so any page (and the test runner) can include it.

// The publishable key is public by design: the database's row-level security decides who sees what.
const SUPABASE_URL = 'https://wxtjjjztijkmhkgvijoy.supabase.co';
const SUPABASE_KEY = 'sb_publishable_qBcPL7wrcejVXoUcQZ84kg_rwfmMr1m';
const TRADE_BINDER_NAME = 'Trades';
const UPLOAD_CHUNK_ROWS = 2000;
const CARD_PAGE_ROWS = 1000;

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

// === SUPABASE ===

let supabaseClient = null;
function getSupabase() {
  if (!supabaseClient) {
    if (typeof supabase === 'undefined' || !supabase.createClient) throw new Error('Could not load the sign-in library. Check your connection and reload.');
    supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'implicit' }
    });
  }
  return supabaseClient;
}

function dbCheck({ data, error }) {
  if (error) throw new Error(error.message || 'The database refused the request.');
  return data;
}

// Card rows as stored in the database, keyed like the ManaBox CSV columns
const DB_COLUMNS = {
  binder_name: 'Binder Name', binder_type: 'Binder Type', name: 'Name', set_code: 'Set code', set_name: 'Set name',
  collector_number: 'Collector number', foil: 'Foil', rarity: 'Rarity', quantity: 'Quantity', manabox_id: 'ManaBox ID',
  scryfall_id: 'Scryfall ID', purchase_price: 'Purchase price', misprint: 'Misprint', altered: 'Altered',
  condition: 'Condition', language: 'Language', purchase_price_currency: 'Purchase price currency', added: 'Added'
};
const DB_FIELD_FOR_CSV = {
  binder_name: 'binderName', binder_type: 'binderType', name: 'name', set_code: 'setCode', set_name: 'setName',
  collector_number: 'collectorNumber', foil: 'foil', rarity: 'rarity', quantity: 'quantity', manabox_id: 'manaboxId',
  scryfall_id: 'scryfallId', purchase_price: 'price', misprint: 'misprint', altered: 'altered', condition: 'condition',
  language: 'language', purchase_price_currency: 'currency', added: 'added'
};

// CSV text -> rows for the database, keeping every ManaBox column as written
function csvToDbRows(text) {
  const rows = parseCsvRows(text || '');
  if (!rows.length) return [];
  const col = mapCsvColumns(rows[0]);
  return rows.slice(1).map(parts => {
    const row = {};
    for (const [dbKey, csvKey] of Object.entries(DB_FIELD_FOR_CSV)) {
      row[dbKey] = col[csvKey] >= 0 ? (parts[col[csvKey]] || '').trim() : '';
    }
    row.quantity = parseInt(row.quantity) || 1;
    row.foil = row.foil || 'normal';
    return row;
  }).filter(r => r.name && r.scryfall_id);
}

// Database rows -> ManaBox-style CSV, for downloads
function dbRowsToCsv(rows) {
  const keys = Object.keys(DB_COLUMNS);
  return [csvLine(keys.map(k => DB_COLUMNS[k])), ...rows.map(r => csvLine(keys.map(k => r[k])))].join('\n') + '\n';
}

// Database row -> the card object every page uses
function dbRowToCard(row, owner) {
  const card = {
    id: row.id,
    owner: owner || '',
    name: row.name,
    setCode: row.set_code,
    setName: row.set_name,
    binderName: row.binder_name,
    binderType: row.binder_type,
    collectorNumber: row.collector_number,
    foil: row.foil || 'normal',
    rarity: row.rarity || 'common',
    quantity: row.quantity || 1,
    scryfallId: row.scryfall_id,
    price: parseFloat(row.purchase_price) || 0,
    condition: row.condition,
    language: row.language,
    currency: row.purchase_price_currency || 'USD',
    sourceFile: `collection:${row.collection_id}`,
    uid: `card:${row.id}`
  };
  card.rowKey = rowKey(card);
  return card;
}

// === SIGN-IN ===

let memberPromise = null;

// { user, email, isAdmin, isMember } for the signed-in person, or null when signed out
function getCurrentMember(fresh = false) {
  if (!memberPromise || fresh) {
    memberPromise = (async () => {
      const sb = getSupabase();
      const { data: { session } } = await sb.auth.getSession();
      if (!session) return null;
      const { data, error } = await sb.from('members').select('user_id, email, display_name, is_admin').eq('user_id', session.user.id).maybeSingle();
      if (error) throw new Error(`Couldn't check your invite: ${error.message}`);
      return { user: session.user, email: session.user.email, isAdmin: !!data?.is_admin, isMember: !!data };
    })().catch(e => { memberPromise = null; throw e; });
  }
  return memberPromise;
}

async function sendSignInLink(email) {
  const redirect = location.href.split('#')[0];
  dbCheck(await getSupabase().auth.signInWithOtp({ email: email.trim(), options: { shouldCreateUser: false, emailRedirectTo: redirect } }));
}

async function signOut() {
  await getSupabase().auth.signOut();
  memberPromise = null;
  location.reload();
}

// Returns the member, or shows the sign-in screen and returns null
async function requireMember() {
  let me = null;
  try { me = await getCurrentMember(); }
  catch (e) { console.error(e); showSignInGate(e.message); return null; }
  if (!me || !me.isMember) { showSignInGate(me ? 'not-invited' : ''); return null; }
  addAccountMenu(me);
  return me;
}

function showSignInGate(reason = '') {
  if (typeof document === 'undefined' || document.getElementById('signin-gate')) return;
  if (document.body?.dataset.publicPage !== undefined) return;
  const gate = document.createElement('div');
  gate.id = 'signin-gate';
  gate.className = 'signin-gate';
  const notInvited = reason === 'not-invited';
  gate.innerHTML = `
    <form class="signin-box" id="signin-form">
      <h2>🔒 Sign in to see the collection</h2>
      ${notInvited
        ? `<p>This email hasn't been invited yet. Ask the site owner to invite you, then sign in again.</p>
           <button type="button" class="upload-go" id="signin-out">Sign out</button>`
        : `<p>Enter the email you were invited with. We'll send you a link that signs you in on this browser.</p>
           <input type="email" id="signin-email" placeholder="you@example.com" autocomplete="email" required>
           <button type="submit" class="upload-go" id="signin-send">Email me a sign-in link</button>`}
      <div class="collections-status" id="signin-status">${reason && !notInvited ? `❌ ${escapeGateText(reason)}` : ''}</div>
    </form>`;
  document.body.appendChild(gate);
  gate.querySelector('#signin-out')?.addEventListener('click', signOut);
  gate.querySelector('#signin-form').addEventListener('submit', async e => {
    e.preventDefault();
    const status = gate.querySelector('#signin-status');
    const btn = gate.querySelector('#signin-send');
    if (!btn) return;
    btn.disabled = true;
    status.className = 'collections-status';
    status.textContent = 'Sending...';
    try {
      await sendSignInLink(gate.querySelector('#signin-email').value);
      status.className = 'collections-status ok';
      status.textContent = '✓ Check your email and open the link on this device.';
    } catch (err) {
      status.className = 'collections-status error';
      status.textContent = /signups? not allowed|not found|otp_disabled/i.test(err.message)
        ? "❌ That email hasn't been invited. Ask the site owner for an invite."
        : `❌ ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  });
}

function escapeGateText(text) {
  return String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// "Signed in as ... / Sign out" at the bottom of the ☰ menu
function addAccountMenu(me) {
  if (typeof document === 'undefined') return;
  const menu = document.getElementById('menu-dropdown');
  if (!menu || document.getElementById('account-menu')) return;
  const section = document.createElement('div');
  section.className = 'menu-section';
  section.id = 'account-menu';
  section.innerHTML = `<div class="menu-section-title">Account</div>
    <div class="menu-item account-email">${escapeGateText(me.email || '')}${me.isAdmin ? ' (admin)' : ''}</div>
    <button type="button" class="menu-item" id="account-signout">🚪 Sign out</button>`;
  menu.appendChild(section);
  section.querySelector('#account-signout').addEventListener('click', signOut);
}

// The old GitHub-based version kept copies of files in this browser; they are no longer used
if (typeof indexedDB !== 'undefined') { try { indexedDB.deleteDatabase('mtg-collections'); } catch (e) { /* ignore */ } }

// === READING ===

// { collections: [{ id, owner, file, updated, memberId }] } for every owner the member can see
async function loadCollectionsIndex() {
  if (!(await getCurrentMember())?.isMember) return { collections: [] };
  const rows = dbCheck(await getSupabase().from('collections').select('id, owner, member_id, updated_at').order('owner'));
  return { collections: rows.map(r => ({ id: r.id, owner: r.owner, file: `collection:${r.id}`, updated: r.updated_at, memberId: r.member_id })) };
}

async function fetchCardRows(filter = q => q) {
  const sb = getSupabase();
  const columns = `id, collection_id, ${Object.keys(DB_COLUMNS).join(', ')}`;
  const { count, error } = await filter(sb.from('cards').select('id', { count: 'exact', head: true }));
  if (error) throw new Error(error.message);
  const pages = [];
  for (let from = 0; from < (count || 0); from += CARD_PAGE_ROWS) {
    pages.push(filter(sb.from('cards').select(columns)).order('id').range(from, from + CARD_PAGE_ROWS - 1).then(dbCheck));
  }
  return (await Promise.all(pages)).flat();
}

// Every card the signed-in member can see; shows the sign-in screen and returns [] when signed out
async function loadAllCollectionCards() {
  if (!(await requireMember())) return [];
  const index = await loadCollectionsIndex();
  const owners = new Map(index.collections.map(c => [c.id, c.owner]));
  const rows = await fetchCardRows();
  return rows.map(r => dbRowToCard(r, owners.get(r.collection_id))).filter(c => c.name && c.scryfallId);
}

function getCollectionOwners(cards) {
  return [...new Set(cards.map(c => c.owner).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

async function findCollection(owner) {
  const index = await loadCollectionsIndex();
  return index.collections.find(c => c.owner === owner) || index.collections.find(c => c.owner.toLowerCase() === owner.toLowerCase());
}

async function ownerCsv(owner) {
  const entry = await findCollection(owner);
  if (!entry) throw new Error(`No collection found for ${owner}.`);
  return dbRowsToCsv(await fetchCardRows(q => q.eq('collection_id', entry.id)));
}

// === WRITING ===

// Upload (or replace) one owner's collection from a ManaBox CSV
async function uploadOwnerCollection(owner, csvText, onProgress) {
  owner = owner.trim();
  if (!owner) throw new Error('Enter an owner name.');
  const check = validateCollectionCsv(csvText);
  if (!check.ok) throw new Error(check.error);
  const me = await getCurrentMember();
  if (!me?.isMember) throw new Error('Sign in first.');
  const isNew = !(await findCollection(owner));
  const rows = csvToDbRows(csvText);
  const sb = getSupabase();
  for (let i = 0; i < rows.length || i === 0; i += UPLOAD_CHUNK_ROWS) {
    dbCheck(await sb.rpc('upload_collection_chunk', { p_owner: owner, p_rows: rows.slice(i, i + UPLOAD_CHUNK_ROWS), p_replace: i === 0 }));
    if (onProgress) onProgress(Math.min(i + UPLOAD_CHUNK_ROWS, rows.length), rows.length);
  }
  const entry = await findCollection(owner);
  return { published: true, ...check, owner: entry?.owner || owner, file: entry?.file, isNew };
}

// Admin only: delete an owner and all their cards
async function removeOwnerCollection(owner) {
  const entry = await findCollection(owner);
  if (!entry) return;
  const deleted = dbCheck(await getSupabase().from('collections').delete().eq('id', entry.id).select('id'));
  if (!deleted.length) throw new Error('Only an admin can remove a collection.');
}

// Admin only: link an owner's collection to a member's sign-in (or unlink with null)
async function linkCollectionToMember(owner, userId) {
  const entry = await findCollection(owner);
  if (!entry) throw new Error(`No collection found for ${owner}.`);
  const updated = dbCheck(await getSupabase().from('collections').update({ member_id: userId || null }).eq('id', entry.id).select('id'));
  if (!updated.length) throw new Error('Only an admin can link collections.');
}

async function listMembers() {
  return dbCheck(await getSupabase().from('members').select('user_id, email, display_name, is_admin').order('email'));
}

// Turn [{ rowKey, qty }] into specific database rows of one collection: [{ card_id, qty }] plus what wasn't found
async function allocateRows(collectionId, items) {
  if (!items.length) return { picks: [], missing: [] };
  const ids = [...new Set(items.map(i => i.rowKey.split('|')[0]))];
  const rows = [];
  for (let i = 0; i < ids.length; i += 100) {
    rows.push(...dbCheck(await getSupabase().from('cards')
      .select('id, scryfall_id, foil, binder_name, condition, language, quantity')
      .eq('collection_id', collectionId).in('scryfall_id', ids.slice(i, i + 100)).order('id')));
  }
  const left = new Map(rows.map(r => [r.id, r.quantity]));
  const picks = [], missing = [];
  for (const item of items) {
    let need = item.qty;
    for (const r of rows) {
      if (need <= 0) break;
      const key = rowKey({ scryfallId: r.scryfall_id, foil: r.foil, binderName: r.binder_name, condition: r.condition, language: r.language });
      if (key !== item.rowKey || !left.get(r.id)) continue;
      const take = Math.min(need, left.get(r.id));
      left.set(r.id, left.get(r.id) - take);
      need -= take;
      picks.push({ card_id: r.id, qty: take });
    }
    if (need > 0) missing.push({ rowKey: item.rowKey, qty: need });
  }
  return { picks, missing };
}

const pickedQty = picks => picks.reduce((s, p) => s + p.qty, 0);

// Trade with someone outside the site: remove given cards, add received ones to the "Trades" binder
// giving:    [{ rowKey, qty }]
// receiving: [{ name, setCode, setName, collectorNumber, foil (bool|string), rarity, qty, scryfallId, price, currency }]
async function completeTradeForOwner(owner, giving, receiving, now = new Date()) {
  const entry = await findCollection(owner);
  if (!entry) throw new Error(`No collection found for ${owner}.`);
  const { picks, missing } = await allocateRows(entry.id, giving);
  const adds = receiving.map(r => ({
    collection_id: entry.id, binder_name: TRADE_BINDER_NAME, binder_type: 'binder', name: r.name,
    set_code: (r.setCode || '').toUpperCase(), set_name: r.setName || '', collector_number: r.collectorNumber || '',
    foil: r.foil === true ? 'foil' : (r.foil || 'normal'), rarity: r.rarity || 'common', quantity: r.qty,
    scryfall_id: r.scryfallId, purchase_price: (r.price || 0).toFixed(2), misprint: 'false', altered: 'false',
    condition: 'near_mint', language: 'en', purchase_price_currency: r.currency || 'USD', added: now.toISOString()
  }));
  dbCheck(await getSupabase().rpc('complete_trade', { p_moves: [], p_removes: picks, p_adds: adds }));
  return { removed: pickedQty(picks), added: receiving.reduce((s, r) => s + r.qty, 0), missing, published: true };
}

// Trade between two owners on the site: cards change owner, nothing is deleted or duplicated
async function transferBetweenOwners(ownerA, ownerB, aToB, bToA) {
  const entryA = await findCollection(ownerA);
  const entryB = await findCollection(ownerB);
  if (!entryA || !entryB) throw new Error('Both owners need a collection on the site.');
  if (entryA.id === entryB.id) throw new Error('Pick two different owners.');
  const me = await getCurrentMember();
  if (!me?.isAdmin) {
    const blocked = [[entryA, aToB], [entryB, bToA]].find(([e, items]) => items.length && e.memberId !== me?.user.id);
    if (blocked) throw new Error(`Only ${blocked[0].owner} (or an admin) can give away cards from ${blocked[0].owner}'s collection. Each of you completes the side you give.`);
  }
  const first = await allocateRows(entryA.id, aToB);
  const second = await allocateRows(entryB.id, bToA);
  const moves = [
    ...first.picks.map(p => ({ ...p, to_collection: entryB.id })),
    ...second.picks.map(p => ({ ...p, to_collection: entryA.id }))
  ];
  dbCheck(await getSupabase().rpc('complete_trade', { p_moves: moves, p_removes: [], p_adds: [] }));
  return { movedAtoB: pickedQty(first.picks), movedBtoA: pickedQty(second.picks), missing: [...first.missing, ...second.missing], published: true };
}

// Admin only, one time: copy the CSVs still in the repo into the database
async function importRepoCollections(onProgress) {
  const res = await fetch(`data/collections.json?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error('No data/collections.json on the site to import from.');
  const index = await res.json();
  const results = [];
  for (const entry of index.collections || []) {
    const fileRes = await fetch(`${entry.file}?t=${Date.now()}`, { cache: 'no-store' });
    if (!fileRes.ok) { results.push({ owner: entry.owner, error: `Could not read ${entry.file}` }); continue; }
    if (onProgress) onProgress(`Importing ${entry.owner}...`);
    const result = await uploadOwnerCollection(entry.owner, await fileRes.text());
    results.push({ owner: entry.owner, rows: result.rows, total: result.total });
  }
  return results;
}
