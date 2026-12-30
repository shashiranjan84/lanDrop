'use strict';

const state = {
  config: null,
  port: 53317,
  peers: [],
  trustedDevices: [],
  selectedPeerIds: new Set(),
  userTouchedSelection: false,
  pairingPeer: null,
  pendingIncoming: new Map(),
  transfers: new Map(), // key: `${direction}:${transferId}:${fileId}`
  pool: null,
  activePoolId: 'default',
  secrets: [],
  revealedSecrets: new Map(), // secretId -> { username, password, note, hideAt }
  secretSelectedPeers: new Set(),
  secretTtlSeconds: 300,
  contextMenu: null,
  queuedFiles: [],
  activeTab: 'drop',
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

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

function getSelectedPeers() {
  return state.peers.filter((p) => state.selectedPeerIds.has(p.deviceId));
}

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
  if (sel.value !== current) {
    sel.value = '0.0.0.0';
  }
}

function renderAddresses(addresses, port) {
  const container = $('network-addresses');
  if (!addresses || !addresses.length) {
    container.innerHTML = '<div class="empty-sm">No active network interfaces</div>';
    return;
  }
  container.innerHTML = addresses
    .map(
      (a) => `
      <div class="addr-chip">
        <span class="mono-sm">${a.address}:${port}</span>
        <span class="addr-tag ${a.type}">${a.type === 'tailscale' ? 'Tailscale' : 'LAN'}</span>
      </div>`
    )
    .join('');
}

function renderTrusted() {
  $('trusted-count').textContent = String(state.trustedDevices.length);
  const container = $('trusted-list');
  if (!state.trustedDevices.length) {
    container.innerHTML = '<div class="empty-sm">No paired devices yet</div>';
    return;
  }
  container.innerHTML = '';
  for (const d of state.trustedDevices) {
    const row = document.createElement('div');
    row.className = 'trusted-item';
    row.innerHTML = `
      <div class="trusted-meta">
        <strong>${escapeHtml(d.name)}</strong>
        <small>${escapeHtml(d.platform || 'Device')}</small>
      </div>
      <button class="btn-danger">Revoke</button>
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

function normalizeTagInput(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^#+/, '')
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 24);
}

function getAllKnownTagGroups() {
  const map = new Map(); // tag -> paired online peers[]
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
  const pools = state.pool && Array.isArray(state.pool.pools) ? state.pool.pools : [];
  for (const p of pools) {
    for (const t of p.tags || []) set.add(t);
  }
  return Array.from(set).sort();
}

function renderSelfTags() {
  const wrap = $('self-tags-list');
  if (!wrap) return;
  const tags = (state.config && Array.isArray(state.config.deviceTags)) ? state.config.deviceTags : [];
  if (!tags.length) {
    wrap.innerHTML = '<span class="empty-sm" style="font-size:11px">No tags yet (e.g. #work, #personal)</span>';
    return;
  }
  wrap.innerHTML = '';
  for (const t of tags) {
    const chip = document.createElement('span');
    chip.className = 'tag-chip';
    chip.innerHTML = `#${escapeHtml(t)} <button title="Remove #${escapeHtml(t)}">×</button>`;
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

function renderDropTagGroups() {
  const bar = $('drop-tag-groups');
  if (!bar) return;
  const groups = getAllKnownTagGroups();
  if (!groups.length) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  bar.innerHTML = '<span class="tag-group-label">Groups (click or drop file on tag):</span>';

  for (const [tag, members] of groups) {
    const allSelected = members.length > 0 && members.every((p) => state.selectedPeerIds.has(p.deviceId));
    const pill = document.createElement('button');
    pill.className = `tag-group-pill${allSelected ? ' active' : ''}`;
    pill.textContent = `#${tag} (${members.length})`;
    pill.title = `Click to select ${members.map((m) => m.name).join(', ')} — or drag files here to send to #${tag}`;

    pill.addEventListener('click', () => {
      state.userTouchedSelection = true;
      state.selectedPeerIds = new Set(members.map((m) => m.deviceId));
      renderPeers();
      showToast(`Selected #${tag} group (${members.map((m) => m.name).join(', ')})`);
    });

    // Drop files directly onto a #tag group pill -> send immediately to EVERY online paired device in that group!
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
  renderDropTagGroups();
  const grid = $('peers-grid');
  if (!state.peers.length) {
    grid.innerHTML = `
      <div class="empty-state">
        Scanning local network for lanDrop devices…<br />
        <span>On Tailscale / VPN? Enter the peer's <code>100.x.y.z</code> IP above.</span>
      </div>`;
    updateDropZoneLabels();
    return;
  }

  // Prune offline devices from selection
  const liveIds = new Set(state.peers.map((p) => p.deviceId));
  for (const id of Array.from(state.selectedPeerIds)) {
    if (!liveIds.has(id)) state.selectedPeerIds.delete(id);
  }
  if (!state.userTouchedSelection && state.selectedPeerIds.size === 0) {
    const firstPaired = state.peers.find((p) => p.trusted);
    if (firstPaired) state.selectedPeerIds.add(firstPaired.deviceId);
  }

  grid.innerHTML = '';
  for (const peer of state.peers) {
    const isSelected = state.selectedPeerIds.has(peer.deviceId);
    const card = document.createElement('div');
    card.className = `peer-card${isSelected ? ' selected' : ''}`;
    card.innerHTML = `
      <div class="peer-top">
        <div>
          <div class="peer-name">${escapeHtml(peer.name)}</div>
          <div class="peer-sub">${escapeHtml(peer.platform)} · ${escapeHtml(peer.host)}:${peer.port}</div>
        </div>
        ${peer.trusted ? '<div class="peer-check">✓</div>' : ''}
      </div>
      <div class="peer-badges">
        <span class="pill ${peer.trusted ? 'paired' : 'unpaired'}">
          ${peer.trusted ? '✓ Paired (TLS)' : 'Needs PIN'}
        </span>
        <span class="pill ${peer.source === 'tailscale' ? 'tailscale' : ''}">
          ${peer.source === 'tailscale' ? 'Tailscale / VPN' : peer.source.toUpperCase()}
        </span>
      </div>
      <div class="tag-chips peer-tags-row" style="margin-bottom:0">
        ${(peer.selfTags || []).map((t) => `<span class="tag-chip" title="Broadcast by ${escapeHtml(peer.name)}">#${escapeHtml(t)}</span>`).join('')}
        ${(peer.localTags || []).map((t) => `<span class="tag-chip local" data-rm-local="${escapeHtml(t)}" title="Local tag added on this machine">#${escapeHtml(t)} <button type="button">×</button></span>`).join('')}
        ${peer.trusted ? '<button type="button" class="tag-add-btn">+ tag</button>' : ''}
      </div>
      <div>
        ${
          peer.trusted
            ? `<span class="hint" style="margin:0">${isSelected ? 'Selected for batch drop · click to deselect' : 'Click to select or drop files directly'}</span>`
            : '<button class="btn-primary btn-sm pair-btn">Pair with PIN</button>'
        }
      </div>
    `;

    card.addEventListener('click', (e) => {
      if (e.target.closest('.peer-tags-row')) return;
      if (!peer.trusted) {
        openPairModal(peer);
        return;
      }
      state.userTouchedSelection = true;
      if (state.selectedPeerIds.has(peer.deviceId)) {
        state.selectedPeerIds.delete(peer.deviceId);
      } else {
        state.selectedPeerIds.add(peer.deviceId);
      }
      renderPeers();
    });

    card.querySelectorAll('.tag-chip.local button').forEach((rmBtn) => {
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

    const addTagBtn = card.querySelector('.tag-add-btn');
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

    // Dropping onto a specific peer card ALWAYS sends only to that device,
    // even when multiple devices are checked for batch drops in the main drop zone.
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
      if (paths.length) {
        await triggerSendMany([peer], paths);
      }
    });

    grid.appendChild(card);
  }
  updateDropZoneLabels();
}

function renderContextMenuCard() {
  const cm = state.contextMenu;
  const card = $('os-integration-card');
  if (!card || !cm || !cm.supported) {
    if (card) card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  const pill = $('ctx-menu-status');
  pill.textContent = cm.installed ? 'Enabled ✓' : 'Off';
  pill.className = `pill ${cm.installed ? 'paired' : ''}`;
  $('ctx-menu-hint').textContent =
    cm.platform === 'macOS'
      ? 'Adds "Send via lanDrop" to Finder Right-Click → Quick Actions.'
      : 'Adds "Send via lanDrop" to Explorer Right-Click & "Send to" menu.';
  $('btn-toggle-ctx-menu').textContent = cm.installed
    ? 'Remove Right-Click Menu'
    : `Enable ${cm.label}`;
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
    $('selected-peer-indicator').textContent = 'Select one or more devices';
    $('drop-zone-title').textContent = 'Drag & Drop files or folders here';
    $('drop-zone-subtitle').textContent = 'Click one or more paired devices above, or drop files directly onto any card.';
  } else if (selected.length === 1) {
    const p = selected[0];
    $('selected-peer-indicator').textContent = `Target: ${p.name} (${p.host})`;
    $('drop-zone-title').textContent = `Drop files here to send to ${p.name}`;
    $('drop-zone-subtitle').textContent = 'Encrypted in transit via TLS · Saved straight to their Drop Folder.';
  } else {
    const names = selected.map((p) => p.name).join(', ');
    $('selected-peer-indicator').textContent = `Targets (${selected.length}): ${names}`;
    $('drop-zone-title').textContent = `Drop files here to send to ${selected.length} devices`;
    $('drop-zone-subtitle').textContent = `Sending in parallel over TLS to: ${names}`;
  }
}

function renderIncomingRequests() {
  const container = $('incoming-requests');
  container.innerHTML = '';
  for (const req of state.pendingIncoming.values()) {
    const totalSize = req.files.reduce((sum, f) => sum + (f.size || 0), 0);
    const banner = document.createElement('div');
    banner.className = 'incoming-banner';
    banner.innerHTML = `
      <div>
        <strong>${escapeHtml(req.fromName)}</strong> wants to send
        <strong>${req.files.length} file${req.files.length > 1 ? 's' : ''}</strong>
        (${formatBytes(totalSize)})
      </div>
      <div class="incoming-actions">
        <button class="btn-secondary btn-sm btn-decline">Decline</button>
        <button class="btn-primary btn-sm btn-accept">Accept &amp; Save</button>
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
    list.innerHTML = '<div class="empty-sm">No transfers yet. Drop a file to start!</div>';
    return;
  }

  list.innerHTML = '';
  for (const [key, item] of entries) {
    const pct = item.totalBytes > 0 ? Math.min(100, Math.round((item.transferredBytes / item.totalBytes) * 100)) : item.done ? 100 : 0;
    const row = document.createElement('div');
    row.className = 'transfer-row';
    const arrow = item.direction === 'send' ? `↑ To ${item.peerName}` : `↓ From ${item.peerName}`;
    const statusHtml = item.error
      ? `<span class="error-text">✗ ${escapeHtml(item.error)}</span>`
      : `<span class="peer-sub">${formatBytes(item.transferredBytes)} / ${formatBytes(item.totalBytes)} (${pct}%)</span>`;
    row.innerHTML = `
      <div class="transfer-top">
        <div>
          <strong>${escapeHtml(item.fileName)}</strong>
          <span class="peer-sub"> · ${escapeHtml(arrow)}</span>
        </div>
        <div>
          ${statusHtml}
          ${item.savedPath ? '<button class="btn-link reveal-btn">Show</button><button class="btn-link btn-link-danger delete-btn">Delete</button>' : ''}
        </div>
      </div>
      <div class="progress-track">
        <div class="progress-fill ${item.error ? 'failed' : item.done ? 'done' : ''}" style="width: ${item.error ? 100 : pct}%"></div>
      </div>
    `;
    const revealBtn = row.querySelector('.reveal-btn');
    if (revealBtn) {
      revealBtn.addEventListener('click', () => window.landrop.revealFile(item.savedPath));
    }
    const deleteBtn = row.querySelector('.delete-btn');
    if (deleteBtn) {
      deleteBtn.addEventListener('click', async () => {
        try {
          await window.landrop.deleteFile(item.savedPath);
          state.transfers.delete(key);
          renderTransfers();
          showToast(`Deleted "${item.fileName}"`);
        } catch (err) {
          const msg = String(err?.message || err).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
          showToast(`Delete failed: ${msg}`);
        }
      });
    }
    list.appendChild(row);
  }
}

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
        const cleanMsg = String(err?.message || err || 'Unknown error').replace(
          /^Error invoking remote method '[^']+':\s*(Error:\s*)?/i,
          ''
        );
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
  if (failed.length === 0) {
    showToast(`Sent to ${label}!`);
  } else if (succeeded > 0) {
    showToast(`Sent to ${succeeded}/${targets.length}. Failed — ${failed[0].reason.message}`);
  } else {
    showToast(`Send failed — ${failed[0].reason.message}`);
  }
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

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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

function renderPool() {
  const allPools = getPoolsList();
  const pool = getActivePool();
  if (!pool) return;

  const enabledPools = allPools.filter((p) => p.enabled);
  const anySyncing = allPools.some((p) => p.syncing);
  const totalFilesAll = enabledPools.reduce((s, p) => s + (p.files ? p.files.length : 0), 0);

  const badge = $('pool-tab-badge');
  if (badge) {
    badge.textContent = anySyncing
      ? 'SYNCING'
      : enabledPools.length > 1
        ? `${enabledPools.length} ON`
        : enabledPools.length === 1
          ? `ON · ${totalFilesAll}`
          : 'OFF';
    badge.className = `tab-badge${enabledPools.length > 0 ? ' on' : ''}`;
  }

  // Render Pool Switcher Pills
  const pillsBar = $('pool-pills-bar');
  if (pillsBar) {
    pillsBar.innerHTML = '';
    for (const p of allPools) {
      const btn = document.createElement('button');
      btn.className = `pool-pill${p.id === pool.id ? ' active' : ''}`;
      const scopeTxt =
        p.syncMode === 'tags' && p.tags && p.tags.length
          ? p.tags.map((t) => `#${t}`).join(' ')
          : 'All Paired';
      btn.innerHTML = `
        <span class="pool-dot${p.enabled ? ' on' : ''}"></span>
        <span class="pool-pill-meta">
          <strong>${escapeHtml(p.name || p.id)}</strong>
          <small>${escapeHtml(scopeTxt)} · ${(p.files || []).length} file${(p.files || []).length === 1 ? '' : 's'}</small>
        </span>
      `;
      btn.addEventListener('click', () => {
        state.activePoolId = p.id;
        renderPool();
      });
      pillsBar.appendChild(btn);
    }
  }

  // Active Pool header & config
  if ($('active-pool-title')) $('active-pool-title').textContent = pool.name || 'Default Pool';
  if ($('active-pool-id-pill')) $('active-pool-id-pill').textContent = `id: ${pool.id}`;
  if ($('btn-delete-pool')) $('btn-delete-pool').classList.toggle('hidden', pool.id === 'default');
  if ($('pool-files-heading')) $('pool-files-heading').textContent = `Files in ${pool.name || 'Pool'}`;

  $('toggle-pool-sync').checked = Boolean(pool.enabled);
  $('pool-sync-label').textContent = pool.enabled ? '● Sync ON' : '○ Sync OFF';
  $('pool-folder-path').textContent = pool.poolFolder || pool.folder || '—';
  $('pool-folder-path').title = pool.poolFolder || pool.folder || '';
  $('pool-stats-pill').textContent = `${(pool.files || []).length} file${(pool.files || []).length === 1 ? '' : 's'} · ${formatBytes(pool.totalBytes)}`;

  // Tag-Based Sync Scope controls
  const isTagMode = pool.syncMode === 'tags';
  if ($('btn-scope-all')) $('btn-scope-all').classList.toggle('active', !isTagMode);
  if ($('btn-scope-tags')) $('btn-scope-tags').classList.toggle('active', isTagMode);
  const scopeWrap = $('pool-scope-tags-wrap');
  if (scopeWrap) {
    scopeWrap.classList.toggle('hidden', !isTagMode);
    if (isTagMode) {
      const knownTags = getAllKnownTagNames();
      const poolTags = new Set(pool.tags || []);
      scopeWrap.innerHTML = '';
      for (const t of knownTags) {
        const tb = document.createElement('button');
        tb.className = `scope-tag-toggle${poolTags.has(t) ? ' active' : ''}`;
        tb.textContent = `#${t}`;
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
      addCustom.className = 'tag-add-btn';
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
  }

  // Discovered Peer Pools (Auto-discovered 1-click Join)
  const discovered = (state.pool && Array.isArray(state.pool.discoveredPools)) ? state.pool.discoveredPools : [];
  const discSection = $('discovered-pools-section');
  const discList = $('discovered-pools-list');
  if (discSection && discList) {
    discSection.classList.toggle('hidden', discovered.length === 0);
    if ($('discovered-pools-pill')) $('discovered-pools-pill').textContent = `${discovered.length} available`;
    discList.innerHTML = '';
    for (const dp of discovered) {
      const row = document.createElement('div');
      row.className = 'transfer-row';
      const tagBadges = (dp.tags || []).map((t) => `<span class="tag-chip">#${escapeHtml(t)}</span>`).join(' ');
      row.innerHTML = `
        <div class="transfer-top">
          <div>
            <strong>${escapeHtml(dp.name || dp.id)}</strong>
            <span class="peer-sub"> · from ${escapeHtml(dp.fromName || 'peer')} · ${dp.fileCount || 0} file(s) (${formatBytes(dp.totalBytes || 0)})</span>
            ${tagBadges ? `<div class="tag-chips" style="margin:4px 0 0">${tagBadges}</div>` : ''}
          </div>
          <button class="btn-primary btn-sm btn-join-pool">Join &amp; Pick Folder</button>
        </div>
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
  }

  // Pool Peers list (paired peers matching this pool's tag scope)
  const peersEl = $('pool-peers-list');
  const pairedPeers = state.peers.filter((p) => p.trusted);
  const excluded = new Set(pool.excludedPeers || []);
  const statusMap = new Map((pool.peerStatuses || []).map((s) => [s.deviceId, s]));

  if (!pairedPeers.length) {
    peersEl.innerHTML = '<div class="empty-sm">No paired devices online yet</div>';
  } else {
    peersEl.innerHTML = '';
    for (const peer of pairedPeers) {
      const st = statusMap.get(peer.deviceId);
      const isIncluded = !excluded.has(peer.deviceId);
      const matchesTags =
        !isTagMode ||
        !(pool.tags && pool.tags.length) ||
        (peer.tags || []).some((t) => pool.tags.includes(t));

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
      label.className = 'pool-peer-chip';
      if (!matchesTags) label.style.opacity = '0.55';
      label.innerHTML = `
        <div>
          <strong>${escapeHtml(peer.name)}</strong>
          <div class="peer-sub">${escapeHtml(peer.platform)} · ${escapeHtml(statusText)}</div>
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

  // Live Pool Delta/Resume Transfer Progress Banner
  const activeEl = $('pool-active-transfer');
  if (activeEl) {
    const t = pool.activeTransfer;
    if (t && t.relPath) {
      const doneBytes = (t.transferredBytes || 0) + (t.reusedBytes || 0);
      const total = Math.max(1, t.totalBytes || doneBytes);
      const pct = Math.min(100, Math.round((doneBytes / total) * 100));
      const reusedPct = t.reusedBytes > 0 ? Math.round((t.reusedBytes / total) * 100) : 0;
      const modeLabel = t.resumed ? 'Resumed Delta' : t.mode === 'delta' ? 'FastCDC Delta' : 'Streaming';
      activeEl.classList.remove('hidden');
      activeEl.innerHTML = `
        <div class="transfer-top">
          <div>
            <strong>↻ ${escapeHtml(t.relPath)}</strong>
            <span class="peer-sub"> · from ${escapeHtml(t.peerName || 'peer')} · ${modeLabel}</span>
          </div>
          <span class="peer-sub">${formatBytes(doneBytes)} / ${formatBytes(total)} (${pct}%${reusedPct > 0 ? ` · ${reusedPct}% reused` : ''})</span>
        </div>
        <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
      `;
    } else {
      activeEl.classList.add('hidden');
    }
  }

  // Pool Files list
  const filesEl = $('pool-files-list');
  const files = pool.files || [];
  if (!files.length) {
    filesEl.innerHTML = '<div class="empty-sm">Pool folder is empty. Enable Sync and add files to share across your devices.</div>';
  } else {
    filesEl.innerHTML = '';
    for (const f of files) {
      const row = document.createElement('div');
      row.className = 'transfer-row';
      row.innerHTML = `
        <div class="transfer-top">
          <div>
            <strong>${escapeHtml(f.relPath)}</strong>
            <span class="peer-sub"> · from ${escapeHtml(f.originName || 'local')}</span>
          </div>
          <div>
            <span class="peer-sub">${formatBytes(f.size)}</span>
            <button class="btn-link pool-show-btn">Show</button>
            <button class="btn-link btn-link-danger pool-del-btn">Delete</button>
          </div>
        </div>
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

function formatCountdown(msRemaining) {
  const sec = Math.max(0, Math.ceil(msRemaining / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function renderSecrets() {
  const badge = $('secrets-tab-badge');
  if (badge) {
    badge.textContent = String(state.secrets.length);
    badge.className = `tab-badge${state.secrets.length > 0 ? ' on' : ''}`;
  }

  // Tag group quick-select for Secrets
  const secTagWrap = $('secret-tag-groups');
  if (secTagWrap) {
    const groups = getAllKnownTagGroups();
    secTagWrap.classList.toggle('hidden', groups.length === 0);
    secTagWrap.innerHTML = '';
    for (const [tag, members] of groups) {
      const btn = document.createElement('button');
      btn.className = 'tag-group-pill';
      btn.textContent = `#${tag} (${members.length})`;
      btn.addEventListener('click', () => {
        state.secretSelectedPeers = new Set(members.map((m) => m.deviceId));
        renderSecrets();
        showToast(`Selected #${tag} group for secret`);
      });
      secTagWrap.appendChild(btn);
    }
  }

  // Target device pills for composing a secret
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
    peersWrap.innerHTML = '<div class="empty-sm">No paired devices online yet</div>';
  } else {
    peersWrap.innerHTML = '';
    for (const peer of pairedPeers) {
      const checked = state.secretSelectedPeers.has(peer.deviceId);
      const pill = document.createElement('label');
      pill.className = `secret-peer-pill${checked ? ' checked' : ''}`;
      pill.innerHTML = `<input type="checkbox" ${checked ? 'checked' : ''} /> <span>${escapeHtml(peer.name)} (${escapeHtml(peer.platform)})</span>`;
      pill.querySelector('input').addEventListener('change', (e) => {
        if (e.target.checked) state.secretSelectedPeers.add(peer.deviceId);
        else state.secretSelectedPeers.delete(peer.deviceId);
        renderSecrets();
      });
      peersWrap.appendChild(pill);
    }
  }

  // Received Secrets Vault list
  const list = $('secrets-vault-list');
  if (!state.secrets.length) {
    list.innerHTML = '<div class="empty-sm">No active secrets in memory. Received passwords auto-expire and never touch disk.</div>';
    return;
  }

  const now = Date.now();
  list.innerHTML = '';
  for (const s of state.secrets) {
    const remaining = Math.max(0, s.expiresAt - now);
    const revealed = state.revealedSecrets.get(s.secretId);
    const isRevealed = Boolean(revealed && revealed.hideAt > now);
    if (revealed && !isRevealed) {
      state.revealedSecrets.delete(s.secretId);
    }

    const card = document.createElement('div');
    card.className = 'secret-item-card';
    card.innerHTML = `
      <div class="secret-item-head">
        <div>
          <strong>${escapeHtml(s.label)}</strong>
          <span class="peer-sub"> · from ${escapeHtml(s.fromName)}</span>
        </div>
        <div class="peer-badges">
          ${s.burnAfterRead ? '<span class="pill burn">🔥 Burn after read</span>' : ''}
          <span class="pill timer" data-expires="${s.expiresAt}">⏱ ${formatCountdown(remaining)}</span>
        </div>
      </div>
      ${
        isRevealed && revealed.username
          ? `<div class="peer-sub">Username: <code class="mono-sm">${escapeHtml(revealed.username)}</code></div>`
          : s.hasUsername
            ? '<div class="peer-sub">Username: <code class="mono-sm">••••••••</code> (unlock to view)</div>'
            : ''
      }
      <div class="secret-value-box">
        <span class="secret-text">${isRevealed ? escapeHtml(revealed.password) : '••••••••••••••••'}</span>
        <div class="secret-actions">
          <button class="btn-secondary btn-sm btn-reveal">${isRevealed ? 'Hide' : '👁 Reveal'}</button>
          <button class="btn-primary btn-sm btn-copy">Copy</button>
          <button class="btn-danger btn-burn">Burn Now</button>
        </div>
      </div>
      ${isRevealed && revealed.note ? `<div class="peer-sub">Note: ${escapeHtml(revealed.note)}</div>` : ''}
    `;

    card.querySelector('.btn-reveal').addEventListener('click', async () => {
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
        showToast(
          unlocked.burnAfterRead
            ? 'Secret revealed — will auto-burn in 15s'
            : 'Secret revealed — auto-hides in 15s'
        );
        setTimeout(() => {
          if (state.revealedSecrets.has(s.secretId)) {
            state.revealedSecrets.delete(s.secretId);
            renderSecrets();
          }
        }, hideMs + 100);
      } catch (err) {
        const msg = String(err?.message || err).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
        showToast(msg);
      }
    });

    card.querySelector('.btn-copy').addEventListener('click', async () => {
      try {
        const res = await window.landrop.unlockSecret(s.secretId, 'copy');
        if (res.secrets) state.secrets = res.secrets;
        if (res.burned) state.revealedSecrets.delete(s.secretId);
        renderSecrets();
        $('clipboard-status').textContent = 'Clipboard auto-clears in 30s';
        showToast(
          res.burned
            ? 'Copied to clipboard (clears in 30s) & burned secret!'
            : 'Copied to clipboard — auto-clears in 30s'
        );
      } catch (err) {
        const msg = String(err?.message || err).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
        showToast(msg);
      }
    });

    card.querySelector('.btn-burn').addEventListener('click', async () => {
      state.revealedSecrets.delete(s.secretId);
      state.secrets = await window.landrop.burnSecret(s.secretId);
      renderSecrets();
      showToast(`Burned "${s.label}" from memory`);
    });

    list.appendChild(card);
  }
}

function setActiveTab(tab) {
  state.activeTab = tab;
  $('tab-panel-drop').classList.toggle('hidden', tab !== 'drop');
  $('tab-panel-pool').classList.toggle('hidden', tab !== 'pool');
  $('tab-panel-secrets').classList.toggle('hidden', tab !== 'secrets');
  $('tab-btn-drop').classList.toggle('active', tab === 'drop');
  $('tab-btn-pool').classList.toggle('active', tab === 'pool');
  $('tab-btn-secrets').classList.toggle('active', tab === 'secrets');
}

async function init() {
  const initial = await window.landrop.getState();
  state.config = initial.config;
  state.port = initial.port;
  state.peers = initial.peers;
  state.trustedDevices = initial.trustedDevices;
  state.pool = initial.pool;
  state.secrets = initial.secrets || [];
  state.contextMenu = initial.contextMenu || null;
  state.queuedFiles = initial.queuedFiles || [];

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
  renderPeers();
  renderPool();
  renderSecrets();
  renderContextMenuCard();
  renderQueuedFiles();

  // Live 1-second expiry countdown ticker for active secrets
  setInterval(() => {
    if (!state.secrets.length) return;
    const now = Date.now();
    let needsFullRender = false;
    document.querySelectorAll('#secrets-vault-list .pill.timer').forEach((el) => {
      const exp = Number(el.dataset.expires || 0);
      const rem = exp - now;
      if (rem <= 0) needsFullRender = true;
      else el.textContent = `⏱ ${formatCountdown(rem)}`;
    });
    if (needsFullRender) {
      state.secrets = state.secrets.filter((s) => s.expiresAt > now);
      renderSecrets();
    }
  }, 1000);

  // Event listeners from main process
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
    if (state.queuedFiles.length > 0 && state.activeTab !== 'drop') {
      setActiveTab('drop');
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

  // UI actions — Device Name (Edit ✎ → Save → ✓ + ✎)
  const nameInput = $('device-name');
  const btnSaveName = $('btn-save-name');
  const btnEditName = $('btn-edit-name');

  const setDeviceNameMode = (mode) => {
    // mode: 'view' | 'edit' | 'saved'
    if (mode === 'edit') {
      nameInput.readOnly = false;
      btnSaveName.textContent = 'Save';
      btnSaveName.classList.remove('hidden', 'btn-saved-tick');
      btnSaveName.disabled = false;
      btnEditName.classList.add('hidden');
      nameInput.focus();
      nameInput.select();
    } else if (mode === 'saved') {
      nameInput.readOnly = true;
      nameInput.blur();
      btnSaveName.textContent = '✓';
      btnSaveName.classList.remove('hidden');
      btnSaveName.classList.add('btn-saved-tick');
      btnSaveName.disabled = true;
      btnEditName.classList.remove('hidden');
    } else {
      nameInput.readOnly = true;
      nameInput.blur();
      btnSaveName.classList.add('hidden');
      btnSaveName.classList.remove('btn-saved-tick');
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
      showToast(`Renamed device to "${name}"`);
    } catch (err) {
      showToast(`Failed to rename: ${err?.message || err}`);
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
      showToast(
        active === '0.0.0.0'
          ? `Listening on all interfaces (:${state.port})`
          : `Bound strictly to ${active}:${state.port}`
      );
    } catch (err) {
      showToast(`Failed to bind interface: ${err.message}`);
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

  $('btn-regen-pin').addEventListener('click', async () => {
    const pinState = await window.landrop.regeneratePin();
    $('pairing-pin').textContent = pinState.pin;
  });

  $('btn-refresh').addEventListener('click', async () => {
    const res = await window.landrop.refreshDiscovery();
    state.peers = res.peers;
    renderBindSelect(res.addresses, $('bind-interface').value);
    renderAddresses(res.addresses, state.port);
    renderPeers();
    showToast('Network refreshed');
  });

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
      renderPeers();
      showToast(`Connected to ${res.peer.name} (${host})`);
    } catch (err) {
      showToast(`Could not reach ${host}:${port} — ${err.message}`);
    } finally {
      $('btn-add-peer').disabled = false;
    }
  });

  $('btn-select-all').addEventListener('click', () => {
    state.userTouchedSelection = true;
    const allPaired = state.peers.filter((p) => p.trusted);
    const allSelected = allPaired.length > 0 && allPaired.every((p) => state.selectedPeerIds.has(p.deviceId));
    if (allSelected) {
      state.selectedPeerIds.clear();
    } else {
      allPaired.forEach((p) => state.selectedPeerIds.add(p.deviceId));
    }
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

  // Main drag & drop zone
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
    if (paths.length) {
      await triggerSendMany(getSelectedPeers(), paths);
    }
  });

  // Prevent Electron from navigating if user drops outside drop zone
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());

  // Pair modal
  $('btn-pair-cancel').addEventListener('click', closePairModal);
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
      $('pair-error').textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
      $('pair-error').classList.remove('hidden');
    } finally {
      $('btn-pair-submit').disabled = false;
    }
  });

  $('btn-clear-transfers').addEventListener('click', () => {
    for (const [k, v] of state.transfers.entries()) {
      if (v.done) state.transfers.delete(k);
    }
    renderTransfers();
  });

  // Right-Click OS Integration toggle & Queued Files actions
  $('btn-toggle-ctx-menu').addEventListener('click', async () => {
    try {
      if (state.contextMenu && state.contextMenu.installed) {
        state.contextMenu = await window.landrop.uninstallContextMenu();
        showToast('Removed "Send via lanDrop" from right-click menu');
      } else {
        state.contextMenu = await window.landrop.installContextMenu();
        const tip =
          state.contextMenu && state.contextMenu.platform === 'Windows'
            ? 'Installed! Right-click any file → Send via lanDrop (or Send to → lanDrop)'
            : 'Installed! Right-click any file → Quick Actions → Send via lanDrop';
        showToast(tip);
      }
      renderContextMenuCard();
    } catch (err) {
      const msg = String(err?.message || err).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
      showToast(`Failed: ${msg}`);
    }
  });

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

  // Tab switcher & Pool Sync actions
  $('tab-btn-drop').addEventListener('click', () => setActiveTab('drop'));
  $('tab-btn-pool').addEventListener('click', () => setActiveTab('pool'));
  $('tab-btn-secrets').addEventListener('click', () => setActiveTab('secrets'));

  // Secret compose controls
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

  document.querySelectorAll('#expiry-chips .chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#expiry-chips .chip').forEach((c) => c.classList.remove('active'));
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
        // Clear compose password field immediately after sending!
        $('secret-password').value = '';
        $('secret-password').type = 'password';
        $('secret-label').value = '';
        $('secret-username').value = '';
        $('secret-note').value = '';
        showToast(`🔒 Encrypted secret sent to ${okCount}/${targets.length} device(s)`);
      } else {
        const msg = String(results[0].reason?.message || 'Failed').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
        showToast(`Secret send failed: ${msg}`);
      }
    } finally {
      $('btn-send-secret').disabled = false;
    }
  });

  // Self Device Tags actions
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
  if ($('btn-add-self-tag')) $('btn-add-self-tag').addEventListener('click', addSelfTag);
  if ($('self-tag-input')) {
    $('self-tag-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') addSelfTag();
    });
  }

  // Multi-Pool creation & management actions
  if ($('btn-new-pool-toggle')) {
    $('btn-new-pool-toggle').addEventListener('click', () => $('new-pool-form').classList.toggle('hidden'));
  }
  if ($('btn-new-pool-cancel')) {
    $('btn-new-pool-cancel').addEventListener('click', () => $('new-pool-form').classList.add('hidden'));
  }
  document.querySelectorAll('input[name="np-mode"]').forEach((r) => {
    r.addEventListener('change', () => {
      const mode = document.querySelector('input[name="np-mode"]:checked')?.value || 'all';
      $('new-pool-tags').classList.toggle('hidden', mode !== 'tags');
    });
  });
  if ($('btn-new-pool-browse')) {
    $('btn-new-pool-browse').addEventListener('click', async () => {
      const folder = await window.landrop.pickFolder($('new-pool-folder').value.trim() || undefined);
      if (folder) $('new-pool-folder').value = folder;
    });
  }
  if ($('btn-new-pool-create')) {
    $('btn-new-pool-create').addEventListener('click', async () => {
      const name = $('new-pool-name').value.trim() || 'New Pool';
      const folder = $('new-pool-folder').value.trim();
      const mode = document.querySelector('input[name="np-mode"]:checked')?.value || 'all';
      const tags = $('new-pool-tags').value.split(',').map(normalizeTagInput).filter(Boolean);
      const updated = await window.landrop.poolCreate({ name, folder, enabled: true, syncMode: mode, tags });
      state.pool = updated;
      const list = getPoolsList();
      if (list.length) state.activePoolId = list[list.length - 1].id;
      $('new-pool-name').value = '';
      $('new-pool-folder').value = '';
      $('new-pool-tags').value = '';
      $('new-pool-form').classList.add('hidden');
      renderPool();
      showToast(`Created sync pool "${name}"`);
    });
  }
  if ($('btn-discover-pools')) {
    $('btn-discover-pools').addEventListener('click', async () => {
      state.pool = await window.landrop.poolDiscover();
      renderPool();
      const cnt = (state.pool && state.pool.discoveredPools ? state.pool.discoveredPools.length : 0);
      showToast(cnt ? `Found ${cnt} peer pool(s) ready to join` : 'No new peer pools found');
    });
  }
  if ($('btn-scope-all')) {
    $('btn-scope-all').addEventListener('click', async () => {
      const p = getActivePool();
      if (!p) return;
      state.pool = await window.landrop.poolUpdate(p.id, { syncMode: 'all' });
      renderPool();
    });
  }
  if ($('btn-scope-tags')) {
    $('btn-scope-tags').addEventListener('click', async () => {
      const p = getActivePool();
      if (!p) return;
      state.pool = await window.landrop.poolUpdate(p.id, { syncMode: 'tags' });
      renderPool();
    });
  }
  if ($('btn-delete-pool')) {
    $('btn-delete-pool').addEventListener('click', async () => {
      const p = getActivePool();
      if (!p || p.id === 'default') return;
      if (!window.confirm(`Remove sync pool "${p.name}"? (Your local files on disk will NOT be deleted.)`)) return;
      state.pool = await window.landrop.poolDelete(p.id);
      state.activePoolId = 'default';
      renderPool();
      showToast(`Removed pool "${p.name}"`);
    });
  }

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
    const updated = await window.landrop.poolSyncNow(p.id);
    state.pool = updated;
    renderPool();
    showToast(`${p.name} sync complete`);
  });

  $('btn-pool-add-files').addEventListener('click', async () => {
    const p = getActivePool();
    if (!p) return;
    const updated = await window.landrop.poolAddFiles([], p.id);
    state.pool = updated;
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
      const updated = await window.landrop.poolAddFiles(paths, p.id);
      state.pool = updated;
      renderPool();
      showToast(`Added ${paths.length} item(s) to ${p.name}`);
    }
  });
}

init();
