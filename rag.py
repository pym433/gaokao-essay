# -*- coding: utf-8 -*-
"""rag.py — 轻量检索模块：jieba 分词 + BM25，从 data/corpus.jsonl 检索范文 / 素材 / 方法。"""
from __future__ import annotations

import hashlib
import json
import math
import pickle
import re
from collections import Counter
from pathlib import Path

import jieba

BASE = Path(__file__).resolve().parent
CORPUS_PATH = BASE / "data" / "corpus.jsonl"
CACHE_PATH = BASE / "data" / "index_cache.pkl"

STOPWORDS = set(
    """
    的 了 和 是 在 我 你 他 她 它 我们 你们 他们 这 那 也 就 都 而 及 与 或 之 其 于 以 为 对 从 把 被 让 等
    个 一 二 三 不 有 无 人 中 上 下 里 到 说 要 会 能 可以 一个 一种 一些 什么 怎么 如何 为什么 以及 还是 或者
    因为 所以 但是 然而 如果 那么 虽然 不过 而且 并且 关于 对于 根据 通过 进行 作为 这个 那个 这些 那些 自己
    这样 那样 一样 已经 可能 应该 需要 只是 还有 没有 不是 就是 也是 而是 便是 于是 然后 接着 同时 另外 此外
    们 呢 吧 啊 呀 吗 嘛 哦 嗯
    """.split()
)

_HAN_RUN = re.compile(r"[一-鿿]+")


def tokenize(text: str) -> list[str]:
    """jieba 词 + 汉字 bigram，兼顾语义词与未登录词。"""
    text = text.replace("\n", " ")
    toks = []
    for w in jieba.lcut(text):
        w = w.strip()
        if len(w) >= 2 and w not in STOPWORDS and not re.fullmatch(r"[\W_]+", w):
            toks.append(w)
    for run in _HAN_RUN.findall(text):
        if len(run) >= 2:
            toks.extend(run[i:i + 2] for i in range(len(run) - 1))
    return toks


def _base_title(title: str) -> str:
    return re.sub(r"（续\d+）$", "", title or "").strip()


class KnowledgeBase:
    def __init__(self, corpus_path: Path | str = CORPUS_PATH):
        self.docs: list[dict] = []
        p = Path(corpus_path)
        if p.exists():
            with open(p, encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line:
                        self.docs.append(json.loads(line))

        sig = hashlib.md5(p.read_bytes()).hexdigest() if p.exists() else ""
        cache = None
        if CACHE_PATH.exists():
            try:
                with open(CACHE_PATH, "rb") as f:
                    cache = pickle.load(f)
                if cache.get("sig") != sig or cache.get("N") != len(self.docs):
                    cache = None
            except Exception:
                cache = None

        if cache is not None:
            self.doc_tf = cache["doc_tf"]
            self.doc_len = cache["doc_len"]
            self.idf = cache["idf"]
            self.N = cache["N"]
            self.avgdl = cache["avgdl"]
        else:
            self.doc_tf: list[Counter] = []
            self.doc_len: list[int] = []
            df: Counter = Counter()
            for d in self.docs:
                indexed = " ".join([
                    d.get("title", ""),
                    d.get("section", ""),
                    d.get("question", ""),
                    d.get("text", ""),
                ])
                toks = tokenize(indexed)
                tf = Counter(toks)
                self.doc_tf.append(tf)
                self.doc_len.append(len(toks))
                for t in tf:
                    df[t] += 1
            self.N = len(self.docs)
            self.avgdl = (sum(self.doc_len) / self.N) if self.N else 0.0
            self.idf = {
                t: math.log((self.N - c + 0.5) / (c + 0.5) + 1.0)
                for t, c in df.items()
            }
            try:
                with open(CACHE_PATH, "wb") as f:
                    pickle.dump({
                        "sig": sig, "N": self.N, "avgdl": self.avgdl,
                        "doc_tf": self.doc_tf, "doc_len": self.doc_len, "idf": self.idf,
                    }, f)
            except Exception:
                pass
        self.k1 = 1.5
        self.b = 0.75

    # ------------------------------------------------------------------ 检索
    def search(self, query: str, k: int = 6, kinds: set[str] | None = None):
        """返回 [(doc, score), ...]，按得分降序；同一篇样文的续段只保留最高分那条。"""
        q_tokens = tokenize(query)
        if not q_tokens or not self.N:
            return []
        q_tf = Counter(q_tokens)

        scored = []
        for i, tf in enumerate(self.doc_tf):
            doc = self.docs[i]
            if kinds and doc.get("kind") not in kinds:
                continue
            dl = self.doc_len[i]
            s = 0.0
            for t, qf in q_tf.items():
                f = tf.get(t)
                if not f:
                    continue
                idf = self.idf.get(t, 0.0)
                s += idf * qf * (f * (self.k1 + 1.0)) / (
                    f + self.k1 * (1.0 - self.b + self.b * dl / self.avgdl)
                )
            if s > 0:
                scored.append((s, i))

        scored.sort(key=lambda x: -x[0])
        out = []
        seen_titles = set()
        for s, i in scored:
            doc = self.docs[i]
            key = (doc.get("source"), _base_title(doc.get("title", "")), doc.get("kind"))
            if doc.get("title") and key in seen_titles:
                continue
            seen_titles.add(key)
            out.append((doc, round(s, 3)))
            if len(out) >= k:
                break
        return out

    # ------------------------------------------------------------------ 统计
    def stats(self) -> dict:
        by_kind = Counter(d.get("kind") for d in self.docs)
        by_source: dict[str, dict] = {}
        for d in self.docs:
            s = by_source.setdefault(d["source"], {
                "slug": d["source"],
                "title": d.get("source_title", d["source"]),
                "chunks": 0, "chars": 0, "max_page": 0,
            })
            s["chunks"] += 1
            s["chars"] += len(d.get("text", ""))
            s["max_page"] = max(s["max_page"], d.get("page_end", 0))
        return {
            "total_chunks": len(self.docs),
            "total_chars": sum(len(d.get("text", "")) for d in self.docs),
            "by_kind": dict(by_kind),
            "sources": list(by_source.values()),
        }


_KIND_LABEL = {"essay": "范文", "material": "素材", "method": "方法", "other": "其他"}


def serialize(doc: dict, score: float | None = None, snippet_len: int = 220) -> dict:
    text = doc.get("text", "")
    return {
        "id": doc.get("id"),
        "kind": doc.get("kind"),
        "kind_label": _KIND_LABEL.get(doc.get("kind", ""), doc.get("kind", "")),
        "title": doc.get("title", ""),
        "section": doc.get("section", ""),
        "source": doc.get("source", ""),
        "source_title": doc.get("source_title", ""),
        "page_start": doc.get("page_start"),
        "page_end": doc.get("page_end"),
        "question": (doc.get("question") or "")[:300],
        "snippet": text[:snippet_len] + ("……" if len(text) > snippet_len else ""),
        "text": text,
        "length": len(text),
        "score": score,
    }
