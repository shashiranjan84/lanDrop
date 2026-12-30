'use strict';

const TAG_DOT_PALETTE = ['#0a84ff', '#bf5af2', '#30d158', '#ff9f0a', '#ff375f', '#64d2ff', '#ffd60a'];

function tagDotColor(tag) {
  let hash = 0;
  const s = String(tag || '');
  for (let i = 0; i < s.length; i += 1) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  return TAG_DOT_PALETTE[hash % TAG_DOT_PALETTE.length];
}

function platformIcon(platform) {
  const p = String(platform || '').toLowerCase();
  if (p.includes('android') || p.includes('ios') || p.includes('iphone')) return '📱';
  if (p.includes('win')) return '🖥';
  if (p.includes('linux')) return '🐧';
  return '💻';
}

const state = {
  config: null,
  platform: 'darwin',
  port: 53317,
  addresses: [],
  peers: [],
  trustedDevices: [],
  selectedPeerIds: new Set(),
  userTouchedSelection: false,
  activeTagFilter: null,
  pairingPeer: null,
  pendingIncoming: new Map(),
  transfers: new Map(),
  pool: null,
  activePoolId: 'default',
  newPoolMode: 'all',
  secrets: [],
  activeSecretId: null, // null -> compose mode, or secretId -> Apple Passwords detail mode
  revealedSecrets: new Map(),
  secretSelectedPeers: new Set(),
  secretTtlSeconds: 300,
  contextMenu: null,
  queuedFiles: [],
  activeView: 'drop', // 'drop' | 'pool' | 'secrets' | 'settings'
};

const $ = (id) => document.getElementById(id);

function formatBytes(bytes) {
  if (!bytes || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function cleanIpcError(err) {
  return String(err?.message || err || 'Unknown error').replace(
    /^Error invoking remote method '[^']+':\s*(Error:\s*)?/i,
    ''
  );
}

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

function normalizeTagInput(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^#+/, '')
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 24);
}

function getSelectedPeers() {
  return state.peers.filter((p) => state.selectedPeerIds.has(p.deviceId));
}

function getAllKnownTagGroups() {
  const map = new Map();
  for (const peer of state.peers.filter((p) => p.trusted)) {
    for (const t of peer.tags || []) {
      if (!map.has(t)) map.set(t, []);
      map.get(t).push(peer);
    }
  }
  return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
}

function getAllKnownTagNames() {
  const set = new Set(state.config && Array.isArray(state.config.deviceTags) ? state.config.deviceTags : []);
  for (const peer of state.peers) {
    for (const t of peer.tags || []) set.add(t);
  }
  const pools = getPoolsList();
  for (const p of pools) {
    for (const t of p.tags || []) set.add(t);
  }
  return Array.from(set).sort();
}

function getPoolsList() {
  if (!state.pool) return [];
  if (Array.isArray(state.pool.pools) && state.pool.pools.length) return state.pool.pools;
  return [{ ...state.pool, id: state.pool.id || 'default', name: state.pool.name || 'Default Pool', syncMode: state.pool.syncMode || 'all', tags: state.pool.tags || [] }];
}

function getActivePool() {
  const list = getPoolsList();
  if (!list.length) return null;
  const found = list.find((p) => p.id === state.activePoolId);
  if (found) return found;
  state.activePoolId = list[0].id;
  return list[0];
}

function getPrimaryAddressLabel() {
  const bind = (state.config && state.config.bindAddress) || '0.0.0.0';
  if (bind !== '0.0.0.0') return `${bind}:${state.port}`;
  const ts = (state.addresses || []).find((a) => a.type === 'tailscale');
  if (ts) return `${ts.address}:${state.port}`;
  const first = (state.addresses || [])[0];
  return first ? `${first.address}:${state.port}` : `:${state.port}`;
}

function getPortalUrl() {
  const bind = (state.config && state.config.bindAddress) || '0.0.0.0';
  if (bind !== '0.0.0.0') return `https://${bind}:${state.port}`;
  const ts = (state.addresses || []).find((a) => a.type === 'tailscale');
  if (ts) return `https://${ts.address}:${state.port}`;
  const first = (state.addresses || [])[0];
  return `https://${first ? first.address : '127.0.0.1'}:${state.port}`;
}

/* ==================== VIEW & SIDEBAR NAVIGATION ==================== */
function setActiveView(view) {
  state.activeView = view;
  ['drop', 'pool', 'secrets', 'settings'].forEach((v) => {
    const panel = $(`view-${v}`);
    if (panel) panel.classList.toggle('hidden', v !== view);
    const tbGroup = $(`tb-actions-${v}`);
    if (tbGroup) tbGroup.classList.toggle('hidden', v !== view);
  });

  renderSidebar();
  renderToolbar();
  if (view === 'drop') renderPeers();
  if (view === 'pool') renderPool();
  if (view === 'secrets') renderSecrets();
}

function renderToolbar() {
  const titleEl = $('tb-title');
  const subEl = $('tb-subtitle');
  if (!titleEl || !subEl) return;

  if (state.activeView === 'drop') {
    titleEl.textContent = state.activeTagFilter ? `Drop & Send · #${state.activeTagFilter}` : 'Drop & Send';
    const pairedCount = state.peers.filter((p) => p.trusted).length;
    subEl.textContent = state.peers.length
      ? `${pairedCount} paired · ${state.peers.length} online`
      : 'Scanning LAN & Tailscale VPN…';
  } else if (state.activeView === 'pool') {
    const p = getActivePool();
    titleEl.textContent = p ? (p.name || p.id) : 'Sync Pools';
    if (!p) {
      subEl.textContent = 'FastCDC delta sync';
    } else if (p.syncMode === 'tags' && p.tags && p.tags.length) {
      subEl.textContent = `Scoped to ${p.tags.map((t) => `#${t}`).join(' ')}`;
    } else {
      subEl.textContent = 'Syncs with all paired devices';
    }
  } else if (state.activeView === 'secrets') {
    titleEl.textContent = 'Secrets Vault';
    subEl.textContent = 'TLS 1.3 + AES-256-GCM · RAM only · OS Auth gated';
  } else {
    titleEl.textContent = 'Settings';
    subEl.textContent = 'Device identity, network interface, folders & trusted devices';
  }
}

function renderSidebar() {
  // Static nav items
  $('nav-drop').classList.toggle('active', state.activeView === 'drop' && !state.activeTagFilter);
  $('nav-secrets').classList.toggle('active', state.activeView === 'secrets');
  $('nav-settings').classList.toggle('active', state.activeView === 'settings');

  $('nav-badge-peers').textContent = String(state.peers.length);
  $('nav-badge-secrets').textContent = String(state.secrets.length);

  // Device status footer
  if (state.config) {
    $('sb-device-name').textContent = state.config.deviceName || 'lanDrop';
  }
  $('sb-device-ip').textContent = getPrimaryAddressLabel();
  if ($('pin-portal-url')) $('pin-portal-url').textContent = getPortalUrl();

  // Sidebar Sync Pools (Finder Favorites style)
  const poolsList = $('sb-pools-list');
  if (poolsList) {
    const allPools = getPoolsList();
    poolsList.innerHTML = '';
    for (const p of allPools) {
      const btn = document.createElement('button');
      btn.className = `seq-nav-item${state.activeView === 'pool' && state.activePoolId === p.id ? ' active' : ''}`;
      btn.innerHTML = `
        <span class="seq-nav-left">
          <span class="seq-status-dot${p.enabled ? ' on' : ''}"></span>
          <span>${escapeHtml(p.name || p.id)}</span>
        </span>
        <span class="seq-nav-count">${(p.files || []).length}</span>
      `;
      btn.addEventListener('click', () => {
        state.activePoolId = p.id;
        setActiveView('pool');
      });
      poolsList.appendChild(btn);
    }

    const discovered = (state.pool && Array.isArray(state.pool.discoveredPools)) ? state.pool.discoveredPools : [];
    if (discovered.length > 0) {
      const dBtn = document.createElement('button');
      dBtn.className = 'seq-nav-item seq-nav-discovered';
      dBtn.innerHTML = `
        <span class="seq-nav-left">
          <span class="seq-nav-icon">✦</span>
          <span>${discovered.length} Peer Pool${discovered.length > 1 ? 's' : ''}</span>
        </span>
      `;
      dBtn.addEventListener('click', () => setActiveView('pool'));
      poolsList.appendChild(dBtn);
    }
  }

  // Sidebar Colored #tag Groups (Finder Tags style — click to filter/select OR drop files directly onto a tag!)
  const groups = getAllKnownTagGroups();
  const groupSection = $('sb-groups-section');
  const tagsList = $('sb-tags-list');
  if (groupSection && tagsList) {
    groupSection.classList.toggle('hidden', groups.length === 0);
    tagsList.innerHTML = '';
    for (const [tag, members] of groups) {
      const btn = document.createElement('button');
      const isActive = state.activeView === 'drop' && state.activeTagFilter === tag;
      btn.className = `seq-nav-item${isActive ? ' active' : ''}`;
      btn.title = `Click to select #${tag} (${members.map((m) => m.name).join(', ')}) — or drop files here`;
      btn.innerHTML = `
        <span class="seq-nav-left">
          <span class="seq-tag-dot" style="background:${tagDotColor(tag)}"></span>
          <span>#${escapeHtml(tag)}</span>
        </span>
        <span class="seq-nav-count">${members.length}</span>
      `;
      btn.addEventListener('click', () => {
        state.userTouchedSelection = true;
        if (state.activeView === 'drop' && state.activeTagFilter === tag) {
          state.activeTagFilter = null;
        } else {
          state.activeTagFilter = tag;
          state.selectedPeerIds = new Set(members.map((m) => m.deviceId));
          showToast(`Selected #${tag} group (${members.map((m) => m.name).join(', ')})`);
        }
        setActiveView('drop');
      });

      btn.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        btn.classList.add('drag-over');
      });
      btn.addEventListener('dragleave', () => btn.classList.remove('drag-over'));
      btn.addEventListener('drop', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        btn.classList.remove('drag-over');
        const paths = extractDroppedPaths(e.dataTransfer);
        if (paths.length && members.length) {
          await triggerSendMany(members, paths);
        }
      });

      tagsList.appendChild(btn);
    }
  }
}

/* ==================== SETTINGS RENDERERS ==================== */
function renderBindSelect(addresses, selectedBind) {
  const sel = $('bind-interface');
  if (!sel) return;
  const current = selectedBind || '0.0.0.0';
  sel.innerHTML = '';

  const allOpt = document.createElement('option');
  allOpt.value = '0.0.0.0';
  allOpt.textContent = 'All Interfaces (LAN + Tailscale)';
  sel.appendChild(allOpt);

  for (const a of addresses || []) {
    const opt = document.createElement('option');
    opt.value = a.address;
    const tag = a.type === 'tailscale' ? 'Tailscale' : 'LAN';
    opt.textContent = `${tag}: ${a.address} (${a.interface})`;
    sel.appendChild(opt);
  }

  sel.value = current;
  if (sel.value !== current) sel.value = '0.0.0.0';
}

function renderAddresses(addresses, port) {
  state.addresses = addresses || [];
  const container = $('network-addresses');
  if (!container) return;
  if (!state.addresses.length) {
    container.innerHTML = '<span class="seq-muted-sm">No active interfaces</span>';
  } else {
    container.innerHTML = state.addresses
      .map(
        (a) => `
        <span class="seq-addr-chip">
          <span>${escapeHtml(a.address)}:${port}</span>
          <span class="seq-status-tag ${a.type === 'tailscale' ? 'vpn' : 'lan'}">${a.type === 'tailscale' ? 'VPN' : 'LAN'}</span>
        </span>`
      )
      .join('');
  }
  renderSidebar();
}

function renderSelfTags() {
  const wrap = $('self-tags-list');
  if (!wrap) return;
  const tags = (state.config && Array.isArray(state.config.deviceTags)) ? state.config.deviceTags : [];
  if (!tags.length) {
    wrap.innerHTML = '<span class="seq-muted-sm">No tags yet</span>';
    return;
  }
  wrap.innerHTML = '';
  for (const t of tags) {
    const chip = document.createElement('span');
    chip.className = 'seq-tag-chip';
    chip.innerHTML = `<span class="seq-tag-dot" style="width:7px;height:7px;background:${tagDotColor(t)}"></span>#${escapeHtml(t)} <button title="Remove #${escapeHtml(t)}">×</button>`;
    chip.querySelector('button').addEventListener('click', async () => {
      const next = tags.filter((x) => x !== t);
      const res = await window.landrop.setDeviceTags(next);
      if (state.config) state.config.deviceTags = res.deviceTags || next;
      renderSelfTags();
      renderPool();
      showToast(`Removed #${t} from this device`);
    });
    wrap.appendChild(chip);
  }
}

function renderTrusted() {
  $('trusted-count').textContent = `${state.trustedDevices.length} paired`;
  const container = $('trusted-list');
  if (!state.trustedDevices.length) {
    container.innerHTML = '<div class="seq-empty-row">No paired devices yet</div>';
    return;
  }
  container.innerHTML = '';
  for (const d of state.trustedDevices) {
    const row = document.createElement('div');
    row.className = 'seq-trusted-row';
    row.innerHTML = `
      <div>
        <strong>${escapeHtml(d.name)}</strong>
        <span class="seq-muted-sm"> · ${escapeHtml(d.platform || 'Device')}</span>
      </div>
      <button class="seq-link-btn danger">Revoke</button>
    `;
    row.querySelector('button').addEventListener('click', async () => {
      const res = await window.landrop.revokeDevice(d.deviceId);
      state.trustedDevices = res.trustedDevices;
      state.peers = res.peers;
      renderTrusted();
      renderPeers();
      showToast(`Revoked trust for ${d.name}`);
    });
    container.appendChild(row);
  }
}

function renderContextMenuRow() {
  const cm = state.contextMenu;
  const row = $('os-integration-row');
  if (!row || !cm || !cm.supported) {
    if (row) row.classList.add('hidden');
    return;
  }
  row.classList.remove('hidden');
  $('ctx-menu-title').textContent =
    cm.platform === 'macOS'
      ? 'Finder Quick Action ("Send via lanDrop")'
      : 'Explorer Right-Click & "Send to" Menu';
  $('ctx-menu-hint').textContent =
    cm.platform === 'macOS'
      ? 'Right-click any file in Finder → Quick Actions → Send via lanDrop.'
      : 'Right-click any file in Explorer → Send via lanDrop (or Send to → lanDrop).';
  $('toggle-ctx-menu').checked = Boolean(cm.installed);
}

/* ==================== DROP & SEND RENDERERS ==================== */
function renderDropTagGroups() {
  const bar = $('drop-tag-groups');
  if (!bar) return;
  const groups = getAllKnownTagGroups();

  if (state.activeTagFilter && !groups.some(([t]) => t === state.activeTagFilter)) {
    state.activeTagFilter = null;
  }

  bar.innerHTML = '';

  const allBtn = document.createElement('button');
  allBtn.className = `seq-filter-pill${!state.activeTagFilter ? ' active' : ''}`;
  allBtn.textContent = `All Devices (${state.peers.length})`;
  allBtn.addEventListener('click', () => {
    state.activeTagFilter = null;
    renderSidebar();
    renderToolbar();
    renderPeers();
  });
  bar.appendChild(allBtn);

  for (const [tag, members] of groups) {
    const isActive = state.activeTagFilter === tag;
    const pill = document.createElement('button');
    pill.className = `seq-filter-pill${isActive ? ' active' : ''}`;
    pill.title = `Click to filter & select #${tag} — or drop files directly here to send to #${tag}`;
    pill.innerHTML = `
      <span class="seq-tag-dot" style="width:7px;height:7px;background:${isActive ? '#fff' : tagDotColor(tag)}"></span>
      <span>#${escapeHtml(tag)}</span>
      <span style="opacity:0.75">${members.length}</span>
    `;
    pill.addEventListener('click', () => {
      state.userTouchedSelection = true;
      state.activeTagFilter = isActive ? null : tag;
      if (!isActive) {
        state.selectedPeerIds = new Set(members.map((m) => m.deviceId));
        showToast(`Selected #${tag} group (${members.map((m) => m.name).join(', ')})`);
      }
      renderSidebar();
      renderToolbar();
      renderPeers();
    });

    pill.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      pill.classList.add('drag-over');
    });
    pill.addEventListener('dragleave', () => pill.classList.remove('drag-over'));
    pill.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      pill.classList.remove('drag-over');
      const paths = extractDroppedPaths(e.dataTransfer);
      if (paths.length && members.length) {
        await triggerSendMany(members, paths);
      }
    });

    bar.appendChild(pill);
  }
}

function renderPeers() {
  renderSidebar();
  renderToolbar();
  renderDropTagGroups();

  const grid = $('peers-grid');
  if (!state.peers.length) {
    grid.innerHTML = `
      <div class="seq-empty-box">
        Scanning local network for lanDrop devices…<br />
        <span>On Tailscale / VPN? Click <strong>+ Add Peer</strong> above and enter their <code>100.x.y.z</code> IP.</span>
      </div>`;
    updateDropZoneLabels();
    return;
  }

  const liveIds = new Set(state.peers.map((p) => p.deviceId));
  for (const id of Array.from(state.selectedPeerIds)) {
    if (!liveIds.has(id)) state.selectedPeerIds.delete(id);
  }
  if (!state.userTouchedSelection && state.selectedPeerIds.size === 0) {
    const firstPaired = state.peers.find((p) => p.trusted);
    if (firstPaired) state.selectedPeerIds.add(firstPaired.deviceId);
  }

  const visiblePeers = state.activeTagFilter
    ? state.peers.filter((p) => (p.tags || []).includes(state.activeTagFilter))
    : state.peers;

  grid.innerHTML = '';
  for (const peer of visiblePeers) {
    const isSelected = state.selectedPeerIds.has(peer.deviceId);
    const card = document.createElement('div');
    card.className = `seq-device-card${isSelected ? ' selected' : ''}`;
    card.innerHTML = `
      <div class="seq-device-top">
        <div class="seq-device-id-row">
          <div class="seq-device-avatar">${platformIcon(peer.platform)}</div>
          <div class="min-w-0">
            <div class="seq-device-title">${escapeHtml(peer.name)}</div>
            <div class="seq-device-sub">${escapeHtml(peer.host)}:${peer.port}</div>
          </div>
        </div>
        ${peer.trusted ? '<div class="seq-check-circle">✓</div>' : '<button class="seq-btn-primary pair-btn" style="padding:4px 9px;font-size:11.5px">Pair</button>'}
      </div>
      <div class="seq-device-foot">
        <span class="seq-status-tag ${peer.trusted ? 'paired' : 'unpaired'}">
          ${peer.trusted ? '● Paired' : 'Needs PIN'}
        </span>
        <span class="seq-status-tag ${peer.source === 'tailscale' ? 'vpn' : 'lan'}">
          ${peer.source === 'tailscale' ? 'Tailscale' : escapeHtml(peer.source.toUpperCase())}
        </span>
        ${(peer.selfTags || []).map((t) => `<span class="seq-tag-chip" title="Broadcast by ${escapeHtml(peer.name)}"><span class="seq-tag-dot" style="width:6px;height:6px;background:${tagDotColor(t)}"></span>${escapeHtml(t)}</span>`).join('')}
        ${(peer.localTags || []).map((t) => `<span class="seq-tag-chip local" data-rm-local="${escapeHtml(t)}" title="Local tag added on this machine"><span class="seq-tag-dot" style="width:6px;height:6px;background:${tagDotColor(t)}"></span>${escapeHtml(t)} <button type="button">×</button></span>`).join('')}
        ${peer.trusted ? '<button type="button" class="seq-tag-add">+ tag</button>' : ''}
      </div>
    `;

    card.addEventListener('click', (e) => {
      if (e.target.closest('.seq-tag-chip') || e.target.closest('.seq-tag-add') || e.target.closest('.pair-btn')) return;
      if (!peer.trusted) {
        openPairModal(peer);
        return;
      }
      state.userTouchedSelection = true;
      if (state.selectedPeerIds.has(peer.deviceId)) state.selectedPeerIds.delete(peer.deviceId);
      else state.selectedPeerIds.add(peer.deviceId);
      renderPeers();
    });

    card.querySelectorAll('.seq-tag-chip.local button').forEach((rmBtn) => {
      rmBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const tagToRemove = rmBtn.parentElement.dataset.rmLocal;
        const nextLocal = (peer.localTags || []).filter((x) => x !== tagToRemove);
        const res = await window.landrop.setPeerLocalTags(peer.deviceId, nextLocal);
        state.peers = res.peers || state.peers;
        if (res.pool) state.pool = res.pool;
        renderPeers();
        renderPool();
        renderSecrets();
        showToast(`Removed #${tagToRemove} from ${peer.name}`);
      });
    });

    const addTagBtn = card.querySelector('.seq-tag-add');
    if (addTagBtn) {
      addTagBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const raw = window.prompt(`Add a local tag to ${peer.name} (e.g. work, studio, phones):`);
        const clean = normalizeTagInput(raw);
        if (!clean) return;
        const nextLocal = Array.from(new Set([...(peer.localTags || []), clean]));
        const res = await window.landrop.setPeerLocalTags(peer.deviceId, nextLocal);
        state.peers = res.peers || state.peers;
        if (res.pool) state.pool = res.pool;
        renderPeers();
        renderPool();
        renderSecrets();
        showToast(`Tagged ${peer.name} with #${clean}`);
      });
    }

    const pairBtn = card.querySelector('.pair-btn');
    if (pairBtn) {
      pairBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPairModal(peer);
      });
    }

    // Dropping directly onto a device tile ALWAYS sends only to that specific device
    card.addEventListener('dragover', (e) => {
      e.preventDefault();
      card.classList.add('drag-over');
    });
    card.addEventListener('dragleave', () => card.classList.remove('drag-over'));
    card.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      card.classList.remove('drag-over');
      const paths = extractDroppedPaths(e.dataTransfer);
      if (paths.length) await triggerSendMany([peer], paths);
    });

    grid.appendChild(card);
  }
  updateDropZoneLabels();
}

function renderQueuedFiles() {
  const banner = $('queued-files-banner');
  if (!banner) return;
  const items = state.queuedFiles || [];
  if (!items.length) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  const totalBytes = items.reduce((s, f) => s + (f.size || 0), 0);
  $('queued-title').textContent = `⚡ Ready to Send (${items.length} item${items.length > 1 ? 's' : ''}${totalBytes ? ` · ${formatBytes(totalBytes)}` : ''})`;
  const preview = items.slice(0, 4).map((f) => f.name).join(', ') + (items.length > 4 ? ` +${items.length - 4} more` : '');
  $('queued-names').textContent = preview;

  const selectedCount = getSelectedPeers().filter((p) => p.trusted).length;
  $('btn-send-queued').textContent =
    selectedCount === 0
      ? 'Select Device(s) Below'
      : `Send to ${selectedCount} Device${selectedCount > 1 ? 's' : ''} →`;
}

function updateDropZoneLabels() {
  renderQueuedFiles();
  const selected = getSelectedPeers().filter((p) => p.trusted);
  const allPaired = state.peers.filter((p) => p.trusted);
  const selectAllBtn = $('btn-select-all');
  if (selectAllBtn) {
    selectAllBtn.textContent =
      allPaired.length > 0 && selected.length === allPaired.length ? 'Clear Selection' : 'Select All Paired';
  }

  if (selected.length === 0) {
    $('selected-peer-indicator').textContent = '';
    $('drop-zone-title').textContent = 'Drag & Drop files or folders here';
    $('drop-zone-subtitle').textContent = 'Select one or more paired devices above, or drop files directly onto any device tile or #tag group.';
  } else if (selected.length === 1) {
    const p = selected[0];
    $('selected-peer-indicator').textContent = `Target: ${p.name}`;
    $('drop-zone-title').textContent = `Drop files to send to ${p.name}`;
    $('drop-zone-subtitle').textContent = 'Encrypted in transit via TLS 1.3 · Saved straight to their Drop Folder.';
  } else {
    const names = selected.map((p) => p.name).join(', ');
    $('selected-peer-indicator').textContent = `${selected.length} selected`;
    $('drop-zone-title').textContent = `Drop files to send to ${selected.length} devices`;
    $('drop-zone-subtitle').textContent = `${names} · Parallel TLS 1.3 stream`;
  }
}

function renderIncomingRequests() {
  const container = $('incoming-requests');
  container.innerHTML = '';
  for (const req of state.pendingIncoming.values()) {
    const totalSize = req.files.reduce((sum, f) => sum + (f.size || 0), 0);
    const banner = document.createElement('div');
    banner.className = 'seq-banner-warn';
    banner.innerHTML = `
      <div class="seq-banner-info">
        <strong>${escapeHtml(req.fromName)} wants to send ${req.files.length} file${req.files.length > 1 ? 's' : ''}</strong>
        <span class="seq-muted-sm">${formatBytes(totalSize)}</span>
      </div>
      <div class="seq-row-actions">
        <button class="seq-btn-subtle btn-decline">Decline</button>
        <button class="seq-btn-primary btn-accept">Accept &amp; Save</button>
      </div>
    `;
    banner.querySelector('.btn-accept').addEventListener('click', async () => {
      await window.landrop.respondTransfer(req.transferId, true);
      state.pendingIncoming.delete(req.transferId);
      renderIncomingRequests();
    });
    banner.querySelector('.btn-decline').addEventListener('click', async () => {
      await window.landrop.respondTransfer(req.transferId, false);
      state.pendingIncoming.delete(req.transferId);
      renderIncomingRequests();
    });
    container.appendChild(banner);
  }
}

function renderTransfers() {
  const list = $('transfers-list');
  const entries = Array.from(state.transfers.entries()).reverse();
  if (!entries.length) {
    list.innerHTML = '<div class="seq-empty-row">No transfers yet. Drop a file to start.</div>';
    return;
  }

  list.innerHTML = '';
  for (const [key, item] of entries) {
    const pct = item.totalBytes > 0 ? Math.min(100, Math.round((item.transferredBytes / item.totalBytes) * 100)) : item.done ? 100 : 0;
    const row = document.createElement('div');
    row.className = 'seq-transfer-row';
    const arrow = item.direction === 'send' ? `↑ To ${item.peerName}` : `↓ From ${item.peerName}`;
    const statusHtml = item.error
      ? `<span class="seq-error-text">✗ ${escapeHtml(item.error)}</span>`
      : `<span class="seq-muted-sm">${formatBytes(item.transferredBytes)} / ${formatBytes(item.totalBytes)} (${pct}%)</span>`;
    row.innerHTML = `
      <div class="seq-transfer-top">
        <div class="min-w-0">
          <strong>${escapeHtml(item.fileName)}</strong>
          <span class="seq-muted-sm"> · ${escapeHtml(arrow)}</span>
        </div>
        <div class="seq-row-actions">
          ${statusHtml}
          ${item.savedPath ? `<button class="seq-link-btn reveal-btn">${state.platform === 'darwin' ? 'Show in Finder' : 'Show'}</button><button class="seq-link-btn danger delete-btn">Delete</button>` : ''}
        </div>
      </div>
      <div class="seq-progress-track">
        <div class="seq-progress-fill ${item.error ? 'failed' : item.done ? 'done' : ''}" style="width: ${item.error ? 100 : pct}%"></div>
      </div>
    `;
    const revealBtn = row.querySelector('.reveal-btn');
    if (revealBtn) revealBtn.addEventListener('click', () => window.landrop.revealFile(item.savedPath));
    const deleteBtn = row.querySelector('.delete-btn');
    if (deleteBtn) {
      deleteBtn.addEventListener('click', async () => {
        try {
          await window.landrop.deleteFile(item.savedPath);
          state.transfers.delete(key);
          renderTransfers();
          showToast(`Deleted "${item.fileName}"`);
        } catch (err) {
          showToast(`Delete failed: ${cleanIpcError(err)}`);
        }
      });
    }
    list.appendChild(row);
  }
}

/* ==================== SYNC POOLS RENDERER ==================== */
function renderPool() {
  renderSidebar();
  if (state.activeView === 'pool') renderToolbar();

  const pool = getActivePool();
  if (!pool) return;

  $('active-pool-title').textContent = pool.name || 'Default Pool';
  $('active-pool-id-pill').textContent = `id: ${pool.id}`;
  $('btn-delete-pool').classList.toggle('hidden', pool.id === 'default');
  $('pool-files-heading').textContent = `Files in ${pool.name || 'Pool'}`;
  $('pool-drop-name').textContent = pool.name || 'this Pool';

  $('toggle-pool-sync').checked = Boolean(pool.enabled);
  $('pool-folder-path').textContent = pool.poolFolder || pool.folder || '—';
  $('pool-folder-path').title = pool.poolFolder || pool.folder || '';
  $('pool-stats-pill').textContent = `${(pool.files || []).length} file${(pool.files || []).length === 1 ? '' : 's'} · ${formatBytes(pool.totalBytes)}`;

  // Tag scope segmented control + tags row
  const isTagMode = pool.syncMode === 'tags';
  $('btn-scope-all').classList.toggle('active', !isTagMode);
  $('btn-scope-tags').classList.toggle('active', isTagMode);
  const scopeRow = $('pool-scope-tags-row');
  const scopeWrap = $('pool-scope-tags-wrap');
  scopeRow.classList.toggle('hidden', !isTagMode);
  if (isTagMode) {
    const knownTags = getAllKnownTagNames();
    const poolTags = new Set(pool.tags || []);
    scopeWrap.innerHTML = '';
    for (const t of knownTags) {
      const tb = document.createElement('button');
      tb.className = `seq-filter-pill${poolTags.has(t) ? ' active' : ''}`;
      tb.innerHTML = `<span class="seq-tag-dot" style="width:7px;height:7px;background:${poolTags.has(t) ? '#fff' : tagDotColor(t)}"></span>#${escapeHtml(t)}`;
      tb.addEventListener('click', async () => {
        const next = new Set(pool.tags || []);
        if (next.has(t)) next.delete(t);
        else next.add(t);
        state.pool = await window.landrop.poolUpdate(pool.id, { syncMode: 'tags', tags: Array.from(next) });
        renderPool();
      });
      scopeWrap.appendChild(tb);
    }
    const addCustom = document.createElement('button');
    addCustom.className = 'seq-tag-add';
    addCustom.textContent = '+ tag';
    addCustom.addEventListener('click', async () => {
      const raw = window.prompt('Add tag for this pool (e.g. work, studio):');
      const clean = normalizeTagInput(raw);
      if (!clean) return;
      const next = Array.from(new Set([...(pool.tags || []), clean]));
      state.pool = await window.landrop.poolUpdate(pool.id, { syncMode: 'tags', tags: next });
      renderPool();
    });
    scopeWrap.appendChild(addCustom);
  }

  // Live FastCDC Delta/Resume progress row
  const activeEl = $('pool-active-transfer');
  const t = pool.activeTransfer;
  if (t && t.relPath) {
    const doneBytes = (t.transferredBytes || 0) + (t.reusedBytes || 0);
    const total = Math.max(1, t.totalBytes || doneBytes);
    const pct = Math.min(100, Math.round((doneBytes / total) * 100));
    const reusedPct = t.reusedBytes > 0 ? Math.round((t.reusedBytes / total) * 100) : 0;
    const modeLabel = t.resumed ? 'Resumed Delta' : t.mode === 'delta' ? 'FastCDC Delta' : 'Streaming';
    activeEl.classList.remove('hidden');
    activeEl.innerHTML = `
      <div class="seq-transfer-top" style="margin-bottom:6px">
        <div>
          <strong>↻ ${escapeHtml(t.relPath)}</strong>
          <span class="seq-muted-sm"> · from ${escapeHtml(t.peerName || 'peer')} · ${modeLabel}</span>
        </div>
        <span class="seq-muted-sm">${formatBytes(doneBytes)} / ${formatBytes(total)} (${pct}%${reusedPct > 0 ? ` · ${reusedPct}% reused` : ''})</span>
      </div>
      <div class="seq-progress-track"><div class="seq-progress-fill" style="width:${pct}%"></div></div>
    `;
  } else {
    activeEl.classList.add('hidden');
  }

  // Discovered Peer Pools
  const discovered = (state.pool && Array.isArray(state.pool.discoveredPools)) ? state.pool.discoveredPools : [];
  $('discovered-pools-section').classList.toggle('hidden', discovered.length === 0);
  $('discovered-pools-pill').textContent = `${discovered.length} available`;
  const discList = $('discovered-pools-list');
  discList.innerHTML = '';
  for (const dp of discovered) {
    const row = document.createElement('div');
    row.className = 'seq-setting-row';
    const tagStr = (dp.tags || []).map((tg) => `#${tg}`).join(' ');
    row.innerHTML = `
      <div>
        <strong>${escapeHtml(dp.name || dp.id)}</strong>
        <span class="seq-muted-sm"> · from ${escapeHtml(dp.fromName || 'peer')} · ${dp.fileCount || 0} file(s) (${formatBytes(dp.totalBytes || 0)})${tagStr ? ` · ${escapeHtml(tagStr)}` : ''}</span>
      </div>
      <button class="seq-btn-primary btn-join-pool">Join &amp; Pick Folder…</button>
    `;
    row.querySelector('.btn-join-pool').addEventListener('click', async () => {
      const updated = await window.landrop.poolJoin(dp);
      if (updated) {
        state.pool = updated;
        state.activePoolId = dp.id;
        renderPool();
        showToast(`Joined "${dp.name || dp.id}" — syncing now!`);
      }
    });
    discList.appendChild(row);
  }

  // Pool Peers
  const peersEl = $('pool-peers-list');
  const pairedPeers = state.peers.filter((p) => p.trusted);
  const excluded = new Set(pool.excludedPeers || []);
  const statusMap = new Map((pool.peerStatuses || []).map((s) => [s.deviceId, s]));
  if (!pairedPeers.length) {
    peersEl.innerHTML = '<div class="seq-empty-row">No paired devices online yet</div>';
  } else {
    peersEl.innerHTML = '';
    for (const peer of pairedPeers) {
      const st = statusMap.get(peer.deviceId);
      const isIncluded = !excluded.has(peer.deviceId);
      const matchesTags =
        !isTagMode ||
        !(pool.tags && pool.tags.length) ||
        (peer.tags || []).some((tg) => pool.tags.includes(tg));

      const statusText = !matchesTags
        ? 'Tag not matched'
        : !isIncluded
          ? 'Excluded'
          : !st
            ? 'Waiting…'
            : st.status === 'synced'
              ? '● Up to date'
              : st.status === 'syncing'
                ? '↻ Syncing…'
                : st.status === 'paused'
                  ? 'Not joined / OFF'
                  : st.status === 'error'
                    ? `Error: ${st.error || 'failed'}`
                    : 'Offline';

      const label = document.createElement('label');
      label.className = 'seq-pool-peer-chip';
      if (!matchesTags) label.style.opacity = '0.5';
      label.innerHTML = `
        <div class="min-w-0">
          <div style="font-weight:600;font-size:12.5px">${escapeHtml(peer.name)}</div>
          <div class="seq-muted-sm">${escapeHtml(peer.platform)} · ${escapeHtml(statusText)}</div>
        </div>
        <input type="checkbox" ${isIncluded && matchesTags ? 'checked' : ''} ${!matchesTags ? 'disabled' : ''} />
      `;
      label.querySelector('input').addEventListener('change', async (e) => {
        const nextExcluded = new Set(pool.excludedPeers || []);
        if (e.target.checked) nextExcluded.delete(peer.deviceId);
        else nextExcluded.add(peer.deviceId);
        state.pool = await window.landrop.poolUpdate(pool.id, { excludedPeers: Array.from(nextExcluded) });
        renderPool();
      });
      peersEl.appendChild(label);
    }
  }

  // Finder-Style File Table
  const filesEl = $('pool-files-list');
  const files = pool.files || [];
  if (!files.length) {
    filesEl.innerHTML = '<div class="seq-empty-row">Pool folder is empty. Enable Sync and add files to share across your devices.</div>';
  } else {
    filesEl.innerHTML = '';
    for (const f of files) {
      const row = document.createElement('div');
      row.className = 'seq-finder-row';
      row.innerHTML = `
        <span class="seq-finder-name" title="${escapeHtml(f.relPath)}">${escapeHtml(f.relPath)}</span>
        <span class="seq-muted-sm" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(f.originName || 'local')}</span>
        <span class="seq-muted-sm align-right" style="font-variant-numeric:tabular-nums">${formatBytes(f.size)}</span>
        <span class="align-right">
          <button class="seq-link-btn pool-show-btn">Show</button>
          <button class="seq-link-btn danger pool-del-btn">Delete</button>
        </span>
      `;
      row.querySelector('.pool-show-btn').addEventListener('click', () => {
        window.landrop.poolRevealFile(f.relPath, pool.id);
      });
      row.querySelector('.pool-del-btn').addEventListener('click', async () => {
        if (!window.confirm(`Permanently delete "${f.relPath}" from "${pool.name}" on this machine and all synced devices?`)) {
          return;
        }
        const updated = await window.landrop.poolDeleteFile(f.relPath, pool.id);
        state.pool = updated;
        renderPool();
        showToast(`Permanently deleted "${f.relPath}" across synced devices`);
      });
      filesEl.appendChild(row);
    }
  }
}

/* ==================== SECRETS VAULT (APPLE PASSWORDS SPLIT) ==================== */
function formatCountdown(msRemaining) {
  const sec = Math.max(0, Math.ceil(msRemaining / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function renderSecrets() {
  renderSidebar();

  // Keep activeSecretId valid
  if (state.activeSecretId && !state.secrets.some((s) => s.secretId === state.activeSecretId)) {
    state.activeSecretId = state.secrets.length ? state.secrets[0].secretId : null;
  }

  // Left Master List
  const master = $('secrets-vault-list');
  const now = Date.now();
  if (!state.secrets.length) {
    master.innerHTML = '<div class="seq-empty-row">No active secrets in memory.<br />Use the form on the right to send one.</div>';
  } else {
    master.innerHTML = '';
    for (const s of state.secrets) {
      const rem = Math.max(0, s.expiresAt - now);
      const btn = document.createElement('button');
      btn.className = `seq-secret-list-item${state.activeSecretId === s.secretId ? ' active' : ''}`;
      btn.innerHTML = `
        <div class="seq-secret-list-top">
          <strong>${escapeHtml(s.label)}</strong>
          <span class="seq-secret-timer" data-expires="${s.expiresAt}">${formatCountdown(rem)}</span>
        </div>
        <div class="seq-secret-list-top">
          <span class="seq-muted-sm">From ${escapeHtml(s.fromName)}</span>
          ${s.burnAfterRead ? '<span class="seq-badge-warn">Burn</span>' : ''}
        </div>
      `;
      btn.addEventListener('click', () => {
        state.activeSecretId = s.secretId;
        renderSecrets();
      });
      master.appendChild(btn);
    }
  }

  // Right Pane: Detail vs Compose
  const detailPanel = $('secret-detail-panel');
  const composePanel = $('secret-compose-panel');

  if (state.activeSecretId) {
    const s = state.secrets.find((x) => x.secretId === state.activeSecretId);
    if (s) {
      detailPanel.classList.remove('hidden');
      composePanel.classList.add('hidden');
      renderSecretDetail(s);
      return;
    }
  }

  detailPanel.classList.add('hidden');
  composePanel.classList.remove('hidden');
  renderSecretComposeTargets();
}

function renderSecretDetail(s) {
  const detailPanel = $('secret-detail-panel');
  const now = Date.now();
  const rem = Math.max(0, s.expiresAt - now);
  const revealed = state.revealedSecrets.get(s.secretId);
  const isRevealed = Boolean(revealed && revealed.hideAt > now);
  if (revealed && !isRevealed) state.revealedSecrets.delete(s.secretId);

  detailPanel.innerHTML = `
    <div class="seq-detail-head">
      <div>
        <h3>${escapeHtml(s.label)}</h3>
        <p class="seq-muted-sm">
          Received from ${escapeHtml(s.fromName)} · Expires in
          <span class="seq-secret-timer" data-expires="${s.expiresAt}">${formatCountdown(rem)}</span>
        </p>
      </div>
      ${s.burnAfterRead ? '<span class="seq-badge-warn">Burn after read</span>' : ''}
    </div>

    <div class="seq-inset-group">
      ${
        isRevealed && revealed.username
          ? `<div class="seq-setting-row"><span class="seq-muted-sm">Username</span><code class="seq-mono-inline">${escapeHtml(revealed.username)}</code></div>`
          : s.hasUsername
            ? `<div class="seq-setting-row"><span class="seq-muted-sm">Username</span><span class="seq-muted-sm">•••••••• (unlock to view)</span></div>`
            : ''
      }
      <div class="seq-setting-row">
        <span class="seq-muted-sm">Secret</span>
        <code class="seq-mono-inline" style="letter-spacing:0.06em;word-break:break-all">${isRevealed ? escapeHtml(revealed.password) : '••••••••••••••••'}</code>
      </div>
      ${isRevealed && revealed.note ? `<div class="seq-setting-row"><span class="seq-muted-sm">Note</span><span>${escapeHtml(revealed.note)}</span></div>` : ''}
      <div class="seq-setting-row">
        <span class="seq-muted-sm">Storage</span>
        <span class="seq-badge-green">RAM Only · AES-256-GCM</span>
      </div>
    </div>

    <div class="seq-detail-actions">
      <button id="btn-detail-reveal" class="seq-btn-subtle">${isRevealed ? 'Hide Secret' : (state.platform === 'darwin' ? '👁 Reveal (Touch ID / Password)' : '👁 Reveal (OS Auth)')}</button>
      <button id="btn-detail-copy" class="seq-btn-primary">Copy (Auto-Clears 30s)</button>
      <span class="spacer"></span>
      <button id="btn-detail-burn" class="seq-btn-danger-subtle">Burn Now</button>
    </div>
  `;

  $('btn-detail-reveal').addEventListener('click', async () => {
    if (isRevealed) {
      state.revealedSecrets.delete(s.secretId);
      if (s.burnAfterRead) {
        state.secrets = await window.landrop.burnSecret(s.secretId);
      }
      renderSecrets();
      return;
    }
    try {
      const unlocked = await window.landrop.unlockSecret(s.secretId, 'reveal');
      const hideMs = (unlocked.autoHideSeconds || 15) * 1000;
      state.revealedSecrets.set(s.secretId, {
        username: unlocked.username,
        password: unlocked.password,
        note: unlocked.note,
        hideAt: Date.now() + hideMs,
      });
      renderSecrets();
      showToast(unlocked.burnAfterRead ? 'Secret revealed — auto-burns in 15s' : 'Secret revealed — auto-hides in 15s');
      setTimeout(() => {
        if (state.revealedSecrets.has(s.secretId)) {
          state.revealedSecrets.delete(s.secretId);
          renderSecrets();
        }
      }, hideMs + 100);
    } catch (err) {
      showToast(cleanIpcError(err));
    }
  });

  $('btn-detail-copy').addEventListener('click', async () => {
    try {
      const res = await window.landrop.unlockSecret(s.secretId, 'copy');
      if (res.secrets) state.secrets = res.secrets;
      if (res.burned) state.revealedSecrets.delete(s.secretId);
      renderSecrets();
      $('clipboard-status').textContent = 'Clipboard clears in 30s';
      showToast(res.burned ? 'Copied (clears in 30s) & burned secret!' : 'Copied — clipboard auto-clears in 30s');
    } catch (err) {
      showToast(cleanIpcError(err));
    }
  });

  $('btn-detail-burn').addEventListener('click', async () => {
    state.revealedSecrets.delete(s.secretId);
    state.secrets = await window.landrop.burnSecret(s.secretId);
    renderSecrets();
    showToast(`Burned "${s.label}" from memory`);
  });
}

function renderSecretComposeTargets() {
  const secTagWrap = $('secret-tag-groups');
  const groups = getAllKnownTagGroups();
  secTagWrap.classList.toggle('hidden', groups.length === 0);
  secTagWrap.innerHTML = '';
  for (const [tag, members] of groups) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'seq-filter-pill';
    btn.innerHTML = `<span class="seq-tag-dot" style="width:7px;height:7px;background:${tagDotColor(tag)}"></span>#${escapeHtml(tag)} (${members.length})`;
    btn.addEventListener('click', () => {
      state.secretSelectedPeers = new Set(members.map((m) => m.deviceId));
      renderSecretComposeTargets();
      showToast(`Selected #${tag} group for secret`);
    });
    secTagWrap.appendChild(btn);
  }

  const peersWrap = $('secret-peers-list');
  const pairedPeers = state.peers.filter((p) => p.trusted);
  const liveIds = new Set(pairedPeers.map((p) => p.deviceId));
  for (const id of Array.from(state.secretSelectedPeers)) {
    if (!liveIds.has(id)) state.secretSelectedPeers.delete(id);
  }
  if (state.secretSelectedPeers.size === 0 && pairedPeers.length === 1) {
    state.secretSelectedPeers.add(pairedPeers[0].deviceId);
  }

  if (!pairedPeers.length) {
    peersWrap.innerHTML = '<span class="seq-muted-sm">No paired devices online yet</span>';
    return;
  }
  peersWrap.innerHTML = '';
  for (const peer of pairedPeers) {
    const checked = state.secretSelectedPeers.has(peer.deviceId);
    const pill = document.createElement('label');
    pill.className = `seq-secret-peer-pill${checked ? ' checked' : ''}`;
    pill.innerHTML = `<input type="checkbox" ${checked ? 'checked' : ''} /> <span>${escapeHtml(peer.name)}</span>`;
    pill.querySelector('input').addEventListener('change', (e) => {
      if (e.target.checked) state.secretSelectedPeers.add(peer.deviceId);
      else state.secretSelectedPeers.delete(peer.deviceId);
      renderSecretComposeTargets();
    });
    peersWrap.appendChild(pill);
  }
}

/* ==================== TRANSFERS & MODALS ==================== */
function extractDroppedPaths(dataTransfer) {
  const paths = [];
  if (!dataTransfer || !dataTransfer.files) return paths;
  for (const file of dataTransfer.files) {
    const p = window.landrop.getPathForFile(file);
    if (p) paths.push(p);
  }
  return paths;
}

async function triggerSendMany(peers, filePaths) {
  if (!peers || peers.length === 0) {
    showToast('Select at least one paired device first');
    return;
  }
  const unpaired = peers.find((p) => !p.trusted);
  if (unpaired && peers.length === 1) {
    openPairModal(unpaired);
    showToast(`Pair with ${unpaired.name} first`);
    return;
  }
  const targets = peers.filter((p) => p.trusted);
  if (!targets.length) {
    showToast('Pair with the selected device(s) first');
    return;
  }

  const label = targets.length === 1 ? targets[0].name : `${targets.length} devices`;
  showToast(`Sending ${filePaths.length} item(s) to ${label}…`);

  const results = await Promise.allSettled(
    targets.map(async (peer) => {
      try {
        return await window.landrop.sendFiles(peer, filePaths);
      } catch (err) {
        const cleanMsg = cleanIpcError(err);
        state.transfers.set(`err:${peer.deviceId}:${Date.now()}`, {
          direction: 'send',
          fileName: `${filePaths.length} item(s)`,
          peerName: peer.name,
          transferredBytes: 0,
          totalBytes: 0,
          done: true,
          error: cleanMsg,
          savedPath: null,
        });
        renderTransfers();
        throw new Error(`${peer.name}: ${cleanMsg}`);
      }
    })
  );

  const succeeded = results.filter((r) => r.status === 'fulfilled').length;
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length === 0) showToast(`Sent to ${label}!`);
  else if (succeeded > 0) showToast(`Sent to ${succeeded}/${targets.length}. Failed — ${failed[0].reason.message}`);
  else showToast(`Send failed — ${failed[0].reason.message}`);
}

function openPairModal(peer) {
  state.pairingPeer = peer;
  $('pair-modal-name').textContent = peer.name;
  $('pair-modal-fp').textContent = peer.fingerprint || 'Verified on connect';
  $('pair-pin-input').value = '';
  $('pair-error').classList.add('hidden');
  $('pair-modal').classList.remove('hidden');
  $('pair-pin-input').focus();
}

function closePairModal() {
  state.pairingPeer = null;
  $('pair-modal').classList.add('hidden');
}

function openNewPoolModal() {
  state.newPoolMode = 'all';
  $('np-mode-all').classList.add('active');
  $('np-mode-tags').classList.remove('active');
  $('new-pool-tags-row').classList.add('hidden');
  $('new-pool-name').value = '';
  $('new-pool-folder').value = '';
  $('new-pool-tags').value = '';
  $('new-pool-modal').classList.remove('hidden');
  $('new-pool-name').focus();
}

/* ==================== BOOTSTRAP ==================== */
async function init() {
  const initial = await window.landrop.getState();
  state.config = initial.config;
  state.platform = initial.platform || 'darwin';
  state.port = initial.port;
  state.addresses = initial.addresses || [];
  state.peers = initial.peers || [];
  state.trustedDevices = initial.trustedDevices || [];
  state.pool = initial.pool;
  state.secrets = initial.secrets || [];
  state.activeSecretId = state.secrets.length ? state.secrets[0].secretId : null;
  state.contextMenu = initial.contextMenu || null;
  state.queuedFiles = initial.queuedFiles || [];

  if (state.platform === 'darwin') {
    document.body.classList.add('platform-mac');
  }

  $('device-name').value = initial.config.deviceName;
  $('device-fingerprint').textContent = initial.fingerprint;
  $('drop-folder-path').textContent = initial.config.dropFolder;
  $('drop-folder-path').title = initial.config.dropFolder;
  $('toggle-auto-accept').checked = Boolean(initial.config.autoAccept);
  $('pairing-pin').textContent = initial.pinState.pin;

  renderBindSelect(initial.addresses, initial.bindAddress || initial.config.bindAddress || '0.0.0.0');
  renderAddresses(initial.addresses, initial.port);
  renderSelfTags();
  renderTrusted();
  renderContextMenuRow();
  renderQueuedFiles();
  renderPeers();
  renderPool();
  renderSecrets();
  setActiveView('drop');

  // 1-second live expiry ticker for Secrets
  setInterval(() => {
    if (!state.secrets.length) return;
    const now = Date.now();
    let expired = false;
    document.querySelectorAll('.seq-secret-timer[data-expires]').forEach((el) => {
      const exp = Number(el.dataset.expires || 0);
      const rem = exp - now;
      if (rem <= 0) expired = true;
      else el.textContent = formatCountdown(rem);
    });
    if (expired) {
      state.secrets = state.secrets.filter((s) => s.expiresAt > now);
      renderSecrets();
    }
  }, 1000);

  // Main process IPC event bindings
  window.landrop.onEvent('peers-updated', (peers) => {
    state.peers = peers;
    renderPeers();
    renderPool();
    renderSecrets();
  });

  window.landrop.onEvent('pool-updated', (poolState) => {
    state.pool = poolState;
    renderPool();
  });

  window.landrop.onEvent('secrets-updated', (list) => {
    state.secrets = list || [];
    const liveIds = new Set(state.secrets.map((s) => s.secretId));
    for (const id of Array.from(state.revealedSecrets.keys())) {
      if (!liveIds.has(id)) state.revealedSecrets.delete(id);
    }
    renderSecrets();
  });

  window.landrop.onEvent('secret-received', (meta) => {
    state.activeSecretId = meta.secretId;
    showToast(`🔒 Received encrypted secret "${meta.label}" from ${meta.fromName}`);
  });

  window.landrop.onEvent('clipboard-cleared', () => {
    $('clipboard-status').textContent = 'Clipboard cleared ✓';
    setTimeout(() => {
      if ($('clipboard-status').textContent === 'Clipboard cleared ✓') {
        $('clipboard-status').textContent = '';
      }
    }, 3000);
  });

  window.landrop.onEvent('queued-files-updated', (items) => {
    state.queuedFiles = items || [];
    if (state.queuedFiles.length > 0 && state.activeView !== 'drop') {
      setActiveView('drop');
    }
    renderQueuedFiles();
    if (state.queuedFiles.length > 0) {
      showToast(`⚡ ${state.queuedFiles.length} item(s) queued — pick device(s) & click Send`);
    }
  });

  window.landrop.onEvent('addresses-updated', (addresses) => {
    renderBindSelect(addresses, $('bind-interface').value);
    renderAddresses(addresses, state.port);
  });

  window.landrop.onEvent('pin-updated', (pinState) => {
    $('pairing-pin').textContent = pinState.pin;
  });

  window.landrop.onEvent('trusted-updated', (list) => {
    state.trustedDevices = list;
    renderTrusted();
  });

  window.landrop.onEvent('transfer-incoming', (t) => {
    if (t.status === 'pending') {
      state.pendingIncoming.set(t.transferId, t);
      renderIncomingRequests();
      showToast(`Incoming transfer from ${t.fromName}`);
    }
  });

  window.landrop.onEvent('transfer-progress', (p) => {
    const key = `recv:${p.transferId}:${p.fileId}`;
    state.transfers.set(key, {
      direction: 'receive',
      fileName: p.fileName,
      peerName: p.fromName,
      transferredBytes: p.receivedBytes,
      totalBytes: p.totalBytes,
      done: Boolean(p.done),
      savedPath: p.savedPath || null,
    });
    renderTransfers();
  });

  window.landrop.onEvent('transfer-completed', (t) => {
    showToast(`Saved ${t.receivedFiles.length} file(s) from ${t.fromName} to Drop Folder`);
  });

  window.landrop.onEvent('send-progress', (p) => {
    const key = `send:${p.transferId}:${p.fileId}`;
    state.transfers.set(key, {
      direction: 'send',
      fileName: p.fileName,
      peerName: p.toName,
      transferredBytes: p.sentBytes,
      totalBytes: p.totalBytes,
      done: Boolean(p.done),
      savedPath: null,
    });
    renderTransfers();
  });

  // Sidebar navigation
  $('nav-drop').addEventListener('click', () => {
    state.activeTagFilter = null;
    setActiveView('drop');
  });
  $('nav-secrets').addEventListener('click', () => setActiveView('secrets'));
  $('nav-settings').addEventListener('click', () => setActiveView('settings'));
  $('btn-sb-new-pool').addEventListener('click', openNewPoolModal);

  // Pairing PIN Sheet Modal
  $('btn-open-pin-sheet').addEventListener('click', () => {
    $('pin-portal-url').textContent = getPortalUrl();
    $('pin-sheet-modal').classList.remove('hidden');
  });
  $('btn-close-pin-sheet').addEventListener('click', () => $('pin-sheet-modal').classList.add('hidden'));
  $('pin-sheet-backdrop').addEventListener('click', () => $('pin-sheet-modal').classList.add('hidden'));
  $('btn-regen-pin').addEventListener('click', async () => {
    const pinState = await window.landrop.regeneratePin();
    $('pairing-pin').textContent = pinState.pin;
    showToast('Generated new Pairing PIN');
  });

  // Toolbar actions
  $('btn-toggle-add-peer').addEventListener('click', () => {
    $('add-peer-bar').classList.toggle('hidden');
    if (!$('add-peer-bar').classList.contains('hidden')) $('manual-host').focus();
  });

  const doRefresh = async () => {
    const res = await window.landrop.refreshDiscovery();
    state.peers = res.peers;
    renderBindSelect(res.addresses, $('bind-interface').value);
    renderAddresses(res.addresses, state.port);
    renderPeers();
    showToast('Network refreshed');
  };
  $('btn-refresh-top').addEventListener('click', doRefresh);
  $('btn-refresh-settings').addEventListener('click', doRefresh);

  $('btn-add-peer').addEventListener('click', async () => {
    const host = $('manual-host').value.trim();
    const port = Number($('manual-port').value) || 53317;
    if (!host) return;
    $('btn-add-peer').disabled = true;
    try {
      const res = await window.landrop.addPeer(host, port, '');
      state.peers = res.peers;
      if (res.peer.trusted) state.selectedPeerIds.add(res.peer.deviceId);
      $('manual-host').value = '';
      $('add-peer-bar').classList.add('hidden');
      renderPeers();
      showToast(`Connected to ${res.peer.name} (${host})`);
    } catch (err) {
      showToast(`Could not reach ${host}:${port} — ${cleanIpcError(err)}`);
    } finally {
      $('btn-add-peer').disabled = false;
    }
  });
  $('manual-host').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('btn-add-peer').click();
  });

  $('btn-select-all').addEventListener('click', () => {
    state.userTouchedSelection = true;
    const allPaired = state.peers.filter((p) => p.trusted);
    const allSelected = allPaired.length > 0 && allPaired.every((p) => state.selectedPeerIds.has(p.deviceId));
    if (allSelected) state.selectedPeerIds.clear();
    else allPaired.forEach((p) => state.selectedPeerIds.add(p.deviceId));
    renderPeers();
  });

  $('btn-pick-files').addEventListener('click', async () => {
    const targets = getSelectedPeers().filter((p) => p.trusted);
    if (!targets.length) {
      showToast('Select at least one paired device first');
      return;
    }
    const paths = await window.landrop.pickFilesToSend();
    if (paths.length) await triggerSendMany(targets, paths);
  });

  $('btn-open-drop-quick').addEventListener('click', () => window.landrop.openDropFolder());

  const dropZone = $('drop-zone');
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
  });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    const paths = extractDroppedPaths(e.dataTransfer);
    if (paths.length) await triggerSendMany(getSelectedPeers(), paths);
  });

  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());

  // Queued files banner actions
  $('btn-clear-queue').addEventListener('click', async () => {
    state.queuedFiles = await window.landrop.clearQueuedFiles();
    renderQueuedFiles();
  });
  $('btn-send-queued').addEventListener('click', async () => {
    const targets = getSelectedPeers().filter((p) => p.trusted);
    if (!targets.length) {
      showToast('Select at least one paired device below first');
      return;
    }
    const paths = (state.queuedFiles || []).map((f) => f.path);
    if (!paths.length) return;
    state.queuedFiles = await window.landrop.clearQueuedFiles();
    renderQueuedFiles();
    await triggerSendMany(targets, paths);
  });

  $('btn-clear-transfers').addEventListener('click', () => {
    for (const [k, v] of state.transfers.entries()) {
      if (v.done) state.transfers.delete(k);
    }
    renderTransfers();
  });

  // Pair Modal
  $('btn-pair-cancel').addEventListener('click', closePairModal);
  $('pair-modal-backdrop').addEventListener('click', closePairModal);
  $('btn-pair-submit').addEventListener('click', async () => {
    if (!state.pairingPeer) return;
    const pin = $('pair-pin-input').value.trim();
    if (pin.length !== 6) {
      $('pair-error').textContent = 'Enter the 6-digit PIN shown on the other device.';
      $('pair-error').classList.remove('hidden');
      return;
    }
    $('btn-pair-submit').disabled = true;
    try {
      const latestPeer = state.peers.find((p) => p.deviceId === state.pairingPeer.deviceId) || state.pairingPeer;
      const res = await window.landrop.pairPeer(latestPeer, pin);
      state.trustedDevices = res.trustedDevices;
      state.peers = res.peers;
      state.selectedPeerIds.add(latestPeer.deviceId);
      renderTrusted();
      renderPeers();
      showToast(`Paired with ${latestPeer.name}!`);
      closePairModal();
    } catch (err) {
      $('pair-error').textContent = cleanIpcError(err);
      $('pair-error').classList.remove('hidden');
    } finally {
      $('btn-pair-submit').disabled = false;
    }
  });
  $('pair-pin-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('btn-pair-submit').click();
  });

  // New Sync Pool Modal
  $('btn-new-pool-cancel').addEventListener('click', () => $('new-pool-modal').classList.add('hidden'));
  $('new-pool-backdrop').addEventListener('click', () => $('new-pool-modal').classList.add('hidden'));
  $('np-mode-all').addEventListener('click', () => {
    state.newPoolMode = 'all';
    $('np-mode-all').classList.add('active');
    $('np-mode-tags').classList.remove('active');
    $('new-pool-tags-row').classList.add('hidden');
  });
  $('np-mode-tags').addEventListener('click', () => {
    state.newPoolMode = 'tags';
    $('np-mode-tags').classList.add('active');
    $('np-mode-all').classList.remove('active');
    $('new-pool-tags-row').classList.remove('hidden');
    $('new-pool-tags').focus();
  });
  $('btn-new-pool-browse').addEventListener('click', async () => {
    const folder = await window.landrop.pickFolder($('new-pool-folder').value.trim() || undefined);
    if (folder) $('new-pool-folder').value = folder;
  });
  $('btn-new-pool-create').addEventListener('click', async () => {
    const name = $('new-pool-name').value.trim() || 'New Pool';
    const folder = $('new-pool-folder').value.trim();
    const tags = $('new-pool-tags').value.split(',').map(normalizeTagInput).filter(Boolean);
    const updated = await window.landrop.poolCreate({
      name,
      folder,
      enabled: true,
      syncMode: state.newPoolMode,
      tags,
    });
    state.pool = updated;
    const list = getPoolsList();
    if (list.length) state.activePoolId = list[list.length - 1].id;
    $('new-pool-modal').classList.add('hidden');
    setActiveView('pool');
    showToast(`Created sync pool "${name}"`);
  });

  // Pool controls
  $('btn-discover-pools').addEventListener('click', async () => {
    state.pool = await window.landrop.poolDiscover();
    renderPool();
    const cnt = (state.pool && state.pool.discoveredPools ? state.pool.discoveredPools.length : 0);
    showToast(cnt ? `Found ${cnt} peer pool(s) ready to join` : 'No new peer pools found');
  });
  $('btn-scope-all').addEventListener('click', async () => {
    const p = getActivePool();
    if (!p) return;
    state.pool = await window.landrop.poolUpdate(p.id, { syncMode: 'all' });
    renderPool();
  });
  $('btn-scope-tags').addEventListener('click', async () => {
    const p = getActivePool();
    if (!p) return;
    state.pool = await window.landrop.poolUpdate(p.id, { syncMode: 'tags' });
    renderPool();
  });
  $('btn-delete-pool').addEventListener('click', async () => {
    const p = getActivePool();
    if (!p || p.id === 'default') return;
    if (!window.confirm(`Remove sync pool "${p.name}"? (Your local files on disk will NOT be deleted.)`)) return;
    state.pool = await window.landrop.poolDelete(p.id);
    state.activePoolId = 'default';
    renderPool();
    showToast(`Removed pool "${p.name}"`);
  });
  $('toggle-pool-sync').addEventListener('change', async (e) => {
    const p = getActivePool();
    if (!p) return;
    const enabled = e.target.checked;
    state.pool = await window.landrop.poolUpdate(p.id, { enabled });
    renderPool();
    showToast(`${p.name}: ${enabled ? 'Sync enabled' : 'Sync paused'}`);
  });
  $('btn-choose-pool-folder').addEventListener('click', async () => {
    const p = getActivePool();
    if (!p) return;
    const updated = await window.landrop.choosePoolFolder(p.id);
    if (updated) {
      state.pool = updated;
      renderPool();
      showToast(`${p.name} folder updated`);
    }
  });
  $('btn-open-pool-folder').addEventListener('click', () => {
    const p = getActivePool();
    if (p) window.landrop.openPoolFolder(p.id);
  });
  $('btn-pool-sync-now').addEventListener('click', async () => {
    const p = getActivePool();
    if (!p) return;
    state.pool = await window.landrop.poolSyncNow(p.id);
    renderPool();
    showToast(`${p.name} sync complete`);
  });
  $('btn-pool-add-files').addEventListener('click', async () => {
    const p = getActivePool();
    if (!p) return;
    state.pool = await window.landrop.poolAddFiles([], p.id);
    renderPool();
  });

  const poolDropZone = $('pool-drop-zone');
  poolDropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    poolDropZone.classList.add('drag-over');
  });
  poolDropZone.addEventListener('dragleave', () => poolDropZone.classList.remove('drag-over'));
  poolDropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    poolDropZone.classList.remove('drag-over');
    const paths = extractDroppedPaths(e.dataTransfer);
    const p = getActivePool();
    if (paths.length && p) {
      state.pool = await window.landrop.poolAddFiles(paths, p.id);
      renderPool();
      showToast(`Added ${paths.length} item(s) to ${p.name}`);
    }
  });

  // Secrets toolbar & composer
  $('btn-new-secret').addEventListener('click', () => {
    state.activeSecretId = null;
    renderSecrets();
    $('secret-label').focus();
  });
  $('btn-toggle-compose-eye').addEventListener('click', () => {
    const inp = $('secret-password');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });
  $('btn-gen-password').addEventListener('click', async () => {
    const pw = await window.landrop.generatePassword(20);
    const inp = $('secret-password');
    inp.value = pw;
    inp.type = 'text';
  });
  document.querySelectorAll('#expiry-chips .seq-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#expiry-chips .seq-seg-btn').forEach((c) => c.classList.remove('active'));
      btn.classList.add('active');
      state.secretTtlSeconds = Number(btn.dataset.ttl) || 300;
    });
  });
  $('btn-send-secret').addEventListener('click', async () => {
    const targets = state.peers.filter((p) => p.trusted && state.secretSelectedPeers.has(p.deviceId));
    if (!targets.length) {
      showToast('Select at least one paired target device');
      return;
    }
    const label = $('secret-label').value.trim() || 'Shared Secret';
    const username = $('secret-username').value.trim();
    const password = $('secret-password').value;
    const note = $('secret-note').value.trim();
    const burnAfterRead = $('secret-burn-toggle').checked;
    if (!password) {
      showToast('Enter a password or click Generate');
      return;
    }

    $('btn-send-secret').disabled = true;
    try {
      const results = await Promise.allSettled(
        targets.map((peer) =>
          window.landrop.sendSecret({
            peer,
            label,
            username,
            password,
            note,
            ttlSeconds: state.secretTtlSeconds,
            burnAfterRead,
          })
        )
      );
      const okCount = results.filter((r) => r.status === 'fulfilled').length;
      if (okCount > 0) {
        $('secret-password').value = '';
        $('secret-password').type = 'password';
        $('secret-label').value = '';
        $('secret-username').value = '';
        $('secret-note').value = '';
        showToast(`🔒 Encrypted secret sent to ${okCount}/${targets.length} device(s)`);
      } else {
        showToast(`Secret send failed: ${cleanIpcError(results[0].reason)}`);
      }
    } finally {
      $('btn-send-secret').disabled = false;
    }
  });

  // Settings actions — Device Name (Edit ✎ → Save → ✓ + ✎)
  const nameInput = $('device-name');
  const btnSaveName = $('btn-save-name');
  const btnEditName = $('btn-edit-name');
  const setDeviceNameMode = (mode) => {
    if (mode === 'edit') {
      nameInput.readOnly = false;
      btnSaveName.textContent = 'Save';
      btnSaveName.classList.remove('hidden', 'saved-tick');
      btnSaveName.disabled = false;
      btnEditName.classList.add('hidden');
      nameInput.focus();
      nameInput.select();
    } else if (mode === 'saved') {
      nameInput.readOnly = true;
      nameInput.blur();
      btnSaveName.textContent = '✓';
      btnSaveName.classList.remove('hidden');
      btnSaveName.classList.add('saved-tick');
      btnSaveName.disabled = true;
      btnEditName.classList.remove('hidden');
    } else {
      nameInput.readOnly = true;
      nameInput.blur();
      btnSaveName.classList.add('hidden');
      btnSaveName.classList.remove('saved-tick');
      btnSaveName.disabled = false;
      btnEditName.classList.remove('hidden');
    }
  };
  setDeviceNameMode('view');

  const saveDeviceName = async () => {
    if (nameInput.readOnly) return;
    const name = nameInput.value.trim();
    if (!name) return;
    try {
      await window.landrop.updateSettings({ deviceName: name });
      if (state.config) state.config.deviceName = name;
      setDeviceNameMode('saved');
      renderSidebar();
      showToast(`Renamed device to "${name}"`);
    } catch (err) {
      showToast(`Failed to rename: ${cleanIpcError(err)}`);
    }
  };
  btnEditName.addEventListener('click', () => setDeviceNameMode('edit'));
  btnSaveName.addEventListener('click', saveDeviceName);
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveDeviceName();
    if (e.key === 'Escape' && !nameInput.readOnly) {
      if (state.config) nameInput.value = state.config.deviceName;
      setDeviceNameMode('view');
    }
  });

  // Self Device Tags
  const addSelfTag = async () => {
    const inp = $('self-tag-input');
    const clean = normalizeTagInput(inp.value);
    if (!clean) return;
    const current = (state.config && Array.isArray(state.config.deviceTags)) ? state.config.deviceTags : [];
    if (current.includes(clean)) {
      inp.value = '';
      return;
    }
    const res = await window.landrop.setDeviceTags([...current, clean]);
    if (state.config) state.config.deviceTags = res.deviceTags || [...current, clean];
    inp.value = '';
    renderSelfTags();
    renderPool();
    showToast(`Added tag #${clean} (broadcast to peers)`);
  };
  $('btn-add-self-tag').addEventListener('click', addSelfTag);
  $('self-tag-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addSelfTag();
  });

  // Bind interface
  $('bind-interface').addEventListener('change', async (e) => {
    const bindAddress = e.target.value;
    try {
      const updated = await window.landrop.updateSettings({ bindAddress });
      state.config = updated;
      if (updated.addresses) {
        renderBindSelect(updated.addresses, updated.activeBindAddress || bindAddress);
        renderAddresses(updated.addresses, state.port);
      }
      if (updated.peers) {
        state.peers = updated.peers;
        renderPeers();
      }
      const active = updated.activeBindAddress || bindAddress;
      showToast(active === '0.0.0.0' ? `Listening on all interfaces (:${state.port})` : `Bound strictly to ${active}:${state.port}`);
    } catch (err) {
      showToast(`Failed to bind interface: ${cleanIpcError(err)}`);
    }
  });

  $('btn-copy-fingerprint').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('device-fingerprint').textContent || '');
      showToast('TLS fingerprint copied');
    } catch {
      showToast('Copy failed');
    }
  });

  $('btn-choose-folder').addEventListener('click', async () => {
    const folder = await window.landrop.chooseDropFolder();
    if (folder) {
      $('drop-folder-path').textContent = folder;
      $('drop-folder-path').title = folder;
      showToast('Drop folder updated');
    }
  });
  $('btn-open-folder').addEventListener('click', () => window.landrop.openDropFolder());

  $('toggle-auto-accept').addEventListener('change', async (e) => {
    await window.landrop.updateSettings({ autoAccept: e.target.checked });
    showToast(e.target.checked ? 'Auto-save enabled' : 'Confirmation required before saving');
  });

  $('toggle-ctx-menu').addEventListener('change', async (e) => {
    try {
      if (e.target.checked) {
        state.contextMenu = await window.landrop.installContextMenu();
        const tip =
          state.contextMenu && state.contextMenu.platform === 'Windows'
            ? 'Installed! Right-click any file → Send via lanDrop (or Send to → lanDrop)'
            : 'Installed! Right-click any file → Quick Actions → Send via lanDrop';
        showToast(tip);
      } else {
        state.contextMenu = await window.landrop.uninstallContextMenu();
        showToast('Removed "Send via lanDrop" from right-click menu');
      }
      renderContextMenuRow();
    } catch (err) {
      renderContextMenuRow();
      showToast(`Failed: ${cleanIpcError(err)}`);
    }
  });
}

init();
