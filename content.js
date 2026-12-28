/**
 * content.js —— B站转发动态批量清理（v1.1.3）
 * 运行页面：space.bilibili.com/{uid}/dynamic（个人空间「我的动态」页）及 t.bilibili.com
 *
 * v1.1.3 核心变更（不再依赖 B站 DOM class）：
 *   - 主力识别：监听 inject.js（MAIN world）捕获的动态 feed 响应中的「转发动态」(type=1)，
 *     拿到准确的 dynamic_id —— B站前端怎么改版都不怕
 *   - DOM 识别降级为后备：class 命中 + 「转发动态」文本全文兜底
 *   - 放宽卡片过滤（去掉 isValidDynamicCard 硬性过滤，避免 0 命中），
 *     能否进删除列表以「提取到动态 ID」为准
 *
 * 历史：
 *   v1.1.2 — 选择器过宽误命中（72 个非动态元素），收紧后反而 0 命中 → 本版弃用 DOM 依赖
 *   v1.1.1 — 改用 MAIN world content_scripts 注入
 *   v1.1.0 — 右下角浮窗批量删除
 *   v1.0.0 — 初版
 */
(() => {
  'use strict';

  const STYLE_ID = 'bfc-style';
  const SOURCE = 'bfc-content';
  const VERSION = '1.5.29';

  /** 动态卡片选择器（仅作后备，API 捕获为主力） */
  const CARD_SELECTORS = [
    '.bili-dyn-card--wrap',
    '.bili-dyn-card',
    '.bili-dyn-item',
    '.bili-dyn-list__item',
    '.bili-dyn-content',
    '.bili-opus-item',
    '.bili-opus-content',
    '.dyn-card',
    '.opus-item',
    '.bili-dyn'
  ];

  /** 转发标记关键词（「转发动态」四字必然存在，兼容「转发了动态」变体） */
  const FORWARD_TEXTS = ['转发动态', '转发了动态'];

  /** 诊断数据（供 popup 展示） */
  const diag = {
    active: false,
    cardCount: 0,
    markerCount: 0,
    fullTextHits: 0,
    apiForwards: 0,
    feedDebug: null,
    lastScan: null
  };

  /** 根据当前页面状态计算需要置顶提示的错误/提醒消息（无则返回 null） */
  function computeNotice() {
    if (!enabled) return null;
    if (location.hostname === 'space.bilibili.com') {
      if (!/\/dynamic(\/|$|\?)/.test(location.pathname)) {
        return '当前不是动态页，请打开 space.bilibili.com/{你的UID}/dynamic';
      }
      const selfUid = getSelfUid();
      if (!selfUid) return '未登录 B站，请先登录后再使用';
      const m = location.pathname.match(/^\/(\d{5,10})\//);
      if (!m || m[1] !== selfUid) return '当前是他人空间，扩展仅在自己的动态主页启用';
    }
    // 已激活页面但从未捕获到动态列表 → 提示刷新
    if (isActivePage() && !diag.feedDebug && items.length === 0) {
      return '未捕获到动态数据，请刷新动态页面后重试';
    }
    return null;
  }

  /** 读取当前登录用户自己的 UID（B站 cookie DedeUserID） */
  function getSelfUid() {
    try {
      const m = (document.cookie || '').match(/(?:^|;\s*)DedeUserID=(\d+)/);
      return m ? m[1] : null;
    } catch (e) {
      return null;
    }
  }

  /** 获取当前登录 B站账号信息（用户名/头像/UID），失败返回 null */
  async function fetchUserInfo() {
    try {
      const resp = await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' });
      const data = await resp.json();
      if (data && data.code === 0 && data.data && data.data.uname) {
        userInfo = {
          uname: data.data.uname,
          face: data.data.face || '',
          uid: data.data.mid != null ? String(data.data.mid) : ''
        };
        chrome.storage.local.set({ userInfo });
      } else {
        userInfo = null;
      }
    } catch (e) {
      userInfo = null;
    }
    return userInfo;
  }

  /** 仅在自己的空间主页（space.bilibili.com/{自己的uid}/dynamic）启用扩展 */
  function isActivePage() {
    if (location.hostname !== 'space.bilibili.com') return false;
    if (!/\/dynamic(\/|$|\?)/.test(location.pathname)) return false;
    const selfUid = getSelfUid();
    if (!selfUid) return false;
    const m = location.pathname.match(/^\/(\d{5,10})\//);
    return !!m && m[1] === selfUid;
  }

  let enabled = true;
  const stats = { total: 0, forward: 0, deleted: 0, failed: 0 };
  /** @type {{id:string,author:string,preview:string,card:HTMLElement|null,checked:boolean,removed:boolean}[]} */
  let items = [];
  let deleting = false;

  /** 累计检测到的转发 UP 主次数统计（跨会话持久化） */
  let upStats = {};
  /** 已计入 UP 统计的动态 ID（去重，刷新页面不重复计数） */
  let countedIds = {};
  /** API 捕获到的本页动态 ID 集合（去重，用于"当前动态"总数，与页面实际显示一致） */
  const feedIds = new Set();
  /** 当前登录的 B站用户信息（头像/用户名/UID），供 popup 标题右侧展示 */
  let userInfo = null;
  /** 删除历史记录（每次批量删除完成后的记录，持久化，最多保留 50 条） */
  let deleteHistory = [];

  /** 删除速度配置（可在 popup 中自定义默认模式参数；快速模式低于 15 条自动生效） */
  const DEFAULT_SETTINGS = {
    intervalMs: 800,        // 默认：每条删除之间的间隔（0.8 秒）
    batchSize: 15,          // 默认：每批条数
    batchPauseMs: 3000,     // 默认：每批之间的暂停（3 秒）
    rateLimitPauseMs: 2000, // 触发风控后的重试暂停
    quickThreshold: 15,     // 快速删除阈值：选中条数 < 此值时自动启用快速删除
    quickIntervalMs: 100    // 快速删除：每条间隔（毫秒）
  };
  let settings = { ...DEFAULT_SETTINGS };
  let showFab = true;          // 是否显示右下角悬浮窗
  let saveArchive = true;      // 是否保存存档 txt
  let totalDeleted = 0;        // 使用本扩展以来累计删除的动态总数

  /* ================= 样式 ================= */
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
.bfc-forward-card{outline:2px dashed rgba(232,51,74,.55);outline-offset:2px;border-radius:8px}
.bfc-fab{position:fixed;right:20px;bottom:20px;z-index:2147483646;display:flex;align-items:center;gap:8px;padding:10px 16px;border:none;border-radius:999px;background:linear-gradient(135deg,#ff4d5e,#e8334a);color:#fff;font-size:13px;font-weight:600;cursor:pointer;box-shadow:0 6px 20px rgba(232,51,74,.5);font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif;transition:transform .15s,filter .15s}
.bfc-fab:hover{transform:scale(1.04);filter:brightness(1.08)}
.bfc-fab-num{background:rgba(255,255,255,.25);border-radius:999px;padding:1px 8px;font-size:12px}
.bfc-panel{position:fixed;right:20px;bottom:20px;z-index:2147483646;width:340px;max-width:calc(100vw - 40px);max-height:70vh;display:none;flex-direction:column;background:#1e1f23;color:#e8e8ec;border-radius:14px;box-shadow:0 24px 60px rgba(0,0,0,.5);overflow:hidden;font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif;animation:bfc-pop .18s ease-out}
.bfc-panel.show{display:flex}
@keyframes bfc-pop{from{opacity:0;transform:scale(.94) translateY(8px)}to{opacity:1;transform:scale(1) translateY(0)}}
.bfc-guide{position:fixed;right:20px;bottom:96px;z-index:2147483647;width:280px;background:#232428;color:#e8e8ec;border:1px solid rgba(94,169,255,.4);border-radius:12px;padding:12px 14px;box-shadow:0 12px 32px rgba(0,0,0,.45);font-size:13px;line-height:1.6;animation:bfc-pop .2s ease-out}
.bfc-guide::after{content:"";position:absolute;right:32px;bottom:-8px;width:14px;height:14px;background:#232428;border-right:1px solid rgba(94,169,255,.4);border-bottom:1px solid rgba(94,169,255,.4);transform:rotate(45deg)}
.bfc-guide-title{font-weight:600;margin-bottom:6px;color:#fff}
.bfc-guide-close{position:absolute;top:8px;right:10px;background:none;border:none;color:#8a8b92;cursor:pointer;font-size:14px;line-height:1;padding:2px}
.bfc-guide-close:hover{color:#fff}
.bfc-panel-head{display:flex;align-items:center;justify-content:space-between;padding:14px 16px 8px}
.bfc-panel-title{font-size:14px;font-weight:600;color:#ff4d5e}
.bfc-panel-close{background:none;border:none;color:#8a8b92;font-size:20px;cursor:pointer;line-height:1;padding:0 4px;border-radius:6px}
.bfc-panel-close:hover{color:#fff;background:rgba(255,255,255,.08)}
.bfc-panel-info{padding:0 16px 10px;font-size:12px;color:#8a8b92}
.bfc-panel-info b{color:#ff4d5e}
.bfc-panel-list{flex:1;overflow-y:auto;padding:0 10px;border-top:1px solid rgba(255,255,255,.07);scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.22) transparent}
.bfc-panel-list::-webkit-scrollbar{width:6px}
.bfc-panel-list::-webkit-scrollbar-track{background:transparent}
.bfc-panel-list::-webkit-scrollbar-thumb{background:rgba(255,255,255,.18);border-radius:3px}
.bfc-panel-list::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,.32)}
.bfc-item{display:flex;gap:10px;align-items:flex-start;padding:10px 6px;border-bottom:1px solid rgba(255,255,255,.06);cursor:pointer}
.bfc-item:hover{background:rgba(255,255,255,.04)}
.bfc-item input{flex-shrink:0;margin-top:3px;accent-color:#e8334a}
.bfc-item-body{min-width:0;flex:1}
.bfc-item-author{font-size:12px;color:#e8e8ec;display:flex;align-items:baseline;gap:6px;flex-wrap:wrap}
.bfc-item-id{font-size:10px;color:#8a8b92}
.bfc-item-orig{font-size:11px;color:#5ea9ff;background:rgba(94,169,255,.12);padding:1px 6px;border-radius:4px}
.bfc-item-preview{font-size:11px;color:#9a9ba3;margin-top:3px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-all}
.bfc-empty{padding:28px 12px;text-align:center;color:#8a8b92;font-size:12px;line-height:1.8}
.bfc-empty-hint{color:#5ea9ff;font-size:11px;margin-top:6px}
.bfc-panel-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:14px 16px;border-top:1px solid rgba(255,255,255,.07)}
.bfc-panel-foot .bfc-check-all{font-size:13px;color:#cfd0d6;cursor:pointer;white-space:nowrap;display:flex;align-items:center;gap:7px;margin:0}
.bfc-panel-foot .bfc-check-all input{accent-color:#e8334a;width:16px;height:16px}
.bfc-auto-scroll{padding:8px 14px;font-size:12px;border-radius:8px;background:rgba(94,169,255,.12);color:#5ea9ff;border:1px solid rgba(94,169,255,.35);cursor:pointer;white-space:nowrap;transition:background .15s}
.bfc-auto-scroll:hover{background:rgba(94,169,255,.22)}
.bfc-auto-scroll.scrolling{background:rgba(232,51,74,.15);color:#ff9aa5;border-color:rgba(232,51,74,.4)}
.bfc-delete-selected{padding:9px 18px;font-size:13px;font-weight:600;border-radius:8px;background:#e8334a;color:#fff;border:none;cursor:pointer}
.bfc-delete-selected:disabled{opacity:.5;cursor:not-allowed}
.bfc-overlay{position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif}
.bfc-modal{width:420px;max-width:92vw;background:#1e1f23;color:#e8e8ec;border-radius:14px;box-shadow:0 24px 60px rgba(0,0,0,.5);overflow:hidden;animation:bfc-pop .18s ease-out}
.bfc-modal-head{display:flex;align-items:center;justify-content:space-between;padding:16px 18px 10px}
.bfc-modal-title{font-size:15px;font-weight:600;color:#ff4d5e}
.bfc-modal-close{background:none;border:none;color:#8a8b92;font-size:20px;cursor:pointer;line-height:1;padding:2px 6px;border-radius:6px}
.bfc-modal-close:hover{color:#fff;background:rgba(255,255,255,.08)}
.bfc-modal-body{padding:6px 18px 4px;font-size:13px;max-height:50vh;overflow-y:auto;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.22) transparent}
.bfc-modal-body::-webkit-scrollbar{width:6px}
.bfc-modal-body::-webkit-scrollbar-track{background:transparent}
.bfc-modal-body::-webkit-scrollbar-thumb{background:rgba(255,255,255,.18);border-radius:3px}
.bfc-modal-body::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,.32)}
.bfc-warn{margin:10px 0 4px;padding:8px 10px;border-radius:8px;background:rgba(232,51,74,.12);border:1px solid rgba(232,51,74,.3);color:#ffb3bb;font-size:12px;line-height:1.7}
.bfc-warn b{color:#ff4d5e}
.bfc-summary{list-style:none;margin:10px 0 4px;padding:0;font-size:12px}
.bfc-summary li{padding:6px 8px;border-bottom:1px solid rgba(255,255,255,.06);color:#cfd0d6;word-break:break-all}
.bfc-summary li b{color:#e8e8ec}
.bfc-summary-more{color:#8a8b92;text-align:center}
.bfc-progress{margin:10px 0 4px;padding:8px 10px;border-radius:8px;background:rgba(94,169,255,.12);border:1px solid rgba(94,169,255,.3);color:#b7d5ff;font-size:12px;text-align:center}
.bfc-modal-option{display:flex;align-items:center;gap:8px;padding:10px 0 4px;margin-top:8px;border-top:1px dashed rgba(255,255,255,.1);font-size:12px;color:#cfd0d6;cursor:pointer;user-select:none}
.bfc-modal-option input{accent-color:#5ea9ff;width:15px;height:15px;cursor:pointer}
.bfc-modal-foot{display:flex;justify-content:flex-end;gap:10px;padding:12px 18px 16px}
.bfc-btn{border:none;border-radius:8px;padding:8px 18px;font-size:13px;cursor:pointer;font-family:inherit;transition:filter .15s}
.bfc-btn:hover{filter:brightness(1.1)}
.bfc-btn-cancel{background:rgba(255,255,255,.1);color:#e8e8ec}
.bfc-btn-danger{background:linear-gradient(135deg,#ff4d5e,#e8334a);color:#fff;font-weight:600}
.bfc-btn-danger:disabled{opacity:.6;cursor:not-allowed}
.bfc-toast{position:fixed;top:24px;left:50%;transform:translateX(-50%);z-index:2147483647;padding:10px 20px;border-radius:10px;font-size:13px;color:#fff;background:rgba(30,31,35,.95);box-shadow:0 8px 24px rgba(0,0,0,.35);font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif;transition:opacity .3s,transform .3s;max-width:80vw}
.bfc-toast-success{border-left:3px solid #2ecc71}
.bfc-toast-error{border-left:3px solid #e8334a}
.bfc-toast-info{border-left:3px solid #5ea9ff}
.bfc-toast-out{opacity:0;transform:translateX(-50%) translateY(-8px)}
`;
    (document.head || document.documentElement).appendChild(style);
  }

  /* ================= 工具函数 ================= */
  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function removeCard(card) {
    if (!card || !card.isConnected) return;
    card.style.transition = 'opacity .3s, transform .3s';
    card.style.opacity = '0';
    card.style.transform = 'scale(.95)';
    setTimeout(() => card.remove(), 300);
  }

  /** 判断卡片是否为「转发动态」：先匹配短文本标记，再全文兜底（四字必然存在） */
  function isForwardCard(card) {
    if (card.dataset.bfcChecked === '1') return card.dataset.bfcForward === '1';
    card.dataset.bfcChecked = '1';
    let forward = false;

    const els = card.querySelectorAll('*');
    for (const el of els) {
      let directText = '';
      for (const child of el.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) directText += child.nodeValue;
      }
      directText = directText.trim();
      if (!directText || directText.length > 12) continue;
      for (const kw of FORWARD_TEXTS) {
        if (directText.includes(kw)) { forward = true; break; }
      }
      if (forward) break;
    }
    if (forward) diag.markerCount++;

    if (!forward) {
      const full = (card.textContent || '').replace(/\s+/g, '');
      for (const kw of FORWARD_TEXTS) {
        if (full.includes(kw)) { forward = true; diag.fullTextHits++; break; }
      }
    }

    card.dataset.bfcForward = forward ? '1' : '0';
    return forward;
  }

  /** 后备：按 class 收集候选卡片（不过滤，识别靠 isForwardCard + id 提取） */
  function collectCardsByClass() {
    const found = [];
    const seen = new Set();
    for (const sel of CARD_SELECTORS) {
      document.querySelectorAll(sel).forEach((el) => {
        if (!seen.has(el)) { seen.add(el); found.push(el); }
      });
    }
    diag.cardCount = found.length;
    return found;
  }

  /** 全页查找「转发动态」短文本标记元素（后备兜底） */
  function findForwardMarkerElements() {
    const result = [];
    const all = document.querySelectorAll('div, span, a, p, li, section, b, strong, h1, h2, h3, h4');
    for (const el of all) {
      if (el.children.length > 4) continue;
      let directText = '';
      for (const child of el.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) directText += child.nodeValue;
      }
      directText = directText.trim();
      if (!directText || directText.length > 12) continue;
      for (const kw of FORWARD_TEXTS) {
        if (directText.includes(kw)) { result.push(el); diag.markerCount++; break; }
      }
    }
    return result;
  }

  /** 后备：从标记元素向上找卡片容器（启发式：有 id / 动态链接 / 图片，文本量适中） */
  function findCardFallback(markerEl) {
    let best = null;
    let bestScore = 0;
    for (let cur = markerEl, depth = 0; cur && cur !== document.body && depth < 15; cur = cur.parentElement, depth++) {
      if (!cur.getAttribute || !cur.querySelectorAll) continue;
      const len = (cur.textContent || '').length;
      if (len < 30 || len > 100000) continue;
      let score = 0;
      const did = cur.getAttribute('data-id');
      if (did && /^\d+$/.test(did.trim())) score += 3;
      if (cur.querySelector('a[href*="t.bilibili.com"], a[href*="/opus/"]')) score += 2;
      if (cur.querySelector('img')) score += 1;
      if (cur.querySelector('[class*="author"], [class*="header"]')) score += 1;
      if (score > bestScore) { bestScore = score; best = cur; }
    }
    return bestScore >= 2 ? best : null;
  }

  function extractDynamicId(card) {
    if (!card) return null;
    let v = card.getAttribute && card.getAttribute('data-id');
    if (v && /^\d+$/.test(v.trim())) return v.trim();

    const idEl = card.querySelector('[data-id]');
    if (idEl) {
      v = idEl.getAttribute('data-id');
      if (v && /^\d+$/.test(v.trim())) return v.trim();
    }

    const links = card.querySelectorAll('a[href]');
    for (const a of links) {
      const href = a.href || '';
      let m = href.match(/t\.bilibili\.com\/(\d+)/);
      if (m) return m[1];
      m = href.match(/bilibili\.com\/opus\/(\d+)/);
      if (m) return m[1];
      m = href.match(/dynamic_id=(\d+)/);
      if (m) return m[1];
    }
    return null;
  }

  function getCardInfo(card) {
    let author = '';
    const headerImg = card.querySelector(
      '.bili-dyn-card__header img, .bili-dyn-item__header img, .dyn-header img, [class*="dyn-header"] img, [class*="card__header"] img'
    );
    if (headerImg) {
      author = headerImg.alt || headerImg.getAttribute('data-name') || '';
    }
    const preview = (card.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90);
    return { author: author.trim(), preview, id: extractDynamicId(card) };
  }

  /** 在 DOM 中按动态 ID 找卡片（用于高亮 / 删除后移除） */
  function findCardById(id) {
    try {
      let el = document.querySelector(`[data-id="${id}"]`);
      if (el) return el;
      const links = document.querySelectorAll(`a[href*="${id}"]`);
      for (const a of links) {
        let cur = a;
        for (let i = 0; i < 8 && cur && cur !== document.body; i++, cur = cur.parentElement) {
          const did = cur.getAttribute && cur.getAttribute('data-id');
          if (did && did.trim() === id) return cur;
        }
      }
    } catch (e) {}
    return null;
  }

  /* ================= 浮窗 UI ================= */
  let fab = null;
  let panel = null;

  function buildUI() {
    if (fab || panel) return;

    fab = document.createElement('button');
    fab.className = 'bfc-fab';
    fab.innerHTML = '<span>🔄 转发动态</span><span class="bfc-fab-num">0</span>';
    fab.title = '打开转发动态批量清理';
    fab.addEventListener('click', () => {
      fab.style.display = 'none';
      panel.classList.add('show');
      renderPanel();
    });
    document.body.appendChild(fab);

    panel = document.createElement('div');
    panel.className = 'bfc-panel';
    panel.innerHTML = `
      <div class="bfc-panel-head">
        <span class="bfc-panel-title">🔄 转发动态批量清理</span>
        <button class="bfc-panel-close" title="收起">×</button>
      </div>
      <div class="bfc-panel-info">已识别 <b id="bfc-count">0</b> 条转发动态，勾选后批量删除</div>
      <div class="bfc-panel-list"></div>
      <div class="bfc-panel-foot">
        <label class="bfc-check-all"><input type="checkbox" id="bfc-checkAll" /> 全选</label>
        <button class="bfc-auto-scroll" id="bfc-autoScroll">⬇ 自动滚动</button>
        <button class="bfc-btn bfc-delete-selected" id="bfc-deleteSelected" disabled>删除选中 (0)</button>
      </div>`;
    document.body.appendChild(panel);

    panel.querySelector('.bfc-panel-close').addEventListener('click', () => {
      panel.classList.remove('show');
      fab.style.display = '';
    });
    panel.querySelector('#bfc-checkAll').addEventListener('change', (e) => {
      items.forEach((it) => { if (!it.removed) it.checked = e.target.checked; });
      renderList();
    });
    panel.querySelector('#bfc-deleteSelected').addEventListener('click', onDeleteSelected);

    // 自动滚动按钮：滚动中再点一次 = 停止滚动
    const asBtn = panel.querySelector('#bfc-autoScroll');
    asBtn.addEventListener('click', () => {
      if (autoScrolling) {
        autoScrollStop = true;
      } else {
        autoScrollToBottom(60);
      }
    });
  }

  function updateFab() {
    if (!fab) return;
    const n = items.filter((it) => !it.removed).length;
    const numEl = fab.querySelector('.bfc-fab-num');
    if (n > 0) {
      numEl.textContent = n;
      numEl.style.display = '';
    } else {
      numEl.style.display = 'none';
    }
    fab.style.display = showFab ? '' : 'none';
  }

  /** 首次使用引导：提示悬浮窗位置（仅显示一次，点 × 或 8 秒后消失） */
  function maybeShowFabGuide() {
    if (!showFab || !fab) return;
    if (document.getElementById('bfc-guide')) return;
    chrome.storage.local.get({ fabGuideShown: false }, (res) => {
      if (res.fabGuideShown) return;
      const guide = document.createElement('div');
      guide.className = 'bfc-guide';
      guide.id = 'bfc-guide';
      guide.innerHTML =
        '<button class="bfc-guide-close" title="知道了">×</button>' +
        '<div class="bfc-guide-title">💡 首次使用提示</div>' +
        '右下角的悬浮窗（🥵 图标）在这里！点击即可打开面板，勾选「转发动态」批量删除。';
      const dismiss = () => {
        if (guide.isConnected) {
          guide.remove();
          chrome.storage.local.set({ fabGuideShown: true });
        }
      };
      guide.querySelector('.bfc-guide-close').addEventListener('click', dismiss);
      document.body.appendChild(guide);
      setTimeout(dismiss, 8000);
    });
  }

  // 面板底部进度条已在 v1.5.3 移除（删除进度改由确认弹窗内 .bfc-progress 展示）

  function renderPanel() {
    if (!panel) return;
    const n = items.filter((it) => !it.removed).length;
    panel.querySelector('#bfc-count').textContent = n;
    renderList();
  }

  function renderList() {
    if (!panel) return;
    const listEl = panel.querySelector('.bfc-panel-list');
    const live = items.filter((it) => !it.removed);
    listEl.innerHTML = '';
    if (!live.length) {
      listEl.innerHTML =
        '<div class="bfc-empty">未识别到转发动态<br/>请确认已在 <b>space.bilibili.com/{uid}/dynamic</b><div class="bfc-empty-hint">刷新页面或点弹窗「立即扫描」可重试</div></div>';
    }
    live.forEach((it) => {
      const row = document.createElement('label');
      row.className = 'bfc-item';
      row.innerHTML = `
        <input type="checkbox" class="bfc-item-check" ${it.checked ? 'checked' : ''} />
        <div class="bfc-item-body">
          <div class="bfc-item-author">${escapeHtml(it.author || '未知')}${it.origAuthor ? ` <span class="bfc-item-orig">← @${escapeHtml(it.origAuthor)}</span>` : ''} <span class="bfc-item-id">#${escapeHtml(it.id)}</span></div>
          <div class="bfc-item-preview">${escapeHtml(it.preview || '（无文本）')}</div>
        </div>`;
      row.querySelector('input').addEventListener('change', (e) => {
        it.checked = e.target.checked;
        updateFooter();
      });
      listEl.appendChild(row);
    });
    updateFooter();
  }

  function updateFooter() {
    if (!panel) return;
    const n = items.filter((it) => !it.removed && it.checked).length;
    const btn = panel.querySelector('#bfc-deleteSelected');
    btn.disabled = n === 0 || deleting;
    btn.textContent = `删除选中 (${n})`;
    const live = items.filter((it) => !it.removed);
    const all = panel.querySelector('#bfc-checkAll');
    all.checked = live.length > 0 && live.every((it) => it.checked);
  }

  /* ================= 确认框 & 删除 ================= */
  let currentOverlay = null;
  function closeModal() {
    if (currentOverlay) {
      currentOverlay.remove();
      currentOverlay = null;
    }
  }

  function showToast(text, type) {
    const t = document.createElement('div');
    t.className = 'bfc-toast bfc-toast-' + (type || 'info');
    t.textContent = text;
    document.body.appendChild(t);
    setTimeout(() => {
      t.classList.add('bfc-toast-out');
      setTimeout(() => t.remove(), 320);
    }, 2400);
  }

  /** 生成存档 txt 文本 */
  function buildArchiveTxt(records) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    let out = 'B站转发动态存档\n';
    out += '导出时间：' + ts + '\n';
    out += '共 ' + records.length + ' 条\n';
    out += '='.repeat(48) + '\n\n';
    records.forEach((r, i) => {
      out += '【' + (i + 1) + '】动态ID：' + r.id + '\n';
      out += '转发者：' + (r.author || '未知') + '\n';
      if (r.origAuthor) out += '被转发UP：@' + r.origAuthor + '\n';
      out += '内容：\n' + (r.origText || r.preview || '（无文字内容）') + '\n';
      out += '-'.repeat(48) + '\n\n';
    });
    return out;
  }

  /** 存档 txt：内容发给 background 静默落盘到下载目录（content script 无权直接访问 chrome.downloads） */
  function saveTxt(content) {
    return new Promise((resolve) => {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const filename = `bilibili转发动态存档_${stamp}.txt`;
      const base64 = btoa(unescape(encodeURIComponent(content)));
      try {
        chrome.runtime.sendMessage({ type: 'SAVE_TXT', base64, filename }, (res) => {
          resolve(res && res.ok ? filename : null);
        });
      } catch (e) {
        console.warn('[BFC] 存档失败', e);
        resolve(null);
      }
    });
  }

  /** 判断是否为 B站删除动态后产生的异常跳转 URL（双重拼接 / 缺冒号） */
  function isBadUrl(href) {
    return href.includes('https//') || href.includes('space.bilibili.comhttps');
  }

  /** 删除后 URL 守卫：检测到异常跳转时自动修正回正确地址 */
  function guardUrl(safeUrl, durationMs) {
    if (!safeUrl) return;
    const limit = durationMs || 8000;
    const start = Date.now();
    const timer = setInterval(() => {
      if (isBadUrl(location.href)) {
        clearInterval(timer);
        console.warn('[BFC] 检测到异常跳转，自动修正 ->', safeUrl);
        location.replace(safeUrl);
      } else if (Date.now() - start > limit) {
        clearInterval(timer);
      }
    }, 300);
  }

  function requestDelete(dynamicId) {
    return new Promise((resolve) => {
      const handler = (event) => {
        const msg = event.data;
        if (!msg || msg.source !== 'bfc-inject' || msg.type !== 'DELETE_RESULT') return;
        if (String(msg.dynamicId) !== String(dynamicId)) return;
        window.removeEventListener('message', handler);
        resolve({ ok: !!msg.ok, code: msg.code, message: msg.message });
      };
      window.addEventListener('message', handler);
      window.postMessage({ source: SOURCE, type: 'DELETE_DYNAMIC', dynamicId }, '*');
      setTimeout(() => {
        window.removeEventListener('message', handler);
        resolve({ ok: false, code: -2, message: '删除请求超时' });
      }, 15000);
    });
  }

  function updateDeleteProgress(done, total, okN, failN, hint) {
    if (!currentOverlay) return;
    const p = currentOverlay.querySelector('.bfc-progress');
    if (p) {
      p.style.display = '';
      p.textContent = hint || `正在删除 ${done}/${total}（成功 ${okN}，失败 ${failN}）…`;
    }
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /** 自动滚动运行状态（支持取消：滚动中再触发一次即停止） */
  let autoScrolling = false;
  let autoScrollStop = false;

  /** 自动滚动到动态列表最下方，触发滚动加载，直到加载完成（滚动高度连续 3 次不变）或用户取消 */
  async function autoScrollToBottom(maxRounds) {
    autoScrolling = true;
    autoScrollStop = false;
    const max = maxRounds || 60;
    let lastH = 0, stable = 0;
    const asBtn = document.getElementById('bfc-autoScroll');
    if (asBtn) { asBtn.textContent = '⏹ 停止滚动'; asBtn.classList.add('scrolling'); }
    showToast('⬇ 开始自动滚动加载动态…（再点一次「停止滚动」可取消）', 'info');
    for (let i = 0; i < max; i++) {
      if (autoScrollStop) break;
      const doc = document.scrollingElement || document.documentElement;
      doc.scrollTop = doc.scrollHeight;
      await sleep(700);
      const h = doc.scrollHeight;
      if (h === lastH) {
        stable++;
        if (stable >= 3) break;
      } else {
        stable = 0;
      }
      lastH = h;
    }
    const wasCancelled = autoScrollStop;
    autoScrolling = false;
    autoScrollStop = false;
    if (asBtn) { asBtn.textContent = '⬇ 自动滚动'; asBtn.classList.remove('scrolling'); }
    scan();
    if (panel && panel.classList.contains('show')) renderPanel();
    showToast(wasCancelled ? '⏹ 已取消自动滚动' : '✅ 已滚动到底部，动态加载完成', wasCancelled ? 'info' : 'success');
  }

  /** B站风控/限流类错误码（触发后暂停重试） */
  const RATE_LIMIT_CODES = [-352, -509, -412, -799, -100];
  function isRateLimited(code) {
    return RATE_LIMIT_CODES.indexOf(code) !== -1;
  }

  function showConfirmModal(selected, onConfirm) {
    closeModal();
    const overlay = document.createElement('div');
    overlay.className = 'bfc-overlay';
    const summaryHtml = selected
      .slice(0, 5)
      .map(
        (it) =>
          `<li><b>${escapeHtml(it.author || '未知')}</b>${it.origAuthor ? ` <span class="bfc-item-orig">← @${escapeHtml(it.origAuthor)}</span>` : ''}：${escapeHtml((it.preview || '').slice(0, 42))}</li>`
      )
      .join('');
    overlay.innerHTML = `
      <div class="bfc-modal">
        <div class="bfc-modal-head">
          <span class="bfc-modal-title">⚠️ 确认批量删除 ${selected.length} 条转发动态？</span>
          <button class="bfc-modal-close" title="取消">×</button>
        </div>
        <div class="bfc-modal-body">
          <div class="bfc-warn">删除后<b>不可恢复</b>。此操作等价于卡片右上角「···」菜单里的删除。</div>
          <ul class="bfc-summary">${summaryHtml}${selected.length > 5 ? `<li class="bfc-summary-more">… 共 ${selected.length} 条</li>` : ''}</ul>
          <div class="bfc-progress" style="display:none"></div>
          <label class="bfc-modal-option">
            <input type="checkbox" id="bfc-modalSaveTxt"${saveArchive ? ' checked' : ''} /> 删除后保存 txt 文件到下载目录
          </label>
        </div>
        <div class="bfc-modal-foot">
          <button class="bfc-btn bfc-btn-cancel">取消</button>
          <button class="bfc-btn bfc-btn-danger">确认批量删除</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    currentOverlay = overlay;

    const close = () => closeModal();
    overlay.querySelector('.bfc-modal-close').addEventListener('click', close);
    overlay.querySelector('.bfc-btn-cancel').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

    // 弹窗内"保存 txt"勾选 → 同步设置
    overlay.querySelector('#bfc-modalSaveTxt').addEventListener('change', (e) => {
      saveArchive = e.target.checked;
      chrome.storage.local.set({ saveArchive });
    });

    overlay.querySelector('.bfc-btn-danger').addEventListener('click', () => onConfirm(overlay));
  }

  async function onDeleteSelected() {
    if (deleting) return;
    const selected = items.filter((it) => !it.removed && it.checked);
    if (!selected.length) return;

    showConfirmModal(selected, (overlay) => {
      const safeUrl = location.href;
      deleting = true;
      const dangerBtn = overlay.querySelector('.bfc-btn-danger');
      dangerBtn.disabled = true;
      dangerBtn.textContent = '删除中…';
      overlay.querySelector('.bfc-btn-cancel').disabled = true;
      overlay.querySelector('.bfc-modal-close').disabled = true;

      (async () => {
        const total = selected.length;
        let done = 0, okN = 0, failN = 0, noDom = 0;
        let firstErr = null;
        const archived = [];
        const batchSize = Math.max(1, settings.batchSize || 10);
        // 快速删除：选中条数 < 阈值时自动生效（约 0.1 秒/条，经验上低于阈值不会被限流）
        const useFast = total < (settings.quickThreshold || 15);
        const perItemDelay = useFast ? (settings.quickIntervalMs || 100) : (settings.intervalMs || 500);
        showToast(
          useFast
            ? `⚡ 快速删除（低于 ${settings.quickThreshold || 15} 条自动生效，约 0.1s/条，共 ${total} 条）`
            : `删除中（每条间隔 ${(perItemDelay / 1000).toFixed(1)}s，共 ${total} 条）`,
          'info'
        );
        for (let i = 0; i < selected.length; i++) {
          const it = selected[i];
          let res = await requestDelete(it.id);

          // 限流重试：遇风控错误码按设置暂停后重试（最多 5 次）
          let retries = 0;
          while (isRateLimited(res.code) && retries < 5) {
            retries++;
            const rp = settings.rateLimitPauseMs || 2000;
            updateDeleteProgress(done, total, okN, failN,
              `已触发限流（code ${res.code}），暂停 ${rp / 1000}s 后自动重试（第 ${retries} 次）…`);
            await sleep(rp);
            res = await requestDelete(it.id);
          }

          done++;
          if (res.ok) {
            okN++;
            stats.deleted++;
            archived.push({
              id: it.id,
              author: it.author,
              origAuthor: it.origAuthor,
              origText: it.origText,
              preview: it.preview
            });
            if (it.card) removeCard(it.card);
            else noDom++;
            it.removed = true;
          } else {
            failN++;
            stats.failed++;
            if (!firstErr) firstErr = res;
          }
          updateDeleteProgress(done, total, okN, failN,
            useFast
              ? `⚡ 快速删除 · 已删 ${done}/${total}（成功 ${okN}，失败 ${failN}）`
              : `正在删除 ${done}/${total}（成功 ${okN}，失败 ${failN}）…`);

          // 节奏控制
          if (i < selected.length - 1) {
            if (perItemDelay > 0) await sleep(perItemDelay);
            // 快速模式跳过批次暂停（避免太慢）
            if (!useFast && (i + 1) % batchSize === 0 && settings.batchPauseMs > 0) {
              updateDeleteProgress(done, total, okN, failN,
                `已处理 ${batchSize} 条，暂停 ${settings.batchPauseMs / 1000}s 规避限流…`);
              await sleep(settings.batchPauseMs);
            }
          }
        }
        deleting = false;
        items = items.filter((it) => !it.removed);
        closeModal();
        renderPanel();
        updateFab();
        let msg = `批量删除完成：成功 ${okN} 条${failN ? '，失败 ' + failN + ' 条' : ''}`;
        if (firstErr) msg += `（首个错误：${firstErr.message}）`;
        if (noDom > 0) msg += `（${noDom} 条已删除，刷新页面即可看到变化）`;
        showToast(msg, failN ? 'error' : 'success');

        // 删除成功后按设置生成存档 txt（静默保存到下载目录）
        if (saveArchive && archived.length) {
          const filename = await saveTxt(buildArchiveTxt(archived));
          if (filename) {
            showToast(`已存档 ${archived.length} 条到 ${filename}`, 'info');
          }
        }

        // 守卫：若 B站页面在删除后跳到异常 URL，自动修正回删除前的地址
        guardUrl(safeUrl);

        // 累计删除总数 + 删除历史记录（跨会话持久化，历史最多保留 50 条）
        if (okN > 0) {
          totalDeleted += okN;
          deleteHistory.unshift({ time: Date.now(), count: okN });
          if (deleteHistory.length > 50) deleteHistory.length = 50;
          chrome.storage.local.set({ totalDeleted, deleteHistory });
        }
      })();
    });
  }

  /* ================= 扫描（DOM 后备路径） ================= */
  function scan() {
    if (!enabled) return;
    const active = isActivePage();
    diag.active = active;
    diag.lastScan = Date.now();
    if (!active) return;

    const cards = collectCardsByClass();
    // "当前动态"总数以 API 捕获去重数为准（更准确）；API 未捕获时用 DOM 命中数兜底
    stats.total = feedIds.size || cards.length;
    const seen = new Set(items.map((it) => it.id));

    cards.forEach((card) => {
      if (card.dataset.bfcProcessed === '1') return;
      if (isForwardCard(card)) {
        card.dataset.bfcProcessed = '1';
        const info = getCardInfo(card);
        card.classList.add('bfc-forward-card');
        if (info.id && !seen.has(info.id)) {
          items.push({ id: info.id, author: info.author, preview: info.preview, card, checked: true, removed: false });
          seen.add(info.id);
        }
      }
    });

    // 标记反推兜底
    if (cards.length === 0) {
      findForwardMarkerElements().forEach((marker) => {
        const card = findCardFallback(marker);
        if (card && card.dataset.bfcProcessed !== '1' && isForwardCard(card)) {
          card.dataset.bfcProcessed = '1';
          const info = getCardInfo(card);
          card.classList.add('bfc-forward-card');
          if (info.id && !seen.has(info.id)) {
            items.push({ id: info.id, author: info.author, preview: info.preview, card, checked: true, removed: false });
            seen.add(info.id);
          }
        }
      });
    }

    // 只过滤掉"card 存在但已脱离 DOM"的项；API 捕获的 card=null 项必须保留（删除照常进行）
    items = items.filter((it) => !it.card || it.card.isConnected);
    stats.forward = items.filter((it) => !it.removed).length;
    updateFab();
    if (panel && panel.classList.contains('show')) renderPanel();
  }

  /* ================= API 捕获路径（主力） ================= */
  /** UP 统计防抖保存（每 1s 写一次 storage，避免频繁写入） */
  let statsSaveTimer = null;
  function scheduleSaveUpStats() {
    clearTimeout(statsSaveTimer);
    statsSaveTimer = setTimeout(() => {
      chrome.storage.local.set({ upStats, countedIds });
    }, 1000);
  }

  /** 合并 inject.js 捕获到的转发动态列表 */
  function mergeForwards(forwards) {
    if (!Array.isArray(forwards) || !forwards.length) return;
    let changed = false;
    const existing = new Set(items.map((it) => it.id));
    forwards.forEach((f) => {
      if (!f || !f.id || existing.has(f.id)) return;
      existing.add(f.id);
      // 累计检测到的转发 UP 主次数（按动态 ID 去重，刷新页面不重复计数）
      if (f.origAuthor && !countedIds[f.id]) {
        countedIds[f.id] = 1;
        upStats[f.origAuthor] = (upStats[f.origAuthor] || 0) + 1;
        scheduleSaveUpStats();
      }
      const card = findCardById(f.id);
      if (card) {
        card.dataset.bfcProcessed = '1';
        card.classList.add('bfc-forward-card');
      }
      items.push({
        id: f.id,
        author: f.author || '',
        origAuthor: f.origAuthor || '',
        origText: f.origText || '',
        preview: f.preview || '',
        card,
        checked: true,
        removed: false
      });
      diag.apiForwards++;
      changed = true;
    });
    if (changed) {
      stats.forward = items.filter((it) => !it.removed).length;
      updateFab();
      if (panel && panel.classList.contains('show')) renderPanel();
    }
  }

  /* ================= 与 inject.js / popup 通信 ================= */
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== 'bfc-inject') return;
    if (msg.type === 'FEED_FORWARDS') {
      mergeForwards(msg.forwards);
    } else if (msg.type === 'FEED_DEBUG') {
      diag.feedDebug = msg.debug;
      // 用 API 实际返回的动态 ID 去重统计"当前动态"总数（与页面显示一致，避免 DOM 误命中偏多）
      if (msg.debug && Array.isArray(msg.debug.ids)) {
        msg.debug.ids.forEach((id) => { if (id != null) feedIds.add(String(id)); });
        stats.total = feedIds.size;
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return false;
    switch (msg.type) {
      case 'BFC_GET_STATS':
        // popup 打开时若尚未获取到账号信息则立即拉取一次（避免必须刷新页面才有个人信息）
        (async () => {
          if (!userInfo) await fetchUserInfo();
          sendResponse({ ...stats, totalDeleted, enabled, active: isActivePage(), diag, version: VERSION, autoScrolling, userInfo, notice: computeNotice() });
        })();
        return true;
      case 'BFC_SCAN':
        scan();
        sendResponse({ ok: true });
        break;
      case 'BFC_AUTO_SCROLL':
        // 滚动中再触发 = 取消；未滚动 = 开始滚动
        if (autoScrolling) {
          autoScrollStop = true;
          sendResponse({ ok: true, stopped: true });
        } else {
          autoScrollToBottom(60).then(() => sendResponse({ ok: true }));
          return true;
        }
        break;
      case 'BFC_SET_ENABLED':
        enabled = !!msg.enabled;
        chrome.storage.local.set({ enabled });
        if (enabled) scan();
        else hideUI();
        sendResponse({ ok: true });
        break;
      case 'BFC_SET_SHOW_FAB':
        showFab = msg.show !== false;
        chrome.storage.local.set({ showFab });
        updateFab();
        sendResponse({ ok: true });
        break;
      case 'BFC_GET_UID': {
        const m = location.pathname.match(/^\/(\d{5,10})\//);
        sendResponse({ uid: m ? m[1] : null });
        break;
      }
      case 'BFC_GET_SELF_UID':
        sendResponse({ uid: getSelfUid() });
        break;
      default:
        return false;
    }
    return false;
  });

  function hideUI() {
    if (fab) fab.style.display = 'none';
    if (panel) panel.classList.remove('show');
    document.querySelectorAll('.bfc-forward-card').forEach((c) => c.classList.remove('bfc-forward-card'));
  }

  /* ================= 初始化 ================= */
  console.info(`[BFC v${VERSION}] 内容脚本已注入，当前页面: ${location.href}`);
  injectStyle();

  if (isActivePage()) {
    buildUI();
    chrome.storage.local.get({ enabled: true, settings: DEFAULT_SETTINGS, showFab: true, totalDeleted: 0 }, (res) => {
      enabled = res.enabled !== false;
      settings = { ...DEFAULT_SETTINGS, ...(res.settings || {}) };
      showFab = res.showFab !== false;
      totalDeleted = res.totalDeleted || 0;
      updateFab();
      setTimeout(maybeShowFabGuide, 1000); // FAB 就位后提示其位置（仅首次）
      if (enabled) setTimeout(scan, 500);
      fetchUserInfo(); // 拉取当前登录账号信息供 popup 展示
    });
  }

  // 读取设置 + 监听变更（popup 改设置实时生效）
  chrome.storage.local.get({ settings: DEFAULT_SETTINGS, showFab: true, saveArchive: true, totalDeleted: 0 }, (res) => {
    settings = { ...DEFAULT_SETTINGS, ...(res.settings || {}) };
    showFab = res.showFab !== false;
    saveArchive = res.saveArchive !== false;
    totalDeleted = res.totalDeleted || 0;
    updateFab();
  });
  // 读取累计 UP 主统计
  chrome.storage.local.get({ upStats: {}, countedIds: {} }, (res) => {
    upStats = res.upStats || {};
    countedIds = res.countedIds || {};
  });
  // 读取删除历史记录
  chrome.storage.local.get({ deleteHistory: [] }, (res) => {
    deleteHistory = res.deleteHistory || [];
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.settings) {
      settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    }
    if (changes.showFab) {
      showFab = changes.showFab.newValue !== false;
      updateFab();
    }
    if (changes.saveArchive) {
      saveArchive = changes.saveArchive.newValue !== false;
    }
    if (changes.totalDeleted) {
      totalDeleted = changes.totalDeleted.newValue || 0;
    }
  });

  let scanTimer = null;
  const observer = new MutationObserver(() => {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 400);
  });
  const startObserver = () => {
    if (document.body && !observer.__started) {
      observer.__started = true;
      observer.observe(document.body, { childList: true, subtree: true });
    }
  };
  if (document.body) startObserver();
  else document.addEventListener('DOMContentLoaded', startObserver);

  const routeTimer = setInterval(() => {
    if (isActivePage()) {
      if (!fab && !panel) buildUI();
      scan();
    }
  }, 2000);
  window.addEventListener('beforeunload', () => clearInterval(routeTimer));
})();
