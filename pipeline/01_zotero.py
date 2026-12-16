"""Step 1: read a local Zotero library straight from zotero.sqlite.

Zotero keeps the database locked while it is running, so we copy it to a
temp file first and open the copy read-only. Nothing is written back.

Output: pipeline/cache/zotero_items.json
"""
import argparse
import json
import os
import re
import shutil
import sqlite3
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
CACHE = HERE / "cache"

SKIP_TYPES = {"attachment", "note", "annotation"}


def open_db(zotero_dir: Path) -> sqlite3.Connection:
    src = zotero_dir / "zotero.sqlite"
    if not src.exists():
        raise SystemExit(f"Could not find {src}. Pass --zotero-dir.")
    tmp = Path(tempfile.mkdtemp()) / "zotero.sqlite"
    shutil.copy2(src, tmp)
    con = sqlite3.connect(f"file:{tmp}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    return con


def year_of(date: str | None):
    if not date:
        return None
    m = re.search(r"(1[89]\d\d|20\d\d)", date)
    return int(m.group(1)) if m else None


def strip_html(s: str) -> str:
    s = re.sub(r"<[^>]+>", "", s or "")
    return re.sub(r"\s+", " ", s.replace("&amp;", "&")).strip()


def clean_fulltext(txt: str, limit: int = 6000) -> str:
    txt = re.sub(r"-\n(\w)", r"\1", txt)          # de-hyphenate line breaks
    txt = re.sub(r"\s+", " ", txt)
    return txt[:limit].strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--zotero-dir", default=os.path.expanduser("~/Zotero"))
    args = ap.parse_args()
    zdir = Path(args.zotero_dir)
    con = open_db(zdir)

    items = {}
    for r in con.execute(
        """select i.itemID, i.key, i.dateAdded, it.typeName
           from items i join itemTypes it using(itemTypeID)
           left join deletedItems d using(itemID)
           where d.itemID is null"""
    ):
        if r["typeName"] in SKIP_TYPES:
            continue
        items[r["itemID"]] = {
            "key": r["key"],
            "type": r["typeName"],
            "dateAdded": r["dateAdded"],
            "fields": {},
            "creators": [],
            "tags": [],
            "collections": [],
            "fulltext": "",
        }

    for r in con.execute(
        """select d.itemID, f.fieldName, v.value from itemData d
           join fields f using(fieldID) join itemDataValues v using(valueID)"""
    ):
        if r["itemID"] in items:
            items[r["itemID"]]["fields"][r["fieldName"]] = r["value"]

    for r in con.execute(
        """select ic.itemID, c.firstName, c.lastName, ct.creatorType, ic.orderIndex
           from itemCreators ic join creators c using(creatorID)
           join creatorTypes ct using(creatorTypeID)
           order by ic.itemID, ic.orderIndex"""
    ):
        if r["itemID"] in items and r["creatorType"] in ("author", "editor", "contributor"):
            items[r["itemID"]]["creators"].append(
                {"first": r["firstName"] or "", "last": r["lastName"] or ""}
            )

    for r in con.execute(
        "select it.itemID, t.name from itemTags it join tags t using(tagID)"
    ):
        if r["itemID"] in items:
            items[r["itemID"]]["tags"].append(r["name"])

    # collection paths ("Parent / Child")
    cols = {
        r["collectionID"]: (r["collectionName"], r["parentCollectionID"])
        for r in con.execute(
            "select collectionID, collectionName, parentCollectionID from collections"
        )
    }

    def col_path(cid):
        name, parent = cols[cid]
        return f"{col_path(parent)} / {name}" if parent in cols else name

    for r in con.execute("select collectionID, itemID from collectionItems"):
        if r["itemID"] in items and r["collectionID"] in cols:
            items[r["itemID"]]["collections"].append(col_path(r["collectionID"]))

    # Zotero's own full-text index cache sits next to each PDF
    for r in con.execute(
        """select a.parentItemID, i.key from itemAttachments a
           join items i on i.itemID = a.itemID
           where a.contentType = 'application/pdf' and a.parentItemID is not null"""
    ):
        pid = r["parentItemID"]
        if pid not in items or items[pid]["fulltext"]:
            continue
        cache = zdir / "storage" / r["key"] / ".zotero-ft-cache"
        if cache.exists():
            try:
                items[pid]["fulltext"] = clean_fulltext(
                    cache.read_text(errors="ignore")
                )
            except OSError:
                pass

    out = []
    for it in items.values():
        f = it["fields"]
        title = strip_html(f.get("title") or "")
        if not title:
            continue
        doi = (f.get("DOI") or "").strip().lower()
        if not doi:
            m = re.search(r"10\.\d{4,9}/[^\s\"<>]+", f.get("extra", "") + " " + f.get("url", ""))
            doi = m.group(0).lower().rstrip(".") if m else ""
        out.append(
            {
                "key": it["key"],
                "type": it["type"],
                "title": title,
                "abstract": strip_html(f.get("abstractNote") or ""),
                "year": year_of(f.get("date")),
                "authors": [
                    (c["last"] + (", " + c["first"] if c["first"] else "")).strip(", ")
                    for c in it["creators"]
                ],
                "venue": f.get("publicationTitle")
                or f.get("bookTitle")
                or f.get("proceedingsTitle")
                or f.get("institution")
                or f.get("publisher")
                or f.get("websiteTitle")
                or "",
                "doi": doi,
                "url": f.get("url", ""),
                "tags": sorted(set(it["tags"])),
                "collections": sorted(set(it["collections"])),
                "dateAdded": it["dateAdded"],
                "fulltext": it["fulltext"],
            }
        )

    # drop duplicate entries (same title), keeping the richest copy
    def richness(o):
        return (bool(o["doi"]), bool(o["abstract"]), bool(o["fulltext"]), len(o["collections"]))

    best = {}
    for o in out:
        k = re.sub(r"[^a-z0-9]", "", o["title"].lower())
        if k not in best or richness(o) > richness(best[k]):
            if k in best:
                o["collections"] = sorted(set(o["collections"]) | set(best[k]["collections"]))
            best[k] = o
        else:
            best[k]["collections"] = sorted(set(best[k]["collections"]) | set(o["collections"]))
    if len(best) < len(out):
        print(f"merged {len(out) - len(best)} duplicate entries")
    out = list(best.values())

    CACHE.mkdir(exist_ok=True)
    (CACHE / "zotero_items.json").write_text(json.dumps(out, indent=1))
    n_doi = sum(1 for o in out if o["doi"])
    n_abs = sum(1 for o in out if o["abstract"])
    n_ft = sum(1 for o in out if o["fulltext"])
    print(f"{len(out)} items  |  {n_doi} DOIs  |  {n_abs} abstracts  |  {n_ft} full texts")


if __name__ == "__main__":
    main()
