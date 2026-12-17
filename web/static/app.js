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
    linkCache: new Map(), // rawUrl -> entry
    torrentEntries: [],
    activeParsedKey: null,
    userCollapsedAllParsed: false,
    parseDebounce: null,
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
        state.scope === 'hidden' ? '暂无归档任务' : '当前条件下没有下载任务'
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
        actionBtns.push(`<button class="btn btn-sm btn-primary" data-row-act="unhide" data-id="${escapeHTML(t.id)}">移回主列表</button>`);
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
    batchBox.querySelectorAll('button[data-batch], #btn-batch-more').forEach((b) => {
      b.disabled = count === 0;
    });
    if (count === 0) {
      $('batch-more-menu').classList.add('hidden');
    }

    if (count > 0) {
      $('selected-indicator').classList.remove('hidden');
      $('selected-indicator').querySelector('strong').textContent = count;
    } else {
      state.anchorId = null;
      $('selected-indicator').classList.add('hidden');
    }

    $('batch-more-wrap').classList.toggle('hidden', state.scope === 'hidden');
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
        hide: '归档',
        unhide: '移回主列表',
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

  // New Task Modal (single unified flow: auto-parse on input/paste + drag/pick .torrent + per-task file tree)
  function resetAddModalState() {
    clearTimeout(state.parseDebounce);
    state.linkCache.clear();
    state.torrentEntries = [];
    state.activeParsedKey = null;
    state.userCollapsedAllParsed = false;
    $('links-textarea').value = '';
    $('parsed-preview').classList.add('hidden');
    $('parsed-list').innerHTML = '';
    $('parse-status-text').textContent = '';
    $('btn-clear-all-add').classList.add('hidden');
    $('hide-after-create').checked = false;
    $('add-advanced-box').classList.add('hidden');
    $('btn-add-advanced').textContent = '高级选项 ▾';
    $('subfolder-bar').classList.add('hidden');
    updateSubmitCreateButton();
  }

  async function openAddModal() {
    resetAddModalState();
    $('add-modal').classList.remove('hidden');
    $('links-textarea').focus();
    await loadFolders();
  }

  function getTextareaLinks() {
    const seen = new Set();
    const out = [];
    for (const raw of $('links-textarea').value.split('\n')) {
      const u = raw.trim();
      if (!u || seen.has(u)) continue;
      seen.add(u);
      out.push(u);
    }
    return out;
  }

  function getActiveAddEntries() {
    const linkEntries = getTextareaLinks()
      .map((u) => state.linkCache.get(u))
      .filter(Boolean);
    return [...linkEntries, ...state.torrentEntries];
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

  function updateSubmitCreateButton() {
    const btn = $('btn-submit-create');
    if (!btn) return;
    const entries = getActiveAddEntries();
    const loadingCount = entries.filter((e) => e.status === 'loading').length;
    const readyEntries = entries.filter((e) => e.status === 'ready');

    const hasAnything = entries.length > 0 || $('links-textarea').value.trim().length > 0;
    $('btn-clear-all-add').classList.toggle('hidden', !hasAnything);
    if (loadingCount > 0) {
      $('parse-status-text').textContent = `正在解析 ${loadingCount} 条…`;
    } else if (entries.length > 0) {
      $('parse-status-text').textContent = `共 ${entries.length} 个任务`;
    } else {
      $('parse-status-text').textContent = '';
    }

    if (loadingCount > 0) {
      btn.disabled = true;
      btn.textContent = '解析中…';
      return;
    }
    if (readyEntries.length === 0) {
      btn.disabled = true;
      btn.textContent = '开始下载';
      return;
    }
    const totalSize = readyEntries.reduce((acc, e) => acc + itemSelectionSummary(e).selectedSize, 0);
    btn.disabled = false;
    btn.textContent = totalSize > 0
      ? `开始下载（${readyEntries.length} 个任务 · ${formatBytes(totalSize)}）`
      : `开始下载（${readyEntries.length} 个任务）`;
  }

  function buildSelectableTree(it) {
    if (!it._collapsedDirs) it._collapsedDirs = new Set();
    const root = { children: [] };
    const dirMap = new Map();
    const subFiles = Array.isArray(it.sub_files) ? it.sub_files : [];

    subFiles.forEach((sf, sidx) => {
      const rawPath = sf.path || sf.name || '';
      const parts = rawPath.split('/').filter(Boolean);
      const fileName = parts.length ? parts[parts.length - 1] : rawPath;
      let parent = root;
      let curPath = '';
      for (let i = 0; i < parts.length - 1; i++) {
        curPath = curPath ? `${curPath}/${parts[i]}` : parts[i];
        let dirNode = dirMap.get(curPath);
        if (!dirNode) {
          dirNode = {
            isDir: true,
            dirPath: curPath,
            name: parts[i],
            size: 0,
            leafIndices: [],
            children: [],
          };
          dirMap.set(curPath, dirNode);
          parent.children.push(dirNode);
        }
        dirNode.size += Number(sf.file_size) || 0;
        dirNode.leafIndices.push(sidx);
        parent = dirNode;
      }
      parent.children.push({
        isDir: false,
        name: fileName,
        size: Number(sf.file_size) || 0,
        sidx,
        selected: sf.selected !== false,
      });
    });

    const sortNodes = (arr) => {
      arr.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, 'zh-CN'));
      arr.forEach((n) => { if (n.isDir) sortNodes(n.children); });
    };
    sortNodes(root.children);
    return root.children;
  }

  function renderSelectableTreeRows(nodes, it, keyAttr, depth) {
    let html = '';
    const collapsed = it._collapsedDirs || new Set();
    for (const n of nodes) {
      const pad = depth * 18;
      if (n.isDir) {
        const isCollapsed = collapsed.has(n.dirPath);
        const selCount = n.leafIndices.filter((i) => it.sub_files[i]?.selected !== false).length;
        const allSel = selCount === n.leafIndices.length && selCount > 0;
        const partial = selCount > 0 && selCount < n.leafIndices.length;
        const dirAttr = escapeHTML(n.dirPath);
        html += `
          <div class="st-row is-dir">
            <div class="st-name-cell" style="padding-left:${pad}px">
              <button type="button" class="st-toggle" data-sub-dir="${dirAttr}" data-key="${keyAttr}">${isCollapsed ? '▸' : '▾'}</button>
              <input type="checkbox" class="st-check subfold-check" data-key="${keyAttr}" data-dir-path="${dirAttr}" data-indeterminate="${partial ? '1' : '0'}" ${allSel ? 'checked' : ''}>
              <span class="st-label" data-sub-dir="${dirAttr}" data-key="${keyAttr}">
                <span class="ft-icon">📁</span>
                <span class="st-text" title="${dirAttr}">${escapeHTML(n.name)}</span>
              </span>
            </div>
            <div class="st-size">${formatBytes(n.size)}</div>
          </div>`;
        if (!isCollapsed) {
          html += renderSelectableTreeRows(n.children, it, keyAttr, depth + 1);
        }
      } else {
        html += `
          <label class="st-row">
            <div class="st-name-cell" style="padding-left:${pad}px">
              <span class="st-toggle"></span>
              <input type="checkbox" class="st-check subfile-check" data-key="${keyAttr}" data-sidx="${n.sidx}" ${n.selected ? 'checked' : ''}>
              <span class="st-label">
                <span class="ft-icon">${fileIconFor(n.name, false)}</span>
                <span class="st-text" title="${escapeHTML(n.name)}">${escapeHTML(n.name)}</span>
              </span>
            </div>
            <div class="st-size">${formatBytes(n.size)}</div>
          </label>`;
      }
    }
    return html;
  }

  function renderParsedPreview() {
    const wrap = $('parsed-preview');
    const list = $('parsed-list');
    const entries = getActiveAddEntries();
    if (!entries.length) {
      state.activeParsedKey = null;
      state.userCollapsedAllParsed = false;
      wrap.classList.add('hidden');
      list.innerHTML = '';
      updateSubmitCreateButton();
      return;
    }
    wrap.classList.remove('hidden');

    // Preserve scroll position so checking files never jumps the view
    const modalBody = $('add-modal-card')?.querySelector('.modal-body');
    const prevModalScroll = modalBody ? modalBody.scrollTop : 0;
    const prevSubList = list.querySelector('.subfiles-list');
    const prevSubKey = prevSubList?.dataset?.key || '';
    const prevSubScroll = prevSubList ? prevSubList.scrollTop : 0;

    // Accordion rule: keep at most 1 multi-file task expanded at a time so multiple torrents stay clean & scannable
    const expandable = entries.filter((e) => e.status === 'ready' && Array.isArray(e.sub_files) && e.sub_files.length > 1);
    const activeStillValid = expandable.some((e) => e._key === state.activeParsedKey);
    if (!activeStillValid) {
      if (!state.userCollapsedAllParsed && expandable.length > 0) {
        state.activeParsedKey = expandable[0]._key;
      } else {
        state.activeParsedKey = null;
      }
    }

    list.innerHTML = entries.map((it, idx) => {
      const keyAttr = escapeHTML(it._key);
      const idxBadge = `<span class="parsed-idx">#${idx + 1}</span>`;
      const tagClass = it._source === 'torrent' ? 'parsed-tag torrent' : (it.status === 'error' ? 'parsed-tag err' : 'parsed-tag');
      const tagText = it.status === 'error' ? '失败' : (it._source === 'torrent' ? '种子' : '链接');

      if (it.status === 'loading') {
        return `<div class="parsed-card loading" data-card-key="${keyAttr}">
          <div class="parsed-card-head">
            <div class="parsed-item">
              <div class="parsed-item-left">
                ${idxBadge}
                <span class="${tagClass}">${tagText}</span>
                <span class="parsed-item-name" title="${escapeHTML(it._rawUrl || it.name)}">${escapeHTML(it.name || it._rawUrl)}</span>
              </div>
              <div class="parsed-item-actions">
                <span class="hint">解析中…</span>
                <button type="button" class="btn btn-link btn-sm" data-rm-key="${keyAttr}">移除</button>
              </div>
            </div>
          </div>
        </div>`;
      }

      if (it.status === 'error') {
        return `<div class="parsed-card err" data-card-key="${keyAttr}">
          <div class="parsed-card-head">
            <div class="parsed-item">
              <div class="parsed-item-left">
                ${idxBadge}
                <span class="${tagClass}">失败</span>
                <span class="parsed-item-name" title="${escapeHTML(it._rawUrl || it.name)}">${escapeHTML(it.name || it._rawUrl || it.url)}</span>
              </div>
              <div class="parsed-item-actions">
                ${it._source === 'link' ? `<button type="button" class="btn btn-ghost btn-sm" data-retry-key="${keyAttr}">重试</button>` : ''}
                <button type="button" class="btn btn-link btn-sm" data-rm-key="${keyAttr}">移除</button>
              </div>
            </div>
            <div class="parsed-item-summary err-msg">${escapeHTML(it.error || '解析失败')}</div>
          </div>
        </div>`;
      }

      const hasSub = Array.isArray(it.sub_files) && it.sub_files.length > 1;
      const isExpanded = hasSub && it._key === state.activeParsedKey;
      const sum = itemSelectionSummary(it);
      const summaryLeft = hasSub
        ? `${sum.isPartial
            ? `<span class="parsed-partial">已筛选 ${sum.selectedCount} / ${sum.totalCount} 个文件</span>`
            : `全选 ${sum.totalCount} 个文件`} · ${formatBytes(sum.selectedSize)}`
        : `单文件 · ${formatBytes(it.file_size)}`;

      let subHTML = '';
      if (isExpanded) {
        const treeNodes = buildSelectableTree(it);
        subHTML = `<div class="subfiles-panel">
          <div class="subfiles-toolbar">
            <span class="hint">文件列表（勾选需要下载的文件）</span>
            <div class="subfiles-toolbar-btns">
              <button type="button" class="btn btn-link btn-sm" data-sub-bulk="all" data-key="${keyAttr}">全选</button>
              <button type="button" class="btn btn-link btn-sm" data-sub-bulk="invert" data-key="${keyAttr}">反选</button>
              <button type="button" class="btn btn-link btn-sm" data-sub-bulk="video" data-key="${keyAttr}">仅视频</button>
            </div>
          </div>
          <div class="subfiles-list" data-key="${keyAttr}">
            ${renderSelectableTreeRows(treeNodes, it, keyAttr, 0)}
          </div>
        </div>`;
      }

      return `<div class="parsed-card ${isExpanded ? 'is-expanded' : ''}" data-card-key="${keyAttr}">
        <div class="parsed-card-head ${hasSub ? 'is-expandable' : ''}" ${hasSub ? `data-toggle-sub="${keyAttr}"` : ''}>
          <div class="parsed-item">
            <div class="parsed-item-left">
              ${idxBadge}
              <span class="${tagClass}">${tagText}</span>
              <span class="parsed-item-name" title="${escapeHTML(it.name || it.file_name)}">${escapeHTML(it.name || it.file_name)}</span>
            </div>
            <div class="parsed-item-actions">
              ${hasSub
                ? `<button type="button" class="btn btn-sm ${isExpanded ? 'btn-toggle-active' : 'btn-ghost'}" data-toggle-sub="${keyAttr}">${isExpanded ? '▾ 已展开' : `▸ 选文件 (${sum.totalCount})`}</button>`
                : ''}
              <button type="button" class="btn btn-link btn-sm" data-rm-key="${keyAttr}">移除</button>
            </div>
          </div>
          <div class="parsed-item-summary">
            <span>${summaryLeft}</span>
          </div>
        </div>
        ${subHTML}
      </div>`;
    }).join('');

    list.querySelectorAll('.subfold-check[data-indeterminate="1"]').forEach((cb) => {
      cb.indeterminate = true;
    });
    if (prevSubKey && prevSubKey === state.activeParsedKey) {
      const nextSubList = list.querySelector('.subfiles-list');
      if (nextSubList) nextSubList.scrollTop = prevSubScroll;
    }
    if (modalBody) modalBody.scrollTop = prevModalScroll;
    updateSubmitCreateButton();
  }

  // Task File Tree Explorer Modal
  function fileIconFor(name, isDir) {
    if (isDir) return '📁';
    const n = String(name || '');
    if (VIDEO_EXT_RE.test(n)) return '🎬';
    if (/\.(srt|ass|ssa|sub|vtt)$/i.test(n)) return '💬';
    if (/\.(zip|rar|7z|tar|gz|zst|xz)$/i.test(n)) return '📦';
    if (/\.(jpg|jpeg|png|webp|gif|bmp)$/i.test(n)) return '🖼️';
    return '📄';
  }

  function buildTreeFromPaths(files) {
    const root = { children: [] };
    const dirMap = new Map();
    const sorted = files.slice().sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh-CN'));
    for (const f of sorted) {
      const parts = String(f.name || '').split('/').filter(Boolean);
      if (parts.length <= 1) {
        root.children.push({
          key: `f:${f.id || f.name}`,
          id: f.id || '',
          name: parts[0] || f.name,
          is_dir: !!f.is_dir,
          size: f.size || 0,
          download_size: f.download_size || 0,
          progress: f.progress || 0,
          phase: f.phase || 'pending',
          children: null,
          expanded: false,
          loading: false,
        });
        continue;
      }
      let parent = root;
      let curPath = '';
      for (let i = 0; i < parts.length - 1; i++) {
        curPath = curPath ? `${curPath}/${parts[i]}` : parts[i];
        let dirNode = dirMap.get(curPath);
        if (!dirNode) {
          dirNode = {
            key: `pdir:${curPath}`,
            id: '',
            name: parts[i],
            is_dir: true,
            size: 0,
            download_size: 0,
            progress: 0,
            phase: f.phase || 'pending',
            children: [],
            expanded: true,
            loading: false,
          };
          dirMap.set(curPath, dirNode);
          parent.children.push(dirNode);
        }
        dirNode.size += f.size || 0;
        parent = dirNode;
      }
      parent.children.push({
        key: `pf:${curPath}/${parts[parts.length - 1]}`,
        id: f.id || '',
        name: parts[parts.length - 1],
        is_dir: false,
        size: f.size || 0,
        download_size: f.download_size || 0,
        progress: f.progress || 0,
        phase: f.phase || 'pending',
        children: null,
        expanded: false,
        loading: false,
      });
    }
    const sortNodes = (arr) => {
      arr.sort((a, b) => (b.is_dir - a.is_dir) || a.name.localeCompare(b.name, 'zh-CN'));
      arr.forEach((n) => { if (Array.isArray(n.children)) sortNodes(n.children); });
    };
    sortNodes(root.children);
    return root.children;
  }

  function convertLiveFilesToNodes(files) {
    const nodes = (files || []).map((f, idx) => ({
      key: `live:${f.id || `${f.name}_${idx}`}`,
      id: f.id || '',
      name: f.name || '',
      is_dir: !!f.is_dir,
      size: f.size || 0,
      download_size: f.download_size || 0,
      progress: f.progress || 0,
      phase: f.phase || 'pending',
      children: null, // lazy loaded when expanded
      expanded: false,
      loading: false,
    }));
    nodes.sort((a, b) => (b.is_dir - a.is_dir) || a.name.localeCompare(b.name, 'zh-CN'));
    return nodes;
  }

  function findTreeNode(nodes, key) {
    for (const n of nodes) {
      if (n.key === key) return n;
      if (Array.isArray(n.children)) {
        const hit = findTreeNode(n.children, key);
        if (hit) return hit;
      }
    }
    return null;
  }

  async function openTaskDetail(taskId) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    state.detail = {
      task,
      nodes: [],
      source: '',
    };
    $('detail-title').textContent = task.name || '文件浏览';
    $('detail-modal').classList.remove('hidden');
    $('btn-detail-copy-url').classList.toggle('hidden', !task.url);
    renderDetailMeta(task);
    await loadDetailRoot();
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

  async function loadDetailRoot() {
    const listEl = $('detail-file-list');
    listEl.innerHTML = '<div class="empty-state">加载文件树中…</div>';
    try {
      const t = state.detail.task;
      const data = await api(`/api/tasks/files?task_id=${encodeURIComponent(t.id)}`);
      if (data.task) {
        state.detail.task = data.task;
        renderDetailMeta(data.task);
      }
      state.detail.source = data.source || '';
      const rawFiles = data.files || [];
      if (state.detail.source === 'preview' || rawFiles.some((f) => String(f.name || '').includes('/'))) {
        state.detail.nodes = buildTreeFromPaths(rawFiles);
      } else {
        state.detail.nodes = convertLiveFilesToNodes(rawFiles);
      }
      renderDetailFiles();
    } catch (err) {
      listEl.innerHTML = `<div class="empty-state">${escapeHTML(err.message)}</div>`;
    }
  }

  async function toggleDetailFolder(key) {
    const node = findTreeNode(state.detail.nodes, key);
    if (!node || !node.is_dir) return;
    if (node.expanded) {
      node.expanded = false;
      renderDetailFiles();
      return;
    }
    node.expanded = true;
    if (Array.isArray(node.children)) {
      renderDetailFiles();
      return;
    }
    if (!node.id) {
      node.children = [];
      renderDetailFiles();
      return;
    }
    node.loading = true;
    renderDetailFiles();
    try {
      const t = state.detail.task;
      const data = await api(`/api/tasks/files?parent_id=${encodeURIComponent(node.id)}&space=${encodeURIComponent(t.space || '')}`);
      node.children = convertLiveFilesToNodes(data.files || []);
    } catch (err) {
      toast(err.message, 'err');
      node.expanded = false;
    } finally {
      node.loading = false;
      renderDetailFiles();
    }
  }

  function renderTreeRows(nodes, depth) {
    let html = '';
    for (const n of nodes) {
      const padLeft = 12 + depth * 18;
      const chev = n.is_dir ? (n.loading ? '…' : (n.expanded ? '▾' : '▸')) : '';
      const icon = fileIconFor(n.name, n.is_dir);
      const sizeStr = n.size > 0 ? formatBytes(n.size) : (n.is_dir ? '--' : '0 B');
      const prog = n.progress || 0;
      const progCell = n.is_dir
        ? `<div class="ft-prog-cell"><span class="ft-prog-text">${n.expanded ? '已展开' : '文件夹'}</span></div>`
        : `<div class="ft-prog-cell" title="${formatBytes(n.download_size)} / ${formatBytes(n.size)}">
             <div class="ft-mini-bar"><div class="ft-mini-fill ${escapeHTML(n.phase)}" style="width:${prog}%"></div></div>
             <span class="ft-prog-text ${prog >= 100 ? 'done' : ''}">${prog >= 100 ? '100%' : `${prog}%`}</span>
           </div>`;

      html += `
        <div class="ft-row ${n.is_dir ? 'is-dir' : ''}" ${n.is_dir ? `data-tree-key="${escapeHTML(n.key)}"` : ''}>
          <div class="ft-name-cell" style="padding-left:${padLeft - 12}px">
            <span class="ft-chevron">${chev}</span>
            <span class="ft-icon">${icon}</span>
            <span class="ft-name" title="${escapeHTML(n.name)}">${escapeHTML(n.name)}</span>
          </div>
          <div class="ft-size">${sizeStr}</div>
          ${progCell}
        </div>`;

      if (n.is_dir && n.expanded) {
        if (n.loading) {
          html += `<div class="ft-row"><div class="ft-name-cell" style="padding-left:${padLeft + 18 - 12}px"><span class="hint">加载中…</span></div><div></div><div></div></div>`;
        } else if (Array.isArray(n.children) && n.children.length > 0) {
          html += renderTreeRows(n.children, depth + 1);
        } else {
          html += `<div class="ft-row"><div class="ft-name-cell" style="padding-left:${padLeft + 18 - 12}px"><span class="hint">空文件夹</span></div><div></div><div></div></div>`;
        }
      }
    }
    return html;
  }

  function renderDetailFiles() {
    const listEl = $('detail-file-list');
    const nodes = state.detail.nodes;
    if (!nodes.length) {
      listEl.innerHTML = '<div class="empty-state">暂无文件信息</div>';
      return;
    }
    const note = state.detail.source === 'preview'
      ? '<div class="ft-note">任务尚未生成本地文件索引，以下为种子解析文件树预览</div>'
      : '';
    listEl.innerHTML = note + renderTreeRows(nodes, 0);
  }

  function normalizeParsedEntry(raw, key, source, rawUrl) {
    const subFiles = Array.isArray(raw.sub_files)
      ? raw.sub_files.slice().sort((a, b) => (a.path || a.name || '').localeCompare(b.path || b.name || '', 'zh-CN'))
      : [];
    return {
      ...raw,
      _key: key,
      _source: source,
      _rawUrl: rawUrl || raw.url || '',
      sub_files: subFiles,
      status: raw.error ? 'error' : 'ready',
    };
  }

  async function syncLinksFromTextarea() {
    const links = getTextareaLinks();
    const activeSet = new Set(links);

    // Drop any cached entries no longer present in the textarea so replacing a link immediately replaces the card
    for (const k of [...state.linkCache.keys()]) {
      if (!activeSet.has(k)) state.linkCache.delete(k);
    }

    const toFetch = [];
    for (const u of links) {
      if (!state.linkCache.has(u)) {
        const key = `link:${u}`;
        state.linkCache.set(u, { _key: key, _source: 'link', _rawUrl: u, url: u, status: 'loading' });
        toFetch.push(u);
      }
    }

    renderParsedPreview();
    if (!toFetch.length) return;

    try {
      const data = await api('/api/tasks/parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: toFetch }),
      });
      const items = data.items || [];
      for (let i = 0; i < toFetch.length; i++) {
        const rawUrl = toFetch[i];
        if (!state.linkCache.has(rawUrl)) continue; // user already removed/replaced this link while parsing
        const parsed = items[i] || { url: rawUrl, error: '解析失败' };
        state.linkCache.set(rawUrl, normalizeParsedEntry(parsed, `link:${rawUrl}`, 'link', rawUrl));
      }
    } catch (err) {
      for (const rawUrl of toFetch) {
        if (!state.linkCache.has(rawUrl)) continue;
        state.linkCache.set(rawUrl, {
          _key: `link:${rawUrl}`,
          _source: 'link',
          _rawUrl: rawUrl,
          url: rawUrl,
          status: 'error',
          error: err.message,
        });
      }
    }
    renderParsedPreview();
  }

  function scheduleLinkSync(delayMs = 450) {
    clearTimeout(state.parseDebounce);
    state.parseDebounce = setTimeout(syncLinksFromTextarea, delayMs);
  }

  let torrentSeq = 0;
  async function uploadTorrents(fileList) {
    if (!fileList || !fileList.length) return;
    const files = [...fileList];
    const placeholders = files.map((f) => {
      torrentSeq += 1;
      const entry = {
        _key: `torrent:${torrentSeq}`,
        _source: 'torrent',
        _rawUrl: '',
        name: f.name,
        status: 'loading',
      };
      state.torrentEntries.push(entry);
      return entry;
    });
    renderParsedPreview();

    const fd = new FormData();
    for (const f of files) fd.append('files', f);
    try {
      const data = await api('/api/tasks/parse-torrent', { method: 'POST', body: fd });
      const items = data.items || [];
      for (let i = 0; i < placeholders.length; i++) {
        const ph = placeholders[i];
        const pos = state.torrentEntries.findIndex((e) => e._key === ph._key);
        if (pos === -1) continue; // user already removed it
        const parsed = items[i] || { name: ph.name, error: '种子解析失败' };
        state.torrentEntries[pos] = normalizeParsedEntry(parsed, ph._key, 'torrent', parsed.url || '');
      }
    } catch (err) {
      for (const ph of placeholders) {
        const pos = state.torrentEntries.findIndex((e) => e._key === ph._key);
        if (pos !== -1) {
          state.torrentEntries[pos] = { ...ph, status: 'error', error: err.message };
        }
      }
    }
    renderParsedPreview();
  }

  function findEntryByKey(key) {
    for (const e of state.linkCache.values()) {
      if (e._key === key) return e;
    }
    return state.torrentEntries.find((e) => e._key === key) || null;
  }

  function removeEntryByKey(key) {
    for (const [rawUrl, e] of state.linkCache.entries()) {
      if (e._key === key) {
        state.linkCache.delete(rawUrl);
        const remaining = getTextareaLinks().filter((u) => u !== rawUrl);
        $('links-textarea').value = remaining.join('\n');
        renderParsedPreview();
        return;
      }
    }
    state.torrentEntries = state.torrentEntries.filter((e) => e._key !== key);
    renderParsedPreview();
  }

  async function submitBatchCreate() {
    const sel = $('folder-select');
    const opt = sel.options[sel.selectedIndex];
    const folderId = sel.value || '';
    const folderPath = opt?.dataset?.path || '';
    const hideAfter = $('hide-after-create').checked;

    const entries = getActiveAddEntries();
    if (entries.some((e) => e.status === 'loading')) {
      toast('还有链接正在解析，请稍候…');
      return;
    }

    const readyEntries = entries.filter((e) => e.status === 'ready' && e.url);
    if (readyEntries.length === 0) {
      toast('请先粘贴链接或添加 .torrent 种子', 'err');
      return;
    }

    for (const it of readyEntries) {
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
      items: readyEntries.map((it) => {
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
    btn.textContent = '正在创建任务…';
    try {
      const data = await api('/api/tasks/batch-create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const results = data.results || [];
      const failedByIdx = new Map();
      results.forEach((r, idx) => {
        if (!r.ok) failedByIdx.set(idx, r.error || '创建失败');
      });

      if (data.failed === 0 && data.succeeded > 0) {
        $('add-modal').classList.add('hidden');
        resetAddModalState();
        toast(`已开始下载 ${data.succeeded} 个任务${hideAfter ? '（已静默归档）' : ''}`, 'ok');
        await loadTasks();
        return;
      }

      // 部分失败：移除成功项，仅保留失败项并在卡片内显示具体报错
      readyEntries.forEach((entry, idx) => {
        if (!failedByIdx.has(idx)) {
          removeEntryByKey(entry._key);
        } else {
          entry.status = 'error';
          entry.error = failedByIdx.get(idx);
        }
      });
      renderParsedPreview();
      if (data.succeeded > 0) {
        toast(`成功 ${data.succeeded} 个，失败 ${data.failed} 个（失败项已保留在列表中）`, 'err');
        await loadTasks();
      } else {
        toast(`创建失败（共 ${data.failed} 个），请查看下方错误原因`, 'err');
      }
    } catch (err) {
      toast(err.message, 'err');
      updateSubmitCreateButton();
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
    $('batch-more-menu').classList.add('hidden');
    $('more-menu').classList.toggle('hidden');
  });
  $('btn-batch-more').addEventListener('click', (e) => {
    e.stopPropagation();
    if ($('btn-batch-more').disabled) return;
    $('more-menu').classList.add('hidden');
    $('batch-more-menu').classList.toggle('hidden');
  });
  document.addEventListener('click', () => {
    $('more-menu').classList.add('hidden');
    $('batch-more-menu').classList.add('hidden');
  });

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
      toast(`已清理 ${res.removed} 条失效归档记录`, 'ok');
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

  // Detail tree modal interactions
  $('detail-file-list').addEventListener('click', (e) => {
    const dirRow = e.target.closest('[data-tree-key]');
    if (!dirRow) return;
    toggleDetailFolder(dirRow.dataset.treeKey);
  });

  $('btn-detail-refresh').addEventListener('click', () => {
    loadDetailRoot();
  });

  $('btn-add-advanced').addEventListener('click', () => {
    const box = $('add-advanced-box');
    const open = box.classList.toggle('hidden') === false;
    $('btn-add-advanced').textContent = open ? '高级选项 ▲' : '高级选项 ▾';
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

  // Unified Add Modal listeners: auto-parse on input/paste + drag-drop .torrent anywhere on modal
  const linksTextarea = $('links-textarea');
  linksTextarea.addEventListener('input', () => scheduleLinkSync(450));
  linksTextarea.addEventListener('paste', () => scheduleLinkSync(30));

  $('btn-clear-all-add').addEventListener('click', () => {
    resetAddModalState();
    linksTextarea.focus();
  });

  $('parsed-list').addEventListener('click', (e) => {
    const rmBtn = e.target.closest('[data-rm-key]');
    if (rmBtn) {
      removeEntryByKey(rmBtn.dataset.rmKey);
      return;
    }
    const retryBtn = e.target.closest('[data-retry-key]');
    if (retryBtn) {
      const entry = findEntryByKey(retryBtn.dataset.retryKey);
      if (entry && entry._source === 'link') {
        state.linkCache.delete(entry._rawUrl);
        syncLinksFromTextarea();
      }
      return;
    }
    const togBtn = e.target.closest('[data-toggle-sub]');
    if (togBtn) {
      const key = togBtn.dataset.toggleSub;
      if (state.activeParsedKey === key) {
        state.activeParsedKey = null;
        state.userCollapsedAllParsed = true;
      } else {
        state.activeParsedKey = key;
        state.userCollapsedAllParsed = false;
      }
      renderParsedPreview();
      if (state.activeParsedKey) {
        const card = [...$('parsed-list').querySelectorAll('.parsed-card')].find((el) => el.dataset.cardKey === key);
        if (card) card.scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    const dirTog = e.target.closest('[data-sub-dir]');
    if (dirTog) {
      const it = findEntryByKey(dirTog.dataset.key);
      if (it) {
        if (!it._collapsedDirs) it._collapsedDirs = new Set();
        const dp = dirTog.dataset.subDir;
        if (it._collapsedDirs.has(dp)) it._collapsedDirs.delete(dp);
        else it._collapsedDirs.add(dp);
        renderParsedPreview();
      }
      return;
    }
    const bulkBtn = e.target.closest('[data-sub-bulk]');
    if (bulkBtn) {
      const it = findEntryByKey(bulkBtn.dataset.key);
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
    if (e.target.classList.contains('subfold-check')) {
      const it = findEntryByKey(e.target.dataset.key);
      const prefix = e.target.dataset.dirPath + '/';
      if (it && Array.isArray(it.sub_files)) {
        for (const sf of it.sub_files) {
          const p = String(sf.path || sf.name || '').split('/').filter(Boolean).join('/');
          if (p.startsWith(prefix)) sf.selected = e.target.checked;
        }
        renderParsedPreview();
      }
      return;
    }
    if (!e.target.classList.contains('subfile-check')) return;
    const it = findEntryByKey(e.target.dataset.key);
    const sf = it?.sub_files?.[Number(e.target.dataset.sidx)];
    if (sf) {
      sf.selected = e.target.checked;
      renderParsedPreview();
    }
  });

  const ti = $('torrent-input');
  $('btn-pick-torrent').addEventListener('click', () => ti.click());
  ti.addEventListener('change', (e) => {
    uploadTorrents(e.target.files);
    ti.value = '';
  });

  const addModalCard = $('add-modal-card');
  const addDropBox = $('add-dropzone');
  addModalCard.addEventListener('dragover', (e) => {
    e.preventDefault();
    addDropBox.classList.add('dragover');
  });
  addModalCard.addEventListener('dragleave', (e) => {
    if (!addModalCard.contains(e.relatedTarget)) {
      addDropBox.classList.remove('dragover');
    }
  });
  addModalCard.addEventListener('drop', (e) => {
    e.preventDefault();
    addDropBox.classList.remove('dragover');
    if (e.dataTransfer?.files?.length) {
      uploadTorrents(e.dataTransfer.files);
    }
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
