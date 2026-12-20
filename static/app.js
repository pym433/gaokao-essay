/* app.js — 山东高考作文助手 前端逻辑 */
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
  };

  // Key 等设置只保存在访问者自己的浏览器里（localStorage），随请求转发给 DeepSeek，服务器不保存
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

  async function loadStatus() {
    const cfg = loadLocalCfg();
    updatePill(cfg);
    fillSettings(cfg);
    try {
      const r = await fetch("/api/status");
      const j = await r.json();
      renderKB(j.kb);
    } catch (e) {
      $("#apiPill").textContent = "● 连接后端失败";
    }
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
      const r = await fetch("/api/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cfg),
      });
      const j = await r.json();
      if (j.ok) {
        box.className = "test-result ok";
        box.textContent = `连接成功 ✓ 模型回复：${j.reply || "（空）"}`;
      } else {
        box.className = "test-result err";
        box.textContent = `连接失败：${j.error || "未知错误"}`;
      }
    } catch (e) {
      box.className = "test-result err";
      box.textContent = `测试请求失败：${e.message}`;
    }
  }

  // ------------------------------------------------------------------ SSE 读取
  async function readSSE(resp, onEvent) {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    const handle = (chunk) => {
      for (const line of chunk.split("\n")) {
        const ln = line.trim();
        if (!ln.startsWith("data:")) continue;
        const payload = ln.slice(5).trim();
        if (!payload) continue;
        try { onEvent(JSON.parse(payload)); } catch (e) { /* ignore */ }
      }
    };
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        handle(buf.slice(0, idx));
        buf = buf.slice(idx + 2);
      }
    }
    buf += decoder.decode();
    if (buf.trim()) handle(buf);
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
    // 第一行像标题：不算太长、不是完整句子 → 渲染为标题；否则当正文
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
      const resp = await fetch("/api/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: cfg.api_key,
          base_url: cfg.base_url,
          model: cfg.model,
          temperature: cfg.temperature,
          topic,
          extra: $("#extra").value.trim(),
          hot: $("#hot").value.trim(),
          word_count: Number($("#wordCount").value),
          num_points: Number($("#numPoints").value),
        }),
      });

      if (!resp.ok) {
        const j = await resp.json().catch(() => ({}));
        throw new Error(j.error || `请求失败 (${resp.status})`);
      }

      let firstDelta = true;
      await readSSE(resp, (ev) => {
        if (ev.type === "sources") {
          renderSources(ev.items || []);
          const t = $("#genStatusText");
          if (t) t.textContent = "资料检索完成，正在构思写作…";
        } else if (ev.type === "delta") {
          if (firstDelta) {
            firstDelta = false;
            const t = $("#genStatusText");
            if (t) t.textContent = "正在写作…";
          }
          state.rawEssay += ev.text;
          scheduleRender();
        } else if (ev.type === "done") {
          finish(true);
        } else if (ev.type === "error") {
          showGenError(ev.message || "生成失败");
          finish(false);
        }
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

  async function doSearch() {
    const q = $("#searchInput").value.trim();
    if (!q) { toast("请输入关键词"); return; }
    const box = $("#searchResults");
    box.innerHTML = '<div class="empty small"><p class="empty-sub">检索中…</p></div>';
    try {
      const r = await fetch("/api/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q, kind: state.searchKind }),
      });
      const j = await r.json();
      const items = j.items || [];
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
    } catch (e) {
      box.innerHTML = `<div class="essay-error">检索失败：${escapeHtml(e.message)}</div>`;
    }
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
  });
})();
