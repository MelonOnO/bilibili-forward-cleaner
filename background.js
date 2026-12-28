/**
 * background.js —— Service Worker
 * 职责：接收 content script 的存档请求，用 chrome.downloads 静默保存 txt 到下载目录。
 * 说明：chrome.downloads 只能在扩展上下文（background/popup）调用，content script 无权直接使用，
 *      因此由 content script 通过消息把内容发到这里来完成落盘。
 */
// 抑制未处理的 rejection 触发 service worker 错误图标
self.addEventListener('unhandledrejection', (e) => {
  console.warn('[BFC bg] unhandled rejection suppressed:', e.reason);
  e.preventDefault();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'SAVE_TXT') return false;

  // 用 Promise.resolve().then 包裹异步流程，所有异常统一捕获
  Promise.resolve().then(async () => {
    try {
      const dataUrl = 'data:text/plain;charset=utf-8;base64,' + msg.base64;
      const downloadId = await new Promise((resolve, reject) => {
        try {
          chrome.downloads.download(
            { url: dataUrl, filename: msg.filename, saveAs: false, conflictAction: 'uniquify' },
            (id) => {
              if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
              } else {
                resolve(id);
              }
            }
          );
        } catch (e) {
          reject(e);
        }
      });
      sendResponse({ ok: true, downloadId });
    } catch (e) {
      // 静默记录，不抛错（避免触发 service worker 错误）
      console.warn('[BFC bg] save failed:', e && e.message);
      try { sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }); } catch (_) {}
    }
  });

  return true; // 保持消息通道以异步 sendResponse
});