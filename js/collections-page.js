// Upload Collection page: upload CSVs per owner, list owners, account and admin tools
let pendingCsvText = '';

function setStatus(id, message, kind = '') {
  const el = document.getElementById(id);
  el.textContent = message;
  el.className = `collections-status ${kind}${id === 'account-status' ? ' center' : ''}`;
}let currentMember = null;
let memberList = [];

async function refreshAccount() {
  const chip = document.getElementById('publish-chip');
  const info = document.getElementById('account-info');
  try { currentMember = await getCurrentMember(); } catch (e) { currentMember = null; }
  if (!currentMember?.isMember) {
    chip.className = 'publish-chip warn';
    chip.textContent = '🔒 Sign in to upload';
    info.textContent = 'Not signed in.';
    return;
  }
  chip.className = 'publish-chip ok';
  chip.textContent = `🔑 Signed in as ${currentMember.email}${currentMember.isAdmin ? ' (admin)' : ''}`;
  info.textContent = currentMember.isAdmin
    ? `Signed in as ${currentMember.email}. You're an admin: you can upload, link or remove any collection.`
    : `Signed in as ${currentMember.email}. You can upload and trade from the collection linked to you.`;
  if (currentMember.isAdmin) {
    document.getElementById('admin-tools').hidden = false;
    try { memberList = await listMembers(); } catch (e) { memberList = []; }
    const repoHasCsvs = await fetch(`data/collections.json?t=${Date.now()}`, { cache: 'no-store' }).then(r => r.ok).catch(() => false);
    document.getElementById('import-repo').hidden = !repoHasCsvs;
  }
}



function expandSection(name) {
  document.getElementById(`${name}-toggle`).classList.add('expanded');
  document.getElementById(`${name}-content`).classList.remove('collapsed');
}

['owners', 'account'].forEach(name => {
  document.getElementById(`${name}-toggle`).addEventListener('click', function() {
    this.classList.toggle('expanded');
    document.getElementById(`${name}-content`).classList.toggle('collapsed');
  });
});

document.getElementById('publish-chip').addEventListener('click', () => {
  expandSection('account');
  document.getElementById('account-settings').scrollIntoView({ behavior: 'smooth' });
});

function ownerColor(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h}, 45%, 42%)`;
}

async function renderOwners() {
  const index = await loadCollectionsIndex();
  const list = document.getElementById('owner-list');
  document.getElementById('owner-options').innerHTML =
    index.collections.map(c => `<option value="${escapeAttr(c.owner)}">`).join('');
  document.getElementById('owner-count').textContent = index.collections.length;

  if (!index.collections.length) {
    list.innerHTML = '<div class="empty">No collections yet. Upload one above.</div>';
    return;
  }

  list.innerHTML = index.collections.map(entry => {
    const cards = collection.filter(c => c.sourceFile === entry.file);
    const total = cards.reduce((s, c) => s + c.quantity, 0);
    const value = cards.reduce((s, c) => s + getCardPrice(c) * c.quantity, 0);
    const updated = entry.updated ? `Updated ${new Date(entry.updated).toLocaleDateString()}` : '';
    const linked = memberList.find(m => m.user_id === entry.memberId);
    const linkUi = currentMember?.isAdmin
      ? `<label class="owner-link">Signs in as
          <select class="owner-member" data-owner="${escapeAttr(entry.owner)}">
            <option value="">Nobody</option>
            ${memberList.map(m => `<option value="${escapeAttr(m.user_id)}" ${m.user_id === entry.memberId ? 'selected' : ''}>${escapeHtml(m.email || m.display_name || m.user_id)}</option>`).join('')}
          </select></label>`
      : (linked ? `<div class="owner-link">Signs in as ${escapeHtml(linked.email || '')}</div>` : '');
    return `
    <div class="owner-card">
      <div class="owner-head">
        <div class="owner-avatar" style="background:${ownerColor(entry.owner)}">${escapeHtml(entry.owner.charAt(0).toUpperCase())}</div>
        <div>
          <div class="owner-name">${escapeHtml(entry.owner)}</div>
          <div class="owner-updated">${updated}</div>
        </div>
      </div>
      <div class="owner-value">${formatPrice(value, cards[0]?.currency || 'USD')}</div>
      <div class="owner-meta">${total.toLocaleString()} cards · ${new Set(cards.map(c => c.name)).size.toLocaleString()} unique</div>
      ${linkUi}
      <div class="owner-actions">
        <a class="primary" href="index.html?owner=${encodeURIComponent(entry.owner)}">View cards</a>
        <button type="button" class="owner-download" data-owner="${escapeAttr(entry.owner)}">Download CSV</button>
        ${currentMember?.isAdmin ? `<button type="button" class="owner-remove danger" data-owner="${escapeAttr(entry.owner)}" title="Remove this collection">🗑</button>` : ''}
      </div>
    </div>`;
  }).join('');

  list.querySelectorAll('.owner-download').forEach(btn => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        const csv = await ownerCsv(btn.dataset.owner);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
        a.download = `${btn.dataset.owner}-collection.csv`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      } catch (e) {
        showNotification(`❌ ${e.message}`);
      } finally {
        btn.disabled = false;
      }
    };
  });

  list.querySelectorAll('.owner-member').forEach(sel => {
    sel.onchange = async () => {
      sel.disabled = true;
      try {
        await linkCollectionToMember(sel.dataset.owner, sel.value);
        showNotification(sel.value ? `✓ Linked ${sel.dataset.owner}` : `Unlinked ${sel.dataset.owner}`);
      } catch (e) {
        showNotification(`❌ ${e.message}`);
      } finally {
        sel.disabled = false;
      }
    };
  });

  list.querySelectorAll('.owner-remove').forEach(btn => {
    btn.onclick = async () => {
      const owner = btn.dataset.owner;
      if (!confirm(`Remove ${owner}'s whole collection from the site?`)) return;
      btn.disabled = true;
      try {
        await removeOwnerCollection(owner);
        showNotification(`Removed ${owner}`);
        setTimeout(() => location.reload(), 800);
      } catch (e) {
        btn.disabled = false;
        showNotification(`❌ ${e.message}`);
      }
    };
  });
}

async function onCollectionLoaded() {
  await refreshAccount();
  renderOwners();
}

// === Upload form ===

async function selectCsvFile(file) {
  const preview = document.getElementById('upload-preview');
  const label = document.getElementById('upload-file-label');
  const drop = document.getElementById('upload-drop');
  pendingCsvText = '';
  setStatus('upload-status', '');
  if (!file) { preview.textContent = ''; label.textContent = 'Choose or drop your ManaBox CSV'; drop.classList.remove('has-file'); return; }
  label.textContent = file.name;
  drop.classList.add('has-file');
  const check = validateCollectionCsv(await file.text());
  if (!check.ok) {
    preview.textContent = `❌ ${check.error}`;
    return;
  }
  pendingCsvText = await file.text();
  preview.textContent = `✓ ${check.total.toLocaleString()} cards (${check.unique.toLocaleString()} unique) ready to upload.`;
}

document.getElementById('upload-file').addEventListener('change', e => selectCsvFile(e.target.files[0]));

const dropZone = document.getElementById('upload-drop');
['dragenter', 'dragover'].forEach(evt => dropZone.addEventListener(evt, e => { e.preventDefault(); dropZone.classList.add('dragover'); }));
['dragleave', 'drop'].forEach(evt => dropZone.addEventListener(evt, () => dropZone.classList.remove('dragover')));
dropZone.addEventListener('drop', e => {
  e.preventDefault();
  const file = e.dataTransfer.files[0];
  if (file) selectCsvFile(file);
});

document.getElementById('upload-form').addEventListener('submit', async e => {
  e.preventDefault();
  const owner = document.getElementById('upload-owner').value.trim();
  if (!owner) { setStatus('upload-status', 'Enter an owner name first.', 'error'); return; }
  if (!pendingCsvText) { setStatus('upload-status', 'Pick a valid CSV file first.', 'error'); return; }
  const btn = document.getElementById('upload-submit');
  btn.disabled = true;
  setStatus('upload-status', 'Uploading...');
  try {
    const result = await uploadOwnerCollection(owner, pendingCsvText,
      (done, total) => setStatus('upload-status', `Uploading... ${Math.round(done / total * 100)}%`));
    setStatus('upload-status', `✓ Saved ${result.total} cards for ${result.owner}.`, 'ok');
    setTimeout(() => location.reload(), 1500);
  } catch (err) {
    console.error(err);
    setStatus('upload-status', `❌ ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
});

// === Account and admin tools ===

document.getElementById('account-signout-btn').addEventListener('click', signOut);

document.getElementById('import-repo').addEventListener('click', async () => {
  const btn = document.getElementById('import-repo');
  if (!confirm('Copy the collection CSVs that are still in the repo into the database? This replaces those owners\' cards in the database.')) return;
  btn.disabled = true;
  try {
    const results = await importRepoCollections(msg => setStatus('account-status', msg));
    setStatus('account-status', results.map(r => r.error
      ? `❌ ${r.owner}: ${r.error}`
      : `✓ ${r.owner}: ${r.rows.toLocaleString()} rows (${r.total.toLocaleString()} cards)`).join(' · '), 'ok');
    setTimeout(() => location.reload(), 4000);
  } catch (e) {
    setStatus('account-status', `❌ ${e.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
});
