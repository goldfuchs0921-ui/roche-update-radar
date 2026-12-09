/* Roche 更新雷达 v1.0.0 — GoldFuchs & Claude
 * 每次打开时读取 Roche 网站的前端文件，提取可读文字，和上一版对比并记录。
 * 不会自动调用 AI；只有在记录页点「让 AI 解读」时才调用一次。
 * 网站地址变了只改 SITE 这一行。 */
(function () {
  "use strict";
  var VER = "1.0.0";
  var SITE = "https://melodic-alpaca-208571.netlify.app/";
  var DB_NAME = "roche-plugin-update-radar";
  var MAX_FILES = 250, MAX_ITEMS = 30000, MAX_RECORDS = 60, SHOW = 60, AI_CHARS = 24000;
  var CAT = { text: "界面文字", api: "权限与接口", css: "CSS 变量" };
  var PROV = {
    openai: { n: "OpenAI", s: "CHAT/COMPLETIONS", ep: "https://api.openai.com/v1" },
    claude: { n: "Claude", s: "MESSAGES", ep: "https://api.anthropic.com/v1" },
    gemini: { n: "Gemini", s: "GENERATE CONTENT", ep: "https://generativelanguage.googleapis.com/v1beta" }
  };
  var DEF = { useRoche: true, provider: "openai", model: "", endpoint: "", keys: "", temperature: 0.8, stream: true };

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
  var B_LIT = /Build[:：]?\s*["'`]?\s*(\d{4}[\/-]\d{1,2}[\/-]\d{1,2}[ T]\d{1,2}:\d{2}(?::\d{2})?)/;
  var ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z/g;
  var MS = /\b1[78]\d{11}\b/g;
  function okTs(t) { return t > Date.UTC(2024, 0, 1) && t < Date.now() + 86400000; }
  function tsIn(s) {
    var best = 0, m, c = 0, t;
    ISO.lastIndex = 0;
    while ((m = ISO.exec(s)) && ++c < 3000) { t = Date.parse(m[0]); if (okTs(t) && t > best) best = t; }
    MS.lastIndex = 0; c = 0;
    while ((m = MS.exec(s)) && ++c < 3000) { t = +m[0]; if (okTs(t) && t > best) best = t; }
    return best;
  }
  function findBuild(src) {
    var m = src.match(B_LIT);
    if (m) return { v: m[1].replace(/-/g, "/").replace("T", " "), rank: 3 };
    var re = /Build/g, k = 0;
    while ((m = re.exec(src)) && ++k < 60) {
      var t = tsIn(src.slice(Math.max(0, m.index - 300), m.index + 300));
      if (t) return { v: fullTime(t), ts: t, rank: 2 };
    }
    var g = tsIn(src);
    return g ? { v: fullTime(g), ts: g, rank: 1 } : null;
  }

  // ---------- 采集 ----------
  async function getText(url, sig) {
    var ctl = new AbortController(), to = setTimeout(function () { ctl.abort(); }, 25000);
    var onAbort = function () { ctl.abort(); };
    if (sig) sig.addEventListener("abort", onAbort);
    try {
      var r = await fetch(url + (url.indexOf("?") < 0 ? "?" : "&") + "_radar=" + Date.now(), { cache: "no-store", signal: ctl.signal });
      var text = await r.text();
      return { ok: r.ok, status: r.status, type: r.headers.get("content-type") || "", lm: r.headers.get("last-modified"), text: text };
    } finally { clearTimeout(to); if (sig) sig.removeEventListener("abort", onAbort); }
  }

  async function collect(base, prog, sig) {
    var snap = { at: Date.now(), files: {}, fails: [], reused: 0 };
    var idx = await getText(SITE, sig);
    if (!idx.ok) throw new Error("读取网站首页失败（" + idx.status + "）");
    var doc = new DOMParser().parseFromString(idx.text, "text/html");
    var queue = htmlRefs(doc), seen = new Set(queue), items = [];
    extractHTML(doc, items);
    snap.files[SITE] = { name: "index.html", hash: await sha(idx.text), size: idx.text.length, refs: queue.slice(), items: finish(items), build: findBuild(idx.text) };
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
    if (!best && idx.lm) { var t = Date.parse(idx.lm); if (t) best = { v: fullTime(t), ts: t, rank: 0 }; }
    snap.build = best ? best.v : "";
    snap.buildRank = best ? best.rank : -1;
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
    var kind = added.length || removed.length ? "change" : (fileMoved || base.build !== snap.build) ? "repack" : "same";
    return { kind: kind, added: added, removed: removed, files: files, total: b.size };
  }

  // ---------- 状态 ----------
  var S = null;
  function toast(m) { try { S.roche.ui.toast(m); } catch (e) { console.log(m); } }
  async function confirmBox(t, m) { try { return !!(await S.roche.ui.confirm({ title: t, message: m })); } catch (e) { return window.confirm(m); } }
  function saveSet() {
    clearTimeout(S.saveT);
    var r = S.roche, v = Object.assign({}, S.set);
    S.saveT = setTimeout(function () { try { r.storage.set("settings", v); } catch (e) {} }, 300);
  }
  function summary(r) {
    return { id: r.id, at: r.at, build: r.build, kind: r.kind, na: r.added.length, nr: r.removed.length, nf: r.files.added.length + r.files.removed.length + r.files.changed.length, unread: !!r.unread, ai: (r.ai || []).length };
  }
  async function saveRecord(rec) {
    var index = (await DB.get("index")) || [];
    await DB.set("rec:" + rec.id, rec);
    index.unshift(summary(rec));
    var drop = index.splice(MAX_RECORDS);
    for (var i = 0; i < drop.length; i++) await DB.del("rec:" + drop[i].id);
    await DB.set("index", index);
    return index;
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
      meta.build = snap.build; meta.buildRank = snap.buildRank;
      if (!base) {
        var total = itemMap(snap).size;
        var rec0 = { id: snap.at, at: snap.at, build: snap.build, kind: "baseline", stats: { texts: total, files: Object.keys(snap.files).length }, added: [], removed: [], files: { added: [], removed: [], changed: [] }, ai: [] };
        await saveRecord(rec0);
        await DB.set("baseline", snap);
        meta.lastNote = "已建立基准快照";
      } else {
        var d = compare(base, snap);
        if (d.kind === "same") meta.lastNote = "没有新变化";
        else {
          var rec = { id: snap.at, at: snap.at, build: snap.build, prevBuild: base.build || "", kind: d.kind, stats: { texts: d.total, files: Object.keys(snap.files).length }, added: d.added, removed: d.removed, files: d.files, ai: [], unread: d.kind === "change" };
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
  function sseLine(ln, p) {
    ln = ln.trim();
    if (ln.indexOf("data:") !== 0) return "";
    var d = ln.slice(5).trim();
    if (!d || d === "[DONE]") return "";
    try {
      var j = JSON.parse(d);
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
        for (var i = 0; i < lines.length; i++) full += sseLine(lines[i], p);
        if (o.onDelta) o.onDelta(full);
      }
      full += sseLine(buf, p);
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
    if (o.capture) { o.capture.preview = previewOf(q, key); o.capture.status = 0; o.capture.raw = ""; }
    try { res = await fetch(q.url, { method: "POST", headers: q.headers, body: JSON.stringify(q.body) }); }
    catch (e) { throw new Error("请求没有发出去：可能是网络不通，或这个接口不允许网页直接调用（跨域限制）"); }
    if (o.capture) o.capture.status = res.status;
    if (!res.ok) {
      var et = "";
      try { et = await res.text(); } catch (e) {}
      if (o.capture) o.capture.raw = et.slice(0, 4000);
      throw new Error("HTTP " + res.status + "：" + cut(errMsg(et), 200));
    }
    var ct = res.headers.get("content-type") || "";
    if (s.stream && res.body && /event-stream/i.test(ct)) return await readSSE(res, s.provider, o);
    var raw = await res.text();
    if (o.capture) o.capture.raw = raw.slice(0, 4000);
    var text;
    if (/^\s*data:/m.test(raw) && !/^\s*[{[]/.test(raw)) text = raw.split(/\r?\n/).map(function (l) { return sseLine(l, s.provider); }).join("");
    else { try { text = pickText(s.provider, JSON.parse(raw)); } catch (e) { throw new Error("返回内容无法解析"); } }
    if (o.onDelta) o.onDelta(text);
    return text;
  }
  async function aiCall(messages, o) {
    o = o || {};
    var s = S.set;
    if (s.useRoche) {
      if (o.capture) o.capture.preview = JSON.stringify({ 方式: "roche.ai.chat（使用 Roche 主 AI 设置）", messages: messages }, null, 2);
      var r = await S.roche.ai.chat({ messages: messages });
      var text = typeof r === "string" ? r : (r && (r.text || r.content)) || "";
      if (o.capture) { o.capture.status = "—"; o.capture.raw = typeof r === "string" ? r : cut(JSON.stringify(r, null, 2), 4000); }
      if (o.onDelta) o.onDelta(text);
      return { text: String(text), via: "Roche 主 AI" };
    }
    var keys = splitKeys(s.keys);
    if (!keys.length) throw new Error("没有填写 API 密钥");
    if (!s.model) throw new Error("没有填写模型");
    var last;
    for (var i = 0; i < keys.length; i++) {
      try {
        var t = await callOnce(s, keys[i], messages, o);
        if (o.capture) o.capture.keyNo = i + 1;
        return { text: t, via: PROV[s.provider].n + " " + s.model };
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
    var L = ["上一版 Build：" + (r.prevBuild || "未知"), "这一版 Build：" + (r.build || "未知"), ""];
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
      if (!String(res.text).trim()) throw new Error("AI 没有返回内容");
      r.ai = [{ at: Date.now(), via: res.via, text: res.text, cut: d.cut }].concat(r.ai || []).slice(0, 5);
      await DB.set("rec:" + r.id, r);
      await updateIndex(r);
    } catch (e) { toast("AI 调用失败：" + ((e && e.message) || e)); }
    S.aiBusy = false; S.aiLive = "";
    if (S.alive) render();
  }

  async function runTest() {
    var info = {}, t0 = Date.now(), m = openModal("连接测试", '<p class="ur-tip">正在发送请求…</p>');
    var ok = true, text = "", err = "";
    try { text = (await aiCall([{ role: "user", content: "这是一条连接测试，请只回复：OK" }], { maxTokens: 32, capture: info })).text; }
    catch (e) { ok = false; err = (e && e.message) || String(e); }
    if (!S.alive || S.modal !== m) return;
    var sec = (Date.now() - t0) / 1000;
    var h = '<div class="ur-sec">结果</div><p class="' + (ok ? "ur-ok" : "ur-bad") + '">' + (ok ? "连接成功" : "连接失败：" + esc(err)) + "</p>";
    h += '<p class="ur-tip">状态 ' + esc(info.status == null ? "—" : info.status) + "，用时 " + sec.toFixed(1) + " 秒" + (info.keyNo ? "，用的是第 " + info.keyNo + " 个密钥" : "") + "</p>";
    if (ok) h += '<div class="ur-sec">回复内容</div><pre>' + esc(text || "（空）") + "</pre>";
    if (info.preview) h += '<div class="ur-sec">请求预览</div><pre>' + esc(info.preview) + "</pre>";
    if (info.raw) h += '<div class="ur-sec">原始响应</div><pre>' + esc(info.raw) + "</pre>";
    m.querySelector(".ur-sh-bd").innerHTML = h;
  }

  // ---------- 界面 ----------
  var IC = {
    back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>',
    gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h9M19 7h1M4 17h3M13 17h7"/><circle cx="16" cy="7" r="2.4"/><circle cx="10" cy="17" r="2.4"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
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
    if (m.buildRank === 1) return '<div class="ur-note">代码里没找到明确的 Build 标记，这个时间是推测的</div>';
    if (m.buildRank === 0) return '<div class="ur-note">没读到 Build 时间，这是服务器上的文件时间</div>';
    if (!m.build) return '<div class="ur-note">没读到 Build 时间</div>';
    return "";
  }
  function homeHtml() {
    var m = S.meta || {};
    var h = header("更新雷达", "close", { a: "settings", l: "设置", i: IC.gear }) + '<div class="ur-body">';
    h += '<section class="ur-hero"><div class="ur-k">Roche 当前版本</div><div class="ur-build">' + (m.build ? "Build " + esc(m.build) : "—") + "</div>" + buildNote(m) +
      '<div class="ur-st"><span class="ur-status">' + esc(statusText()) + '</span><button class="ur-btn" data-a="check"' + (S.checking ? " disabled" : "") + ">" + (S.checking ? "检查中" : "立即检查") + "</button></div></section>";
    h += '<div class="ur-sec">更新记录</div>';
    if (!S.index.length) h += '<p class="ur-empty">还没有记录。第一次检查会建立基准快照，之后作者每次更新，这里都会多一条。</p>';
    else S.index.forEach(function (r) { h += rowHtml(r); });
    return h + "</div>";
  }
  function rowHtml(r) {
    var sub = r.kind === "baseline" ? "基准快照" : r.kind === "repack" ? "重新打包，无可见变化" : "新增 " + r.na + " 条，删除 " + r.nr + " 条";
    if (r.ai) sub += "，已有 AI 解读";
    var dot = r.unread ? "on" : r.kind === "change" ? "" : "off";
    return '<button class="ur-row" data-a="open" data-id="' + r.id + '"><i class="ur-dot ' + dot + '"></i><div class="ur-rm"><b>' + esc(r.build ? "Build " + r.build : "未读到 Build 时间") + "</b><small>" + esc(sub) + "</small></div><time>" + shortTime(r.at) + "</time></button>";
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
  function aiBlock(a) {
    return '<div class="ur-ai"><div class="ur-aim">' + esc(a.via) + "，" + shortTime(a.at) + (a.cut ? "，记录太长，只发送了前一部分" : "") + "</div>" + aiFmt(a.text) + "</div>";
  }
  function aiSection(r) {
    if (!(r.added || []).length && !(r.removed || []).length) return "";
    var s = S.set, list = r.ai || [], via = s.useRoche ? "Roche 主 AI" : PROV[s.provider].n + (s.model ? " " + s.model : "");
    var h = '<div class="ur-sec">AI 解读</div>';
    if (S.aiBusy) h += '<div class="ur-ai live">' + aiFmt(S.aiLive || "正在等待回复…") + "</div>";
    else if (list.length) h += aiBlock(list[0]);
    h += '<p class="ur-tip">AI 只能根据上面的原始记录推测，说法不一定准确，一切以原始记录为准。</p>';
    h += '<button class="ur-btn wide" data-a="ai"' + (S.aiBusy ? " disabled" : "") + ">" + (S.aiBusy ? "解读中" : list.length ? "重新解读" : "让 AI 解读这次变化") + "</button>";
    h += '<p class="ur-tip ur-c">会调用 1 次 AI（' + esc(via) + "）</p>";
    if (list.length > 1 && !S.aiBusy) h += '<details class="ur-old"><summary>之前的解读 ' + (list.length - 1) + " 次</summary>" + list.slice(1).map(aiBlock).join("") + "</details>";
    return h;
  }
  function recHtml() {
    var r = S.rec;
    if (!r) return header("更新记录", "home") + '<div class="ur-body"><p class="ur-empty">读取中…</p></div>';
    var h = header(r.build ? "Build " + r.build : "更新记录", "home") + '<div class="ur-body">';
    h += '<p class="ur-meta">' + (r.kind !== "baseline" ? "从 " + esc(r.prevBuild || "未知版本") + "<br>到 " + esc(r.build || "未知版本") + "<br>" : "") + "检查于 " + esc(fullTime(r.at)) + "</p>";
    if (r.kind === "baseline") {
      return h + '<p class="ur-para">这是第一次检查建立的基准快照，收录了 ' + r.stats.texts + " 条文字、" + r.stats.files + " 个文件。作者下次更新后，插件会拿新版本和它对比。</p></div>";
    }
    if (r.kind === "repack") h += '<p class="ur-para">网站文件重新生成了，但提取出的文字没有增减。可能是改了代码逻辑、修了问题，或者只是重新发布；这类改动从界面文字上看不出来。</p>';
    h += diffSection(r, "added", "新增") + diffSection(r, "removed", "删除") + filesSection(r) + aiSection(r);
    h += '<div class="ur-foot"><button class="ur-link" data-a="copy">复制原始记录</button></div>';
    return h + "</div>";
  }
  function sw(k, on) { return '<button class="ur-sw' + (on ? " on" : "") + '" data-a="sw" data-k="' + k + '" aria-pressed="' + !!on + '"></button>'; }
  function modelList() {
    if (!S.modelOpen || !S.models.length) return "";
    var q = (S.modelQ || "").toLowerCase();
    var list = S.models.filter(function (m) { return !q || m.toLowerCase().indexOf(q) >= 0; });
    if (!list.length) return '<p class="ur-tip">没有匹配的模型</p>';
    return list.slice(0, 300).map(function (m) { return '<button class="ur-mi" data-a="pick" data-m="' + esc(m) + '">' + esc(m) + "</button>"; }).join("");
  }
  function setHtml() {
    var s = S.set, p = PROV[s.provider] || PROV.openai;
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
    h += '<div class="ur-f"><div class="ur-line"><div><div class="ur-lb">连接测试</div><div class="ur-desc">使用当前配置发送真实请求，并在弹窗中查看请求预览和响应详情。</div></div><button class="ur-btn ghost" data-a="test">测试</button></div></div>';
    h += '<div class="ur-f"><div class="ur-lb">数据 / DATA</div><div class="ur-desc">已保存 ' + S.index.length + " 条更新记录。记录存在插件自己的数据库里，卸载插件时不一定会被清掉，不需要时可以在这里清空。</div>" +
      '<button class="ur-link danger ur-gap2" data-a="clear">清空所有记录</button></div>';
    h += '<p class="ur-ver">Roche 更新雷达 v' + VER + "<br>GoldFuchs &amp; Claude</p>";
    return h + "</div>";
  }

  function render(top) {
    if (!S || !S.alive) return;
    var b = S.viewEl.querySelector(".ur-body"), st = b ? b.scrollTop : 0;
    S.viewEl.innerHTML = S.view === "home" ? homeHtml() : S.view === "rec" ? recHtml() : setHtml();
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

  async function openRec(id) {
    S.rec = null; S.limits = {};
    go("rec", 0);
    var r = null;
    try { r = await DB.get("rec:" + id); } catch (e) {}
    if (!S.alive || S.view !== "rec") return;
    if (!r) { toast("这条记录读取失败"); go("home"); return; }
    S.rec = r;
    if (r.unread) { r.unread = false; try { await DB.set("rec:" + r.id, r); await updateIndex(r); } catch (e) {} }
    render(0);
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
  async function clearAll() {
    if (!(await confirmBox("清空所有记录", "所有更新记录、AI 解读和基准快照都会删除，下次检查会重新建立基准。设置会保留。继续吗？"))) return;
    try { await DB.clear(); S.index = []; S.meta = {}; toast("已清空"); } catch (e) { toast("清空失败：" + e.message); }
    render();
  }

  function onClick(e) {
    var a = e.target.closest("[data-a]");
    if (!a || !S.root.contains(a)) return;
    var act = a.dataset.a;
    if (act === "close") { try { S.roche.ui.closeApp(); } catch (x) {} }
    else if (act === "settings") go("set", 0);
    else if (act === "home") { S.modelOpen = false; go("home"); }
    else if (act === "check") runCheck();
    else if (act === "open") openRec(+a.dataset.id);
    else if (act === "code") { if (!e.target.closest("pre")) a.classList.toggle("open"); }
    else if (act === "more") { var k = a.dataset.k; if (k === "files") S.limits.files = 1; else S.limits[k] = (S.limits[k] || SHOW) + SHOW; render(); }
    else if (act === "ai") runAI();
    else if (act === "copy") { if (S.rec) copyText(diffText(S.rec, Infinity).s).then(function () { toast("已复制原始记录"); }, function () { toast("复制失败"); }); }
    else if (act === "sw") { var key = a.dataset.k; S.set[key] = !S.set[key]; saveSet(); render(); }
    else if (act === "models") { if (!S.modelBusy) fetchModels(); }
    else if (act === "pick") { S.set.model = a.dataset.m; S.modelOpen = false; saveSet(); render(); }
    else if (act === "eye") { var inp = a.parentNode.querySelector("input"); inp.type = inp.type === "password" ? "text" : "password"; }
    else if (act === "test") runTest();
    else if (act === "clear") clearAll();
    else if (act === "mclose") closeModal();
  }
  function onInput(e) {
    var t = e.target, k = t.dataset && t.dataset.k;
    if (!k || k === "provider") return;
    if (k === "modelQ") { S.modelQ = t.value; var ml = S.viewEl.querySelector(".ur-ml"); if (ml) ml.innerHTML = modelList(); return; }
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
& .ur-note{margin-top:6px;font-size:12.5px;color:var(--mut)}
& .ur-st{display:flex;align-items:center;gap:14px;margin-top:20px}
& .ur-status{flex:1;min-width:0;font-size:13px;line-height:1.6;color:#5d5d5a}
& .ur-btn{flex:0 0 auto;height:36px;padding:0 18px;border-radius:18px;background:var(--ink);color:#fff;font-size:14px;font-weight:500}
& .ur-btn[disabled]{opacity:.4}
& .ur-btn.ghost{background:var(--fill);color:var(--ink)}
& .ur-btn.wide{display:block;width:100%;height:46px;border-radius:23px;margin-top:14px}
& .ur-sec{margin:26px 0 6px;font-size:13px;color:var(--mut)}
& .ur-empty,& .ur-para{margin:14px 0;font-size:14px;color:#5d5d5a;line-height:1.75}
& .ur-row{display:flex;align-items:center;gap:12px;width:100%;padding:14px 0;text-align:left;border-bottom:1px solid var(--hair)}
& .ur-dot{flex:0 0 7px;height:7px;border-radius:50%;background:#bdbdb9}
& .ur-dot.on{background:var(--dot)}
& .ur-dot.off{background:transparent;box-shadow:inset 0 0 0 1px #c8c8c4}
& .ur-rm{flex:1;min-width:0}
& .ur-rm b{display:block;font-weight:500;font-size:15px;font-variant-numeric:tabular-nums}
& .ur-rm small{display:block;margin-top:2px;font-size:12.5px;color:var(--mut)}
& .ur-row time{flex:0 0 auto;font-size:12px;color:var(--mut);font-variant-numeric:tabular-nums}
& .ur-meta{margin:4px 0 0;font-size:13px;color:var(--mut);line-height:1.7}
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
& .ur-file{display:flex;justify-content:space-between;gap:12px;padding:9px 0;border-bottom:1px solid var(--hair);font-size:13px}
& .ur-file span{min-width:0;word-break:break-all}
& .ur-file em{flex:0 0 auto;font-style:normal;color:var(--mut)}
& .ur-ai{padding:2px 0 8px;border-bottom:1px solid var(--hair);-webkit-user-select:text;user-select:text}
& .ur-ai h5{margin:14px 0 4px;font-size:14px;font-weight:600}
& .ur-ai p{margin:0 0 6px;font-size:14.5px;line-height:1.75}
& .ur-aim{margin-top:4px;font-size:12px;color:var(--mut)}
& .ur-tip{margin:10px 0 0;font-size:12px;line-height:1.6;color:var(--mut)}
& .ur-c{text-align:center}
& .ur-old{margin-top:20px}
& .ur-old summary{font-size:13px;color:var(--mut)}
& .ur-foot{margin-top:30px;text-align:center}
& .ur-link{font-size:13px;color:var(--mut);text-decoration:underline;text-underline-offset:3px}
& .ur-link.danger{color:var(--del)}
& .ur-f{padding:20px 0;border-bottom:1px solid var(--hair)}
& .ur-lb{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px;font-size:12px;font-weight:600;letter-spacing:.06em;color:#55554f}
& .ur-gap{margin-top:18px}
& .ur-gap2{margin-top:12px}
& .ur-tv{font-weight:300;font-size:30px;line-height:1;letter-spacing:0;color:var(--ink);font-variant-numeric:tabular-nums}
& .ur-in{display:block;width:100%;height:52px;padding:0 16px;border:0;border-radius:14px;background:var(--fill);font-size:16px;color:var(--ink);outline:0;-webkit-appearance:none;appearance:none}
& .ur-in.mono{font-family:ui-monospace,Menlo,monospace;font-size:15px}
& .ur-in:focus{box-shadow:inset 0 0 0 1.5px var(--ink)}
& .ur-q{margin-top:10px;height:44px;font-size:15px}
& .ur-sel{position:relative;display:flex;align-items:center;gap:10px;padding:13px 16px;border-radius:14px;background:var(--fill)}
& .ur-sel div{flex:1;min-width:0}
& .ur-sel b{display:block;font-size:17px;font-weight:500}
& .ur-sel small{display:block;margin-top:2px;font:11px/1.4 ui-monospace,Menlo,monospace;letter-spacing:.08em;color:var(--mut)}
& .ur-sel svg{flex:0 0 18px;width:18px;height:18px;color:var(--mut)}
& .ur-sel select{position:absolute;inset:0;width:100%;height:100%;opacity:0;font-size:16px}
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
& .ur-sh-bd pre{margin:6px 0 0;padding:12px;border-radius:12px;background:var(--fill);font:11.5px/1.6 ui-monospace,Menlo,monospace;white-space:pre-wrap;word-break:break-all;max-height:260px;overflow:auto;-webkit-user-select:text;user-select:text}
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
        S = { roche: roche, alive: true, view: "home", meta: {}, index: [], rec: null, limits: {}, scroll: {}, set: Object.assign({}, DEF), models: [], modelOpen: false, modelQ: "", checking: false, prog: "", err: "", aiBusy: false, aiLive: "" };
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
        try { var saved = await roche.storage.get("settings"); if (saved) me.set = Object.assign({}, DEF, saved); } catch (e) {}
        try { me.meta = (await DB.get("meta")) || {}; me.index = (await DB.get("index")) || []; }
        catch (e) { me.err = "本地数据库打不开：" + ((e && e.message) || e); }
        if (!me.alive || S !== me) return;
        render();
        runCheck();
      },
      async unmount(container) {
        if (S) {
          S.alive = false;
          if (S.ctl) S.ctl.abort();
          if (S.saveT) { clearTimeout(S.saveT); try { S.roche.storage.set("settings", Object.assign({}, S.set)); } catch (e) {} }
        }
        var st = document.getElementById("ur-css");
        if (st) st.remove();
        container.replaceChildren();
      }
    }]
  });
})();
