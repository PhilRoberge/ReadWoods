"""Run the whole ZoteRoute pipeline: Zotero -> OpenAlex -> embeddings -> map.

    python pipeline/run.py                  # everything, reading ~/Zotero
    python pipeline/run.py --zotero-dir D   # a Zotero data directory elsewhere
    python pipeline/run.py --from 4         # only re-cluster / re-layout
    python pipeline/run.py --rename         # after editing names.json: refresh
                                            # each named cluster's anchor papers

OpenAlex responses and model downloads are cached, so re-runs are quick.
"""
import argparse
import json
import math
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
STEPS = ["01_zotero.py", "02_openalex.py", "03_embed.py", "04_build.py"]


def refresh_anchors():
    """Re-point each human name at the cluster currently wearing it."""
    data = json.loads((HERE.parent / "docs/data/library.json").read_text())
    names_file = HERE / "names.json"
    names = json.loads(names_file.read_text())
    papers = data["papers"]

    def top(field, val, k):
        ps = [p for p in papers if p[field] == val]
        ps.sort(key=lambda p: -(p["inLib"] * 3 + math.log1p(p["c"])))
        return [p["zkey"] for p in ps[:k]]

    for kind, field, k in (("groves", "g", 8), ("regions", "r", 10)):
        by_name = {c["name"]: c["id"] for c in data[kind]}
        for entry in names.get(kind, []):
            if entry["name"] in by_name:
                entry["anchors"] = top(field, by_name[entry["name"]], k)
    names_file.write_text(json.dumps(names, indent=1, ensure_ascii=False))
    print("refreshed anchors in pipeline/names.json")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--zotero-dir", help="Zotero data directory (default ~/Zotero)")
    ap.add_argument("--from", dest="start", type=int, default=1, help="start at step N (1-4)")
    ap.add_argument("--rename", action="store_true", help="refresh name anchors and rebuild")
    args = ap.parse_args()

    if args.rename:
        refresh_anchors()
        args.start = 4

    for i, step in enumerate(STEPS, 1):
        if i < args.start:
            continue
        print(f"\n── step {i}: {step}")
        cmd = [sys.executable, str(HERE / step)]
        if step == "01_zotero.py" and args.zotero_dir:
            cmd += ["--zotero-dir", args.zotero_dir]
        subprocess.run(cmd, check=True)
    print("\nDone. Preview with:  python -m http.server -d docs 8000")


if __name__ == "__main__":
    main()
