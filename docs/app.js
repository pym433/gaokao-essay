/* app.js — 山东高考作文助手（纯静态版：知识库在浏览器本地检索，DeepSeek 由浏览器直连） */
(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const SAMPLES = {
    ai: "阅读下面的材料，根据要求写作。\n\n随着互联网的普及、人工智能的应用，越来越多的问题能很快得到答案。那么，我们的问题是否会越来越少？\n\n以上材料引发了你怎样的联想和思考？请写一篇文章。\n\n要求：选准角度，确定立意，明确文体，自拟标题；不要套作，不得抄袭；不得泄露个人信息；不少于800字。",
    bianjie: "阅读下面的材料，根据要求写作。\n\n有人说，当一个人向你树立边界时，其实是在想方设法地把你留在他的生命里。\n\n对此，你怎么看？请写一篇文章，谈谈你的认识与思考。\n\n要求：选准角度，确定立意，明确文体，自拟标题；不要套作，不得抄袭；不得泄露个人信息；不少于800字。",
    shidai: "阅读下面的材料，根据要求写作。\n\n时代在变，青年如何找到自己的位置？\n\n以上材料引发了你怎样的联想和思考？请写一篇文章。\n\n要求：选准角度，确定立意，明确文体，自拟标题；不要套作，不得抄袭；不得泄露个人信息；不少于800字。",
  };

  const CFG_KEY = "gaokao_essay_cfg_v1";
  const DEFAULT_CFG = {
    api_key: "",
    base_url: "https://api.deepseek.com",
    model: "deepseek-chat",
    temperature: 1.1,
  };

  const state = {
    generating: false,
    rawEssay: "",
    searchKind: "",
    cfg: null,
    kb: null,
    kbReady: false,
    kbError: "",
  };

  // Key 等设置只保存在访问者自己的浏览器里（localStorage）
  function loadLocalCfg() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(CFG_KEY) || "{}") || {}; } catch (e) { saved = {}; }
    const cfg = { ...DEFAULT_CFG };
    if (typeof saved.api_key === "string") cfg.api_key = saved.api_key;
    if (typeof saved.base_url === "string" && saved.base_url) cfg.base_url = saved.base_url;
    if (typeof saved.model === "string" && saved.model) cfg.model = saved.model;
    if (saved.temperature != null && !isNaN(Number(saved.temperature))) cfg.temperature = Number(saved.temperature);
    return cfg;
  }

  function saveLocalCfg(cfg) {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) { /* 隐私模式可能不可写 */ }
    state.cfg = cfg;
  }

  function maskKey(key) {
    if (!key) return "";
    if (key.length <= 8) return "•".repeat(key.length);
    return key.slice(0, 4) + "…" + key.slice(-4);
  }

  // ------------------------------------------------------------------ 工具
  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  let toastTimer = null;
  function toast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
  }

  function pageRange(it) {
    if (!it.page_start) return "";
    if (!it.page_end || it.page_end === it.page_start) return `第${it.page_start}页`;
    return `第${it.page_start}-${it.page_end}页`;
  }

  function kindBadge(kind) {
    const label = { essay: "范文", material: "素材", method: "方法", other: "其他" }[kind] || "其他";
    return `<span class="badge ${escapeHtml(kind)}">${label}</span>`;
  }

  function withSnippet(doc, score) {
    const text = doc.text || "";
    return {
      ...doc,
      snippet: text.slice(0, 220) + (text.length > 220 ? "……" : ""),
      score,
    };
  }

  // ------------------------------------------------------------------ 知识库（浏览器本地 BM25）
  const HAN_RUN = /[一-鿿]+/g;
  const ALNUM_RUN = /[a-z0-9]+/g;

  function tokenize(text) {
    const t = String(text || "").replace(/\s+/g, " ");
    const toks = [];
    let m;
    HAN_RUN.lastIndex = 0;
    while ((m = HAN_RUN.exec(t))) {
      const run = m[0];
      for (let i = 0; i < run.length - 1; i++) toks.push(run.slice(i, i + 2));
    }
    const low = t.toLowerCase();
    ALNUM_RUN.lastIndex = 0;
    while ((m = ALNUM_RUN.exec(low))) {
      if (m[0].length >= 2) toks.push(m[0]);
    }
    return toks;
  }

  class KB {
    constructor(docs) {
      this.docs = docs;
      this.tfs = [];
      this.lens = [];
      const df = new Map();
      for (const d of docs) {
        const indexed = [d.title || "", d.section || "", d.question || "", d.text || ""].join(" ");
        const toks = tokenize(indexed);
        const tf = new Map();
        for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
        this.tfs.push(tf);
        this.lens.push(toks.length);
        for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
      }
      this.N = docs.length;
      this.avgdl = this.N ? this.lens.reduce((a, b) => a + b, 0) / this.N : 0;
      this.idf = new Map();
      for (const [t, c] of df) this.idf.set(t, Math.log((this.N - c + 0.5) / (c + 0.5) + 1));
      this.k1 = 1.5;
      this.b = 0.75;
    }

    search(query, k, kinds) {
      const qTokens = tokenize(query);
      if (!qTokens.length || !this.N) return [];
      const qTf = new Map();
      for (const t of qTokens) qTf.set(t, (qTf.get(t) || 0) + 1);
      const kindSet = kinds && kinds.length ? new Set(kinds) : null;
      const scored = [];
      for (let i = 0; i < this.docs.length; i++) {
        const doc = this.docs[i];
        if (kindSet && !kindSet.has(doc.kind)) continue;
        const tf = this.tfs[i];
        const dl = this.lens[i];
        let s = 0;
        for (const [t, qf] of qTf) {
          const f = tf.get(t);
          if (!f) continue;
          const idf = this.idf.get(t) || 0;
          s += idf * qf * (f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + this.b * dl / this.avgdl));
        }
        if (s > 0) scored.push([s, i]);
      }
      scored.sort((a, b) => b[0] - a[0]);
      const out = [];
      const seen = new Set();
      for (const [s, i] of scored) {
        const doc = this.docs[i];
        const key = [doc.source, (doc.title || "").replace(/（续\d+）$/, ""), doc.kind].join("|");
        if (doc.title && seen.has(key)) continue;
        seen.add(key);
        out.push([doc, Math.round(s * 10) / 10]);
        if (out.length >= k) break;
      }
      return out;
    }

    stats() {
      const byKind = {};
      const bySource = {};
      let totalChars = 0;
      for (const d of this.docs) {
        byKind[d.kind] = (byKind[d.kind] || 0) + 1;
        const len = (d.text || "").length;
        totalChars += len;
        const s = bySource[d.source] || (bySource[d.source] = {
          slug: d.source, title: d.source_title || d.source, chunks: 0, chars: 0, max_page: 0,
        });
        s.chunks += 1;
        s.chars += len;
        if ((d.page_end || 0) > s.max_page) s.max_page = d.page_end || 0;
      }
      return {
        total_chunks: this.docs.length,
        total_chars: totalChars,
        by_kind: byKind,
        sources: Object.values(bySource),
      };
    }
  }

  async function loadKB() {
    $("#kbStats").innerHTML = '<div class="stat-card"><div class="stat-num" style="font-size:19px;">…</div><div class="stat-label">知识库加载中</div></div>';
    try {
      const r = await fetch("corpus.jsonl", { cache: "force-cache" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const text = await r.text();
      const docs = [];
      for (const line of text.split("\n")) {
        const s = line.trim();
        if (!s) continue;
        try { docs.push(JSON.parse(s)); } catch (e) { /* skip broken line */ }
      }
      state.kb = new KB(docs);
      state.kbReady = true;
      renderKB(state.kb.stats());
    } catch (e) {
      state.kbError = e.message || String(e);
      $("#kbStats").innerHTML = `<div class="stat-card"><div class="stat-num" style="font-size:16px;">加载失败</div><div class="stat-label">${escapeHtml(state.kbError)}</div></div>`;
    }
  }

  // ------------------------------------------------------------------ 提示词（与服务器版一致）
  const BOILERPLATE = [
    "阅读下面的材料，根据要求写作", "阅读下面的材料,根据要求写作",
    "以上材料引发了你怎样的联想和思考？请写一篇文章", "以上材料引发了你怎样的联想和思考",
    "请结合材料写一篇文章", "请写一篇文章", "根据要求写作", "写一篇文章",
    "选准角度", "确定立意", "明确文体", "自拟标题",
    "不要套作", "不得抄袭", "不得泄露个人信息", "不少于800字", "不少于 800 字",
    "选好角度", "明确立意",
  ];

  function cleanQuery(topic) {
    const lines = [];
    for (const ln of String(topic || "").split(/\r?\n/)) {
      const s = ln.trim();
      if (!s) continue;
      if (s.startsWith("要求：") || s.startsWith("要求:") || s.startsWith("注意：") || s.startsWith("注意:")) continue;
      lines.push(s);
    }
    let q = lines.join(" ");
    for (const b of BOILERPLATE) q = q.split(b).join(" ");
    q = q.replace(/[，。；、：！？\s]+/g, " ").trim();
    return q || topic;
  }

  function buildSystemPrompt(wordCount, numPoints) {
    const numPointsPlus = Math.min(numPoints + 1, 8);
    return `你是一名资深山东高考语文阅卷专家，也是培养出众多高分作文的语文老师。你的任务：根据用户给出的作文题目，写一篇符合山东高考（新高考I卷／新课标I卷）阅卷偏好、达到一类文上档水准的考场议论文。

【山东高考作文倾向】
1. 审题精准：抓住材料中的核心词、限定词、关系词，紧扣任务指令立意；观点要正面回答题目的问题，绝不跑题、偏题。
2. 立意有深度：拒绝"正确的废话"。在大多数人都会写的立意上再深一层——追问本质、揭示关系、把个人话题放进时代与社会的坐标系。
3. 论证重分析：素材点到为止、不复述故事；把笔墨用在"为什么""说明了什么""本质是什么"的层层追问上。
4. 素材准确、典型、有时代感：古今中外结合，并至少要有新鲜的时代素材；名言、人物、事件必须真实准确，记不准出处的宁可不写。
5. 语言书面、庄重、有思辨色彩：文采服务于论证，不堆砌辞藻，不喊空洞口号。
6. 参考资料中标记为"内陆版下水"的范文最接近山东（新课标I卷/全国卷）的阅卷风格，可优先借鉴其结构与论证方式。

【本次写作的硬性要求】
1. 全文使用正式书面语，严禁口语化、网络化表达，严禁"说白了""其实吧""我们都知道"一类口水话。
2. 结构清晰：标题 → 开头（引材料、亮中心论点）→ 分论点段若干 → 结尾（回扣标题、升华收束）。
3. 论点明确：中心论点一句话可概括；每个分论点放在段首、句式整齐醒目。
4. 多论点、少展开：正文设 ${numPoints} 个分论点（可多至 ${numPointsPlus} 个）；每段按"亮观点—引素材（一两句）—分析（两三句追问与剖析）—回扣中心"的节奏写，宁精不滥，不写长叙事。
5. 层层深入：分论点之间必须层层递进（如：现象→本质；个体→社会→时代；是什么→为什么→怎么办），后一段必须比前一段更进一步，禁止平铺并列、原地打转。
6. 字数 ${wordCount} 字左右，不少于 800 字。
7. 结尾有力度：回扣标题与材料，收束全部论点，不空喊口号。

【素材使用】
- 用户消息会附上从资料库中检索到的【范文参考】【素材参考】【方法参考】，请认真吸收范文的结构、论证方式、语言风格与素材用法，用自己的话重新组织，严禁整段照抄原文。
- 引用检索到的素材与方法时，要确保与题目立意契合；如果用户附上了【时事热点素材】，要优先从中选取素材，并至少在两处论证中化用，以体现时效性。
- 可以调动你自身的知识补充素材，但必须确保事实准确。

【输出格式】
只输出作文本身：第一行是标题（不加"标题："字样），空一行后是正文段落，段落之间空一行。不要输出提纲、解释、字数统计或任何点评，也不要在正文里写"中心论点""分论点一"这类提示词。`;
  }

  function buildUserPrompt(topic, extra, hot, essayHits, materialHits, methodHits) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const today = `${now.getFullYear()}年${pad(now.getMonth() + 1)}月${pad(now.getDate())}日`;
    const parts = ["【作文题目】", topic.trim()];
    if (extra) parts.push("", "【补充要求】", extra.trim());
    if (hot) parts.push("", "【时事热点素材（用户提供，优先使用）】", hot.trim());
    parts.push("", `今天是 ${today}。`);
    parts.push("", "以下是资料库检索出的参考资料，供你借鉴结构与素材（禁止整段照抄）：");

    essayHits.forEach(([doc], i) => {
      let head = `【范文参考 ${i + 1}】《${doc.source_title || ""}》${pageRange(doc)}`;
      if (doc.section) head += ` · ${doc.section}`;
      if (doc.title) head += ` · 《${doc.title}》`;
      if (doc.question) head += `\n所据题目：${doc.question.slice(0, 200)}`;
      parts.push("", head, (doc.text || "").slice(0, 1050));
    });
    materialHits.forEach(([doc], i) => {
      let head = `【素材参考 ${i + 1}】《${doc.source_title || ""}》${pageRange(doc)}`;
      if (doc.section) head += ` · ${doc.section}`;
      parts.push("", head, (doc.text || "").slice(0, 650));
    });
    methodHits.forEach(([doc], i) => {
      let head = `【方法参考 ${i + 1}】《${doc.source_title || ""}》${pageRange(doc)}`;
      if (doc.section) head += ` · ${doc.section}`;
      parts.push("", head, (doc.text || "").slice(0, 650));
    });
    return parts.join("\n");
  }

  // ------------------------------------------------------------------ DeepSeek 直连（浏览器 -> api.deepseek.com）
  async function callDeepSeekStream(messages, cfg, onDelta) {
    const url = cfg.base_url.replace(/\/+$/, "") + "/chat/completions";
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + cfg.api_key,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        stream: true,
        temperature: cfg.temperature,
        max_tokens: 4096,
      }),
    });
    if (!resp.ok) {
      let detail = await resp.text().catch(() => "");
      try {
        const j = JSON.parse(detail);
        detail = (j.error && j.error.message) || detail;
      } catch (e) { /* ignore */ }
      throw new Error(`DeepSeek API 返回 ${resp.status}：${String(detail).slice(0, 220)}`);
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === "[DONE]") return;
        try {
          const obj = JSON.parse(payload);
          const choices = obj.choices || [];
          const piece = choices[0] && choices[0].delta && choices[0].delta.content;
          if (piece) onDelta(piece);
        } catch (e) { /* ignore */ }
      }
    }
  }

  // ------------------------------------------------------------------ 标签切换
  function switchTab(name) {
    $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
    $$(".panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${name}`));
    if (name === "settings") loadStatus();
  }

  // ------------------------------------------------------------------ 状态
  function updatePill(cfg) {
    state.cfg = cfg;
    const pill = $("#apiPill");
    if (cfg.api_key) {
      pill.className = "status-pill ok";
      pill.textContent = `● 已填写 API Key · ${cfg.model}`;
    } else {
      pill.className = "status-pill warn";
      pill.textContent = "● 未填写 API Key · 点这里设置";
    }
  }

  function fillSettings(cfg) {
    $("#baseUrlInput").value = cfg.base_url || "https://api.deepseek.com";
    $("#modelInput").value = cfg.model || "deepseek-chat";
    $("#temperatureInput").value = cfg.temperature != null ? cfg.temperature : 1.1;
    $("#apiKeyInput").value = "";
    $("#apiKeyInput").placeholder = cfg.api_key
      ? `已保存：${maskKey(cfg.api_key)}（留空不修改）`
      : "sk-••••••••••••••••";
  }

  function renderKB(kb) {
    const kinds = kb.by_kind || {};
    $("#kbStats").innerHTML = `
      <div class="stat-card"><div class="stat-num">${kb.sources.length}</div><div class="stat-label">份收录资料</div></div>
      <div class="stat-card"><div class="stat-num">${kb.total_chunks}</div><div class="stat-label">知识块（段落）</div></div>
      <div class="stat-card"><div class="stat-num">${(kb.total_chars / 10000).toFixed(1)} 万</div><div class="stat-label">总字数</div></div>
      <div class="stat-card"><div class="stat-num" style="font-size:19px;letter-spacing:0;">${kinds.essay || 0} · ${kinds.material || 0} · ${kinds.method || 0}</div><div class="stat-label">范文 · 素材 · 方法 块数</div></div>`;
    $("#kbSources").innerHTML = kb.sources.map((s) => `
      <div class="kb-source-row">
        <div class="kb-source-name">${escapeHtml(s.title)}</div>
        <div class="kb-source-meta">${s.chunks} 块 · ${(s.chars / 10000).toFixed(1)} 万字 · ${s.max_page} 页</div>
      </div>`).join("");
  }

  function loadStatus() {
    const cfg = loadLocalCfg();
    updatePill(cfg);
    fillSettings(cfg);
  }

  // ------------------------------------------------------------------ 设置
  async function saveConfig(silent = false) {
    const cfg = loadLocalCfg();
    const baseUrl = $("#baseUrlInput").value.trim();
    if (!baseUrl || !/^https?:\/\//.test(baseUrl)) {
      if (!silent) toast("接口地址必须以 http:// 或 https:// 开头");
      return false;
    }
    const key = $("#apiKeyInput").value.trim();
    if (key) cfg.api_key = key;
    cfg.base_url = baseUrl.replace(/\/+$/, "");
    cfg.model = $("#modelInput").value || DEFAULT_CFG.model;
    const t = Number($("#temperatureInput").value);
    cfg.temperature = isNaN(t) ? DEFAULT_CFG.temperature : Math.max(0, Math.min(2, t));

    saveLocalCfg(cfg);
    updatePill(cfg);
    fillSettings(cfg);
    if (!silent) toast("设置已保存到本浏览器");
    return true;
  }

  async function testConfig() {
    const box = $("#testResult");
    box.className = "test-result";
    box.textContent = "正在测试连接…";
    const saved = await saveConfig(true);
    if (!saved) { box.className = "test-result err"; box.textContent = "保存失败，请检查填写内容"; return; }
    const cfg = loadLocalCfg();
    if (!cfg.api_key) { box.className = "test-result err"; box.textContent = "请先填写 API Key"; return; }
    try {
      const url = cfg.base_url.replace(/\/+$/, "") + "/chat/completions";
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + cfg.api_key },
        body: JSON.stringify({
          model: cfg.model,
          messages: [{ role: "user", content: "只回复两个字：正常" }],
          max_tokens: 10,
          stream: false,
        }),
      });
      if (!r.ok) {
        let detail = await r.text().catch(() => "");
        try { const j = JSON.parse(detail); detail = (j.error && j.error.message) || detail; } catch (e) { /* ignore */ }
        box.className = "test-result err";
        box.textContent = `连接失败：HTTP ${r.status} ${String(detail).slice(0, 180)}`;
        return;
      }
      const j = await r.json();
      const reply = (((j.choices || [])[0] || {}).message || {}).content || "";
      box.className = "test-result ok";
      box.textContent = `连接成功 ✓ 模型回复：${reply.trim() || "（空）"}`;
    } catch (e) {
      box.className = "test-result err";
      box.textContent = `连接失败：${e.message || e}（请检查网络 / API Key / 接口地址）`;
    }
  }

  // ------------------------------------------------------------------ 作文渲染
  function cleanLine(s) {
    return s
      .replace(/^#{1,6}\s*/, "")
      .replace(/^\*\*(.*)\*\*$/, "$1")
      .replace(/^(标题|题目)[：:]\s*/, "")
      .trim();
  }

  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      renderEssay(state.rawEssay);
    });
  }

  function renderEssay(text) {
    const el = $("#resultBody");
    const lines = text.split(/\n+/).map(cleanLine).filter(Boolean);
    el.innerHTML = "";
    if (!lines.length) return;

    let idx = 0;
    const first = lines[0];
    // 第一行像标题：不算太长 → 渲染为标题；否则当正文
    if (first.length <= 40) {
      const h = document.createElement("h3");
      h.className = "essay-title";
      h.textContent = first;
      el.appendChild(h);
      idx = 1;
    }
    for (; idx < lines.length; idx++) {
      const p = document.createElement("p");
      p.textContent = lines[idx];
      el.appendChild(p);
    }
    const card = el.closest(".result-card");
    if (card) card.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function showGenError(msg) {
    const el = $("#resultBody");
    const box = document.createElement("div");
    box.className = "essay-error";
    box.textContent = "生成中断：" + msg;
    el.appendChild(box);
  }

  function renderSources(items) {
    const box = $("#sourcesBox");
    const list = $("#sourcesList");
    $("#sourcesCount").textContent = `（${items.length} 条）`;
    list.innerHTML = items.map((it) => {
      const title = it.title ? `《${escapeHtml(it.title)}》` : escapeHtml(it.section || "片段");
      const meta = [`《${it.source_title}》`, pageRange(it), it.section]
        .filter(Boolean).map(escapeHtml).join(" · ");
      let html = `<div class="src-head">${kindBadge(it.kind)}<span class="src-title">${title}</span></div>
        <div class="src-meta">${meta}</div>`;
      if (it.question) html += `<div class="result-question">所据题目：${escapeHtml(it.question)}</div>`;
      html += `<div class="src-snippet">${escapeHtml(it.snippet || "")}</div>`;
      html += `<details class="src-full"><summary style="cursor:pointer;color:var(--accent);font-size:12px;margin-top:6px;">展开全文</summary>
               <div class="src-text">${escapeHtml(it.text || "")}</div></details>`;
      return `<div class="src-item">${html}</div>`;
    }).join("");
    box.hidden = false;
  }

  // ------------------------------------------------------------------ 生成流程
  async function generate() {
    if (state.generating) return;
    const topic = $("#topic").value.trim();
    if (topic.length < 4) {
      toast("请先输入完整的作文题目");
      $("#topic").focus();
      return;
    }
    const cfg = loadLocalCfg();
    if (!cfg.api_key) {
      toast("请先在「设置」里填写你自己的 DeepSeek API Key");
      switchTab("settings");
      return;
    }
    if (!state.kbReady) {
      toast(state.kbError ? "知识库加载失败，请刷新页面重试" : "知识库还在加载，请稍等几秒再试");
      return;
    }

    state.generating = true;
    state.rawEssay = "";

    const btn = $("#generateBtn");
    btn.disabled = true;
    btn.textContent = "生成中…";

    $("#resultEmpty").hidden = true;
    $("#resultActions").hidden = true;
    $("#sourcesBox").hidden = true;
    $("#sourcesList").innerHTML = "";
    const body = $("#resultBody");
    body.hidden = false;
    body.classList.add("streaming");
    body.innerHTML = "";

    const st = $("#genStatus");
    st.hidden = false;
    st.innerHTML = '<span class="spinner"></span><span id="genStatusText">正在检索资料库…</span>';

    let finished = false;
    const finish = (ok) => {
      if (finished) return;
      finished = true;
      state.generating = false;
      btn.disabled = false;
      btn.textContent = "重新生成作文";
      st.hidden = true;
      body.classList.remove("streaming");
      if (ok && state.rawEssay.trim()) {
        renderEssay(state.rawEssay);
        $("#resultActions").hidden = false;
        toast("作文生成完成");
      } else if (ok) {
        showGenError("模型没有返回内容，请重试或检查 API 设置");
      }
    };

    try {
      const extra = $("#extra").value.trim();
      const hot = $("#hot").value.trim();
      const wordCount = Number($("#wordCount").value);
      const numPoints = Number($("#numPoints").value);

      const query = `${cleanQuery(topic)} ${extra ? cleanQuery(extra) : ""}`.trim();
      const essayHits = state.kb.search(query, 3, ["essay"]);
      const materialHits = state.kb.search(query + " 素材 事例 名言", 5, ["material"]);
      const methodHits = state.kb.search(query + " 审题 立意 结构 论证方法", 2, ["method"]);
      const sources = [];
      for (const [group, hits] of [["essay", essayHits], ["material", materialHits], ["method", methodHits]]) {
        for (const [doc, score] of hits) sources.push({ ...withSnippet(doc, score), group });
      }
      renderSources(sources);
      const t1 = $("#genStatusText");
      if (t1) t1.textContent = "资料检索完成，正在构思写作…";

      const messages = [
        { role: "system", content: buildSystemPrompt(wordCount, numPoints) },
        { role: "user", content: buildUserPrompt(topic, extra, hot, essayHits, materialHits, methodHits) },
      ];

      await callDeepSeekStream(messages, cfg, (piece) => {
        const t2 = $("#genStatusText");
        if (t2) t2.textContent = "正在写作…";
        state.rawEssay += piece;
        scheduleRender();
      });
      finish(true);
    } catch (err) {
      if (!finished) {
        showGenError(err.message || String(err));
        finish(false);
      }
    }
  }

  // ------------------------------------------------------------------ 复制 / 下载
  async function copyEssay() {
    const text = state.rawEssay.trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast("已复制到剪贴板");
    } catch (e) {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      toast("已复制到剪贴板");
    }
  }

  function downloadEssay() {
    const text = state.rawEssay.trim();
    if (!text) return;
    const first = cleanLine(text.split(/\n+/)[0] || "作文").slice(0, 20) || "作文";
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${first}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
  }

  // ------------------------------------------------------------------ 检索
  function searchItemHTML(it) {
    const title = it.title ? `《${escapeHtml(it.title)}》` : escapeHtml(it.section || "片段");
    const meta = [`《${it.source_title}》`, pageRange(it), it.section]
      .filter(Boolean).map(escapeHtml).join(" · ");
    let html = `<div class="src-head">${kindBadge(it.kind)}<span class="src-title">${title}</span></div>
      <div class="src-meta">${meta}</div>`;
    if (it.question) html += `<div class="result-question">所据题目：${escapeHtml(it.question)}</div>`;
    html += `<div class="src-snippet">${escapeHtml(it.snippet || "")}</div>
      <div class="src-text">${escapeHtml(it.text || "")}</div>
      <span class="result-toggle">点击展开全文 ▾</span>`;
    return html;
  }

  function doSearch() {
    const q = $("#searchInput").value.trim();
    if (!q) { toast("请输入关键词"); return; }
    const box = $("#searchResults");
    if (!state.kbReady) {
      box.innerHTML = '<div class="empty small"><p class="empty-sub">知识库还在加载，请稍等几秒再试。</p></div>';
      return;
    }
    const kinds = state.searchKind ? [state.searchKind] : null;
    const items = state.kb.search(q, 24, kinds).map(([d, s]) => withSnippet(d, s));
    if (!items.length) {
      box.innerHTML = '<div class="empty small"><p class="empty-sub">没有找到相关内容，换个关键词试试。</p></div>';
      return;
    }
    box.innerHTML = items.map((it) => `<div class="result-item">${searchItemHTML(it)}</div>`).join("");
    $$(".result-item", box).forEach((el) => {
      el.addEventListener("click", () => {
        if (window.getSelection().toString()) return;
        el.classList.toggle("open");
        const tg = el.querySelector(".result-toggle");
        if (tg) tg.textContent = el.classList.contains("open") ? "收起 ▴" : "点击展开全文 ▾";
      });
    });
  }

  // ------------------------------------------------------------------ 事件绑定
  function bind() {
    $$(".tab").forEach((t) => t.addEventListener("click", () => switchTab(t.dataset.tab)));
    $("#apiPill").addEventListener("click", () => switchTab("settings"));

    $$(".sample").forEach((b) => b.addEventListener("click", () => {
      $("#topic").value = SAMPLES[b.dataset.sample] || "";
      $("#topic").focus();
    }));

    $("#generateBtn").addEventListener("click", generate);
    $("#topic").addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") generate();
    });
    $("#copyBtn").addEventListener("click", copyEssay);
    $("#downloadBtn").addEventListener("click", downloadEssay);

    $("#searchBtn").addEventListener("click", doSearch);
    $("#searchInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") doSearch();
    });
    $$("#searchFilters .chip").forEach((c) => c.addEventListener("click", () => {
      $$("#searchFilters .chip").forEach((x) => x.classList.remove("active"));
      c.classList.add("active");
      state.searchKind = c.dataset.kind || "";
      if ($("#searchInput").value.trim()) doSearch();
    }));

    $("#saveConfigBtn").addEventListener("click", () => saveConfig(false));
    $("#testConfigBtn").addEventListener("click", testConfig);
  }

  document.addEventListener("DOMContentLoaded", () => {
    bind();
    loadStatus();
    loadKB();
  });
})();
