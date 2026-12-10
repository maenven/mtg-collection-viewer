// Trade Calculator
let selectedCards = new Map(); // card.uid -> card
let giveQty = new Map(); // card.uid -> how many copies are traded away
let receivePicks = new Map(); // card.uid -> card picked from another owner's collection
let receivingCards = []; // { name, set, foil, price, scryfallId, imageUrl, versions }
let imageObserver;
const CARDS_PER_PAGE = 30;
let displayedCards = 0;

function setupImageObserver() {
  imageObserver = new IntersectionObserver((entries) => {
    entries.forEach(async entry => {
      if (!entry.isIntersecting) return;
      const wrapper = entry.target;
      const img = wrapper.querySelector('.card-image');
      const scryfallId = wrapper.closest('.card').dataset.scryfallId;
      if (img.src) return;
      imageObserver.unobserve(wrapper);
      const url = await fetchCardImage(scryfallId);
      if (url) img.src = url;
    });
  }, { rootMargin: '400px' });
}

function getScryPrice(card) {
  if (!card.scryfallPrices) return card.price || 0;
  const p = card.scryfallPrices;
  if (card.foil === 'etched' && p.usd_etched) return parseFloat(p.usd_etched) || 0;
  if (card.foil === 'foil' && p.usd_foil) return parseFloat(p.usd_foil) || 0;
  return parseFloat(p.usd) || 0;
}

function getGiveQty(uid) {
  const card = selectedCards.get(uid);
  return Math.min(giveQty.get(uid) ?? card?.quantity ?? 1, card?.quantity ?? 1);
}

function updateSelectionInfo() {
  let total = 0;
  selectedCards.forEach((card, uid) => { total += getScryPrice(card) * getGiveQty(uid); });
  document.getElementById('selected-count').textContent = selectedCards.size;
  document.getElementById('selected-value').textContent = `$${total.toFixed(2)}`;
}

function renderCollection(append = false) {
  const container = document.getElementById('collection');
  const loadMoreBtn = document.getElementById('load-more');
  
  if (!append) {
    displayedCards = 0;
    container.innerHTML = '';
  }
  
  const cardsToShow = filteredCollection.slice(displayedCards, displayedCards + CARDS_PER_PAGE);
  const html = cardsToShow.map(card => {
    const isSelected = selectedCards.has(card.uid);
    const price = getScryPrice(card);
    return `
    <div class="card ${card.foil !== 'normal' ? card.foil : ''} ${isSelected ? 'selected' : ''}" 
         data-scryfall-id="${card.scryfallId}" data-uid="${escapeAttr(card.uid)}" data-selectable="true">
      <div class="card-image-wrapper">
        <div class="card-image-inner">
          <img alt="${card.name}" class="card-image">
          <img src="images/back.png" alt="Card back" class="card-back">
        </div>
        <div class="select-overlay">${isSelected ? '✓' : '+'}</div>
      </div>
      <div class="card-header">
        <div class="card-name">${card.name}</div>
        <div class="card-value" title="Price per copy">$${price.toFixed(2)}</div>
      </div>
      <div class="card-set">${card.setName}</div>
      <div class="card-details">
        <span class="badge rarity-${card.rarity}">${card.rarity}</span>
        ${card.foil !== 'normal' ? `<span class="badge foil-${card.foil}">${card.foil}</span>` : ''}
        ${card.quantity > 1 ? `<span class="badge qty-badge">x${card.quantity}</span>` : ''}
        ${hasMultipleOwners() ? `<span class="badge owner-badge">👤 ${escapeHtml(card.owner)}</span>` : ''}
      </div>
    </div>`;
  }).join('');
  
  if (append) {
    container.insertAdjacentHTML('beforeend', html);
  } else {
    container.innerHTML = html;
  }
  
  displayedCards += cardsToShow.length;
  loadMoreBtn.style.display = displayedCards < filteredCollection.length ? 'block' : 'none';
  
  // Observe images
  container.querySelectorAll('.card:not([data-observed])').forEach(card => {
    card.dataset.observed = '1';
    const wrapper = card.querySelector('.card-image-wrapper');
    if (wrapper) imageObserver.observe(wrapper);
  });
  
  // Click to select
  container.querySelectorAll('.card[data-selectable]').forEach(card => {
    card.onclick = (e) => {
      e.preventDefault();
      const id = card.dataset.uid;
      const cardData = collection.find(c => c.uid === id);
      if (selectedCards.has(id)) {
        selectedCards.delete(id);
        giveQty.delete(id);
        card.classList.remove('selected');
        card.querySelector('.select-overlay').textContent = '+';
      } else {
        selectedCards.set(id, cardData);
        card.classList.add('selected');
        card.querySelector('.select-overlay').textContent = '✓';
      }
      updateSelectionInfo();
    };
  });
}

function goToStep(step) {
  document.querySelectorAll('.trade-step').forEach(s => s.classList.add('hidden'));
  document.getElementById(`step${step}`).classList.remove('hidden');
  document.querySelectorAll('.trade-steps .step').forEach(s => {
    s.classList.toggle('active', parseInt(s.dataset.step) === step);
    s.classList.toggle('completed', parseInt(s.dataset.step) < step);
  });
}

async function parseReceiveList(text) {
  const lines = text.trim().split('\n').filter(l => l.trim() && !l.startsWith('//'));
  const cards = [];
  
  for (const line of lines) {
    let qty = 1, name = line.trim(), set = null, foil = false;
    
    // Parse quantity
    const qtyMatch = name.match(/^(\d+)x?\s+/);
    if (qtyMatch) { qty = parseInt(qtyMatch[1]); name = name.slice(qtyMatch[0].length); }
    
    // Parse foil marker
    if (name.includes('*F')) { foil = true; name = name.replace('*F', '').trim(); }
    
    // Parse set code [XXX]
    const setMatch = name.match(/\[([A-Z0-9]+)\]/i);
    if (setMatch) { set = setMatch[1].toLowerCase(); name = name.replace(setMatch[0], '').trim(); }
    
    cards.push({ qty, name, set, foil });
  }
  
  return cards;
}

async function fetchCardVersions(name) {
  try {
    const response = await fetch(`https://api.scryfall.com/cards/search?q=!"${encodeURIComponent(name)}"+game:paper&unique=prints`);
    if (!response.ok) return [];
    const data = await response.json();
    return data.data.map(c => ({
      scryfallId: c.id,
      name: c.name,
      set: c.set,
      setName: c.set_name,
      imageUrl: c.image_uris?.normal || c.card_faces?.[0]?.image_uris?.normal,
      imageSmall: c.image_uris?.small || c.card_faces?.[0]?.image_uris?.small,
      prices: c.prices,
      rarity: c.rarity,
      collectorNumber: c.collector_number
    }));
  } catch (e) { return []; }
}

async function resolveReceivingCards(parsed) {
  const results = [];
  document.getElementById('receiving-cards').innerHTML = '<div class="loading">Loading card data...</div>';
  
  for (const item of parsed) {
    await new Promise(r => setTimeout(r, 100)); // Rate limit
    const versions = await fetchCardVersions(item.name);
    if (versions.length === 0) {
      results.push({ ...item, error: true, price: 0 });
      continue;
    }
    
    // Find best match
    let match = versions[0];
    if (item.set) {
      const setMatch = versions.find(v => v.set === item.set);
      if (setMatch) match = setMatch;
    }
    
    // Get price
    const prices = match.prices;
    let price = 0;
    if (item.foil && prices.usd_foil) price = parseFloat(prices.usd_foil);
    else if (prices.usd) price = parseFloat(prices.usd);
    else if (prices.usd_foil) price = parseFloat(prices.usd_foil);
    
    // If no set specified, find cheapest
    if (!item.set) {
      let cheapest = price;
      for (const v of versions) {
        const vp = item.foil ? parseFloat(v.prices.usd_foil) : parseFloat(v.prices.usd);
        if (vp && vp < cheapest) { cheapest = vp; match = v; price = vp; }
      }
    }
    
    results.push({
      ...item,
      scryfallId: match.scryfallId,
      setName: match.setName,
      set: match.set,
      rarity: match.rarity,
      collectorNumber: match.collectorNumber,
      imageUrl: match.imageUrl,
      price: price || 0,
      versions
    });
  }
  
  return results;
}

function renderComparison() {
  // Giving side
  let givingTotal = 0;
  const givingHtml = [...selectedCards.entries()].map(([uid, card]) => {
    const qty = getGiveQty(uid);
    const price = getScryPrice(card) * qty;
    givingTotal += price;
    return `
    <div class="trade-card" data-scryfall-id="${card.scryfallId}">
      <button class="remove-card" data-side="giving" data-id="${escapeAttr(uid)}">×</button>
      <img src="https://cards.scryfall.io/small/front/${card.scryfallId[0]}/${card.scryfallId[1]}/${card.scryfallId}.jpg" 
           onerror="this.src='images/back.png'">
      <div class="trade-card-info">
        <div class="trade-card-name">${qty > 1 ? qty + 'x ' : ''}${card.name}</div>
        <div class="trade-card-set">${card.setName} ${card.foil !== 'normal' ? `(${card.foil})` : ''}</div>
        ${hasMultipleOwners() ? `<div class="trade-card-owner">👤 ${escapeHtml(card.owner)}</div>` : ''}
        <div class="trade-card-price">$${price.toFixed(2)}</div>
        ${card.quantity > 1 ? `<input type="number" class="trade-qty" data-id="${escapeAttr(uid)}" min="1" max="${card.quantity}" value="${qty}" title="Copies to trade (you own ${card.quantity})">` : ''}
      </div>
    </div>`;
  }).join('');
  
  document.getElementById('giving-cards').innerHTML = givingHtml || '<div class="empty">No cards selected</div>';
  document.getElementById('giving-total').textContent = `$${givingTotal.toFixed(2)}`;
  
  // Receiving side
  let receivingTotal = 0;
  const receivingHtml = receivingCards.map((card, idx) => {
    const totalPrice = card.price * card.qty;
    receivingTotal += totalPrice;
    const hasVersions = card.versions && card.versions.length > 1;
    return `
    <div class="trade-card ${card.error ? 'error' : ''}">
      <button class="remove-card" data-side="receiving" data-idx="${idx}">×</button>
      <img src="${card.imageUrl || 'images/back.png'}" onerror="this.src='images/back.png'">
      <div class="trade-card-info">
        <div class="trade-card-name">${card.qty > 1 ? card.qty + 'x ' : ''}${card.name}</div>
        <div class="trade-card-set">${card.error ? 'Not found' : card.setName} ${card.foil ? `(${card.finish || 'foil'})` : ''}</div>
        ${card.fromOwner ? `<div class="trade-card-owner">👤 ${escapeHtml(card.fromOwner)}</div>` : ''}
        ${card.maxQty > 1 ? `<input type="number" class="trade-qty-recv trade-qty" data-idx="${idx}" min="1" max="${card.maxQty}" value="${card.qty}" title="Copies you get (they own ${card.maxQty})">` : ''}
        <div class="trade-card-price">${card.error ? '?' : '$' + totalPrice.toFixed(2)}</div>
        ${hasVersions ? `<button class="change-version-btn" data-idx="${idx}">Change Version</button>` : ''}
      </div>
    </div>`;
  }).join('');
  
  document.getElementById('receiving-cards').innerHTML = receivingHtml || '<div class="empty">No cards entered</div>';
  document.getElementById('receiving-total').textContent = `$${receivingTotal.toFixed(2)}`;
  
  // Balance
  const diff = receivingTotal - givingTotal;
  const balanceEl = document.getElementById('balance-value');
  const indicatorEl = document.getElementById('balance-indicator');
  balanceEl.textContent = `${diff >= 0 ? '+' : ''}$${diff.toFixed(2)}`;
  indicatorEl.className = 'balance-indicator ' + (diff > 0 ? 'positive' : diff < 0 ? 'negative' : 'even');
  
  // Remove handlers
  document.querySelectorAll('.remove-card').forEach(btn => {
    btn.onclick = () => {
      if (btn.dataset.side === 'giving') {
        selectedCards.delete(btn.dataset.id);
        giveQty.delete(btn.dataset.id);
      } else {
        const [removed] = receivingCards.splice(parseInt(btn.dataset.idx), 1);
        if (removed?.fromOwner) {
          for (const [uid, c] of receivePicks) if (c.rowKey === removed.rowKey && c.owner === removed.fromOwner) receivePicks.delete(uid);
        }
      }
      renderComparison();
    };
  });
  
  document.querySelectorAll('.trade-qty-recv').forEach(input => {
    input.onchange = () => {
      const card = receivingCards[parseInt(input.dataset.idx)];
      card.qty = Math.max(1, Math.min(card.maxQty, parseInt(input.value) || 1));
      renderComparison();
    };
  });
  
  document.querySelectorAll('.trade-qty:not(.trade-qty-recv)').forEach(input => {
    input.onchange = () => {
      const max = parseInt(input.max) || 1;
      giveQty.set(input.dataset.id, Math.max(1, Math.min(max, parseInt(input.value) || 1)));
      renderComparison();
      updateSelectionInfo();
    };
  });
  
  // Version modal handlers
  document.querySelectorAll('.change-version-btn').forEach(btn => {
    btn.onclick = () => openVersionModal(parseInt(btn.dataset.idx));
  });
}

function openVersionModal(idx) {
  const card = receivingCards[idx];
  if (!card.versions || card.versions.length === 0) {
    alert('No versions available');
    return;
  }
  const modal = document.createElement('div');
  modal.className = 'version-modal-overlay';
  
  const renderVersions = (filter = '') => {
    const filtered = filter 
      ? card.versions.filter(v => v.setName.toLowerCase().includes(filter) || v.set.toLowerCase().includes(filter))
      : card.versions;
    return filtered.map(v => {
      const normalPrice = parseFloat(v.prices?.usd) || 0;
      const foilPrice = parseFloat(v.prices?.usd_foil) || 0;
      const isCurrentNormal = !card.foil && v.scryfallId === card.scryfallId;
      const isCurrentFoil = card.foil && v.scryfallId === card.scryfallId;
      const imgUrl = v.imageUrl || `https://cards.scryfall.io/normal/front/${v.scryfallId[0]}/${v.scryfallId[1]}/${v.scryfallId}.jpg`;
      return `
      <div class="version-option-card">
        <img src="${imgUrl}" onerror="this.src='images/back.png'">
        <div class="version-details">
          <div class="version-set-name">${v.setName || 'Unknown'}</div>
          <div class="version-set-code">${(v.set || '???').toUpperCase()} #${v.collectorNumber || '?'}</div>
          <div class="version-prices">
            ${normalPrice > 0 ? `<button class="version-price-btn ${isCurrentNormal ? 'selected' : ''}" 
              data-id="${v.scryfallId}" data-foil="false">Normal $${normalPrice.toFixed(2)}</button>` : ''}
            ${foilPrice > 0 ? `<button class="version-price-btn foil ${isCurrentFoil ? 'selected' : ''}" 
              data-id="${v.scryfallId}" data-foil="true">Foil ✨ $${foilPrice.toFixed(2)}</button>` : ''}
            ${normalPrice === 0 && foilPrice === 0 ? '<div class="no-price">No price available</div>' : ''}
          </div>
        </div>
      </div>`;
    }).join('') || '<div class="no-results">No matching sets</div>';
  };

  modal.innerHTML = `
    <div class="version-modal">
      <div class="version-modal-header">
        <h3>Select Version: ${card.name}</h3>
        <button class="version-modal-close">×</button>
      </div>
      <div class="version-filter">
        <input type="text" id="version-filter-input" placeholder="Filter by set name..." autocomplete="off">
        <span class="version-count">${card.versions.length} printings</span>
      </div>
      <div class="version-modal-grid">${renderVersions()}</div>
    </div>`;
  document.body.appendChild(modal);
  
  const grid = modal.querySelector('.version-modal-grid');
  const input = modal.querySelector('#version-filter-input');
  const countEl = modal.querySelector('.version-count');
  
  input.oninput = () => {
    const filter = input.value.toLowerCase().trim();
    grid.innerHTML = renderVersions(filter);
    const count = filter 
      ? card.versions.filter(v => v.setName.toLowerCase().includes(filter) || v.set.toLowerCase().includes(filter)).length
      : card.versions.length;
    countEl.textContent = `${count} printings`;
    attachPriceHandlers();
  };
  
  const attachPriceHandlers = () => {
    modal.querySelectorAll('.version-price-btn').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const newVersion = card.versions.find(v => v.scryfallId === btn.dataset.id);
        if (newVersion) {
          const isFoil = btn.dataset.foil === 'true';
          card.scryfallId = newVersion.scryfallId;
          card.setName = newVersion.setName;
          card.set = newVersion.set;
          card.imageUrl = newVersion.imageUrl;
          card.collectorNumber = newVersion.collectorNumber;
          card.rarity = newVersion.rarity;
          card.foil = isFoil;
          card.price = isFoil ? parseFloat(newVersion.prices.usd_foil) || 0 : parseFloat(newVersion.prices.usd) || 0;
          modal.remove();
          renderComparison();
        }
      };
    });
  };
  
  modal.querySelector('.version-modal-close').onclick = () => modal.remove();
  modal.onclick = e => { if (e.target === modal) modal.remove(); };
  attachPriceHandlers();
}

async function onCollectionLoaded() {
  setupImageObserver();
  setupTradeWith();
  
  // Check for shared trade URL first
  const loaded = await loadFromShareUrl();
  if (!loaded) {
    renderCollection();
  }
  
  document.getElementById('filters-toggle')?.addEventListener('click', function() {
    this.classList.toggle('expanded');
    document.getElementById('filters-content').classList.toggle('collapsed');
  });
  
  document.getElementById('load-more')?.addEventListener('click', () => renderCollection(true));
  document.getElementById('clear-selection')?.addEventListener('click', () => {
    selectedCards.clear();
    giveQty.clear();
    renderCollection();
    updateSelectionInfo();
  });
}

function onFiltersApplied() {
  renderCollection();
}

function generateTradeSummary() {
  let text = '--- GIVING ---\n';
  let givingTotal = 0;
  for (const [uid, card] of selectedCards) {
    const qty = getGiveQty(uid);
    const price = getScryPrice(card) * qty;
    givingTotal += price;
    const foilTag = card.foil !== 'normal' ? ` ${card.foil}` : '';
    const setCode = (card.setCode || card.set || '???').toUpperCase();
    text += `${qty}x ${card.name} (${setCode}${foilTag}) - $${price.toFixed(2)}\n`;
  }
  text += `Total: $${givingTotal.toFixed(2)}\n\n`;
  
  text += '--- RECEIVING ---\n';
  let receivingTotal = 0;
  for (const card of receivingCards) {
    if (card.error) continue;
    const price = card.price * card.qty;
    receivingTotal += price;
    const foilTag = card.foil ? ' foil' : '';
    const setCode = (card.set || '???').toUpperCase();
    text += `${card.qty}x ${card.name} (${setCode}${foilTag}) - $${price.toFixed(2)}\n`;
  }
  text += `Total: $${receivingTotal.toFixed(2)}\n\n`;
  
  const diff = receivingTotal - givingTotal;
  const favor = diff > 0 ? 'in your favor' : diff < 0 ? 'against you' : 'even';
  text += `Balance: ${diff >= 0 ? '+' : ''}$${diff.toFixed(2)} ${favor}`;
  return text;
}

function generateShareUrl() {
  const data = {
    g: [...selectedCards.entries()].map(([uid, c]) => ({ i: c.scryfallId, q: getGiveQty(uid), o: c.owner, f: c.foil })),
    r: receivingCards.filter(c => !c.error).map(c => ({ n: c.name, s: c.set, f: c.foil ? 1 : 0, q: c.qty }))
  };
  const encoded = btoa(JSON.stringify(data));
  return `${location.origin}${location.pathname}?t=${encoded}`;
}

async function loadFromShareUrl() {
  const params = new URLSearchParams(location.search);
  const t = params.get('t');
  if (!t) return false;
  try {
    const data = JSON.parse(atob(t));
    // Load giving cards from collection (already loaded)
    for (const item of data.g || []) {
      const card = collection.find(c => c.scryfallId === item.i && (!item.o || c.owner === item.o) && (!item.f || c.foil === item.f))
        || collection.find(c => c.scryfallId === item.i);
      if (card) { selectedCards.set(card.uid, card); giveQty.set(card.uid, Math.min(item.q || 1, card.quantity)); }
    }
    // Load receiving cards
    if (data.r?.length) {
      const parsed = data.r.map(r => ({ name: r.n, set: r.s, foil: r.f === 1, qty: r.q }));
      receivingCards = await resolveReceivingCards(parsed);
    }
    goToStep(3);
    renderComparison();
    history.replaceState({}, '', location.pathname); // Clean URL
    return true;
  } catch (e) { console.error('Failed to load trade:', e); return false; }
}

// === TRADING WITH ANOTHER OWNER ===

function getTradeWith() {
  return document.getElementById('trade-with')?.value || '';
}

function setupTradeWith() {
  const owners = getCollectionOwners(collection);
  const wrap = document.getElementById('trade-with-wrap');
  const select = document.getElementById('trade-with');
  if (owners.length < 2) { wrap.classList.add('hidden'); return; }
  wrap.classList.remove('hidden');
  refreshTradeWithOptions();
  select.onchange = () => {
    receivePicks.clear();
    const byOwner = !!select.value;
    document.getElementById('receive-typed').classList.toggle('hidden', byOwner);
    document.getElementById('receive-owner').classList.toggle('hidden', !byOwner);
    if (byOwner) renderReceiveOwnerCards();
  };
  document.getElementById('receive-search').oninput = () => renderReceiveOwnerCards();
}

// Offer every owner except the one whose cards are being traded away
function refreshTradeWithOptions() {
  const select = document.getElementById('trade-with');
  if (!select) return;
  const giver = [...selectedCards.values()][0]?.owner;
  const current = select.value;
  const owners = getCollectionOwners(collection).filter(o => o !== giver);
  select.innerHTML = '<option value="">Someone not on this site (type the cards)</option>' +
    owners.map(o => `<option value="${escapeAttr(o)}">${escapeHtml(o)}</option>`).join('');
  if (owners.includes(current)) select.value = current;
  else if (current) { select.value = ''; select.onchange?.(); }
}

function renderReceiveOwnerCards() {
  const owner = getTradeWith();
  const search = document.getElementById('receive-search').value.trim().toLowerCase();
  const cards = collection
    .filter(c => c.owner === owner && (!search || c.name.toLowerCase().includes(search)))
    .sort((a, b) => getScryPrice(b) - getScryPrice(a))
    .slice(0, 60);
  const container = document.getElementById('receive-owner-cards');
  container.innerHTML = cards.map(card => {
    const picked = receivePicks.has(card.uid);
    return `
    <div class="card ${card.foil !== 'normal' ? card.foil : ''} ${picked ? 'selected' : ''}" data-scryfall-id="${card.scryfallId}" data-uid="${escapeAttr(card.uid)}">
      <div class="card-image-wrapper">
        <div class="card-image-inner">
          <img alt="${escapeAttr(card.name)}" class="card-image">
          <img src="images/back.png" alt="Card back" class="card-back">
        </div>
        <div class="select-overlay">${picked ? '✓' : '+'}</div>
      </div>
      <div class="card-header">
        <div class="card-name">${escapeHtml(card.name)}</div>
        <div class="card-value">$${getScryPrice(card).toFixed(2)}</div>
      </div>
      <div class="card-set">${escapeHtml(card.setName)}</div>
      <div class="card-details">
        <span class="badge rarity-${card.rarity}">${card.rarity}</span>
        ${card.foil !== 'normal' ? `<span class="badge foil-${card.foil}">${card.foil}</span>` : ''}
        ${card.quantity > 1 ? `<span class="badge qty-badge">x${card.quantity}</span>` : ''}
      </div>
    </div>`;
  }).join('') || '<div class="empty">No matching cards</div>';
  container.querySelectorAll('.card[data-uid]').forEach(el => {
    imageObserver.observe(el.querySelector('.card-image-wrapper'));
    el.onclick = () => {
      const card = collection.find(c => c.uid === el.dataset.uid);
      if (receivePicks.has(card.uid)) receivePicks.delete(card.uid); else receivePicks.set(card.uid, card);
      el.classList.toggle('selected');
      el.querySelector('.select-overlay').textContent = receivePicks.has(card.uid) ? '✓' : '+';
      document.getElementById('receive-count').textContent = receivePicks.size;
    };
  });
  document.getElementById('receive-count').textContent = receivePicks.size;
}

function receivingFromPicks() {
  return [...receivePicks.values()].map(card => ({
    name: card.name, set: card.setCode.toLowerCase(), setName: card.setName,
    foil: card.foil !== 'normal', finish: card.foil, price: getScryPrice(card), qty: card.quantity,
    scryfallId: card.scryfallId,
    imageUrl: `https://cards.scryfall.io/small/front/${card.scryfallId[0]}/${card.scryfallId[1]}/${card.scryfallId}.jpg`,
    fromOwner: card.owner, rowKey: card.rowKey, maxQty: card.quantity
  }));
}

// === COMPLETE TRADE ===
// Removes traded-away cards from the owner's collection and adds the received ones (binder "Trades")

function openCompleteTradeModal() {
  const giving = [...selectedCards.entries()];
  const receiving = receivingCards.filter(c => !c.error && c.scryfallId);
  const skipped = receivingCards.filter(c => c.error || !c.scryfallId);
  if (!giving.length && !receiving.length) { showNotification('Add cards to the trade first'); return; }

  const givingOwners = [...new Set(giving.map(([, c]) => c.owner))];
  if (givingOwners.length > 1) {
    showNotification('Trade away cards from one owner at a time');
    return;
  }
  const partner = receiving.find(c => c.fromOwner)?.fromOwner;
  if (partner) return openOwnerTransferModal(giving, receiving, partner, givingOwners[0]);

  const owners = getCollectionOwners(collection);
  const defaultOwner = givingOwners[0] || document.getElementById('owner-filter')?.value || owners[0] || '';

  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.innerHTML = `
    <div class="result-modal trade-complete-modal">
      <h2>✅ Complete Trade</h2>
      <label>Collection to update
        <select id="trade-owner" ${givingOwners.length ? 'disabled' : ''}>
          ${owners.map(o => `<option value="${escapeAttr(o)}" ${o === defaultOwner ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('')}
        </select>
      </label>
      ${giving.length ? `<div>Remove from collection:</div><ul>${giving.map(([uid, c]) =>
        `<li>${getGiveQty(uid)}x ${escapeHtml(c.name)} (${escapeHtml(c.setCode)}${c.foil !== 'normal' ? ', ' + c.foil : ''})</li>`).join('')}</ul>` : ''}
      ${receiving.length ? `<div>Add to collection (binder "${TRADE_BINDER_NAME}"):</div><ul>${receiving.map(c =>
        `<li>${c.qty}x ${escapeHtml(c.name)} (${escapeHtml((c.set || '').toUpperCase())}${c.foil ? ', foil' : ''})</li>`).join('')}</ul>` : ''}
      ${skipped.length ? `<p class="collections-status error">${skipped.length} card(s) not found on Scryfall will be skipped.</p>` : ''}
      <p class="collections-help">${canPublish()
        ? 'This commits the change to GitHub. The live site updates after it redeploys.'
        : '⚠️ No GitHub token in this browser, so the change is only saved on this device. Add one on the <a href="collections.html#github-settings">Upload Collection</a> page.'}</p>
      <div id="trade-complete-status" class="collections-status"></div>
      <div class="modal-actions">
        <button type="button" class="modal-btn cancel" id="trade-complete-cancel">Cancel</button>
        <button type="button" class="modal-btn confirm" id="trade-complete-confirm">Complete Trade</button>
      </div>
    </div>`;
  document.body.appendChild(modal);

  const close = () => modal.remove();
  modal.querySelector('#trade-complete-cancel').onclick = close;
  modal.onclick = e => { if (e.target === modal) close(); };

  modal.querySelector('#trade-complete-confirm').onclick = async () => {
    const btn = modal.querySelector('#trade-complete-confirm');
    const status = modal.querySelector('#trade-complete-status');
    const owner = modal.querySelector('#trade-owner').value;
    if (!owner) { status.textContent = 'No collection to update.'; return; }
    btn.disabled = true;
    status.className = 'collections-status';
    status.textContent = 'Saving...';
    try {
      const result = await completeTradeForOwner(owner,
        giving.map(([uid, c]) => ({ rowKey: c.rowKey, qty: getGiveQty(uid) })),
        receiving.map(c => ({
          name: c.name, setCode: c.set, setName: c.setName, collectorNumber: c.collectorNumber,
          foil: !!c.foil, rarity: c.rarity, qty: c.qty, scryfallId: c.scryfallId, price: c.price
        })));
      const missing = result.missing.reduce((s, m) => s + m.qty, 0);
      status.className = 'collections-status ok';
      status.textContent = `✓ Removed ${result.removed} and added ${result.added} card(s) for ${owner}` +
        (missing ? `. ${missing} card(s) were no longer in the collection.` : '.') +
        (result.published ? '' : ' Saved in this browser only.');
      btn.textContent = 'Done';
      btn.disabled = false;
      btn.onclick = () => { history.replaceState({}, '', location.pathname); location.reload(); };
      modal.querySelector('#trade-complete-cancel').remove();
    } catch (e) {
      console.error(e);
      status.className = 'collections-status error';
      status.textContent = `❌ ${e.message}`;
      btn.disabled = false;
    }
  };
}

// Both sides are on the site: cards just change owner, so nothing is deleted or duplicated
function openOwnerTransferModal(giving, receiving, partner, givingOwner) {
  const owners = getCollectionOwners(collection).filter(o => o !== partner);
  if (givingOwner === partner) { showNotification(`Those cards already belong to ${partner}`); return; }
  const me = givingOwner || document.getElementById('owner-filter')?.value || owners[0] || '';

  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.innerHTML = `
    <div class="result-modal trade-complete-modal">
      <h2>✅ Complete Trade</h2>
      <label>Your collection
        <select id="trade-owner" ${givingOwner ? 'disabled' : ''}>
          ${owners.map(o => `<option value="${escapeAttr(o)}" ${o === me ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('')}
        </select>
      </label>
      ${giving.length ? `<div>Moves to ${escapeHtml(partner)}:</div><ul>${giving.map(([uid, c]) =>
        `<li>${getGiveQty(uid)}x ${escapeHtml(c.name)} (${escapeHtml(c.setCode)}${c.foil !== 'normal' ? ', ' + c.foil : ''})</li>`).join('')}</ul>` : ''}
      ${receiving.length ? `<div>Moves from ${escapeHtml(partner)} to you:</div><ul>${receiving.map(c =>
        `<li>${c.qty}x ${escapeHtml(c.name)} (${escapeHtml(c.set.toUpperCase())}${c.foil ? ', ' + (c.finish || 'foil') : ''})</li>`).join('')}</ul>` : ''}
      <p class="collections-help">Only the owner changes. Price, condition and date added stay the same, and nothing is deleted or copied.
        ${canPublish() ? 'Both collections are committed to GitHub.' : '⚠️ No GitHub token in this browser, so the change is only saved on this device.'}</p>
      <div id="trade-complete-status" class="collections-status"></div>
      <div class="modal-actions">
        <button type="button" class="modal-btn cancel" id="trade-complete-cancel">Cancel</button>
        <button type="button" class="modal-btn confirm" id="trade-complete-confirm">Complete Trade</button>
      </div>
    </div>`;
  document.body.appendChild(modal);
  const close = () => modal.remove();
  modal.querySelector('#trade-complete-cancel').onclick = close;
  modal.onclick = e => { if (e.target === modal) close(); };

  modal.querySelector('#trade-complete-confirm').onclick = async () => {
    const btn = modal.querySelector('#trade-complete-confirm');
    const status = modal.querySelector('#trade-complete-status');
    const owner = modal.querySelector('#trade-owner').value;
    if (!owner) { status.textContent = 'Pick your collection.'; return; }
    btn.disabled = true;
    status.className = 'collections-status';
    status.textContent = 'Saving...';
    try {
      const result = await transferBetweenOwners(owner, partner,
        giving.map(([uid, c]) => ({ rowKey: c.rowKey, qty: getGiveQty(uid) })),
        receiving.map(c => ({ rowKey: c.rowKey, qty: c.qty })));
      const missing = result.missing.reduce((s, m) => s + m.qty, 0);
      status.className = 'collections-status ok';
      status.textContent = `✓ ${result.movedAtoB} card(s) moved to ${partner} and ${result.movedBtoA} moved to ${owner}` +
        (missing ? `. ${missing} card(s) were no longer in the collection.` : '.') +
        (result.published ? '' : ' Saved in this browser only.');
      btn.textContent = 'Done';
      btn.disabled = false;
      btn.onclick = () => { history.replaceState({}, '', location.pathname); location.reload(); };
      modal.querySelector('#trade-complete-cancel').remove();
    } catch (e) {
      console.error(e);
      status.className = 'collections-status error';
      status.textContent = `❌ ${e.message}`;
      btn.disabled = false;
    }
  };
}

document.getElementById('complete-trade').onclick = openCompleteTradeModal;

// Navigation
document.getElementById('next-step1').onclick = () => { refreshTradeWithOptions(); goToStep(2); };
document.getElementById('back-step2').onclick = () => goToStep(1);
document.getElementById('next-step2').onclick = async () => {
  if (getTradeWith()) {
    if (!receivePicks.size) { showNotification('Pick the cards you are getting'); return; }
    receivingCards = receivingFromPicks();
    goToStep(3);
    renderComparison();
    return;
  }
  const text = document.getElementById('receive-list').value.trim();
  if (!text) { alert('Please enter cards to receive'); return; }
  goToStep(3);
  const parsed = await parseReceiveList(text);
  receivingCards = await resolveReceivingCards(parsed);
  renderComparison();
};
document.getElementById('back-step3').onclick = () => goToStep(2);
document.getElementById('new-trade').onclick = () => resetTrade();

function resetTrade() {
  selectedCards.clear();
  giveQty.clear();
  receivePicks.clear();
  const tradeWith = document.getElementById('trade-with');
  if (tradeWith && tradeWith.value) { tradeWith.value = ''; tradeWith.onchange?.(); }
  receivingCards = [];
  document.getElementById('receive-list').value = '';
  goToStep(1);
  renderCollection();
  updateSelectionInfo();
}

document.getElementById('copy-trade').onclick = async () => {
  const text = generateTradeSummary();
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch (e) {
    // Fallback for non-HTTPS
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, 99999);
    copied = document.execCommand('copy');
    document.body.removeChild(ta);
  }
  const btn = document.getElementById('copy-trade');
  if (copied) {
    btn.textContent = '✓ Summary copied to clipboard';
  } else {
    btn.textContent = '✗ Copy failed';
  }
  setTimeout(() => btn.textContent = '📋 Copy Summary', 2500);
};

document.getElementById('share-trade').onclick = async () => {
  const url = generateShareUrl();
  if (url.length > 2000) {
    alert('Trade is too large to share via URL. Use Copy Summary instead.');
    return;
  }
  let copied = false;
  try {
    await navigator.clipboard.writeText(url);
    copied = true;
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, 99999);
    copied = document.execCommand('copy');
    document.body.removeChild(ta);
  }
  const btn = document.getElementById('share-trade');
  btn.textContent = copied ? '✓ Link copied to clipboard' : '✗ Copy failed';
  setTimeout(() => btn.textContent = '🔗 Share Link', 2500);
};

// Menu handled by shared.js
