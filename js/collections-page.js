// Upload Collection page: upload CSVs per owner, list owners, GitHub token settings
let pendingCsvText = '';

function setStatus(id, message, kind = '') {
  const el = document.getElementById(id);
  el.textContent = message;
  el.className = `collections-status ${kind}`;
}

function refreshPublishWarning() {
  document.getElementById('publish-warning').classList.toggle('hidden', canPublish());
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
    const updated = entry.updated ? new Date(entry.updated).toLocaleDateString() : '—';
    return `
    <div class="owner-row">
      <div class="owner-name">👤 ${escapeHtml(entry.owner)}</div>
      <div class="owner-meta">${total} cards · ${formatPrice(value, cards[0]?.currency || 'USD')} · updated ${updated}</div>
      <div class="owner-actions">
        <a class="trade-back-btn" href="index.html?owner=${encodeURIComponent(entry.owner)}">View</a>
        <a class="trade-back-btn" href="${escapeAttr(entry.file)}" download>Download CSV</a>
        <button type="button" class="trade-back-btn owner-remove" data-owner="${escapeAttr(entry.owner)}">Remove</button>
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

document.getElementById('upload-file').addEventListener('change', async e => {
  const file = e.target.files[0];
  const preview = document.getElementById('upload-preview');
  pendingCsvText = '';
  if (!file) { preview.textContent = ''; return; }
  const text = await file.text();
  const check = validateCollectionCsv(text);
  if (!check.ok) {
    preview.textContent = `❌ ${check.error}`;
    return;
  }
  pendingCsvText = text;
  preview.textContent = `✓ ${check.total} cards (${check.unique} unique) ready to upload.`;
});

document.getElementById('upload-form').addEventListener('submit', async e => {
  e.preventDefault();
  const owner = document.getElementById('upload-owner').value.trim();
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
