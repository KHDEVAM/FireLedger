"""Global step 3 - cleaned detections -> monthly fire-cell-day series per 0.25 degree cell (DuckDB).

The same method as 03_grid.py, written in SQL so a whole year of worldwide VIIRS
(tens of millions of rows) is processed out of core:

  * every detection is snapped to the 0.01 degree grid (lib.fine_cell, same formula);
  * per series and day only the unique fine cells count (MODIS = Terra + Aqua union,
    VIIRS = all VIIRS satellites union, plus TERRA / SNPP / N20 / N21 alone);
  * the fine cell-days are summed per 0.25 degree display cell and month;
  * variants: `veg` (FIRMS type 0) and `all` (static / industrial sources too).

The daily table of 03_grid.py is not built for the world (nothing in the app reads it).

Outputs (data/interim/global): monthly_series.parquet, constellation.parquet,
cell_country.parquet (display cell -> FIRMS country file names), raw_counts.csv, record.json
"""
from __future__ import annotations

import json
import os
import time

import duckdb

from lib import INTERIM, load_config

G = INTERIM / "global"
SERIES = ["MODIS", "TERRA", "SNPP", "N20", "N21", "VIIRS"]


def main() -> None:
    cfg = load_config()
    g = cfg["grid"]
    per, factor = g["fine_per_degree"], g["display_factor"]
    ncol = 360 * per
    veg_types = ",".join(str(int(t)) for t in cfg["filters"]["vegetation_types"])
    files = sorted((G / "clean").glob("*.parquet"))
    years = {int(p.stem.rsplit("_", 1)[1]) for p in files}
    con = duckdb.connect(str(G / "work.duckdb"))
    con.execute("PRAGMA memory_limit='10GB'; PRAGMA threads=4; SET preserve_insertion_order=false")
    (G / "tmp").mkdir(exist_ok=True)
    con.execute(f"PRAGMA temp_directory='{G / 'tmp'}'")

    # land cells seen in the yearly country files; area-API tail rows (no country) must fall in one
    con.execute("CREATE TABLE land (dcell BIGINT)")
    monthly_parts, country_parts = [], []
    # archive years first, so the land mask is complete before a tail-only year is gridded
    years = sorted(years, key=lambda y: (any(p.stem.startswith("tail-") and p.stem.endswith(f"_{y}") for p in files), y))
    for year in years:
        t0 = time.time()
        paths = [str(p) for p in files if p.stem.endswith(f"_{year}")]
        out = G / "parts" / f"monthly_{year}.parquet"
        cc = G / "parts" / f"country_{year}.parquet"
        monthly_parts.append(str(out))
        country_parts.append(str(cc))
        # a year already gridded from the same inputs is reused
        if out.exists() and out.stat().st_mtime > max(os.path.getmtime(p) for p in paths):
            con.execute(f"INSERT INTO land SELECT DISTINCT dcell FROM read_parquet('{cc}') EXCEPT SELECT dcell FROM land")
            print(f"  {year}: reused", flush=True)
            continue
        src = "read_parquet([" + ",".join(f"'{p}'" for p in paths) + "])"
        # same snapping as lib.fine_cell: round to 1e-5 degree, floor with a tiny epsilon, clip
        con.execute(f"""
            CREATE OR REPLACE TEMP TABLE d AS
            SELECT CAST(acq_date AS DATE) AS date, family, sat, type, country,
                   LEAST(GREATEST(CAST(floor((round(CAST(latitude AS DOUBLE), 5) + 90) * {per} + 1e-7) AS BIGINT), 0), {180 * per - 1}) AS r,
                   LEAST(GREATEST(CAST(floor((round(CAST(longitude AS DOUBLE), 5) + 180) * {per} + 1e-7) AS BIGINT), 0), {ncol - 1}) AS c
            FROM {src}""")
        con.execute(f"""DELETE FROM d WHERE country = ''
                        AND (r // {factor}) * {ncol // factor} + (c // {factor}) NOT IN (SELECT dcell FROM land)""")
        con.execute(f"""
            CREATE OR REPLACE TEMP TABLE s AS
            SELECT date, series, r * {ncol} + c AS cell, (r // {factor}) * {ncol // factor} + (c // {factor}) AS dcell,
                   type IN ({veg_types}) AS veg
            FROM (
              SELECT date, 'MODIS' AS series, r, c, type FROM d WHERE family = 'MODIS'
              UNION ALL SELECT date, 'TERRA', r, c, type FROM d WHERE sat = 'Terra'
              UNION ALL SELECT date, 'VIIRS', r, c, type FROM d WHERE family = 'VIIRS'
              UNION ALL SELECT date, CASE sat WHEN 'N' THEN 'SNPP' ELSE sat END, r, c, type
                        FROM d WHERE family = 'VIIRS' AND sat IN ('N', 'N20', 'N21')
            )""")
        pivot = ", ".join(f"sum(CASE WHEN series = '{s}' THEN n ELSE 0 END)::INTEGER AS {s}" for s in SERIES)
        out.parent.mkdir(exist_ok=True)
        con.execute(f"""
            COPY (
              WITH cd AS (
                SELECT DISTINCT date, series, cell, dcell, 'veg' AS variant FROM s WHERE veg
                UNION ALL
                SELECT DISTINCT date, series, cell, dcell, 'all' AS variant FROM s
              ), n AS (
                SELECT dcell, year(date) AS year, month(date) AS month, variant, series, count(*) AS n
                FROM cd GROUP BY ALL
              )
              SELECT dcell::INTEGER AS dcell, year::SMALLINT AS year, month::TINYINT AS month, variant, {pivot}
              FROM n GROUP BY dcell, year, month, variant
            ) TO '{out}' (FORMAT parquet, COMPRESSION zstd)""")
        con.execute(f"""COPY (SELECT DISTINCT (r // {factor}) * {ncol // factor} + (c // {factor}) AS dcell, country
                              FROM d WHERE country <> '') TO '{cc}' (FORMAT parquet)""")
        con.execute(f"INSERT INTO land SELECT DISTINCT dcell FROM read_parquet('{cc}') EXCEPT SELECT dcell FROM land")
        cs = G / "parts" / f"const_{year}.parquet"
        con.execute(f"""COPY (SELECT year(date) AS year, month(date) AS month, family, count(DISTINCT sat) AS sats,
                               count(*) AS detections, min(date) AS first, max(date) AS last
                        FROM d GROUP BY ALL) TO '{cs}' (FORMAT parquet)""")
        n = con.execute(f"SELECT count(*) FROM read_parquet('{out}')").fetchone()[0]
        print(f"  {year}: {n:,} cell-month rows ({time.time() - t0:.0f} s)", flush=True)

    lst = lambda parts: "[" + ",".join(f"'{p}'" for p in parts) + "]"  # noqa: E731
    con.execute(f"COPY (SELECT * FROM read_parquet({lst(monthly_parts)}) ORDER BY variant, year, month, dcell) "
                f"TO '{G / 'monthly_series.parquet'}' (FORMAT parquet, COMPRESSION zstd)")
    con.execute(f"COPY (SELECT DISTINCT dcell, country FROM read_parquet({lst(country_parts)})) "
                f"TO '{G / 'cell_country.parquet'}' (FORMAT parquet)")
    const = con.execute(f"SELECT * FROM read_parquet({lst([p.replace('monthly_', 'const_') for p in monthly_parts])})").df()
    wide = const.pivot_table(index=["year", "month"], columns="family", values="sats", fill_value=0).reset_index()
    wide.columns.name = None
    wide.to_parquet(G / "constellation.parquet", index=False)
    (const.groupby(["year", "family"], as_index=False)["detections"].sum()
          .to_csv(G / "raw_counts.csv", index=False))
    record = {"data_start": str(const["first"].min())[:10], "data_end": str(const["last"].max())[:10], "years": sorted(years)}
    (G / "record.json").write_text(json.dumps(record, indent=1), encoding="utf-8")
    con.close()
    (G / "work.duckdb").unlink(missing_ok=True)
    print("record:", record)


if __name__ == "__main__":
    main()
