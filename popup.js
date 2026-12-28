/**
 * popup.js —— 弹窗控制面板逻辑（v1.1.0）
 */
(() => {
  'use strict';

  const toggle = document.getElementById('toggle');
  const openBtn = document.getElementById('openBtn');
  const elTotal = document.getElementById('statTotal');
  const elForward = document.getElementById('statForward');
  const elDeleted = document.getElementById('statDeleted');

  async function getActiveTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs && tabs[0];
  }

  function sendToTab(type, payload) {
    return getActiveTab().then((tab) => {
      if (!tab || tab.id == null) return null;
      return chrome.tabs
        .sendMessage(tab.id, Object.assign({ type }, payload || {}))
        .catch(() => null); // 页面无 content script 时静默失败
    });
  }

  async function refreshStats() {
    const res = await sendToTab('BFC_GET_STATS');
    const elDiag = document.getElementById('diagBody');
    if (res) {
      elTotal.textContent = res.total;
      elForward.textContent = res.forward;
      elDeleted.textContent = res.totalDeleted != null ? res.totalDeleted : res.deleted;
      // 置顶错误/提醒消息
      const noticeBar = document.getElementById('noticeBar');
      const noticeText = document.getElementById('noticeText');
      if (res.notice) {
        noticeText.textContent = res.notice;
        noticeBar.style.display = 'flex';
      } else {
        noticeBar.style.display = 'none';
      }
      // 标题右侧显示当前 B站用户信息
      const uInfo = document.getElementById('userInfo');
      const uFace = document.getElementById('userFace');
      const uName = document.getElementById('userName');
      if (res.userInfo && res.userInfo.uname) {
        uName.textContent = res.userInfo.uname;
        uInfo.title = 'UID：' + (res.userInfo.uid || '?');
        if (res.userInfo.face) {
          uFace.src = res.userInfo.face;
          uFace.style.display = '';
        } else {
          uFace.style.display = 'none';
        }
      } else {
        uName.textContent = '未登录';
        uFace.style.display = 'none';
        uInfo.title = '';
      }
      const d = res.diag || {};
      const lines = [
        '版本：v' + (res.version || '?'),
        '内容脚本：<span class="ok">已注入</span>',
        '当前页面：' + (res.active
          ? '<span class="ok">✔ 已激活</span>（space / t.bilibili.com）'
          : '<span class="bad">✘ 未激活</span>（请打开 space.bilibili.com/{uid}/dynamic）')
      ];
      if (d.feedDebug) {
        const fd = d.feedDebug;
        const typeStr = Object.entries(fd.typeCounts || {}).map(([k, v]) => k + ':' + v).join(', ');
        lines.push('接口捕获：' + fd.count + ' 条动态');
        lines.push('type 分布：' + typeStr);
        lines.push('id字段：' + fd.idKeys + ' | 样本type：' + fd.sampleType + ' | 含orig：' + (fd.hasOrig ? '是' : '否'));
      } else {
        lines.push('<span class="bad">接口捕获：尚未捕获到动态列表请求</span>（请刷新页面）');
      }
      lines.push('已识别转发动态：' + res.forward);
      lines.push('API 转发计数：' + d.apiForwards + ' | 卡片命中：' + d.cardCount);
      lines.push('上次扫描：' + (d.lastScan ? new Date(d.lastScan).toLocaleTimeString() : '未扫描'));
      elDiag.innerHTML = lines.join('\n');
    } else {
      elTotal.textContent = '0';
      elForward.textContent = '0';
      elDeleted.textContent = '0';
      // 无 content script（如非空间页）时，从本地缓存显示账号信息
      chrome.storage.local.get({ userInfo: null }, (r) => {
        if (r.userInfo && r.userInfo.uname) {
          document.getElementById('userName').textContent = r.userInfo.uname;
          const f = document.getElementById('userFace');
          if (r.userInfo.face) { f.src = r.userInfo.face; f.style.display = ''; }
          document.getElementById('userInfo').title = 'UID：' + (r.userInfo.uid || '?');
        }
      });
      elDiag.innerHTML =
        '<span class="bad">内容脚本未响应</span>\n' +
        '请依次检查：\n' +
        '① chrome://extensions 中找到扩展并点「重新加载」\n' +
        '② 扩展详情「站点访问」设为「在所有网站上」\n' +
        '③ 已登录 B站后刷新动态页\n' +
        '④ 若仍不行，把本页内容发给我排查';
    }
  }

  // 开关
  toggle.addEventListener('change', () => {
    const enabled = toggle.checked;
    chrome.storage.local.set({ enabled });
    sendToTab('BFC_SET_ENABLED', { enabled });
  });

  // 置顶消息关闭（仅本次弹窗）
  const noticeClose = document.getElementById('noticeClose');
  noticeClose.addEventListener('click', () => {
    document.getElementById('noticeBar').style.display = 'none';
  });

  // 显示悬浮窗开关
  const showFabToggle = document.getElementById('showFab');
  showFabToggle.addEventListener('change', () => {
    const show = showFabToggle.checked;
    chrome.storage.local.set({ showFab: show });
    sendToTab('BFC_SET_SHOW_FAB', { show });
  });

  // 深色/浅色主题切换（持久化）
  const themeBtn = document.getElementById('themeBtn');
  chrome.storage.local.get({ theme: 'dark' }, (res) => {
    applyTheme(res.theme === 'light' ? 'light' : 'dark');
  });
  themeBtn.addEventListener('click', () => {
    applyTheme(document.body.dataset.theme === 'light' ? 'dark' : 'light');
  });
  function applyTheme(theme) {
    document.body.dataset.theme = theme;
    themeBtn.textContent = theme === 'light' ? '☀️' : '🌙';
    themeBtn.title = theme === 'light' ? '切换到深色模式' : '切换到浅色模式';
    chrome.storage.local.set({ theme });
  }

  // 保存存档 txt 开关
  const saveArchiveToggle = document.getElementById('saveArchive');
  saveArchiveToggle.addEventListener('change', () => {
    const save = saveArchiveToggle.checked;
    chrome.storage.local.set({ saveArchive: save });
  });

  // 自动滚动已移入悬浮窗面板，popup 不再提供该按钮

  // 打开自己的个人空间动态页（优先使用登录账号 UID，确保跳到自己主页）
  openBtn.addEventListener('click', async () => {
    let uid = null;
    // ① 优先取本地已缓存的账号 UID（自己的）
    try {
      const stored = await chrome.storage.local.get({ userInfo: null });
      if (stored.userInfo && stored.userInfo.uid) uid = stored.userInfo.uid;
    } catch (e) {}
    // ② 否则向页面请求 cookie 中的自己的 UID
    if (!uid) {
      const tab = await getActiveTab();
      if (tab && tab.id != null) {
        const res = await chrome.tabs
          .sendMessage(tab.id, { type: 'BFC_GET_SELF_UID' })
          .catch(() => null);
        if (res && res.uid && /^\d{5,10}$/.test(res.uid)) uid = res.uid;
      }
    }
    // ③ 兜底：从当前 URL 提取（可能是他人空间）
    if (!uid) {
      const tab = await getActiveTab();
      if (tab && tab.url) {
        const m = tab.url.match(/space\.bilibili\.com\/(\d{5,10})(?=\/|$|\?)/);
        if (m) uid = m[1];
      }
    }
    const url = uid
      ? `https://space.bilibili.com/${uid}/dynamic`
      : 'https://space.bilibili.com';
    chrome.tabs.create({ url });
  });

  // 初始化：读取设置 + 刷新统计
  chrome.storage.local.get({ enabled: true, showFab: true, saveArchive: true }, (res) => {
    toggle.checked = res.enabled !== false;
    showFabToggle.checked = res.showFab !== false;
    saveArchiveToggle.checked = res.saveArchive !== false;
  });
  refreshStats();

  /* ============ 删除速度设置 ============ */
  // 快速删除（低于 15 条自动生效，约 0.1 秒/条）无需设置；默认模式参数可自定义
  const DEFAULT_SETTINGS = { intervalMs: 800, batchSize: 15, batchPauseMs: 3000, rateLimitPauseMs: 2000 };

  const setIntervalEl = document.getElementById('setInterval');
  const setBatchSizeEl = document.getElementById('setBatchSize');
  const setBatchPauseEl = document.getElementById('setBatchPause');
  const setRateLimitEl = document.getElementById('setRateLimit');
  const resetBtn = document.getElementById('resetBtn');

  function loadSettingsUI(s) {
    setIntervalEl.value = (s.intervalMs / 1000).toString();
    setBatchSizeEl.value = s.batchSize.toString();
    setBatchPauseEl.value = (s.batchPauseMs / 1000).toString();
    setRateLimitEl.value = (s.rateLimitPauseMs / 1000).toString();
  }

  function readSettingsFromUI() {
    return {
      intervalMs: Math.max(0, (parseFloat(setIntervalEl.value) || 0)) * 1000,
      batchSize: Math.max(1, Math.round(parseFloat(setBatchSizeEl.value) || 10)),
      batchPauseMs: Math.max(0, (parseFloat(setBatchPauseEl.value) || 0)) * 1000,
      rateLimitPauseMs: Math.max(0, (parseFloat(setRateLimitEl.value) || 0)) * 1000
    };
  }

  function saveSettings(s) {
    chrome.storage.local.set({ settings: s });
  }

  [setIntervalEl, setBatchSizeEl, setBatchPauseEl, setRateLimitEl].forEach((el) => {
    el.addEventListener('change', () => saveSettings(readSettingsFromUI()));
  });

  resetBtn.addEventListener('click', () => {
    saveSettings(DEFAULT_SETTINGS);
    loadSettingsUI(DEFAULT_SETTINGS);
  });

  chrome.storage.local.get({ settings: DEFAULT_SETTINGS }, (res) => {
    loadSettingsUI({ ...DEFAULT_SETTINGS, ...(res.settings || {}) });
  });

  /* ============ 转发 UP 主统计（默认收起，点击展开） ============ */
  const statsPanelHead = document.getElementById('statsPanelHead');
  const statsPanelBody = document.getElementById('statsPanelBody');
  const statsPanelChev = document.getElementById('statsPanelChev');
  let statsPanelOpen = false;

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  statsPanelHead.addEventListener('click', () => {
    statsPanelOpen = !statsPanelOpen;
    statsPanelBody.style.display = statsPanelOpen ? 'block' : 'none';
    statsPanelChev.textContent = statsPanelOpen ? '▾' : '▸';
    if (statsPanelOpen) renderUpStats();
  });

  function renderUpStats() {
    chrome.storage.local.get({ upStats: {} }, (res) => {
      const entries = Object.entries(res.upStats || {}).sort((a, b) => b[1] - a[1]);
      if (!entries.length) {
        statsPanelBody.innerHTML =
          '<div class="stats-empty">暂无统计（识别到转发动态后自动累计被转发 UP 主次数）</div>';
        return;
      }
      statsPanelBody.innerHTML = entries
        .map(([name, cnt]) => `<div class="up-stat"><span>@${escapeHtml(name)}</span><b>× ${cnt}</b></div>`)
        .join('');
    });
  }

  /* ============ 删除历史（默认收起，点击展开） ============ */
  const delHistoryHead = document.getElementById('delHistoryHead');
  const delHistoryBody = document.getElementById('delHistoryBody');
  const delHistoryChev = document.getElementById('delHistoryChev');
  let delHistoryOpen = false;

  delHistoryHead.addEventListener('click', () => {
    delHistoryOpen = !delHistoryOpen;
    delHistoryBody.style.display = delHistoryOpen ? 'block' : 'none';
    delHistoryChev.textContent = delHistoryOpen ? '▾' : '▸';
    if (delHistoryOpen) renderDelHistory();
  });

  function renderDelHistory() {
    chrome.storage.local.get({ deleteHistory: [] }, (res) => {
      const list = res.deleteHistory || [];
      if (!list.length) {
        delHistoryBody.innerHTML = '<div class="stats-empty">暂无删除记录</div>';
        return;
      }
      delHistoryBody.innerHTML = list
        .map((h) => {
          const d = new Date(h.time);
          const pad = (n) => String(n).padStart(2, '0');
          const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
          return `<div class="up-stat"><span>${ts}</span><b>删除 ${h.count} 条</b></div>`;
        })
        .join('');
    });
  }

  /* ============ 作者 Steam 链接（点击跳转） ============ */
  const steamLink = document.getElementById('steamLink');
  if (steamLink) {
    steamLink.addEventListener('click', (e) => {
      e.preventDefault();
      chrome.tabs.create({ url: 'https://steamcommunity.com/id/MelonOvO/' });
    });
  }
})();
