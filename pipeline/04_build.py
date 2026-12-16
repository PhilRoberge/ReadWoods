"""Step 4: lay out, cluster, label and connect — then write docs/data/library.json.

Layouts (all UMAP, Procrustes-aligned so the browser can morph between them):
  * fused     — 50% what a paper says (SPECTER2) + 50% what it cites
  * semantic  — text only
  * citation  — 85% reference list (15% text so un-referenced papers still land)

Clusters: Ward linkage on an 8-D UMAP of the fused vectors, cut twice so the
map has broad *regions* that split into finer *groves*.

Labels: c-TF-IDF keywords per cluster. Human names can be supplied in
pipeline/names.json; each name lists a few "anchor" papers (Zotero keys) and is
given to whichever cluster contains most of them, so names survive re-runs
even when cluster numbers shuffle. Clusters with no matching name fall back to
their top keywords.
"""
import json
import re
from collections import Counter, defaultdict
from difflib import SequenceMatcher
from pathlib import Path

import numpy as np
import umap
from scipy.cluster.hierarchy import fcluster, linkage
from scipy.linalg import orthogonal_procrustes
from sklearn.feature_extraction.text import CountVectorizer, ENGLISH_STOP_WORDS
from sklearn.preprocessing import normalize

HERE = Path(__file__).resolve().parent
CACHE = HERE / "cache"
OUT = HERE.parent / "docs" / "data" / "library.json"
CONFIG = json.loads((HERE / "config.json").read_text())

N_GROVES = CONFIG.get("groves", 16)
N_REGIONS = CONFIG.get("regions", 6)
SEED = 7

EXTRA_STOP = {
    "using", "based", "study", "studies", "results", "result", "used", "use", "new",
    "high", "low", "large", "different", "data", "analysis", "effects", "effect",
    "including", "however", "may", "also", "found", "within", "across", "among",
    "two", "three", "one", "show", "shows", "shown", "suggest", "important", "well",
    "et", "al", "doi", "fig", "figure", "table", "between", "these", "our", "we",
    "et al", "can", "could", "would", "elsevier", "rights reserved", "reserved",
    "copyright", "published", "author", "authors", "journal", "article", "paper",
    "provide", "approach", "method", "methods", "model", "models", "years", "year",
    "increase", "increased", "increasing", "greater", "higher", "lower", "level",
    "levels", "rate", "rates", "time", "areas", "area", "potential", "important",
    "understanding", "significant", "significantly", "observed", "relative", "total",
    "per", "ha", "km", "mm", "cm", "ltd", "inc", "john wiley", "wiley", "sons",
}
STOP = list(ENGLISH_STOP_WORDS | EXTRA_STOP)


def unit(x):
    return normalize(np.asarray(x, dtype=np.float64))


def fused(sem, cit, w_cit):
    return unit(np.hstack([sem * np.sqrt(1 - w_cit), cit * np.sqrt(w_cit)]))


def layout(x, seed=SEED):
    return umap.UMAP(n_neighbors=14, min_dist=0.22, spread=1.1, metric="cosine",
                     random_state=seed).fit_transform(x)


def to_unit_box(xy):
    """Centre on the bounding box and scale the longer side to [-1, 1]."""
    lo, hi = xy.min(0), xy.max(0)
    return (xy - (lo + hi) / 2) / ((hi - lo).max() / 2)


def fit_into(ref, xy):
    """Fit xy inside ref's box, scaling on the bulk of the points (2nd-98th
    percentile) so a few stragglers can't shrink everything; stragglers are
    then clamped to the box edge."""
    lo, hi = np.quantile(xy, 0.02, axis=0), np.quantile(xy, 0.98, axis=0)
    rlo, rhi = ref.min(0), ref.max(0)
    out = (xy - (lo + hi) / 2) * (((rhi - rlo) / 2) / ((hi - lo) / 2 * 1.12)).min()
    return np.clip(out, rlo, rhi)


def align(ref, xy):
    """Rotate/reflect/scale xy onto ref so morphs between layouts look calm."""
    a, b = ref - ref.mean(0), xy - xy.mean(0)
    r, _ = orthogonal_procrustes(b, a)
    out = b @ r
    return out * (np.linalg.norm(a) / np.linalg.norm(out))


def ctfidf(docs_by_cluster, top=10):
    clusters = sorted(docs_by_cluster)
    joined = [" ".join(docs_by_cluster[c]) for c in clusters]
    cv = CountVectorizer(ngram_range=(1, 2), stop_words=STOP, min_df=2,
                         token_pattern=r"(?u)\b[a-zA-Z][a-zA-Z\-]{2,}\b")
    tf = cv.fit_transform(joined).toarray().astype(float)
    tf = tf / tf.sum(1, keepdims=True)
    idf = np.log(1 + tf.shape[0] / (1e-9 + (tf > 0).sum(0)))
    score = tf * idf
    vocab = np.array(cv.get_feature_names_out())
    out = {}
    for i, c in enumerate(clusters):
        order = np.argsort(-score[i])
        words = []
        for w in vocab[order]:
            # skip a unigram if it is already inside a chosen bigram, and vice versa
            if any(w in x or x in w for x in words):
                continue
            words.append(w)
            if len(words) == top:
                break
        out[c] = words
    return out


def paper_keywords(texts, top=6):
    cv = CountVectorizer(ngram_range=(1, 2), stop_words=STOP, min_df=2, max_df=0.25,
                         token_pattern=r"(?u)\b[a-zA-Z][a-zA-Z\-]{2,}\b")
    m = cv.fit_transform(texts).astype(float)
    idf = np.log(m.shape[0] / (1 + (m > 0).sum(0).A1))
    m = m.multiply(idf).tocsr()
    vocab = np.array(cv.get_feature_names_out())
    out = []
    for i in range(m.shape[0]):
        row = m.getrow(i)
        order = np.argsort(-row.data)
        words = []
        for w in vocab[row.indices[order]]:
            if any(w in x or x in w for x in words):
                continue
            words.append(w)
            if len(words) == top:
                break
        out.append(words)
    return out


def match_names(entries, members, min_share=0.35):
    """Greedy one-to-one match of named entries to clusters by anchor overlap.
    A name only sticks if the cluster holds a good share of its anchors;
    otherwise the cluster keeps its automatic keyword label, so a reshuffled
    clustering never wears a stale name."""
    cand = sorted(
        ((len(set(e.get("anchors", [])) & m), c, i) for c, m in members.items()
         for i, e in enumerate(entries)),
        reverse=True,
    )
    out, used = {}, set()
    for score, c, i in cand:
        need = max(2, int(np.ceil(min_share * len(entries[i].get("anchors", [])))))
        if score < need:
            continue
        if c in out or i in used:
            continue
        out[c] = entries[i]
        used.add(i)
    return out


def short_authors(authors):
    lasts = [a.split(",")[0].strip() for a in authors if a.strip()]
    return lasts


def norm_title(t):
    return re.sub(r"[^a-z0-9 ]", "", (t or "").lower()).strip()


def main():
    items = json.loads((CACHE / "zotero_items.json").read_text())
    oa = json.loads((CACHE / "openalex.json").read_text())
    E = np.load(CACHE / "embeddings.npz")
    assert list(E["keys"]) == [it["key"] for it in items], "re-run 03_embed.py"
    n = len(items)

    sem = unit(E["sem"] - E["sem"].mean(0))        # centring makes cosine far more discriminative
    cit = E["cit"] * E["has_cit"][:, None]
    F = fused(sem, cit, 0.5)

    print("UMAP layouts …")
    xy_f = layout(F)
    # rotate so the long axis runs left-right (screens are wider than tall)
    c = xy_f - xy_f.mean(0)
    _, _, vt = np.linalg.svd(c, full_matrices=False)
    xy_f = to_unit_box(c @ vt.T)
    xy_s = fit_into(xy_f, align(xy_f, layout(sem)))
    xy_c = fit_into(xy_f, align(xy_f, layout(fused(sem, cit, 0.85))))

    print("clustering …")
    U = umap.UMAP(n_components=8, n_neighbors=15, min_dist=0.0, metric="cosine",
                  random_state=SEED).fit_transform(F)
    Z = linkage(U, "ward")
    g_raw = fcluster(Z, N_GROVES, "maxclust")
    r_raw = fcluster(Z, N_REGIONS, "maxclust")

    # renumber regions/groves in reading order (left→right by centroid angle)
    def order_ids(labels):
        ids = sorted(set(labels), key=lambda c: (
            np.arctan2(*xy_f[labels == c].mean(0)[::-1]),))
        return {c: i for i, c in enumerate(ids)}

    rmap = order_ids(r_raw)
    region = np.array([rmap[c] for c in r_raw])
    # groves ordered by region, then by angle
    gids = sorted(set(g_raw), key=lambda c: (
        Counter(region[g_raw == c]).most_common(1)[0][0],
        np.arctan2(*xy_f[g_raw == c].mean(0)[::-1])))
    gmap = {c: i for i, c in enumerate(gids)}
    grove = np.array([gmap[c] for c in g_raw])
    grove_region = {g: Counter(region[grove == g]).most_common(1)[0][0] for g in range(N_GROVES)}

    # ---- text for labelling ------------------------------------------------------
    texts = []
    for it in items:
        p = oa["papers"].get(it["key"], {})
        texts.append(f"{it['title']}. {it['title']}. {it['abstract'] or p.get('abstract', '')}")
    grove_kw = ctfidf({g: [texts[i] for i in np.where(grove == g)[0]] for g in range(N_GROVES)})
    region_kw = ctfidf({r: [texts[i] for i in np.where(region == r)[0]] for r in range(N_REGIONS)})
    kws = paper_keywords(texts)

    names_file = HERE / "names.json"
    names = json.loads(names_file.read_text()) if names_file.exists() else {}
    keys = np.array([it["key"] for it in items])
    gname = match_names(names.get("groves", []),
                        {g: set(keys[grove == g]) for g in range(N_GROVES)})
    rname = match_names(names.get("regions", []),
                        {r: set(keys[region == r]) for r in range(N_REGIONS)})

    # ---- similarity neighbours ------------------------------------------------
    S = F @ F.T
    np.fill_diagonal(S, -1)
    K = 24
    nbrs = np.argsort(-S, axis=1)[:, :K]

    # ---- citations inside the library ----------------------------------------
    oa_to_idx = {}
    for i, it in enumerate(items):
        p = oa["papers"].get(it["key"])
        if p:
            oa_to_idx[p["oa"]] = i
    cites_out = defaultdict(set)
    for i, it in enumerate(items):
        p = oa["papers"].get(it["key"])
        if not p:
            continue
        for r in p["refs"]:
            j = oa_to_idx.get(r)
            if j is not None and j != i:
                cites_out[i].add(j)
    cited_in = Counter(j for i in cites_out for j in cites_out[i])

    # ---- bridges: papers whose nearest neighbours span several groves -----------
    bridge = np.zeros(n)
    for i in range(n):
        top = nbrs[i, :12]
        w = np.clip(S[i, top], 0, None)
        dist = defaultdict(float)
        for j, wj in zip(top, w):
            dist[grove[j]] += wj
        tot = sum(dist.values()) or 1
        p = np.array([v / tot for v in dist.values()])
        bridge[i] = float(-(p * np.log(p + 1e-12)).sum())

    # ---- grove-to-grove flows (citations + similarity) -----------------------------
    flow = np.zeros((N_GROVES, N_GROVES), dtype=int)
    for i, js in cites_out.items():
        for j in js:
            flow[grove[i], grove[j]] += 1

    # ---- collections (privacy filter) ------------------------------------------
    excl = [re.compile(p, re.I) for p in CONFIG.get("exclude_collections", [])]

    def keep_col(c):
        return CONFIG.get("include_collections", True) and not any(p.search(c) for p in excl)

    # only the leaf name of each collection is published ("Parent / Child" -> "Child"),
    # and exclude patterns are matched against that leaf
    def leaves(it):
        return {c.split(" / ")[-1] for c in it["collections"]}

    col_counter = Counter(c for it in items for c in leaves(it) if keep_col(c))
    collections = [c for c, k in col_counter.most_common() if k >= 3]
    col_idx = {c: i for i, c in enumerate(collections)}

    # ---- papers -----------------------------------------------------------
    papers = []
    for i, it in enumerate(items):
        p = oa["papers"].get(it["key"], {})
        papers.append({
            "id": i,
            "t": it["title"],
            "a": short_authors(it["authors"])[:12],
            "na": len(it["authors"]),
            "y": it["year"] or p.get("oa_year"),
            "v": it["venue"],
            "doi": it["doi"],
            "url": it["url"] if not it["doi"] else "",
            "oa": p.get("oa", ""),
            "c": p.get("cites", 0),
            "g": int(grove[i]),
            "r": int(region[i]),
            "xy": [round(float(v), 4) for v in xy_f[i]],
            "xs": [round(float(v), 4) for v in xy_s[i]],
            "xc": [round(float(v), 4) for v in xy_c[i]],
            "kw": kws[i],
            "topic": p.get("topic") or "",
            "sub": p.get("subfield") or "",
            "col": sorted(col_idx[c] for c in leaves(it) if c in col_idx),
            "cit": sorted(int(j) for j in cites_out.get(i, ())),
            "nb": [[int(j), round(float(S[i, j]), 3)] for j in nbrs[i]],
            "br": round(bridge[i], 3),
            "inLib": cited_in.get(i, 0),
            "added": (it["dateAdded"] or "")[:10],
            "pdf": bool(it["fulltext"]),
            "zkey": it["key"],
        })

    # ---- groves & regions ---------------------------------------------------------
    def top_papers(mask, k=5):
        idx = np.where(mask)[0]
        score = [cited_in.get(i, 0) * 3 + np.log1p(papers[i]["c"]) for i in idx]
        return [int(idx[j]) for j in np.argsort(score)[::-1][:k]]

    groves = []
    for g in range(N_GROVES):
        m = grove == g
        yrs = [papers[i]["y"] for i in np.where(m)[0] if papers[i]["y"]]
        groves.append({
            "id": g,
            "region": int(grove_region[g]),
            "name": gname.get(g, {}).get("name") or " · ".join(w.title() for w in grove_kw[g][:2]),
            "blurb": gname.get(g, {}).get("blurb", ""),
            "kw": grove_kw[g],
            "n": int(m.sum()),
            "center": [round(float(v), 4) for v in np.median(xy_f[m], 0)],
            "years": [min(yrs), int(np.median(yrs)), max(yrs)] if yrs else None,
            "top": top_papers(m),
        })
    regions = []
    for r in range(N_REGIONS):
        m = region == r
        regions.append({
            "id": r,
            "name": rname.get(r, {}).get("name") or max(
                (groves[g] for g in range(N_GROVES) if grove_region[g] == r), key=lambda x: x["n"])["name"],
            "color": rname.get(r, {}).get("color"),
            "hue": rname.get(r, {}).get("hue", (r * 137.5 + 30) % 360),
            "kw": region_kw[r],
            "n": int(m.sum()),
            "center": [round(float(v), 4) for v in np.median(xy_f[m], 0)],
            "groves": [g for g in range(N_GROVES) if grove_region[g] == r],
        })

    # ---- foundations / frontier, minus anything already in the library ------------
    lib_titles = [norm_title(it["title"]) for it in items]

    def in_library(t):
        t = norm_title(t)
        return any(t == lt or (len(t) > 30 and SequenceMatcher(None, t, lt).ratio() > 0.93)
                   for lt in lib_titles)

    key_to_idx = {it["key"]: i for i, it in enumerate(items)}

    def ext(lst, field, k=60):
        out = []
        for e in lst:
            if in_library(e["title"]):
                continue
            links = sorted(key_to_idx[k_] for k_ in e[field] if k_ in key_to_idx)
            gcount = Counter(int(grove[j]) for j in links)
            out.append({
                "t": e["title"], "a": e["authors"], "y": e["year"], "v": e["venue"],
                "doi": e["doi"], "oa": e["id"], "c": e["cites"], "n": len(links),
                "links": links, "g": gcount.most_common(1)[0][0] if gcount else None,
            })
            if len(out) == k:
                break
        return out

    foundations = ext(oa["foundations"], "citedBy")
    frontier = ext(oa["frontier"], "cites_lib")

    years = [p["y"] for p in papers if p["y"]]
    data = {
        "meta": {
            "title": CONFIG.get("title", "ZoteRoute"),
            "owner": CONFIG.get("owner", ""),
            "n": n,
            "citations": int(sum(len(v) for v in cites_out.values())),
            "years": [min(years), max(years)],
            "matched": len(oa["papers"]),
            "built": __import__("datetime").date.today().isoformat(),
        },
        "regions": regions,
        "groves": groves,
        "collections": collections,
        "flow": flow.tolist(),
        "papers": papers,
        "foundations": foundations,
        "frontier": frontier,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(data, separators=(",", ":"), ensure_ascii=False))
    print(f"wrote {OUT.relative_to(HERE.parent)}  ({OUT.stat().st_size / 1e6:.2f} MB)")

    # ---- a report to help write names.json ---------------------------------------
    rep = []
    for r in regions:
        rep.append(f"\n=== r{r['id']} ({r['n']}) {', '.join(r['kw'][:8])}")
        for g in r["groves"]:
            G = groves[g]
            rep.append(f"  -- g{g} ({G['n']}) {', '.join(G['kw'][:8])}")
            for i in G["top"]:
                rep.append(f"       · {papers[i]['y']} {papers[i]['t'][:100]}")
    (CACHE / "clusters_report.txt").write_text("\n".join(rep))


if __name__ == "__main__":
    main()
