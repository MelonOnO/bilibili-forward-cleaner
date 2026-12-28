/**
 * inject.js —— 运行在页面 MAIN world（与页面同源、同 cookie 上下文）
 * 由 manifest.json 以 content_scripts + world:"MAIN" 方式注入。
 *
 * 职责：
 *   1. 删除动态：调用 B站原生删除 API（POST /x/dynamic/delete）
 *   2. 捕获动态 feed 响应：hook fetch / XHR，解析「转发动态」列表。
 *      关键：type 字段是字符串枚举 "DYNAMIC_TYPE_FORWARD"（不是数字 1）
 *   3. 回传调试信息（type 实际值分布、id 字段名等），便于排查
 */
(function () {
  'use strict';

  const SOURCE = 'bfc-inject';

  function getCsrf() {
    const m = document.cookie.match(/(?:^|;\s*)bili_jct=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  /* ================= 删除动态 ================= */
  /**
   * 调用 B站当前 web 端删除动态接口（2026 抓包确认）：
   * POST /x/dynamic/feed/operate/remove?platform=web&csrf={bili_jct}
   * Body(JSON): {"dyn_id_str":"...","dyn_type":1,"rid_str":"..."}
   * 错误码：0 成功；-101 未登录；-111 csrf 失败；4101144 只能删自己的
   */
  async function deleteDynamic(dynamicId) {
    const csrf = getCsrf();
    if (!csrf) {
      return { code: -101, message: '未获取到登录凭证(bili_jct)，请确认已登录 B站' };
    }
    const url = 'https://api.bilibili.com/x/dynamic/feed/operate/remove'
      + '?platform=web&csrf=' + encodeURIComponent(csrf);

    const attempts = [
      { dyn_id_str: String(dynamicId), dyn_type: 1, rid_str: String(dynamicId) },
      { dyn_id_str: String(dynamicId) }
    ];
    let lastErr = null;
    for (const body of attempts) {
      try {
        const resp = await fetch(url, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const data = await resp.json();
        if (data && data.code === 0) return data;
        if (!lastErr) lastErr = data;
      } catch (e) {
        if (!lastErr) lastErr = { code: -1, message: String(e && e.message ? e.message : e) };
      }
    }
    return lastErr || { code: -1, message: '删除请求失败' };
  }

  window.addEventListener('message', function onMsg(event) {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== 'bfc-content') return;

    if (msg.type === 'DELETE_DYNAMIC') {
      deleteDynamic(String(msg.dynamicId))
        .then(function (data) {
          const ok = data && data.code === 0;
          const code = data && data.code;
          let text = ok ? '删除成功' : ((data && (data.message || data.msg)) || '删除失败');
          if (!ok && code != null) text = '[' + code + '] ' + text;
          window.postMessage({
            source: SOURCE,
            type: 'DELETE_RESULT',
            ok: !!ok,
            code: code,
            message: text,
            dynamicId: String(msg.dynamicId)
          }, '*');
        })
        .catch(function (err) {
          window.postMessage({
            source: SOURCE,
            type: 'DELETE_RESULT',
            ok: false,
            message: '网络请求异常: ' + (err && err.message ? err.message : err),
            dynamicId: String(msg.dynamicId)
          }, '*');
        });
    }
  });

  /* ================= 捕获动态 feed 响应 ================= */

  /** 判断某条动态是否为「转发动态」：兼容字符串/数字两种 type 取值 */
  function isForwardType(t) {
    return t === 'DYNAMIC_TYPE_FORWARD' || t === '17' || t === 17 || t === '1';
  }

  /** 递归提取文本：兼容字符串、数字、以及 B站富文本对象（summary/text/rich_text_nodes 等），避免 [object Object] */
  function toText(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) return v.map(toText).filter(Boolean).join('');
    if (typeof v === 'object') {
      if (typeof v.text === 'string' && v.text.trim()) return v.text;
      if (typeof v.title === 'string' && v.title.trim()) return v.title;
      if (typeof v.content === 'string' && v.content.trim()) return v.content;
      if (typeof v.summary === 'string' && v.summary.trim()) return v.summary;
      if (Array.isArray(v.rich_text_nodes)) return v.rich_text_nodes.map(toText).filter(Boolean).join('');
      if (Array.isArray(v.nodes)) return v.nodes.map(toText).filter(Boolean).join('');
    }
    return '';
  }

  /** 提取动态文本预览（转发动态优先取转发文案 desc.text，其次原动态 orig） */
  function extractPreview(it) {
    try {
      const dyn = (it.modules && it.modules.module_dynamic) || {};
      const descText = toText(dyn.desc && dyn.desc.text);
      if (descText) return descText;
      if (dyn.major) {
        const major = dyn.major;
        if (major.opus) {
          const t = toText(major.opus.summary) || toText(major.opus.title);
          if (t) return t;
        }
        if (major.archive) {
          const t = toText(major.archive.title);
          if (t) return t;
        }
        if (major.draw && Array.isArray(major.draw.items)) return '[图文]';
        if (major.live_rcmd) {
          const t = toText(major.live_rcmd.content);
          if (t) return t;
        }
        if (major.article) {
          const t = toText(major.article.title);
          if (t) return t;
        }
      }
      // 转发动态无文案时，尝试取原动态内容
      if (it.orig && it.orig.modules && it.orig.modules.module_dynamic) {
        const o = it.orig.modules.module_dynamic;
        const ot = toText(o.desc && o.desc.text);
        if (ot) return '转发了：' + ot.slice(0, 60);
      }
      return '[转发动态]';
    } catch (e) {
      return '[转发动态]';
    }
  }

  /** 提取被转发（原动态）作者名字（仅转发动态有 orig 字段） */
  function extractOrigAuthor(it) {
    try {
      if (it.orig && it.orig.modules && it.orig.modules.module_author) {
        return it.orig.modules.module_author.name || '';
      }
    } catch (e) {}
    return '';
  }

  /** 提取原动态（被转发内容）的完整文字，用于存档 */
  function extractOrigText(it) {
    try {
      const orig = it.orig;
      if (!orig || !orig.modules || !orig.modules.module_dynamic) return '';
      const md = orig.modules.module_dynamic;
      const parts = [];
      const descText = toText(md.desc && md.desc.text);
      if (descText) parts.push(descText);
      if (md.major) {
        const major = md.major;
        if (major.opus) {
          const t = toText(major.opus.summary) || toText(major.opus.title);
          if (t) parts.push(t);
        }
        if (major.archive) {
          const t = toText(major.archive.title);
          if (t) parts.push('【视频】' + t);
        }
        if (major.draw && Array.isArray(major.draw.items)) parts.push('【图文动态】');
        if (major.article) {
          const t = toText(major.article.title);
          if (t) parts.push('【专栏】' + t);
        }
        if (major.live_rcmd) {
          const t = toText(major.live_rcmd.content);
          if (t) parts.push(t);
        }
      }
      return parts.filter(Boolean).join('\n');
    } catch (e) {
      return '';
    }
  }

  /**
   * 解析动态 feed 响应，筛出转发动态，并回传调试信息
   * @param {object} data B站 /x/polymer/web-dynamic/v1/feed/* 的响应体
   * @param {string} url  请求地址（用于调试）
   */
  function handleFeedData(data, url) {
    if (!data || !data.data || !Array.isArray(data.data.items)) return;
    const items = data.data.items;

    // 调试信息：type 实际取值分布 + id 字段名 + 样本
    try {
      const typeCounts = {};
      items.forEach((it) => {
        const t = String(it && it.type);
        typeCounts[t] = (typeCounts[t] || 0) + 1;
      });
      const sample = items.find((it) => it && it.modules) || items[0] || {};
      const debug = {
        url: String(url || '').slice(0, 120),
        count: items.length,
        ids: items.map((it) => (it && it.id_str != null ? String(it.id_str) : null)).filter(Boolean),
        typeCounts: typeCounts,
        idKeys: sample.id_str !== undefined ? 'id_str' : (sample.id !== undefined ? 'id' : '?'),
        sampleType: String(sample.type),
        hasOrig: !!sample.orig
      };
      window.postMessage({ source: SOURCE, type: 'FEED_DEBUG', debug }, '*');
    } catch (e) {}

    // 解析转发动态
    const forwards = [];
    for (const it of items) {
      if (!it || !it.id_str) continue;
      if (!isForwardType(it.type)) continue;
      forwards.push({
        id: String(it.id_str),
        author: (it.modules && it.modules.module_author && it.modules.module_author.name) || '',
        origAuthor: extractOrigAuthor(it),
        origText: extractOrigText(it),
        preview: extractPreview(it).replace(/\s+/g, ' ').slice(0, 90)
      });
    }
    if (forwards.length) {
      window.postMessage({ source: SOURCE, type: 'FEED_FORWARDS', forwards }, '*');
    }
  }

  // ---- hook window.fetch ----
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const p = origFetch.apply(this, arguments);
        // 只统计空间动态接口 feed/space，避免把 feed/all 等其他动态流混入"当前动态"计数
        if (String(url).includes('/x/polymer/web-dynamic/v1/feed/space')) {
          p.then((resp) => {
            try {
              const clone = resp.clone();
              clone.json().then((data) => handleFeedData(data, url)).catch(() => {});
            } catch (e) {}
          }).catch(() => {});
        }
        return p;
      };
    }
  } catch (e) {}

  // ---- hook XMLHttpRequest ----
  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__bfcUrl = url;
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      const self = this;
      this.addEventListener('load', function () {
        try {
          if (self.__bfcUrl && String(self.__bfcUrl).includes('/x/polymer/web-dynamic/v1/feed/space')) {
            handleFeedData(JSON.parse(self.responseText), self.__bfcUrl);
          }
        } catch (e) {}
      });
      return origSend.apply(this, arguments);
    };
  } catch (e) {}

  console.info('[BFC] inject.js (MAIN world) 已就绪，网络钩子已启用');
})();
