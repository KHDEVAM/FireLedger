"""Global step 2 - the recent tail (after the last yearly worldwide file) from the FIRMS area API.

World bounding box, 5-day windows, per source: standard processing (SP) where it
exists, then NRT only for the days after the last SP day of that satellite, so SP
and NRT never overlap (same rule as 01_download.py). Rows get the common schema
and the confidence filter. Country is left empty: g03_grid_global.py keeps a tail
row only if its 0.25 degree cell is a land cell of the yearly country files.
Never uses VIIRS_SNPP_NRT (that feed ended on 2 Nov 2026). Needs FIRMS_MAP_KEY.

By default only MODIS and NOAA-20 are fetched: since the switch year (2019) the
harmonized record is NOAA-20 scaled to S-NPP, so S-NPP and NOAA-21 rows of the
tail would not change any value the app shows, and each world request is costly
in FIRMS transactions. `--sources all` fetches every tail source of config.yaml.

Output: data/interim/global/clean/tail-<SOURCE>_<year>.parquet
"""
from __future__ import annotations

import argparse
import datetime as dt
import io
import time

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import requests

from lib import INTERIM, confidence_ok, load_config, unify_schema

UA = {"User-Agent": "fireledger-pipeline/0.2"}
OUT = INTERIM / "global" / "clean"
WORLD = "-180,-90,180,90"
KEEP = ["latitude", "longitude", "acq_date", "acq_time", "family", "sat", "proc",
        "confidence", "frp", "daynight", "type", "country"]


def read_key() -> str:
    import importlib
    key = importlib.import_module("01_download").read_env_key()
    if not key:
        raise SystemExit("FIRMS_MAP_KEY is not set (environment or .env)")
    return key


def wait_for_budget(key: str, below: int = 2500) -> None:
    """A world request costs many FIRMS transactions (limit 5000 per 10 minutes): wait until enough are free."""
    url = f"https://firms.modaps.eosdis.nasa.gov/mapserver/mapkey_status/?MAP_KEY={key}"
    for _ in range(40):
        try:
            if requests.get(url, headers=UA, timeout=60).json().get("current_transactions", 0) < below:
                return
        except (requests.RequestException, ValueError):
            pass
        time.sleep(30)


def get_csv(url: str, key: str) -> pd.DataFrame | None:
    for attempt in range(30):
        wait_for_budget(key)
        try:
            r = requests.get(url, headers=UA, timeout=600)
            if r.status_code == 200 and r.text.startswith("latitude"):
                return pd.read_csv(io.StringIO(r.text), low_memory=False)
            if r.status_code == 200 and not r.text.strip():
                return None
            print(f"    HTTP {r.status_code} {r.text[:100]!r}", flush=True)
        except requests.RequestException as err:
            print(f"    {err}", flush=True)
        time.sleep(60)
    raise RuntimeError(f"failed: {url.split('/csv/')[0]}")


def main() -> None:
    cfg = load_config()
    ap = argparse.ArgumentParser()
    ap.add_argument("--sources", default="MODIS_SP,MODIS_NRT,VIIRS_NOAA20_SP,VIIRS_NOAA20_NRT")
    wanted = ap.parse_args().sources
    key = read_key()
    api = cfg["sources"]["api_base"]
    f = cfg["filters"]
    archive_years = [int(p.stem.rsplit("_", 1)[1]) for p in OUT.glob("*.parquet") if not p.stem.startswith("tail-")]
    tail_from = dt.date(max(archive_years) + 1, 1, 1)
    avail = pd.read_csv(io.StringIO(requests.get(f"{api}/data_availability/csv/{key}/ALL", headers=UA, timeout=60).text))
    avail = avail.set_index("data_id")
    sources = cfg["sources"]["tail_sources"]
    sp_end = {(m["sat"] or "MODIS"): dt.date.fromisoformat(avail.loc[s, "max_date"])
              for s, m in sources.items() if m["proc"] == "SP" and s in avail.index}
    print(f"tail from {tail_from}; last SP day per satellite: { {k: str(v) for k, v in sp_end.items()} }")
    for source, meta in sources.items():
        if wanted != "all" and source not in wanted.split(","):
            continue
        if source not in avail.index:
            print(f"  --   {source}: not listed by data_availability")
            continue
        if list(OUT.glob(f"tail-{source}_*.parquet")):
            print(f"  ok   {source}: already downloaded")
            continue
        start = max(tail_from, dt.date.fromisoformat(avail.loc[source, "min_date"]))
        if meta["proc"] == "NRT" and (meta["sat"] or "MODIS") in sp_end:
            start = max(start, sp_end[meta["sat"] or "MODIS"] + dt.timedelta(days=1))
        end = dt.date.fromisoformat(avail.loc[source, "max_date"])
        if start > end:
            print(f"  --   {source}: nothing after the yearly files")
            continue
        writers: dict[int, pq.ParquetWriter] = {}
        rows, day, t0 = 0, start, time.time()
        while day <= end:
            n = min(5, (end - day).days + 1)
            raw = get_csv(f"{api}/area/csv/{key}/{source}/{WORLD}/{n}/{day.isoformat()}", key)
            if raw is not None and len(raw):
                df = unify_schema(raw, meta["family"], meta["sat"], meta["proc"])
                df = df[confidence_ok(df, f["modis_min_confidence"], f["viirs_confidence"])]
                df = df.assign(country="", latitude=df["latitude"].astype("float32"),
                               longitude=df["longitude"].astype("float32"))[KEEP]
                for year, part in df.groupby(df["acq_date"].dt.year):
                    table = pa.Table.from_pandas(part, preserve_index=False)
                    if year not in writers:
                        writers[year] = pq.ParquetWriter(OUT / f"tail-{source}_{year}.part", table.schema, compression="zstd")
                    writers[year].write_table(table.cast(writers[year].schema))
                rows += len(df)
            day += dt.timedelta(days=n)
            print(f"    {source} up to {day - dt.timedelta(days=1)}: {rows:,} rows", flush=True)
        for year, w in writers.items():
            w.close()
            (OUT / f"tail-{source}_{year}.part").replace(OUT / f"tail-{source}_{year}.parquet")
        print(f"  ok   {source}: {start} -> {end}, {rows:,} rows kept ({time.time() - t0:.0f} s)", flush=True)


if __name__ == "__main__":
    main()
