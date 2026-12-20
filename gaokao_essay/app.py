# -*- coding: utf-8 -*-
"""
app.py — 山东高考作文助手（Flask 网页服务）

功能：
  · 输入作文题目 → 检索资料库（范文 / 素材 / 方法）→ 调用 DeepSeek 流式生成作文
  · 素材检索：按关键词在知识库里找范文、素材、方法
  · 每位访问者在自己的浏览器里填自己的 DeepSeek API Key（localStorage 保存），
    随请求传给本服务转发给 DeepSeek；服务器不保存任何 Key。

启动：python app.py  → 浏览器打开 http://127.0.0.1:5000
"""
from __future__ import annotations

import datetime
import json
import os
import re
import sys
from pathlib import Path

import requests
from flask import Flask, Response, jsonify, render_template, request, stream_with_context

from rag import KnowledgeBase, serialize

BASE = Path(__file__).resolve().parent

DEFAULT_BASE_URL = "https://api.deepseek.com"
DEFAULT_MODEL = "deepseek-chat"
DEFAULT_TEMPERATURE = 1.1

app = Flask(__name__)
KB = KnowledgeBase()


# ------------------------------------------------------------------ 调用者配置
# Key 由每位访问者在自己的浏览器里填写、保存在 localStorage，随请求传入；
# 服务器只在本次请求里转发给 DeepSeek，不落盘、不共享。
def client_config(data: dict) -> dict | None:
    api_key = str(data.get("api_key") or "").strip()
    if not api_key:
        return None
    base_url = str(data.get("base_url") or DEFAULT_BASE_URL).strip().rstrip("/")
    if not base_url.startswith(("http://", "https://")):
        base_url = DEFAULT_BASE_URL
    model = str(data.get("model") or DEFAULT_MODEL).strip() or DEFAULT_MODEL
    try:
        temperature = max(0.0, min(2.0, float(data.get("temperature", DEFAULT_TEMPERATURE))))
    except Exception:
        temperature = DEFAULT_TEMPERATURE
    return {"api_key": api_key, "base_url": base_url, "model": model, "temperature": temperature}


def clamp(v, lo, hi):
    try:
        return max(lo, min(hi, int(v)))
    except Exception:
        return lo


_BOILERPLATE = [
    "阅读下面的材料，根据要求写作", "阅读下面的材料,根据要求写作",
    "以上材料引发了你怎样的联想和思考？请写一篇文章", "以上材料引发了你怎样的联想和思考",
    "请结合材料写一篇文章", "请写一篇文章", "根据要求写作", "写一篇文章",
    "选准角度", "确定立意", "明确文体", "自拟标题",
    "不要套作", "不得抄袭", "不得泄露个人信息", "不少于800字", "不少于 800 字",
    "选好角度", "明确立意",
]


def clean_query(topic: str) -> str:
    """去掉“要求：选准角度……不少于800字”这类所有题目共有的套话，避免干扰 BM25 排序。"""
    lines = []
    for ln in topic.splitlines():
        s = ln.strip()
        if not s:
            continue
        if s.startswith(("要求：", "要求:", "注意：", "注意:")):
            continue
        lines.append(s)
    q = " ".join(lines)
    for b in _BOILERPLATE:
        q = q.replace(b, " ")
    q = re.sub(r"[，。；、：！？\s]+", " ", q).strip()
    return q or topic


# ------------------------------------------------------------------ 提示词
def build_system_prompt(word_count: int, num_points: int) -> str:
    num_points_plus = min(num_points + 1, 8)
    return f"""你是一名资深山东高考语文阅卷专家，也是培养出众多高分作文的语文老师。你的任务：根据用户给出的作文题目，写一篇符合山东高考（新高考I卷／新课标I卷）阅卷偏好、达到一类文上档水准的考场议论文。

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
4. 多论点、少展开：正文设 {num_points} 个分论点（可多至 {num_points_plus} 个）；每段按"亮观点—引素材（一两句）—分析（两三句追问与剖析）—回扣中心"的节奏写，宁精不滥，不写长叙事。
5. 层层深入：分论点之间必须层层递进（如：现象→本质；个体→社会→时代；是什么→为什么→怎么办），后一段必须比前一段更进一步，禁止平铺并列、原地打转。
6. 字数 {word_count} 字左右，不少于 800 字。
7. 结尾有力度：回扣标题与材料，收束全部论点，不空喊口号。

【素材使用】
- 用户消息会附上从资料库中检索到的【范文参考】【素材参考】【方法参考】，请认真吸收范文的结构、论证方式、语言风格与素材用法，用自己的话重新组织，严禁整段照抄原文。
- 引用检索到的素材与方法时，要确保与题目立意契合；如果用户附上了【时事热点素材】，要优先从中选取素材，并至少在两处论证中化用，以体现时效性。
- 可以调动你自身的知识补充素材，但必须确保事实准确。

【输出格式】
只输出作文本身：第一行是标题（不加"标题："字样），空一行后是正文段落，段落之间空一行。不要输出提纲、解释、字数统计或任何点评，也不要在正文里写"中心论点""分论点一"这类提示词。"""


def _fmt_pages(doc: dict) -> str:
    ps, pe = doc.get("page_start"), doc.get("page_end")
    if not ps:
        return ""
    return f"第{ps}页" if ps == pe or not pe else f"第{ps}-{pe}页"


def build_user_prompt(topic: str, extra: str, hot: str,
                      essay_hits, material_hits, method_hits) -> str:
    today = datetime.date.today().strftime("%Y年%m月%d日")
    parts = ["【作文题目】", topic.strip()]

    if extra:
        parts += ["", "【补充要求】", extra.strip()]

    if hot:
        parts += ["", "【时事热点素材（用户提供，优先使用）】", hot.strip()]

    parts += ["", f"今天是 {today}。"]
    parts += ["", "以下是资料库检索出的参考资料，供你借鉴结构与素材（禁止整段照抄）："]

    for i, (doc, _score) in enumerate(essay_hits, 1):
        head = f"【范文参考 {i}】《{doc.get('source_title','')}》{_fmt_pages(doc)}"
        if doc.get("section"):
            head += f" · {doc['section']}"
        if doc.get("title"):
            head += f" · 《{doc['title']}》"
        if doc.get("question"):
            head += f"\n所据题目：{doc['question'][:200]}"
        parts += ["", head, doc.get("text", "")[:1050]]

    for i, (doc, _score) in enumerate(material_hits, 1):
        head = f"【素材参考 {i}】《{doc.get('source_title','')}》{_fmt_pages(doc)}"
        if doc.get("section"):
            head += f" · {doc['section']}"
        parts += ["", head, doc.get("text", "")[:650]]

    for i, (doc, _score) in enumerate(method_hits, 1):
        head = f"【方法参考 {i}】《{doc.get('source_title','')}》{_fmt_pages(doc)}"
        if doc.get("section"):
            head += f" · {doc['section']}"
        parts += ["", head, doc.get("text", "")[:650]]

    return "\n".join(parts)


# ------------------------------------------------------------------ DeepSeek 调用
def call_deepseek_stream(messages: list[dict], cfg: dict):
    url = cfg["base_url"].rstrip("/") + "/chat/completions"
    headers = {
        "Authorization": f"Bearer {cfg['api_key']}",
        "Content-Type": "application/json",
    }
    payload = {
        "model": cfg["model"],
        "messages": messages,
        "stream": True,
        "temperature": float(cfg.get("temperature", 1.1)),
        "max_tokens": 4096,
    }
    resp = requests.post(url, headers=headers, json=payload, stream=True, timeout=(20, 300))
    if resp.status_code != 200:
        detail = resp.text[:300]
        try:
            detail = resp.json().get("error", {}).get("message", detail)
        except Exception:
            pass
        raise RuntimeError(f"DeepSeek API 返回 {resp.status_code}：{detail}")

    for raw in resp.iter_lines():
        if not raw:
            continue
        line = raw.decode("utf-8", errors="replace").strip()
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if data == "[DONE]":
            break
        try:
            obj = json.loads(data)
        except Exception:
            continue
        choices = obj.get("choices") or []
        if not choices:
            continue
        content = (choices[0].get("delta") or {}).get("content")
        if content:
            yield content


def sse(obj: dict) -> str:
    return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"


# ------------------------------------------------------------------ 路由
@app.get("/")
def index():
    return render_template("index.html")


@app.get("/api/status")
def api_status():
    return jsonify({
        "kb": KB.stats(),
        "defaults": {
            "base_url": DEFAULT_BASE_URL,
            "model": DEFAULT_MODEL,
            "temperature": DEFAULT_TEMPERATURE,
        },
    })


@app.post("/api/test")
def api_test():
    data = request.get_json(force=True, silent=True) or {}
    cfg = client_config(data)
    if not cfg:
        return jsonify({"ok": False, "error": "还没有填写 API Key"}), 400
    url = cfg["base_url"].rstrip("/") + "/chat/completions"
    try:
        r = requests.post(
            url,
            headers={
                "Authorization": f"Bearer {cfg['api_key']}",
                "Content-Type": "application/json",
            },
            json={
                "model": cfg["model"],
                "messages": [{"role": "user", "content": "只回复两个字：正常"}],
                "max_tokens": 10,
                "stream": False,
            },
            timeout=30,
        )
        if r.status_code != 200:
            detail = r.text[:200]
            try:
                detail = r.json().get("error", {}).get("message", detail)
            except Exception:
                pass
            return jsonify({"ok": False, "error": f"HTTP {r.status_code}：{detail}"})
        reply = ""
        try:
            reply = r.json()["choices"][0]["message"]["content"].strip()
        except Exception:
            pass
        return jsonify({"ok": True, "reply": reply, "model": cfg["model"]})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)[:300]})


@app.post("/api/search")
def api_search():
    data = request.get_json(force=True, silent=True) or {}
    q = (data.get("q") or "").strip()
    if not q:
        return jsonify({"items": []})
    kind = data.get("kind") or ""
    kinds = {kind} if kind in ("essay", "material", "method") else {"essay", "material", "method"}
    hits = KB.search(q, k=24, kinds=kinds)
    return jsonify({"items": [serialize(d, s) for d, s in hits]})


@app.post("/api/generate")
def api_generate():
    data = request.get_json(force=True, silent=True) or {}
    topic = (data.get("topic") or "").strip()
    if len(topic) < 4:
        return jsonify({"error": "请先输入完整的作文题目（材料＋要求）"}), 400
    cfg = client_config(data)
    if not cfg:
        return jsonify({"error": "还没有填写 DeepSeek API Key：请点右上角「设置」，填你自己的 Key（只保存在你的浏览器里）"}), 400

    extra = (data.get("extra") or "").strip()
    hot = (data.get("hot") or "").strip()
    word_count = clamp(data.get("word_count", 1000), 600, 1500)
    num_points = clamp(data.get("num_points", 5), 3, 8)

    query = f"{clean_query(topic)} {clean_query(extra) if extra else ''}".strip()
    essay_hits = KB.search(query, k=3, kinds={"essay"})
    material_hits = KB.search(query + " 素材 事例 名言", k=5, kinds={"material"})
    method_hits = KB.search(query + " 审题 立意 结构 论证方法", k=2, kinds={"method"})

    sources = []
    for group, hits in (("essay", essay_hits), ("material", material_hits), ("method", method_hits)):
        for doc, score in hits:
            item = serialize(doc, score)
            item["group"] = group
            sources.append(item)

    messages = [
        {"role": "system", "content": build_system_prompt(word_count, num_points)},
        {"role": "user", "content": build_user_prompt(topic, extra, hot, essay_hits, material_hits, method_hits)},
    ]

    def gen():
        yield sse({"type": "sources", "items": sources})
        try:
            for piece in call_deepseek_stream(messages, cfg):
                yield sse({"type": "delta", "text": piece})
            yield sse({"type": "done"})
        except Exception as e:
            yield sse({"type": "error", "message": str(e)[:400]})

    return Response(
        stream_with_context(gen()),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    port = int(os.environ.get("PORT", "5000"))
    # 本地运行默认只监听 127.0.0.1；云平台（如 Render）会注入 PORT 环境变量，此时监听 0.0.0.0
    host = os.environ.get("HOST") or ("0.0.0.0" if os.environ.get("PORT") else "127.0.0.1")
    shown = "127.0.0.1" if host in ("127.0.0.1", "localhost") else host
    print(f"\n  山东高考作文助手 已启动： http://{shown}:{port}\n")
    app.run(host=host, port=port, debug=False, threaded=True, use_reloader=False)
