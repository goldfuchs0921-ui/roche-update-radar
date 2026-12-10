/* Roche 更新雷达 v1.1.1 — GoldFuchs & Claude
 * 每次打开时读取 Roche 网站的前端文件，提取可读文字，和上一版对比并记录。
 * 不会自动调用 AI；只有在记录页点「让 AI 解读」时才调用一次。
 * 网站地址变了只改 SITE 这一行。 */
(function () {
  "use strict";
  var VER = "1.1.1";
  // 自定义 API 不返回 token 数时：true = 当作空回（不保存、不计费）；false = 按字数估算并标注「估算」
  var DROP_IF_NO_USAGE = true;
  var SITE = "https://melodic-alpaca-208571.netlify.app/";
  var DB_NAME = "roche-plugin-update-radar";
  var MAX_FILES = 250, MAX_ITEMS = 30000, MAX_RECORDS = 60, SHOW = 60, AI_CHARS = 80000;
  var CAT = { text: "界面文字", api: "权限与接口", css: "CSS 变量" };
  var PROV = {
    openai: { n: "OpenAI", s: "CHAT/COMPLETIONS", ep: "https://api.openai.com/v1" },
    claude: { n: "Claude", s: "MESSAGES", ep: "https://api.anthropic.com/v1" },
    gemini: { n: "Gemini", s: "GENERATE CONTENT", ep: "https://generativelanguage.googleapis.com/v1beta" }
  };
  var DEF = { useRoche: true, provider: "openai", model: "", endpoint: "", keys: "", temperature: 0.8, stream: true, keepLatest: true, price: { mode: "call", cur: "¥", call: "", pin: "", pout: "" } };

  var SYS = [
    "你在帮一位 Roche（一个 AI 角色聊天网页应用）的玩家理解网站更新。玩家不是开发者。",
    "下面是插件从网站前端代码里提取出的可读文字，在两个版本之间的增减记录：+ 是新增，- 是删除，括号里是这条文字在代码中相邻的其他文字，用来帮助判断它在哪个功能里。",
    "",
    "请用简体中文，按下面三个标题输出，标题原样保留：",
    "【可以直接确认的变化】只写记录里能直接看到的事实，例如“新增了「xxx」这段界面文字”。不要推断用途。",
    "【推测：可能是什么功能】根据文字内容和相邻文字，推测这些变化属于哪个功能、可能做了什么。每一条都要用“可能”“看起来像”这类措辞，并说明依据。",
    "【推测：对玩家可能的影响】玩家可能会注意到什么、需要留意什么。同样必须是推测语气。",
    "",
    "规则：",
    "- 不要编造记录里没有的内容；看不出来就直说看不出来。",
    "- 文字被删除不一定代表功能被删除，可能只是改了说法或挪了位置；新增和删除的内容相近时，优先理解为改写。",
    "- 大量相似的条目合并概括，不要逐条复述。",
    "- 不使用表格，不使用 Markdown 的粗体或井号标题。"
  ].join("\n");

  // ---------- 小工具 ----------
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function shortTime(t) { var d = new Date(t); return (d.getMonth() + 1) + "/" + d.getDate() + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()); }
  function fullTime(t) { try { return new Date(t).toLocaleString("zh-CN"); } catch (e) { return new Date(t).toISOString(); } }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function cut(s, n) { s = String(s); return s.length > n ? s.slice(0, n) + "…" : s; }
  function lastSeg(s) { return String(s).split("?")[0].split("#")[0].split("/").pop(); }
  function baseName(u) { var n = lastSeg(u); try { n = decodeURIComponent(n); } catch (e) {} return n || "index.html"; }
  var HASHED = /[-.](?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{6,}(?=\.(?:m?js|css)$)/;
  function isHashed(u) { return HASHED.test(lastSeg(u)); }
  function normName(n) { return n.replace(HASHED, ""); }
  function fmtSize(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB"; }
  function errMsg(t) { try { var j = JSON.parse(t); return (j.error && (j.error.message || j.error)) || j.message || t; } catch (e) { return t; } }

  // ---------- 插件自己的数据库（只操作这个库） ----------
  var dbP = null;
  function idb() {
    if (dbP) return dbP;
    dbP = new Promise(function (res, rej) {
      var r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = function () { r.result.createObjectStore("kv"); };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { dbP = null; rej(r.error || new Error("数据库打不开")); };
    });
    return dbP;
  }
  function tx(mode, fn) {
    return idb().then(function (d) {
      return new Promise(function (res, rej) {
        var t = d.transaction("kv", mode), req = fn(t.objectStore("kv"));
        t.oncomplete = function () { res(req ? req.result : undefined); };
        t.onerror = t.onabort = function () { rej(t.error || new Error("数据库读写失败")); };
      });
    });
  }
  var DB = {
    get: function (k) { return tx("readonly", function (s) { return s.get(k); }); },
    set: function (k, v) { return tx("readwrite", function (s) { return s.put(v, k); }); },
    del: function (k) { return tx("readwrite", function (s) { return s.delete(k); }); },
    clear: function () { return tx("readwrite", function (s) { return s.clear(); }); }
  };

  async function sha(text) {
    try {
      var buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      return Array.from(new Uint8Array(buf)).slice(0, 8).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    } catch (e) {
      var h = 2166136261;
      for (var i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
      return "f" + (h >>> 0).toString(16);
    }
  }

  // ---------- 提取可读文字 ----------
  var CJK = /[\u3400-\u9fff]/;
  var EN_OK = /^[A-Za-z0-9 ,.'’!?:;()&\/+%\-]+$/;
  var API_RE = /^(?:roche\.[A-Za-z_][\w.]*|[a-z]+:(?:read|write|chat|image|tts|manage|list|send))$/;
  var STR_RE = /"((?:[^"\\\n]|\\.){2,400})"|'((?:[^'\\\n]|\\.){2,400})'|`((?:[^`\\]|\\[\s\S]){2,1200})`/g;

  function unescapeJS(s) {
    return s.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})|\\(.)/g, function (m, a, b, c, d) {
      if (a || b || c) { try { return String.fromCodePoint(parseInt(a || b || c, 16)); } catch (e) { return ""; } }
      return d === "n" || d === "r" || d === "t" ? " " : d;
    });
  }
  function classify(s) {
    s = String(s).replace(/<[^>]{1,200}>/g, " ").replace(/\s+/g, " ").trim();
    if (s.length < 2) return null;
    if (CJK.test(s)) return { c: "text", t: cut(s, 300) };
    if (API_RE.test(s)) return { c: "api", t: s };
    if (s.length >= 6 && s.length <= 140 && EN_OK.test(s)) {
      var words = s.split(" ").filter(function (w) { return /[A-Za-z]{2,}/.test(w); });
      if (words.length < 2) return null;
      if (s === s.toLowerCase() && /[-:\/]/.test(s)) return null; // 多半是样式类名或路径
      return { c: "text", t: s };
    }
    return null;
  }
  function flat(s) { return s.replace(/\s+/g, " "); }
  function extractJS(src, out) {
    var m, n = 0;
    STR_RE.lastIndex = 0;
    while ((m = STR_RE.exec(src)) && out.length < MAX_ITEMS) {
      if (++n > 500000) break;
      var raw = m[1] != null ? m[1] : m[2] != null ? m[2] : m[3];
      if (!/[\u3400-\u9fff]|[A-Za-z]{2}|\\u/.test(raw)) continue;
      if (m[3] != null) raw = raw.replace(/\$\{[^}]{0,200}\}/g, "{…}");
      var it = classify(unescapeJS(raw));
      if (!it) continue;
      it.code = flat(src.slice(Math.max(0, m.index - 40), m.index) + "【" + cut(m[0], 80) + "】" + src.slice(STR_RE.lastIndex, STR_RE.lastIndex + 40));
      out.push(it);
    }
  }
  function extractCSS(src, out) {
    var re = /(--[A-Za-z0-9_-]{2,60})\s*:/g, m, seen = {};
    while ((m = re.exec(src)) && out.length < MAX_ITEMS) {
      if (seen[m[1]]) continue;
      seen[m[1]] = 1;
      out.push({ c: "css", t: m[1], code: flat(src.slice(Math.max(0, m.index - 40), m.index + 70)) });
    }
  }
  function extractHTML(doc, out) {
    var bits = [doc.title];
    var md = doc.querySelector('meta[name="description"]');
    if (md) bits.push(md.getAttribute("content"));
    doc.querySelectorAll("script:not([src])").forEach(function (s) { extractJS(s.textContent || "", out); });
    doc.querySelectorAll("script,style,noscript,template").forEach(function (s) { s.remove(); });
    if (doc.body) (doc.body.textContent || "").split(/\n+/).forEach(function (l) { bits.push(l); });
    bits.forEach(function (b) { var it = b && classify(b); if (it) { it.code = ""; out.push(it); } });
  }
  // 去重，并给每条记下同类里前后相邻的文字（方便看出它属于哪个功能）
  function finish(items) {
    var seen = new Set(), out = [];
    items.forEach(function (x) { var k = x.c + "|" + x.t; if (!seen.has(k)) { seen.add(k); out.push(x); } });
    ["text", "api", "css"].forEach(function (c) {
      var g = out.filter(function (x) { return x.c === c; });
      for (var i = 0; i < g.length; i++) {
        if (i > 0) g[i].p = cut(g[i - 1].t, 24);
        if (i < g.length - 1) g[i].n = cut(g[i + 1].t, 24);
      }
    });
    return out;
  }

  // ---------- 找文件 ----------
  function siteOrigin() { return new URL(SITE).origin; }
  function htmlRefs(doc) {
    var out = [];
    doc.querySelectorAll('script[src],link[rel="modulepreload"][href],link[rel="stylesheet"][href],link[rel="preload"][href]').forEach(function (el) {
      var v = el.getAttribute("src") || el.getAttribute("href");
      try { var u = new URL(v, SITE); if (u.origin === siteOrigin() && /\.(m?js|css)$/i.test(u.pathname)) out.push(u.origin + u.pathname); } catch (e) {}
    });
    return out;
  }
  var REF_RE = /["'`]((?:\.{1,2}\/|\/)?[\w\-.\/]{0,120}?[\w\-]+\.(?:m?js|css))["'`]/g;
  function findRefs(src, fileUrl) {
    var out = [], m, n = 0;
    REF_RE.lastIndex = 0;
    while ((m = REF_RE.exec(src)) && ++n < 4000) {
      var p = m[1], u;
      try { u = new URL(p, /^\.\.?\//.test(p) ? fileUrl : SITE); } catch (e) { continue; }
      if (u.origin !== siteOrigin()) continue;
      if (!/\/assets\//.test(u.pathname) && !isHashed(u.pathname)) continue;
      out.push(u.origin + u.pathname);
    }
    return out;
  }

  // ---------- Build 时间 ----------
  var B_LIT = /build[:：]?\s*["'`]?\s*(\d{4}[\/-]\d{1,2}[\/-]\d{1,2}[ T]\d{1,2}:\d{2}(?::\d{2})?)/i;
  var ISO = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2})?/g;
  var MS = /\b1[78]\d{11}\b/g;
  var SEC = /\b1[78]\d{8}\b/g;
  var KEYV = /(?:build[_-]?(?:time|date|at|stamp|ts)|built[_-]?at|__build[_a-z]*__|version[_-]?time)["']?\s*[:=]\s*["'`]?([^"'`,;}\s][^"'`,;}]{4,40})/gi;
  function okTs(t) { return t > Date.UTC(2024, 0, 1) && t < Date.now() + 86400000; }
  function tsIn(s, withSec) {
    var best = 0, m, c = 0, t;
    ISO.lastIndex = 0;
    while ((m = ISO.exec(s)) && ++c < 3000) { t = Date.parse(m[0].replace(" ", "T")); if (okTs(t) && t > best) best = t; }
    MS.lastIndex = 0; c = 0;
    while ((m = MS.exec(s)) && ++c < 3000) { t = +m[0]; if (okTs(t) && t > best) best = t; }
    if (withSec) {
      SEC.lastIndex = 0; c = 0;
      while ((m = SEC.exec(s)) && ++c < 3000) { t = +m[0] * 1000; if (okTs(t) && t > best) best = t; }
    }
    return best;
  }
  function findBuild(src) {
    var m = src.match(B_LIT), k = 0;
    if (m) return { v: m[1].replace(/-/g, "/").replace("T", " "), rank: 3 };
    KEYV.lastIndex = 0;
    while ((m = KEYV.exec(src)) && ++k < 80) {
      var t0 = tsIn(m[1], true);
      if (t0) return { v: fullTime(t0), ts: t0, rank: 3 };
    }
    var re = /build/gi;
    k = 0;
    while ((m = re.exec(src)) && ++k < 200) {
      var t = tsIn(src.slice(Math.max(0, m.index - 300), m.index + 300), true);
      if (t) return { v: fullTime(t), ts: t, rank: 2 };
    }
    var g = tsIn(src, false);
    return g ? { v: fullTime(g), ts: g, rank: 1 } : null;
  }
  // 诊断用：把代码里「Build」出现的位置（附近带日期或长数字的）列出来
  function diagScan(src, name, out) {
    var re = /build/gi, m, k = 0, shown = 0;
    while ((m = re.exec(src)) && ++k < 400 && out.length < 80) {
      var w = src.slice(Math.max(0, m.index - 70), m.index + 90).replace(/\s+/g, " ");
      if (/\d{8,}|\d{4}[\/-]\d{1,2}[\/-]\d{1,2}|build\s*[:：]/i.test(w) && ++shown <= 6) out.push(name + "：" + w);
    }
    var t = tsIn(src, false);
    if (t && out.length < 90) out.push(name + "：（全文里最新的时间）" + fullTime(t));
  }

  // ---------- 采集 ----------
  async function getText(url, sig) {
    var ctl = new AbortController(), to = setTimeout(function () { ctl.abort(); }, 25000);
    var onAbort = function () { ctl.abort(); };
    if (sig) sig.addEventListener("abort", onAbort);
    try {
      var r = await fetch(url + (url.indexOf("?") < 0 ? "?" : "&") + "_radar=" + Date.now(), { cache: "no-store", signal: ctl.signal });
      var text = await r.text();
      return { ok: r.ok, status: r.status, type: r.headers.get("content-type") || "", lm: r.headers.get("last-modified"), etag: r.headers.get("etag"), date: r.headers.get("date"), text: text };
    } finally { clearTimeout(to); if (sig) sig.removeEventListener("abort", onAbort); }
  }

  async function collect(base, prog, sig, opts) {
    opts = opts || {};
    if (opts.diag) base = null;
    var snap = { at: Date.now(), files: {}, fails: [], reused: 0 };
    var idx = await getText(SITE, sig);
    if (!idx.ok) throw new Error("读取网站首页失败（" + idx.status + "）");
    var doc = new DOMParser().parseFromString(idx.text, "text/html");
    var queue = htmlRefs(doc), seen = new Set(queue), items = [];
    extractHTML(doc, items);
    var ih = await sha(idx.text);
    snap.ver = ih.slice(0, 6);
    snap.files[SITE] = { name: "index.html", hash: ih, size: idx.text.length, refs: queue.slice(), items: finish(items), build: findBuild(idx.text) };
    if (opts.diag) {
      opts.diag.push("首页响应头：last-modified=" + (idx.lm || "无") + "；etag=" + (idx.etag || "无") + "；date=" + (idx.date || "无"));
      diagScan(idx.text, "index.html", opts.diag);
    }
    var i = 0, active = 0, done = 0;
    function push(u) { if (!seen.has(u) && seen.size < MAX_FILES) { seen.add(u); queue.push(u); } }
    async function handle(u) {
      var old = base && base.files && base.files[u];
      if (old && isHashed(u)) { snap.files[u] = old; snap.reused++; (old.refs || []).forEach(push); return; }
      var r = await getText(u, sig);
      // 404 或返回网页：说明代码里的这个路径不是真实文件，忽略
      if (r.status === 404 || /text\/html/i.test(r.type)) return;
      if (!r.ok) { snap.fails.push(baseName(u) + "（" + r.status + "）"); return; }
      var css = /\.css$/i.test(u), its = [];
      if (css) extractCSS(r.text, its); else extractJS(r.text, its);
      var refs = css ? [] : findRefs(r.text, u);
      snap.files[u] = { name: baseName(u), hash: await sha(r.text), size: r.text.length, refs: refs, items: finish(its), build: css ? null : findBuild(r.text) };
      if (opts.diag && !css) diagScan(r.text, baseName(u), opts.diag);
      refs.forEach(push);
      await sleep(0);
    }
    async function worker() {
      for (;;) {
        if (sig && sig.aborted) return;
        if (i < queue.length) {
          var u = queue[i++];
          active++;
          try { await handle(u); } catch (e) { if (!(sig && sig.aborted)) snap.fails.push(baseName(u)); }
          active--; done++;
          prog(done, queue.length);
        } else if (!active) return;
        else await sleep(40);
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (sig && sig.aborted) throw new Error("已取消");
    var best = null;
    Object.keys(snap.files).forEach(function (k) {
      var b = snap.files[k].build;
      if (!b) return;
      if (!best || b.rank > best.rank || (b.rank === 1 && best.rank === 1 && b.ts > best.ts)) best = b;
    });
    // 代码里没找到，再试几个常见的版本信息文件
    if (!best) {
      var extras = ["version.json", "build.json", "build-info.json", "buildinfo.json", "version.txt", "build.txt"];
      for (var ei = 0; ei < extras.length && !best; ei++) {
        try {
          var er = await getText(new URL(extras[ei], SITE).href, sig);
          if (er.ok && !/text\/html/i.test(er.type)) {
            var eb = findBuild(er.text) || (function () { var tt = tsIn(er.text, true); return tt ? { v: fullTime(tt), ts: tt, rank: 2 } : null; })();
            if (eb) best = eb;
            if (opts.diag) opts.diag.push(extras[ei] + "：" + cut(flat(er.text), 160));
          }
        } catch (e) {}
      }
    }
    if (!best && idx.lm) { var t = Date.parse(idx.lm); if (t) best = { v: fullTime(t), ts: t, rank: 0 }; }
    snap.build = best ? best.v : "";
    snap.buildRank = best ? best.rank : -1;
    if (opts.diag) opts.diag.push("共读取 " + Object.keys(snap.files).length + " 个文件" + (snap.fails.length ? "，其中 " + snap.fails.length + " 个没读到" : ""));
    return snap;
  }

  // ---------- 对比 ----------
  function itemMap(snap) {
    var m = new Map();
    Object.keys(snap.files).sort().forEach(function (u) {
      var f = snap.files[u];
      (f.items || []).forEach(function (x) {
        var k = x.c + "|" + x.t;
        if (!m.has(k)) m.set(k, { c: x.c, t: x.t, p: x.p, n: x.n, code: x.code, f: f.name });
      });
    });
    return m;
  }
  function fileMap(snap) {
    var m = {};
    Object.keys(snap.files).sort().forEach(function (u) {
      var f = snap.files[u], k = normName(f.name), j = 2;
      while (m[k]) k = normName(f.name) + " #" + j++;
      m[k] = f;
    });
    return m;
  }
  function compare(base, snap) {
    var a = itemMap(base), b = itemMap(snap), added = [], removed = [];
    b.forEach(function (v, k) { if (!a.has(k)) added.push(v); });
    a.forEach(function (v, k) { if (!b.has(k)) removed.push(v); });
    var fa = fileMap(base), fb = fileMap(snap), files = { added: [], removed: [], changed: [] };
    Object.keys(fb).forEach(function (k) { if (!fa[k]) files.added.push(fb[k].name); else if (fa[k].hash !== fb[k].hash) files.changed.push(fb[k].name); });
    Object.keys(fa).forEach(function (k) { if (!fb[k]) files.removed.push(fa[k].name); });
    var fileMoved = files.added.length || files.removed.length || files.changed.length;
    var kind, upgrade = false;
    if (added.length || removed.length) kind = "change";
    else if (fileMoved) kind = "repack";
    else if (base.build !== snap.build) { if (!base.build) { kind = "same"; upgrade = true; } else kind = "repack"; }
    else { kind = "same"; if (!base.ver && snap.ver) upgrade = true; }
    return { kind: kind, added: added, removed: removed, files: files, total: b.size, upgrade: upgrade };
  }

  // ---------- 状态 ----------
  var S = null;
  function toast(m) { try { S.roche.ui.toast(m); } catch (e) { console.log(m); } }
  async function confirmBox(t, m) { try { return !!(await S.roche.ui.confirm({ title: t, message: m })); } catch (e) { return window.confirm(m); } }
  function mergeSet(saved) {
    var s = Object.assign({}, DEF, saved || {});
    s.price = Object.assign({}, DEF.price, (saved && saved.price) || {});
    return s;
  }
  function saveSet() {
    clearTimeout(S.saveT);
    var r = S.roche, v = Object.assign({}, S.set);
    S.saveT = setTimeout(function () { try { r.storage.set("settings", v); } catch (e) {} }, 300);
  }
  function num(x) { return parseFloat(String(x == null ? "" : x).replace(/,/g, "")) || 0; }
  function priceNow() {
    var p = S.set.price || {};
    return { mode: p.mode === "token" ? "token" : "call", cur: String(p.cur || "").trim() || "¥", call: num(p.call), pin: num(p.pin), pout: num(p.pout) };
  }
  function calcCost(rate, tin, tout) { return rate.mode === "call" ? rate.call : ((tin || 0) * rate.pin + (tout || 0) * rate.pout) / 1e6; }
  function estTok(s) {
    s = String(s || "");
    var c = (s.match(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/g) || []).length;
    return Math.ceil(c * 1.3 + (s.length - c) / 4);
  }
  function money(cur, v) { v = +v || 0; return (cur || "") + (v === 0 ? "0.00" : v >= 1 ? v.toFixed(2) : v.toFixed(4)); }
  function nfmt(n) { return String(Math.round(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ","); }
  function secs(ms) { return ms == null ? "—" : (ms / 1000).toFixed(1) + " 秒"; }
  function rateText(r) {
    if (!r) return "未记录";
    return r.mode === "call" ? "按次 " + money(r.cur, r.call) + " / 次" : "按量 输入 " + money(r.cur, r.pin) + " / 百万，输出 " + money(r.cur, r.pout) + " / 百万";
  }
  function buildLabel(x) { return x.build ? "Build " + x.build : x.ver ? "版本 " + x.ver : "未读到 Build 时间"; }
  function totals() {
    var by = {}, tin = 0, tout = 0, est = false;
    S.ailog.forEach(function (l) { by[l.cur] = (by[l.cur] || 0) + (l.cost || 0); tin += l.tin || 0; tout += l.tout || 0; if (l.est) est = true; });
    return { by: by, n: S.ailog.length, tin: tin, tout: tout, est: est };
  }
  function costText(by) {
    var ks = Object.keys(by);
    return ks.length ? ks.map(function (k) { return money(k, by[k]); }).join(" + ") : money(priceNow().cur, 0);
  }

  function summary(r) {
    var n = S.notes[r.id];
    return {
      id: r.id, at: r.at, build: r.build, ver: r.ver || "", kind: r.kind, na: r.added.length, nr: r.removed.length,
      nf: r.files.added.length + r.files.removed.length + r.files.changed.length, unread: !!r.unread,
      ai: S.ailog.filter(function (l) { return l.rid === r.id; }).length, note: n ? n.text : ""
    };
  }
  function saveLog() { return DB.set("ailog", S.ailog); }
  function saveNotes() { return DB.set("notes", S.notes); }
  async function refreshIndexMeta() {
    var cnt = {};
    S.ailog.forEach(function (l) { cnt[l.rid] = (cnt[l.rid] || 0) + 1; });
    S.index = (S.index || []).map(function (x) { x.ai = cnt[x.id] || 0; x.note = S.notes[x.id] ? S.notes[x.id].text : ""; return x; });
    await DB.set("index", S.index);
  }
  async function saveRecord(rec) {
    var index = (await DB.get("index")) || [];
    await DB.set("rec:" + rec.id, rec);
    index.unshift(summary(rec));
    var drop = index.splice(MAX_RECORDS);
    for (var i = 0; i < drop.length; i++) await DB.del("rec:" + drop[i].id);
    await DB.set("index", index);
    S.index = index;
  }
  async function updateIndex(rec) {
    var index = (await DB.get("index")) || [];
    index = index.map(function (x) { return x.id === rec.id ? summary(rec) : x; });
    await DB.set("index", index);
    S.index = index;
  }

  async function runCheck() {
    if (S.checking) return;
    S.checking = true; S.prog = "正在读取网站…"; S.err = "";
    paintStatus();
    S.ctl = new AbortController();
    try {
      var base = await DB.get("baseline");
      var snap = await collect(base, function (d, t) { S.prog = "正在读取文件 " + d + " / " + t; paintStatus(); }, S.ctl.signal);
      var meta = (await DB.get("meta")) || {};
      meta.lastCheck = snap.at;
      if (snap.fails.length) {
        meta.lastNote = "有 " + snap.fails.length + " 个文件没读到，这次不做对比，稍后再试";
        await DB.set("meta", meta); S.meta = meta;
        return;
      }
      meta.build = snap.build; meta.buildRank = snap.buildRank; meta.ver = snap.ver;
      if (!base) {
        var total = itemMap(snap).size;
        var rec0 = { id: snap.at, at: snap.at, build: snap.build, ver: snap.ver, kind: "baseline", stats: { texts: total, files: Object.keys(snap.files).length }, added: [], removed: [], files: { added: [], removed: [], changed: [] } };
        await saveRecord(rec0);
        await DB.set("baseline", snap);
        meta.lastNote = "已建立基准快照";
      } else {
        var d = compare(base, snap);
        if (d.kind === "same") {
          if (d.upgrade) await DB.set("baseline", snap);
          meta.lastNote = "没有新变化";
        } else {
          var rec = { id: snap.at, at: snap.at, build: snap.build, ver: snap.ver, prevBuild: base.build || "", prevVer: base.ver || "", kind: d.kind, stats: { texts: d.total, files: Object.keys(snap.files).length }, added: d.added, removed: d.removed, files: d.files, unread: d.kind === "change" };
          await saveRecord(rec);
          await DB.set("baseline", snap);
          meta.lastNote = d.kind === "change" ? "发现新变化" : "重新打包，无可见变化";
          if (d.kind === "change") toast("Roche 有更新：新增 " + d.added.length + " 条，删除 " + d.removed.length + " 条");
        }
      }
      await DB.set("meta", meta);
      S.meta = meta;
    } catch (e) {
      if (S.alive) S.err = e && e.name === "TypeError" ? "连不上网站，请检查网络" : (e && e.message) || String(e);
    } finally {
      S.checking = false; S.ctl = null;
      if (S.alive) {
        try { S.index = (await DB.get("index")) || []; } catch (e) {}
        render();
      }
    }
  }

  // ---------- AI ----------
  function splitKeys(k) { return String(k || "").split(/[,，\s]+/).map(function (x) { return x.trim(); }).filter(Boolean); }
  function epOf(s) { return (s.endpoint || PROV[s.provider].ep).trim().replace(/\/+$/, "").replace(/\/(chat\/completions|messages)$/, ""); }
  function buildReq(s, key, messages, stream, maxTokens) {
    var ep = epOf(s), sys = messages.filter(function (m) { return m.role === "system"; }).map(function (m) { return m.content; }).join("\n\n");
    var rest = messages.filter(function (m) { return m.role !== "system"; });
    if (s.provider === "claude") {
      var cb = { model: s.model, max_tokens: maxTokens || 4096, temperature: Math.min(1, s.temperature), messages: rest, stream: stream };
      if (sys) cb.system = sys;
      return { url: ep + "/messages", headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" }, body: cb };
    }
    if (s.provider === "gemini") {
      var gb = { contents: rest.map(function (m) { return { role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }; }), generationConfig: { temperature: s.temperature } };
      if (sys) gb.systemInstruction = { parts: [{ text: sys }] };
      if (maxTokens) gb.generationConfig.maxOutputTokens = maxTokens;
      return { url: ep + "/models/" + encodeURIComponent(s.model) + (stream ? ":streamGenerateContent?alt=sse&key=" : ":generateContent?key=") + encodeURIComponent(key), headers: { "Content-Type": "application/json" }, body: gb };
    }
    var ob = { model: s.model, messages: messages, temperature: s.temperature, stream: stream };
    if (stream) ob.stream_options = { include_usage: true };
    if (maxTokens) ob.max_tokens = maxTokens;
    return { url: ep + "/chat/completions", headers: { "Content-Type": "application/json", Authorization: "Bearer " + key }, body: ob };
  }
  function previewOf(q, key) {
    var mk = key.length > 8 ? key.slice(0, 4) + "…" + key.slice(-4) : "****", h = {};
    Object.keys(q.headers).forEach(function (k) { h[k] = String(q.headers[k]).split(key).join(mk); });
    return "POST " + q.url.split(encodeURIComponent(key)).join(mk) + "\n\n" + JSON.stringify(h, null, 2) + "\n\n" + JSON.stringify(q.body, null, 2);
  }
  function pickText(p, j) {
    if (!j) return "";
    if (p === "claude") return (j.content || []).map(function (c) { return c.text || ""; }).join("");
    if (p === "gemini") { var c = j.candidates && j.candidates[0]; return c && c.content && c.content.parts ? c.content.parts.map(function (x) { return x.text || ""; }).join("") : ""; }
    var ch = j.choices && j.choices[0];
    if (!ch) return "";
    var v = (ch.message && ch.message.content) || (ch.delta && ch.delta.content) || ch.text || "";
    return Array.isArray(v) ? v.map(function (x) { return x.text || ""; }).join("") : String(v);
  }
  // 从返回内容里取 token 用量（各家字段不同）
  function grabUsage(p, j, u) {
    var a;
    if (!u || !j) return;
    if (p === "claude") {
      a = j.usage || (j.message && j.message.usage);
      if (a) { if (a.input_tokens != null) u.tin = a.input_tokens; if (a.output_tokens != null) u.tout = a.output_tokens; }
    } else if (p === "gemini") {
      a = j.usageMetadata;
      if (a && a.promptTokenCount != null) {
        u.tin = a.promptTokenCount;
        u.tout = a.totalTokenCount != null ? a.totalTokenCount - a.promptTokenCount : (a.candidatesTokenCount || 0);
      }
    } else {
      a = j.usage;
      if (a) { if (a.prompt_tokens != null) u.tin = a.prompt_tokens; if (a.completion_tokens != null) u.tout = a.completion_tokens; }
    }
  }
  function sseLine(ln, p, u) {
    ln = ln.trim();
    if (ln.indexOf("data:") !== 0) return "";
    var d = ln.slice(5).trim();
    if (!d || d === "[DONE]") return "";
    try {
      var j = JSON.parse(d);
      grabUsage(p, j, u);
      if (p === "claude") return j.type === "content_block_delta" && j.delta ? j.delta.text || "" : "";
      return pickText(p, j);
    } catch (e) { return ""; }
  }
  async function readSSE(res, p, o) {
    var rd = res.body.getReader(), dec = new TextDecoder(), buf = "", full = "", raw = "";
    try {
      for (;;) {
        var x = await rd.read();
        if (x.done) break;
        var chunk = dec.decode(x.value, { stream: true });
        buf += chunk;
        if (raw.length < 4000) raw += chunk;
        var lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (var i = 0; i < lines.length; i++) full += sseLine(lines[i], p, o.usage);
        if (!o.ttft && full) o.ttft = performance.now() - o.t0;
        if (o.onDelta) o.onDelta(full);
      }
      full += sseLine(buf, p, o.usage);
    } catch (e) {
      var er = new Error("流式读取中断：" + e.message);
      er.partial = !!full;
      throw er;
    }
    if (o.capture) o.capture.raw = raw;
    if (o.onDelta) o.onDelta(full);
    return full;
  }
  async function callOnce(s, key, messages, o) {
    var q = buildReq(s, key, messages, !!s.stream, o.maxTokens), res;
    for (var attempt = 0; ; attempt++) {
      o.usage = {}; o.ttft = null; o.t0 = performance.now();
      if (o.capture) { o.capture.preview = previewOf(q, key); o.capture.status = 0; o.capture.raw = ""; }
      try { res = await fetch(q.url, { method: "POST", headers: q.headers, body: JSON.stringify(q.body) }); }
      catch (e) { throw new Error("请求没有发出去：可能是网络不通，或这个接口不允许网页直接调用（跨域限制）"); }
      if (o.capture) o.capture.status = res.status;
      if (res.ok) break;
      var et = "";
      try { et = await res.text(); } catch (e) {}
      // 个别接口不认 stream_options：去掉再试一次
      if (attempt === 0 && res.status === 400 && q.body.stream_options && /stream_options|include_usage/i.test(et)) { delete q.body.stream_options; continue; }
      if (o.capture) o.capture.raw = et.slice(0, 4000);
      throw new Error("HTTP " + res.status + "：" + cut(errMsg(et), 200));
    }
    var ct = res.headers.get("content-type") || "";
    if (s.stream && res.body && /event-stream/i.test(ct)) return await readSSE(res, s.provider, o);
    var raw = await res.text();
    if (o.capture) o.capture.raw = raw.slice(0, 4000);
    var text;
    if (/^\s*data:/m.test(raw) && !/^\s*[{[]/.test(raw)) text = raw.split(/\r?\n/).map(function (l) { return sseLine(l, s.provider, o.usage); }).join("");
    else {
      try { var jj = JSON.parse(raw); grabUsage(s.provider, jj, o.usage); text = pickText(s.provider, jj); }
      catch (e) { throw new Error("返回内容无法解析"); }
    }
    if (o.onDelta) o.onDelta(text);
    return text;
  }
  async function aiCall(messages, o) {
    o = o || {};
    var s = S.set, t0 = performance.now();
    if (s.useRoche) {
      if (o.capture) o.capture.preview = JSON.stringify({ 方式: "roche.ai.chat（使用 Roche 主 AI 设置）", messages: messages }, null, 2);
      var r = await S.roche.ai.chat({ messages: messages });
      var text = String(typeof r === "string" ? r : (r && (r.text || r.content)) || "");
      if (o.capture) { o.capture.status = "—"; o.capture.raw = typeof r === "string" ? r : cut(JSON.stringify(r, null, 2), 4000); }
      if (o.onDelta) o.onDelta(text);
      var u = r && typeof r === "object" ? r.usage : null;
      var tin = u ? (u.prompt_tokens != null ? u.prompt_tokens : u.input_tokens) : null;
      var tout = u ? (u.completion_tokens != null ? u.completion_tokens : u.output_tokens) : null;
      var est = tin == null || tout == null;
      if (est) { tin = estTok(messages.map(function (m) { return m.content; }).join("\n")); tout = estTok(text); }
      return { text: text, via: "Roche 主 AI", tin: tin, tout: tout, est: est, ttft: null, dur: performance.now() - t0 };
    }
    var keys = splitKeys(s.keys);
    if (!keys.length) throw new Error("没有填写 API 密钥");
    if (!s.model) throw new Error("没有填写模型");
    var last;
    for (var i = 0; i < keys.length; i++) {
      try {
        var t = await callOnce(s, keys[i], messages, o);
        if (o.capture) o.capture.keyNo = i + 1;
        var uu = o.usage || {};
        return { text: t, via: PROV[s.provider].n + " " + s.model, tin: uu.tin, tout: uu.tout, noUsage: uu.tin == null && uu.tout == null, est: false, ttft: o.ttft, dur: performance.now() - t0 };
      } catch (e) { last = e; if (e.partial) break; }
    }
    throw last;
  }
  async function fetchModels() {
    var s = S.set;
    var keys = splitKeys(s.keys);
    if (!keys.length) { toast("先填写 API 密钥"); return; }
    var ep = epOf(s), last = null;
    S.modelBusy = true; paintModelBtn();
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      try {
        var url, headers = {};
        if (s.provider === "gemini") url = ep + "/models?pageSize=1000&key=" + encodeURIComponent(key);
        else {
          url = ep + "/models";
          headers = s.provider === "claude" ? { "x-api-key": key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" } : { Authorization: "Bearer " + key };
        }
        var r;
        try { r = await fetch(url, { headers: headers }); } catch (e) { throw new Error("请求没有发出去（网络或跨域限制）"); }
        var t = await r.text();
        if (!r.ok) throw new Error("HTTP " + r.status + "：" + cut(errMsg(t), 120));
        var j = JSON.parse(t);
        var arr = s.provider === "gemini" ? (j.models || []).map(function (m) { return String(m.name || "").replace(/^models\//, ""); }) : (j.data || []).map(function (m) { return m.id; });
        S.models = arr.filter(Boolean).sort();
        S.modelOpen = true; S.modelQ = "";
        toast("找到 " + S.models.length + " 个模型");
        last = null;
        break;
      } catch (e) { last = e; }
    }
    S.modelBusy = false;
    if (last) toast("获取模型失败：" + last.message);
    if (S.alive && S.view === "set") render();
  }

  function diffText(r, limit) {
    var L = ["上一版：" + buildLabel({ build: r.prevBuild, ver: r.prevVer }), "这一版：" + buildLabel(r), ""];
    [["added", "新增", "+ "], ["removed", "删除", "- "]].forEach(function (kk) {
      ["text", "api", "css"].forEach(function (c) {
        var g = (r[kk[0]] || []).filter(function (x) { return x.c === c; });
        if (!g.length) return;
        L.push("【" + kk[1] + "·" + CAT[c] + "】共 " + g.length + " 条");
        g.forEach(function (x) {
          var near = [x.p, x.n].filter(Boolean).join(" … ");
          L.push(kk[2] + x.t + (near ? "　（附近：" + near + "）" : ""));
        });
        L.push("");
      });
    });
    var f = r.files || { added: [], removed: [], changed: [] };
    if (f.added.length) L.push("【新增文件】" + f.added.join("、"));
    if (f.removed.length) L.push("【删除文件】" + f.removed.join("、"));
    if (f.changed.length) L.push("【改动文件】" + f.changed.join("、"));
    var s = L.join("\n"), over = false;
    if (s.length > limit) { s = s.slice(0, limit) + "\n……（后面还有内容，已截断）"; over = true; }
    return { s: s, cut: over };
  }

  async function runAI() {
    var r = S.rec, s = S.set;
    if (!r || S.aiBusy) return;
    if (!s.useRoche && !splitKeys(s.keys).length) { toast("先在设置里填写 API 密钥，或打开「使用 Roche 主 AI 设置」"); return; }
    if (!s.useRoche && !s.model) { toast("先在设置里填写模型"); return; }
    var via = s.useRoche ? "Roche 主 AI" : PROV[s.provider].n + " " + s.model;
    if (!(await confirmBox("调用 AI", "将调用 1 次 AI（" + via + "）解读这次变化。继续吗？"))) return;
    var d = diffText(r, AI_CHARS);
    S.aiBusy = true; S.aiLive = "";
    render();
    try {
      var res = await aiCall([{ role: "system", content: SYS }, { role: "user", content: d.s }], {
        onDelta: function (t) {
          S.aiLive = t;
          var el = S.alive && S.viewEl.querySelector(".ur-ai.live");
          if (el) el.innerHTML = aiFmt(t || "正在等待回复…");
        }
      });
      if (!String(res.text).trim()) throw new Error("AI 没有返回内容，按空回处理，不计费");
      var tin = res.tin, tout = res.tout, est = !!res.est;
      if (res.noUsage) {
        if (DROP_IF_NO_USAGE) throw new Error("接口没有返回 token 数，按空回处理：不保存、不计费。可以试试在设置里关掉流式响应");
        tin = estTok(SYS + d.s); tout = estTok(res.text); est = true;
      }
      var rate = priceNow(), id = String(Date.now()) + Math.floor(100 + Math.random() * 900);
      var log = { id: id, rid: r.id, build: r.build, ver: r.ver || "", at: Date.now(), via: res.via, dur: res.dur, ttft: res.ttft, tin: tin, tout: tout, est: est, cur: rate.cur, rate: rate, cost: calcCost(rate, tin, tout), cut: d.cut };
      var tx = { input: d.s, system: SYS, output: res.text };
      await DB.set("aitext:" + id, tx);
      S.ailog.unshift(log);
      await saveLog();
      await refreshIndexMeta();
      S.recLast = { log: log, text: tx };
      S.oldTexts = null;
      toast("本次花费 " + money(log.cur, log.cost) + (est ? "（估算）" : ""));
    } catch (e) { toast("AI 调用失败：" + ((e && e.message) || e)); }
    S.aiBusy = false; S.aiLive = "";
    if (S.alive) render();
  }

  async function runTest() {
    var info = {}, t0 = Date.now(), m = openModal("连接测试", '<p class="ur-tip">正在发送请求…</p>');
    var ok = true, res = null, err = "";
    try { res = await aiCall([{ role: "user", content: "这是一条连接测试，请只回复：OK" }], { maxTokens: 32, capture: info }); }
    catch (e) { ok = false; err = (e && e.message) || String(e); }
    if (!S.alive || S.modal !== m) return;
    var sec = (Date.now() - t0) / 1000;
    var h = '<div class="ur-sec">结果</div><p class="' + (ok ? "ur-ok" : "ur-bad") + '">' + (ok ? "连接成功" : "连接失败：" + esc(err)) + "</p>";
    h += '<p class="ur-tip">状态 ' + esc(info.status == null ? "—" : info.status) + "，用时 " + sec.toFixed(1) + " 秒" + (info.keyNo ? "，用的是第 " + info.keyNo + " 个密钥" : "") + "</p>";
    if (ok) {
      h += '<p class="ur-tip">' + (res.noUsage ? "接口没有返回 token 数（AI 解读时这种情况会按空回处理，不保存、不计费）" : "输入 " + nfmt(res.tin) + " / 输出 " + nfmt(res.tout) + " tokens" + (res.est ? "（估算）" : "") + (res.ttft != null ? "，首字 " + secs(res.ttft) : "")) + "</p>";
      h += '<div class="ur-sec">回复内容</div><pre>' + esc(res.text || "（空）") + "</pre>";
    }
    if (info.preview) h += '<div class="ur-sec">请求预览</div><pre>' + esc(info.preview) + "</pre>";
    if (info.raw) h += '<div class="ur-sec">原始响应</div><pre>' + esc(info.raw) + "</pre>";
    m.querySelector(".ur-sh-bd").innerHTML = h;
  }

  async function runDiag() {
    if (S.diagBusy) return;
    S.diagBusy = true;
    var m = openModal("诊断 Build", '<p class="ur-tip" id="ur-dp">正在读取网站，大约要十几秒…</p>');
    var out = [], ctl = new AbortController();
    S.diagCtl = ctl;
    try {
      var snap = await collect(null, function (d, t) { var el = S.alive && S.root.querySelector("#ur-dp"); if (el) el.textContent = "正在读取文件 " + d + " / " + t; }, ctl.signal, { diag: out });
      if (!S.alive || S.modal !== m) return;
      var lv = ["服务器上的文件时间", "推测", "在 Build 附近读到", "直接读到"];
      var head = "识别结果：" + (snap.build ? "Build " + snap.build + "（" + lv[snap.buildRank] + "）" : "没识别出来") + "\n版本指纹：" + snap.ver;
      S.diagText = head + "\n\n" + (out.length ? out.join("\n") : "代码里没找到带日期或长数字的 Build 位置");
      m.querySelector(".ur-sh-bd").innerHTML = '<p class="ur-tip">把下面整段复制发给我就行。</p><pre>' + esc(S.diagText) + '</pre><button class="ur-btn wide" data-a="copydiag">复制诊断结果</button>';
    } catch (e) {
      if (S.alive && S.modal === m) m.querySelector(".ur-sh-bd").innerHTML = '<p class="ur-bad">诊断失败：' + esc((e && e.message) || e) + "</p>";
    } finally { S.diagBusy = false; }
  }

  // ---------- 界面 ----------
  var IC = {
    back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>',
    gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h9M19 7h1M4 17h3M13 17h7"/><circle cx="16" cy="7" r="2.4"/><circle cx="10" cy="17" r="2.4"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
    chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>',
    ref: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.4-5.7M20 4v5h-5"/></svg>'
  };
  function header(title, left, right) {
    return '<div class="ur-hd"><button class="ur-ic" data-a="' + left + '" aria-label="返回">' + IC.back + '</button><div class="ur-tt">' + esc(title) + "</div>" +
      (right ? '<button class="ur-ic" data-a="' + right.a + '" aria-label="' + right.l + '">' + right.i + "</button>" : '<span class="ur-ic"></span>') + "</div>";
  }
  function statusText() {
    var m = S.meta || {};
    if (S.checking) return S.prog;
    if (S.err) return "检查失败：" + S.err;
    if (m.lastCheck) return "上次检查 " + shortTime(m.lastCheck) + "，" + (m.lastNote || "");
    return "还没有检查过";
  }
  function buildNote(m) {
    if (!m.lastCheck) return "";
    if (!m.build && m.ver) return '<div class="ur-note">没读到 Build 时间，暂用网站首页指纹当版本标签（网站更新后它会变）。可以在设置里点「诊断 Build」。</div>';
    if (m.buildRank === 1) return '<div class="ur-note">代码里没找到明确的 Build 标记，这个时间是推测的</div>';
    if (m.buildRank === 0) return '<div class="ur-note">没读到 Build 时间，这是服务器上的文件时间</div>';
    if (!m.build) return '<div class="ur-note">没读到 Build 时间</div>';
    return "";
  }
  function entryRow(act, title, sub) {
    return '<button class="ur-row" data-a="' + act + '"><div class="ur-rm"><b>' + esc(title) + "</b><small>" + esc(sub) + '</small></div><span class="ur-ch">' + IC.chev + "</span></button>";
  }
  function homeHtml() {
    var m = S.meta || {}, t = totals();
    var big = m.build ? "Build " + m.build : m.ver ? "版本 " + m.ver : "—";
    var h = header("更新雷达", "close", { a: "settings", l: "设置", i: IC.gear }) + '<div class="ur-body">';
    h += '<section class="ur-hero"><div class="ur-k">Roche 当前版本</div><div class="ur-build">' + esc(big) + "</div>" + buildNote(m) +
      '<div class="ur-st"><span class="ur-status">' + esc(statusText()) + '</span><button class="ur-btn" data-a="check"' + (S.checking ? " disabled" : "") + ">" + (S.checking ? "检查中" : "立即检查") + "</button></div></section>";
    h += entryRow("costs", "费用统计", t.n ? costText(t.by) + "，共 " + t.n + " 次解读" : "还没有解读记录");
    h += entryRow("store", "储存空间", "查看占用，清理缓存和旧记录");
    h += '<div class="ur-sec">更新记录</div>';
    if (!S.index.length) h += '<p class="ur-empty">还没有记录。第一次检查会建立基准快照，之后作者每次更新，这里都会多一条。</p>';
    else S.index.forEach(function (r) { h += rowHtml(r); });
    return h + "</div>";
  }
  function rowHtml(r) {
    var sub = r.kind === "baseline" ? "基准快照" : r.kind === "repack" ? "重新打包，无可见变化" : "新增 " + r.na + " 条，删除 " + r.nr + " 条";
    if (r.ai) sub += "，已解读 " + r.ai + " 次";
    var dot = r.unread ? "on" : r.kind === "change" ? "" : "off";
    return '<button class="ur-row" data-a="open" data-id="' + r.id + '"><i class="ur-dot ' + dot + '"></i><div class="ur-rm"><b>' + esc(buildLabel(r)) + "</b><small>" + esc(sub) + "</small>" +
      (r.note ? '<small class="ur-rn">备注：' + esc(cut(r.note, 40)) + "</small>" : "") + "</div><time>" + shortTime(r.at) + "</time></button>";
  }
  function itemHtml(x, key) {
    var near = x.p || x.n ? '<div class="ur-near">附近：' + (x.p ? "「" + esc(x.p) + "」" : "") + (x.p && x.n ? " … " : "") + (x.n ? "「" + esc(x.n) + "」" : "") + "</div>" : "";
    var code = x.code ? '<pre class="ur-code">文件：' + esc(x.f || "") + "\n" + esc(x.code) + "</pre>" : "";
    return '<div class="ur-it" data-a="code"><div class="ur-it-t"><i class="ur-sg ' + (key === "added" ? "add" : "del") + '">' + (key === "added" ? "+" : "−") + "</i><span>" + esc(x.t) + "</span></div>" + near + code + "</div>";
  }
  function diffSection(r, key, label) {
    var list = r[key] || [];
    if (!list.length) return "";
    var h = '<div class="ur-sec">' + label + " " + list.length + " 条</div>";
    ["text", "api", "css"].forEach(function (c) {
      var g = list.filter(function (x) { return x.c === c; });
      if (!g.length) return;
      var lk = key + c, lim = S.limits[lk] || SHOW;
      h += '<div class="ur-grp">' + CAT[c] + " " + g.length + "</div>";
      g.slice(0, lim).forEach(function (x) { h += itemHtml(x, key); });
      if (g.length > lim) h += '<button class="ur-more" data-a="more" data-k="' + lk + '">再显示 ' + Math.min(SHOW, g.length - lim) + " 条（还剩 " + (g.length - lim) + " 条）</button>";
    });
    return h;
  }
  function filesSection(r) {
    var f = r.files || { added: [], removed: [], changed: [] }, n = f.added.length + f.removed.length + f.changed.length;
    if (!n) return "";
    var h = '<div class="ur-sec">文件变化 ' + n + " 处</div>";
    if (!S.limits.files) return h + '<button class="ur-more" data-a="more" data-k="files">展开文件列表</button>';
    [["added", "新增"], ["removed", "删除"], ["changed", "改动"]].forEach(function (p) {
      f[p[0]].forEach(function (nm) { h += '<div class="ur-file"><span>' + esc(nm) + "</span><em>" + p[1] + "</em></div>"; });
    });
    return h;
  }
  function aiFmt(t) {
    return String(t).split("\n").map(function (l) {
      if (/^\s*【.+】/.test(l)) return "<h5>" + esc(l.trim()) + "</h5>";
      return l.trim() ? "<p>" + esc(l) + "</p>" : "";
    }).join("");
  }
  function aiBlock(l, output) {
    return '<div class="ur-ai"><div class="ur-aim">' + esc(l.via) + "，" + shortTime(l.at) + "，花费 " + money(l.cur, l.cost) + (l.est ? "（估算）" : "") + (l.cut ? "，记录太长，只发送了前一部分" : "") + "</div>" + aiFmt(output) + "</div>";
  }
  function aiSection(r) {
    if (!(r.added || []).length && !(r.removed || []).length) return "";
    var s = S.set, logs = S.ailog.filter(function (l) { return l.rid === r.id; });
    var via = s.useRoche ? "Roche 主 AI" : PROV[s.provider].n + (s.model ? " " + s.model : "");
    var h = '<div class="ur-sec">AI 解读</div>';
    if (S.aiBusy) h += '<div class="ur-ai live">' + aiFmt(S.aiLive || "正在等待回复…") + "</div>";
    else if (S.recLast && S.recLast.text) h += aiBlock(S.recLast.log, S.recLast.text.output);
    h += '<p class="ur-tip">AI 只能根据上面的原始记录推测，说法不一定准确，一切以原始记录为准。</p>';
    h += '<button class="ur-btn wide" data-a="ai"' + (S.aiBusy ? " disabled" : "") + ">" + (S.aiBusy ? "解读中" : logs.length ? "重新解读" : "让 AI 解读这次变化") + "</button>";
    h += '<p class="ur-tip ur-c">会调用 1 次 AI（' + esc(via) + "）</p>";
    if (logs.length > 1 && !S.aiBusy) {
      if (S.oldTexts) h += S.oldTexts.map(function (p) { return aiBlock(p.log, p.text ? p.text.output : "（文本已删除）"); }).join("");
      else h += '<button class="ur-more" data-a="oldai">查看之前的 ' + (logs.length - 1) + " 次解读</button>";
    }
    return h;
  }
  function noteLine(r) {
    var n = S.notes[r.id];
    return '<div class="ur-nt">' + (n ? "备注：" + esc(n.text) + ' <button class="ur-link" data-a="note">编辑</button>' : '<button class="ur-link" data-a="note">添加备注</button>') + "</div>";
  }
  function recHtml() {
    var r = S.rec;
    if (!r) return header("更新记录", "home") + '<div class="ur-body"><p class="ur-empty">读取中…</p></div>';
    var h = header(buildLabel(r), "home") + '<div class="ur-body">';
    h += '<p class="ur-meta">' + (r.kind !== "baseline" ? "从 " + esc(buildLabel({ build: r.prevBuild, ver: r.prevVer })) + "<br>到 " + esc(buildLabel(r)) + "<br>" : "") + "检查于 " + esc(fullTime(r.at)) + "</p>" + noteLine(r);
    if (r.kind === "baseline") {
      return h + '<p class="ur-para">这是第一次检查建立的基准快照，收录了 ' + r.stats.texts + " 条文字、" + r.stats.files + " 个文件。作者下次更新后，插件会拿新版本和它对比。</p></div>";
    }
    if (r.kind === "repack") h += '<p class="ur-para">网站文件重新生成了，但提取出的文字没有增减。可能是改了代码逻辑、修了问题，或者只是重新发布；这类改动从界面文字上看不出来。</p>';
    h += diffSection(r, "added", "新增") + diffSection(r, "removed", "删除") + filesSection(r) + aiSection(r);
    h += '<div class="ur-foot"><button class="ur-link" data-a="copy">复制原始记录</button></div>';
    return h + "</div>";
  }

  // ----- 费用统计页 -----
  function callRow(l) {
    var open = S.openCall === l.id;
    var h = '<div class="ur-call' + (open ? " open" : "") + '"><button class="ur-call-h" data-a="call" data-id="' + l.id + '"><div class="ur-call-t"><span>' + shortTime(l.at) + "　" + esc(l.via) + "</span><b>" + money(l.cur, l.cost) + "</b></div><small>用时 " +
      secs(l.dur) + "，首字 " + secs(l.ttft) + "，入 " + nfmt(l.tin) + " / 出 " + nfmt(l.tout) + " tokens" + (l.est ? "（估算）" : "") + "</small></button>";
    if (open) {
      var tx = S.callText;
      h += '<div class="ur-call-b"><div class="ur-desc">当时的价格：' + esc(rateText(l.rate)) + "</div>";
      if (tx === undefined || tx === null) h += '<p class="ur-tip">读取中…</p>';
      else if (tx === false) h += '<p class="ur-tip">这条的文本已经没有了</p>';
      else h += '<div class="ur-grp">输出文本</div><pre>' + esc(tx.output || "") + '</pre><div class="ur-grp">输入文本</div><pre>' + esc(tx.input || "（没有记录）") + "</pre>";
      h += '<button class="ur-link danger ur-gap2" data-a="delcall" data-id="' + l.id + '">删除这条</button></div>';
    }
    return h + "</div>";
  }
  function costHtml() {
    var t = totals(), h = header("费用统计", "home") + '<div class="ur-body">';
    h += '<section class="ur-hero"><div class="ur-k">总费用</div><div class="ur-build">' + esc(costText(t.by)) + '</div><div class="ur-note">共 ' + t.n + " 次请求，" + nfmt(t.tin + t.tout) + " tokens" + (t.est ? "（含估算）" : "") + "</div></section>";
    if (!S.ailog.length) return h + '<p class="ur-empty">还没有解读记录。在某条更新记录里点「让 AI 解读」后，费用会记在这里。</p></div>';
    var groups = [], map = {};
    S.ailog.forEach(function (l) {
      var g = map[l.rid];
      if (!g) { g = map[l.rid] = { rid: l.rid, build: l.build, ver: l.ver, logs: [], by: {} }; groups.push(g); }
      g.logs.push(l); g.by[l.cur] = (g.by[l.cur] || 0) + (l.cost || 0);
    });
    groups.forEach(function (g) {
      var alive = S.index.some(function (x) { return x.id === g.rid; }), note = S.notes[g.rid];
      h += '<div class="ur-gt"><b>' + esc(buildLabel(g)) + "</b><span>" + g.logs.length + " 次，" + esc(costText(g.by)) + "</span></div>";
      if (note) h += '<div class="ur-nt">备注：' + esc(note.text) + "</div>";
      if (!alive) h += '<div class="ur-note">这个快照已被删除，只保留了解读记录</div>';
      g.logs.forEach(function (l) { h += callRow(l); });
      h += '<button class="ur-link danger ur-gap2" data-a="delgroupai" data-id="' + g.rid + '">删除这个快照的全部解读</button>';
    });
    h += '<div class="ur-foot"><button class="ur-link danger" data-a="clearcost">清空所有费用记录</button></div>';
    return h + "</div>";
  }

  // ----- 储存空间页 -----
  function storeHtml() {
    var st = S.store, s = S.set;
    var h = header("储存空间", "home") + '<div class="ur-body">';
    if (!st) return h + '<p class="ur-empty">正在计算占用…</p></div>';
    var total = st.snap + st.cache + st.ai + st.notes;
    h += '<section class="ur-hero"><div class="ur-k">插件数据占用（约）</div><div class="ur-build">' + fmtSize(total) + "</div></section>";
    function row(t, sub, size) { return '<div class="ur-sr"><div><b>' + t + "</b><small>" + sub + "</small></div><em>" + size + "</em></div>"; }
    h += row("解读记录", st.nai + " 条，含输入输出文本和费用", fmtSize(st.ai));
    h += row("快照", st.nrec + " 个，另有 1 份用于下次对比的最新基准", fmtSize(st.snap));
    h += row("缓存", "每条变化旁边的原始代码片段", fmtSize(st.cache));
    h += row("备注", st.nnote + " 条", fmtSize(st.notes));
    h += row("配置", "API 和价格设置，不会被任何清理删除", fmtSize(st.cfg));
    h += '<div class="ur-f"><div class="ur-line"><div><div class="ur-lb">保留最新快照</div><div class="ur-desc">打开后，清理时会保留最新的快照和用于对比的基准，不影响下次版本对比。</div></div>' + sw("keepLatest", s.keepLatest) + "</div></div>";
    h += '<div class="ur-sec">清理</div>';
    h += '<div class="ur-sr"><div><b>清理缓存</b><small>风险低，不影响解读记录和快照</small></div><button class="ur-btn ghost" data-a="clearcache">清理</button></div>';
    h += entryRow("cleanspec", "清理指定数据", "按单个快照、按时间范围");
    h += entryRow("cleanallm", "清理全部可清理数据", "解读记录、快照、缓存；保留 API 配置");
    var nk = Object.keys(S.notes);
    if (nk.length) {
      h += '<div class="ur-sec">备注</div>';
      nk.sort(function (a, b) { return S.notes[b].at - S.notes[a].at; }).forEach(function (k) {
        var n = S.notes[k], alive = S.index.some(function (x) { return String(x.id) === String(k); });
        h += '<div class="ur-sr"><div><b>' + esc(cut(n.text, 40)) + "</b><small>" + esc(n.build || "") + (alive ? "" : "，快照已删除") + '</small></div><button class="ur-link danger" data-a="delnote" data-id="' + k + '">删除</button></div>';
      });
      h += '<div class="ur-foot"><button class="ur-link danger" data-a="clearnotes">清空所有备注</button></div>';
    }
    return h + "</div>";
  }

  // ----- 设置页 -----
  function sw(k, on) { return '<button class="ur-sw' + (on ? " on" : "") + '" data-a="sw" data-k="' + k + '" aria-pressed="' + !!on + '"></button>'; }
  function modelList() {
    if (!S.modelOpen || !S.models.length) return "";
    var q = (S.modelQ || "").toLowerCase();
    var list = S.models.filter(function (m) { return !q || m.toLowerCase().indexOf(q) >= 0; });
    if (!list.length) return '<p class="ur-tip">没有匹配的模型</p>';
    return list.slice(0, 300).map(function (m) { return '<button class="ur-mi" data-a="pick" data-m="' + esc(m) + '">' + esc(m) + "</button>"; }).join("");
  }
  function setHtml() {
    var s = S.set, p = PROV[s.provider] || PROV.openai, pr = s.price;
    var h = header("设置", "home") + '<div class="ur-body">';
    h += '<div class="ur-f"><div class="ur-line"><div><div class="ur-lb">使用 Roche 主 AI 设置</div><div class="ur-desc">打开后直接调用 Roche 当前的 AI 配置，下面几项不用填。</div></div>' + sw("useRoche", s.useRoche) + "</div></div>";
    h += '<div class="ur-api' + (s.useRoche ? " dim" : "") + '">';
    h += '<div class="ur-f"><div class="ur-lb">架构 / PROVIDER</div><label class="ur-sel"><div><b>' + p.n + "</b><small>" + p.s + "</small></div>" + IC.down +
      '<select data-k="provider">' + Object.keys(PROV).map(function (k) { return '<option value="' + k + '"' + (k === s.provider ? " selected" : "") + ">" + PROV[k].n + "</option>"; }).join("") + "</select></label></div>";
    h += '<div class="ur-f"><div class="ur-lb">智能模型 / MODEL<button class="ur-mini" data-a="models"' + (S.modelBusy ? " disabled" : "") + ">" + (S.modelBusy ? "获取中" : "刷新") + IC.ref + "</button></div>" +
      '<input class="ur-in" data-k="model" value="' + esc(s.model) + '" placeholder="手动输入，或点刷新获取列表" autocomplete="off" autocapitalize="off" spellcheck="false">' +
      (S.modelOpen && S.models.length ? '<input class="ur-in ur-q" data-k="modelQ" value="' + esc(S.modelQ || "") + '" placeholder="搜索模型" autocomplete="off" autocapitalize="off" spellcheck="false">' : "") +
      '<div class="ur-ml">' + modelList() + "</div></div>";
    h += '<div class="ur-f"><div class="ur-lb">接口地址 / ENDPOINT</div><input class="ur-in mono" data-k="endpoint" value="' + esc(s.endpoint) + '" placeholder="' + p.ep + '" autocomplete="off" autocapitalize="off" spellcheck="false">' +
      '<div class="ur-lb ur-gap">API 密钥（多 KEY 用 , 隔开）</div><div class="ur-pw"><input class="ur-in mono" type="password" data-k="keys" value="' + esc(s.keys) + '" autocomplete="off" autocapitalize="off" spellcheck="false"><button data-a="eye" aria-label="显示密钥">' + IC.eye + "</button></div>" +
      '<div class="ur-desc">填多个时平时只用第一个，失败了会自动换下一个。</div></div>';
    h += '<div class="ur-f"><div class="ur-lb">响应温度 / TEMPERATURE<b class="ur-tv">' + Number(s.temperature).toFixed(1) + '</b></div><input class="ur-rg" type="range" min="0" max="2" step="0.1" data-k="temperature" value="' + s.temperature + '"><div class="ur-ends"><span>精准 (0.0)</span><span>创意 (2.0)</span></div></div>';
    h += '<div class="ur-f"><div class="ur-line"><div class="ur-lb">流式响应 / STREAMING</div>' + sw("stream", s.stream) + "</div></div>";
    h += "</div>";
    h += '<div class="ur-f"><div class="ur-lb">费用计算 / PRICING</div><div class="ur-seg"><button data-a="pmode" data-m="call" class="' + (pr.mode === "call" ? "on" : "") + '">按次</button><button data-a="pmode" data-m="token" class="' + (pr.mode === "token" ? "on" : "") + '">按量</button></div>' +
      '<div class="ur-lb ur-gap">货币符号</div><input class="ur-in" data-k="price.cur" value="' + esc(pr.cur) + '" placeholder="¥" maxlength="6" autocomplete="off">' +
      (pr.mode === "call"
        ? '<div class="ur-lb ur-gap">单次费用</div><input class="ur-in" inputmode="decimal" data-k="price.call" value="' + esc(pr.call) + '" placeholder="例如 0.02">'
        : '<div class="ur-lb ur-gap">输入价格（每百万 tokens）</div><input class="ur-in" inputmode="decimal" data-k="price.pin" value="' + esc(pr.pin) + '" placeholder="例如 3"><div class="ur-lb ur-gap">输出价格（每百万 tokens）</div><input class="ur-in" inputmode="decimal" data-k="price.pout" value="' + esc(pr.pout) + '" placeholder="例如 15">') +
      '<div class="ur-desc">每次解读会把当时的价格记进记录，之后改价格不影响历史费用。Roche 主 AI 也按这里的价格算，token 数是按字数估算的。</div></div>';
    h += '<div class="ur-f"><div class="ur-line"><div><div class="ur-lb">连接测试</div><div class="ur-desc">使用当前配置发送真实请求，并在弹窗中查看请求预览和响应详情。</div></div><button class="ur-btn ghost" data-a="test">测试</button></div></div>';
    h += '<div class="ur-f"><div class="ur-line"><div><div class="ur-lb">诊断 Build</div><div class="ur-desc">读不到 Build 时间时用：会重新读一遍网站，把代码里出现 Build 的位置列出来，可以复制发给开发者。</div></div><button class="ur-btn ghost" data-a="diag">诊断</button></div></div>';
    h += '<p class="ur-ver">Roche 更新雷达 v' + VER + "<br>GoldFuchs &amp; Claude</p>";
    return h + "</div>";
  }

  function render(top) {
    if (!S || !S.alive) return;
    var b = S.viewEl.querySelector(".ur-body"), st = b ? b.scrollTop : 0;
    var v = S.view;
    S.viewEl.innerHTML = v === "home" ? homeHtml() : v === "rec" ? recHtml() : v === "cost" ? costHtml() : v === "store" ? storeHtml() : setHtml();
    var nb = S.viewEl.querySelector(".ur-body");
    if (nb) nb.scrollTop = top != null ? top : st;
  }
  function go(v, top) {
    var b = S.viewEl.querySelector(".ur-body");
    if (b) S.scroll[S.view] = b.scrollTop;
    S.view = v;
    render(top != null ? top : (S.scroll[v] || 0));
  }
  function paintStatus() {
    if (!S || !S.alive || S.view !== "home") return;
    var el = S.viewEl.querySelector(".ur-status");
    if (el) el.textContent = statusText();
    var bt = S.viewEl.querySelector('[data-a="check"]');
    if (bt) { bt.disabled = S.checking; bt.textContent = S.checking ? "检查中" : "立即检查"; }
  }
  function paintModelBtn() {
    var bt = S.alive && S.viewEl.querySelector('[data-a="models"]');
    if (bt) { bt.disabled = !!S.modelBusy; bt.firstChild.nodeValue = S.modelBusy ? "获取中" : "刷新"; }
  }
  function openModal(title, html) {
    closeModal();
    var m = document.createElement("div");
    m.className = "ur-modal";
    m.innerHTML = '<div class="ur-mask" data-a="mclose"></div><div class="ur-sheet"><div class="ur-sh-hd"><b>' + esc(title) + '</b><button class="ur-ic" data-a="mclose" aria-label="关闭">' + IC.x + '</button></div><div class="ur-sh-bd">' + html + "</div></div>";
    S.root.appendChild(m);
    S.modal = m;
    return m;
  }
  function closeModal() { if (S.modal) { S.modal.remove(); S.modal = null; } }

  // ---------- 记录、备注 ----------
  async function openRec(id) {
    S.rec = null; S.limits = {}; S.recLast = null; S.oldTexts = null;
    go("rec", 0);
    var r = null;
    try { r = await DB.get("rec:" + id); } catch (e) {}
    if (!S.alive || S.view !== "rec") return;
    if (!r) { toast("这条记录读取失败"); go("home"); return; }
    // 1.0 版留下的解读：搬到新的费用记录里
    if (r.ai && r.ai.length) {
      try {
        r.ai.slice().reverse().forEach(function (a, i) {
          var lid = String(a.at) + (100 + i);
          S.ailog.unshift({ id: lid, rid: r.id, build: r.build, ver: r.ver || "", at: a.at, via: a.via, dur: null, ttft: null, tin: 0, tout: 0, est: true, cur: priceNow().cur, rate: priceNow(), cost: 0, cut: a.cut });
          DB.set("aitext:" + lid, { input: "", output: a.text });
        });
        delete r.ai;
        await DB.set("rec:" + r.id, r); await saveLog(); await refreshIndexMeta();
      } catch (e) {}
    }
    S.rec = r;
    var logs = S.ailog.filter(function (l) { return l.rid === r.id; });
    if (logs.length) { try { S.recLast = { log: logs[0], text: await DB.get("aitext:" + logs[0].id) }; } catch (e) {} }
    if (r.unread) { r.unread = false; try { await DB.set("rec:" + r.id, r); await updateIndex(r); } catch (e) {} }
    if (S.alive && S.view === "rec") render(0);
  }
  async function loadOldAI() {
    var logs = S.ailog.filter(function (l) { return l.rid === S.rec.id; }).slice(1);
    var out = [];
    for (var i = 0; i < logs.length; i++) out.push({ log: logs[i], text: await DB.get("aitext:" + logs[i].id) });
    S.oldTexts = out;
    render();
  }
  function openNote(rid) {
    var n = S.notes[rid];
    openModal("备注", '<textarea class="ur-ta" maxlength="200" placeholder="给这次快照写点备注（200 字内）">' + esc(n ? n.text : "") + '</textarea><div class="ur-mbtns">' + (n ? '<button class="ur-btn ghost" data-a="notedel">删除备注</button>' : "") + '<button class="ur-btn" data-a="notesave">保存</button></div>');
    S.noteRid = rid;
  }
  async function saveNote(del) {
    var rid = S.noteRid, ta = S.modal && S.modal.querySelector("textarea"), v = ta ? ta.value.trim() : "";
    if (del || !v) delete S.notes[rid];
    else S.notes[rid] = { text: v, build: S.rec ? buildLabel(S.rec) : "", at: Date.now() };
    try { await saveNotes(); await refreshIndexMeta(); } catch (e) { toast("保存失败：" + e.message); }
    closeModal(); render();
  }

  // ---------- 费用记录操作 ----------
  async function delLogs(ids) {
    for (var i = 0; i < ids.length; i++) await DB.del("aitext:" + ids[i]);
    S.ailog = S.ailog.filter(function (l) { return ids.indexOf(l.id) < 0; });
    await saveLog();
    await refreshIndexMeta();
  }

  // ---------- 储存空间 ----------
  var ENC = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
  function bsize(v) { try { return new Blob([JSON.stringify(v)]).size; } catch (e) { return 0; } }
  function codeBytes(items) {
    var n = 0;
    (items || []).forEach(function (x) { if (x.code) n += (ENC ? ENC.encode(x.code).length : x.code.length * 2) + 10; });
    return n;
  }
  async function calcStore() {
    var st = { nai: S.ailog.length, ai: 0, nrec: 0, snap: 0, cache: 0, nnote: Object.keys(S.notes).length, notes: bsize(S.notes), cfg: bsize(S.set) };
    var base = await DB.get("baseline"), recSz = 0, baseSz = 0, code = 0;
    if (base) { baseSz = bsize(base); Object.keys(base.files).forEach(function (u) { code += codeBytes(base.files[u].items); }); }
    var idx = (await DB.get("index")) || [];
    for (var i = 0; i < idx.length; i++) {
      var r = await DB.get("rec:" + idx[i].id);
      if (!r) continue;
      st.nrec++; recSz += bsize(r); code += codeBytes((r.added || []).concat(r.removed || []));
    }
    st.snap = Math.max(0, baseSz + recSz - code); st.cache = code;
    st.ai = bsize(S.ailog);
    for (var j = 0; j < S.ailog.length; j++) { var tx = await DB.get("aitext:" + S.ailog[j].id); if (tx) st.ai += bsize(tx); }
    return st;
  }
  async function refreshStore() {
    S.store = null;
    if (S.alive && S.view === "store") render();
    var st = null;
    try { st = await calcStore(); } catch (e) { toast("计算占用失败：" + e.message); }
    if (S.alive) { S.store = st; if (S.view === "store") render(); }
  }
  function stripCode(items) { (items || []).forEach(function (x) { delete x.code; }); }
  async function clearCache(silent) {
    if (!silent && !(await confirmBox("清理缓存", "会清掉所有记录里的原始代码片段。解读记录、快照和文字对比都不受影响。继续吗？"))) return;
    var base = await DB.get("baseline");
    if (base) { Object.keys(base.files).forEach(function (u) { stripCode(base.files[u].items); }); await DB.set("baseline", base); }
    var idx = (await DB.get("index")) || [];
    for (var i = 0; i < idx.length; i++) {
      var r = await DB.get("rec:" + idx[i].id);
      if (!r) continue;
      stripCode(r.added); stripCode(r.removed);
      await DB.set("rec:" + r.id, r);
    }
    if (S.rec) { stripCode(S.rec.added); stripCode(S.rec.removed); }
    if (!silent) { toast("缓存已清理"); await refreshStore(); }
  }
  function protectedId() { return S.set.keepLatest && S.index[0] ? S.index[0].id : null; }
  async function delSnapshots(ids) {
    for (var i = 0; i < ids.length; i++) await DB.del("rec:" + ids[i]);
    S.index = S.index.filter(function (x) { return ids.indexOf(x.id) < 0; });
    await DB.set("index", S.index);
  }
  function openCleanSpec() {
    var keepId = protectedId();
    var h = '<div class="ur-sec">按时间范围</div><div class="ur-desc">快照</div><div class="ur-pills">' +
      [7, 30, 90].map(function (d) { return '<button class="ur-pill" data-a="delold" data-k="snap" data-d="' + d + '">' + d + " 天前</button>"; }).join("") +
      '</div><div class="ur-desc ur-gap2">解读记录</div><div class="ur-pills">' +
      [7, 30, 90].map(function (d) { return '<button class="ur-pill" data-a="delold" data-k="ai" data-d="' + d + '">' + d + " 天前</button>"; }).join("") + "</div>";
    h += '<div class="ur-sec">删除单个快照</div>';
    if (!S.index.length) h += '<p class="ur-tip">还没有快照</p>';
    S.index.forEach(function (x) {
      h += '<div class="ur-file"><span>' + esc(buildLabel(x)) + "　" + shortTime(x.at) + "</span>" + (x.id === keepId ? "<em>最新，已保留</em>" : '<button class="ur-link danger" data-a="delsnap" data-id="' + x.id + '">删除</button>') + "</div>";
    });
    h += '<p class="ur-tip">删除快照时，它名下的解读和费用记录会保留。单条解读请到「费用统计」里删。</p>';
    openModal("清理指定数据", h);
  }
  async function delOld(kind, days) {
    var cutoff = Date.now() - days * 864e5;
    if (kind === "snap") {
      var keepId = protectedId();
      var ids = S.index.filter(function (x) { return x.at < cutoff && x.id !== keepId; }).map(function (x) { return x.id; });
      if (!ids.length) { toast("没有符合条件的快照"); return; }
      if (!(await confirmBox("删除快照", "将删除 " + ids.length + " 个 " + days + " 天前的快照（它们名下的解读和费用记录会保留）。继续吗？"))) return;
      await delSnapshots(ids);
    } else {
      var lids = S.ailog.filter(function (l) { return l.at < cutoff; }).map(function (l) { return l.id; });
      if (!lids.length) { toast("没有符合条件的解读记录"); return; }
      if (!(await confirmBox("删除解读记录", "将删除 " + lids.length + " 条 " + days + " 天前的解读记录，费用统计会相应减少。继续吗？"))) return;
      await delLogs(lids);
    }
    toast("已删除");
    openCleanSpec();
    refreshStore();
  }
  function openCleanAll() {
    var keep = S.set.keepLatest;
    openModal("清理全部可清理数据", '<p class="ur-para">将删除：全部解读记录和费用记录、' + (keep ? "除最新一个以外的所有快照" : "全部快照（包括用来做下次对比的基准，下次检查会重新建立）") + "、缓存。<br>不会动：API 配置和价格设置。<br>备注要不要一起删，请选：</p>" +
      '<button class="ur-btn wide" data-a="cleanall" data-n="0">清理，保留备注</button><button class="ur-btn ghost wide" data-a="cleanall" data-n="1">清理，备注也删除</button><div class="ur-foot"><button class="ur-link" data-a="mclose">取消</button></div>');
  }
  async function cleanAll(delNotes) {
    var keep = S.set.keepLatest;
    closeModal();
    try {
      var lids = S.ailog.map(function (l) { return l.id; });
      await delLogs(lids);
      var keepId = keep && S.index[0] ? S.index[0].id : null;
      await delSnapshots(S.index.filter(function (x) { return x.id !== keepId; }).map(function (x) { return x.id; }));
      if (!keep) { await DB.del("baseline"); await DB.del("meta"); S.meta = {}; }
      await clearCache(true);
      if (delNotes) { S.notes = {}; await saveNotes(); }
      await refreshIndexMeta();
      toast("已清理");
    } catch (e) { toast("清理失败：" + e.message); }
    refreshStore();
  }

  function copyText(t) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(t);
    return new Promise(function (res, rej) {
      var ta = document.createElement("textarea");
      ta.value = t; ta.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy") ? res() : rej(new Error("copy")); } catch (e) { rej(e); }
      ta.remove();
    });
  }

  function onClick(e) {
    var a = e.target.closest("[data-a]");
    if (!a || !S.root.contains(a)) return;
    var act = a.dataset.a, id = a.dataset.id;
    if (act === "close") { try { S.roche.ui.closeApp(); } catch (x) {} }
    else if (act === "settings") go("set", 0);
    else if (act === "home") { S.modelOpen = false; S.openCall = null; go("home"); }
    else if (act === "check") runCheck();
    else if (act === "open") openRec(+id);
    else if (act === "code") { if (!e.target.closest("pre")) a.classList.toggle("open"); }
    else if (act === "more") { var k = a.dataset.k; if (k === "files") S.limits.files = 1; else S.limits[k] = (S.limits[k] || SHOW) + SHOW; render(); }
    else if (act === "ai") runAI();
    else if (act === "oldai") loadOldAI();
    else if (act === "note") openNote(S.rec.id);
    else if (act === "notesave") saveNote(false);
    else if (act === "notedel") saveNote(true);
    else if (act === "copy") { if (S.rec) copyText(diffText(S.rec, Infinity).s).then(function () { toast("已复制原始记录"); }, function () { toast("复制失败"); }); }
    else if (act === "sw") { var key = a.dataset.k; S.set[key] = !S.set[key]; saveSet(); render(); }
    else if (act === "pmode") { S.set.price.mode = a.dataset.m; saveSet(); render(); }
    else if (act === "models") { if (!S.modelBusy) fetchModels(); }
    else if (act === "pick") { S.set.model = a.dataset.m; S.modelOpen = false; saveSet(); render(); }
    else if (act === "eye") { var inp = a.parentNode.querySelector("input"); inp.type = inp.type === "password" ? "text" : "password"; }
    else if (act === "test") runTest();
    else if (act === "diag") runDiag();
    else if (act === "copydiag") copyText(S.diagText || "").then(function () { toast("已复制诊断结果"); }, function () { toast("复制失败"); });
    else if (act === "costs") go("cost", 0);
    else if (act === "call") {
      if (S.openCall === id) { S.openCall = null; render(); return; }
      S.openCall = id; S.callText = null; render();
      DB.get("aitext:" + id).then(function (tx) { if (S.openCall === id) { S.callText = tx || false; render(); } });
    }
    else if (act === "delcall") {
      confirmBox("删除这条", "删除后费用统计会相应减少。继续吗？").then(function (ok) { if (ok) delLogs([id]).then(function () { S.openCall = null; render(); }); });
    }
    else if (act === "delgroupai") {
      var gids = S.ailog.filter(function (l) { return String(l.rid) === id; }).map(function (l) { return l.id; });
      confirmBox("删除解读", "将删除这个快照名下的 " + gids.length + " 条解读记录，费用统计会相应减少。继续吗？").then(function (ok) { if (ok) delLogs(gids).then(function () { render(); }); });
    }
    else if (act === "clearcost") {
      confirmBox("清空费用记录", "所有解读记录和费用统计都会删除，快照不受影响。继续吗？").then(function (ok) { if (ok) delLogs(S.ailog.map(function (l) { return l.id; })).then(function () { toast("已清空"); render(); }); });
    }
    else if (act === "store") { go("store", 0); refreshStore(); }
    else if (act === "clearcache") clearCache(false);
    else if (act === "cleanspec") openCleanSpec();
    else if (act === "cleanallm") openCleanAll();
    else if (act === "cleanall") cleanAll(a.dataset.n === "1");
    else if (act === "delold") delOld(a.dataset.k, +a.dataset.d);
    else if (act === "delsnap") {
      confirmBox("删除快照", "删除这个快照（它名下的解读和费用记录会保留）。继续吗？").then(function (ok) { if (ok) delSnapshots([+id]).then(function () { openCleanSpec(); refreshStore(); }); });
    }
    else if (act === "delnote") { delete S.notes[id]; saveNotes().then(refreshIndexMeta).then(function () { render(); refreshStore(); }); }
    else if (act === "clearnotes") {
      confirmBox("清空备注", "所有快照备注都会删除。继续吗？").then(function (ok) { if (ok) { S.notes = {}; saveNotes().then(refreshIndexMeta).then(function () { render(); refreshStore(); }); } });
    }
    else if (act === "mclose") closeModal();
  }
  function onInput(e) {
    var t = e.target, k = t.dataset && t.dataset.k;
    if (!k || k === "provider") return;
    if (k === "modelQ") { S.modelQ = t.value; var ml = S.viewEl.querySelector(".ur-ml"); if (ml) ml.innerHTML = modelList(); return; }
    if (k.indexOf("price.") === 0) { S.set.price[k.slice(6)] = t.value.trim(); saveSet(); return; }
    if (k === "temperature") { S.set.temperature = Math.round(parseFloat(t.value) * 10) / 10; var tv = S.viewEl.querySelector(".ur-tv"); if (tv) tv.textContent = S.set.temperature.toFixed(1); }
    else S.set[k] = t.value.trim();
    saveSet();
  }
  function onChange(e) {
    var t = e.target;
    if (t.dataset && t.dataset.k === "provider") { S.set.provider = t.value; S.models = []; S.modelOpen = false; saveSet(); render(); }
  }

  // ---------- 样式 ----------
  var CSS = `
& {--bg:#fbfbfa;--ink:#1c1c1c;--mut:#8b8b88;--hair:#e8e8e5;--fill:#f0f0ee;--add:#2e7d4f;--del:#b73a3a;--dot:#e0443e;position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:var(--bg);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue","Noto Sans SC",sans-serif;-webkit-font-smoothing:antialiased;-webkit-tap-highlight-color:transparent}
& *{box-sizing:border-box}
& button{font:inherit;color:inherit;background:none;border:0;padding:0;margin:0;cursor:pointer;-webkit-appearance:none}
& .ur-view{display:flex;flex-direction:column;flex:1 1 auto;min-height:0}
& .ur-hd{flex:0 0 auto;display:flex;align-items:center;gap:6px;padding:12px 10px 6px}
& .ur-ic{flex:0 0 38px;width:38px;height:38px;display:flex;align-items:center;justify-content:center;border-radius:50%}
& .ur-ic svg{width:22px;height:22px}
& .ur-tt{flex:1;min-width:0;text-align:center;font-weight:600;font-size:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
& .ur-body{flex:1 1 auto;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:0 22px 32px}
& .ur-hero{padding:12px 0 24px;border-bottom:1px solid var(--hair)}
& .ur-k{font-size:13px;color:var(--mut)}
& .ur-build{margin:6px 0 2px;font-size:30px;font-weight:300;letter-spacing:-.02em;line-height:1.2;font-variant-numeric:tabular-nums;word-break:break-word}
& .ur-note{margin-top:6px;font-size:12.5px;line-height:1.6;color:var(--mut)}
& .ur-st{display:flex;align-items:center;gap:14px;margin-top:20px}
& .ur-status{flex:1;min-width:0;font-size:13px;line-height:1.6;color:#5d5d5a}
& .ur-btn{flex:0 0 auto;height:36px;padding:0 18px;border-radius:18px;background:var(--ink);color:#fff;font-size:14px;font-weight:500}
& .ur-btn[disabled]{opacity:.4}
& .ur-btn.ghost{background:var(--fill);color:var(--ink)}
& .ur-btn.wide{display:block;width:100%;height:46px;border-radius:23px;margin-top:12px}
& .ur-sec{margin:26px 0 6px;font-size:13px;color:var(--mut)}
& .ur-empty,& .ur-para{margin:14px 0;font-size:14px;color:#5d5d5a;line-height:1.75}
& .ur-row{display:flex;align-items:center;gap:12px;width:100%;padding:14px 0;text-align:left;border-bottom:1px solid var(--hair)}
& .ur-ch{flex:0 0 18px;width:18px;height:18px;color:#b9b9b5}
& .ur-ch svg{width:18px;height:18px;display:block}
& .ur-dot{flex:0 0 7px;height:7px;border-radius:50%;background:#bdbdb9}
& .ur-dot.on{background:var(--dot)}
& .ur-dot.off{background:transparent;box-shadow:inset 0 0 0 1px #c8c8c4}
& .ur-rm{flex:1;min-width:0}
& .ur-rm b{display:block;font-weight:500;font-size:15px;font-variant-numeric:tabular-nums}
& .ur-rm small{display:block;margin-top:2px;font-size:12.5px;color:var(--mut)}
& .ur-rm small.ur-rn{color:#6a6a66}
& .ur-row time{flex:0 0 auto;font-size:12px;color:var(--mut);font-variant-numeric:tabular-nums}
& .ur-meta{margin:4px 0 0;font-size:13px;color:var(--mut);line-height:1.7}
& .ur-nt{margin:8px 0 0;font-size:13.5px;line-height:1.7;color:#5d5d5a}
& .ur-nt .ur-link{margin-left:6px}
& .ur-grp{margin:16px 0 2px;font-size:12px;color:var(--mut)}
& .ur-it{padding:11px 0;border-bottom:1px solid var(--hair)}
& .ur-it-t{display:flex;gap:10px;align-items:baseline}
& .ur-sg{flex:0 0 14px;font-style:normal;font-weight:600;text-align:center}
& .ur-sg.add{color:var(--add)}
& .ur-sg.del{color:var(--del)}
& .ur-it-t span{flex:1;min-width:0;word-break:break-word}
& .ur-near{margin:3px 0 0 24px;font-size:12px;color:var(--mut);word-break:break-word}
& .ur-code{display:none;margin:8px 0 0 24px;padding:10px 12px;border-radius:10px;background:var(--fill);font:11.5px/1.6 ui-monospace,Menlo,monospace;color:#444;white-space:pre-wrap;word-break:break-all;-webkit-user-select:text;user-select:text}
& .ur-it.open .ur-code{display:block}
& .ur-more{display:block;margin:12px 0 0;font-size:13px;text-decoration:underline;text-underline-offset:3px}
& .ur-file{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:9px 0;border-bottom:1px solid var(--hair);font-size:13px}
& .ur-file span{min-width:0;word-break:break-all}
& .ur-file em{flex:0 0 auto;font-style:normal;color:var(--mut)}
& .ur-ai{padding:2px 0 8px;border-bottom:1px solid var(--hair);-webkit-user-select:text;user-select:text}
& .ur-ai h5{margin:14px 0 4px;font-size:14px;font-weight:600}
& .ur-ai p{margin:0 0 6px;font-size:14.5px;line-height:1.75}
& .ur-aim{margin-top:4px;font-size:12px;color:var(--mut)}
& .ur-tip{margin:10px 0 0;font-size:12px;line-height:1.6;color:var(--mut)}
& .ur-c{text-align:center}
& .ur-foot{margin-top:30px;text-align:center}
& .ur-link{font-size:13px;color:var(--mut);text-decoration:underline;text-underline-offset:3px}
& .ur-link.danger{color:var(--del)}
& .ur-gt{display:flex;justify-content:space-between;align-items:baseline;gap:10px;margin:26px 0 2px}
& .ur-gt b{font-size:15px;font-weight:500;font-variant-numeric:tabular-nums}
& .ur-gt span{flex:0 0 auto;font-size:12.5px;color:var(--mut)}
& .ur-call{border-bottom:1px solid var(--hair)}
& .ur-call-h{display:block;width:100%;padding:12px 0;text-align:left}
& .ur-call-t{display:flex;justify-content:space-between;gap:10px;font-size:14px}
& .ur-call-t span{min-width:0;word-break:break-all}
& .ur-call-t b{flex:0 0 auto;font-weight:500;font-variant-numeric:tabular-nums}
& .ur-call-h small{display:block;margin-top:3px;font-size:12px;line-height:1.6;color:var(--mut)}
& .ur-call-b{padding:0 0 14px}
& .ur-call-b pre,& .ur-sh-bd pre{margin:6px 0 0;padding:12px;border-radius:12px;background:var(--fill);font:11.5px/1.6 ui-monospace,Menlo,monospace;white-space:pre-wrap;word-break:break-all;max-height:260px;overflow:auto;-webkit-user-select:text;user-select:text}
& .ur-sr{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 0;border-bottom:1px solid var(--hair)}
& .ur-sr b{display:block;font-weight:500;font-size:15px}
& .ur-sr small{display:block;margin-top:2px;font-size:12px;line-height:1.5;color:var(--mut)}
& .ur-sr em{flex:0 0 auto;font-style:normal;font-variant-numeric:tabular-nums}
& .ur-sr > div{min-width:0}
& .ur-pills{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
& .ur-pill{height:34px;padding:0 14px;border-radius:17px;background:var(--fill);font-size:13px}
& .ur-f{padding:20px 0;border-bottom:1px solid var(--hair)}
& .ur-lb{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px;font-size:12px;font-weight:600;letter-spacing:.06em;color:#55554f}
& .ur-gap{margin-top:18px}
& .ur-gap2{margin-top:12px}
& .ur-tv{font-weight:300;font-size:30px;line-height:1;letter-spacing:0;color:var(--ink);font-variant-numeric:tabular-nums}
& .ur-in{display:block;width:100%;height:52px;padding:0 16px;border:0;border-radius:14px;background:var(--fill);font-size:16px;color:var(--ink);outline:0;-webkit-appearance:none;appearance:none}
& .ur-in.mono{font-family:ui-monospace,Menlo,monospace;font-size:15px}
& .ur-in:focus{box-shadow:inset 0 0 0 1.5px var(--ink)}
& .ur-q{margin-top:10px;height:44px;font-size:15px}
& .ur-ta{display:block;width:100%;min-height:120px;padding:14px 16px;border:0;border-radius:14px;background:var(--fill);font:16px/1.6 inherit;color:var(--ink);outline:0;resize:none;-webkit-appearance:none}
& .ur-mbtns{display:flex;gap:10px;margin-top:14px}
& .ur-mbtns .ur-btn{flex:1;height:46px;border-radius:23px}
& .ur-sel{position:relative;display:flex;align-items:center;gap:10px;padding:13px 16px;border-radius:14px;background:var(--fill)}
& .ur-sel div{flex:1;min-width:0}
& .ur-sel b{display:block;font-size:17px;font-weight:500}
& .ur-sel small{display:block;margin-top:2px;font:11px/1.4 ui-monospace,Menlo,monospace;letter-spacing:.08em;color:var(--mut)}
& .ur-sel svg{flex:0 0 18px;width:18px;height:18px;color:var(--mut)}
& .ur-sel select{position:absolute;inset:0;width:100%;height:100%;opacity:0;font-size:16px}
& .ur-seg{display:flex;padding:3px;border-radius:14px;background:var(--fill)}
& .ur-seg button{flex:1;height:40px;border-radius:11px;font-size:15px;color:var(--mut)}
& .ur-seg button.on{background:#fff;color:var(--ink);font-weight:500;box-shadow:0 1px 3px rgba(0,0,0,.08)}
& .ur-mini{display:flex;align-items:center;gap:6px;height:30px;padding:0 12px;border-radius:15px;background:var(--fill);font-size:12.5px;font-weight:600;letter-spacing:0}
& .ur-mini[disabled]{opacity:.5}
& .ur-mini svg{width:14px;height:14px}
& .ur-ml{max-height:240px;overflow-y:auto;margin-top:6px}
& .ur-ml:empty{display:none}
& .ur-mi{display:block;width:100%;padding:11px 4px;text-align:left;font-size:14px;border-bottom:1px solid var(--hair);word-break:break-all}
& .ur-pw{position:relative}
& .ur-pw .ur-in{padding-right:52px}
& .ur-pw button{position:absolute;right:7px;top:7px;width:38px;height:38px;display:flex;align-items:center;justify-content:center;color:var(--mut)}
& .ur-pw svg{width:20px;height:20px}
& .ur-rg{display:block;width:100%;height:28px;margin:4px 0 0;background:transparent;-webkit-appearance:none;appearance:none}
& .ur-rg::-webkit-slider-runnable-track{height:4px;border-radius:2px;background:#e2e2df}
& .ur-rg::-webkit-slider-thumb{-webkit-appearance:none;width:26px;height:26px;margin-top:-11px;border-radius:50%;background:var(--ink)}
& .ur-rg::-moz-range-track{height:4px;border-radius:2px;background:#e2e2df}
& .ur-rg::-moz-range-thumb{width:26px;height:26px;border:0;border-radius:50%;background:var(--ink)}
& .ur-ends{display:flex;justify-content:space-between;margin-top:6px;font:11px ui-monospace,Menlo,monospace;color:#b0b0ac}
& .ur-line{display:flex;align-items:center;justify-content:space-between;gap:16px}
& .ur-line .ur-lb{margin:0}
& .ur-desc{margin-top:6px;font-size:13px;line-height:1.6;color:var(--mut)}
& .ur-sw{position:relative;flex:0 0 54px;width:54px;height:32px;border-radius:16px;background:#d6d6d2;transition:background .2s}
& .ur-sw::after{content:"";position:absolute;left:3px;top:3px;width:26px;height:26px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.2);transition:transform .2s}
& .ur-sw.on{background:var(--ink)}
& .ur-sw.on::after{transform:translateX(22px)}
& .ur-api.dim{opacity:.35;pointer-events:none}
& .ur-ver{margin:30px 0 0;text-align:center;font-size:12px;line-height:1.7;color:#b0b0ac}
& .ur-modal{position:absolute;inset:0;z-index:30}
& .ur-mask{position:absolute;inset:0;background:rgba(0,0,0,.3)}
& .ur-sheet{position:absolute;left:0;right:0;bottom:0;max-height:86%;display:flex;flex-direction:column;background:var(--bg);border-radius:20px 20px 0 0;padding-bottom:env(safe-area-inset-bottom)}
& .ur-sh-hd{display:flex;align-items:center;justify-content:space-between;padding:12px 10px 0 22px;font-size:16px}
& .ur-sh-bd{flex:1 1 auto;min-height:0;overflow-y:auto;padding:0 22px 26px}
& .ur-ok{margin:6px 0 0;color:var(--add)}
& .ur-bad{margin:6px 0 0;color:var(--del);word-break:break-word}
@media (prefers-reduced-motion:reduce){& .ur-sw,& .ur-sw::after{transition:none}}
`.replace(/&/g, ".roche-plugin-update-radar");

  var ICON = "data:image/svg+xml;utf8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" rx="28" fill="#1c1c1c"/><circle cx="60" cy="60" r="36" fill="none" stroke="#fff" stroke-opacity=".3" stroke-width="3"/><circle cx="60" cy="60" r="19" fill="none" stroke="#fff" stroke-opacity=".3" stroke-width="3"/><path d="M60 60V24a36 36 0 0 1 31.2 18z" fill="#fff" fill-opacity=".9"/><circle cx="80" cy="44" r="5.5" fill="#e0443e"/></svg>');

  window.RochePlugin.register({
    id: "roche-update-radar",
    name: "Roche 更新雷达",
    version: VER,
    apps: [{
      id: "roche-update-radar-home",
      name: "更新雷达",
      icon: "radar",
      iconImage: ICON,
      async mount(container, roche) {
        var old = document.getElementById("ur-css");
        if (old) old.remove();
        var st = document.createElement("style");
        st.id = "ur-css"; st.textContent = CSS;
        document.head.appendChild(st);
        S = { roche: roche, alive: true, view: "home", meta: {}, index: [], ailog: [], notes: {}, rec: null, recLast: null, oldTexts: null, store: null, limits: {}, scroll: {}, set: mergeSet(null), models: [], modelOpen: false, modelQ: "", checking: false, prog: "", err: "", aiBusy: false, aiLive: "", openCall: null, callText: null };
        var root = document.createElement("div");
        root.className = "roche-plugin-update-radar";
        root.innerHTML = '<div class="ur-view"></div>';
        container.replaceChildren(root);
        S.root = root; S.viewEl = root.firstChild;
        root.addEventListener("click", onClick);
        root.addEventListener("input", onInput);
        root.addEventListener("change", onChange);
        render();
        var me = S;
        try { var saved = await roche.storage.get("settings"); if (saved) me.set = mergeSet(saved); } catch (e) {}
        try {
          me.meta = (await DB.get("meta")) || {};
          me.index = (await DB.get("index")) || [];
          me.ailog = (await DB.get("ailog")) || [];
          me.notes = (await DB.get("notes")) || {};
        } catch (e) { me.err = "本地数据库打不开：" + ((e && e.message) || e); }
        if (!me.alive || S !== me) return;
        render();
        runCheck();
      },
      async unmount(container) {
        if (S) {
          S.alive = false;
          if (S.ctl) S.ctl.abort();
          if (S.diagCtl) S.diagCtl.abort();
          if (S.saveT) { clearTimeout(S.saveT); try { S.roche.storage.set("settings", Object.assign({}, S.set)); } catch (e) {} }
        }
        var st = document.getElementById("ur-css");
        if (st) st.remove();
        container.replaceChildren();
      }
    }]
  });
})();
