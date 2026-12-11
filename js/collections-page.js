// Upload Collection page: upload CSVs per owner, list owners, GitHub token settings
let pendingCsvText = '';

function setStatus(id, message, kind = '') {
  const el = document.getElementById(id);
  el.textContent = message;
  el.className = `collections-status ${kind}${id === 'gh-status' ? ' center' : ''}`;
}

function refreshPublishWarning() {
  const chip = document.getElementById('publish-chip');
  const ok = canPublish();
  chip.className = `publish-chip ${ok ? 'ok' : 'warn'}`;
  chip.textContent = ok
    ? `🔑 Saving to GitHub (${getGithubSettings().repo})`
    : '⚠️ No token: uploads stay in this browser. Add token';
  if (!ok) expandSection('github');
}

function expandSection(name) {
  document.getElementById(`${name}-toggle`).classList.add('expanded');
  document.getElementById(`${name}-content`).classList.remove('collapsed');
}

['owners', 'github'].forEach(name => {
  document.getElementById(`${name}-toggle`).addEventListener('click', function() {
    this.classList.toggle('expanded');
    document.getElementById(`${name}-content`).classList.toggle('collapsed');
  });
});

document.getElementById('publish-chip').addEventListener('click', () => {
  expandSection('github');
  document.getElementById('github-settings').scrollIntoView({ behavior: 'smooth' });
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
    const updated = entry.updated ? `Updated ${new Date(entry.updated).toLocaleDateString()}` : 'Original collection';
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
      <div class="owner-actions">
        <a class="primary" href="index.html?owner=${encodeURIComponent(entry.owner)}">View cards</a>
        <a href="${escapeAttr(entry.file)}" download>Download CSV</a>
        <button type="button" class="owner-remove danger" data-owner="${escapeAttr(entry.owner)}" title="Remove this collection">🗑</button>
      </div>
    </div>`;
  }).join('');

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

function onCollectionLoaded() {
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
  setStatus('upload-status', canPublish() ? 'Committing to GitHub...' : 'Saving in this browser...');
  try {
    const result = await uploadOwnerCollection(owner, pendingCsvText);
    setStatus('upload-status', result.published
      ? `✓ Saved ${result.total} cards for ${result.owner}. The live site updates after GitHub Pages redeploys (about a minute).`
      : `✓ Saved ${result.total} cards for ${result.owner} in this browser only.`, 'ok');
    setTimeout(() => location.reload(), 1500);
  } catch (err) {
    console.error(err);
    setStatus('upload-status', `❌ ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
});

// === GitHub settings ===

function fillGithubForm() {
  const s = getGithubSettings();
  document.getElementById('gh-repo').value = s.repo;
  document.getElementById('gh-branch').value = s.branch;
  document.getElementById('gh-token').value = s.token;
  refreshPublishWarning();
}

document.getElementById('github-form').addEventListener('submit', e => {
  e.preventDefault();
  saveGithubSettings({
    repo: document.getElementById('gh-repo').value.trim(),
    branch: document.getElementById('gh-branch').value.trim() || 'main',
    token: document.getElementById('gh-token').value.trim()
  });
  fillGithubForm();
  setStatus('gh-status', '✓ Saved in this browser.', 'ok');
});

document.getElementById('gh-test').addEventListener('click', async () => {
  if (!canPublish()) { setStatus('gh-status', 'Enter a repository and token, then Save.', 'error'); return; }
  setStatus('gh-status', 'Checking...');
  try {
    const sha = await githubGetSha(COLLECTIONS_INDEX) || await githubGetSha('index.html');
    setStatus('gh-status', sha ? '✓ Connected. The token can read this repository.' : '❌ Repository found but files are missing on that branch.', sha ? 'ok' : 'error');
  } catch (e) {
    setStatus('gh-status', `❌ ${e.message}`, 'error');
  }
});

document.getElementById('gh-forget').addEventListener('click', () => {
  const s = getGithubSettings();
  saveGithubSettings({ ...s, token: '' });
  fillGithubForm();
  setStatus('gh-status', 'Token removed from this browser.', 'ok');
});

fillGithubForm();
