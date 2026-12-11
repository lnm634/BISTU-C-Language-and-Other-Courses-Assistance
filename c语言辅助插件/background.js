/* =========================================================
 * background.js —— 只做一件事：替页面调 DeepSeek
 * 放在 background 的原因：
 *   1) API Key 不进入页面上下文（content script 的变量页面读不到，
 *      但 key 也不该跟着页面生命周期走）
 *   2) 不受作业页面的 CSP / 跨域策略影响
 * ========================================================= */

const API_URL = 'https://api.deepseek.com/chat/completions';
const MODEL = 'deepseek-chat';

async function getKey() {
  try {
    const got = await chrome.storage.local.get('qs_ai_key');
    return (got && got.qs_ai_key) || '';
  } catch (e) {
    return '';
  }
}

async function callDeepSeek(messages, maxTokens) {
  const key = await getKey();
  if (!key) return { ok: false, error: 'NO_KEY' };

  let res;
  try {
    res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + key
      },
      body: JSON.stringify({
        model: MODEL,
        messages,
        temperature: 0,          // 解题要稳定，不要发挥
        max_tokens: maxTokens || 80,
        stream: false
      })
    });
  } catch (e) {
    return { ok: false, error: '网络错误：' + e.message };
  }

  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 200); } catch (e) {}
    const hint = res.status === 401 ? '（Key 无效或已失效）'
               : res.status === 402 ? '（余额不足）'
               : res.status === 429 ? '（请求太频繁，等几秒）' : '';
    return { ok: false, error: 'HTTP ' + res.status + hint + ' ' + detail };
  }

  let data;
  try { data = await res.json(); } catch (e) { return { ok: false, error: '返回不是 JSON' }; }

  const content = data && data.choices && data.choices[0] &&
                  data.choices[0].message && data.choices[0].message.content;
  if (!content) return { ok: false, error: '返回内容为空' };

  return { ok: true, text: content, usage: data.usage || null };
}

/* ---------- 读编辑器里的代码 ----------
 * CodeMirror / Monaco / ACE 都把实例挂在"页面的 window"上，
 * content script 在隔离世界里，读不到。只能注入到主世界跑。
 * 这个函数会被序列化后注入页面，不能引用外部变量。*/
function readEditorInPage() {
  try {
    // 1) 普通 textarea：挑内容最长的那个
    let best = '';
    const tas = document.querySelectorAll('textarea');
    for (let i = 0; i < tas.length; i++) {
      const v = tas[i].value || '';
      if (v.trim().length > best.trim().length) best = v;
    }
    if (best.trim().length > 0) return { type: 'textarea', code: best };

    // 2) Monaco（VS Code 同款）
    if (window.monaco && window.monaco.editor && window.monaco.editor.getModels) {
      const models = window.monaco.editor.getModels();
      if (models && models.length) return { type: 'monaco', code: models[0].getValue() };
    }

    // 3) CodeMirror 5
    const cmEl = document.querySelector('.CodeMirror');
    if (cmEl && cmEl.CodeMirror) return { type: 'codemirror', code: cmEl.CodeMirror.getValue() };

    // 4) ACE
    const aceEl = document.querySelector('.ace_editor');
    if (aceEl && window.ace && window.ace.edit) return { type: 'ace', code: window.ace.edit(aceEl).getValue() };

    return null;
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

function readEditorFromTab(tabId) {
  return new Promise((resolve) => {
    try {
      chrome.scripting.executeScript(
        { target: { tabId: tabId, allFrames: true }, world: 'MAIN', func: readEditorInPage },
        (results) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          let best = null;
          for (const r of results || []) {
            const v = r && r.result;
            if (!v || !v.code) continue;
            if (!best || v.code.length > best.code.length) best = v;
          }
          resolve(best ? { ok: true, type: best.type, code: best.code } : { ok: true, code: '' });
        }
      );
    } catch (e) {
      resolve({ ok: false, error: String((e && e.message) || e) });
    }
  });
}

/* ---------- 点工具栏图标 = 直接打开面板（不再走 popup）---------- */
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id) return;

  const url = tab.url || '';
  const okPage = /^https?:/i.test(url) || /^file:/i.test(url);

  const flashBadge = (text, color) => {
    try {
      chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: color });
      chrome.action.setBadgeText({ tabId: tab.id, text: text });
      setTimeout(() => {
        try { chrome.action.setBadgeText({ tabId: tab.id, text: '' }); } catch (e) {}
      }, 1600);
    } catch (e) {}
  };

  if (!okPage) { flashBadge('!', '#FF3B30'); return; }

  // 先探活，没注入过才注入（重复注入会被脚本自身的守卫挡掉）
  let alive = false;
  try {
    const r = await chrome.tabs.sendMessage(tab.id, { type: 'qs-ping' });
    alive = !!(r && r.ok);
  } catch (e) { alive = false; }

  if (!alive) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      await new Promise((r) => setTimeout(r, 80));
    } catch (e) { flashBadge('!', '#FF3B30'); return; }
  }

  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'qs-open' });
  } catch (e) {
    flashBadge('!', '#FF3B30');
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'qs-ai-ask') {
    callDeepSeek(msg.payload, msg.maxTokens)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
    return true;
  }

  if (msg.type === 'qs-read-editor') {
    const tabId = sender && sender.tab && sender.tab.id;
    if (!tabId) { sendResponse({ ok: false, error: '拿不到标签页' }); return true; }
    readEditorFromTab(tabId).then(sendResponse);
    return true;
  }
});
