"""Global step 1 - FIRMS yearly worldwide archives -> one cleaned Parquet file per sensor and year.

FIRMS publishes every year of every sensor as one zip holding a CSV per country
(https://firms.modaps.eosdis.nasa.gov/data/country/zips/<sensor>_<year>_all_countries.zip).
Each zip is streamed to disk, every country CSV is brought to the common schema
(lib.unify_schema), the confidence filter is applied, the country name taken from
the file name is kept, and the zip is deleted again. Disk use stays at one zip.

    python pipeline/g01_download_global.py                  # every sensor, 2000-2025
    python pipeline/g01_download_global.py --years 2023-2025 --sensors modis

Output: data/interim/global/clean/<sensor>_<year>.parquet
"""
from __future__ import annotations

import argparse
import io
import re
import time
import zipfile

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import requests

from lib import INTERIM, RAW, confidence_ok, load_config, unify_schema

UA = {"User-Agent": "fireledger-pipeline/0.2"}
ZIP_URL = "https://firms.modaps.eosdis.nasa.gov/data/country/zips/{sensor}_{year}_all_countries.zip"
OUT = INTERIM / "global" / "clean"
KEEP = ["latitude", "longitude", "acq_date", "acq_time", "family", "sat", "proc",
        "confidence", "frp", "daynight", "type", "country"]
# a per-country CSV inside the zip, e.g. modis/2023/modis_2023_Morocco.csv
MEMBER = re.compile(r"(?:^|/)[a-z0-9-]+_\d{4}_(?P<country>[^/]+)\.csv$", re.I)


def fetch(url: str, dest) -> bool:
    for attempt in range(4):
        try:
            with requests.get(url, headers=UA, stream=True, timeout=300) as r:
                if r.status_code == 404:
                    return False
                r.raise_for_status()
                with open(dest, "wb") as f:
                    for chunk in r.iter_content(1 << 22):
                        f.write(chunk)
            return True
        except requests.RequestException as err:
            print(f"    retry {attempt + 1}: {err}")
            time.sleep(20 * (attempt + 1))
    raise RuntimeError(f"download failed: {url}")


def convert(zip_path, family: str, sat: str | None, dest, cfg: dict) -> tuple[int, int]:
    f = cfg["filters"]
    tmp = dest.with_suffix(".part")
    writer, n_raw, n_kept = None, 0, 0
    with zipfile.ZipFile(zip_path) as z:
        for name in sorted(z.namelist()):
            m = MEMBER.search(name)
            if not m:
                continue
            with z.open(name) as fh:
                raw = pd.read_csv(io.TextIOWrapper(fh, encoding="utf-8"), low_memory=False)
            if raw.empty:
                continue
            n_raw += len(raw)
            df = unify_schema(raw, family, sat, None)
            df = df[confidence_ok(df, f["modis_min_confidence"], f["viirs_confidence"])]
            df = df.assign(country=m.group("country").replace("_", " "),
                           latitude=df["latitude"].astype("float32"),
                           longitude=df["longitude"].astype("float32"))[KEEP]
            n_kept += len(df)
            table = pa.Table.from_pandas(df, preserve_index=False)
            if writer is None:
                writer = pq.ParquetWriter(tmp, table.schema, compression="zstd")
            writer.write_table(table.cast(writer.schema))
    if writer is None:
        return n_raw, 0
    writer.close()
    tmp.replace(dest)
    return n_raw, n_kept


def main() -> None:
    cfg = load_config()
    ap = argparse.ArgumentParser()
    ap.add_argument("--years", default=f'{cfg["years"]["download_from"]}-{cfg["years"]["download_to"] - 1}')
    ap.add_argument("--sensors", default=",".join(cfg["sources"]["archive_sensors"]))
    a = ap.parse_args()
    y0, y1 = (int(v) for v in a.years.split("-"))
    OUT.mkdir(parents=True, exist_ok=True)
    tmp_dir = RAW / "global"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    for sensor in a.sensors.split(","):
        meta = cfg["sources"]["archive_sensors"][sensor]
        for year in range(y0, y1 + 1):
            dest = OUT / f"{sensor}_{year}.parquet"
            if dest.exists():
                continue
            zip_path = tmp_dir / f"{sensor}_{year}.zip"
            t0 = time.time()
            if not fetch(ZIP_URL.format(sensor=sensor, year=year), zip_path):
                print(f"  --   {sensor} {year}: not published")
                continue
            mb = zip_path.stat().st_size / 1e6
            n_raw, n_kept = convert(zip_path, meta["family"], meta["sat"], dest, cfg)
            zip_path.unlink()
            print(f"  ok   {sensor} {year}: {mb:.0f} MB zip, {n_raw:,} rows -> {n_kept:,} kept "
                  f"({time.time() - t0:.0f} s)", flush=True)


if __name__ == "__main__":
    main()
