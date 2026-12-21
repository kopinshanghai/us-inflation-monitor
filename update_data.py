#!/usr/bin/env python3
"""
US Inflation Monitor — Zero-Dependency Data Pipeline
Fetches official US inflation, expectations, underlying trend, and leading indicator
series directly from FRED public CSV endpoints, computes YoY / MoM / 3M SAAR / 6M SAAR /
pre-COVID baselines / core CPI contributions, and writes both JSON and offline JS bundles.

Usage:
    python3 update_data.py
"""

import csv
import io
import json
import math
import os
import statistics
import subprocess
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
JSON_OUT = os.path.join(DATA_DIR, "inflation_data.json")
JS_OUT = os.path.join(DATA_DIR, "inflation_data.js")
VIEWS_JSON = os.path.join(DATA_DIR, "institutional_views.json")

START_YM = "2014-01"
PRE_COVID_START = "2015-01"
PRE_COVID_END = "2019-12"

# Series Registry
# kind:
#   "index"       -> Monthly index level (computes mom, mom_ann, saar_3m, saar_6m, yoy)
#   "rate"        -> Monthly percentage rate already reported by FRED (e.g. Median CPI 1M ann, MICH)
#   "daily_rate"  -> Daily percentage rate (aggregates to monthly average + keeps recent 365 daily points)
#   "daily_level" -> Daily/weekly price level (aggregates to monthly average, computes mom & yoy)
SERIES_CONFIG = [
    # 1. Headline & Core Aggregates (Official BLS CPI-U Relative Importance, Dec 2025)
    {"id": "CPIAUCSL", "name": "总体 CPI", "en": "Headline CPI", "group": "headline", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": None, "cpi_weight": 100.00},
    {"id": "CPILFESL", "name": "核心 CPI", "en": "Core CPI", "group": "headline", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 100.0, "cpi_weight": 79.92},
    {"id": "PCEPI", "name": "总体 PCE", "en": "Headline PCE", "group": "headline", "kind": "index", "sa": "SA", "source": "BEA / FRED", "core_weight": None},
    {"id": "PCEPILFE", "name": "核心 PCE", "en": "Core PCE", "group": "headline", "kind": "index", "sa": "SA", "source": "BEA / FRED", "core_weight": None},

    # 2. CPI Components (Official BLS CPI-U Relative Importance, Dec 2025)
    {"id": "CPIUFDSL", "name": "食品", "en": "Food", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": None, "cpi_weight": 13.70},
    {"id": "CUSR0000SAF11", "name": "居家食品", "en": "Food at home", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": None, "cpi_weight": 8.33},
    {"id": "CUSR0000SAF115", "name": "其他居家食品", "en": "Other food at home", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS API", "provider": "bls", "core_weight": None, "cpi_weight": 2.27},
    {"id": "CUSR0000SAF112", "name": "肉禽鱼蛋", "en": "Meats, poultry, fish, and eggs", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS API", "provider": "bls", "core_weight": None, "cpi_weight": 2.00},
    {"id": "CUSR0000SAF113", "name": "果蔬", "en": "Fruits and vegetables", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS API", "provider": "bls", "core_weight": None, "cpi_weight": 1.27},
    {"id": "CUSR0000SAF111", "name": "谷物与烘焙", "en": "Cereals and bakery products", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS API", "provider": "bls", "core_weight": None, "cpi_weight": 1.04},
    {"id": "CUSR0000SAF114", "name": "非酒精饮料", "en": "Nonalcoholic beverages and beverage materials", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS API", "provider": "bls", "core_weight": None, "cpi_weight": 1.00},
    {"id": "CUSR0000SEFJ", "name": "乳制品", "en": "Dairy and related products", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS API", "provider": "bls", "core_weight": None, "cpi_weight": 0.76},
    {"id": "CUUR0000SEFV", "name": "外出就餐", "en": "Food away from home", "group": "component", "category": "非核心", "kind": "index", "sa": "NSA", "source": "BLS / FRED", "core_weight": None, "cpi_weight": 5.37},
    {"id": "CUUR0000SEFV02", "name": "快餐与简餐", "en": "Limited service meals and snacks", "group": "component", "category": "非核心", "kind": "index", "sa": "NSA", "source": "BLS API", "provider": "bls", "core_weight": None, "cpi_weight": 2.68},
    {"id": "CUUR0000SEFV01", "name": "全服务餐厅", "en": "Full service meals and snacks", "group": "component", "category": "非核心", "kind": "index", "sa": "NSA", "source": "BLS API", "provider": "bls", "core_weight": None, "cpi_weight": 2.39},
    {"id": "CPIENGSL", "name": "能源", "en": "Energy", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": None, "cpi_weight": 6.38},
    {"id": "CUSR0000SACE", "name": "能源商品", "en": "Energy commodities", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": None, "cpi_weight": 3.12},
    {"id": "CUSR0000SETB01", "name": "汽油（全部类型）", "en": "Gasoline (all types)", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS API", "provider": "bls", "core_weight": None, "cpi_weight": 2.90},
    {"id": "CUUR0000SEHE01", "name": "取暖油", "en": "Fuel oil", "group": "component", "category": "非核心", "kind": "index", "sa": "NSA", "source": "BLS API", "provider": "bls", "core_weight": None, "cpi_weight": 0.08},
    {"id": "CUSR0000SEHF", "name": "能源服务", "en": "Energy services", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": None, "cpi_weight": 3.26},
    {"id": "CUSR0000SEHF01", "name": "电力", "en": "Electricity", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS API", "provider": "bls", "core_weight": None, "cpi_weight": 2.49},
    {"id": "CUSR0000SEHF02", "name": "管道燃气服务", "en": "Utility (piped) gas service", "group": "component", "category": "非核心", "kind": "index", "sa": "SA", "source": "BLS API", "provider": "bls", "core_weight": None, "cpi_weight": 0.77},
    {"id": "CUSR0000SACL1E", "name": "核心商品", "en": "Core Goods", "group": "component", "category": "核心商品", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 24.0, "cpi_weight": 19.18},
    {"id": "CUSR0000SETA01", "name": "新车", "en": "New Vehicles", "group": "component", "category": "核心商品", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 4.8, "cpi_weight": 3.84},
    {"id": "CUSR0000SETA02", "name": "二手车", "en": "Used Cars & Trucks", "group": "component", "category": "核心商品", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 3.5, "cpi_weight": 2.76},
    {"id": "CPIAPPSL", "name": "服装", "en": "Apparel", "group": "component", "category": "核心商品", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 3.0, "cpi_weight": 2.37},
    {"id": "CUSR0000SASLE", "name": "核心服务", "en": "Core Services", "group": "component", "category": "核心服务", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 76.0, "cpi_weight": 60.74},
    {"id": "CUSR0000SAH1", "name": "房租 (Shelter)", "en": "Shelter", "group": "component", "category": "核心服务", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 44.6, "cpi_weight": 35.63},
    {"id": "CUSR0000SEHC", "name": "业主等价租金 (OER)", "en": "Owners' Equivalent Rent", "group": "component", "category": "核心服务", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 32.8, "cpi_weight": 26.20},
    {"id": "CUSR0000SEHA", "name": "主要居所租金 (RPR)", "en": "Rent of Primary Residence", "group": "component", "category": "核心服务", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 9.8, "cpi_weight": 7.84},
    {"id": "CUSR0000SASL2RS", "name": "超级核心服务 (Supercore)", "en": "Services less Rent of Shelter", "group": "component", "category": "核心服务", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 31.4, "cpi_weight": 28.67},
    {"id": "CUSR0000SAM2", "name": "医疗服务", "en": "Medical Care Services", "group": "component", "category": "超级核心细分", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 7.9, "cpi_weight": 6.28},
    {"id": "CUSR0000SAS4", "name": "交通服务", "en": "Transportation Services", "group": "component", "category": "超级核心细分", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 7.9, "cpi_weight": 6.32},
    {"id": "CUSR0000SETE", "name": "汽车保险", "en": "Motor Vehicle Insurance", "group": "component", "category": "超级核心细分", "kind": "index", "sa": "SA", "source": "BLS API", "provider": "bls", "core_weight": 4.4, "cpi_weight": 3.54},
    {"id": "CUSR0000SETG01", "name": "机票", "en": "Airline Fares", "group": "component", "category": "超级核心细分", "kind": "index", "sa": "SA", "source": "BLS / FRED", "core_weight": 0.7, "cpi_weight": 0.54},

    # 3. Underlying Trend & Stickiness
    {"id": "MEDCPIM158SFRBCLE", "name": "中位数 CPI (单月年化)", "en": "Cleveland Fed Median CPI (1M Ann.)", "group": "trend", "kind": "rate", "sa": "SA", "source": "Cleveland Fed"},
    {"id": "TRMMEANCPIM158SFRBCLE", "name": "16% 截尾均值 CPI (单月年化)", "en": "Cleveland Fed 16% Trimmed-Mean CPI (1M Ann.)", "group": "trend", "kind": "rate", "sa": "SA", "source": "Cleveland Fed"},
    {"id": "PCETRIM12M159SFRBDAL", "name": "达拉斯截尾均值 PCE (同比)", "en": "Dallas Fed Trimmed-Mean PCE (12M)", "group": "trend", "kind": "rate", "sa": "SA", "source": "Dallas Fed"},
    {"id": "PCETRIM6M680SFRBDAL", "name": "达拉斯截尾均值 PCE (6M年化)", "en": "Dallas Fed Trimmed-Mean PCE (6M Ann.)", "group": "trend", "kind": "rate", "sa": "SA", "source": "Dallas Fed"},
    {"id": "PCETRIM1M158SFRBDAL", "name": "达拉斯截尾均值 PCE (单月年化)", "en": "Dallas Fed Trimmed-Mean PCE (1M Ann.)", "group": "trend", "kind": "rate", "sa": "SA", "source": "Dallas Fed"},
    {"id": "CORESTICKM159SFRBATL", "name": "核心黏性 CPI (同比)", "en": "Atlanta Fed Sticky Core CPI (12M)", "group": "trend", "kind": "rate", "sa": "SA", "source": "Atlanta Fed"},
    {"id": "CORESTICKM158SFRBATL", "name": "核心黏性 CPI (单月年化)", "en": "Atlanta Fed Sticky Core CPI (1M Ann.)", "group": "trend", "kind": "rate", "sa": "SA", "source": "Atlanta Fed"},
    {"id": "STICKCPIXSHLTRM159SFRBATL", "name": "黏性 CPI 剔除房租 (同比)", "en": "Atlanta Fed Sticky CPI ex-Shelter (12M)", "group": "trend", "kind": "rate", "sa": "SA", "source": "Atlanta Fed"},
    {"id": "FLEXCPIM159SFRBATL", "name": "弹性价格 CPI (同比)", "en": "Atlanta Fed Flexible CPI (12M)", "group": "trend", "kind": "rate", "sa": "SA", "source": "Atlanta Fed"},

    # 4. Inflation Expectations & Market Pricing
    {"id": "T5YIE", "name": "5年期盈亏平衡通胀 (5Y Breakeven)", "en": "5Y Breakeven Inflation", "group": "expectations", "kind": "daily_rate", "sa": "NSA", "source": "St. Louis Fed"},
    {"id": "T10YIE", "name": "10年期盈亏平衡通胀 (10Y Breakeven)", "en": "10Y Breakeven Inflation", "group": "expectations", "kind": "daily_rate", "sa": "NSA", "source": "St. Louis Fed"},
    {"id": "T5YIFR", "name": "5Y5Y 远期通胀预期", "en": "5Y5Y Forward Inflation", "group": "expectations", "kind": "daily_rate", "sa": "NSA", "source": "St. Louis Fed"},
    {"id": "MICH", "name": "密歇根大学 1Y 通胀预期", "en": "UMich 1Y Inflation Expectation", "group": "expectations", "kind": "rate", "sa": "NSA", "source": "Univ. of Michigan"},
    {"id": "EXPINF1YR", "name": "克利夫兰模型 1Y 通胀预期", "en": "Cleveland Fed 1Y Model Exp.", "group": "expectations", "kind": "rate", "sa": "NSA", "source": "Cleveland Fed"},
    {"id": "EXPINF5YR", "name": "克利夫兰模型 5Y 通胀预期", "en": "Cleveland Fed 5Y Model Exp.", "group": "expectations", "kind": "rate", "sa": "NSA", "source": "Cleveland Fed"},
    {"id": "EXPINF10YR", "name": "克利夫兰模型 10Y 通胀预期", "en": "Cleveland Fed 10Y Model Exp.", "group": "expectations", "kind": "rate", "sa": "NSA", "source": "Cleveland Fed"},
    {"id": "DFII10", "name": "10年期 TIPS 实际利率", "en": "10Y TIPS Real Yield", "group": "expectations", "kind": "daily_rate", "sa": "NSA", "source": "US Treasury / FRED"},
    {"id": "FEDFUNDS", "name": "联邦基金有效利率", "en": "Effective Fed Funds Rate", "group": "expectations", "kind": "daily_rate", "sa": "NSA", "source": "Federal Reserve / FRED", "fresh_fred": "DFF", "fresh_source": "Federal Reserve / FRED (DFF 日频)"},

    # 5. Transmission & Leading Indicators
    {"id": "PPIFIS", "name": "PPI 最终需求", "en": "PPI Final Demand", "group": "leading", "kind": "index", "sa": "SA", "source": "BLS / FRED"},
    {"id": "PPIFES", "name": "核心 PPI (剔除食品能源)", "en": "Core PPI", "group": "leading", "kind": "index", "sa": "SA", "source": "BLS / FRED"},
    {"id": "CES0500000003", "name": "非农平均时薪", "en": "Average Hourly Earnings", "group": "leading", "kind": "index", "sa": "SA", "source": "BLS / FRED"},
    {"id": "DCOILWTICO", "name": "WTI 原油价格 ($/桶)", "en": "WTI Crude Oil", "group": "leading", "kind": "daily_level", "sa": "NSA", "source": "EIA / FRED + NYMEX/CME (CL=F)", "fresh_exchange": "CL=F", "allowed_exchanges": ["NYM", "CME", "NYMEX"], "fresh_source": "NYMEX/CME 期货 (CL=F)"},
    {"id": "GASREGW", "name": "美国汽油零售价 ($/加仑)", "en": "US Regular Gas Price", "group": "leading", "kind": "daily_level", "sa": "NSA", "source": "EIA / FRED"},
    {"id": "CSUSHPINSA", "name": "Case-Shiller 全国房价指数", "en": "Case-Shiller Home Price Index", "group": "leading", "kind": "index", "sa": "NSA", "source": "S&P / FRED"},
    {"id": "HOUST5F", "name": "多户住宅开工 (5+户, 千套)", "en": "Multifamily Housing Starts", "group": "leading", "kind": "rate", "sa": "SAAR", "source": "Census / FRED"},
    {"id": "UNDCON5MUSA", "name": "多户住宅在建 (5+户, 千套)", "en": "Multifamily Units Under Construction", "group": "leading", "kind": "rate", "sa": "SA", "source": "Census / FRED"},
]


def round_or_none(val, digits=2):
    if val is None or (isinstance(val, float) and (math.isnan(val) or math.isinf(val))):
        return None
    return round(val, digits)


def load_fred_api_key() -> str:
    key = os.environ.get("FRED_API_KEY", "").strip()
    if key:
        return key
    env_path = os.path.join(BASE_DIR, ".env")
    if os.path.exists(env_path):
        try:
            with open(env_path, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line.startswith("FRED_API_KEY="):
                        return line.split("=", 1)[1].strip().strip('"').strip("'")
        except Exception:
            pass
    return ""


FRED_API_KEY = load_fred_api_key()


def fetch_fred_api_rows(series_id: str, api_key: str):
    """Fetch observations from the official FRED JSON API (api.stlouisfed.org)."""
    url = (
        f"https://api.stlouisfed.org/fred/series/observations"
        f"?series_id={series_id}&api_key={api_key}&file_type=json&observation_start=2012-01-01"
    )
    last_err = None
    for attempt in range(3):
        try:
            res = subprocess.run(
                ["curl", "-4", "-fsSL", "--max-time", "15", url],
                capture_output=True,
                text=True,
                check=True,
            )
            payload = json.loads(res.stdout)
            obs = payload.get("observations")
            if isinstance(obs, list):
                rows = []
                for item in obs:
                    dt_str = (item.get("date") or "").strip()
                    val_str = (item.get("value") or "").strip()
                    if not dt_str or not val_str or val_str == ".":
                        continue
                    try:
                        rows.append((dt_str, float(val_str)))
                    except ValueError:
                        continue
                rows.sort(key=lambda x: x[0])
                return rows
        except Exception as e:
            last_err = e
        if attempt < 2:
            time.sleep(0.8 * (attempt + 1))
    raise last_err or RuntimeError(f"FRED API failed for {series_id}")


def fetch_fred_rows(series_id: str):
    if FRED_API_KEY:
        try:
            return fetch_fred_api_rows(series_id, FRED_API_KEY)
        except Exception:
            pass
    return parse_csv_rows(fetch_fred_csv(series_id))


def fetch_fred_csv(series_id: str) -> str:
    url = f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={series_id}"
    last_err = None
    for attempt in range(4):
        try:
            res = subprocess.run(
                ["curl", "-4", "-fsSL", "--max-time", "25", url],
                capture_output=True,
                text=True,
                check=True,
            )
            if res.stdout and "," in res.stdout:
                return res.stdout
        except Exception as e:
            last_err = e
        if attempt < 3:
            time.sleep(1.5 * (attempt + 1))

    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return resp.read().decode("utf-8", errors="replace")


def parse_csv_rows(csv_text: str):
    rows = []
    reader = csv.reader(io.StringIO(csv_text))
    header = next(reader, None)
    if not header:
        return rows
    for row in reader:
        if len(row) < 2:
            continue
        dt_str = row[0].strip()
        val_str = row[1].strip()
        if not dt_str or val_str in ("", ".", "NA", "NaN"):
            continue
        try:
            val = float(val_str)
        except ValueError:
            continue
        if dt_str >= "2012-01-01":
            rows.append((dt_str, val))
    return rows


def add_months(ym: str, delta: int) -> str:
    y, m = int(ym[:4]), int(ym[5:7])
    total = y * 12 + (m - 1) + delta
    ny, nm = divmod(total, 12)
    return f"{ny:04d}-{nm + 1:02d}"


def build_index_metrics(cfg, raw_rows):
    by_ym = {}
    for dt_str, val in raw_rows:
        ym = dt_str[:7]
        by_ym[ym] = val

    all_yms = sorted(by_ym.keys())
    if not all_yms:
        return None

    points = []
    pre_moms = []
    pre_yoys = []
    seasonal_buckets = {m: [] for m in range(1, 13)}

    for ym in all_yms:
        v = by_ym[ym]
        v1 = by_ym.get(add_months(ym, -1))
        v3 = by_ym.get(add_months(ym, -3))
        v6 = by_ym.get(add_months(ym, -6))
        v12 = by_ym.get(add_months(ym, -12))

        mom = ((v / v1) - 1.0) * 100.0 if (v1 and v1 > 0) else None
        mom_ann = (((v / v1) ** 12) - 1.0) * 100.0 if (v1 and v1 > 0) else None
        saar_3m = (((v / v3) ** 4) - 1.0) * 100.0 if (v3 and v3 > 0) else None
        saar_6m = (((v / v6) ** 2) - 1.0) * 100.0 if (v6 and v6 > 0) else None
        yoy = ((v / v12) - 1.0) * 100.0 if (v12 and v12 > 0) else None

        if PRE_COVID_START <= ym <= PRE_COVID_END:
            if mom is not None:
                pre_moms.append(mom)
                seasonal_buckets[int(ym[5:7])].append(mom)
            if yoy is not None:
                pre_yoys.append(yoy)

        if ym >= START_YM:
            points.append({
                "date": ym,
                "level": round_or_none(v, 3),
                "mom": round_or_none(mom, 3),
                "mom_ann": round_or_none(mom_ann, 2),
                "saar_3m": round_or_none(saar_3m, 2),
                "saar_6m": round_or_none(saar_6m, 2),
                "yoy": round_or_none(yoy, 2),
            })

    latest = points[-1] if points else None
    prev = points[-2] if len(points) >= 2 else None

    pre_mom_mean = statistics.mean(pre_moms) if pre_moms else None
    pre_mom_std = statistics.stdev(pre_moms) if len(pre_moms) >= 2 else None
    pre_yoy_mean = statistics.mean(pre_yoys) if pre_yoys else None

    seasonal = {}
    for m in range(1, 13):
        vals = seasonal_buckets[m]
        seasonal[str(m)] = {
            "mean": round_or_none(statistics.mean(vals), 3) if vals else round_or_none(pre_mom_mean, 3),
            "std": round_or_none(statistics.stdev(vals), 3) if len(vals) >= 2 else round_or_none(pre_mom_std, 3),
        }

    return {
        "meta": cfg,
        "status": "ok",
        "start": points[0]["date"] if points else None,
        "end": latest["date"] if latest else None,
        "count": len(points),
        "latest": latest,
        "prev": prev,
        "pre_covid": {
            "mom_mean": round_or_none(pre_mom_mean, 3),
            "mom_std": round_or_none(pre_mom_std, 3),
            "yoy_mean": round_or_none(pre_yoy_mean, 2),
            "seasonal": seasonal,
        },
        "points": points,
    }


def build_rate_metrics(cfg, raw_rows):
    by_ym = {}
    for dt_str, val in raw_rows:
        ym = dt_str[:7]
        by_ym[ym] = val

    points = []
    pre_vals = []
    for ym in sorted(by_ym.keys()):
        v = by_ym[ym]
        if PRE_COVID_START <= ym <= PRE_COVID_END:
            pre_vals.append(v)
        if ym >= START_YM:
            points.append({"date": ym, "value": round_or_none(v, 2)})

    latest = points[-1] if points else None
    prev = points[-2] if len(points) >= 2 else None
    return {
        "meta": cfg,
        "status": "ok",
        "start": points[0]["date"] if points else None,
        "end": latest["date"] if latest else None,
        "count": len(points),
        "latest": latest,
        "prev": prev,
        "pre_covid": {
            "mean": round_or_none(statistics.mean(pre_vals), 2) if pre_vals else None,
        },
        "points": points,
    }


def build_daily_rate_metrics(cfg, raw_rows):
    monthly_buckets = {}
    for dt_str, val in raw_rows:
        ym = dt_str[:7]
        monthly_buckets.setdefault(ym, []).append(val)

    points = []
    pre_vals = []
    for ym in sorted(monthly_buckets.keys()):
        avg_v = statistics.mean(monthly_buckets[ym])
        if PRE_COVID_START <= ym <= PRE_COVID_END:
            pre_vals.append(avg_v)
        if ym >= START_YM:
            points.append({"date": ym, "value": round_or_none(avg_v, 2)})

    daily_recent = [{"date": d, "value": round_or_none(v, 2)} for d, v in raw_rows[-260:]]
    latest_daily = daily_recent[-1] if daily_recent else None
    prev_daily = daily_recent[-2] if len(daily_recent) >= 2 else None

    return {
        "meta": cfg,
        "status": "ok",
        "start": points[0]["date"] if points else None,
        "end": latest_daily["date"] if latest_daily else None,
        "count": len(points),
        "latest": latest_daily,
        "prev": prev_daily,
        "pre_covid": {
            "mean": round_or_none(statistics.mean(pre_vals), 2) if pre_vals else None,
        },
        "points": points,
        "daily": daily_recent,
    }


def build_daily_level_metrics(cfg, raw_rows):
    monthly_buckets = {}
    for dt_str, val in raw_rows:
        ym = dt_str[:7]
        monthly_buckets.setdefault(ym, []).append(val)

    avg_by_ym = {ym: statistics.mean(vals) for ym, vals in monthly_buckets.items()}
    points = []
    for ym in sorted(avg_by_ym.keys()):
        v = avg_by_ym[ym]
        v1 = avg_by_ym.get(add_months(ym, -1))
        v12 = avg_by_ym.get(add_months(ym, -12))
        mom = ((v / v1) - 1.0) * 100.0 if (v1 and v1 > 0) else None
        yoy = ((v / v12) - 1.0) * 100.0 if (v12 and v12 > 0) else None
        if ym >= START_YM:
            points.append({
                "date": ym,
                "level": round_or_none(v, 2),
                "mom": round_or_none(mom, 2),
                "yoy": round_or_none(yoy, 2),
            })

    latest_daily = {"date": raw_rows[-1][0], "level": round_or_none(raw_rows[-1][1], 2)} if raw_rows else None
    return {
        "meta": cfg,
        "status": "ok",
        "start": points[0]["date"] if points else None,
        "end": latest_daily["date"] if latest_daily else None,
        "count": len(points),
        "latest": points[-1] if points else None,
        "latest_daily": latest_daily,
        "prev": points[-2] if len(points) >= 2 else None,
        "points": points,
    }


def fetch_bls_rows(series_id: str):
    """Fetch full 2012-present monthly rows directly from official BLS Public API v1."""
    url = "https://api.bls.gov/publicAPI/v1/timeseries/data/"
    cur_year = datetime.now().year
    windows = [(2012, 2021), (2022, cur_year)]
    by_dt = {}
    for sy, ey in windows:
        payload = json.dumps({"seriesid": [series_id], "startyear": str(sy), "endyear": str(ey)})
        res = subprocess.run(
            ["curl", "-fsSL", "--max-time", "25", "-H", "Content-Type: application/json", "-d", payload, url],
            capture_output=True,
            text=True,
            check=True,
        )
        data = json.loads(res.stdout)
        series_list = data.get("Results", {}).get("series", [])
        if not series_list:
            continue
        for item in series_list[0].get("data", []):
            period = item.get("period", "")
            if not period.startswith("M") or period == "M13":
                continue
            ym = f"{item['year']}-{period[1:].zfill(2)}-01"
            try:
                by_dt[ym] = float(item["value"])
            except (ValueError, TypeError):
                continue
    return sorted(by_dt.items())


def fetch_exchange_rows(symbol: str, allowed_exchanges=None):
    """
    Fetch recent daily settlement/latest trade prices from a regulated exchange feed
    (e.g., NYMEX/CME WTI Futures CL=F). Rejects responses whose exchangeName is not
    in allowed_exchanges.
    """
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?range=2mo&interval=1d"
    res = subprocess.run(
        ["curl", "-fsSL", "--max-time", "20", "-A", "Mozilla/5.0", url],
        capture_output=True,
        text=True,
        check=True,
    )
    payload = json.loads(res.stdout)
    results = payload.get("chart", {}).get("result", [])
    if not results:
        return []
    r0 = results[0]
    meta = r0.get("meta", {})
    exch = (meta.get("exchangeName") or "").upper()
    if allowed_exchanges and exch not in {e.upper() for e in allowed_exchanges}:
        raise ValueError(f"Rejected non-whitelisted exchange '{exch}' for {symbol}")

    gmtoffset = int(meta.get("gmtoffset", -18000))
    tz = timezone(timedelta(seconds=gmtoffset))

    by_dt = {}
    timestamps = r0.get("timestamp") or []
    closes = ((r0.get("indicators", {}).get("quote") or [{}])[0]).get("close") or []
    for ts, px in zip(timestamps, closes):
        if ts is None or px is None:
            continue
        dt_str = datetime.fromtimestamp(ts, tz=tz).strftime("%Y-%m-%d")
        by_dt[dt_str] = float(px)

    # Include latest exchange regularMarketPrice if newer or intraday on latest trading day
    rm_time = meta.get("regularMarketTime")
    rm_px = meta.get("regularMarketPrice")
    if rm_time and rm_px is not None:
        rm_dt = datetime.fromtimestamp(rm_time, tz=tz).strftime("%Y-%m-%d")
        by_dt[rm_dt] = float(rm_px)

    return sorted(by_dt.items())


def merge_fresher_rows(primary_rows, extra_rows):
    """
    Authoritative Freshness Rule:
    Keep the entire official primary series intact; append observations from an
    authoritative fresher official/exchange source ONLY for dates strictly newer
    than the primary series' latest date.
    Returns (merged_rows, used_extra: bool).
    """
    if not extra_rows:
        return primary_rows, False
    if not primary_rows:
        return extra_rows, True
    primary_end = primary_rows[-1][0]
    newer = [(d, v) for d, v in extra_rows if d > primary_end]
    if not newer:
        return primary_rows, False
    return primary_rows + newer, True


def fetch_one(cfg):
    sid = cfg["id"]
    try:
        latest_source = cfg.get("source", "FRED")
        if cfg.get("provider") == "bls":
            raw_rows = fetch_bls_rows(sid)
        else:
            try:
                raw_rows = fetch_fred_rows(sid)
            except Exception:
                # Fallback to official BLS API for CUSR/CUUR series not mirrored on FRED
                if sid.startswith(("CUSR", "CUUR")):
                    raw_rows = fetch_bls_rows(sid)
                else:
                    raise

        # Authoritative Freshness Rule: if a designated official daily FRED series or
        # regulated exchange feed has strictly newer dates, append the newer tail.
        if cfg.get("fresh_fred"):
            try:
                extra_rows = fetch_fred_rows(cfg["fresh_fred"])
                if cfg["kind"] == "daily_rate":
                    # Use the full daily official series directly when daily_rate is expected
                    if extra_rows and (not raw_rows or extra_rows[-1][0] >= raw_rows[-1][0]):
                        raw_rows = extra_rows
                        latest_source = cfg.get("fresh_source", latest_source)
                else:
                    raw_rows, used_extra = merge_fresher_rows(raw_rows, extra_rows)
                    if used_extra:
                        latest_source = cfg.get("fresh_source", latest_source)
            except Exception:
                pass

        if cfg.get("fresh_exchange"):
            try:
                exch_rows = fetch_exchange_rows(cfg["fresh_exchange"], cfg.get("allowed_exchanges"))
                raw_rows, used_extra = merge_fresher_rows(raw_rows, exch_rows)
                if used_extra:
                    latest_source = cfg.get("fresh_source", latest_source)
            except Exception:
                pass

        if not raw_rows:
            return sid, {"meta": cfg, "status": "empty", "points": []}
        kind = cfg["kind"]
        if kind == "index":
            res = build_index_metrics(cfg, raw_rows)
        elif kind == "rate":
            res = build_rate_metrics(cfg, raw_rows)
        elif kind == "daily_rate":
            res = build_daily_rate_metrics(cfg, raw_rows)
        elif kind == "daily_level":
            res = build_daily_level_metrics(cfg, raw_rows)
        else:
            return sid, {"meta": cfg, "status": "unknown_kind", "points": []}
        res["latest_source"] = latest_source
        return sid, res
    except Exception as e:
        return sid, {"meta": cfg, "status": "error", "error": str(e), "points": []}


def compute_core_attribution(series_map):
    """
    Computes monthly percentage-point contributions to Core CPI MoM (%).
    Buckets:
      - Shelter (CUSR0000SAH1): 44.6%
      - Supercore (CUSR0000SASL2RS): 31.0%
      - New & Used Vehicles (CUSR0000SETA01: 4.6%, CUSR0000SETA02: 2.9%)
      - Core Goods ex-Vehicles (derived from Core Goods 24.4% minus Vehicles)
      - Residual (Core CPI actual MoM minus sum of explicit contributions)
    """
    core = series_map.get("CPILFESL", {})
    if core.get("status") != "ok":
        return []

    def to_mom_map(sid):
        s = series_map.get(sid, {})
        return {p["date"]: p["mom"] for p in s.get("points", []) if p.get("mom") is not None}

    core_m = to_mom_map("CPILFESL")
    shelter_m = to_mom_map("CUSR0000SAH1")
    super_m = to_mom_map("CUSR0000SASL2RS")
    goods_m = to_mom_map("CUSR0000SACL1E")
    new_v_m = to_mom_map("CUSR0000SETA01")
    used_v_m = to_mom_map("CUSR0000SETA02")

    w_shelter = 0.446
    w_super = 0.310
    w_goods = 0.244
    w_new = 0.046
    w_used = 0.029

    dates = sorted(core_m.keys())
    rows = []
    for d in dates:
        c_val = core_m.get(d)
        if c_val is None:
            continue
        sh_c = shelter_m[d] * w_shelter if d in shelter_m else 0.0
        su_c = super_m[d] * w_super if d in super_m else 0.0
        nv_c = new_v_m[d] * w_new if d in new_v_m else 0.0
        uv_c = used_v_m[d] * w_used if d in used_v_m else 0.0
        veh_c = nv_c + uv_c
        # Core goods total contribution minus vehicles contribution
        goods_total_c = goods_m[d] * w_goods if d in goods_m else veh_c
        other_goods_c = goods_total_c - veh_c
        residual_c = c_val - (sh_c + su_c + veh_c + other_goods_c)

        rows.append({
            "date": d,
            "core_mom": round(c_val, 3),
            "shelter": round(sh_c, 3),
            "supercore": round(su_c, 3),
            "vehicles": round(veh_c, 3),
            "other_goods": round(other_goods_c, 3),
            "residual": round(residual_c, 3),
        })
    return rows


def compute_cpi_sticky_flex_attribution(series_map):
    """
    Computes monthly percentage-point contributions to Headline CPI MoM (%)
    grouped by Atlanta Fed Sticky vs Flexible CPI taxonomy using official
    BLS Dec 2025 CPI-U relative importance weights (100.00% total):

    Sticky CPI (~65.26%):
      - sticky_shelter:    CUSR0000SAH1 (35.46%)
      - sticky_food_away:  CUUR0000SEFV (5.37%)
      - sticky_medical:    CUSR0000SAM2 (6.74%)
      - sticky_motor_ins:  CUSR0000SETE (2.86%)
      - sticky_other_svc:  Supercore (25.28%) minus Medical (6.74%), Motor Ins (2.86%), Airfare (0.85%) -> 14.83%

    Flexible CPI (~34.74%):
      - flex_energy_comm:  CUSR0000SACE (3.12%)
      - flex_energy_svc:   CUSR0000SEHF (3.26%)
      - flex_food_home:    CUSR0000SAF11 (8.33%)
      - flex_new_veh:      CUSR0000SETA01 (4.34%)
      - flex_used_veh:     CUSR0000SETA02 (2.39%)
      - flex_apparel:      CPIAPPSL (2.45%)
      - flex_airfare:      CUSR0000SETG01 (0.85%)
      - flex_other_goods:  Core Goods (19.18%) minus New/Used Vehicles & Apparel -> 10.00%
      - residual:          Headline CPI actual MoM minus sum of explicit contributions
    """
    head = series_map.get("CPIAUCSL", {})
    if head.get("status") != "ok":
        return []

    def to_mom_map(sid):
        s = series_map.get(sid, {})
        return {p["date"]: p["mom"] for p in s.get("points", []) if p.get("mom") is not None}

    head_m = to_mom_map("CPIAUCSL")
    shelter_m = to_mom_map("CUSR0000SAH1")
    food_away_m = to_mom_map("CUUR0000SEFV")
    medical_m = to_mom_map("CUSR0000SAM2")
    motor_ins_m = to_mom_map("CUSR0000SETE")
    super_m = to_mom_map("CUSR0000SASL2RS")

    eng_comm_m = to_mom_map("CUSR0000SACE")
    eng_svc_m = to_mom_map("CUSR0000SEHF")
    food_home_m = to_mom_map("CUSR0000SAF11")
    new_v_m = to_mom_map("CUSR0000SETA01")
    used_v_m = to_mom_map("CUSR0000SETA02")
    apparel_m = to_mom_map("CPIAPPSL")
    airfare_m = to_mom_map("CUSR0000SETG01")
    core_goods_m = to_mom_map("CUSR0000SACL1E")

    w_shelter = 0.3546
    w_food_away = 0.0537
    w_medical = 0.0674
    w_motor_ins = 0.0286
    w_super = 0.2528

    w_eng_comm = 0.0312
    w_eng_svc = 0.0326
    w_food_home = 0.0833
    w_new_v = 0.0434
    w_used_v = 0.0239
    w_apparel = 0.0245
    w_airfare = 0.0085
    w_core_goods = 0.1918

    rows = []
    for d in sorted(head_m.keys()):
        h_val = head_m.get(d)
        if h_val is None:
            continue

        # Sticky sub-items
        c_shelter = shelter_m.get(d, 0.0) * w_shelter
        c_food_away = food_away_m.get(d, 0.0) * w_food_away
        c_medical = medical_m.get(d, 0.0) * w_medical
        c_motor_ins = motor_ins_m.get(d, 0.0) * w_motor_ins
        c_airfare = airfare_m.get(d, 0.0) * w_airfare
        c_super_tot = super_m[d] * w_super if d in super_m else (c_medical + c_motor_ins + c_airfare)
        c_other_svc = c_super_tot - c_medical - c_motor_ins - c_airfare

        # Flexible sub-items
        c_eng_comm = eng_comm_m.get(d, 0.0) * w_eng_comm
        c_eng_svc = eng_svc_m.get(d, 0.0) * w_eng_svc
        c_food_home = food_home_m.get(d, 0.0) * w_food_home
        c_new_v = new_v_m.get(d, 0.0) * w_new_v
        c_used_v = used_v_m.get(d, 0.0) * w_used_v
        c_apparel = apparel_m.get(d, 0.0) * w_apparel
        c_goods_tot = core_goods_m[d] * w_core_goods if d in core_goods_m else (c_new_v + c_used_v + c_apparel)
        c_other_goods = c_goods_tot - c_new_v - c_used_v - c_apparel

        sticky_total = c_shelter + c_food_away + c_medical + c_motor_ins + c_other_svc
        flex_total = c_eng_comm + c_eng_svc + c_food_home + c_new_v + c_used_v + c_apparel + c_airfare + c_other_goods
        residual = h_val - (sticky_total + flex_total)

        rows.append({
            "date": d,
            "headline_mom": round(h_val, 3),
            "sticky_total": round(sticky_total, 3),
            "flex_total": round(flex_total, 3),
            "sticky_shelter": round(c_shelter, 3),
            "sticky_food_away": round(c_food_away, 3),
            "sticky_medical": round(c_medical, 3),
            "sticky_motor_ins": round(c_motor_ins, 3),
            "sticky_other_svc": round(c_other_svc, 3),
            "flex_energy_comm": round(c_eng_comm, 3),
            "flex_energy_svc": round(c_eng_svc, 3),
            "flex_food_home": round(c_food_home, 3),
            "flex_new_veh": round(c_new_v, 3),
            "flex_used_veh": round(c_used_v, 3),
            "flex_apparel": round(c_apparel, 3),
            "flex_airfare": round(c_airfare, 3),
            "flex_other_goods": round(c_other_goods, 3),
            "residual": round(residual, 3),
        })
    return rows


def load_institutional_views():
    if os.path.exists(VIEWS_JSON):
        try:
            with open(VIEWS_JSON, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return None
    return None


def main():
    os.makedirs(DATA_DIR, exist_ok=True)
    retry_failed_only = "--retry-failed" in sys.argv
    merge_views_only = "--merge-views" in sys.argv
    refresh_non_cpi = "--refresh-non-cpi" in sys.argv

    prev_payload = {}
    prev_series = {}
    if os.path.exists(JSON_OUT):
        try:
            with open(JSON_OUT, "r", encoding="utf-8") as f:
                prev_payload = json.load(f)
                prev_series = prev_payload.get("series", {})
        except Exception:
            prev_payload = {}
            prev_series = {}

    if merge_views_only and prev_payload:
        prev_payload["institutional_views"] = load_institutional_views()
        if prev_payload.get("series"):
            prev_payload["cpi_attribution"] = compute_cpi_sticky_flex_attribution(prev_payload["series"])
        with open(JSON_OUT, "w", encoding="utf-8") as f:
            json.dump(prev_payload, f, ensure_ascii=False, separators=(",", ":"))
        with open(JS_OUT, "w", encoding="utf-8") as f:
            f.write("window.INFLATION_DATA = ")
            json.dump(prev_payload, f, ensure_ascii=False, separators=(",", ":"))
            f.write(";\n")
        print("Merged institutional_views.json into inflation_data.json & inflation_data.js.")
        return

    if retry_failed_only and prev_series:
        targets = [
            cfg for cfg in SERIES_CONFIG
            if prev_series.get(cfg["id"], {}).get("status") != "ok"
        ]
        print(f"Retrying {len(targets)} previously failed series from FRED...")
    elif refresh_non_cpi and prev_series:
        non_cpi_ids = {
            "PCEPI", "PCEPILFE", "PCETRIM12M159SFRBDAL", "PCETRIM6M680SFRBDAL", "PCETRIM1M158SFRBDAL",
            "PPIFIS", "PPIFES", "T5YIE", "T10YIE", "T5YIFR", "DFII10", "FEDFUNDS",
            "MICH", "EXPINF1YR", "EXPINF5YR", "EXPINF10YR", "GASREGW", "HOUST5F", "UNDCON5MUSA", "CSUSHPINSA", "DCOILWTICO",
        }
        targets = [cfg for cfg in SERIES_CONFIG if cfg["id"] in non_cpi_ids]
        print(f"Refreshing {len(targets)} non-CPI official/exchange series from FRED...")
    else:
        targets = SERIES_CONFIG
        print(f"Fetching {len(targets)} official series from FRED...")

    series_map = dict(prev_series) if (retry_failed_only or refresh_non_cpi) else {}
    err_list = []

    if targets:
        with ThreadPoolExecutor(max_workers=4) as pool:
            futures = {pool.submit(fetch_one, cfg): cfg["id"] for cfg in targets}
            for fut in as_completed(futures):
                sid, result = fut.result()
                if result.get("status") == "ok":
                    series_map[sid] = result
                elif prev_series.get(sid, {}).get("status") == "ok":
                    # Preserve last known good series on transient network error
                    series_map[sid] = prev_series[sid]
                    err_list.append((sid, f"kept cached ({result.get('error', result.get('status'))})"))
                else:
                    series_map[sid] = result
                    err_list.append((sid, result.get("error", result.get("status"))))

    # Preserve config ordering
    ordered_series = {cfg["id"]: series_map[cfg["id"]] for cfg in SERIES_CONFIG if cfg["id"] in series_map}
    ok_count = sum(1 for s in ordered_series.values() if s.get("status") == "ok")
    attribution = compute_core_attribution(ordered_series)
    cpi_attribution = compute_cpi_sticky_flex_attribution(ordered_series)

    now_utc = datetime.now(timezone.utc)
    now_cn = datetime.now().strftime("%Y-%m-%d %H:%M")

    cpi_latest = ordered_series.get("CPIAUCSL", {}).get("end")
    pce_latest = ordered_series.get("PCEPI", {}).get("end")

    payload = {
        "generated_at_local": now_cn,
        "generated_at_utc": now_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "latest_cpi_month": cpi_latest,
        "latest_pce_month": pce_latest,
        "data_policy": "权威取新标准：仅采信官方统计/央行机构（FRED、BLS、BEA、美联储、EIA、财政部）与合规交易所行情（NYMEX/CME）；同口径下自动按发布/交易日期取最新有效读数，并标注实际来源。",
        "ok_count": ok_count,
        "total_count": len(SERIES_CONFIG),
        "series": ordered_series,
        "core_attribution": attribution,
        "cpi_attribution": cpi_attribution,
        "institutional_views": load_institutional_views(),
    }

    with open(JSON_OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))

    with open(JS_OUT, "w", encoding="utf-8") as f:
        f.write("window.INFLATION_DATA = ")
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
        f.write(";\n")

    print(f"Done! {ok_count}/{len(SERIES_CONFIG)} series fetched successfully.")
    print(f"Latest CPI: {cpi_latest} | Latest PCE: {pce_latest}")
    print(f"Wrote: {JSON_OUT}")
    print(f"Wrote: {JS_OUT}")

    if err_list:
        print("Warnings (non-fatal):")
        for sid, msg in err_list:
            print(f"  - {sid}: {msg}")

    if "--deploy" in sys.argv:
        print("Auto-publishing updated dashboard via GitHub -> Vercel production...")
        subprocess.run(["git", "add", "data/inflation_data.json", "data/inflation_data.js", "data/institutional_views.json"], cwd=BASE_DIR, check=True)
        diff = subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=BASE_DIR)
        if diff.returncode != 0:
            msg = f"Auto update: {now_cn} (CPI {cpi_latest}, PCE {pce_latest})"
            subprocess.run(["git", "commit", "-m", msg], cwd=BASE_DIR, check=True)
            subprocess.run(["git", "push", "origin", "main"], cwd=BASE_DIR, check=True)
            print("Pushed to GitHub main -> Vercel auto-deploy triggered.")
        else:
            print("No data changes to publish.")


if __name__ == "__main__":
    main()
