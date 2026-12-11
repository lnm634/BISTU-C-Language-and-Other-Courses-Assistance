/* =========================================================
 * 在线作业题目抓取器  content.js
 * 无后台依赖，全部逻辑跑在页面里。
 * 核心思路：让用户在页面上"指"一次题目卡片 → 反推出 CSS 选择器
 *          → 批量取文本 / 选项 / 代码 / 图片 → 导出。
 * ========================================================= */
(() => {
  'use strict';
  if (window.__QS_LOADED__) return;
  window.__QS_LOADED__ = true;

  const LS_KEY = 'qs_settings_v1';
  const SS_PENDING = '__qs_pending_v1';
  const PENDING_TTL = 3 * 60 * 1000; // 跨页刷新的续抓有效期
  const Z = 2147483000;

  /* ---------------------------------------------------------
   * 0. 小工具
   * ------------------------------------------------------- */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => {
    try { return Array.from((root || document).querySelectorAll(sel)); }
    catch (e) { return []; }
  };
  const clean = (s) => String(s == null ? '' : s).replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim();

  function hash(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  function absUrl(src, doc) {
    try { return new URL(src, (doc && doc.baseURI) || location.href).href; }
    catch (e) { return src; }
  }

  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0';
  }

  /* ---------------------------------------------------------
   * 1. 状态
   * ------------------------------------------------------- */
  const state = {
    itemSelector: '',
    nextSelector: '',
    items: [],
    pages: 0,
    maxPages: 30,
    running: false,
    panelOpen: false,
    autoSolve: false,
    autoBusy: false,
    advOpen: false,
    tab: 'explain',
    history: [],
    jumpPending: 0,
    currentKey: '',
    sinkKey: '',
    suppressRise: false,
    layout: 'inline',
    lang: 'c',
    lastCentered: '',
    depthRaf: 0,
    aiBusy: false,
    geom: null,
    autoDoneKey: ''
  };

  function saveSettings() {
    try {
      const path = location.pathname;
      chrome.storage.local.get(LS_KEY).then((got) => {
        const v = (got && got[LS_KEY]) || {};
        const byPath = v.byPath || {};
        byPath[path] = { itemSelector: state.itemSelector, nextSelector: state.nextSelector };
        chrome.storage.local.set({
          [LS_KEY]: { maxPages: state.maxPages, byPath: byPath }
        });
      }).catch(() => {});
    } catch (e) { /* 无 storage 权限时忽略 */ }
  }

  async function loadSettings() {
    try {
      const got = await chrome.storage.local.get(LS_KEY);
      const v = got && got[LS_KEY];
      if (v && typeof v === 'object') {
        state.maxPages = Number(v.maxPages) > 0 ? Number(v.maxPages) : 30;
        const path = location.pathname;
        const byPath = v.byPath;
        if (byPath && typeof byPath === 'object') {
          // 按路径取：单选题页和填空题页的选择器互不干扰
          const hit = byPath[path];
          state.itemSelector = (hit && hit.itemSelector) || '';
          state.nextSelector = (hit && hit.nextSelector) || '';
        } else {
          // 老数据兼容
          state.itemSelector = v.itemSelector || '';
          state.nextSelector = v.nextSelector || '';
        }
      }
    } catch (e) { /* ignore */ }
  }

  /* 跨整页跳转的续抓状态 */
  function savePending() {
    try {
      sessionStorage.setItem(SS_PENDING, JSON.stringify({
        ts: Date.now(),
        itemSelector: state.itemSelector,
        nextSelector: state.nextSelector,
        maxPages: state.maxPages,
        pages: state.pages,
        items: state.items
      }));
    } catch (e) { /* 超出配额就放弃续抓 */ }
  }
  function loadPending() {
    try {
      const raw = sessionStorage.getItem(SS_PENDING);
      if (!raw) return null;
      const p = JSON.parse(raw);
      if (!p || !p.itemSelector || Date.now() - (p.ts || 0) > PENDING_TTL) {
        sessionStorage.removeItem(SS_PENDING);
        return null;
      }
      return p;
    } catch (e) { return null; }
  }
  function clearPending() {
    try { sessionStorage.removeItem(SS_PENDING); } catch (e) {}
  }

  /* ---------------------------------------------------------
   * 2. 文本抽取（自己走一遍 DOM，保证 div/li/br 会断行）
   * ------------------------------------------------------- */
  const BLOCK_TAGS = new Set([
    'DIV', 'P', 'LI', 'UL', 'OL', 'DL', 'DT', 'DD', 'TR', 'TABLE', 'TBODY', 'THEAD',
    'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'MAIN', 'NAV', 'FORM', 'FIELDSET',
    'FIGURE', 'FIGCAPTION', 'BLOCKQUOTE', 'PRE', 'ADDRESS', 'HR', 'H1', 'H2', 'H3',
    'H4', 'H5', 'H6', 'TD', 'TH', 'LABEL'
  ]);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME']);

  function nodeText(root) {
    let out = '';
    const walk = (n) => {
      if (n.nodeType === 3) {
        // 源码里"换行 + 缩进"只是排版，压成一个换行；
        // 但文本节点内部真正的行首空格（代码缩进）要留住
        out += String(n.nodeValue).replace(/[ \t]*\n[ \t]*/g, '\n');
        return;
      }
      if (n.nodeType !== 1) return;
      const tag = n.tagName.toUpperCase();
      if (SKIP_TAGS.has(tag)) return;
      if (tag === 'BR') { out += '\n'; return; }
      const block = BLOCK_TAGS.has(tag);
      if (block) out += '\n';
      for (const c of n.childNodes) walk(c);
      if (block) out += '\n';
    };
    walk(root);
    return out
      .replace(/\r/g, '')
      .replace(/\u00a0/g, ' ')
      .split('\n')
      .map((l) => l.replace(/[ \t]+$/, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /* ---------------------------------------------------------
   * 3. 把一段 DOM 解析成题目对象
   * ------------------------------------------------------- */
  const OPT_LINE = /^([A-Ha-h])\s*[.、)）:：．,，]\s*(.+)$/;
  const NUM_LINE = /^(\d{1,3})\s*[.、)）．:：]\s*(.+)$/;
  const ANS_LINE = /^(参考答案|正确答案|答案|标准答案)\s*[:：]?\s*(.*)$/;
  /* 按钮 / 导航 / 弹窗文字：不是题目内容，出现在题干或选项里一律丢掉 */
  const UI_LINE = /^(提交|交卷|保存|下一道?题|上一道?题|下一?页|上一?页|返回|题目列表|关闭|确定|取消|查看答案|显示答案|重置|清空|打印|下载|登录|退出登录|个人信息|作业列表|课程信息|在线作业|在线考试|在线答疑|在线教程)/;
  /* "空1：" "第 2 空：" 这类标签，填空框被摘掉后只剩标签，没意义 */
  const BLANK_LINE = /^(\s*[（(]?\s*(空|第)\s*\d{1,2}\s*(空|处)?\s*[)）]?\s*[:：]?\s*)+$/;

  function cleanupLive(s) {
    return String(s)
      .replace(/\r/g, '')
      .replace(/\u00a0/g, ' ')
      .split('\n')
      .map((l) => l.replace(/[ \t]+$/, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function optionFromLine(line) {
    const m = line.match(OPT_LINE);
    if (m) return { label: m[1].toUpperCase(), text: clean(m[2]) };
    return null;
  }

  /* 一行里塞了 A. xx B. xx 的情况：返回 { head, options } */
  function splitInlineOptions(line) {
    if (!line || line.length < 6) return null;
    const parts = line.split(/(?=(?:^|\s)[A-H][.、)）．]\s*\S)/);
    if (parts.length < 3) return null;
    const opts = [];
    let head = '';
    for (const raw of parts) {
      const p = clean(raw);
      if (!p) continue;
      const o = optionFromLine(p);
      if (o && opts.length < 8) opts.push(o);
      else if (!o && !opts.length) head += (head ? ' ' : '') + p;
    }
    return opts.length >= 2 ? { head, options: opts } : null;
  }

  /* 选项元素里的字母标签（<span>A</span><span>内容</span> 这种结构） */
  function labelFromEl(el) {
    const kids = Array.from(el.children || []);
    for (const k of kids) {
      const t = clean(k.textContent);
      if (/^[A-H]$/i.test(t)) {
        const rest = Array.from(el.childNodes)
          .filter((n) => n !== k)
          .map((n) => n.textContent || '')
          .join('');
        return { label: t.toUpperCase(), text: clean(rest) };
      }
    }
    return null;
  }

  function removeLine(arr, text) {
    if (!text) return;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i] === text || arr[i].indexOf(text) === 0) arr.splice(i, 1);
    }
  }

  /* 找这道题的大标题（比如"2. 一维数组 重复元素次数"），
     它常常在题目容器外面，所以往上找几层、再往前找兄弟 */
  function stripLeadingNo(t) {
    return String(t || '').replace(/^\s*\d{1,3}\s*[.．、]\s*/, '').trim();
  }

  function findTitle(el) {
    const ct = (t) => String(t || '').replace(/\s+/g, ' ').trim();
    let node = el;
    for (let up = 0; up < 3 && node; up++) {
      if (node.querySelector) {
        const h = node.querySelector('h1,h2,h3,h4,[class*="title"],[class*="Title"]');
        if (h) {
          const t = ct(h.textContent);
          if (t.length >= 2 && t.length <= 60 && !UI_LINE.test(t)) return t;
        }
      }
      let prev = node.previousElementSibling;
      let guard = 0;
      while (prev && guard++ < 4) {
        const t = ct(prev.textContent);
        if (t && t.length >= 2 && t.length <= 60 && /^\d+\s*[.．、]/.test(t)) return t;
        const h2 = prev.querySelector && prev.querySelector('h1,h2,h3,h4');
        if (h2) {
          const t2 = ct(h2.textContent);
          if (t2.length >= 2 && t2.length <= 60 && !UI_LINE.test(t2)) return t2;
        }
        prev = prev.previousElementSibling;
      }
      node = node.parentElement;
    }

    // 兜底：整页里第一条"3. 一维数组 …"这种行，通常就是题目大标题
    try {
      const lines = String((document.body && document.body.innerText) || '').split('\n');
      for (const raw of lines) {
        const t = raw.replace(/\s+/g, ' ').trim();
        if (!t) continue;
        if (/^\d{1,3}\s*[.．、]\s*\S.{1,40}$/.test(t) && !UI_LINE.test(t)) return t;
      }
    } catch (e) {}

    return '';
  }

  function parseItem(el, doc) {
    const hasPre = !!el.querySelector('pre');
    const clone = el.cloneNode(true);

    // 去掉纯噪音节点
    $$('script,style,noscript,template,button,input,select,svg,video,audio,canvas,iframe', clone)
      .forEach((n) => n.remove());

    // 代码块：<pre>、<textarea>（有的平台把代码放进只读文本框）、以及类名像代码的元素
    const code = [];
    const codeHosts = [];
    $$('pre, textarea', clone).forEach((n) => codeHosts.push(n));
    $$('[class*="code"],[class*="snippet"],[class*="program"],[class*="source"]', clone).forEach((n) => {
      if (codeHosts.some((h) => h.contains(n))) return;
      const txt = String(n.textContent || '');
      if (txt.length > 2500) return;
      if (/(^|\n)[ \t]{2,}\S/.test(txt) || /\n/.test(txt.trim())) codeHosts.push(n);
    });
    codeHosts.forEach((n) => {
      const raw = String(n.tagName === 'TEXTAREA' && n.value != null ? n.value : (n.textContent || ''));
      const t = raw.replace(/^\s*\n/, '').replace(/\s+$/, '');
      if (t.trim()) code.push(t);
      n.remove();
    });

    // 图片
    const images = [];
    $$('img', clone).forEach((img) => {
      const src = img.getAttribute('src') || img.getAttribute('data-src') ||
                  img.getAttribute('data-original') || img.getAttribute('data-lazy-src') || '';
      if (src) {
        const abs = absUrl(src, doc);
        if (abs && ABS_OK(abs) && !images.includes(abs)) images.push(abs);
      }
      img.remove();
    });

    // 文本来源：有的平台用 white-space:pre 的 div 显示代码（不是 <pre>），
    // 这时只有 innerText 能保住缩进；其余情况仍用 nodeText（能滤掉隐藏节点）
    const canLayout = !!(el.ownerDocument && el.ownerDocument.defaultView);
    const liveText = canLayout ? String(el.innerText || '') : '';
    const useLive = !hasPre && /(^|\n)[ \t]{2,}\S/.test(liveText);
    const raw = useLive ? cleanupLive(liveText) : nodeText(clone);

    let no = null;
    const stem = [];
    const options = [];
    let answer = '';
    let inOptions = false;

    for (const rawLine of raw.split('\n')) {
      const t = clean(rawLine);
      if (!t) continue;
      if (UI_LINE.test(t)) continue;            // 按钮 / 导航文字，不属于题目
      if (BLANK_LINE.test(t)) continue;         // "空1：" 这种填空标签
      let line = t;

      const am = line.match(ANS_LINE);
      if (am) { answer = clean(am[2]); continue; }

      const opt = optionFromLine(line);
      if (opt) { inOptions = true; options.push(opt); continue; }

      if (!inOptions) {
        const inline = splitInlineOptions(line);
        if (inline) {
          if (inline.head) {
            let h = inline.head;
            const hm = h.match(NUM_LINE);
            if (hm && no === null) { no = Number(hm[1]); h = clean(hm[2]); }
            if (h) stem.push(h);
          }
          inOptions = true;
          options.push(...inline.options);
          continue;
        }
        let pushLine = rawLine.replace(/[ \t]+$/, '');
        const nm = line.match(NUM_LINE);
        if (nm && no === null) { no = Number(nm[1]); line = clean(nm[2]); pushLine = line; }
        stem.push(pushLine);
      } else {
        // 选项之后又出现的普通行：接在最后一个选项后面
        if (options.length) options[options.length - 1].text += ' ' + line;
        else stem.push(line);
      }
    }

    // 正则没抓到选项时，按"选项样式的子元素"兜底
    if (!options.length) {
      const guess = $$('*', clone).filter((n) => {
        const cls = (n.className && String(n.className)) || '';
        const role = n.getAttribute && (n.getAttribute('role') || '');
        if (!/(option|opt[-_]|choice|select[-_]?item|answer[-_]?item|radio|checkbox)/i.test(cls + ' ' + role)) return false;
        const t = clean(n.textContent);
        return t.length > 0 && t.length < 400 && n.children.length < 8;
      });
      // 按父节点分组：取"同一父节点下数量最多（2~10）且层级最浅"的那一组，
      // 这样 ul.timu-options > li.timu-option 会选到 li，而不是把整张列表当成一个选项
      const byParent = new Map();
      for (const n of guess) {
        const p = n.parentElement;
        if (!p) continue;
        if (!byParent.has(p)) byParent.set(p, []);
        byParent.get(p).push(n);
      }
      let group = null;
      for (const [, kids] of byParent) {
        if (kids.length < 2 || kids.length > 10) continue;
        if (!group) { group = kids; continue; }
        if (kids.length > group.length) group = kids;
      }
      if (group) {
        group.forEach((n) => {
          const full = clean(n.textContent);
          const lab = labelFromEl(n);
          options.push(lab
            ? { label: lab.label, text: lab.text }
            : { label: String.fromCharCode(65 + options.length), text: full });
          removeLine(stem, full);   // 这些行已经算选项了，别留在题干里
        });
      }
    }

    // 把连续的代码行从题干里摘出来单独成块，
    // 否则 Markdown 会把没有空行的连续几行合并成一段，缩进和换行全丢
    const CODE_LINE = /(;|\{|\}|^\s*#\s*(include|define|ifdef|ifndef)|\b(for|while|if|switch|return)\s*\(|\bprintf\s*\()/;
    if (stem.length >= 2) {
      const runs = [];
      let cur = [];
      for (const line of stem) {
        if (CODE_LINE.test(line)) cur.push(line);
        else { if (cur.length >= 2) runs.push(cur); cur = []; }
      }
      if (cur.length >= 2) runs.push(cur);
      for (const r of runs) {
        code.push(r.join('\n'));
        for (const l of r) {
          const idx = stem.indexOf(l);
          if (idx > -1) stem.splice(idx, 1);
        }
      }
    }

    const stemText = stem.join('\n').trim();
    const plain = [
      stemText,
      ...options.map((o) => o.label + '. ' + o.text),
      answer ? '答案：' + answer : '',
      ...code,
      ...images
    ].filter(Boolean).join('\n');

    const foundTitle = findTitle(el);

    return {
      no,
      title: foundTitle,
      stem: stemText,
      options,
      answer,
      code,
      images,
      text: plain,
      key: hash(plain.replace(/\s+/g, ''))
    };
  }

  function ABS_OK(href) {
    return /^(https?:|data:image\/)/i.test(href);
  }

  /* ---------------------------------------------------------
   * 4. 批量抓取（主文档 + 同源 iframe）
   * ------------------------------------------------------- */
  function docs() {
    const arr = [document];
    $$('iframe,frame').forEach((f) => {
      try {
        const d = f.contentDocument;
        if (d && d.body && d.body.childElementCount > 0) arr.push(d);
      } catch (e) { /* 跨域忽略 */ }
    });
    return arr;
  }

  /* 导航 / 菜单 / 侧栏里的东西永远不是题目 */
  const NOISE_SEL = 'nav,header,footer,aside,.navbar,.sidebar,.side-nav,.side-bar,.top-nav,.sub-nav,.menu,.nav-menu,.dropdown-menu,.el-dropdown-menu,.el-menu,.el-menu-item,[role="navigation"],[role="menu"],[role="menubar"]';

  /* 这平台的题干里没有 "7." 前缀，题号只在网址的 proNum 上。
     一页一题时以 proNum 为准，历史排序才不会把第七题当成第一题 */
  function pageQuestionNo() {
    // 1) 网址的 proNum —— 这个平台一直是准的
    const info = pageParamInfo();
    if (info && info.value > 0) return info.value;

    const head = (document.body && document.body.innerText || '').slice(0, 600);

    // 2) 面包屑：「天枢 作业7 函数 / 单选题 / 4. 函数的定义 …」
    let m = head.match(/\/\s*(\d{1,3})\s*[.．、]\s*\S/);
    if (m) return Number(m[1]);

    // 2) 「第 4 题」
    m = head.match(/第\s*(\d{1,3})\s*题/);
    if (m) return Number(m[1]);

    // 3) 行首的「4. 题干」
    m = head.match(/(?:^|\n)\s*(\d{1,3})\s*[.．、]\s*\S/);
    if (m) return Number(m[1]);

    return null;
  }

  function scrape(selector) {
    const out = [];
    const seen = new Set();
    for (const d of docs()) {
      let nodes = [];
      try { nodes = Array.from(d.querySelectorAll(selector)); } catch (e) { break; }
      for (const n of nodes) {
        if (!n || n.nodeType !== 1) continue;
        // 排除面板自身
        if (n.closest && n.closest('#qs-host')) continue;
        if (n.closest && n.closest(NOISE_SEL)) continue;
        if (nodeText(n).length < 2) continue;
        const item = parseItem(n, d);
        if (!item.text || item.text.length < 2) continue;
        // 没选项又极短的，基本是菜单项 / 导航文字
        if (!item.options.length && item.text.length < 20) continue;
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        out.push(item);
      }
    }
    // 一页一题：题号用网址里的，覆盖题干里抠到的（可能为 null）
    if (out.length === 1 && pageParamInfo()) {
      const n = pageQuestionNo();
      if (n) out[0].no = n;
    }
    return out;
  }

  function mergeItems(list) {
    const have = new Set(state.items.map((i) => i.key));
    let added = 0;
    for (const it of list) {
      if (have.has(it.key)) continue;
      have.add(it.key);
      state.items.push(it);
      added++;
    }
    return added;
  }

  /* ---------------------------------------------------------
   * 5. 自动识别题目块
   * ------------------------------------------------------- */
  function signature(el) {
    const cls = Array.from(el.classList || []).filter((c) => /^[A-Za-z_][\w-]*$/.test(c)).sort();
    return el.tagName + '|' + cls.join('.');
  }

  /* 有的平台每道题的容器 id 都不同（如 #tts350563text67108864，350563 就是题号），
     但答案输入框的 class 是稳定的 —— 用它反查容器，跨题通用 */
  const ANCHOR_INPUTS = [
    'input.optionSingle',
    'input[type="text"][class*="option"]',
    'input[type="text"][class*="answer"]',
    'input[class*="answer"]'
  ];

  function guessAnchorSelector() {
    for (const inp of ANCHOR_INPUTS) {
      let has = false;
      try { has = !!document.querySelector(inp); } catch (e) { has = false; }
      if (!has) continue;
      const cands = [
        'div:has(> p > ' + inp + ')',
        'div:has(' + inp + ')'
      ];
      for (const c of cands) {
        let n = [];
        try { n = $$(c); } catch (e) { continue; }
        if (n.length >= 1 && n.length <= 8) return { sel: c, count: n.length, avg: 0, anchor: true };
      }
    }
    return null;
  }

  /* 程序填空题这类页面：没有 optionSingle，但有 <pre> 代码 + 填空框。
     从 <pre> 往上找"同时装着代码和填空框"的最小容器。*/
  function guessProgramContainer() {
    const pres = Array.from(document.querySelectorAll('pre'));
    for (const pre of pres) {
      let cur = pre.parentElement;
      let depth = 0;
      while (cur && cur !== document.body && depth < 6) {
        const hasBlank = !!cur.querySelector('textarea, input[type="text"]');
        const len = (cur.textContent || '').length;
        const cls = cur.classList && cur.classList.length;
        if (hasBlank && cls && len >= 20 && len <= 20000) {
          const sel = cssFor(cur);
          let n = 0;
          try { n = $$(sel).length; } catch (e) { n = 0; }
          if (n >= 1 && n <= 6) return { sel: sel, count: n, avg: 0, program: true };
        }
        cur = cur.parentElement;
        depth++;
      }
    }
    return null;
  }

  function autoDetect() {
    const anchor = guessAnchorSelector();
    if (anchor) return anchor;
    const prog = guessProgramContainer();
    if (prog) return prog;
    const list = docs();
    // ?proNum=N 这类一页一题的网址，直接找单题容器最准，别去找"重复的一组"
    if (pageParamInfo()) {
      const single = detectSingle(list);
      if (single) return single;
    }
    return pickBest(list, 'strict') || pickBest(list, 'opt') ||
           detectSingle(list) || pickBest(list, 'num');
  }

  /* 一页只有一道题时：找"一组选项 + 题干"的那个最小容器 */
  function detectSingle(docsList) {
    const OPT_CLS = /(option|opt[-_]|choice|radio|checkbox|answer[-_]?item)/i;
    let best = null;

    for (const d of docsList) {
      for (const el of d.querySelectorAll('body *')) {
        const kids = Array.from(el.children || []);
        if (kids.length < 2) continue;

        const optKids = kids.filter((k) => OPT_CLS.test(String(k.className || '')));
        if (optKids.length < 2 || optKids.length > 8) continue;
        if (optKids.length < kids.length - 2) continue;   // 这一层基本就是"选项组"

        const optLen = optKids.reduce((a, k) => a + (k.textContent || '').length, 0);
        let box = el;
        const boxLen0 = (box.textContent || '').length;

        // 选项组本身没有题干时，往上包一层把题干带进来。
        // 判断依据：上一级里"同类选项组"只有一个，说明它只装着这一道题
        if (boxLen0 <= optLen * 1.15) {
          const up = el.parentElement;
          if (up && up !== d.body && up !== d.documentElement) {
            const upLen = (up.textContent || '').length;
            let sameGroups = 0;
            try { sameGroups = up.querySelectorAll(cssFor(el)).length; } catch (e) { sameGroups = 0; }
            if (sameGroups <= 1 && upLen > boxLen0 && upLen <= boxLen0 + 800) box = up;
          }
        }

        if (!box.classList || !box.classList.length) continue;
        const boxLen = (box.textContent || '').length;
        if (boxLen < 25 || boxLen > 12000) continue;

        const sel = cssFor(box);
        let n = 0;
        try { n = d.querySelectorAll(sel).length; } catch (e) { n = 0; }
        if (n < 1) continue;

        // 有题干（明显比选项本身长）优先，其次容器越小越好
        const score = (boxLen > optLen * 1.15 ? 1000 : 0) - boxLen / 10;
        if (!best || score > best.score) {
          best = { sel, count: n, avg: Math.round(boxLen / n), score };
        }
      }
    }
    return best;
  }

  function countOptCls(el, rx) {
    let n = 0;
    for (const x of el.querySelectorAll('*')) {
      if (rx.test(String(x.className || ''))) n++;
      if (n > 20) break;
    }
    return n;
  }

  /* mode: 'strict' 有题号+有选项 | 'opt' 只要有选项 | 'num' 只要有题号，最能排除"选项片段"这类假候选 */
  function pickBest(docsList, mode) {
    const NUM_RE = /\d{1,3}\s*[.、)）．]\s*\S/;
    const OPT_RE = /[A-H]\s*[.、)）．]\s*\S/;
    const best = { score: 0, sel: '' };

    for (const d of docsList) {
      const groups = new Map();
      const all = d.querySelectorAll('body *');
      if (!all.length) continue;
      let scanned = 0;
      for (const el of all) {
        if (++scanned > 4000) break;
        if (el.childElementCount > 50) continue;
        const cls = Array.from(el.classList || []);
        if (!cls.length) continue;                 // 没有 class 的容器一律不参与
        if ((el.textContent || '').length < 20) continue;
        const sig = signature(el);
        if (!groups.has(sig)) groups.set(sig, []);
        const g = groups.get(sig);
        if (g.length < 300) g.push(el);
      }

      for (const [sig, list] of groups) {
        const n = list.length;
        if (n < 3 || n > 200) continue;

        const probe = list.slice(0, 30);
        let hit = 0;
        let totalLen = 0;
        for (const e of probe) {
          const t = e.textContent || '';
          totalLen += t.length;
          const hasNum = NUM_RE.test(t);
          const hasOpt = OPT_RE.test(t);
          const ok = mode === 'num' ? hasNum
                   : mode === 'opt' ? hasOpt
                   : (hasNum && hasOpt);
          if (ok) hit++;
        }
        const ratio = hit / probe.length;
        if (ratio < 0.8) continue;

        const avg = totalLen / probe.length;
        const minAvg = mode === 'num' ? 120 : (mode === 'opt' ? 60 : 40);
        if (avg < minAvg) continue;

        const classes = sig.split('|')[1].split('.').filter(Boolean);
        const score = Math.min(n, 40) * 2                     // 条数适中最好
                    + Math.min(avg, 2000) / 20                // 内容够长
                    + ratio * 12                              // 特征命中率
                    + classes.length * 4;                     // 类名越具体越像题目卡片
        if (score > best.score) {
          const tag = sig.split('|')[0].toLowerCase();
          best.score = score;
          best.sel = tag + classes.map((c) => '.' + CSS.escape(c)).join('');
          best.count = n;
          best.avg = Math.round(avg);
        }
      }
    }
    return best.sel ? best : null;
  }

  /* ---------------------------------------------------------
   * 6. 选择器生成
   * ------------------------------------------------------- */
  function signatureOf(el) {
    const cls = Array.from(el.classList || []).filter((c) => /^[A-Za-z_][\w-]*$/.test(c)).sort();
    return el.tagName + '|' + cls.join('.');
  }

  function cssFor(el) {
    const tag = el.tagName.toLowerCase();
    const cls = Array.from(el.classList || []).filter((c) => /^[A-Za-z_][\w-]*$/.test(c));
    return tag + cls.map((c) => '.' + CSS.escape(c)).join('');
  }

  /* ---------------------------------------------------------
   * 6.5 题号式翻页（singleOptionList.jsp?proNum=N 这类）
   * ------------------------------------------------------- */
  const PAGE_KEYS = ['proNum', 'pageNum', 'pageNo', 'page', 'pageno', 'currentPage', 'qnum', 'qNo'];

  function pageParamInfo() {
    let u;
    try { u = new URL(location.href); } catch (e) { return null; }
    for (const k of PAGE_KEYS) {
      if (!u.searchParams.has(k)) continue;
      const raw = u.searchParams.get(k) || '';
      const v = parseInt(raw, 10);
      if (!isNaN(v) && String(v) === raw.trim()) return { key: k, value: v, url: u };
    }
    return null;
  }

  function detectTotal(doc) {
    const t = doc && doc.body ? (doc.body.innerText || doc.body.textContent || '') : '';
    let m = t.match(/共\s*(\d+)\s*道?\s*题/);
    if (m) return parseInt(m[1], 10);
    m = t.match(/\/\s*(\d+)\s*道?\s*题/);
    if (m) return parseInt(m[1], 10);
    const opts = doc.querySelectorAll('select option');
    if (opts.length >= 5) return opts.length;
    return 0;
  }

  /* 直接按题号把每一页 fetch 回来解析，不依赖"下一页"按钮 */
  async function grabByParam() {
    const info = pageParamInfo();
    if (!info) return toast('当前网址里没有 proNum / page 这类题号参数，请用「抓取并翻页」');
    if (!state.itemSelector) return toast('先「自动识别」或「手动选择」题目块');
    if (state.running) return toast('正在抓取中…');

    const limitEl = root && root.querySelector('[data-el="maxn"]');
    const limit = Math.max(1, Math.min(500, parseInt(limitEl && limitEl.value, 10) || 30));

    state.running = true;
    setBusy(true);
    const seen = new Set(state.items.map((i) => i.key));
    let added = 0;
    let total = 0;

    try {
      for (let n = info.value; n < info.value + limit; n++) {
        const u = new URL(location.href);
        u.searchParams.set(info.key, String(n));
        setHint('正在取第 ' + n + ' 题…（已抓 ' + state.items.length + '）');

        let html = '';
        try {
          const res = await fetch(u.href, { credentials: 'include', cache: 'no-store' });
          if (!res.ok) { toast('第 ' + n + ' 题请求失败（HTTP ' + res.status + '），停止'); break; }
          html = await res.text();
        } catch (e) { toast('网络错误：' + e.message); break; }

        if (!html || html.trim().length < 30) { toast('第 ' + n + ' 题返回空内容，停止'); break; }

        const doc = new DOMParser().parseFromString(html, 'text/html');
        let nodes = [];
        try { nodes = Array.from(doc.querySelectorAll(state.itemSelector)); } catch (e) {}
        if (!nodes.length) {
          toast(n === info.value
            ? '取到的页面里没有匹配元素：可能是登录已过期，或正文由 JS 渲染（那就用「抓取并翻页」）'
            : '第 ' + n + ' 题没有匹配元素，停止');
          break;
        }

        const found = nodes.map((el) => parseItem(el, doc)).filter((it) => it.text && it.text.length > 1);
        let fresh = 0;
        for (const it of found) {
          if (seen.has(it.key)) continue;
          seen.add(it.key);
          state.items.push(it);
          fresh++;
        }
        added += fresh;
        if (fresh) state.pages++;
        render();

        if (!total) total = detectTotal(doc);
        if (fresh === 0) { toast('第 ' + n + ' 题内容与已有题目重复，停止'); break; }
        if (total && n >= total) break;

        setHint('已抓 ' + state.items.length + ' 题' + (total ? ' / 共 ' + total + ' 题' : ''), 'ok');
        await sleep(300);   // 别把内网服务器压垮
      }
      toast('按题号抓取完成，新增 ' + added + ' 题');
    } catch (e) {
      toast('出错：' + e.message);
    } finally {
      state.running = false;
      setBusy(false);
      setHint('匹配到 ' + $$(state.itemSelector).length + ' 个元素', 'ok');
      render();
    }
  }


  /* 点一个元素 → 找"重复出现的那一层"（题目卡片），而不是只选到标题/选项 */
  function groupSelector(el) {
    let cur = el;
    let level = 0;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && level < 8) {
      const parent = cur.parentElement;
      if (parent) {
        const sig = signatureOf(cur);
        const sibs = Array.from(parent.children).filter((c) => signatureOf(c) === sig);
        if (sibs.length >= 2 && cur.classList && cur.classList.length > 0) {
          const probe = sibs.slice(0, 10);
          const avgLen = probe.reduce((a, c) => a + (c.textContent || '').length, 0) / probe.length;
          if (avgLen >= 30) {
            const cand = cssFor(cur);
            const nodes = $$(cand);
            if (nodes.length >= 2 && nodes.length <= 300) return cand;
          }
        }
      }
      cur = parent;
      level++;
    }
    return uniquePath(el);
  }

  /* 唯一路径（给"下一页"按钮用） */
  function uniquePath(el) {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      if (cur.id) { parts.unshift('#' + CSS.escape(cur.id)); break; }
      const tag = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      let part = tag;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  }

  /* ---------------------------------------------------------
   * 7. 页面上"点一下"的取元素模式
   * ------------------------------------------------------- */
  function pickElement(onDone) {
    const overlay = document.createElement('div');
    overlay.style.cssText = `position:fixed;pointer-events:none;z-index:${Z + 5};border:2px solid #2f7cf6;` +
      `background:rgba(47,124,246,.12);border-radius:3px;transition:all .05s;display:none;box-sizing:border-box;`;
    const tip = document.createElement('div');
    tip.textContent = '移动到目标上单击选中，Esc 取消';
    tip.style.cssText = `position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:${Z + 6};` +
      `background:#111;color:#fff;font:13px/1.5 -apple-system,sans-serif;padding:8px 14px;border-radius:8px;` +
      `box-shadow:0 6px 20px rgba(0,0,0,.3);pointer-events:none;`;
    document.documentElement.appendChild(overlay);
    document.documentElement.appendChild(tip);

    let target = null;

    const inPanel = (e) => {
      try {
        const path = e.composedPath ? e.composedPath() : [];
        return host ? path.includes(host) : false;
      } catch (err) { return false; }
    };

    const onMove = (e) => {
      const t = e.target;
      if (!t || t === overlay || t === tip || t.nodeType !== 1 || inPanel(e)) return;
      target = t;
      const r = t.getBoundingClientRect();
      overlay.style.display = 'block';
      overlay.style.left = r.left + 'px';
      overlay.style.top = r.top + 'px';
      overlay.style.width = r.width + 'px';
      overlay.style.height = r.height + 'px';
    };
    const onClick = (e) => {
      if (!target || inPanel(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const el = target;
      finish();
      onDone(el);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); finish(); onDone(null); }
    };
    function finish() {
      overlay.remove();
      tip.remove();
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
    }
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
  }

  /* ---------------------------------------------------------
   * 8. 翻页
   * ------------------------------------------------------- */
  function findNext() {
    if (state.nextSelector) {
      const el = $$(state.nextSelector).find(visible) || $$(state.nextSelector)[0];
      if (el) return el;
    }
    const re = /^(下一页|下页|下一题|下一道题|下一部分|下一条|下一个|next|next\s*page|continue|后一页)$/i;
    const cands = $$('a,button,[role="button"],li,span,div').filter((el) => {
      let t = clean(el.innerText || el.textContent || '');
      t = t.replace(/[\s›»>→↓＜<‹«·・|]+$/g, '').trim();
      return t && t.length <= 12 && re.test(t) && visible(el);
    });
    // 越深越可能是真正的按钮
    const leaves = cands.filter((el) => el.children.length === 0);
    return (leaves[0] || cands[0]) || null;
  }

  /* 「提交并继续下一道题」这种按钮点了会交卷，绝不能自动点 */
  function isDangerous(el) {
    const t = clean((el && (el.innerText || el.textContent)) || '');
    return /(提交|交卷|保存|确定|确认|删除|重置|上传|发布)/.test(t);
  }

  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if (el.getAttribute && (el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled'))) return true;
    if (/(disabled|is-disabled|disable)/i.test(String(el.className || '') + ' ' + String((el.parentElement && el.parentElement.className) || ''))) return true;
    return false;
  }

  function pageSignature() {
    const items = scrape(state.itemSelector);
    return items.length + '|' + (items[0] ? items[0].text.slice(0, 50) : '') + '|' +
           (items.length ? items[items.length - 1].text.slice(0, 40) : '');
  }

  async function waitFor(cond, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { if (cond()) return true; } catch (e) {}
      await sleep(80);
    }
    return false;
  }

  async function waitForItems(sel, timeout) {
    return waitFor(() => {
      for (const d of docs()) {
        try { if (d.querySelectorAll(sel).length) return true; } catch (e) {}
      }
      return false;
    }, timeout);
  }

  async function runPaging(isResume) {
    if (state.running) return toast('正在抓取中…');
    if (!state.itemSelector) return toast('先「自动识别」或「手动选择」题目块');

    state.running = true;
    setBusy(true);
    if (!isResume) { state.items = []; state.pages = 0; }
    render();

    try {
      let round = 0;
      while (state.pages < state.maxPages && round++ < 200) {
        await waitForItems(state.itemSelector, 10000);
        const found = scrape(state.itemSelector);
        if (!found.length) { toast('第 ' + (state.pages + 1) + ' 页没抓到内容，停止'); break; }
        mergeItems(found);
        state.pages++;
        render();

        const nextEl = findNext();
        if (!nextEl) { toast('没有找到「下一页」，停止'); break; }
        if (isDangerous(nextEl)) { toast('「下一页」看着像提交按钮，已停下以免误交卷'); break; }
        if (isDisabled(nextEl)) { toast('已到最后一页'); break; }

        const sig = pageSignature();
        savePending();
        nextEl.click();
        const changed = await waitFor(() => pageSignature() !== sig, 12000);
        if (!changed) { toast('翻页后内容没有变化，已停止'); break; }
        await sleep(400);
      }
      if (state.pages >= state.maxPages) toast('达到翻页上限 ' + state.maxPages + ' 页');
    } catch (e) {
      toast('出错：' + e.message);
    } finally {
      state.running = false;
      setBusy(false);
      clearPending();
      render();
    }
  }

  /* ---------------------------------------------------------
   * 9. 导出
   * ------------------------------------------------------- */
  function download(filename, text, mime) {
    const blob = new Blob([text], { type: (mime || 'text/plain') + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.documentElement.appendChild(a);
    a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1000);
  }

  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }

  function baseName() {
    return '题目_' + location.hostname.replace(/[^\w.-]/g, '_') + '_' + stamp();
  }

  function exportJSON() {
    if (!state.items.length) return toast('还没有抓到题目');
    const data = {
      title: document.title,
      url: location.href,
      exportedAt: new Date().toISOString(),
      count: state.items.length,
      questions: state.items.map((it, i) => ({
        index: i + 1,
        no: it.no,
        stem: it.stem,
        options: it.options,
        answer: it.answer || '',
        code: it.code,
        images: it.images
      }))
    };
    download(baseName() + '.json', JSON.stringify(data, null, 2), 'application/json');
    toast('已导出 JSON');
  }

  function toMarkdown() {
    const lines = [];
    lines.push('# ' + (document.title || '在线作业题目'));
    lines.push('');
    lines.push('- 来源：' + location.href);
    lines.push('- 导出时间：' + new Date().toLocaleString());
    lines.push('- 题目数量：' + state.items.length);
    lines.push('');
    lines.push('---');
    lines.push('');

    state.items.forEach((it, i) => {
      lines.push('## 第 ' + (i + 1) + ' 题' + (it.no && it.no !== i + 1 ? '（原题号 ' + it.no + '）' : ''));
      lines.push('');
      if (it.stem) { lines.push(it.stem); lines.push(''); }
      if (it.options.length) {
        it.options.forEach((o) => lines.push('- **' + o.label + '.** ' + o.text));
        lines.push('');
      }
      it.images.forEach((src, k) => lines.push('![图' + (k + 1) + '](' + src + ')'));
      if (it.images.length) lines.push('');
      it.code.forEach((c) => {
        lines.push('```c');
        lines.push(c);
        lines.push('```');
        lines.push('');
      });
      if (it.answer) { lines.push('**答案：** ' + it.answer); lines.push(''); }
      lines.push('---');
      lines.push('');
    });
    return lines.join('\n');
  }

  function exportMD() {
    if (!state.items.length) return toast('还没有抓到题目');
    download(baseName() + '.md', toMarkdown(), 'text/markdown');
    toast('已导出 Markdown');
  }

  async function copyText(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMsg || '已复制');
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast(okMsg || '已复制'); }
      catch (err) { toast('复制失败，请手动选中'); }
      ta.remove();
    }
  }

  async function copyAll() {
    if (!state.items.length) return toast('还没有抓到题目');
    copyText(toMarkdown(), '已复制到剪贴板');
  }

  /* ---------------------------------------------------------
   * 9.5 诊断：把当前容器结构压成一段 JSON，复制出来就能定位问题
   * ------------------------------------------------------- */
  function treeOf(el, depth, maxDepth) {
    if (!el || el.nodeType !== 1) return null;
    const out = { t: el.tagName.toLowerCase() };
    const cls = String(el.className || '').trim();
    if (cls) out.c = cls.slice(0, 100);
    if (el.id) out.i = el.id;
    const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!el.childElementCount) out.x = txt.slice(0, 50);
    else if (depth >= maxDepth) out.x = txt.slice(0, 80);
    if (depth < maxDepth) {
      const kids = Array.from(el.children || []).slice(0, 14)
        .map((c) => treeOf(c, depth + 1, maxDepth)).filter(Boolean);
      if (kids.length) out.k = kids;
    }
    return out;
  }

  function buildDiagnostic() {
    let nodes = [];
    try { nodes = $$(state.itemSelector); } catch (e) {}
    const first = nodes[0] || null;
    const d = {
      url: location.href,
      selector: state.itemSelector,
      matched: nodes.length,
      counts: {
        pre: document.querySelectorAll('pre').length,
        textarea: document.querySelectorAll('textarea').length,
        input: document.querySelectorAll('input').length,
        radio: document.querySelectorAll('input[type=radio]').length,
        select: document.querySelectorAll('select').length
      },
      inputs: Array.from(document.querySelectorAll('input,textarea')).slice(0, 6).map((i) => ({
        t: i.tagName.toLowerCase(), type: i.type || '',
        cls: String(i.className || '').slice(0, 40),
        ph: i.placeholder || '', val: String(i.value || '').slice(0, 30)
      })),
      tree: first ? treeOf(first, 0, 5) : null,
      // 选择器 0 匹配时，至少把"代码块 / 填空框"周围的结构吐出来，方便定位
      nearPre: (!first && document.querySelector('pre'))
        ? treeOf(document.querySelector('pre').parentElement, 0, 4) : null,
      nearTextarea: (!first && document.querySelector('textarea'))
        ? treeOf(document.querySelector('textarea').parentElement, 0, 4) : null,
      selects: Array.from(document.querySelectorAll('select')).slice(0, 4).map((x) => ({
        cls: String(x.className || '').slice(0, 40),
        opts: Array.from(x.options || []).slice(0, 6).map((o) => (o.text || '').slice(0, 20))
      })),
      // innerText 预览 = 插件实际看到的文字，代码丢没丢一眼就知道
      textPreview: first ? String(first.innerText || '').slice(0, 900) : '',
      pageHead: (document.body && document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 300),
      urlSearch: location.search,
      historyNos: state.history.map((h) => h.no),
      detectedNo: pageQuestionNo(),
      kind: detectKind()
    };
    let str = JSON.stringify(d, null, 1);
    if (str.length > 9000) str = str.slice(0, 9000) + '\n…(已截断)';
    return str;
  }

  /* ---------------------------------------------------------
   * 9.6 AI 解题：只把答案和理由显示出来，不代填、不代交
   * ------------------------------------------------------- */
  const AI_CACHE = 'qs_ai_cache';

  function currentQuestion() {
    if (!state.itemSelector) return null;
    const items = scrape(state.itemSelector);
    return items[0] || null;
  }

  /* 只发题干 + 代码 + 选项，不发 HTML，省 token */
  function buildMessages(q) {
    const hasOpts = q.options.length >= 2;
    const sys = hasOpts
      ? '你是C语言选择题解题器。只输出两行：第一行一个选项字母(A/B/C/D)，第二行不超过25字的中文理由。不要复述题目，不要加多余内容。'
      : '你是C语言解题器。只输出两行：第一行答案，第二行不超过25字的中文理由。不要复述题目。';
    const parts = [];
    if (q.stem) parts.push(q.stem);
    if (q.code && q.code.length) parts.push(q.code.join('\n'));
    if (hasOpts) parts.push(q.options.map((o) => o.label + '. ' + o.text).join('\n'));
    return [
      { role: 'system', content: sys },
      { role: 'user', content: parts.join('\n') }
    ];
  }

  function parseAI(text, q) {
    const lines = String(text || '').trim().split('\n').map((x) => x.trim()).filter(Boolean);
    const first = lines[0] || '';
    let why = lines.slice(1).join(' ');
    let ans;
    if (q.options.length >= 2) {
      const m = first.slice(0, 12).match(/[A-Da-d]/);
      ans = m ? m[0].toUpperCase() : first.slice(0, 6);
    } else {
      ans = first.replace(/^[^:：]{0,6}[:：]\s*/, '').slice(0, 40);
    }
    why = why.replace(/^(理由|解析|说明)\s*[:：]\s*/, '');

    // 答案位只放一个短标记；模型甩了一整段代码/解释时，挪到理由里
    ans = String(ans || '').replace(/\s+/g, ' ').trim();
    if (ans.length > 6) {
      why = (ans + ' ' + why).trim();
      ans = /[;{}]|#include|printf|scanf/.test(ans) ? '码' : '…';
    }
    return { ans: ans, why: why.slice(0, 200) };
  }

  async function getStoredKey() {
    try {
      const g = await chrome.storage.local.get('qs_ai_key');
      return (g && g.qs_ai_key) || '';
    } catch (e) { return ''; }
  }

  async function readCache() {
    try {
      const g = await chrome.storage.local.get(AI_CACHE);
      return (g && g[AI_CACHE]) || {};
    } catch (e) { return {}; }
  }

  async function writeCache(map) {
    try { await chrome.storage.local.set({ [AI_CACHE]: map }); } catch (e) {}
  }

  function bgAsk(payload, maxTokens) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'qs-ai-ask', payload: payload, maxTokens: maxTokens || 80 }, (r) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(r || { ok: false, error: '后台没有响应' });
        });
      } catch (e) {
        resolve({ ok: false, error: '扩展上下文失效，刷新页面再试' });
      }
    });
  }

  /* ---------- 历史：当前题置顶，其余按题号排在下面 ---------- */
  const HIST_KEY = 'qs_history';

  async function readHistory() {
    try {
      const g = await chrome.storage.local.get(HIST_KEY);
      return (g && g[HIST_KEY]) || [];
    } catch (e) { return []; }
  }

  function saveHistory() {
    try { chrome.storage.local.set({ [HIST_KEY]: state.history }); } catch (e) {}
  }

  /* 答案位只显示短标记：A/B/C/D、填、码，其余一律收口 */
  function shortAns(a) {
    const t = String(a || '').replace(/\s+/g, ' ').trim();
    if (!t) return '?';
    if (t.length <= 4) return t;
    return /[;{}]|#include|printf|scanf/.test(t) ? '码' : t.slice(0, 4);
  }

  function typeOf(q) {
    if (q && q.options && q.options.length >= 2) return 'choice';
    // 选项没解析出来时，别一律当填空：看当前页面本身是什么题型
    try {
      const k = detectKind(q);
      if (k === 'code') return 'code';
      if (k === 'blank') return 'blank';
    } catch (e) {}
    return 'choice';
  }

  function pushHistory(q, rec, type) {
    if (!q || !rec || !rec.ans || rec.ans === '—' || rec.ans === '…') return;
    const liveNo = pageQuestionNo();
    if (liveNo) q.no = liveNo;
    const entry = {
      key: q.key,
      no: q.no || null,
      title: (q.title || '').replace(/\s+/g, ' ').slice(0, 60),
      stem: (q.stem || '').replace(/\s+/g, ' ').slice(0, 70),
      type: type || typeOf(q),
      ans: (function (a) {
        const t = String(a || '').replace(/\s+/g, ' ').trim();
        if (t.length <= 4) return t;
        return /[;{}]|#include|printf|scanf/.test(t) ? '码' : t.slice(0, 4);
      })(rec.ans),
      why: (rec.why || '').slice(0, 160),
      meta: rec.meta || '',
      ts: Date.now()
    };
    const i = state.history.findIndex((h) => h.key === entry.key);
    if (i > -1) state.history[i] = entry;
    else state.history.push(entry);
    if (state.history.length > 80) state.history.splice(0, state.history.length - 80);
    saveHistory();
    renderHistory(state.currentKey || '');
  }

  function jumpToQuestion(n) {
    if (!n) return;
    const info = pageParamInfo();
    if (!info) return toast('这页网址没有题号参数，跳不过去');
    const u = new URL(location.href);
    u.searchParams.set(info.key, String(n));
    try {
      sessionStorage.setItem('__qs_open__', String(Date.now()));
      sessionStorage.setItem('__qs_jump__', String(n));
    } catch (e) {}
    location.href = u.href;
  }

  function flashCurrent() {
    if (!ui.aiout) return;
    ui.aiout.classList.remove('flash');
    void ui.aiout.offsetWidth;
    ui.aiout.classList.add('flash');
    setTimeout(() => ui.aiout.classList.remove('flash'), 1400);
  }

  /* 跳转落地后：抓这一题 → 出答案（缓存命中则秒出）→ 闪一下 + 滚到顶部 */
  async function resumeJump() {
    const no = state.jumpPending;
    state.jumpPending = 0;
    if (!no) return;
    if (!state.panelOpen) openAsSoonAsPossible();
    if (!state.itemSelector) {
      const best = autoDetect();
      if (best && best.sel) applySelector(best.sel);
    }
    if (!state.itemSelector) return;
    const ok = await waitForItems(state.itemSelector, 8000);
    if (!ok) return;
    const items = scrape(state.itemSelector);
    if (!items.length) return;
    if (ui.out) ui.out.scrollTop = 0;

    // 和主按钮一样的判型：编程题给骨架，填空题给讲解，选择题给答案
    const kind = detectKind(items[0]);
    if (kind === 'code') await skeleton(items[0]);
    else if (kind === 'blank') await tutor(items[0]);
    else await askAI(items[0]);

    setTab('explain');
    flashCurrent();
  }

  let flipRects = null;

  function captureRowRects() {
    const map = {};
    if (!ui.hist) return map;
    ui.hist.querySelectorAll('.hrow').forEach((row) => {
      if (row.dataset.key) map[row.dataset.key] = row.getBoundingClientRect();
    });
    return map;
  }

  /* 其余的行从旧位置滑到新位置，填补被抽走那行的空缺 */
  function playRowFlip(prev) {
    if (!prev) return;
    ui.hist.querySelectorAll('.hrow').forEach((row) => {
      const before = prev[row.dataset.key];
      if (!before) return;
      const after = row.getBoundingClientRect();
      const dy = before.top - after.top;
      if (Math.abs(dy) < 2) return;
      row.style.transition = 'none';
      row.style.transform = 'translateY(' + dy + 'px)';
      requestAnimationFrame(() => {
        row.style.transition = 'transform .44s var(--ease-move)';
        row.style.transform = '';
        setTimeout(() => { row.style.transition = ''; }, 500);
      });
    });
  }

  /* 交接：克隆一份行当"幽灵"，让它从行位飞到卡片位并淡出；
     真卡片在落点淡入 —— 全程不动真卡片的布局，所以不会先闪现再重走 */
  function lightLift(ghost, fromRect, card) {
    if (!ghost || !fromRect || !card) return;
    const to = card.getBoundingClientRect();
    if (!fromRect.height || !to.height || typeof ghost.animate !== 'function') return;

    ghost.classList.remove('pick', 'sink');
    ghost.removeAttribute('data-key');
    ghost.style.cssText = [
      'position:fixed', 'left:0', 'top:0',
      'width:' + fromRect.width + 'px',
      'height:' + fromRect.height + 'px',
      'transform-origin:top left',
      'border-radius:10px', 'overflow:hidden',
      'background:var(--tint-soft)',
      'box-shadow:0 10px 26px rgba(0,0,0,.20)',
      'pointer-events:none', 'z-index:' + (Z + 20),
      'padding:0', 'margin:0'
    ].join(';');

    root.appendChild(ghost);

    const dx = to.left - fromRect.left;
    const dy = to.top - fromRect.top;

    const fly = ghost.animate([
      { transform: 'translate(' + fromRect.left + 'px,' + fromRect.top + 'px) scale(1)', opacity: 1 },
      { transform: 'translate(' + (fromRect.left + dx) + 'px,' + (fromRect.top + dy) + 'px) scale(1.06)', opacity: 0 }
    ], {
      duration: 420,
      easing: 'cubic-bezier(.45,.02,.22,1)',
      fill: 'forwards'
    });

    card.animate([
      { opacity: 0, transform: 'translateY(10px)' },
      { opacity: 1, transform: 'none' }
    ], {
      duration: 320,
      delay: 120,
      easing: 'cubic-bezier(.45,.02,.22,1)',
      fill: 'backwards'
    });

    const drop = () => { if (ghost.parentNode) ghost.remove(); };
    fly.onfinish = drop;
    setTimeout(drop, 800);
  }

  async function readLayout() {
    try {
      const g = await chrome.storage.local.get('qs_layout');
      return (g && g.qs_layout) === 'top' ? 'top' : 'inline';
    } catch (e) { return 'inline'; }
  }

  function setLang(name) {
    state.lang = ['c', 'cpp', 'py'].includes(name) ? name : 'c';
    try { chrome.storage.local.set({ qs_lang: state.lang }); } catch (e) {}
    applyLang();
    const label = (LANG_INFO[state.lang] || LANG_INFO.c).name;
    toast('题目语言：' + label);
    setHint('已切换到 ' + label + ' · 下次生成骨架生效');
  }

  function applyLang() {
    if (!root) return;
    root.querySelectorAll('button[data-act="lang"]').forEach((b) => {
      b.classList.toggle('mode-on', b.dataset.lang === state.lang);
    });
  }

  function applyLayout() {
    if (!ui.paneE) return;
    ui.paneE.classList.toggle('mode-inline', state.layout === 'inline');
    ui.paneE.classList.toggle('mode-top', state.layout === 'top');
    if (root) {
      root.querySelectorAll('[data-act^="layout-"]').forEach((b) => {
        b.classList.toggle('mode-on', b.dataset.act === 'layout-' + state.layout);
      });
    }
  }

  function setLayout(name) {
    state.layout = name === 'top' ? 'top' : 'inline';
    try { chrome.storage.local.set({ qs_layout: state.layout }); } catch (e) {}
    state.lastCentered = '';
    applyLayout();
    setHint(state.layout === 'inline' ? '顺序列表：当前题在原地展开' : '置顶卡片：当前题固定在最上方');
    renderInline();
    render();
  }

  /* 一条按题号排列的列表：当前题在原地展开，其余是窄行。
     关键：复用同一批元素，class 变化才能触发 height 过渡动画。*/
  const rowEls = new Map();

  function buildRow() {
    const row = document.createElement('div');
    row.className = 'qrow';

    const line = document.createElement('div');
    line.className = 'qline';
    const no = document.createElement('span');
    no.className = 'hno';
    const ans = document.createElement('span');
    ans.className = 'hans';
    const stem = document.createElement('span');
    stem.className = 'hstem';
    line.append(no, ans, stem);

    const body = document.createElement('div');
    body.className = 'qbody';
    const why = document.createElement('div');
    why.className = 'qwhy';
    const meta = document.createElement('div');
    meta.className = 'qmeta';
    body.append(why, meta);

    row.append(line, body);
    row.addEventListener('click', () => {
      if (row.classList.contains('current')) return;
      const item = state.history.find((x) => x.key === row.dataset.key);
      if (!item) return;
      const sameKind = (item.type || 'choice') === detectKind();
      const canJump = !!pageParamInfo() && !!item.no;
      if (sameKind && canJump) jumpToQuestion(item.no);
      else showFromHistory(item);
    });
    return row;
  }

  function renderInline() {
    const box = ui.qlist;
    if (!box) return;
    if (state.layout !== 'inline') {
      box.textContent = '';
      rowEls.clear();
      return;
    }

    const titleOfType = { choice: '选择题', blank: '填空题', code: '编程题' };
    const curKey = state.currentKey;
    const alive = new Set();
    const nodes = [];

    ['choice', 'blank', 'code'].forEach((type) => {
      const items = state.history
        .filter((h) => (h.type || 'choice') === type)
        .sort((a, b) => (a.no || 9999) - (b.no || 9999));
      if (!items.length) return;

      const head = document.createElement('div');
      head.className = 'hhead qgroup';
      head.textContent = titleOfType[type] + ' · ' + items.length + ' 题';
      nodes.push(head);

      items.forEach((h) => {
        let row = rowEls.get(h.key);
        if (!row) {
          row = buildRow();
          rowEls.set(h.key, row);
        }
        const isCur = h.key === curKey;
        row.dataset.key = h.key;
        row.title = (!isCur && h.no) ? ('跳到第 ' + h.no + ' 题') : '';

        const bodyEl = row.querySelector('.qbody');
        const wasCur = row.classList.contains('current');
        if (bodyEl && isCur !== wasCur) animateRowState(row, bodyEl, isCur);
        else {
          row.classList.toggle('current', isCur);
          if (bodyEl) bodyEl.style.display = isCur ? 'block' : 'none';
        }

        row.querySelector('.hno').textContent = h.no ? String(h.no).padStart(2, '0') : '–';
        row.querySelector('.hans').textContent = shortAns(h.ans);
        row.querySelector('.hstem').textContent = h.title ? stripLeadingNo(h.title) : (h.stem || '');
        row.querySelector('.qwhy').textContent = h.why || '';
        row.querySelector('.qmeta').textContent = h.meta || '';

        alive.add(h.key);
        nodes.push(row);
      });
    });

    Array.from(rowEls.keys()).forEach((key) => {
      if (alive.has(key)) return;
      const row = rowEls.get(key);
      if (row && row.parentNode) row.parentNode.removeChild(row);
      rowEls.delete(key);
    });

    // 按顺序摆放（移动已存在的节点，不重建）
    nodes.forEach((n, i) => {
      if (box.children[i] !== n) box.insertBefore(n, box.children[i] || null);
    });
    while (box.children.length > nodes.length) box.removeChild(box.lastElementChild);

    mountCurrentContent();
    applyDepth();

    // 当前题那张卡片滚到文本栏顶部（等布局稳定后再补一次）
    if (curKey && state.lastCentered !== curKey) {
      state.lastCentered = curKey;
      alignCurrentTop();
      requestAnimationFrame(alignCurrentTop);
      setTimeout(alignCurrentTop, 120);
      setTimeout(alignCurrentTop, 420);
    }
  }

  function alignCurrentTop() {
    const box = ui.qlist;
    const out = ui.out;
    if (!box || !out) return;
    const cur = box.querySelector('.qrow.current');
    if (!cur) return;
    void out.offsetHeight;                       // 强制一次布局，别量到 0
    const delta = cur.getBoundingClientRect().top - out.getBoundingClientRect().top;
    if (Math.abs(delta) > 2) out.scrollTop += delta;
  }

  /* 把讲解/骨架的内容挂进当前题那张卡片里，让它就是"这一块" */
  function mountCurrentContent() {
    const box = ui.qlist;
    if (!box || state.layout !== 'inline') return;
    const cur = box.querySelector('.qrow.current');
    const body = cur && cur.querySelector('.qbody');
    if (!body) return;

    // 先把可能挂在别的卡片里的内容取回来
    if (ui.tutorout && ui.tutorout.parentElement !== body) {
      try { body.appendChild(ui.tutorout); } catch (e) {}
    }
    cur.classList.toggle('mounted', !!(ui.tutorout && ui.tutorout.parentElement === body));
  }

  /* 展开 / 收起：高度补间 + 内容渐显渐隐，避免"卡一下"和文字突然出现 */
  function animateRowState(row, bodyEl, isCur) {
    if (typeof row.animate !== 'function') {
      row.classList.toggle('current', isCur);
      bodyEl.style.display = isCur ? 'block' : 'none';
      return;
    }

    const EASE = 'cubic-bezier(.45,.02,.22,1)';
    const from = row.getBoundingClientRect().height;

    if (isCur) {
      row.classList.add('current');
      bodyEl.style.display = 'block';
      const to = row.getBoundingClientRect().height;

      if (Math.abs(to - from) < 1) {
        bodyEl.style.opacity = '';
        return;
      }

      row.dataset.anim = '1';
      const h = row.animate([{ height: from + 'px' }, { height: to + 'px' }],
        { duration: 300, easing: EASE });
      bodyEl.animate(
        [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }],
        { duration: 180, delay: 60, easing: 'ease-out', fill: 'both' }
      );
      const done = () => {
        delete row.dataset.anim;
        row.style.height = '';
        applyDepth();
      };
      h.onfinish = done;
      setTimeout(done, 340);
    } else {
      row.classList.remove('current');
      const to = (function () {
        bodyEl.style.display = 'none';
        const v = row.getBoundingClientRect().height;
        bodyEl.style.display = 'block';
        return v;
      })();

      row.dataset.anim = '1';
      bodyEl.animate([{ opacity: 1 }, { opacity: 0 }],
        { duration: 130, easing: 'ease-out', fill: 'forwards' });

      const h = row.animate([{ height: from + 'px' }, { height: to + 'px' }],
        { duration: 300, easing: EASE });
      const done = () => {
        bodyEl.style.display = 'none';
        bodyEl.style.opacity = '';
        delete row.dataset.anim;
        row.style.height = '';
        applyDepth();
      };
      h.onfinish = done;
      setTimeout(done, 340);
    }
  }

  function centerCurrent() {
    const box = ui.qlist;
    const out = ui.out;
    if (!box || !out) return;
    const cur = box.querySelector('.qrow.current');
    if (!cur) return;
    const outRect = out.getBoundingClientRect();
    const curRect = cur.getBoundingClientRect();
    const delta = (curRect.top + curRect.height / 2) - (outRect.top + outRect.height / 2);
    if (Math.abs(delta) > 0.5) out.scrollTop += delta;
  }

  /* 展开时高度在变，中心点会漂 → 每帧跟一次，连续而不是跳 */
  function trackCenter() {
    const t0 = performance.now();
    const step = () => {
      centerCurrent();
      applyDepth();
      if (performance.now() - t0 < 380) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  /* 离中心越远越小越淡 —— 做出"渐远"的层次 */
  function applyDepth() {
    const box = ui.qlist;
    const out = ui.out;
    if (!box || !out || state.layout !== 'inline') return;
    const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const vr = out.getBoundingClientRect();
    if (!vr.height) return;
    const centerY = vr.top + vr.height / 2;
    const span = vr.height * 0.55;

    box.querySelectorAll('.qrow').forEach((row) => {
      if (row.dataset.anim) return;   // 正在变高/变矮，别叠加缩放
      if (row.classList.contains('current')) {
        row.style.transform = '';
        row.style.opacity = '';
        return;
      }
      const r = row.getBoundingClientRect();
      const d = Math.abs((r.top + r.height / 2) - centerY);
      const t = Math.min(d / span, 1);
      const scale = reduced ? 1 : 1 - t * 0.13;
      const op = 1 - t * 0.6;
      row.style.transform = reduced ? '' : 'scale(' + scale.toFixed(3) + ')';
      row.style.opacity = op.toFixed(2);
    });
  }

  /* 不同题型 / 网址控不了题号时，不走跳转：直接把这条历史显示出来 */
  function showFromHistory(h) {
    if (!h) return;
    const rec = { ans: h.ans || '—', why: h.why || '', meta: h.meta || '' };
    const q = {
      key: h.key, no: h.no, title: h.title || '',
      stem: h.stem || '', options: [], code: []
    };
    state.currentKey = h.key;
    state.suppressRise = true;
    showAI(rec, '来自历史记录，未重新询问', q);
    state.suppressRise = false;
    setTab('explain');
    renderHistory(h.key);
    renderInline();
    if (ui.out) ui.out.scrollTop = 0;
    flashCurrent();
  }

  function renderHistory(currentKey) {
    if (!ui.hist) return;
    const rest = state.history
      .filter((h) => h.key !== currentKey)
      .sort((a, b) => (a.no || 9999) - (b.no || 9999));

    renderInline();
    if (!rest.length) { ui.hist.classList.remove('on'); return; }

    ui.hist.textContent = '';

    const typeOfEntry = (h) => {
      const t = h.type || 'choice';
      if (t === 'blank' && /^[A-D]$/.test(String(h.ans || '').trim())) return 'choice';
      return t;
    };
    const groups = [
      { label: '选择题', items: rest.filter((h) => typeOfEntry(h) === 'choice') },
      { label: '填空题', items: rest.filter((h) => typeOfEntry(h) === 'blank') },
      { label: '编程题', items: rest.filter((h) => typeOfEntry(h) === 'code') }
    ];

    groups.forEach((g) => {
      if (!g.items.length) return;

      const head = document.createElement('div');
      head.className = 'hhead';
      head.textContent = g.label + ' · ' + g.items.length + ' 题';
      ui.hist.appendChild(head);

      g.items.forEach((h) => {
        const row = document.createElement('div');
        row.className = 'hrow';
        row.dataset.key = h.key;

        const line = document.createElement('div');
        line.className = 'hline';

        const no = document.createElement('span');
        no.className = 'hno';
        no.textContent = h.no ? String(h.no).padStart(2, '0') : '–';

        const ans = document.createElement('span');
        ans.className = 'hans' + (typeOfEntry(h) === 'choice' ? '' : ' blank');
        ans.textContent = shortAns(h.ans);

        const stem = document.createElement('span');
        stem.className = 'hstem';
        stem.textContent = h.title ? stripLeadingNo(h.title) : (h.stem || '');

        line.append(no, ans, stem);

        const why = document.createElement('div');
        why.className = 'hwhy';
        why.textContent = h.why || '';

        row.append(line, why);
        if (state.sinkKey && h.key === state.sinkKey) {
          row.classList.add('sink');
          state.sinkKey = '';
        }
        row.title = h.no ? ('跳到第 ' + h.no + ' 题') : '';
        row.addEventListener('click', () => {
          const sameKind = typeOfEntry(h) === detectKind();
          const canJump = !!pageParamInfo() && !!h.no;
          if (sameKind && canJump) jumpToQuestion(h.no);
          else showFromHistory(h);
        });
        ui.hist.appendChild(row);
      });
    });

    ui.hist.classList.add('on');
    playRowFlip(flipRects);
    flipRects = null;
  }

  /* 卡片内容换行数不同会让下面的历史跳一下，用高度过渡抹平 */
  function animateCardHeight(fromH) {
    const card = ui.aiout;
    if (!card || !fromH || typeof card.animate !== 'function') return;
    const toH = card.offsetHeight;
    if (Math.abs(toH - fromH) < 3) return;

    const prevOverflow = card.style.overflow;
    card.style.overflow = 'hidden';
    const a = card.animate(
      [{ height: fromH + 'px' }, { height: toH + 'px' }],
      { duration: 300, easing: 'cubic-bezier(.45,.02,.22,1)' }
    );
    const done = () => { card.style.overflow = prevOverflow; };
    a.onfinish = done;
    setTimeout(done, 420);
  }

  function showAI(rec, note, q) {
    if (!ui.aiout) return;
    ui.aiout.classList.add('on');
    ui.aiout.textContent = '';

    const row = document.createElement('div');
    row.className = 'row1';
    const lbl = document.createElement('span');
    lbl.className = 'lbl';
    lbl.textContent = (rec.no || (q && q.no)) ? String(rec.no || q.no).padStart(2, '0') + ' · AI 答案' : 'AI 答案';
    const ans = document.createElement('span');
    ans.className = 'ans';
    ans.textContent = rec.ans || '—';
    row.append(lbl, ans);
    ui.aiout.appendChild(row);

    if (rec.why) {
      const w = document.createElement('div');
      w.className = 'why';
      w.textContent = rec.why;
      ui.aiout.appendChild(w);
    }

    // 入场：用 WAAPI 播一次，不碰类名、不强制 reflow（交接时会抑制）
    if (!state.suppressRise && typeof ui.aiout.animate === 'function') {
      ui.aiout.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' });
    }

    const metaTxt = [note, rec.meta].filter(Boolean).join(' · ');
    if (metaTxt) {
      const m = document.createElement('div');
      m.className = 'meta';
      m.textContent = metaTxt;
      ui.aiout.appendChild(m);
    }
  }

  /* ---------- 位置 / 尺寸：可拖动、可缩放、记住 ---------- */
  const GEOM_KEY = 'qs_panel_geom';

  function clampGeom(g) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = Math.max(300, Math.min(g.width || 404, vw - 16));
    const h = Math.max(280, Math.min(g.height || 560, vh - 16));
    const left = Math.max(0, Math.min(g.left, vw - w - 2));
    const top = Math.max(0, Math.min(g.top, vh - 40));
    return { left: left, top: top, width: w, height: h };
  }

  function applyGeom() {
    if (!ui.panel || !state.geom) return;
    const g = clampGeom(state.geom);
    ui.panel.style.left = g.left + 'px';
    ui.panel.style.top = g.top + 'px';
    ui.panel.style.width = g.width + 'px';
    ui.panel.style.height = g.height + 'px';
    ui.panel.style.right = 'auto';
    ui.panel.style.bottom = 'auto';
  }

  function saveGeom() {
    try { chrome.storage.local.set({ [GEOM_KEY]: state.geom }); } catch (e) {}
  }

  function readGeom() {
    try {
      const g = chrome.storage.local.get(GEOM_KEY);
      return g.then((v) => (v && v[GEOM_KEY]) || null).catch(() => null);
    } catch (e) { return Promise.resolve(null); }
  }

  function initDragResize() {
    const panel = ui.panel;
    const hd = root.querySelector('.hd');
    const grip = ui.grip;
    if (!panel || !hd || panel.dataset.qsDrag) return;
    panel.dataset.qsDrag = '1';

    let mode = '';
    let sx = 0, sy = 0, ox = 0, oy = 0, ow = 0, oh = 0;

    const startDrag = (e) => {
      if (e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      mode = 'move';
      sx = e.clientX; sy = e.clientY;
      ox = r.left; oy = r.top;
      hd.classList.add('dragging');
      e.preventDefault();
    };

    const startResize = (e) => {
      if (e.button !== 0) return;
      const r = panel.getBoundingClientRect();
      mode = 'size';
      sx = e.clientX; sy = e.clientY;
      ow = r.width; oh = r.height;
      e.preventDefault();
      e.stopPropagation();
    };

    hd.addEventListener('mousedown', startDrag);
    if (grip) grip.addEventListener('mousedown', startResize);

    // 双击标题栏：回到默认位置和大小
    hd.addEventListener('dblclick', (e) => {
      if (e.target && e.target.closest && e.target.closest('button')) return;
      state.geom = null;
      panel.style.left = panel.style.top = panel.style.width = panel.style.height = '';
      panel.style.right = '';
      panel.style.bottom = '';
      try { chrome.storage.local.remove(GEOM_KEY); } catch (err) {}
      toast('已回到默认位置');
    });

    const onMove = (e) => {
      if (!mode) return;
      if (mode === 'move') {
        const w = panel.offsetWidth;
        const h = panel.offsetHeight;
        let left = ox + (e.clientX - sx);
        let top = oy + (e.clientY - sy);
        left = Math.max(0, Math.min(left, window.innerWidth - w - 2));
        top = Math.max(0, Math.min(top, window.innerHeight - 40));
        panel.style.left = left + 'px';
        panel.style.top = top + 'px';
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
      } else {
        const w = Math.max(300, Math.min(ow + (e.clientX - sx), window.innerWidth - 12));
        const h = Math.max(280, Math.min(oh + (e.clientY - sy), window.innerHeight - 12));
        panel.style.width = w + 'px';
        panel.style.height = h + 'px';
      }
    };

    const onUp = () => {
      if (!mode) return;
      mode = '';
      hd.classList.remove('dragging');
      const r = panel.getBoundingClientRect();
      state.geom = { left: r.left, top: r.top, width: r.width, height: r.height };
      saveGeom();
    };

    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('mouseup', onUp, true);

    window.addEventListener('resize', () => {
      if (state.geom) applyGeom();
      else return;
    });
  }

  function toggleAdv(force) {
    ensureUI();
    const on = typeof force === 'boolean' ? force : !state.advOpen;
    state.advOpen = on;
    ui.adv.classList.toggle('on', on);
    const b = root.querySelector('button[data-act="adv"]');
    if (b) b.classList.toggle('on', on);
  }

  function toggleKeyBox() {
    if (!ui.keybox) return;
    ui.keybox.classList.toggle('on');
    if (ui.keybox.classList.contains('on') && ui.key) ui.key.focus();
  }

  async function saveKey() {
    const v = clean(ui.key ? ui.key.value : '');
    if (!v) return toast('Key 是空的');
    await chrome.storage.local.set({ qs_ai_key: v });
    ui.keybox.classList.remove('on');
    ui.key.value = '';
    toast('Key 已保存（只在本机）');
  }

  async function askAI(q) {
    if (state.aiBusy) return;   // 防重入：自动模式 / 历史跳转 / 手动点击可能同时触发
    q = q || currentQuestion();
    if (!q) return toast('先「自动识别」并抓到当前这道题');

    state.aiBusy = true;
    try {
      // 以当前页面的题号为准，覆盖题干里误解析出的编号
      const liveNo = pageQuestionNo();
      if (liveNo) q.no = liveNo;

      const key = await getStoredKey();
      if (!key) {
        toggleKeyBox();
        showAI({ ans: '—', why: '题目已抓到。要自动给参考，先点「Key」填 DeepSeek API Key（只存本机）', meta: '' });
        toast('先填 DeepSeek API Key');
        return;
      }

      setBusy(true);
      const prevKey = state.currentKey;

      // 这一题如果本来就在历史里，先把它点亮，再抬起来
      const prevRects = captureRowRects();
      const liftRect = prevRects[q.key] || null;

      let ghost = null;
      if (liftRect && ui.hist) {
        const row = ui.hist.querySelector('.hrow[data-key="' + q.key + '"]');
        if (row) {
          row.classList.add('pick');
          await sleep(110);
          ghost = row.cloneNode(true);
          row.classList.remove('pick');
        }
      }
      // 只有真要做交接时才给行补位；否则行跟着卡片高度平滑移动就够了
      if (ghost) flipRects = prevRects;

      const hadCard = !!(ui.aiout && ui.aiout.classList.contains('on'));
      const prevCardH = hadCard ? ui.aiout.offsetHeight : 0;
      if (!hadCard) {
        showAI({ ans: '…', why: '', meta: '正在问 DeepSeek' });
      } else {
        setHint('正在问 DeepSeek…');
      }

      const cache = await readCache();
      const hit = cache[q.key];
      if (hit && hit.ans) {
        state.suppressRise = !!ghost || hadCard;
        showAI(hit, '来自本地缓存，未消耗 token', q);
        state.suppressRise = false;
        if (!ghost) animateCardHeight(prevCardH);
        state.currentKey = q.key;
        state.sinkKey = prevKey;
        pushHistory(q, hit);
        if (ghost) lightLift(ghost, liftRect, ui.aiout);
        setTab('explain');
        setHint('第 ' + String(q.no || '').padStart(2, '0') + ' 题 · 已给出参考', 'ok');
        return;
      }

      const r = await bgAsk(buildMessages(q));
      if (!r || !r.ok) {
        showAI({ ans: '—', why: r && r.error ? r.error : '调用失败', meta: '' });
        return;
      }

      const p = parseAI(r.text, q);
      p.meta = r.usage
        ? ('token：' + (r.usage.prompt_tokens || 0) + ' + ' + (r.usage.completion_tokens || 0))
        : '';
      cache[q.key] = p;
      const keys = Object.keys(cache);
      if (keys.length > 300) delete cache[keys[0]];
      await writeCache(cache);
      state.suppressRise = !!ghost || hadCard;
      showAI(p, '', q);
      state.suppressRise = false;
      if (!ghost) animateCardHeight(prevCardH);
      state.currentKey = q.key;
      state.sinkKey = prevKey;
      pushHistory(q, p);
      if (ghost) lightLift(ghost, liftRect, ui.aiout);
      setTab('explain');
      setHint('第 ' + String(q.no || '').padStart(2, '0') + ' 题 · 已给出参考', 'ok');
    } finally {
      setBusy(false);
      state.aiBusy = false;
    }
  }


  /* ---------- 自动模式：每翻到新一题就自动抓 + 自动问 ---------- */
  const AUTO_KEY = 'qs_auto_solve';

  async function readAuto() {
    try {
      const g = await chrome.storage.local.get(AUTO_KEY);
      return !!(g && g[AUTO_KEY]);
    } catch (e) { return false; }
  }

  async function writeAuto(v) {
    try { await chrome.storage.local.set({ [AUTO_KEY]: !!v }); } catch (e) {}
  }

  function renderAutoBtn() {
    if (!root) return;
    const b = root.querySelector('button[data-act="autoToggle"]');
    if (!b) return;
    b.textContent = state.autoSolve ? '● 自动中' : '自动抓取';
    b.title = state.autoSolve ? '点此结束自动抓取' : '每翻一题自动抓取并给参考';
    b.classList.toggle('on', state.autoSolve);
  }

  async function toggleAuto() {
    if (state.autoSolve) {
      state.autoSolve = false;
      await writeAuto(false);
      renderAutoBtn();
      render();
      return toast('已结束自动抓取');
    }

    const key = await getStoredKey();
    if (!key) {
      toggleKeyBox();
      return toast('先填 DeepSeek API Key');
    }

    state.autoSolve = true;
    await writeAuto(true);
    renderAutoBtn();
    render();
    if (!state.itemSelector) {
      toast('已开启。先「自动识别」一次，之后每页都会自动跑');
      return;
    }
    toast('已开启：每翻到新的一题，自动抓取并给出参考');
    autoStep();
  }

  /* 当前页自动跑一次：抓题 → 问 AI → 显示 */
  async function autoStep() {
    if (!state.autoSolve || state.autoBusy || state.running) return;
    if (state.jumpPending) return;   // 正在从历史跳过来，交给 resumeJump
    if (!state.panelOpen) return;
    if (!state.itemSelector) return;

    state.autoBusy = true;
    try {
      let has = false;
      try { has = !!(state.itemSelector && $$(state.itemSelector).length); } catch (e) { has = false; }
      if (!has) {
        const best = autoDetect();
        if (best && best.sel) applySelector(best.sel);
      }
      if (!state.itemSelector) return;

      const ok = await waitForItems(state.itemSelector, 8000);
      if (!ok) return;                       // 这页不是题目页（比如作业列表），安静等着
      const found = scrape(state.itemSelector);
      if (!found.length) return;

      const q = found[0];
      if (state.autoDoneKey === q.key) return;   // 这页已经自动跑过
      state.autoDoneKey = q.key;

      mergeItems(found);
      state.pages = 1;
      render();
      const kind = detectKind(q);
      if (kind === 'code') await skeleton(q);
      else if (kind === 'blank') await tutor(q);
      else await askAI(q);
    } catch (e) {
      /* 自动流程出错不打断用户 */
    } finally {
      state.autoBusy = false;
      renderAutoBtn();
    }
  }

  /* ---------------------------------------------------------
   * 9.7 补习模式：给考点 / 句式 / 原理 / 坑，不给完整答案
   * ------------------------------------------------------- */
  const TUTOR_CACHE = 'qs_tutor_cache';

  /* 自动判题：选择 / 填空 / 编程 */
  function detectKind(q) {
    let url = '';
    let path = '';
    try { url = location.href; path = location.pathname; } catch (e) {}

    if (/fillgap|fill-gap/i.test(url)) return 'blank';
    if (q && q.options && q.options.length >= 2) return 'choice';   // 抓到了选项，肯定是选择题
    // 网址就是编程题页：programList / programEdit / judge 这类，不用等编辑器渲染
    if (/programlist|programedit|program\.jsp|judge|oj\b/i.test(url)) return 'code';

    // 页面刚加载时正文可能还没有，先把抓到的题干也算进去
    const own = q ? ((q.stem || '') + ' ' + (q.text || '')) : '';
    const txt = (own + ' ' + (document.body && document.body.innerText || '')).slice(0, 3000);

    if (/编程题|编写程序|编写一个|写一个程序|写出一个程序|请写出|实现一个|提交代码|运行测试|在线编程/.test(txt)) return 'code';
    if (!hasCodeEditor()) return 'choice';
    if (/填空|补全程序|补全代码|补全下列/.test(txt)) return 'blank';
    if (/program|judge|code|edit/i.test(path)) return 'code';
    return 'blank';
  }

  function hasCodeEditor() {
    try {
      if (document.querySelector('.CodeMirror, .monaco-editor, .ace_editor')) return true;
      const tas = document.querySelectorAll('textarea');
      for (const t of tas) {
        if ((t.value || '').trim().length > 40) return true;
      }
      // 程序填空：有代码块 + 有填空框，也算写代码的题
      if (document.querySelector('pre') &&
          document.querySelector('textarea, input[type="text"]')) return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  function readEditor() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'qs-read-editor' }, (r) => {
          if (chrome.runtime.lastError) { resolve(null); return; }
          resolve(r && r.ok ? r : null);
        });
      } catch (e) { resolve(null); }
    });
  }

  function buildTutorMessages(q, code) {
    const sys = [
      '你是C语言补习老师。学生正在自己做作业，不要给出完整可提交的答案代码。',
      '严格按四段输出，段名照抄，不要寒暄：',
      '【考点】这题练的是什么（一个短句）',
      '【句式】2 到 3 条，每条严格按下面格式写，记号照抄：',
      '`完整的一行代码`',
      '拆 | `其中一小段` 这一截管什么',
      '拆 | `再一小段` 这一截管什么',
      '用 | 这样写达到什么效果，比别的写法好在哪',
      '拆解要求：括号里的比较运算、逻辑运算符(&& || !)、函数参数、分号位置都要拆到；',
      '用初学者能懂的话解释"这一截在干什么"，不要只复述代码字面意思。',
      '【原理】两三句话：为什么这样组织，执行顺序是怎样的',
      '【坑】1 到 2 条：这题最容易错的地方'
    ].join('\n');

    const parts = ['题目：', q.stem || ''];
    if (q.code && q.code.length) parts.push('', '题目里的代码：', q.code.join('\n'));
    if (code) parts.push('', '我编辑器里现有的代码：', code);
    return [
      { role: 'system', content: sys },
      { role: 'user', content: parts.join('\n') }
    ];
  }

  function parseTutor(text) {
    const t = String(text || '');
    const re = /【([^】]{1,6})】/g;
    const secs = [];
    let m;
    let last = null;
    let lastIdx = 0;
    while ((m = re.exec(t))) {
      if (last) secs.push({ name: last, body: t.slice(lastIdx, m.index).trim() });
      last = m[1];
      lastIdx = m.index + m[0].length;
    }
    if (last) secs.push({ name: last, body: t.slice(lastIdx).trim() });
    if (!secs.length) secs.push({ name: '', body: t.trim() });
    return secs;
  }

  /* 把【句式】正文拆成：{ code, parts:[{code,desc}], use } */
  function parseSentenceBlocks(body) {
    const out = [];
    let cur = null;
    for (const raw of String(body || '').split('\n')) {
      const line = raw.trim();
      if (!line) continue;

      const mark = line.match(/^(拆|解|用|作用|说明)\s*[|｜:：]\s*(.+)$/);
      if (mark) {
        if (!cur) { cur = { code: '', parts: [], use: '' }; out.push(cur); }
        const isUse = /^(用|作用|说明)/.test(mark[1]);
        const rest = mark[2].trim();
        if (isUse) {
          cur.use = stripLead(rest);
        } else {
          const m2 = rest.match(/^`?([^`]+?)`?\s+([\s\S]+)$/);
          if (m2) cur.parts.push({ code: m2[1].trim(), desc: stripLead(m2[2]) });
          else cur.parts.push({ code: '', desc: stripLead(rest) });
        }
        continue;
      }

      let line2 = line.replace(/^[-*]\s*/, '');
      let note = '';
      const dash = line2.split(/\s*(?:——|—|--)\s*/);
      if (dash.length > 1) { line2 = dash[0]; note = dash.slice(1).join(' '); }
      const code = line2.replace(/`/g, '').trim();
      if (!code) continue;
      cur = { code: code, parts: [], use: note };
      out.push(cur);
    }
    return out;
  }

  function noteInto(box, msg) {
    if (!box) return;
    box.classList.add('on');
    box.textContent = '';
    const d = document.createElement('div');
    d.className = 'tnote';
    d.textContent = msg;
    box.appendChild(d);
  }

  /* 模型爱把提示词里的"一句话："抄进正文，统一剥掉 */
  function stripLead(t) {
    return String(t || '')
      .replace(/^\s*一句话\s*[:：]\s*/, '')
      .replace(/^\s*(说明|解释|理由)\s*[:：]\s*/, '')
      .trim();
  }

  function showTutorNote(msg) { noteInto(ui.tutorout, msg); }
  function showWalkNote(msg) { noteInto(ui.walkout, msg); setTab('walk'); }

  /* ---------- 标签页 ---------- */
  function setTab(name) {
    state.tab = name;
    if (!root) return;
    root.querySelectorAll('button[data-mode]').forEach((b) => {
      b.classList.toggle('mode-on', b.dataset.mode === name);
      b.classList.toggle('on', b.dataset.mode === name);
    });
    if (ui.paneE) ui.paneE.hidden = name !== 'explain';
    if (ui.paneW) ui.paneW.hidden = name !== 'walk';
    if (ui.out) ui.out.scrollTop = 0;
    if (ui.fade) ui.fade.classList.remove('on');
  }

  function tabHasContent(name) {
    if (name === 'explain') {
      return !!((ui.aiout && ui.aiout.classList.contains('on')) ||
                (ui.tutorout && ui.tutorout.classList.contains('on')));
    }
    return !!(ui.walkout && ui.walkout.classList.contains('on'));
  }

  function onMode(name) {
    const same = state.tab === name;
    setTab(name);
    if (state.aiBusy || state.running) return;
    if (name === 'explain') {
      if (same || !tabHasContent('explain')) grabAndSolve();
    } else if (same || !tabHasContent('walk')) {
      walkthrough();
    }
  }

  function renderTutor(secs, note, q) {
    if (!ui.tutorout) return;
    ui.tutorout.classList.add('on');
    ui.tutorout.textContent = '';

    secs.forEach((sec, idx) => {
      if (sec.name) {
        const h = document.createElement('div');
        h.className = 'tsec';
        const no = document.createElement('span');
        no.className = 'tno';
        no.textContent = String(idx + 1).padStart(2, '0');
        const nm = document.createElement('span');
        nm.textContent = sec.name;
        h.append(no, nm);
        ui.tutorout.appendChild(h);
      }
      if (sec.name === '句式') {
        parseSentenceBlocks(sec.body).forEach((blk) => {
          const item = document.createElement('div');
          item.className = 'titem';

          if (blk.code) {
            const c = document.createElement('code');
            c.textContent = blk.code;
            item.appendChild(c);
          }

          if (blk.parts.length) {
            const box = document.createElement('div');
            box.className = 'tparts';
            blk.parts.forEach((p) => {
              const row = document.createElement('div');
              row.className = 'tpart';
              if (p.code) {
                const pc = document.createElement('code');
                pc.className = 'tinl';
                pc.textContent = p.code;
                row.appendChild(pc);
              }
              const d = document.createElement('span');
              d.textContent = p.desc;
              row.appendChild(d);
              box.appendChild(row);
            });
            item.appendChild(box);
          }

          if (blk.use) {
            const u = document.createElement('div');
            u.className = 'tuse';
            u.textContent = blk.use;
            item.appendChild(u);
          }

          ui.tutorout.appendChild(item);
        });
      } else {
        const b = document.createElement('div');
        b.className = 'tbody';
        b.textContent = stripLead(sec.body);
        ui.tutorout.appendChild(b);
      }
    });

    if (note) {
      const n = document.createElement('div');
      n.className = 'tnote';
      n.textContent = note;
      ui.tutorout.appendChild(n);
    }

    attachFold(ui.tutorout, q);
  }

  async function readTutorCache() {
    try {
      const g = await chrome.storage.local.get(TUTOR_CACHE);
      return (g && g[TUTOR_CACHE]) || {};
    } catch (e) { return {}; }
  }

  async function writeTutorCache(map) {
    try { await chrome.storage.local.set({ [TUTOR_CACHE]: map }); } catch (e) {}
  }

  async function tutor(q) {
    q = q || currentQuestion();
    if (!q) return toast('先「自动识别」并抓到这道题');

    const key = await getStoredKey();
    if (!key) { toggleKeyBox(); return toast('先填 DeepSeek API Key'); }

    setBusy(true);
    showTutorNote('正在读编辑器里的代码…');
    try {
      const ed = await readEditor();
      const code = (ed && ed.code) ? ed.code : (q.code || []).join('\n');
      const ck = 't:' + q.key + ':' + hash(String(code || '').slice(0, 4000));

      const cache = await readTutorCache();
      if (cache[ck]) {
        const secs = parseTutor(cache[ck]);
        state.currentKey = (q && q.key) || '';
        renderTutor(secs, '来自本地缓存，未消耗 token', q);
        pushBlankHistory(q, secs);
        setTab('explain');
        return;
      }

      showTutorNote('正在梳理考点和句式…');
      const r = await bgAsk(buildTutorMessages(q, code), 900);
      if (!r || !r.ok) {
        showTutorNote('失败：' + ((r && r.error) || '未知错误'));
        return;
      }

      cache[ck] = r.text;
      const ks = Object.keys(cache);
      if (ks.length > 200) delete cache[ks[0]];
      await writeTutorCache(cache);

      const note = r.usage
        ? ('token：' + (r.usage.prompt_tokens || 0) + ' + ' + (r.usage.completion_tokens || 0))
        : '';
      const secs = parseTutor(r.text);
      state.currentKey = (q && q.key) || '';
      renderTutor(secs, note, q);
      pushBlankHistory(q, secs);
      setTab('explain');
    } finally {
      setBusy(false);
      state.aiBusy = false;
    }
  }

  /* ---------------------------------------------------------
   * 9.9 逐行骨架：给可照着写的框架 + 每行解释，关键行留 TODO
   * ------------------------------------------------------- */
  const SKEL_CACHE = 'qs_skel_cache';

  const LANG_INFO = {
    c:   { name: 'C 语言', fence: 'c',      ex: "if (c >= 'a' && c <= 'z') { letter++; }", cmt: '/*', line: '//' },
    cpp: { name: 'C++',    fence: 'cpp',    ex: 'if (c >= \'a\' && c <= \'z\') { ++letter; }', cmt: '/*', line: '//' },
    py:  { name: 'Python 3', fence: 'python', ex: "if 'a' <= c <= 'z':", cmt: '', line: '#' }
  };

  function buildSkeletonMessages(q, code) {
    const info = LANG_INFO[state.lang] || LANG_INFO.c;
    const lineCmt = info.line;
    const todoOpen = info.cmt ? '/* ' : '';

    const sys = [
      '你是' + info.name + '助教。学生要自己动手写出这道题，你给一个能照着写的骨架，但不要给出完整可提交的程序。',
      '严格按四段输出，段名照抄，不要寒暄：',
      '【思路】两句话：这题分几步做',
      '【骨架】放在 ```' + info.fence + ' 代码块里，用 ' + info.name + ' 写：变量声明、循环/分支框架、输入输出、return 都写全；',
      '需要学生自己写的地方，**单独占一行**写 ' + todoOpen + 'TODO ①' + (info.cmt ? ' */' : '') + '，格式固定为：',
      (info.cmt ? '/* TODO ①：这一步要完成什么' : '# TODO ①：这一步要完成什么'),
      '   句式：可直接照着写的那一行语法模板（例如 ' + info.ex + '）',
      '   用法：这一行为什么要这么写、放在哪个位置起作用',
      '   思路：判断依据是什么、边界怎么取' + (info.cmt ? ' */' : ''),
      '除了 TODO，**只在关键节点**用 ' + lineCmt + ' 写一条很短的中文提示（比如 ' + lineCmt + ' 先累加），总共不超过 4 条，其余行一律不加注释；',
      '【逐行】按骨架从上到下，每行一条，格式：1 | `代码或注释` 这一行为什么在这儿',
      '【坑】1 到 2 条最容易被扣分的地方'
    ].join('\n');

    const parts = ['题目：', (q && q.stem) || ''];
    if (q && q.code && q.code.length) parts.push('', '题目里的代码：', q.code.join('\n'));
    if (code) parts.push('', '页面上已有的代码：', code);
    return [
      { role: 'system', content: sys },
      { role: 'user', content: parts.join('\n') }
    ];
  }

  // 从骨架里把 TODO 注释块拆出来，变成独立卡片
  function parseTodoBlocks(text) {
    const out = [];
    const re = /\/\*\s*TODO\s*([①-⑳0-9]+)\s*[:：]?\s*([\s\S]*?)\*\//g;
    let m;
    while ((m = re.exec(text))) {
      const num = m[1];
      const body = m[2] || '';
      const field = (k) => {
        const r = new RegExp(k + '\\s*[:：]\\s*([\\s\\S]*?)(?=\\n\\s*(?:句式|用法|思路|直觉)\\s*[:：]|$)');
        const mm = body.match(r);
        return mm ? mm[1].replace(/\s+/g, ' ').trim() : '';
      };
      const title = body
        .split(/\n?\s*(?:句式|用法|思路|直觉)\s*[:：]/)[0]
        .replace(/^[:：]\s*/, '')
        .replace(/\s+/g, ' ')
        .trim();
      out.push({
        num: num,
        title: title,
        syntax: field('句式'),
        usage: field('用法') || field('直觉'),
        idea: field('思路'),
        raw: m[0]
      });
    }
    return out;
  }

  function renderSkeleton(secs, note, q) {
    const box = ui.tutorout;
    if (!box) return;
    box.classList.add('on');
    box.textContent = '';

    secs.forEach((sec, idx) => {
      let headerEl = null;
      if (sec.name) {
        const h = document.createElement('div');
        h.className = 'tsec';
        const no = document.createElement('span');
        no.className = 'tno';
        no.textContent = String(idx + 1).padStart(2, '0');
        const nm = document.createElement('span');
        nm.textContent = sec.name;
        h.append(no, nm);
        box.appendChild(h);
        headerEl = h;
      }

      if (sec.name === '骨架') {
        let code = String(sec.body || '')
          .replace(/^\s*```[a-zA-Z]*\s*\n?/, '')
          .replace(/\n?```\s*$/, '');

        const todos = parseTodoBlocks(code);
        todos.forEach((t) => {
          code = code.replace(t.raw, '/* TODO ' + t.num + ' */');
        });

        const pre = document.createElement('div');
        pre.className = 'qcode';

        const outLines = [];
        const addLine = (text, cls) => {
          const d = document.createElement('div');
          d.className = 'cl' + (cls ? ' cl-' + cls : '');
          d.textContent = text;
          pre.appendChild(d);
          outLines.push(text);
        };

        code.split('\n').forEach((ln) => {
          const hit = ln.match(/\/\*\s*TODO\s*([①-⑳0-9]+)\s*\*\//);
          if (!hit) { addLine(ln, ''); return; }

          const indent = (ln.match(/^\s*/) || [''])[0];
          const t = todos.find((x) => x.num === hit[1]) || {};

          addLine(indent + '// ' + hit[1] + ' ' + (t.title || '这一行由你来写'), 'cmt');
          addLine(indent, 'fill');

          const fields = [];
          if (t.syntax) fields.push(['句式', t.syntax]);
          if (t.usage) fields.push(['用法', t.usage]);
          if (t.idea) fields.push(['思路', t.idea]);

          // 折行时按"/* 句式："的宽度做悬挂缩进，续行不会顶到最左
          const hang = indent.length + 6;
          fields.forEach(([label, value], i) => {
            const row = document.createElement('div');
            row.className = 'cl cl-det';
            row.style.paddingLeft = hang + 'ch';
            row.style.textIndent = '-' + hang + 'ch';
            row.textContent = indent +
              (i === 0 ? '/* ' : '   ') + label + '：' + value +
              (i === fields.length - 1 ? ' */' : '');
            pre.appendChild(row);
            outLines.push(row.textContent);
          });
        });

        box.appendChild(pre);

        if (headerEl) {
          const copyBtn = document.createElement('button');
          copyBtn.className = 'tcopy';
          copyBtn.textContent = '复制';
          copyBtn.title = '复制这段骨架';
          copyBtn.addEventListener('click', async () => {
            const text = outLines.join('\n');
            let ok = false;
            try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {}
            if (!ok) {
              try {
                // http 内网页面没有 navigator.clipboard，只能走老办法：
                // textarea 必须放进文档（放 shadow root 里 execCommand 不认）
                const ta = document.createElement('textarea');
                ta.value = text;
                ta.setAttribute('readonly', '');
                ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
                (document.body || document.documentElement).appendChild(ta);
                ta.select();
                ta.setSelectionRange(0, ta.value.length);
                ok = document.execCommand('copy');
                ta.remove();
              } catch (e) {}
            }
            if (!ok) {
              // 复制被拦（http 页面常见）：退而求其次，直接把代码整段选中
              try {
                const r = document.createRange();
                r.selectNodeContents(pre);
                const sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(r);
              } catch (e) {}
            }
            const ck = /Mac/i.test(navigator.platform || navigator.userAgent) ? '⌘C' : 'Ctrl+C';
            copyBtn.textContent = ok ? '已复制' : ('已选中，按 ' + ck);
            copyBtn.classList.toggle('done', ok);
            setTimeout(() => {
              copyBtn.textContent = '复制';
              copyBtn.classList.remove('done');
            }, 1800);
          });
          headerEl.appendChild(copyBtn);
        }
      } else if (sec.name === '逐行') {
        parseWalkSteps(sec.body).forEach((st) => {
          const row = document.createElement('div');
          row.className = 'wstep';
          const no = document.createElement('span');
          no.className = 'wno';
          no.textContent = String(st.no).padStart(2, '0');
          const col = document.createElement('div');
          col.className = 'wcol';
          if (st.code) {
            const c = document.createElement('code');
            c.className = 'wcode';
            c.textContent = st.code;
            col.appendChild(c);
          }
          if (st.desc) {
            const d = document.createElement('span');
            d.textContent = stripLead(st.desc);
            col.appendChild(d);
          }
          row.append(no, col);
          box.appendChild(row);
        });
      } else {
        const b = document.createElement('div');
        b.className = 'tbody';
        b.textContent = stripLead(sec.body);
        box.appendChild(b);
      }
    });

    if (note) {
      const n = document.createElement('div');
      n.className = 'tnote';
      n.textContent = note;
      box.appendChild(n);
    }

    attachFold(box, q);
  }

  /* 给长内容加一个收起/展开：把第一个小节之后的内容整体折叠 */
  function attachFold(box, q) {
    if (!box) return;
    const first = box.firstElementChild;
    if (!first || !first.classList.contains('tsec')) return;
    const rest = Array.from(box.children).slice(1);
    if (!rest.length) return;

    const fold = document.createElement('div');
    fold.className = 'tfold';
    rest.forEach((el) => fold.appendChild(el));
    box.appendChild(fold);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tfbtn';
    btn.title = '收起 / 展开';
    const chev = document.createElement('span');
    chev.className = 'tchev';
    btn.appendChild(chev);
    first.appendChild(btn);

    const noEl = first.querySelector('.tno');
    const nameEl = first.children[1];
    const origNo = noEl ? noEl.textContent : '';
    const origName = nameEl ? nameEl.textContent : '';
    const rawTitle = (q && (q.title || (q.stem || '').split('\n')[0])) || '';
    const tm = rawTitle.match(/^\s*(\d{1,3})\s*[.．、]\s*(.+)$/);
    const titleNo = tm ? tm[1] : (q && q.no ? String(q.no) : '');
    const qNo = titleNo ? String(titleNo).padStart(2, '0') : '';
    const qTitle = tm ? tm[2].trim() : (stripLeadingNo(rawTitle).slice(0, 30) || '已收起');

    let folded = false;
    let anim = null;
    let labelTimer = 0;
    let labelScheduled = false;
    let swapLabel = () => {};

    const resetStyles = () => {
      if (anim) { try { anim.cancel(); } catch (e) {} anim = null; }
      fold.style.display = '';
      fold.style.height = '';
      fold.style.opacity = '';
    };

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      folded = !folded;
      box.classList.toggle('folded', folded);

      // 标题要等收起/展开动画走完再换，换的时候淡出再淡入
      const applyLabel = () => {
        if (noEl) noEl.textContent = folded ? (qNo || origNo) : origNo;
        if (nameEl) nameEl.textContent = folded ? qTitle : origName;
      };
      swapLabel = () => {
        if (!nameEl || typeof nameEl.animate !== 'function') { applyLabel(); return; }
        try {
          nameEl.animate([{ opacity: 1 }, { opacity: 0 }],
            { duration: 110, easing: 'ease-out', fill: 'forwards' });
        } catch (e) {}
        // 用定时器而不是 onfinish：动画被打断也不会把文字卡在旧值
        setTimeout(() => {
          applyLabel();
          if (!nameEl) return;
          try {
            const back = nameEl.animate([{ opacity: 0 }, { opacity: 1 }],
              { duration: 150, easing: 'ease-out', fill: 'forwards' });
            back.onfinish = () => { nameEl.style.opacity = ''; };
          } catch (e) {}
        }, 110);
      };

      const EASE = 'cubic-bezier(.45,.02,.22,1)';
      const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const canAnim = !reduced && typeof fold.animate === 'function';

      // 动画结束（或超时兜底）时才换字，保证文字是最后一步
      const onceSwap = () => {
        if (labelScheduled) return;
        labelScheduled = true;
        swapLabel();
      };
      labelScheduled = false;
      clearTimeout(labelTimer);
      labelTimer = setTimeout(onceSwap, 320);

      if (folded) {
        if (!canAnim) { fold.style.display = 'none'; clearTimeout(labelTimer); applyLabel(); return; }
        resetStyles();
        fold.style.display = 'block';
        const h2 = Math.max(fold.scrollHeight, fold.getBoundingClientRect().height);
        anim = fold.animate(
          [{ height: h2 + 'px', opacity: 1 }, { height: '0px', opacity: 0 }],
          { duration: 280, easing: EASE, fill: 'forwards' }
        );
        anim.onfinish = () => { fold.style.display = 'none'; onceSwap(); };
      } else {
        if (!canAnim) { fold.style.display = 'block'; clearTimeout(labelTimer); applyLabel(); return; }
        resetStyles();                 // 先撤掉收起动画的 fill，否则量到的还是 0
        fold.style.display = 'block';
        const h = Math.max(fold.scrollHeight, fold.getBoundingClientRect().height);
        if (h < 1) { fold.style.display = ''; clearTimeout(labelTimer); applyLabel(); return; }
        anim = fold.animate(
          [{ height: '0px', opacity: 0 }, { height: h + 'px', opacity: 1 }],
          { duration: 320, easing: EASE, fill: 'forwards' }
        );
        anim.onfinish = () => {
          fold.style.height = '';
          fold.style.opacity = '';
          onceSwap();
        };
      }
    });
  }

  async function readSkelCache() {
    try {
      const g = await chrome.storage.local.get(SKEL_CACHE);
      return (g && g[SKEL_CACHE]) || {};
    } catch (e) { return {}; }
  }

  async function writeSkelCache(map) {
    try { await chrome.storage.local.set({ [SKEL_CACHE]: map }); } catch (e) {}
  }

  async function skeleton(q) {
    if (state.aiBusy) return;
    q = q || currentQuestion();
    const key = await getStoredKey();
    if (!key) { toggleKeyBox(); return toast('先填 DeepSeek API Key'); }

    state.aiBusy = true;
    setBusy(true);
    showTutorNote('正在读题…');
    try {
      const ed = await readEditor();
      let code = (ed && ed.code) || '';
      if (!code && q && q.code && q.code.length) code = q.code.join('\n');

      const ck = 's:' + (state.lang || 'c') + ':' + ((q && q.key) || '') + ':' + hash(String(code).slice(0, 2000));
      const cache = await readSkelCache();
      if (cache[ck]) {
        const secs = parseTutor(cache[ck]);
        state.currentKey = (q && q.key) || '';
        renderSkeleton(secs, '来自本地缓存，未消耗 token', q);
        pushSkeletonHistory(q, secs);
        setTab('explain');
        return;
      }

      showTutorNote('正在搭骨架…');
      const r = await bgAsk(buildSkeletonMessages(q, code), 1100);
      if (!r || !r.ok) {
        showTutorNote('失败：' + ((r && r.error) || '未知错误'));
        return;
      }

      cache[ck] = r.text;
      const ks = Object.keys(cache);
      if (ks.length > 200) delete cache[ks[0]];
      await writeSkelCache(cache);

      const secs = parseTutor(r.text);
      const note = r.usage
        ? ('token：' + (r.usage.prompt_tokens || 0) + ' + ' + (r.usage.completion_tokens || 0))
        : '';
      state.currentKey = (q && q.key) || '';
      renderSkeleton(secs, note, q);
      pushSkeletonHistory(q, secs);
      setTab('explain');
      setHint('已生成骨架 · 蓝色的空行就是留给你写的', 'ok');
    } finally {
      setBusy(false);
      state.aiBusy = false;
    }
  }

  function pushSkeletonHistory(q, secs) {
    const idea = (secs || []).find((x) => x.name === '思路');
    pushHistory(q, {
      ans: '码',
      why: idea ? String(idea.body).replace(/\s+/g, ' ').slice(0, 160) : '',
      meta: ''
    }, 'code');
  }

  function pushBlankHistory(q, secs) {
    const pt = (secs || []).find((x) => x.name === '考点');
    pushHistory(q, {
      ans: '填',
      why: pt ? String(pt.body).replace(/\s+/g, ' ').slice(0, 160) : '',
      meta: ''
    }, 'blank');
  }

  /* ---------------------------------------------------------
   * 9.8 思路讲解：按执行顺序逐段拆解，把整条链路串起来
   * ------------------------------------------------------- */
  const WALK_CACHE = 'qs_walk_cache';

  function buildWalkMessages(q, code) {
    const sys = [
      '你是C语言讲解老师。学生贴一段看不懂的程序，你要带他逐段看懂它是怎么跑起来的。',
      '严格按四段输出，段名照抄，不要寒暄：',
      '【目标】一句话：这段程序整体要做什么',
      '【流程】按代码从上到下、按真实执行顺序，4 到 8 步，每步一行，格式固定：',
      '1 | `代码片段` 这一步做什么、为什么必须在这个位置',
      '2 | `代码片段` ...',
      '代码片段照抄程序里真实的那一行（可以是条件、语句或半行），不要自己发明；',
      '【串联】两三句话把上面几步连成一条线：数据从哪来、循环怎么转、什么时候退出、结果怎么得到',
      '【卡点】1 到 2 条：最容易看不懂或写错的地方，说明为什么容易错',
      '如果程序里有 TODO 或空位，在对应那一步说明"这一步应该完成什么"，但不要给出完整代码。'
    ].join('\n');

    const parts = ['程序：', code || ''];
    if (q && q.stem) parts.push('', '题目要求：', q.stem);
    return [
      { role: 'system', content: sys },
      { role: 'user', content: parts.join('\n') }
    ];
  }

  /* 解析 "1 | `片段` 说明" */
  function parseWalkSteps(body) {
    const out = [];
    for (const raw of String(body || '').split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      let rest = line;
      let no = out.length + 1;
      const m = line.match(/^(\d{1,2})\s*[|｜.)、:：]\s*([\s\S]+)$/);
      if (m) { no = Number(m[1]); rest = m[2]; }
      else rest = line.replace(/^[-*]\s*/, '');

      let code = '';
      let desc = '';
      const cm = rest.match(/^`([^`]+)`\s*([\s\S]*)$/);
      if (cm) {
        code = cm[1].trim();
        desc = cm[2].trim();
      } else {
        const parts = rest.split(/\s*(?:——|—|--)\s*/);
        if (parts.length > 1) { code = parts[0].trim(); desc = parts.slice(1).join(' ').trim(); }
        else desc = rest;
      }
      if (!code && !desc) continue;
      out.push({ no: no, code: code, desc: desc });
    }
    return out;
  }

  function renderWalk(secs, note) {
    const box = ui.walkout;
    if (!box) return;
    box.classList.add('on');
    box.textContent = '';

    secs.forEach((sec, idx) => {
      if (sec.name) {
        const h = document.createElement('div');
        h.className = 'tsec';
        const no = document.createElement('span');
        no.className = 'tno';
        no.textContent = String(idx + 1).padStart(2, '0');
        const nm = document.createElement('span');
        nm.textContent = sec.name;
        h.append(no, nm);
        box.appendChild(h);
      }

      if (sec.name === '流程') {
        parseWalkSteps(sec.body).forEach((st) => {
          const row = document.createElement('div');
          row.className = 'wstep';
          const no = document.createElement('span');
          no.className = 'wno';
          no.textContent = String(st.no).padStart(2, '0');
          const col = document.createElement('div');
          col.className = 'wcol';
          if (st.code) {
            const c = document.createElement('code');
            c.className = 'wcode';
            c.textContent = st.code;
            col.appendChild(c);
          }
          if (st.desc) {
            const d = document.createElement('span');
            d.textContent = stripLead(st.desc);
            col.appendChild(d);
          }
          row.append(no, col);
          box.appendChild(row);
        });
      } else if (sec.name === '串联') {
        const chain = document.createElement('div');
        chain.className = 'wchain';
        chain.textContent = stripLead(sec.body);
        box.appendChild(chain);
      } else {
        const b = document.createElement('div');
        b.className = 'tbody';
        b.textContent = stripLead(sec.body);
        box.appendChild(b);
      }
    });

    if (note) {
      const n = document.createElement('div');
      n.className = 'tnote';
      n.textContent = note;
      box.appendChild(n);
    }
  }

  async function readWalkCache() {
    try {
      const g = await chrome.storage.local.get(WALK_CACHE);
      return (g && g[WALK_CACHE]) || {};
    } catch (e) { return {}; }
  }

  async function writeWalkCache(map) {
    try { await chrome.storage.local.set({ [WALK_CACHE]: map }); } catch (e) {}
  }

  async function walkthrough() {
    const q = currentQuestion();
    const key = await getStoredKey();
    if (!key) { toggleKeyBox(); return toast('先填 DeepSeek API Key'); }

    state.aiBusy = true;
    setBusy(true);
    showWalkNote('正在读程序…');
    try {
      const ed = await readEditor();
      let code = (ed && ed.code) || '';
      if (!code && q && q.code && q.code.length) code = q.code.join('\n');
      if (!code || code.trim().length < 10) {
        showWalkNote('没读到程序：这页可能没有代码，先切到「抓题 + 讲解」把题目抓下来');
        return;
      }

      const ck = 'w:' + hash(code.slice(0, 4000));
      const cache = await readWalkCache();
      if (cache[ck]) {
        renderWalk(parseTutor(cache[ck]), '来自本地缓存，未消耗 token');
        setTab('walk');
        return;
      }

      showWalkNote('正在按执行顺序拆解…');
      const r = await bgAsk(buildWalkMessages(q, code), 1000);
      if (!r || !r.ok) {
        showWalkNote('失败：' + ((r && r.error) || '未知错误'));
        return;
      }

      cache[ck] = r.text;
      const ks = Object.keys(cache);
      if (ks.length > 200) delete cache[ks[0]];
      await writeWalkCache(cache);

      const note = r.usage
        ? ('token：' + (r.usage.prompt_tokens || 0) + ' + ' + (r.usage.completion_tokens || 0))
        : '';
      renderWalk(parseTutor(r.text), note);
      setTab('walk');
    } finally {
      setBusy(false);
      state.aiBusy = false;
    }
  }

  /* 一次动作：抓这道题 + 直接给参考 */
  async function grabAndSolve() {
    let found = state.itemSelector ? scrape(state.itemSelector) : [];
    if (!found.length) {
      // 没选过、或者换了页面类型导致选择器失效 → 现场识别
      const best = autoDetect();
      if (best && best.sel) {
        applySelector(best.sel);
        found = scrape(best.sel);
      }
    }
    if (!found.length) {
      toggleAdv(true);
      return toast('没认出题目，用「☰ → 手动选择」点一下题目卡片');
    }
    mergeItems(found);
    state.pages = 1;
    render();
    const kind = detectKind(found[0]);
    if (kind === 'code') await skeleton(found[0]);
    else if (kind === 'blank') await tutor(found[0]);
    else await askAI(found[0]);
  }

  /* ---------------------------------------------------------
   * 10. 界面（Shadow DOM，避免被网站样式污染）
   * ------------------------------------------------------- */
  let host = null, root = null, ui = {};

  const CSS_TEXT = `
  :host { all: initial; color-scheme: light dark; }

  /* ---------- iOS 语义色（跟随系统明暗）---------- */
  :host {
    --bg: #f2f2f7;          /* 分组背景 */
    --card: #ffffff;        /* 卡片 */
    --pane: #f2f2f7;        /* 标签内容区 */
    --fg: #1c1c1e;          /* 主文字 */
    --fg2: #3c3c43;         /* 正文 */
    --fg3: rgba(60,60,67,.6);   /* 次要 */
    --fg4: rgba(60,60,67,.34);  /* 辅助 */
    --sep: rgba(60,60,67,.18);  /* 分隔线 */
    --fill: rgba(118,118,128,.12);  /* 填充控件 */
    --fill2: rgba(118,118,128,.2);
    --tint: #007aff;        /* 系统蓝 */
    --on-tint: #ffffff;
    --tint-soft: rgba(0,122,255,.1);
    --tint-glow: rgba(0,122,255,.28);
    --ease-move: cubic-bezier(.45,.02,.22,1);   /* 加速后减速 */
    --danger: #ff3b30;
    --cmt: #3f8a4d;         /* // 提示的绿 */
    --fill-hit: rgba(0,122,255,.13);  /* 待填空行的高亮 */
    --material: rgba(250,250,252,.86);
    --stroke: rgba(0,0,0,.10);
    --highlight: rgba(255,255,255,.65);
    --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    --sans: -apple-system, "SF Pro SC", "SF Pro Text", "PingFang SC",
            "Helvetica Neue", "Noto Sans SC", "Microsoft YaHei UI", sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :host {
      --bg: #1c1c1e;
      --card: #2c2c2e;
      --pane: #1c1c1e;
      --fg: #ffffff;
      --fg2: #ebebf5;
      --fg3: rgba(235,235,245,.6);
      --fg4: rgba(235,235,245,.3);
      --sep: rgba(84,84,88,.6);
      --fill: rgba(118,118,128,.24);
      --fill2: rgba(118,118,128,.36);
      --tint: #0a84ff;
      --on-tint: #ffffff;
      --tint-soft: rgba(10,132,255,.16);
      --tint-glow: rgba(10,132,255,.34);
      --danger: #ff453a;
      --cmt: #7ac47f;
      --fill-hit: rgba(10,132,255,.2);
      --material: rgba(44,44,46,.86);
      --stroke: rgba(255,255,255,.12);
      --highlight: rgba(255,255,255,.08);
    }
  }

  * { box-sizing: border-box; font-family: var(--sans); -webkit-font-smoothing: antialiased;
      corner-shape: squircle; -webkit-tap-highlight-color: transparent; }

  :host { interpolate-size: allow-keywords; }   /* 让 height:auto 也能过渡 */

  /* 材质浮现：缩放 + 淡入一起做，读起来像"一块玻璃落下来"，不是单纯 fade */
  @keyframes qsMaterialize {
    from { opacity: 0; transform: scale(.985) translateY(6px); }
    to   { opacity: 1; transform: none; }
  }
  /* 切换模式：内容轻微上浮淡入 */
  @keyframes qsPaneIn {
    from { opacity: 0; transform: translateY(4px); }
    to   { opacity: 1; transform: none; }
  }

  .panel {
    position: fixed; right: 16px; bottom: 16px; width: 404px;
    min-width: 300px; min-height: 300px;
    height: min(86vh, 760px);
    display: flex; flex-direction: column;
    background: var(--material); color: var(--fg);
    -webkit-backdrop-filter: blur(26px) saturate(180%);
    backdrop-filter: blur(26px) saturate(180%);
    border: 0.5px solid var(--stroke);
    border-radius: 20px;
    box-shadow: 0 24px 60px rgba(0,0,0,.22), 0 4px 14px rgba(0,0,0,.10),
                inset 0 0.5px 0 var(--highlight);
    overflow: hidden;
    pointer-events: auto; font-size: 13px; line-height: 1.55;
    animation: qsMaterialize .26s cubic-bezier(.32,.72,0,1) both;
  }

  .hd { display:flex; align-items:center; gap:9px; padding:12px 10px 11px 16px;
        flex:none; cursor:grab; user-select:none;
        border-bottom: 0.5px solid var(--sep); }
  .hd.dragging { cursor:grabbing; }
  .hd b { font-size:13.5px; font-weight:600; letter-spacing:-.012em; }
  .sp { flex:1; }
  .dot { width:8px; height:8px; border-radius:50%; background:var(--tint); flex:none; }
  .ico, .x {
    border:0; background:var(--fill); color:var(--fg3); cursor:pointer;
    border-radius:11px; line-height:1; padding:5px 7px; font-size:14px;
    transition: background .14s ease, transform .12s ease;
  }
  .ico:active, .x:active { transform: scale(.94); }
  .ico:focus-visible, .x:focus-visible { outline:2px solid var(--tint); outline-offset:2px; }
  .x { font-size:15px; padding:5px 8px; }
  .ico:hover, .x:hover { background:var(--fill2); color:var(--fg); }
  .ico.on { background:var(--tint); color:var(--on-tint); }

  .ctl { padding:12px 16px 2px; display:flex; flex-direction:column; gap:9px; flex:none; }
  .row { display:flex; gap:8px; }
  .row > * { flex:1; }

  button.btn {
    appearance:none; border:0; background:var(--fill); color:var(--fg);
    padding:10px 8px; border-radius:12px; cursor:pointer;
    font-size:13px; font-weight:500; letter-spacing:-.01em;
    transition: background .14s ease, transform .12s ease;
  }
  button.btn:hover { background:var(--fill2); }
  button.btn:active { transform: scale(.97); }
  button.btn:focus-visible { outline:2px solid var(--tint); outline-offset:2px; }
  button.btn.primary { background:var(--tint); color:var(--on-tint); font-weight:600; }
  button.btn.primary:hover { filter: brightness(1.06); }
  button.btn.on { background:var(--danger); color:#fff; }
  button.btn.danger { color:var(--danger); }
  button.btn.danger.confirm { background:var(--danger); color:#fff; }
  button.btn.mode-on { background:var(--tint); color:var(--on-tint); font-weight:600; }
  button.btn.mode-on:hover { background:var(--tint); filter:brightness(1.06); }
  button.btn:disabled { opacity:.4; cursor:not-allowed; }
  button.btn.compact { padding:9px 4px; font-size:12.5px; }

  /* 两个模式按钮各自独立：常态白底，选中亮蓝 */
  button.btn.tab {
    background: var(--card); color: var(--fg2);
    box-shadow: 0 1px 2px rgba(0,0,0,.05);
    transition: background .18s ease, color .18s ease, box-shadow .18s ease;
  }
  button.btn.tab:hover { background: var(--card); filter: brightness(.98); }
  button.btn.tab.on {
    background: var(--tint); color: var(--on-tint);
    font-weight: 600;
    box-shadow: 0 1px 2px rgba(0,122,255,.25), 0 4px 12px rgba(0,122,255,.18);
  }
  button.btn.sm { padding:8px 8px; font-size:12px; border-radius:10px; }

  .status { font-size:12px; color:var(--fg3); min-height:16px; }
  .status.warn { color:var(--danger); font-weight:500; }
  .status.ok { color:var(--fg3); }
  .stats { font-size:11.5px; color:var(--fg3); display:flex; gap:10px; min-height:15px;
           letter-spacing:.01em; }

  .pane { flex:1; min-height:120px; position:relative; overflow:hidden;
          margin:12px 16px 16px; background:var(--pane);
          border-radius:16px; }
  .out { height:100%; overflow-y:auto; padding:14px 16px 16px; }
  .pane-e, .pane-w { animation: qsPaneIn .18s ease-out both; }
  .pane-e[hidden], .pane-w[hidden] { display:none; }
  .fadeTop {
    position:absolute; left:0; right:0; top:0; height:34px; pointer-events:none;
    background:linear-gradient(to bottom, var(--pane) 0%, var(--pane) 34%, transparent 100%);
    opacity:0; transition:opacity .16s ease;
  }
  .fadeTop.on { opacity:1; }

  .aiout { display:none; margin:0 0 14px; padding:12px 14px;
           background:var(--tint-soft); border-radius:14px; }
  .aiout.on { display:block; }
  .aiout .row1 { display:flex; align-items:baseline; gap:10px; }
  .aiout .lbl { font-size:11.5px; color:var(--fg3); flex:none; }
  .aiout .ans { font-size:27px; font-weight:600; color:var(--tint); line-height:1.05;
                 letter-spacing:-.025em; font-optical-sizing:auto; }
  .aiout .why { font-size:13px; color:var(--fg2); margin-top:8px; line-height:1.6; }
  .aiout .meta { font-size:11px; color:var(--fg4); margin-top:8px; }

  /* ---------- 顺序列表模式：当前题在原地展开 ---------- */
  .pane-e.mode-inline .aiout,
  .pane-e.mode-inline .history { display: none !important; }
  .pane-e.mode-top .qlist { display: none !important; }

  .qrow {
    border-radius: 14px; overflow: hidden;
    cursor: pointer; transform-origin: center center;
    background: var(--card);
    box-shadow: 0 1px 2px rgba(0,0,0,.06), 0 4px 12px rgba(0,0,0,.05);
    transition: background .16s ease, box-shadow .2s ease,
                transform .24s var(--ease-move), opacity .24s ease;
  }
  .qrow + .qrow { margin-top: 8px; }
  .qrow.current {
    box-shadow: 0 2px 6px rgba(0,0,0,.08), 0 12px 28px rgba(0,0,0,.10);
  }
  .qrow:not(.current):hover { background: var(--fill); }
  .qrow .qline { display: flex; align-items: baseline; gap: 8px; padding: 12px 10px; }
  .qrow .hans { transition: font-size .24s var(--ease-move), color .16s ease; }
  .qrow .qbody { display: none; }
  .qrow.current {
    height: auto; cursor: default;
    background: var(--tint-soft);
    padding: 12px 14px 14px;
  }
  .qrow.current .qline { padding: 0 0 9px; }
  .qrow.current .hans {
    font-size: 27px; font-weight: 600; line-height: 1;
    letter-spacing: -.025em;
  }
  .qrow.current .hstem { color: var(--fg2); }
  .qrow.current.mounted .qwhy,
  .qrow.current.mounted .qmeta,
  .qrow.current.mounted .hstem { display: none; }
  .qgroup { margin: 14px 2px 6px; }
  .qgroup:first-child { margin-top: 2px; }
  /* 讲解/骨架已经挂进卡片里了，别再套一层卡片的壳 */
  .pane-e.mode-inline .qrow .tutorout.on {
    background: transparent; box-shadow: none;
    padding: 0; margin: 0; border-radius: 0;
  }
  .pane-e.mode-inline .qrow .tutorout.on > .tsec:first-child { margin: 0; }

  .qwhy { font-size: 13px; color: var(--fg2); line-height: 1.65; }
  .qmeta { margin-top: 9px; font-size: 11px; color: var(--fg4); }

  .history { display:none; margin:0 0 4px; }
  .history.on { display:block; }
  .hhead { font-size:11.5px; font-weight:600; color:var(--fg4);
           margin:18px 0 6px; letter-spacing:.02em; }
  .hrow { border-radius:10px; padding:7px 9px; cursor:pointer;
          transition: background .12s ease; }
  .hrow:hover { background:var(--fill); }
  .hrow.pick {
    background:var(--tint-soft);
    box-shadow: inset 0 0 0 1.5px var(--tint);
    transition: background .15s ease, box-shadow .15s ease;
  }
  .hrow + .hrow { margin-top:1px; }
  .hline { display:flex; align-items:baseline; gap:8px; }
  .hno { font-family:var(--mono); font-size:10.5px; color:var(--fg4);
         width:16px; flex:none; text-align:right; }
  .hans.blank { font-size:11px; font-weight:500; color:var(--fg3); }
  .hans { font-size:13px; font-weight:700; color:var(--tint); width:15px; flex:none; }
  .hstem { flex:1; min-width:0; font-size:12px; color:var(--fg3);
           overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .hwhy { display:none; font-size:12px; color:var(--fg3); line-height:1.6;
          margin:6px 0 2px 24px; }
  .hrow.open .hwhy { display:block; }
  /* 新题目从历史方向浮上来 */
  @keyframes qsRise {
    from { opacity: 0; transform: translateY(18px) scale(.985); }
    to   { opacity: 1; transform: none; }
  }
  /* 旧题目沉进历史 */
  @keyframes qsSink {
    from { opacity: 0; transform: translateY(-16px); }
    to   { opacity: 1; transform: none; }
  }
  .hrow.sink { animation: qsSink .32s var(--ease-move) both; }

  @keyframes qsFlash {
    0%   { box-shadow: 0 0 0 0 var(--tint-glow); transform: scale(.996); }
    35%  { box-shadow: 0 0 0 4px var(--tint-glow); transform: none; }
    100% { box-shadow: 0 0 0 0 rgba(0,0,0,0); }
  }
  .aiout.flash { animation: qsFlash 1.3s ease-out; }

  .pane-e.mode-top .tutorout.on {
    background: var(--tint-soft);
    border-radius: 14px;
    padding: 12px 14px 14px;
    margin: 0 0 14px;
  }
  .pane-e.mode-inline .tutorout.on {
    background: var(--card);
    border-radius: 14px;
    padding: 12px 14px;
    margin: 0 0 10px;
    box-shadow: 0 1px 2px rgba(0,0,0,.06), 0 4px 12px rgba(0,0,0,.05);
  }
  .pane-e.mode-inline .tutorout.on > .tsec:first-child { margin: 0; }
  .tutorout { display:none; font-size:13px; line-height:1.7; }
  .tutorout.on { display:block; }
  .tutorout .tsec { display:flex; align-items:baseline; gap:8px;
                    font-size:12.5px; font-weight:600; color:var(--fg2);
                    margin:18px 0 7px; }
  .tutorout .tsec:first-child { margin-top:0; }
  .tutorout .tcopy {
    margin-left: auto;
    font: 500 11px/1 var(--sans);
    color: var(--tint);
    background: transparent;
    border: 0; padding: 4px 8px; border-radius: 7px;
    cursor: pointer;
    transition: background .15s ease;
  }
  .tutorout .tcopy:hover { background: var(--fill); }
  .tutorout .tcopy.done { color: var(--cmt); }
  .tutorout .tfbtn {
    margin-left: auto;
    width: 22px; height: 22px; padding: 0;
    display: grid; place-items: center;
    border: 0; background: transparent; cursor: pointer;
    color: var(--fg4); opacity: .5;
    border-radius: 7px;
    transition: opacity .2s ease, background .15s ease;
  }
  .tutorout .tfbtn:hover { opacity: 1; background: var(--fill); }
  .tutorout .tchev {
    width: 7px; height: 7px;
    border-right: 1.6px solid currentColor;
    border-bottom: 1.6px solid currentColor;
    transform: rotate(-135deg) translate(-1px, -1px);
    transition: transform .28s var(--ease-move);
  }
  .tutorout.folded .tchev { transform: rotate(45deg) translate(-1px, -1px); }
  .tutorout .tfold { overflow: hidden; }
  .tutorout .tno { font-family:var(--mono); font-size:11px; font-weight:600;
                   color:var(--tint); letter-spacing:.02em; }
  .tutorout .tbody { color:var(--fg2); white-space:pre-wrap; }
  .tutorout .titem { padding:7px 0 9px; border-bottom:0.5px solid var(--sep); }
  .tutorout .titem:last-child { border-bottom:0; }
  .tutorout .titem::before { content:""; }
  .tutorout code { font-family:var(--mono); font-size:12.5px; color:var(--fg);
                   background:var(--fill); border-radius:9px;
                   padding:5px 9px; display:block; white-space:pre-wrap;
                   word-break:break-word; margin-bottom:5px; }
  .tutorout .titem span { display:block; color:var(--fg3); font-size:12.5px; line-height:1.6; }
  .tutorout .tparts { margin-top:7px; display:flex; flex-direction:column; gap:6px; }
  .tutorout .tpart { display:flex; gap:8px; align-items:baseline; }
  .tutorout code.tinl {
    display:inline-block; flex:none; max-width:58%; margin:0; padding:2px 7px;
    border-radius:8px; background:var(--tint-soft); color:var(--tint);
    font-size:11.5px; white-space:normal; word-break:break-word;
  }
  .tutorout .wstep { display:flex; gap:10px; padding:9px 0; border-bottom:0.5px solid var(--sep); }
  .tutorout .wstep:last-child { border-bottom:0; }
  .tutorout .wno { font-family:var(--mono); font-size:10.5px; font-weight:500; color:var(--fg3);
                   flex:none; width:18px; padding-top:4px; letter-spacing:.02em; }
  .tutorout .wcol { flex:1; min-width:0; }
  .tutorout code.wcode { display:block; margin:0 0 5px; padding:5px 9px; border-radius:9px;
                         background:var(--fill); font-size:12px; white-space:pre-wrap;
                         word-break:break-word; color:var(--fg); }
  .tutorout .wcol span { display:block; color:var(--fg3); font-size:12.5px; line-height:1.6; }
  .tutorout .qcode {
    font-family: var(--mono); font-size: 11.5px; line-height: 1.72;
    color: var(--fg); background: var(--fill);
    border-radius: 10px; padding: 9px 11px; margin: 4px 0 10px;
    tab-size: 4;
  }
  .qcode .cl { white-space: pre-wrap; overflow-wrap: anywhere; }
  .qcode .cl-cmt { color: var(--cmt); }
  .qcode .cl-det {
    color: var(--tint); opacity: .92;
    white-space: pre-wrap; overflow-wrap: anywhere;
  }
  .qcode .cl-fill {
    height: 1.72em; margin: 1px 0 2px;
    background: var(--fill-hit);
    border-left: 2px solid var(--tint);
    border-radius: 3px;
  }
  .tutorout .wchain { background:var(--tint-soft); border-radius:12px; padding:11px 13px;
                      color:var(--fg2); font-size:12.5px; line-height:1.7; }
  .tutorout .tuse { margin-top:8px; font-size:12.5px; color:var(--fg2); line-height:1.6; }
  .tutorout .tuse::before { content:"→ "; color:var(--tint); font-weight:600; }
  .tutorout .tnote { font-size:11px; color:var(--fg4); margin-top:14px; }

  .adv { position:absolute; left:0; right:0; top:46px; bottom:0;
         background:var(--bg); overflow-y:auto;
         transform:translateY(103%); transition:transform .34s cubic-bezier(.32,.72,0,1);
         border-top:0.5px solid var(--sep); }
  .adv.on { transform:translateY(0); }
  .adv-in { padding:14px 16px 20px; display:flex; flex-direction:column; gap:9px; }
  .adv-h { font-size:11.5px; font-weight:600; color:var(--fg4);
           text-transform:uppercase; letter-spacing:.04em; margin:10px 0 2px; }
  .adv-h:first-child { margin-top:0; }

  .field { display:flex; gap:8px; align-items:center; }
  .field input, .keybox input {
    flex:1; min-width:0; background:var(--fill); border:0;
    color:var(--fg); border-radius:11px; padding:9px 11px;
    font-size:12px; font-family:var(--mono);
  }
  .field input:focus, .keybox input:focus {
    outline:none; box-shadow:0 0 0 2px var(--tint);
  }
  .keybox { display:none; gap:8px; }
  .keybox.on { display:flex; }
  .row > input.num { flex:0 0 62px; text-align:center; background:var(--fill);
    color:var(--fg); border:0; border-radius:11px; padding:8px 4px;
    font-size:12px; font-family:var(--mono); }
  .row > input.num:focus { outline:none; box-shadow:0 0 0 2px var(--tint); }

  .toast { position:fixed; left:50%; bottom:28px; transform:translateX(-50%);
    background:rgba(28,28,30,.92); color:#fff; padding:10px 18px; border-radius:14px;
    font-size:12.5px; pointer-events:none; z-index:${Z + 10}; max-width:80vw;
    backdrop-filter: blur(12px); opacity:0; transition:opacity .18s; }
  .toast.show { opacity:1; }

  .grip { position:absolute; right:2px; bottom:2px; width:18px; height:18px;
          cursor:nwse-resize; opacity:0; border-radius:0 0 14px 0;
          transition: opacity .2s ease;
          background:linear-gradient(135deg, transparent 46%, var(--fg3) 46%,
                     var(--fg3) 58%, transparent 58%, transparent 64%,
                     var(--fg3) 64%, var(--fg3) 74%, transparent 74%); }
  .panel:hover .grip { opacity:.5; }
  .grip:hover { opacity:.9; }

  ::-webkit-scrollbar { width:8px; }
  ::-webkit-scrollbar-track { background:transparent; }
  ::-webkit-scrollbar-thumb { background:var(--fill2); border-radius:4px; }

  /* ---------- 无障碍降级 ---------- */
  @media (prefers-reduced-motion: reduce) {
    .panel { animation: none; }
    .aiout.flash { animation: none; }
    .hrow.sink { animation: none; }
    .pane-e, .pane-w { animation: none; }
    button.btn:active, .ico:active, .x:active { transform: none; }
    .adv { transition: transform .2s ease; }
  }
  @media (prefers-reduced-transparency: reduce) {
    .panel { background: var(--card); -webkit-backdrop-filter: none; backdrop-filter: none; }
  }
  @media (prefers-contrast: more) {
    .panel { border-color: var(--fg); }
    .pane { box-shadow: inset 0 0 0 1px var(--sep); }
    .status, .stats { color: var(--fg2); }
  }
  `;

  function ensureUI() {
    if (host) return;
    host = document.createElement('div');
    host.id = 'qs-host';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:' + Z + ';';
    const sr = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS_TEXT;
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <div class="panel" part="panel">
        <div class="hd">
          <span class="dot"></span>
          <b>题目抓取器</b>
          <span class="sp"></span>
          <button class="ico" data-act="adv" title="更多功能">☰</button>
          <button class="x" title="关闭">×</button>
        </div>

        <div class="ctl">
          <div class="status" data-el="hint">点「抓题 + 讲思路」开始，没识别过会自动识别</div>
          <div class="stats" data-el="stats"></div>
          <div class="row">
            <button class="btn compact" data-act="autoToggle" title="每翻一题自动抓取并给参考">自动抓取</button>
            <button class="btn compact tab on" data-act="grabSolve" data-mode="explain" style="flex:1.4" title="抓下这道题并按题型给出参考">抓题 + 求解</button>
            <button class="btn compact tab" data-act="walk" data-mode="walk" title="按执行顺序逐段分析这段程序">思路讲解</button>
          </div>
        </div>

        <div class="pane">
          <div class="out" data-el="out">
            <div class="pane-e" data-el="paneE">
              <div class="tutorout" data-el="tutorout"></div>
              <div class="qlist" data-el="qlist"></div>
              <div class="aiout" data-el="aiout"></div>
              <div class="history" data-el="hist"></div>
            </div>
            <div class="pane-w" data-el="paneW" hidden>
              <div class="tutorout" data-el="walkout"></div>
            </div>
          </div>
          <div class="fadeTop" data-el="fade"></div>
        </div>

        <div class="adv" data-el="adv">
          <div class="adv-in">
            <div class="adv-h">识别</div>
            <div class="row">
              <button class="btn sm" data-act="pick">手动选择题目块</button>
              <button class="btn sm" data-act="pickNext">指定「下一页」</button>
            </div>
            <div class="field">
              <input data-el="sel" placeholder="题目选择器（可手填）" spellcheck="false" />
              <button class="btn sm" data-act="apply" style="flex:0 0 62px">应用</button>
            </div>

            <div class="adv-h">只抓取 / 导出</div>
            <div class="row">
              <button class="btn sm" data-act="grab">抓当前页</button>
              <button class="btn sm" data-act="grabAll">抓取并翻页</button>
            </div>
            <div class="row">
              <input class="num" data-el="maxn" type="number" min="1" max="500" value="30" title="最多抓多少题" />
              <button class="btn sm" data-act="byParam">按题号抓取</button>
            </div>
            <div class="row">
              <button class="btn sm" data-act="json">导出 JSON</button>
              <button class="btn sm" data-act="md">导出 Markdown</button>
            </div>
            <div class="row">
              <button class="btn sm" data-act="copy">复制全部</button>
              <button class="btn sm" data-act="clear">清空</button>
            </div>

            <div class="adv-h">DeepSeek</div>
            <div class="row"><button class="btn sm" data-act="aikey">设置 / 修改 API Key</button></div>
            <div class="keybox" data-el="keybox">
              <input type="password" data-el="key" placeholder="sk-…（只存本机）" spellcheck="false" autocomplete="off" />
              <button class="btn sm" data-act="savekey" style="flex:0 0 58px">保存</button>
            </div>

            <div class="adv-h">题目语言</div>
            <div class="row">
              <button class="btn sm" data-act="lang" data-lang="c">C</button>
              <button class="btn sm" data-act="lang" data-lang="cpp">C++</button>
              <button class="btn sm" data-act="lang" data-lang="py">Python</button>
            </div>

            <div class="adv-h">列表样式</div>
            <div class="row">
              <button class="btn sm" data-act="layout-inline">顺序列表</button>
              <button class="btn sm" data-act="layout-top">置顶卡片</button>
            </div>

            <div class="adv-h">其他</div>
            <div class="row">
              <button class="btn sm" data-act="diag">复制诊断信息</button>
              <button class="btn sm danger" data-act="reset">重置历史</button>
            </div>
          </div>
        </div>

        <div class="grip" data-el="grip" title="拖动调整大小"></div>
        <div class="toast" data-el="toast"></div>
      </div>
    `;
    sr.appendChild(style);
    sr.appendChild(wrap);
    document.documentElement.appendChild(host);

    root = sr;
    ui = {
      panel: root.querySelector('.panel'),
      sel: root.querySelector('[data-el="sel"]'),
      hint: root.querySelector('[data-el="hint"]'),
      stats: root.querySelector('[data-el="stats"]'),
      adv: root.querySelector('[data-el="adv"]'),
      out: root.querySelector('[data-el="out"]'),
      fade: root.querySelector('[data-el="fade"]'),
      paneE: root.querySelector('[data-el="paneE"]'),
      paneW: root.querySelector('[data-el="paneW"]'),
      walkout: root.querySelector('[data-el="walkout"]'),
      grip: root.querySelector('[data-el="grip"]'),
      keybox: root.querySelector('[data-el="keybox"]'),
      key: root.querySelector('[data-el="key"]'),
      aiout: root.querySelector('[data-el="aiout"]'),
      hist: root.querySelector('[data-el="hist"]'),

      qlist: root.querySelector('[data-el="qlist"]'),
      tutorout: root.querySelector('[data-el="tutorout"]'),
      toast: root.querySelector('[data-el="toast"]')
    };

    if (ui.out && ui.fade) {
      ui.out.addEventListener('scroll', () => {
        ui.fade.classList.toggle('on', ui.out.scrollTop > 4);
        if (state.layout === 'inline' && !state.depthRaf) {
          state.depthRaf = requestAnimationFrame(() => {
            state.depthRaf = 0;
            applyDepth();
          });
        }
      }, { passive: true });
    }

    applyGeom();
    initDragResize();

    // 有的单页应用会整块重置 DOM，把面板节点一起带走 —— 发现被摘掉就挂回去
    if (!ensureUI.guard) {
      ensureUI.guard = setInterval(() => {
        try {
          if (host && !host.isConnected && state.panelOpen) {
            document.documentElement.appendChild(host);
          }
        } catch (e) { /* ignore */ }
      }, 1000);
    }

    root.querySelector('.x').addEventListener('click', () => closePanel());
    root.addEventListener('click', onPanelClick);
    ui.sel.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); applySelector(ui.sel.value.trim()); }
    });
  }

  function onPanelClick(e) {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'auto') doAuto();
    else if (act === 'pick') doPick('item');
    else if (act === 'pickNext') doPick('next');
    else if (act === 'apply') applySelector(ui.sel.value.trim());
    else if (act === 'grab') doGrab();
    else if (act === 'grabAll') doGrabAll();
    else if (act === 'byParam') grabByParam();
    else if (act === 'json') exportJSON();
    else if (act === 'md') exportMD();
    else if (act === 'copy') copyAll();
    else if (act === 'clear') doClear();
    else if (act === 'diag') copyText(buildDiagnostic(), '诊断信息已复制，直接粘贴到对话里');
    else if (act === 'reset') doReset();
    else if (act === 'lang') setLang(btn.dataset.lang);
    else if (act === 'layout-inline') setLayout('inline');
    else if (act === 'layout-top') setLayout('top');
    else if (act === 'grabSolve') onMode('explain');
    else if (act === 'walk') onMode('walk');
    else if (act === 'skeleton') skeleton();
    else if (act === 'ai') askAI(null);

    else if (act === 'autoToggle') toggleAuto();

    else if (act === 'adv') toggleAdv();
    else if (act === 'aikey') toggleKeyBox();
    else if (act === 'savekey') saveKey();
  }

  let toastTimer = 0;
  function toast(msg) {
    if (!ui.toast) return;
    ui.toast.textContent = msg;
    ui.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ui.toast.classList.remove('show'), 2600);
  }

  function setBusy(b) {
    if (!root) return;
    root.querySelectorAll('button[data-act]').forEach((x) => {
      if (['json', 'md', 'copy', 'clear', 'autoToggle', 'adv'].includes(x.dataset.act)) return;
      x.disabled = b;
    });
  }

  function render() {
    if (!ui.stats) return;
    if (root) {
      const mb = root.querySelector('button[data-mode="explain"]');
      if (mb) mb.textContent = '抓题 + 求解';   // 文案固定，具体做法由题型决定
    }
    ui.stats.textContent = '';
    const qn = state.itemSelector ? pageQuestionNo() : null;
    if (qn) {
      const s0 = document.createElement('span');
      s0.textContent = '第 ' + String(qn).padStart(2, '0') + ' 题';
      s0.style.color = 'var(--tint)';
      s0.style.fontWeight = '600';
      ui.stats.appendChild(s0);
    }

    if (state.autoSolve) {
      const s3 = document.createElement('span');
      s3.textContent = '● 自动';
      s3.style.color = '#ff8a80';
      ui.stats.appendChild(s3);
    }
  }

  function setHint(text, kind) {
    if (!ui.hint) return;
    ui.hint.textContent = text;
    ui.hint.className = 'hint' + (kind ? ' ' + kind : '');
  }

  function applySelector(sel) {
    if (!sel) return toast('选择器为空');
    let nodes;
    try { nodes = $$(sel); } catch (e) { return toast('选择器语法错误'); }
    state.itemSelector = sel;
    saveSettings();
    if (ui.sel) ui.sel.value = sel;
    if (!nodes.length) {
      setHint('选择器有效但当前页匹配 0 个元素', 'warn');
    } else {
      const sample = nodes.slice(0, 5).map((n) => (n.innerText || '').trim().length);
      const avg = Math.round(sample.reduce((a, b) => a + b, 0) / sample.length);
      // 选窄了（只圈到题干）时给个明显提示：容器里看不到 A/B/C/D，但页面上有
      const gotOpt = nodes.slice(0, 3).some((n) =>
        /[A-H]\s*[.、)）．]\s*\S/.test((n.innerText || '').slice(0, 3000)) ||
        !!n.querySelector('[class*="option"],[class*="opt-"],[class*="choice"]'));
      const pageOpt = /[A-H]\s*[.、)）．]\s*\S/.test((document.body.innerText || '').slice(0, 20000));
      if (!gotOpt && pageOpt) {
        setHint('匹配到 ' + nodes.length + ' 个元素，但里面没有选项 → 选窄了，往上再选一层', 'warn');
      } else if (nodes.length === 1 && pageParamInfo()) {
        setHint('本页只有 1 题（正常），用下面的「按题号抓取」跑完整套', 'ok');
      } else {
        setHint('匹配到 ' + nodes.length + ' 个元素，平均 ' + avg + ' 字', 'ok');
      }
    }
    render();
    return nodes.length;
  }

  function doAuto() {
    const best = autoDetect();
    if (!best) return toast('没自动识别出来，请用「手动选择」点一下题目卡片');
    const n = applySelector(best.sel);
    if (n <= 1 && pageParamInfo()) toast('这页只显示 1 题，已选中题目容器 → 用「按题号抓取」');
    else toast('识别到 ' + n + ' 个题目块');
  }

  function doPick(kind) {
    closePanelTemporarily();
    pickElement((el) => {
      reopenPanel();
      if (!el) return toast('已取消');
      if (kind === 'item') {
        const sel = groupSelector(el);
        const n = applySelector(sel);
        toast(n > 1 ? '已选中 ' + n + ' 个题目块' : '只匹配到 1 个元素（若每页只有一题属正常）');
      } else {
        const sel = uniquePath(el);
        state.nextSelector = sel;
        saveSettings();
        toast('已记住「下一页」按钮');
      }
    });
  }

  function closePanelTemporarily() {
    if (ui.panel) ui.panel.style.display = 'none';
  }

  function doGrab() {
    if (!state.itemSelector) return toast('先「自动识别」或「手动选择」题目块');
    setBusy(true);
    try {
      const found = scrape(state.itemSelector);
      if (!found.length) { toast('这个选择器在这页上没抓到内容'); return; }
      mergeItems(found);
      state.pages = 1;
      render();
      toast('本页抓到 ' + found.length + ' 题');
    } finally {
      setBusy(false);
    }
  }

  function doGrabAll() {
    runPaging(false);
  }

  let resetArmed = false;
  let resetTimer = 0;

  async function doReset() {
    const btn = root && root.querySelector('button[data-act="reset"]');

    if (!resetArmed) {
      resetArmed = true;
      if (btn) {
        btn.textContent = '再点一次确认';
        btn.classList.add('confirm');
      }
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        resetArmed = false;
        if (btn) {
          btn.textContent = '重置历史';
          btn.classList.remove('confirm');
        }
      }, 3000);
      return;
    }

    resetArmed = false;
    clearTimeout(resetTimer);
    if (btn) {
      btn.textContent = '重置历史';
      btn.classList.remove('confirm');
    }

    state.history = [];
    state.items = [];
    state.pages = 0;
    state.currentKey = '';
    state.lastCentered = '';
    clearPending();
    try {
      await chrome.storage.local.remove([
        'qs_history', AI_CACHE, TUTOR_CACHE, WALK_CACHE, SKEL_CACHE
      ]);
    } catch (e) {}

    if (ui.hist) { ui.hist.textContent = ''; ui.hist.classList.remove('on'); }
    if (ui.qlist) { ui.qlist.textContent = ''; rowEls.clear(); }
    ['aiout', 'tutorout', 'walkout'].forEach((k) => {
      if (ui[k]) { ui[k].textContent = ''; ui[k].classList.remove('on'); }
    });
    render();
    toast('已重置：历史、答案缓存、抓取列表都清空了');
  }

  function doClear() {
    state.items = [];
    state.pages = 0;
    state.history = [];
    saveHistory();
    clearPending();
    if (ui.hist) { ui.hist.textContent = ''; ui.hist.classList.remove('on'); }
    render();
    toast('已清空（含历史）');
  }

  /* document_start 阶段 documentElement 可能还没建好，等它出现就贴面板 */
  function openAsSoonAsPossible(tries) {
    const n = tries || 0;
    if (document.documentElement) { openPanel(); return; }
    if (n < 50) setTimeout(() => openAsSoonAsPossible(n + 1), 10);
  }

  function openPanel() {
    ensureUI();
    try { sessionStorage.setItem('__qs_open__', String(Date.now())); } catch (e) {}
    ui.panel.style.display = 'flex';
    state.panelOpen = true;
    if (state.itemSelector && ui.sel) ui.sel.value = state.itemSelector;
    if (state.itemSelector) {
      const n = $$(state.itemSelector).length;
      setHint(n ? '匹配到 ' + n + ' 个元素（已保存的选择器）' : '已保存的选择器在当前页匹配 0 个元素', n ? 'ok' : 'warn');
    }
    applyLayout();
    applyLang();
    setTab(state.tab || 'explain');
    renderHistory('');
    render();
    renderAutoBtn();
    if (state.autoSolve) setTimeout(() => autoStep(), 300);
    return true;
  }

  function closePanel() {
    if (ui.panel) ui.panel.style.display = 'none';
    state.panelOpen = false;
    try { sessionStorage.removeItem('__qs_open__'); } catch (e) {}
  }

  function reopenPanel() {
    ensureUI();
    ui.panel.style.display = 'flex';
    state.panelOpen = true;
  }

  /* ---------------------------------------------------------
   * 11. 启动
   * ------------------------------------------------------- */
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return;
    if (msg.type === 'qs-ping') { sendResponse({ ok: true }); return true; }
    if (msg.type === 'qs-open') { openPanel(); sendResponse({ ok: true }); return true; }
    if (msg.type === 'qs-close') { closePanel(); sendResponse({ ok: true }); return true; }
  });

  (async function boot() {
    await loadSettings();
    state.autoSolve = await readAuto();
    const pending = loadPending();
    if (pending) {
      // 整页跳转后自动续抓
      state.itemSelector = pending.itemSelector;
      state.nextSelector = pending.nextSelector || '';
      state.maxPages = pending.maxPages || 30;
      state.items = Array.isArray(pending.items) ? pending.items : [];
      state.pages = pending.pages || 0;
      openPanel();
      toast('正在继续抓取第 ' + (state.pages + 1) + ' 页…');
      setTimeout(() => runPaging(true), 900);
      return;
    }

    if (state.autoSolve) {
      // 上一页开着自动模式（多半是刚点了"下一题"），这一页直接开跑
      setTimeout(() => { if (state.panelOpen) autoStep(); }, 0);
    }

    state.geom = await readGeom();
    state.history = await readHistory();
    state.layout = await readLayout();
    try {
      const g = await chrome.storage.local.get('qs_lang');
      state.lang = ['c', 'cpp', 'py'].includes(g && g.qs_lang) ? g.qs_lang : 'c';
    } catch (e) { state.lang = 'c'; }
    try {
      const jn = Number(sessionStorage.getItem('__qs_jump__') || 0);
      if (jn) { state.jumpPending = jn; sessionStorage.removeItem('__qs_jump__'); }
    } catch (e) {}

    // 上一页面板是开着的（多半是点了"下一题"整页跳转）：立刻贴回来，不等 DOM 就绪
    let openedAt = 0;
    try { openedAt = Number(sessionStorage.getItem('__qs_open__') || 0); } catch (e) {}
    if (openedAt && Date.now() - openedAt < 30 * 60 * 1000) {
      openAsSoonAsPossible();
    }

    // 从历史跳过来的：等面板和题目都就位，直接出这一题的答案
    if (state.jumpPending) {
      setTimeout(() => resumeJump(), 0);
    }
  })();

  // 快捷键：Alt+Shift+Q 开关面板
  document.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && (e.key === 'Q' || e.key === 'q')) {
      e.preventDefault();
      state.panelOpen ? closePanel() : openPanel();
    }
  }, true);

  /* 调试入口：F12 控制台里 __QS_DEBUG__ 可以看中间结果、手工试选择器 */
  window.__QS_DEBUG__ = {
    state, parseItem, scrape, autoDetect, groupSelector, uniquePath,
    toMarkdown, runPaging, grabByParam, openPanel, applySelector, buildDiagnostic, grabAndSolve,
    buildMessages, parseAI, currentQuestion, askAI, tutor, parseTutor, buildTutorMessages, hasCodeEditor, detectKind, parseTodoBlocks, parseSentenceBlocks, walkthrough, parseWalkSteps, buildWalkMessages, skeleton, buildSkeletonMessages
  };
})();
