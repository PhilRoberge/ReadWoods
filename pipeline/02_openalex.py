"""Step 2: pull the citation graph for every paper from OpenAlex.

For each library item we look up its OpenAlex record (by DOI, then by title),
which gives us the reference list and citation count. From that we derive:

  * direct citations between papers in the library
  * "foundations"  — outside papers that many library papers cite
                      (Connected Papers calls these prior works)
  * "frontier"     — newer outside papers that cite many library papers
                      (Connected Papers calls these derivative works)

Only DOIs/titles of published papers are sent to OpenAlex. Responses are
cached in pipeline/cache/openalex/ so re-runs are fast and offline-friendly.

Output: pipeline/cache/openalex.json
"""
import hashlib
import json
import re
import time
from collections import Counter
from difflib import SequenceMatcher
from pathlib import Path

import requests

HERE = Path(__file__).resolve().parent
CACHE = HERE / "cache"
RAW = CACHE / "openalex"
API = "https://api.openalex.org"
SESSION = requests.Session()
SESSION.headers["User-Agent"] = "ReadWoods/0.1 (static Zotero library map)"

WORK_FIELDS = (
    "id,doi,display_name,publication_year,cited_by_count,referenced_works,"
    "abstract_inverted_index,primary_topic,authorships,primary_location,type"
)
EXT_FIELDS = "id,doi,display_name,publication_year,cited_by_count,authorships,primary_location,referenced_works"


def get(path: str, params: dict) -> dict:
    """GET with a disk cache and polite retry."""
    sig = hashlib.sha1((path + json.dumps(params, sort_keys=True)).encode()).hexdigest()
    f = RAW / f"{sig}.json"
    if f.exists():
        return json.loads(f.read_text())
    for attempt in range(5):
        r = SESSION.get(API + path, params=params, timeout=60)
        if r.status_code == 200:
            data = r.json()
            f.write_text(json.dumps(data))
            time.sleep(0.12)
            return data
        if r.status_code in (429, 500, 502, 503):
            time.sleep(2 ** attempt)
            continue
        return {"results": [], "error": r.status_code}
    return {"results": [], "error": "retries"}


def short(oa_id: str) -> str:
    return oa_id.rsplit("/", 1)[-1] if oa_id else ""


def norm_title(t: str) -> str:
    return re.sub(r"[^a-z0-9 ]", "", (t or "").lower()).strip()


def abstract_from_index(inv: dict | None) -> str:
    if not inv:
        return ""
    pos = [(i, w) for w, idxs in inv.items() for i in idxs]
    return " ".join(w for _, w in sorted(pos))


def chunks(seq, n):
    for i in range(0, len(seq), n):
        yield seq[i : i + n]


def lookup_library(items):
    found = {}
    dois = [it["doi"] for it in items if it["doi"] and re.fullmatch(r"10\.[^\s|,]+", it["doi"])]
    for batch in chunks(dois, 50):
        data = get("/works", {"filter": "doi:" + "|".join(batch), "per-page": 50, "select": WORK_FIELDS})
        for w in data.get("results", []):
            if w.get("doi"):
                found[w["doi"].lower().replace("https://doi.org/", "")] = w

    by_key = {}
    misses = 0
    for it in items:
        w = found.get(it["doi"]) if it["doi"] else None
        if w is None and len(it["title"]) > 12:
            q = re.sub(r"[^\w\s-]", " ", it["title"])[:250]
            data = get("/works", {"search": q, "per-page": 3, "select": WORK_FIELDS})
            best, score = None, 0.0
            for cand in data.get("results", []):
                s = SequenceMatcher(None, norm_title(it["title"]), norm_title(cand.get("display_name"))).ratio()
                if s > score:
                    best, score = cand, s
            if best is not None and score > 0.9:
                w = best
        if w is None:
            misses += 1
            continue
        by_key[it["key"]] = w
    print(f"matched {len(by_key)}/{len(items)} library items in OpenAlex ({misses} unmatched)")
    return by_key


def rescue_unmatched(items, by_key):
    """Some library items fail the DOI/title lookup (odd DOIs, subtitles,
    typos) yet are cited by many matched papers. Look at the most-cited
    outside works and adopt any whose title matches an unmatched item."""
    unmatched = {it["key"]: norm_title(it["title"]) for it in items if it["key"] not in by_key}
    if not unmatched:
        return 0
    lib = {short(w["id"]) for w in by_key.values()}
    counter = Counter(r_ for w in by_key.values()
                      for r_ in {short(x) for x in w.get("referenced_works") or []} if r_ not in lib)
    cands = [r_ for r_, c in counter.most_common(400) if c >= 2]
    rescued = 0
    for batch in chunks(cands, 50):
        data = get("/works", {"filter": "openalex:" + "|".join(batch), "per-page": 50, "select": WORK_FIELDS})
        for w in data.get("results", []):
            t = norm_title(w.get("display_name"))
            for k, ut in list(unmatched.items()):
                if t == ut or (len(t) > 25 and SequenceMatcher(None, t, ut).ratio() > 0.93):
                    by_key[k] = w
                    del unmatched[k]
                    rescued += 1
                    break
    return rescued


def ext_record(w, **extra):
    loc = (w.get("primary_location") or {}).get("source") or {}
    auths = [a["author"]["display_name"] for a in (w.get("authorships") or [])[:4] if a.get("author")]
    return {
        "id": short(w["id"]),
        "title": w.get("display_name") or "",
        "year": w.get("publication_year"),
        "authors": auths,
        "venue": loc.get("display_name") or "",
        "doi": (w.get("doi") or "").replace("https://doi.org/", ""),
        "cites": w.get("cited_by_count") or 0,
        **extra,
    }


def main():
    RAW.mkdir(parents=True, exist_ok=True)
    items = json.loads((CACHE / "zotero_items.json").read_text())
    by_key = lookup_library(items)
    n_rescued = rescue_unmatched(items, by_key)
    print(f"rescued {n_rescued} more library items via the citation graph ({len(by_key)} matched)")

    lib_ids = {short(w["id"]): k for k, w in by_key.items()}

    # --- per-paper record ---------------------------------------------------
    papers = {}
    ref_counter = Counter()
    for k, w in by_key.items():
        refs = [short(r) for r in w.get("referenced_works") or []]
        topic = w.get("primary_topic") or {}
        papers[k] = {
            "oa": short(w["id"]),
            "cites": w.get("cited_by_count") or 0,
            "refs": refs,
            "abstract": abstract_from_index(w.get("abstract_inverted_index")),
            "topic": topic.get("display_name"),
            "subfield": (topic.get("subfield") or {}).get("display_name"),
            "field": (topic.get("field") or {}).get("display_name"),
            "oa_year": w.get("publication_year"),
        }
        for r in set(refs):
            if r not in lib_ids:
                ref_counter[r] += 1

    # --- foundations: outside works cited by many library papers -------------
    top_refs = [r for r, c in ref_counter.most_common(120) if c >= 3]
    foundations = []
    for batch in chunks(top_refs, 50):
        data = get("/works", {"filter": "openalex:" + "|".join(batch), "per-page": 50, "select": EXT_FIELDS})
        for w in data.get("results", []):
            sid = short(w["id"])
            citers = [k for k, p in papers.items() if sid in p["refs"]]
            foundations.append(ext_record(w, libCites=ref_counter[sid], citedBy=citers))
    foundations.sort(key=lambda x: (-x["libCites"], -x["cites"]))
    print(f"{len(foundations)} foundation papers (cited by >=3 library papers)")

    # --- frontier: newer outside works that cite many library papers ---------
    lib_oa = list(lib_ids)
    cand = {}
    for batch in chunks(lib_oa, 50):
        for page in (1, 2):
            data = get(
                "/works",
                {
                    "filter": "cites:" + "|".join(batch) + ",from_publication_date:2018-01-01",
                    "sort": "cited_by_count:desc",
                    "per-page": 200,
                    "page": page,
                    "select": EXT_FIELDS,
                },
            )
            for w in data.get("results", []):
                cand[short(w["id"])] = w
    frontier = []
    for sid, w in cand.items():
        if sid in lib_ids:
            continue
        refs = {short(r) for r in w.get("referenced_works") or []}
        hits = [lib_ids[r] for r in refs if r in lib_ids]
        if len(hits) >= 4:
            frontier.append(ext_record(w, libCites=len(hits), cites_lib=hits))
    frontier.sort(key=lambda x: (-x["libCites"], -x["cites"]))
    frontier = frontier[:120]
    print(f"{len(frontier)} frontier papers (cite >=4 library papers)")

    out = {
        "papers": papers,
        "foundations": foundations,
        "frontier": frontier,
    }
    (CACHE / "openalex.json").write_text(json.dumps(out))

    # quick stats
    internal = sum(1 for p in papers.values() for r in p["refs"] if r in lib_ids)
    print(f"{internal} direct citation links inside the library")


if __name__ == "__main__":
    main()
