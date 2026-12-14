"""Global step 6 - static files for the web app, one folder per country, plus a world overview.

Run after g01-g03 and `FL_SCOPE=global python 04_harmonize.py`.

  <out>/index.json                 every country: ISO3 code, ISO2 code (for translated names), name, bbox
  <out>/world.json                 1 degree cells x year totals (harmonized, vegetation fires) for the globe
  <out>/<ISO3>/meta.json           record, baseline, coverage, harmonization summary (same shape as 06)
  <out>/<ISO3>/monthly.json        harmonized 0.25 degree cell x month table (same shape as 06)
  <out>/<ISO3>/adm1.json           admin-1 outlines from geoBoundaries (when published)

A 0.25 degree cell belongs to every country whose FIRMS country file has a
detection in it, so border cells appear in both countries (same values).

    FL_SCOPE=global python pipeline/g06_export_global.py --out data/web
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import time
from pathlib import Path

import numpy as np
import pandas as pd
import pycountry
import requests

os.environ.setdefault("FL_SCOPE", "global")
from lib import INTERIM, PROCESSED, ROOT, WEB_DATA, cell_center, coarsen, load_config, month_coverage  # noqa: E402

ADM1_API = "https://www.geoboundaries.org/api/current/gbOpen/{iso}/ADM1/"
MAX_POINTS = 300
# FIRMS country file names that pycountry does not resolve on its own
ALIASES = {
    "Bolivia": "BOL", "Brunei": "BRN", "Cape Verde": "CPV", "Congo": "COG", "Republic of Congo": "COG",
    "Democratic Republic of the Congo": "COD", "Democratic Republic of Congo": "COD", "Czech Republic": "CZE",
    "East Timor": "TLS", "Ivory Coast": "CIV", "Cote d'Ivoire": "CIV", "Iran": "IRN", "Kosovo": "XKX",
    "Laos": "LAO", "Macedonia": "MKD", "Micronesia": "FSM", "Moldova": "MDA", "North Korea": "PRK",
    "Palestina": "PSE", "Palestine": "PSE", "Russia": "RUS", "South Korea": "KOR", "Swaziland": "SWZ",
    "Syria": "SYR", "Taiwan": "TWN", "Tanzania": "TZA", "The Gambia": "GMB", "Gambia": "GMB",
    "Turkey": "TUR", "Vatican City": "VAT", "Venezuela": "VEN", "Vietnam": "VNM", "Bahamas": "BHS",
    "The Bahamas": "BHS", "Northern Cyprus": "CYP", "Somaliland": "SOM", "Western Sahara": "ESH",
    "Falkland Islands": "FLK", "Saint Helena": "SHN", "Reunion": "REU", "Curacao": "CUW",
    "Republic of Korea": "KOR", "Dem Rep Korea": "PRK", "Cote d Ivoire": "CIV", "Lao PDR": "LAO",
    "Macedonia Former Yugoslav Republic of": "MKD", "Faeroe Islands": "FRO", "Saint-Barthelemy": "BLM",
    "Saint-Martin": "MAF", "Sint Maarten": "SXM", "French Southern and Antarctic Lands": "ATF",
    "Heard I and McDonald Islands": "HMD", "South Georgia and South Sandwich Islands": "SGS",
    "United States Virgin Islands": "VIR", "Wallis and Futuna Islands": "WLF",
}


def iso_of(name: str) -> tuple[str, str, str] | None:
    """(ISO3, ISO2, English name) for a FIRMS country file name."""
    code = ALIASES.get(name)
    c = pycountry.countries.get(alpha_3=code) if code and code != "XKX" else None
    if code == "XKX":
        return "XKX", "XK", "Kosovo"
    if c is None:
        try:
            c = pycountry.countries.lookup(name)
        except LookupError:
            try:
                c = pycountry.countries.search_fuzzy(name)[0]
            except LookupError:
                return None
    return c.alpha_3, c.alpha_2, getattr(c, "common_name", None) or c.name


def r1(s) -> list[float]:
    return [round(float(v), 1) for v in s]


def compact(rows: pd.DataFrame, pos: dict, obs_from: int) -> dict:
    """Format 2 of monthly.json (web/src/data.ts expands it). Rows sorted by month, then cell:
    `runs` [[ym, n], ...]; `c` cell index as the step from the previous row of the same month;
    `h`, `m` per row; `lo`/`hi` only for the first `nb` rows (backcast months; later they equal h);
    `a` (static sources included) only where it differs from h: `ai` row steps, `av` values."""
    rows = rows.sort_values(["ym", "dcell"])
    idx = rows["dcell"].map(pos).to_numpy()
    ym = rows["ym"].to_numpy()
    new_run = np.r_[True, ym[1:] != ym[:-1]]
    step = np.where(new_run, idx, idx - np.r_[0, idx[:-1]])
    starts = np.flatnonzero(new_run)
    runs = [[int(ym[i]), int(n)] for i, n in zip(starts, np.diff(np.r_[starts, len(ym)]))]
    h, a = np.round(rows["h"].to_numpy(), 1), np.round(rows["a"].to_numpy(), 1)
    nb = int((ym < obs_from).sum())
    diff = np.flatnonzero(a != h)
    return {
        "v": 2, "runs": runs, "c": [int(v) for v in step], "h": r1(h), "m": r1(rows["modis"]),
        "nb": nb, "lo": r1(rows["lo"].to_numpy()[:nb]), "hi": r1(rows["hi"].to_numpy()[:nb]),
        "ai": [int(v) for v in np.diff(np.r_[0, diff])], "av": r1(a[diff]),
    }


def adm1(iso: str) -> list | None:
    def area(ring):
        return abs(sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(ring, ring[1:]))) / 2
    try:
        meta = requests.get(ADM1_API.format(iso=iso), timeout=60)
        if meta.status_code != 200:
            return None
        geo = requests.get(meta.json()["simplifiedGeometryGeoJSON"], timeout=180).json()
    except (requests.RequestException, ValueError, KeyError):
        return None
    out = []
    for f in geo["features"]:
        g = f["geometry"]
        if not g:
            continue
        polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
        ring = max((p[0] for p in polys), key=area)
        step = max(1, len(ring) // MAX_POINTS)
        out.append({"name": f["properties"].get("shapeName", "?"),
                    "ring": [[round(x, 3), round(y, 3)] for x, y in ring[::step]]})
    return sorted(out, key=lambda r: r["name"])


def bbox_of(lon: np.ndarray, lat: np.ndarray, size: float) -> list[float]:
    """Bounding box of cell corners; across the antimeridian the east edge may exceed 180."""
    w, e = float(lon.min()), float(lon.max() + size)
    shifted = np.where(lon < 0, lon + 360, lon)
    if e - w > 180 and float(shifted.max() + size - shifted.min()) < e - w:
        w, e = float(shifted.min()), float(shifted.max() + size)
        if w >= 180:
            w, e = w - 360, e - 360
    return [round(w, 4), round(float(lat.min()), 4), round(e, 4), round(float(lat.max() + size), 4)]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(ROOT / "data" / "web"))
    ap.add_argument("--no-adm1", action="store_true")
    a = ap.parse_args()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    cfg = load_config()
    g = cfg["grid"]
    per_deg = g["fine_per_degree"] / g["display_factor"]
    size = 1 / per_deg

    grid = pd.read_parquet(PROCESSED / "monthly_grid.parquet",
                           columns=["dcell", "year", "month", "variant", "h", "lo", "hi", "modis"])
    veg = grid[grid["variant"] == "veg"].drop(columns="variant").set_index(["dcell", "year", "month"])
    allv = grid.loc[grid["variant"] == "all", ["dcell", "year", "month", "h"]].set_index(["dcell", "year", "month"])["h"]
    del grid
    t = veg.join(allv.rename("a"), how="outer").fillna(0).reset_index()
    del veg, allv
    t = t[(t["h"] > 0) | (t["a"] > 0) | (t["modis"] > 0)]
    t = t[t["year"] >= cfg["years"]["start"]].sort_values(["year", "month", "dcell"]).reset_index(drop=True)
    t["ym"] = (t["year"].astype("int32") * 100 + t["month"].astype("int32"))
    print(f"{len(t):,} cell-months, {t['dcell'].nunique():,} cells", flush=True)

    record = json.loads((INTERIM / "record.json").read_text(encoding="utf-8"))
    harm = json.loads((PROCESSED / "harmonization.json").read_text(encoding="utf-8"))
    years = list(range(cfg["years"]["start"], int(record["data_end"][:4]) + 1))
    cov = month_coverage(years, pd.Timestamp(record["data_start"]), pd.Timestamp(record["data_end"]),
                         cfg.get("known_gaps", []))
    coverage = [{"ym": int(r.year * 100 + r.month), "status": r.status, "note": r.note or ""}
                for r in cov.fillna("").itertuples() if r.status != "ok"]
    shared = {
        "years": years,
        "data_start": record["data_start"][:10],
        "data_end": record["data_end"][:10],
        "baseline": [cfg["baseline"]["start"], cfg["baseline"]["end"]],
        "coverage": coverage,
        "harmonization": {k: harm[k] for k in ["target_unit", "viirs_observed_from", "viirs_reference",
                                               "overlap_years", "calibration_units", "band", "validation"]},
        "filters": cfg["filters"],
        "hotspot_rows": {},
        "generated_utc": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
    }

    # ---- world overview: 1 degree x year (vegetation fires, harmonized)
    w = t.assign(r1=coarsen(t["dcell"], int(per_deg), 4)).groupby(["r1", "year"], as_index=False)["h"].sum()
    w = w[w["h"] > 0]
    wcells = np.sort(w["r1"].unique())
    wlon, wlat = cell_center(wcells, 1.0)
    widx = {int(c): i for i, c in enumerate(wcells)}
    world = {"cell_size_deg": 1.0, "cells": [[float(x - 0.5), float(y - 0.5)] for x, y in zip(wlon, wlat)],
             "c": [widx[int(c)] for c in w["r1"]], "y": [int(v) for v in w["year"]], "h": r1(w["h"]),
             "data_end": record["data_end"]}
    (out / "world.json").write_text(json.dumps(world, separators=(",", ":")), encoding="utf-8")

    # ---- countries
    cc = pd.read_parquet(INTERIM / "cell_country.parquet")
    names = sorted(cc["country"].unique())
    resolved = {n: iso_of(n) for n in names}
    missing = [n for n, v in resolved.items() if v is None]
    if missing:
        print("UNRESOLVED country names (skipped):", missing)
    cc["iso3"] = cc["country"].map(lambda n: resolved[n][0] if resolved[n] else None)
    cc = cc.dropna(subset=["iso3"]).drop_duplicates(["dcell", "iso3"])
    obs_from = int(harm["viirs_observed_from"].replace("-", ""))
    index, total = [], 0
    by_cell = t.groupby("dcell").indices
    for iso3, part in cc.groupby("iso3"):
        cells = np.sort(np.array([c for c in part["dcell"].unique() if c in by_cell], dtype="int64"))
        if not len(cells):
            continue
        rows = t.iloc[np.sort(np.concatenate([by_cell[c] for c in cells]))]
        lon, lat = cell_center(cells, per_deg)
        sw_lon, sw_lat = lon - size / 2, lat - size / 2
        pos = {int(c): i for i, c in enumerate(cells)}
        monthly = {
            "cell_size_deg": size,
            "cells": [[round(float(x), 4), round(float(y), 4)] for x, y in zip(sw_lon, sw_lat)],
            **compact(rows, pos, obs_from),
        }
        iso2, name = next((v[1], v[2]) for v in resolved.values() if v and v[0] == iso3)
        bbox = bbox_of(sw_lon, sw_lat, size)
        d = out / iso3
        d.mkdir(exist_ok=True)
        (d / "monthly.json").write_text(json.dumps(monthly, separators=(",", ":")), encoding="utf-8")
        meta = {"code": iso3, "name": name, "bbox": bbox, **shared}
        # raw hotspot files already published for a country (the Morocco demo) stay listed
        old = WEB_DATA / iso3 / "meta.json"
        if old.exists():
            meta["hotspot_rows"] = json.loads(old.read_text(encoding="utf-8")).get("hotspot_rows", {})
        (d / "meta.json").write_text(json.dumps(meta, indent=1), encoding="utf-8")
        if not a.no_adm1 and not (d / "adm1.json").exists():
            regions = adm1(iso3)
            if regions:
                (d / "adm1.json").write_text(json.dumps(regions, ensure_ascii=False, separators=(",", ":")),
                                             encoding="utf-8")
            time.sleep(0.5)
        # 1 degree cells with fire records: the app finds the countries a drawn area touches with them
        r1_ids = np.unique((np.floor(sw_lat).astype(int) + 90) * 360 + (np.floor(sw_lon).astype(int) + 180))
        index.append({"code": iso3, "iso2": iso2, "name": name, "bbox": bbox, "cells": int(len(cells)),
                      "r1": [int(v) for v in r1_ids]})
        total += (d / "monthly.json").stat().st_size
    index.sort(key=lambda r: r["name"])
    (out / "index.json").write_text(json.dumps({"default": "MAR", "regions": index}, separators=(",", ":")),
                                    encoding="utf-8")
    big = sorted(index, key=lambda r: -r["cells"])[:5]
    print(f"{len(index)} countries, monthly files {total / 1e6:.0f} MB; largest: "
          + ", ".join(f"{r['code']} {r['cells']} cells" for r in big))


if __name__ == "__main__":
    main()
