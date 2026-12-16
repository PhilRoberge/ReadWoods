# ZoteRoute

**A map of everything in a Zotero library.** Part [Connected Papers](https://www.connectedpapers.com), part UMAP cluster map: every saved paper becomes a dot, placed by *what it says* and *who it cites*, grouped into named **districts** and **regions**, and threaded together by the citation routes between them.

Live: [philroberge.github.io/ReadWoods](https://philroberge.github.io/ReadWoods/) (the repo keeps its original name for now, so the link stays the same).

![The ZoteRoute map: 498 papers in 16 districts](docs/assets/preview.jpg)

Click any paper and the whole map folds into a Connected-Papers-style graph of its closest neighbours:

![Connected-papers graph around one paper, coloured by year](docs/assets/preview-graph.jpg)

## What you can do

- **Morph between three layouts.** *Fused* (meaning + citations), *Meaning* (SPECTER2 text embeddings only) and *Citations* (bibliographic coupling). Points glide between them so you can see which neighbours are close because they say the same thing and which are close because they cite the same work.
- **Explore connections.** Double-click a paper, or hit *Explore connections*, to get a force-directed graph of its 20 most similar papers plus everything it cites or is cited by in your library. Click any node to re-centre. Colour by year to get the familiar light-to-dark, old-to-new gradient.
- **Follow citation routes.** Hover a paper to light up its citations, with dots flowing from the citing paper to the cited one.
- **Play the library through time.** ▶ fills the map in year by year. Drag on the timeline to filter by publication year.
- **Filter** by Zotero collection or by search (titles, authors, keywords, venue), or click a district to fly to it.
- **Read** abstracts (fetched live from OpenAlex), open the DOI, or jump straight to the item in Zotero desktop (`zotero://` link).
- **Find gaps.** *Foundations* lists outside papers your library cites again and again but never saved (Connected Papers' "prior works"). *Frontier* lists recent papers that cite many of yours ("derivative works"). *Place on map* drops a star where each one would sit.
- **See how districts talk.** A chord diagram of citation flows between districts, the busiest routes, and the **interchanges**: papers whose neighbours span several districts.

## How it works

```
Zotero (zotero.sqlite)  ─►  01_zotero.py    titles, authors, abstracts, DOIs, collections,
                                            Zotero's own full-text index (read-only copy)
OpenAlex API            ─►  02_openalex.py  reference lists → in-library citations,
                                            foundations (prior works), frontier (derivative works)
SPECTER2 + references   ─►  03_embed.py     768-d text embedding + TF-IDF/SVD citation fingerprint
UMAP + Ward + c-TF-IDF  ─►  04_build.py     3 aligned 2-D layouts, 16 districts in 6 regions,
                                            keyword labels, neighbours, interchanges, flows
                            docs/data/library.json  →  docs/ (static HTML + D3 canvas)
```

- **Similarity** is the 50/50 fusion of SPECTER2 cosine (title + abstract, falling back to the PDF's first pages) and bibliographic coupling (shared references, TF-IDF weighted). That's the same signal Connected Papers uses, plus the language model.
- **Clusters** come from Ward linkage on an 8-D UMAP of the fused vectors, cut twice so regions nest districts.
- **Names** are keyword-generated, with optional hand-written names in [`pipeline/names.json`](pipeline/names.json). Each name is pinned to a few *anchor papers*, so it follows its cluster across re-runs and drops back to keywords if the cluster changes too much.
- **Colours** start from one base colour per region (set in `names.json`); its districts fan out around it in hue and lightness. The six region colours were checked for colour-blind separation against a white background.

## Run it on your own library

Needs Python 3.10+ and a local Zotero install. Zotero can stay open; the database is copied before it's read.

```bash
git clone https://github.com/PhilRoberge/ReadWoods && cd ReadWoods
pip install -r requirements.txt
python pipeline/run.py                     # ~2 min for 500 papers; reads ~/Zotero
python -m http.server -d docs 8000         # open http://localhost:8000
```

Options:

```bash
python pipeline/run.py --zotero-dir "/path/to/Zotero"   # non-default data directory
python pipeline/run.py --from 4                         # just re-cluster / re-layout
python pipeline/run.py --rename                         # after editing names.json
```

Edit [`pipeline/config.json`](pipeline/config.json) to set the title and owner, the number of districts (`groves`) and regions, and which collection names to keep private.

## Hosting on GitHub Pages

The site is fully static. In the repo's **Settings → Pages**, choose *Deploy from a branch*, branch `main`, folder `/docs`.

## Privacy: what gets published

`docs/data/library.json` contains, for each paper: title, author surnames, year, venue, DOI/URL, OpenAlex id, citation count, a few keywords, its Zotero item key, and the names of collections it belongs to (minus any matching `exclude_collections` in `config.json`). It does **not** contain abstracts, notes, annotations, tags or full text. Those stay in `pipeline/cache/`, which is git-ignored. Abstracts in the side panel are fetched live from OpenAlex by the viewer's browser.

Only DOIs and titles of published papers are sent to OpenAlex. No account, email or API key is needed.

## Credits

Citation data from [OpenAlex](https://openalex.org) (CC0). Embeddings from [SPECTER2](https://huggingface.co/allenai/specter2_base) (Allen Institute for AI). Layout by [UMAP](https://umap-learn.readthedocs.io). Drawn with [D3](https://d3js.org). Type: [Bricolage Grotesque](https://fonts.google.com/specimen/Bricolage+Grotesque) and [IBM Plex](https://www.ibm.com/plex/).

MIT licensed.
