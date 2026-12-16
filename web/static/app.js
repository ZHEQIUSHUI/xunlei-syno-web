(() => {
  const state = {
    scope: 'main', // 'main' | 'hidden'
    phase: 'all',
    search: '',
    sort: 'time_desc',
    refreshSec: 5,
    tasks: [],
    selected: new Set(),
    anchorId: null,
    parsedItems: [],
    detail: { task: null, stack: [], files: [], source: '' },
    folders: [],
    preferences: { default_folder_id: '', default_folder_path: '', refresh_seconds: 5 },
    pendingDeleteIds: [],
    timer: null,
  };

  const $ = (id) => document.getElementById(id);

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...opts,
    });
    if (res.status === 401 && !url.startsWith('/api/auth/')) {
      showLogin();
      throw new Error('登录已过期，请重新登录');
    }
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) {}
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function toast(msg, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    $('toast-container').appendChild(el);
    setTimeout(() => el.remove(), 3400);
  }

  function formatBytes(n) {
    n = Number(n) || 0;
    if (n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
    const val = n / Math.pow(1024, i);
    return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`;
  }

  function formatETA(sec) {
    if (sec == null || sec < 0) return '--';
    if (sec < 60) return `${sec}秒`;
    if (sec < 3600) return `${Math.floor(sec / 60)}分${sec % 60}秒`;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return `${h}时${m}分`;
  }

  function phaseLabel(phase, stale) {
    if (stale) return '已失效';
    return {
      running: '下载中',
      pending: '等待中',
      paused: '已暂停',
      complete: '已完成',
      error: '失败',
    }[phase] || phase;
  }

  function escapeHTML(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showLogin() {
    stopPolling();
    $('app-view').classList.add('hidden');
    $('login-view').classList.remove('hidden');
    $('login-password').focus();
  }

  async function showApp() {
    $('login-view').classList.add('hidden');
    $('app-view').classList.remove('hidden');
    syncTopbarHeight();

    const params = new URLSearchParams(window.location.search);
    const next = params.get('next');
    if (next && next.startsWith('/native')) {
      window.location.href = next;
      return;
    }

    await loadStatus();
    await loadTasks();
    startPolling();
  }

  function startPolling() {
    stopPolling();
    if (state.refreshSec > 0) {
      state.timer = setInterval(() => {
        if (!document.hidden && $('add-modal').classList.contains('hidden')) {
          loadTasks(true);
        }
      }, state.refreshSec * 1000);
    }
  }

  function stopPolling() {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  }

  async function loadStatus() {
    try {
      const data = await api('/api/status');
      state.preferences = data.preferences || state.preferences;
      if (typeof state.preferences.refresh_seconds === 'number') {
        state.refreshSec = state.preferences.refresh_seconds;
        $('refresh-select').value = String(state.refreshSec);
      }

      const pill = $('status-badge');
      const banner = $('alert-banner');
      if (!data.socket?.available) {
        pill.className = 'status-pill status-err';
        pill.textContent = 'Socket 未就绪';
        $('alert-text').textContent = data.socket?.message || '无法连接群晖迅雷 Socket';
        banner.classList.remove('hidden');
      } else if (!data.device?.logged_in) {
        pill.className = 'status-pill status-warn';
        pill.textContent = '迅雷未扫码';
        $('alert-text').textContent = data.device_error || '官方迅雷尚未登录账号，请先打开原生迅雷界面扫码绑定。';
        banner.classList.remove('hidden');
      } else {
        pill.className = 'status-pill status-ok';
        pill.textContent = data.device.device_name ? `在线 · ${data.device.device_name}` : '迅雷在线';
        banner.classList.add('hidden');
      }

      if (data.about?.quota_free > 0) {
        $('metric-free').textContent = formatBytes(data.about.quota_free);
      }
    } catch (err) {
      console.error(err);
    }
  }

  async function loadTasks(silent = false) {
    try {
      const data = await api(`/api/tasks?scope=${state.scope}`);
      if (data.xunlei_logged_in === false) {
        $('alert-text').textContent = data.error || '官方迅雷尚未登录账号，请打开原生迅雷界面扫码。';
        $('alert-banner').classList.remove('hidden');
      }
      state.tasks = Array.isArray(data.tasks) ? data.tasks : [];

      const validIds = new Set(state.tasks.map((t) => t.id));
      for (const id of [...state.selected]) {
        if (!validIds.has(id)) state.selected.delete(id);
      }
      if (state.anchorId && !validIds.has(state.anchorId)) {
        state.anchorId = null;
      }

      const sum = data.summary || {};
      document.querySelectorAll('[data-count]').forEach((el) => {
        const key = el.getAttribute('data-count');
        el.textContent = sum[key] ?? 0;
      });
      if (state.scope === 'main') {
        $('metric-speed').textContent = `${formatBytes(sum.total_speed || 0)}/s`;
        $('metric-active').textContent = (sum.running || 0) + (sum.pending || 0);
      }

      renderTasks();
    } catch (err) {
      if (!silent) toast(err.message, 'err');
    }
  }

  function filteredTasks() {
    let list = state.tasks.slice();
    if (state.phase !== 'all') {
      list = list.filter((t) => t.phase === state.phase);
    }
    const q = state.search.trim().toLowerCase();
    if (q) {
      list = list.filter((t) =>
        (t.name || '').toLowerCase().includes(q) ||
        (t.url || '').toLowerCase().includes(q) ||
        (t.real_path || '').toLowerCase().includes(q) ||
        (t.parent_folder_path || '').toLowerCase().includes(q)
      );
    }
    list.sort((a, b) => {
      let cmp = 0;
      switch (state.sort) {
        case 'time_asc': cmp = (a.created_time || '').localeCompare(b.created_time || ''); break;
        case 'progress_desc': cmp = (b.progress || 0) - (a.progress || 0); break;
        case 'size_desc': cmp = (b.file_size || 0) - (a.file_size || 0); break;
        case 'name_asc': cmp = (a.name || '').localeCompare(b.name || '', 'zh-CN'); break;
        default: cmp = (b.created_time || '').localeCompare(a.created_time || ''); break;
      }
      return cmp !== 0 ? cmp : (a.id || '').localeCompare(b.id || '');
    });
    return list;
  }

  function renderTasks(preserveCardId = null) {
    let beforeTop = null;
    if (preserveCardId) {
      const prevEl = $('task-list').querySelector(`[data-card-id="${CSS.escape(preserveCardId)}"]`);
      if (prevEl) beforeTop = prevEl.getBoundingClientRect().top;
    }

    const list = filteredTasks();
    const container = $('task-list');

    updateSelectionBar(list);

    if (list.length === 0) {
      container.innerHTML = `<div class="empty-state">${
        state.scope === 'hidden' ? '暂无隐藏任务' : '当前条件下没有下载任务'
      }</div>`;
      return;
    }

    const hasAnchor = state.selected.size > 0 && state.anchorId && list.some((t) => t.id === state.anchorId);

    container.innerHTML = list.map((t) => {
      const checked = state.selected.has(t.id) ? 'checked' : '';
      const selClass = state.selected.has(t.id) ? 'selected' : '';
      const staleClass = t.stale ? 'stale' : '';
      const isAnchor = hasAnchor && state.anchorId === t.id;
      const progress = t.progress || 0;
      const speedHTML = t.phase === 'running'
        ? `<span class="speed-text">↓ ${formatBytes(t.speed)}/s${t.speedup_speed > 0 ? ` (+${formatBytes(t.speedup_speed)}/s 加速)` : ''}</span>`
        : '';
      const etaHTML = t.phase === 'running' && t.eta >= 0 ? `<span>剩余 ${formatETA(t.eta)}</span>` : '';
      const pathText = t.real_path || t.parent_folder_path || '';
      const filterDir = t.parent_folder_path || (pathText.includes('/') ? pathText.slice(0, pathText.lastIndexOf('/')) : pathText);
      const msgHTML = t.message ? `<span class="error-text">${escapeHTML(t.message)}</span>` : '';

      const actionBtns = [];
      if (!t.stale) {
        actionBtns.push(`<button class="btn btn-sm btn-ghost" data-row-act="detail" data-id="${escapeHTML(t.id)}">文件</button>`);
        if (t.phase === 'running' || t.phase === 'pending') {
          actionBtns.push(`<button class="btn btn-sm btn-ghost" data-row-act="pause" data-id="${escapeHTML(t.id)}">暂停</button>`);
        } else if (t.phase === 'paused') {
          actionBtns.push(`<button class="btn btn-sm btn-ghost" data-row-act="resume" data-id="${escapeHTML(t.id)}">继续</button>`);
        } else if (t.phase === 'error') {
          actionBtns.push(`<button class="btn btn-sm btn-ghost" data-row-act="retry" data-id="${escapeHTML(t.id)}">重试</button>`);
        }
      }
      if (state.scope === 'hidden') {
        actionBtns.push(`<button class="btn btn-sm btn-primary" data-row-act="unhide" data-id="${escapeHTML(t.id)}">找回</button>`);
      } else {
        actionBtns.push(`<button class="btn btn-sm btn-ghost" data-row-act="hide" data-id="${escapeHTML(t.id)}">隐藏</button>`);
      }
      actionBtns.push(`<button class="btn btn-sm btn-ghost" data-row-act="delete" data-id="${escapeHTML(t.id)}">删除</button>`);

      const subMetaHTML = t.message
        ? `<span class="task-meta-sub error-text" title="${escapeHTML(t.message)}">${escapeHTML(t.message)}</span>`
        : (pathText
          ? `<span class="task-meta-sub path-chip" data-filter-path="${escapeHTML(filterDir)}" title="${escapeHTML(pathText)}">${escapeHTML(pathText)}</span>`
          : `<span class="task-meta-sub">&nbsp;</span>`);

      return `
        <article class="task-card ${selClass} ${staleClass}" data-card-id="${escapeHTML(t.id)}">
          <input type="checkbox" class="task-check" data-id="${escapeHTML(t.id)}" ${checked}>
          <div class="task-main">
            <div class="task-title-row">
              <span class="phase-badge phase-${escapeHTML(t.phase)}">${phaseLabel(t.phase, t.stale)}</span>
              ${isAnchor ? '<span class="anchor-badge">起点</span>' : ''}
              <span class="task-name" data-row-act="detail" data-id="${escapeHTML(t.id)}" title="${escapeHTML(t.name || t.id)}">${escapeHTML(t.name || t.id)}</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill ${escapeHTML(t.phase)}" style="width:${progress}%"></div>
            </div>
            <div class="task-meta">
              <span class="task-meta-stats">
                <span>${progress}% · ${formatBytes(t.download_size)} / ${formatBytes(t.file_size)}</span>
                ${speedHTML}
                ${etaHTML}
              </span>
              ${subMetaHTML}
            </div>
          </div>
          <div class="task-actions">${actionBtns.join('')}</div>
        </article>`;
    }).join('');

    if (preserveCardId && beforeTop !== null) {
      const nextEl = container.querySelector(`[data-card-id="${CSS.escape(preserveCardId)}"]`);
      if (nextEl) {
        const delta = nextEl.getBoundingClientRect().top - beforeTop;
        if (Math.abs(delta) > 0.5) {
          window.scrollBy(0, delta);
        }
      }
    }
    updateFloatingRangeButtons();
  }

  function shortLabel(str, maxLen = 18) {
    const s = String(str || '');
    return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
  }

  function updateFloatingRangeButtons() {
    const topBtn = $('float-range-top');
    const botBtn = $('float-range-bottom');
    if (!topBtn || !botBtn) return;

    const list = filteredTasks();
    const anchorIdx = state.selected.size > 0 && state.anchorId
      ? list.findIndex((t) => t.id === state.anchorId)
      : -1;

    if (anchorIdx === -1 || list.length <= 1) {
      topBtn.classList.add('hidden');
      botBtn.classList.add('hidden');
      return;
    }

    const stickyEl = document.querySelector('.sticky-controls') || document.querySelector('.topbar');
    const stickyBottom = stickyEl ? Math.ceil(stickyEl.getBoundingClientRect().bottom) : 140;
    document.documentElement.style.setProperty('--sticky-bottom', `${stickyBottom}px`);

    const vh = window.innerHeight;
    const cards = $('task-list').querySelectorAll('.task-card');
    let firstVisIdx = -1;
    let lastVisIdx = -1;

    for (let i = 0; i < cards.length; i++) {
      const rect = cards[i].getBoundingClientRect();
      if (rect.bottom > stickyBottom + 24 && rect.top < vh - 24) {
        if (firstVisIdx === -1) firstVisIdx = i;
        lastVisIdx = i;
      }
    }

    if (firstVisIdx !== -1 && firstVisIdx < anchorIdx && list[firstVisIdx]) {
      const target = list[firstVisIdx];
      const cnt = anchorIdx - firstVisIdx + 1;
      topBtn.dataset.targetId = target.id;
      topBtn.textContent = `↑ 选到这（至 ${shortLabel(target.name)} · 共 ${cnt} 项）`;
      topBtn.classList.remove('hidden');
    } else {
      topBtn.classList.add('hidden');
    }

    if (lastVisIdx !== -1 && lastVisIdx > anchorIdx && list[lastVisIdx]) {
      const target = list[lastVisIdx];
      const cnt = lastVisIdx - anchorIdx + 1;
      botBtn.dataset.targetId = target.id;
      botBtn.textContent = `↓ 选到这（至 ${shortLabel(target.name)} · 共 ${cnt} 项）`;
      botBtn.classList.remove('hidden');
    } else {
      botBtn.classList.add('hidden');
    }
  }

  function syncTopbarHeight() {
    const topbar = document.querySelector('.topbar');
    if (topbar) {
      const h = Math.ceil(topbar.getBoundingClientRect().height);
      if (h > 0) {
        document.documentElement.style.setProperty('--topbar-h', `${h}px`);
      }
    }
  }

  function selectRangeTo(targetId) {
    const list = filteredTasks();
    const aIdx = list.findIndex((t) => t.id === state.anchorId);
    const bIdx = list.findIndex((t) => t.id === targetId);
    if (aIdx === -1 || bIdx === -1) {
      state.selected.add(targetId);
      state.anchorId = targetId;
      renderTasks(targetId);
      return;
    }
    const [start, end] = aIdx <= bIdx ? [aIdx, bIdx] : [bIdx, aIdx];
    for (let i = start; i <= end; i++) {
      state.selected.add(list[i].id);
    }
    state.anchorId = targetId;
    toast(`已连续选中 ${end - start + 1} 个任务`, 'ok');
    renderTasks(targetId);
  }

  function updateSelectionBar(visibleList) {
    const count = state.selected.size;
    const allChecked = visibleList.length > 0 && visibleList.every((t) => state.selected.has(t.id));
    $('select-all-checkbox').checked = allChecked;
    const isFiltered = state.search.trim() !== '' || state.phase !== 'all';
    const selLabel = $('select-all-label');
    if (selLabel) {
      selLabel.textContent = isFiltered ? `全选当前(${visibleList.length})` : '全选';
    }
    const clearBtn = $('btn-select-clear');
    if (clearBtn) clearBtn.classList.toggle('hidden', count === 0);

    const bar = $('selection-bar');
    if (bar) bar.classList.toggle('has-selection', count > 0);

    const batchBox = $('batch-actions');
    batchBox.classList.toggle('is-disabled', count === 0);
    batchBox.querySelectorAll('button[data-batch]').forEach((b) => {
      b.disabled = count === 0;
    });

    if (count > 0) {
      $('selected-indicator').classList.remove('hidden');
      $('selected-indicator').querySelector('strong').textContent = count;
    } else {
      state.anchorId = null;
      $('selected-indicator').classList.add('hidden');
    }

    $('btn-batch-hide').classList.toggle('hidden', state.scope === 'hidden');
    $('btn-batch-unhide').classList.toggle('hidden', state.scope !== 'hidden');
  }

  function switchScope(scope) {
    state.scope = scope;
    state.phase = 'all';
    state.selected.clear();
    state.anchorId = null;
    document.querySelectorAll('#phase-tabs .tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.phase === 'all');
    });
    $('hidden-banner').classList.toggle('hidden', scope !== 'hidden');
    $('more-menu').classList.add('hidden');
    loadTasks();
  }

  async function runBatchAction(action, ids, deleteFiles = false) {
    if (!ids.length) return;
    try {
      const res = await api('/api/tasks/batch-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ids, delete_files: deleteFiles }),
      });
      const labels = {
        pause: '暂停',
        resume: '开始',
        retry: '重试',
        delete: '删除',
        hide: '隐藏',
        unhide: '取消隐藏',
      };
      if (res.failed > 0) {
        toast(`${labels[action]}完成：成功 ${res.succeeded}，失败 ${res.failed}`, 'err');
      } else {
        toast(`已${labels[action]} ${res.succeeded} 个任务`, 'ok');
      }
      state.selected.clear();
      await loadTasks();
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  // Batch Add Modal logic
  async function openAddModal() {
    state.parsedItems = [];
    $('links-textarea').value = '';
    $('parsed-preview').classList.add('hidden');
    $('parsed-list').innerHTML = '';
    $('create-result').classList.add('hidden');
    $('hide-after-create').checked = false;
    $('subfolder-bar').classList.add('hidden');
    $('add-modal').classList.remove('hidden');
    updateSubmitCreateLabel();
    await loadFolders();
  }

  async function loadFolders() {
    const sel = $('folder-select');
    sel.innerHTML = '<option value="">加载目录中...</option>';
    try {
      const data = await api('/api/paths');
      state.folders = data.paths || [];
      const pref = data.preferences || state.preferences;
      if (!state.folders.length) {
        sel.innerHTML = '<option value="">使用迅雷默认目录</option>';
        return;
      }
      sel.innerHTML = state.folders
        .map((f) => `<option value="${escapeHTML(f.id)}" data-path="${escapeHTML(f.path)}">${escapeHTML(f.path || f.name)}</option>`)
        .join('');
      if (pref.default_folder_id) {
        const match = state.folders.find((f) => f.id === pref.default_folder_id);
        if (match) sel.value = match.id;
      }
    } catch (err) {
      sel.innerHTML = '<option value="">使用迅雷默认目录</option>';
    }
  }

  async function browseSubfolders() {
    const sel = $('folder-select');
    const parentId = sel.value;
    if (!parentId) return;
    const bar = $('subfolder-bar');
    bar.classList.remove('hidden');
    bar.innerHTML = '<span class="hint">加载子目录...</span>';
    try {
      const data = await api(`/api/paths?parent_id=${encodeURIComponent(parentId)}`);
      const subs = data.paths || [];
      if (!subs.length) {
        bar.innerHTML = '<span class="hint">该目录下没有子文件夹</span>';
        return;
      }
      bar.innerHTML = subs.map((f) =>
        `<button type="button" class="subfolder-chip" data-id="${escapeHTML(f.id)}" data-path="${escapeHTML(f.path)}">📁 ${escapeHTML(f.name)}</button>`
      ).join('');
    } catch (err) {
      bar.innerHTML = `<span class="hint">${escapeHTML(err.message)}</span>`;
    }
  }

  const VIDEO_EXT_RE = /\.(mp4|mkv|avi|mov|wmv|flv|webm|m4v|ts|m2ts|rmvb|mpg|mpeg|iso)$/i;

  function itemSelectionSummary(it) {
    if (!Array.isArray(it.sub_files) || it.sub_files.length === 0) {
      return { totalCount: it.file_count || 1, selectedCount: it.file_count || 1, selectedSize: it.file_size || 0, isPartial: false };
    }
    const sel = it.sub_files.filter((sf) => sf.selected !== false);
    const size = sel.reduce((acc, sf) => acc + (Number(sf.file_size) || 0), 0);
    return {
      totalCount: it.sub_files.length,
      selectedCount: sel.length,
      selectedSize: size,
      isPartial: sel.length < it.sub_files.length,
    };
  }

  function updateSubmitCreateLabel() {
    const btn = $('btn-submit-create');
    if (!btn || btn.disabled) return;
    const validCount = state.parsedItems.filter((it) => !it.error && it.url).length;
    if (validCount > 0) {
      btn.textContent = `确认开始下载 (${validCount})`;
    } else {
      btn.textContent = '解析并创建任务';
    }
  }

  function appendParsedItems(newItems) {
    const incoming = Array.isArray(newItems) ? newItems : [];
    const existingUrls = new Set(state.parsedItems.map((it) => it.url).filter(Boolean));
    for (const raw of incoming) {
      if (raw.url && existingUrls.has(raw.url)) continue;
      const item = { ...raw };
      if (Array.isArray(item.sub_files) && item.sub_files.length > 1) {
        item._expanded = true;
      }
      state.parsedItems.push(item);
      if (item.url) existingUrls.add(item.url);
    }
    renderParsedPreview();
    updateSubmitCreateLabel();
  }

  function renderParsedPreview() {
    const wrap = $('parsed-preview');
    const list = $('parsed-list');
    $('parsed-count').textContent = state.parsedItems.length;
    if (!state.parsedItems.length) {
      wrap.classList.add('hidden');
      updateSubmitCreateLabel();
      return;
    }
    wrap.classList.remove('hidden');
    list.innerHTML = state.parsedItems.map((it, idx) => {
      if (it.error) {
        return `<div class="parsed-card err"><div class="parsed-item">
          <span class="parsed-item-name">${escapeHTML(it.name || it.url)} — ${escapeHTML(it.error)}</span>
          <button type="button" class="btn btn-link btn-sm" data-rm-parsed="${idx}">移除</button>
        </div></div>`;
      }
      const hasSub = Array.isArray(it.sub_files) && it.sub_files.length > 1;
      const sum = itemSelectionSummary(it);
      const metaText = hasSub
        ? `已选 ${sum.selectedCount}/${sum.totalCount} 个文件 · ${formatBytes(sum.selectedSize)}`
        : formatBytes(it.file_size);

      let subHTML = '';
      if (hasSub && it._expanded) {
        subHTML = `<div class="subfiles-panel">
          <div class="subfiles-toolbar">
            <span class="hint">勾选要下载的文件（仅影响本任务）</span>
            <div class="subfiles-toolbar-btns">
              <button type="button" class="btn btn-link btn-sm" data-sub-bulk="all" data-idx="${idx}">全选</button>
              <button type="button" class="btn btn-link btn-sm" data-sub-bulk="invert" data-idx="${idx}">反选</button>
              <button type="button" class="btn btn-link btn-sm" data-sub-bulk="video" data-idx="${idx}">仅视频</button>
            </div>
          </div>
          <div class="subfiles-list">
            ${it.sub_files.map((sf, sidx) => `
              <label class="subfile-row">
                <input type="checkbox" class="subfile-check" data-idx="${idx}" data-sidx="${sidx}" ${sf.selected !== false ? 'checked' : ''}>
                <span class="subfile-path" title="${escapeHTML(sf.path || sf.name)}">${escapeHTML(sf.path || sf.name)}</span>
                <span class="subfile-size">${formatBytes(sf.file_size)}</span>
              </label>
            `).join('')}
          </div>
        </div>`;
      }

      return `<div class="parsed-card">
        <div class="parsed-item">
          <span class="parsed-item-name" title="${escapeHTML(it.url)}">${escapeHTML(it.name || it.file_name)}</span>
          <span class="hint">${metaText}</span>
          ${hasSub ? `<button type="button" class="btn btn-ghost btn-sm" data-toggle-sub="${idx}">${it._expanded ? '收起 ▲' : '选文件 ▾'}</button>` : ''}
          <button type="button" class="btn btn-link btn-sm" data-rm-parsed="${idx}">移除</button>
        </div>
        ${subHTML}
      </div>`;
    }).join('');
  }

  // Task File Detail Modal
  async function openTaskDetail(taskId) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    state.detail = {
      task,
      stack: [{ id: '', name: task.name || '任务文件' }],
      files: [],
      source: '',
    };
    $('detail-title').textContent = task.name || '任务详情';
    $('detail-modal').classList.remove('hidden');
    $('btn-detail-copy-url').classList.toggle('hidden', !task.url);
    renderDetailMeta(task);
    await loadDetailFiles('');
  }

  function renderDetailMeta(t) {
    const pathText = t.real_path || t.parent_folder_path || '--';
    $('detail-meta').innerHTML = `
      <div class="detail-meta-row">
        <span class="phase-badge phase-${escapeHTML(t.phase)}">${phaseLabel(t.phase, t.stale)}</span>
        <span>总进度 <strong>${t.progress || 0}%</strong> · ${formatBytes(t.download_size)} / ${formatBytes(t.file_size)}</span>
      </div>
      <div class="progress-track" style="margin:2px 0">
        <div class="progress-fill ${escapeHTML(t.phase)}" style="width:${t.progress || 0}%"></div>
      </div>
      <div class="hint">保存路径：${escapeHTML(pathText)}</div>
    `;
  }

  function renderDetailBreadcrumbs() {
    const el = $('detail-breadcrumbs');
    el.innerHTML = state.detail.stack.map((s, i) => {
      const sep = i > 0 ? '<span>/</span>' : '';
      if (i === state.detail.stack.length - 1) {
        return `${sep}<strong>${escapeHTML(s.name)}</strong>`;
      }
      return `${sep}<button type="button" class="crumb-btn" data-crumb-idx="${i}">${escapeHTML(s.name)}</button>`;
    }).join('');
  }

  async function loadDetailFiles(parentId) {
    const listEl = $('detail-file-list');
    renderDetailBreadcrumbs();
    listEl.innerHTML = '<div class="empty-state">加载文件列表中...</div>';
    try {
      const t = state.detail.task;
      const qs = parentId
        ? `parent_id=${encodeURIComponent(parentId)}&space=${encodeURIComponent(t.space || '')}`
        : `task_id=${encodeURIComponent(t.id)}`;
      const data = await api(`/api/tasks/files?${qs}`);
      if (data.task) {
        state.detail.task = data.task;
        renderDetailMeta(data.task);
      }
      state.detail.files = data.files || [];
      state.detail.source = data.source || '';
      renderDetailFiles();
    } catch (err) {
      listEl.innerHTML = `<div class="empty-state">${escapeHTML(err.message)}</div>`;
    }
  }

  function renderDetailFiles() {
    const listEl = $('detail-file-list');
    const files = state.detail.files;
    if (!files.length) {
      listEl.innerHTML = '<div class="empty-state">暂无子文件信息</div>';
      return;
    }
    const hint = state.detail.source === 'preview'
      ? '<div class="hint" style="margin-bottom:6px">提示：任务尚未生成本地文件索引，以下为种子解析预览列表。</div>'
      : '';
    listEl.innerHTML = hint + files.map((f) => {
      const prog = f.progress || 0;
      const icon = f.is_dir ? '📁' : '📄';
      const statusText = f.is_dir ? '点击进入文件夹 →' : `${phaseLabel(f.phase)} · ${prog}%`;
      const sizeText = f.is_dir
        ? (f.size > 0 ? formatBytes(f.size) : '')
        : `${formatBytes(f.download_size)} / ${formatBytes(f.size)}`;
      return `
        <div class="detail-file-row ${f.is_dir ? 'is-dir' : ''}" ${f.is_dir && f.id ? `data-open-dir="${escapeHTML(f.id)}" data-dir-name="${escapeHTML(f.name)}"` : ''}>
          <div class="detail-file-top">
            <span class="detail-file-name">${icon} ${escapeHTML(f.name)}</span>
            <span class="hint">${statusText}</span>
          </div>
          ${!f.is_dir ? `
            <div class="progress-track" style="margin-bottom:4px">
              <div class="progress-fill ${escapeHTML(f.phase)}" style="width:${prog}%"></div>
            </div>
          ` : ''}
          <div class="detail-file-meta">
            <span>${sizeText}</span>
            <span>${escapeHTML(f.real_path || '')}</span>
          </div>
        </div>`;
    }).join('');
  }

  async function parseLinks() {
    const lines = $('links-textarea').value.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!lines.length) {
      toast('请先粘贴下载链接', 'err');
      return false;
    }
    const btn = $('btn-parse-links');
    btn.disabled = true;
    btn.textContent = '解析中...';
    try {
      const data = await api('/api/tasks/parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: lines }),
      });
      appendParsedItems(data.items || []);
      return true;
    } catch (err) {
      toast(err.message, 'err');
      return false;
    } finally {
      btn.disabled = false;
      btn.textContent = '解析预览';
    }
  }

  async function uploadTorrents(fileList) {
    if (!fileList || !fileList.length) return;
    const fd = new FormData();
    for (const f of fileList) fd.append('files', f);
    toast(`正在解析 ${fileList.length} 个种子文件...`);
    try {
      const data = await api('/api/tasks/parse-torrent', { method: 'POST', body: fd });
      appendParsedItems(data.items || []);
      const multiCount = (data.items || []).filter((it) => Array.isArray(it.sub_files) && it.sub_files.length > 1).length;
      if (multiCount > 0) {
        toast('种子解析完成，请勾选要下载的文件后再点「确认开始下载」', 'ok');
      } else {
        toast('种子解析完成，请点击「确认开始下载」', 'ok');
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  async function submitBatchCreate() {
    const sel = $('folder-select');
    const opt = sel.options[sel.selectedIndex];
    const folderId = sel.value || '';
    const folderPath = opt?.dataset?.path || '';
    const hideAfter = $('hide-after-create').checked;

    const rawLines = $('links-textarea').value.split('\n').map((s) => s.trim()).filter(Boolean);

    // 如果用户直接贴了链接点提交，先自动解析；遇到多文件种子/磁力则停下来让用户选文件
    if (state.parsedItems.filter((it) => !it.error && it.url).length === 0 && rawLines.length > 0) {
      const btn = $('btn-submit-create');
      btn.disabled = true;
      btn.textContent = '正在解析链接...';
      const ok = await parseLinks();
      btn.disabled = false;
      updateSubmitCreateLabel();
      if (!ok) return;

      const parsedValid = state.parsedItems.filter((it) => !it.error && it.url);
      const hasMulti = parsedValid.some((it) => Array.isArray(it.sub_files) && it.sub_files.length > 1);
      const hasErr = state.parsedItems.some((it) => it.error);
      if (hasMulti || hasErr) {
        $('parsed-preview').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        if (hasMulti) {
          toast('已解析多文件种子，请勾选需要下载的文件后再点「确认开始下载」', 'ok');
        }
        return;
      }
      // 全部为单文件直链且无错误，继续直接创建
    }

    const validParsed = state.parsedItems.filter((it) => !it.error && it.url);
    if (validParsed.length === 0) {
      toast('请先粘贴链接或上传 .torrent 种子', 'err');
      return;
    }

    for (const it of validParsed) {
      if (Array.isArray(it.sub_files) && it.sub_files.length > 0) {
        const selCount = it.sub_files.filter((sf) => sf.selected !== false).length;
        if (selCount === 0) {
          toast(`任务「${it.name}」至少需要勾选 1 个文件`, 'err');
          return;
        }
      }
    }

    const payload = {
      parent_folder_id: folderId,
      parent_folder_path: folderPath,
      hide_after_create: hideAfter,
      items: validParsed.map((it) => {
        const sum = itemSelectionSummary(it);
        let subFileIndex = '';
        if (Array.isArray(it.sub_files) && it.sub_files.length > 0) {
          if (sum.isPartial) {
            subFileIndex = it.sub_files
              .filter((sf) => sf.selected !== false)
              .map((sf) => sf.file_index)
              .join(',');
          } else {
            subFileIndex = '-1';
          }
        }
        return {
          url: it.url,
          name: it.name,
          file_name: it.file_name,
          file_size: sum.isPartial ? sum.selectedSize : it.file_size,
          file_count: sum.isPartial ? sum.selectedCount : it.file_count,
          sub_file_index: subFileIndex,
          mime_type: it.mime_type,
        };
      }),
    };

    const btn = $('btn-submit-create');
    btn.disabled = true;
    btn.textContent = '提交中...';
    try {
      const data = await api('/api/tasks/batch-create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const box = $('create-result');
      box.classList.remove('hidden');
      box.innerHTML = `<div><strong>提交完成：成功 ${data.succeeded} 条，失败 ${data.failed} 条</strong></div>` +
        (data.results || []).map((r) =>
          `<div style="margin-top:4px;color:${r.ok ? '#86efac' : '#fca5a5'}">${r.ok ? '✓' : '✗'} ${escapeHTML(r.name || r.url)}${r.error ? ' — ' + escapeHTML(r.error) : ''}</div>`
        ).join('');

      if (data.succeeded > 0) {
        toast(`成功创建 ${data.succeeded} 个任务${hideAfter ? '（已加入隐藏列表）' : ''}`, 'ok');
        const failedUrls = (data.results || []).filter((r) => !r.ok).map((r) => r.url);
        $('links-textarea').value = failedUrls.join('\n');
        state.parsedItems = state.parsedItems.filter((it) => failedUrls.includes(it.url));
        renderParsedPreview();
        await loadTasks();
      }
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      updateSubmitCreateLabel();
    }
  }

  async function openSettingsModal() {
    $('more-menu').classList.add('hidden');
    $('settings-modal').classList.remove('hidden');
    $('diag-info').textContent = '加载中...';
    try {
      const data = await api('/api/status');
      $('diag-info').innerHTML = `
        <div><strong>Socket 路径：</strong>${escapeHTML(data.socket?.endpoint)}</div>
        <div><strong>Socket 状态：</strong>${data.socket?.available ? '正常连接' : escapeHTML(data.socket?.message)}</div>
        <div><strong>迅雷账号状态：</strong>${data.device?.logged_in ? `已绑定 (${escapeHTML(data.device.device_name || data.device.space)})` : '未登录（请打开原生迅雷界面扫码）'}</div>
      `;
    } catch (err) {
      $('diag-info').textContent = err.message;
    }
  }

  // Event bindings
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('login-error');
    errEl.classList.add('hidden');
    const btn = $('login-submit');
    btn.disabled = true;
    try {
      await api('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: $('login-password').value,
          remember: $('login-remember').checked,
        }),
      });
      $('login-password').value = '';
      await showApp();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });

  $('brand-home').addEventListener('click', () => switchScope('main'));
  $('btn-back-main').addEventListener('click', () => switchScope('main'));

  $('btn-more-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    $('more-menu').classList.toggle('hidden');
  });
  document.addEventListener('click', () => $('more-menu').classList.add('hidden'));

  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => switchScope(btn.dataset.nav));
  });

  $('btn-open-add').addEventListener('click', openAddModal);
  $('btn-open-settings').addEventListener('click', openSettingsModal);
  $('btn-logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' });
    showLogin();
  });

  $('btn-prune-hidden').addEventListener('click', async () => {
    try {
      const res = await api('/api/hidden/prune', { method: 'POST' });
      toast(`已清理 ${res.removed} 条失效隐藏记录`, 'ok');
      await loadTasks();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Tabs & toolbar controls
  $('phase-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    state.phase = tab.dataset.phase;
    document.querySelectorAll('#phase-tabs .tab').forEach((b) => b.classList.toggle('active', b === tab));
    renderTasks();
  });

  $('search-input').addEventListener('input', (e) => {
    state.search = e.target.value;
    renderTasks();
  });

  $('sort-select').addEventListener('change', (e) => {
    state.sort = e.target.value;
    renderTasks();
  });

  $('refresh-select').addEventListener('change', async (e) => {
    state.refreshSec = Number(e.target.value);
    startPolling();
    try {
      await api('/api/preferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...state.preferences, refresh_seconds: state.refreshSec }),
      });
    } catch (_) {}
  });

  $('btn-refresh').addEventListener('click', () => {
    loadStatus();
    loadTasks();
  });

  const filterToggle = $('btn-toggle-filter');
  if (filterToggle) {
    filterToggle.addEventListener('click', () => {
      const panel = $('toolbar-controls');
      const open = panel.classList.toggle('mobile-open');
      filterToggle.textContent = open ? '收起' : '筛选';
      if (open) $('search-input').focus();
    });
  }

  // Selection actions
  $('select-all-checkbox').addEventListener('change', (e) => {
    const list = filteredTasks();
    if (e.target.checked) list.forEach((t) => state.selected.add(t.id));
    else list.forEach((t) => state.selected.delete(t.id));
    renderTasks();
  });

  $('btn-select-invert').addEventListener('click', () => {
    for (const t of filteredTasks()) {
      if (state.selected.has(t.id)) state.selected.delete(t.id);
      else state.selected.add(t.id);
    }
    renderTasks();
  });

  $('btn-select-complete').addEventListener('click', () => {
    state.selected.clear();
    filteredTasks().filter((t) => t.phase === 'complete').forEach((t) => state.selected.add(t.id));
    renderTasks();
  });

  $('btn-select-error').addEventListener('click', () => {
    state.selected.clear();
    state.anchorId = null;
    filteredTasks().filter((t) => t.phase === 'error').forEach((t) => state.selected.add(t.id));
    renderTasks();
  });

  $('btn-select-clear').addEventListener('click', () => {
    state.selected.clear();
    state.anchorId = null;
    renderTasks();
  });

  $('batch-actions').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-batch]');
    if (!btn) return;
    const act = btn.dataset.batch;
    const ids = [...state.selected];
    if (act === 'delete') {
      openDeleteModal(ids);
    } else {
      runBatchAction(act, ids);
    }
  });

  // Task list delegation (supports Shift+click range select, "选到这", card-tap in selection mode, folder filter & file detail)
  $('task-list').addEventListener('click', (e) => {
    const check = e.target.closest('.task-check');
    if (check) {
      const id = check.dataset.id;
      if (e.shiftKey && state.anchorId && state.anchorId !== id) {
        e.preventDefault();
        selectRangeTo(id);
        return;
      }
      if (check.checked) {
        state.selected.add(id);
        state.anchorId = id;
      } else {
        state.selected.delete(id);
        if (state.anchorId === id) {
          state.anchorId = state.selected.size ? [...state.selected][state.selected.size - 1] : null;
        }
      }
      renderTasks(id);
      return;
    }

    const pathChip = e.target.closest('[data-filter-path]');
    if (pathChip) {
      e.stopPropagation();
      const dir = pathChip.dataset.filterPath;
      if (dir) {
        $('search-input').value = dir;
        state.search = dir;
        $('toolbar-controls').classList.add('mobile-open');
        const ft = $('btn-toggle-filter');
        if (ft) ft.textContent = '收起';
        renderTasks();
        toast(`已按目录筛选：${dir}`);
      }
      return;
    }

    const btn = e.target.closest('[data-row-act]');
    if (btn) {
      const act = btn.dataset.rowAct;
      const id = btn.dataset.id;
      if (act === 'range') selectRangeTo(id);
      else if (act === 'detail') openTaskDetail(id);
      else if (act === 'delete') openDeleteModal([id]);
      else runBatchAction(act, [id]);
      return;
    }

    // In selection mode (or Shift+click), tapping anywhere on the task card toggles selection
    const card = e.target.closest('.task-card');
    if (card && (state.selected.size > 0 || e.shiftKey)) {
      const id = card.dataset.cardId;
      if (e.shiftKey && state.anchorId && state.anchorId !== id) {
        selectRangeTo(id);
        return;
      }
      if (state.selected.has(id)) {
        state.selected.delete(id);
        if (state.anchorId === id) {
          state.anchorId = state.selected.size ? [...state.selected][state.selected.size - 1] : null;
        }
      } else {
        state.selected.add(id);
        state.anchorId = id;
      }
      renderTasks(id);
    }
  });

  // Detail modal interactions
  $('detail-file-list').addEventListener('click', (e) => {
    const dirRow = e.target.closest('[data-open-dir]');
    if (!dirRow) return;
    const id = dirRow.dataset.openDir;
    const name = dirRow.dataset.dirName || '子目录';
    state.detail.stack.push({ id, name });
    loadDetailFiles(id);
  });

  $('detail-breadcrumbs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-crumb-idx]');
    if (!btn) return;
    const idx = Number(btn.dataset.crumbIdx);
    state.detail.stack = state.detail.stack.slice(0, idx + 1);
    loadDetailFiles(state.detail.stack[idx].id);
  });

  $('btn-detail-refresh').addEventListener('click', () => {
    const cur = state.detail.stack[state.detail.stack.length - 1];
    loadDetailFiles(cur ? cur.id : '');
  });

  $('btn-detail-copy-url').addEventListener('click', async () => {
    const url = state.detail.task?.url || '';
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      toast('已复制下载链接', 'ok');
    } catch (_) {
      toast('复制失败，请手动复制', 'err');
    }
  });

  function openDeleteModal(ids) {
    state.pendingDeleteIds = ids;
    $('delete-confirm-text').textContent = `确定要删除选中的 ${ids.length} 个任务吗？`;
    $('delete-files-checkbox').checked = false;
    $('delete-modal').classList.remove('hidden');
  }

  $('btn-confirm-delete').addEventListener('click', async () => {
    const ids = state.pendingDeleteIds.slice();
    const delFiles = $('delete-files-checkbox').checked;
    $('delete-modal').classList.add('hidden');
    await runBatchAction('delete', ids, delFiles);
  });

  // Modal close handlers
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
  });
  document.querySelectorAll('.modal-backdrop').forEach((bg) => {
    bg.addEventListener('click', (e) => {
      if (e.target === bg) bg.classList.add('hidden');
    });
  });

  // Add modal tabs & torrent dropzone
  document.querySelectorAll('[data-addtab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.addtab;
      document.querySelectorAll('[data-addtab]').forEach((b) => b.classList.toggle('active', b === tab));
      $('add-tab-links').classList.toggle('hidden', target !== 'links');
      $('add-tab-torrent').classList.toggle('hidden', target !== 'torrent');
    });
  });

  $('btn-parse-links').addEventListener('click', parseLinks);
  $('btn-clear-parsed').addEventListener('click', () => {
    state.parsedItems = [];
    renderParsedPreview();
  });
  $('parsed-list').addEventListener('click', (e) => {
    const rmBtn = e.target.closest('[data-rm-parsed]');
    if (rmBtn) {
      state.parsedItems.splice(Number(rmBtn.dataset.rmParsed), 1);
      renderParsedPreview();
      return;
    }
    const togBtn = e.target.closest('[data-toggle-sub]');
    if (togBtn) {
      const it = state.parsedItems[Number(togBtn.dataset.toggleSub)];
      if (it) {
        it._expanded = !it._expanded;
        renderParsedPreview();
      }
      return;
    }
    const bulkBtn = e.target.closest('[data-sub-bulk]');
    if (bulkBtn) {
      const it = state.parsedItems[Number(bulkBtn.dataset.idx)];
      if (!it || !Array.isArray(it.sub_files)) return;
      const mode = bulkBtn.dataset.subBulk;
      for (const sf of it.sub_files) {
        if (mode === 'all') sf.selected = true;
        else if (mode === 'invert') sf.selected = sf.selected === false;
        else if (mode === 'video') sf.selected = VIDEO_EXT_RE.test(sf.name || sf.path || '');
      }
      renderParsedPreview();
    }
  });

  $('parsed-list').addEventListener('change', (e) => {
    if (!e.target.classList.contains('subfile-check')) return;
    const it = state.parsedItems[Number(e.target.dataset.idx)];
    const sf = it?.sub_files?.[Number(e.target.dataset.sidx)];
    if (sf) {
      sf.selected = e.target.checked;
      renderParsedPreview();
    }
  });

  const dz = $('torrent-dropzone');
  const ti = $('torrent-input');
  dz.addEventListener('click', () => ti.click());
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    uploadTorrents(e.dataTransfer.files);
  });
  ti.addEventListener('change', (e) => {
    uploadTorrents(e.target.files);
    ti.value = '';
  });

  $('btn-browse-sub').addEventListener('click', browseSubfolders);
  $('subfolder-bar').addEventListener('click', (e) => {
    const chip = e.target.closest('.subfolder-chip');
    if (!chip) return;
    const sel = $('folder-select');
    const id = chip.dataset.id;
    const path = chip.dataset.path;
    let opt = [...sel.options].find((o) => o.value === id);
    if (!opt) {
      opt = document.createElement('option');
      opt.value = id;
      opt.dataset.path = path;
      opt.textContent = path;
      sel.appendChild(opt);
    }
    sel.value = id;
    browseSubfolders();
  });

  $('btn-submit-create').addEventListener('click', submitBatchCreate);

  // Change password
  $('password-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const cur = $('pwd-current').value;
    const nw = $('pwd-new').value;
    const cf = $('pwd-confirm').value;
    if (nw !== cf) {
      toast('两次输入的新密码不一致', 'err');
      return;
    }
    try {
      await api('/api/auth/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current_password: cur, new_password: nw }),
      });
      $('pwd-current').value = '';
      $('pwd-new').value = '';
      $('pwd-confirm').value = '';
      toast('访问密码已更新', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('float-range-top').addEventListener('click', () => {
    const id = $('float-range-top').dataset.targetId;
    if (id) selectRangeTo(id);
  });
  $('float-range-bottom').addEventListener('click', () => {
    const id = $('float-range-bottom').dataset.targetId;
    if (id) selectRangeTo(id);
  });

  let rangeScrollRaf = null;
  window.addEventListener('scroll', () => {
    if (state.selected.size === 0 || !state.anchorId) return;
    if (rangeScrollRaf) return;
    rangeScrollRaf = requestAnimationFrame(() => {
      rangeScrollRaf = null;
      updateFloatingRangeButtons();
    });
  }, { passive: true });

  // Keep sticky controls aligned right under topbar even if topbar wraps on narrow screens
  const topbarEl = document.querySelector('.topbar');
  if (topbarEl && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      syncTopbarHeight();
      updateFloatingRangeButtons();
    }).observe(topbarEl);
  }
  window.addEventListener('resize', () => {
    syncTopbarHeight();
    updateFloatingRangeButtons();
  });

  // Boot
  (async () => {
    try {
      const res = await api('/api/auth/status');
      if (res.authenticated) {
        await showApp();
        syncTopbarHeight();
      } else {
        showLogin();
      }
    } catch (_) {
      showLogin();
    }
  })();
})();
