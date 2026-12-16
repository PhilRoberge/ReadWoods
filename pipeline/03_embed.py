"""Step 3: embed every paper two ways.

  * semantic  — SPECTER2 (allenai/specter2_base), a transformer trained on
                scientific papers, over title + abstract (falling back to the
                OpenAlex abstract, then the first page of the PDF's full text)
  * citation  — the paper's reference list as a TF-IDF vector over all cited
                works, compressed with truncated SVD. Two papers that cite the
                same things land close together (bibliographic coupling), the
                same signal Connected Papers uses.

Output: pipeline/cache/embeddings.npz
"""
import json
import re
from pathlib import Path

import numpy as np
import torch
from scipy.sparse import csr_matrix
from sklearn.decomposition import TruncatedSVD
from sklearn.feature_extraction.text import TfidfTransformer
from sklearn.preprocessing import normalize
from huggingface_hub import hf_hub_download
from transformers import AutoConfig, AutoModel, AutoTokenizer

HERE = Path(__file__).resolve().parent
CACHE = HERE / "cache"
MODEL = "allenai/specter2_base"


def paper_text(it, oa):
    abstract = it["abstract"] or (oa or {}).get("abstract") or ""
    if len(abstract) < 200 and it["fulltext"]:
        abstract = (abstract + " " + it["fulltext"][:2500]).strip()
    return it["title"], abstract


def semantic(items, oa_papers):
    tok = AutoTokenizer.from_pretrained(MODEL)
    # specter2_base ships only a pytorch .bin; load its weights directly
    # (weights_only=True) so this works on older torch builds too.
    model = AutoModel.from_config(AutoConfig.from_pretrained(MODEL))
    state = torch.load(hf_hub_download(MODEL, "pytorch_model.bin"), map_location="cpu",
                       weights_only=True)
    state = {re.sub(r"^bert\.", "", k): v for k, v in state.items()}
    missing, _ = model.load_state_dict(state, strict=False)
    assert not [m for m in missing if "pooler" not in m], missing
    model.eval()
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    model.to(device)
    texts = []
    for it in items:
        t, a = paper_text(it, oa_papers.get(it["key"]))
        texts.append(t + tok.sep_token + a)
    out = []
    with torch.no_grad():
        for i in range(0, len(texts), 16):
            enc = tok(texts[i : i + 16], padding=True, truncation=True, max_length=512,
                      return_tensors="pt").to(device)
            cls = model(**enc).last_hidden_state[:, 0, :]
            out.append(cls.cpu().numpy())
            print(f"  embedded {min(i + 16, len(texts))}/{len(texts)}", end="\r")
    print()
    return normalize(np.vstack(out))


def citation(items, oa_papers, dims=48):
    vocab = {}
    rows, cols = [], []
    for i, it in enumerate(items):
        refs = (oa_papers.get(it["key"]) or {}).get("refs", [])
        # a paper also "cites" itself so that citing papers and the cited paper meet
        own = (oa_papers.get(it["key"]) or {}).get("oa")
        for r in set(refs + ([own] if own else [])):
            j = vocab.setdefault(r, len(vocab))
            rows.append(i)
            cols.append(j)
    m = csr_matrix((np.ones(len(rows)), (rows, cols)), shape=(len(items), len(vocab)))
    # drop references cited by only one library paper: they can't link anything
    keep = np.asarray((m > 0).sum(0)).ravel() >= 2
    m = m[:, keep]
    tf = TfidfTransformer(sublinear_tf=True).fit_transform(m)
    svd = TruncatedSVD(n_components=dims, random_state=7).fit_transform(tf)
    has = np.asarray(m.sum(1)).ravel() > 0
    return normalize(svd), has, m


def main():
    items = json.loads((CACHE / "zotero_items.json").read_text())
    oa = json.loads((CACHE / "openalex.json").read_text())["papers"]
    print(f"semantic embeddings with {MODEL}")
    sem = semantic(items, oa)
    cit, has_cit, _ = citation(items, oa)
    print(f"citation embeddings: {has_cit.sum()}/{len(items)} papers have linkable references")
    np.savez(CACHE / "embeddings.npz", sem=sem, cit=cit, has_cit=has_cit,
             keys=np.array([it["key"] for it in items]))


if __name__ == "__main__":
    main()
