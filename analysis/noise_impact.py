"""
Noise-impact zones for pile driving: the bridge between the website and
the package ns_pile_driving_noise_mapping (kept by its own author).

The package does the science (thresholds from its Excel workbook, noise
levels from the sound model's transmission loss, zone shapes). This file
turns the website's plain values into the package's params, runs it, and
turns the result into JSON (for the map) or a download (zip or picture).

Main functions (called from main.py):
    list_options / list_parameter_info   hearing groups, impacts, metrics and
                                         their help text, read from the workbook
    weighting_reductions                 dB a weighting curve removes at a frequency
    compute_impact                       zones for the map (JSON)
    export_impact                        the same zones as a zipped Shapefile or
                                         GeoPackage with a README, or a map picture

Added on top of the package, all in this file: custom (user-typed)
thresholds (_run_custom), noise mitigation systems (MITIGATION_SYSTEMS),
source level formulas (PEAK_SPL_FORMULAS, SEL_STRIKE_FORMULAS), the
"pairs" filter for the threshold grid, and a cache for the slow loads.

The pile's location, date, source depth and frequency (the "scenario")
are picked by the user; each needs a sound propagation model run, found
or requested through analysis/sound_model.py.

Requires the real package: a gitignored clone of the package's repo at
<repo>/noise_impact_code (or wherever NOISE_IMPACT_CODE_DIR points),
cloned from /home/shared/git/noise_impact_code.git. No fallback if missing.

When the package changes, check what this file relies on: the imports
below, the monkeypatched load_tl_model_output and PolarFieldInterpolator
(caching), calculate_noise_impact's result keys (zone_data, df_th,
ds_noisefield), create_impact_figure / PlotParams (map picture), and the
workbook's Thresholds and Info sheets (_list_thresholds, _read_info_blocks).
"""

import io
import math
import os
import shutil
import sys
import tempfile
import textwrap
import threading
import zipfile
from datetime import date, timedelta
from pathlib import Path

import geopandas as gpd  # type: ignore
import matplotlib  # type: ignore
matplotlib.use("Agg")  # no screen on the server; set before the package imports pyplot
import matplotlib.pyplot as plt  # type: ignore
import numpy as np  # type: ignore
import openpyxl  # type: ignore
import pandas as pd  # type: ignore
from shapely.geometry import Polygon, mapping  # type: ignore

from sound_model import normalize as normalize_scenario, tl_model_values

NOISE_IMPACT_CODE_DIR = os.environ.get(
    "NOISE_IMPACT_CODE_DIR",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "noise_impact_code"),
)
sys.path.insert(0, NOISE_IMPACT_CODE_DIR)

from ns_pile_driving_noise_mapping import (  # noqa: E402 # type: ignore
    ExposureAssessmentParams, TLModelParams, NoiseLevelParams, PlotParams,
    HearingGroup, Impact, Metric,
)
from ns_pile_driving_noise_mapping.core import calculate_noise_impact  # noqa: E402 # type: ignore
from ns_pile_driving_noise_mapping.enums import Reference, SourceType  # noqa: E402 # type: ignore
from ns_pile_driving_noise_mapping.processing.auditory_weighting import _compute_weights  # noqa: E402 # type: ignore
from ns_pile_driving_noise_mapping.visualization.mapping import create_impact_figure  # noqa: E402 # type: ignore
import ns_pile_driving_noise_mapping.core as _npnm_core  # noqa: E402 # type: ignore


# Cache the multi-second CSnap TL-pickle load, keyed per model run. Monkeypatch
# (not a reimplementation) to stay decoupled from a package under active
# dev elsewhere -- fragile if it changes how it imports this function
# (silently falls back to uncached, not a crash).
_load_tl_model_output_uncached = _npnm_core.load_tl_model_output
_tl_model_cache: dict[tuple, dict] = {}
_tl_model_cache_lock = threading.Lock()
# Any point can now be run, so keep only the most recently used few (each
# holds a run's whole TL field) instead of every one ever loaded.
_CACHE_MAX = 6


def _cache_put(cache: dict, key, value) -> None:
    """Add to a cache kept in use order (call with its lock held)."""
    cache.pop(key, None)
    cache[key] = value
    while len(cache) > _CACHE_MAX:
        cache.pop(next(iter(cache)))


# Stand-in for the package's load_tl_model_output: same result, but kept in
# memory per model run, so a second Run of the same scenario skips the load.
def _cached_load_tl_model_output(tl_model_params):
    key = (
        os.path.normpath(str(tl_model_params.data_folder)),
        tl_model_params.src_depth,
        tl_model_params.src_freq,
        tl_model_params.noise_date,
    )
    with _tl_model_cache_lock:
        cached = _tl_model_cache.get(key)
        if cached is not None:
            _cache_put(_tl_model_cache, key, cached)
    if cached is not None:
        return cached
    result = _load_tl_model_output_uncached(tl_model_params)
    with _tl_model_cache_lock:
        _cache_put(_tl_model_cache, key, result)
    return result


_npnm_core.load_tl_model_output = _cached_load_tl_model_output


# Cache PolarFieldInterpolator too -- profiling found this, not the TL
# load, is the real cost (~4s of ~5s). Keyed on (src_lon, src_lat, azimuth).
_PolarFieldInterpolator_uncached = _npnm_core.PolarFieldInterpolator
_interpolator_cache: dict[tuple, object] = {}
_interpolator_cache_lock = threading.Lock()


# Stand-in for the package's PolarFieldInterpolator, cached the same way.
def _cached_polar_field_interpolator(ds, src_lon, src_lat, *args, **kwargs):
    key = (
        float(src_lon),
        float(src_lat),
        tuple(np.asarray(ds.azimuth.values).tolist()),
        args,
        tuple(sorted(kwargs.items())),
    )
    with _interpolator_cache_lock:
        cached = _interpolator_cache.get(key)
        if cached is not None:
            _cache_put(_interpolator_cache, key, cached)
    if cached is not None:
        return cached
    result = _PolarFieldInterpolator_uncached(ds, src_lon, src_lat, *args, **kwargs)
    with _interpolator_cache_lock:
        _cache_put(_interpolator_cache, key, result)
    return result


_npnm_core.PolarFieldInterpolator = _cached_polar_field_interpolator


# Custom (user-entered) thresholds -- see _run_custom. Zones from them come
# back with impact CUSTOM_IMPACT and the user's name as hearing group. The
# frontend's NoiseImpactParamsPanel mirrors the limits for its inline
# checks; these are the ones enforced.
CUSTOM_IMPACT = "Custom"
CUSTOM_DB_RANGE = (100.0, 300.0)
CUSTOM_NAME_MAX_LEN = 60
# The workbook weights no other metric, so neither can a custom threshold.
CUSTOM_WEIGHTED_METRIC = Metric.SEL_CUM.value

# What a custom row gets in the temporary workbook besides its metric and
# dB. The package only accepts its own enum names for hearing group and
# impact, so these are stand-ins: with IsWeighted = 0 the hearing group
# isn't used (it only picks a weighting curve) and impact is only a label,
# so the zone depends on nothing but the row's metric and dB. A weighted
# row overrides the hearing group and IsWeighted (see _run_custom). Reference
# and SourceType just have to pass build_threshold_filter_mask_str.
_CUSTOM_STANDIN_ROW = {
    "HearingGroup": HearingGroup.LF_CETACEANS.value,
    "Impact": Impact.TTS.value,
    "Reference": Reference.NMFS_2024.value,
    "SourceType": SourceType.IMPULSIVE.value,
    "IsWeighted": 0,
}


# Pile-driving noise mitigation systems and how much each lowers the noise
# (insertion loss, dB), as published ranges for peak SPL and for SEL --
# from DFO's "Insertion Loss Estimation for Pile Driving Noise Mitigation
# Systems" table (citing Nehls et al. 2016, Koschinski & Lüdemann 2013,
# Bellmann et al. 2020, IHC Vremac 2019, BSH 2023, Diederichs et al. 2014,
# Würsig et al. 2000). The user picks a value inside each range in the
# app; it's taken off the source levels before the model runs (see
# _validate_mitigation). current_sensitive: works less well in strong
# currents (bubble curtains), shown as a note in the app.
MITIGATION_SYSTEMS = {
    "single_bubble_curtain": dict(
        label="Single bubble curtain", il_peak_db=(5, 15), il_sel_db=(4, 12),
        current_sensitive=True,
    ),
    "double_bubble_curtain": dict(
        label="Double bubble curtain", il_peak_db=(10, 25), il_sel_db=(8, 20),
        current_sensitive=True,
    ),
    "hsd": dict(
        label="HSD resonator", il_peak_db=(5, 20), il_sel_db=(5, 15),
        current_sensitive=False,
    ),
    "ihc_nms": dict(
        label="IHC NMS shell-in-shell", il_peak_db=(10, 25), il_sel_db=(8, 20),
        current_sensitive=False,
    ),
}


# Empirical formulas for the pile's peak SPL (dB re 1 µPa @ 1 m) from
# hammer energy E (kJ) and pile diameter D (m):
#     SPL_peak = a + b_e * log10(E) + c_d * log10(D)
# from DFO's "Marine Pile Driving Source Level Model" table. Each was fitted
# on the pile diameter_m and hammer energy_kj ranges given (low, high); the
# app shows them but still runs outside them. Nedwell's a is given as ~170.
# The user can pick one in the app instead of typing the peak SPL (see
# _validate_source_formula). The app starts on the first one, so Nedwell comes
# first here to match SEL_STRIKE_FORMULAS, which has no Reinhall & Dahl.
PEAK_SPL_FORMULAS = {
    "nedwell_2003": dict(
        label="Nedwell et al. (2003)", a=170, b_e=10, c_d=20,
        diameter_m=(0.5, 6), energy_kj=(50, 5000),
    ),
    "thomsen_2006": dict(
        label="Thomsen et al. (2006)", a=182, b_e=10, c_d=10,
        diameter_m=(1, 6), energy_kj=(200, 5000),
    ),
    "bahtiarian_2009": dict(
        label="Bahtiarian (2009)", a=188, b_e=10, c_d=13,
        diameter_m=(0.3, 2.5), energy_kj=(10, 2000),
    ),
    "erbe_mcpherson_2017": dict(
        label="Erbe & McPherson (2017)", a=179.5, b_e=8.3, c_d=14.1,
        diameter_m=(0.2, 6), energy_kj=(10, 5000),
    ),
    "pilz_2018": dict(
        label="Pilz et al. (2018)", a=191, b_e=10, c_d=10,
        diameter_m=(3, 8), energy_kj=(1000, 10000),
    ),
    "reinhall_dahl_2011": dict(
        label="Reinhall & Dahl (2011)", a=186, b_e=10, c_d=10,
        diameter_m=(0.5, 2.5), energy_kj=(100, 4000),
    ),
}

# The same kind of formula for the single-strike SEL (dB re 1 µPa²·s @ 1 m),
# (a, b_e, c_d) from DFO's SEL_ss table, which has no Reinhall & Dahl row.
# That table gives no ranges, so each takes its pile and energy ranges from
# the same study's row in PEAK_SPL_FORMULAS -- an assumption, not from the
# table; the user chose this until the slide's author can confirm it.
SEL_STRIKE_FORMULAS = {
    key: {**PEAK_SPL_FORMULAS[key], "a": a, "b_e": b_e, "c_d": c_d}
    for key, (a, b_e, c_d) in {
        "nedwell_2003": (155, 10, 20),
        "thomsen_2006": (171, 10, 10),
        "bahtiarian_2009": (176, 10, 13),
        "erbe_mcpherson_2017": (165.8, 8.1, 14.4),
        "pilz_2018": (179, 10, 10),
    }.items()
}


def list_options() -> dict:
    """Available hearing groups / impact types / metrics, straight from the
    package's enums — so the frontend never hardcodes a list that could
    drift from Noise_Impact_Thresholds.xlsx. `thresholds` is every
    hearing group/impact/metric combination that actually has a threshold,
    so the frontend can grey out the ones that don't. `mitigation_systems`
    `peak_spl_formulas` and `sel_strike_formulas` are MITIGATION_SYSTEMS,
    PEAK_SPL_FORMULAS and SEL_STRIKE_FORMULAS as lists, for the Source tab's
    dropdowns. `custom_weightings` is the hearing groups a custom threshold
    can be weighted by (see weighting_reductions), for the Species tab."""
    return {
        "hearing_groups": [g.value for g in HearingGroup],
        "impact_types": [i.value for i in Impact],
        "metrics": [m.value for m in Metric],
        "thresholds": _list_thresholds(),
        "mitigation_systems": [
            {"key": key, **cfg} for key, cfg in MITIGATION_SYSTEMS.items()
        ],
        "peak_spl_formulas": [
            {"key": key, **cfg} for key, cfg in PEAK_SPL_FORMULAS.items()
        ],
        "sel_strike_formulas": [
            {"key": key, **cfg} for key, cfg in SEL_STRIKE_FORMULAS.items()
        ],
        "custom_weightings": [{"hearing_group": hg} for hg in weighting_reductions(None)],
    }


def weighting_reductions(freq_hz: float | None) -> dict[str, float | None]:
    """The hearing groups the workbook has a weighting curve for, each with
    how many dB its curve takes off the noise at freq_hz -- worked out by
    the package's own formula, so it's what a run will use. None for every
    group when freq_hz is None."""
    file_path = ExposureAssessmentParams._get_default_data_file_path()
    df = pd.read_excel(file_path, sheet_name="NMFS2024_MammalWeightingParams")
    return {
        r.HearingGroup: (
            None if freq_hz is None
            else -float(_compute_weights(freq_hz / 1000.0, r.a, r.b, r.f1, r.f2, r.C))
        )
        for r in df.itertuples()
    }


def _list_thresholds() -> list[dict]:
    """The workbook's Thresholds rows the package can actually run, i.e.
    those passing the same Reference/SourceType/enum checks as its own
    build_threshold_filter_mask_str (filters.py). A row with a value the
    enums don't know (e.g. a typo'd metric) is left out here exactly as the
    package would skip it at run time."""
    file_path = ExposureAssessmentParams._get_default_data_file_path()
    df = pd.read_excel(file_path, sheet_name="Thresholds")
    df = df[
        df["Reference"].isin([r.value for r in Reference])
        & df["SourceType"].isin([s.value for s in SourceType])
        & df["HearingGroup"].isin([g.value for g in HearingGroup])
        & df["Impact"].isin([i.value for i in Impact])
        & df["Metric"].isin([m.value for m in Metric])
    ]
    return [
        {"hearing_group": r.HearingGroup, "impact": r.Impact, "metric": r.Metric,
         "reference": r.Reference}
        for r in df.itertuples()
    ]


def list_parameter_info() -> dict:
    """Hover-tooltip text for hearing groups / impact types, straight from
    the thresholds workbook's own "Info" sheet -- so tooltip wording lives
    with the domain expert's source of truth (Noise_Impact_Thresholds.xlsx)
    instead of being duplicated in this codebase. Located the same way the
    package itself locates the workbook (ExposureAssessmentParams' own
    default file path), so this always matches whatever's at
    NOISE_IMPACT_CODE_DIR.

    Only the HearingGroup and Impact blocks are pulled out, since those are
    the only options this app lets you select.
    """
    blocks = _read_info_blocks("HearingGroup", "Impact")
    return {
        "hearing_groups": blocks["HearingGroup"],
        "impact_types": blocks["Impact"],
    }


def _read_info_blocks(*markers: str) -> dict[str, dict[str, str]]:
    """The named key -> description blocks from the workbook's "Info"
    sheet, which is a stack of labeled blocks (a "<Category>, Description"
    header row, then key -> description rows until a blank row)."""
    file_path = ExposureAssessmentParams._get_default_data_file_path()
    info_sheet = pd.read_excel(file_path, sheet_name="Info", header=None)

    def _block(marker: str) -> dict:
        start = info_sheet.index[info_sheet[0] == marker][0] + 1
        block = {}
        for key, desc in info_sheet.iloc[start:, :2].itertuples(index=False):
            if pd.isna(key):
                break
            block[str(key)] = str(desc)
        return block

    return {marker: _block(marker) for marker in markers}


def compute_impact(
    scenario: dict,
    hearing_groups: list[str],
    impact_types: list[str],
    metrics: list[str],
    depth_range: tuple[float, float],
    spl_peak: float,
    sel_single_strike: float,
    n_strikes_per_pile: int,
    n_piles: int,
    assessment_period_hours: float,
    pairs: list[tuple[str, str]] | None = None,
    custom_thresholds: list[dict] | None = None,
    mitigation: dict | None = None,
    peak_spl_formula: dict | None = None,
    sel_strike_formula: dict | None = None,
) -> dict:
    """Run the impact model for one scenario (see analysis/sound_model.py;
    its model run must be done) and return JSON-serializable zones:

        {"source": {"lon": ..., "lat": ...},
         "scenario": {"name", "lat", "lon", "date", "src_depth", "src_freq"},
         "mitigation": {"system", "label", "il_peak_db", "il_sel_db"} or None,
         "zones": [{"hearing_group", "impact", "metric", "threshold_db",
                     "area_km2", "geometry", "custom_index", "without"} , ...]}

    `geometry` is a GeoJSON Polygon, or None if the threshold was never
    exceeded anywhere. depth_range is negative metres below the surface,
    e.g. (-40.0, -0.01). TL load is cached per model run (see above); the rest
    re-runs fresh every call. `pairs`, if given, limits the zones to those
    (hearing group, impact) pairs -- see _run_model. `custom_thresholds`
    ({"name", "metric", "threshold_db"} each) adds zones for the user's own
    thresholds, after the workbook ones; their `custom_index` numbers the
    distinct custom names in order (for the frontend's colours) and is None
    for workbook zones.

    `mitigation` ({"system", "il_peak_db", "il_sel_db"}, see
    _validate_mitigation) lowers the source levels before the run. The
    model then runs a second time without it, so each zone also carries
    `without`: the same zone's shape (area_km2, radius_km, radius_std_km,
    geometry) with no mitigation. `without` is None when no mitigation was
    picked.

    `peak_spl_formula` and `sel_strike_formula` ({"reference", "energy_kj",
    "diameter_m"} each, see _validate_source_formula) work out spl_peak and
    sel_single_strike from a hammer and pile instead; the value passed in is
    then ignored. Each has its own inputs.
    """
    mit = _validate_mitigation(mitigation)
    peak_formula = _validate_source_formula(peak_spl_formula, PEAK_SPL_FORMULAS, "peak SPL")
    sel_formula = _validate_source_formula(sel_strike_formula, SEL_STRIKE_FORMULAS, "SEL")
    if peak_formula:
        spl_peak = peak_formula["level_db"]
    if sel_formula:
        sel_single_strike = sel_formula["level_db"]
    run_args = (
        scenario, hearing_groups, impact_types, metrics, depth_range,
        spl_peak, sel_single_strike, n_strikes_per_pile, n_piles,
        assessment_period_hours, pairs, custom_thresholds, mit,
    )
    result, tl_model_params, _ = _run_model(*run_args)
    without_zones = [None] * len(result["zone_data"])
    if mit:
        without, _, _ = _run_model(*run_args[:-1], None)
        same_rows = len(without["df_th"]) == len(result["df_th"]) and all(
            (a.HearingGroup, a.Impact, a.Metric) == (b.HearingGroup, b.Impact, b.Metric)
            for a, b in zip(without["df_th"].itertuples(), result["df_th"].itertuples())
        )
        if not same_rows:
            raise RuntimeError(
                "The runs with and without mitigation came back with different "
                "thresholds, so they can't be compared. Nothing was shown.")
        without_zones = [_zone_shape(zone) for zone in without["zone_data"]]

    custom_names: list[str] = []
    zones = []
    for zone, th_row, without_zone in zip(
        result["zone_data"], result["df_th"].itertuples(), without_zones
    ):
        custom_index = None
        if str(th_row.Impact) == CUSTOM_IMPACT:
            name = str(th_row.HearingGroup)
            if name not in custom_names:
                custom_names.append(name)
            custom_index = custom_names.index(name)
        zones.append({
            "hearing_group": str(th_row.HearingGroup),
            "impact": str(th_row.Impact),
            "metric": str(th_row.Metric),
            "threshold_db": float(th_row.Threshold_dB),
            **_zone_shape(zone),
            "custom_index": custom_index,
            "without": without_zone,
        })

    s = normalize_scenario(scenario)
    return {
        "source": {"lon": tl_model_params.src_lon, "lat": tl_model_params.src_lat},
        "scenario": {**s, "date": s["date"].isoformat()},
        "mitigation": mit,
        "zones": zones,
    }


def _zone_shape(zone) -> dict:
    """A zone's size and outline for the API: area, mean±std radius and a
    GeoJSON Polygon (None if the threshold was never exceeded)."""
    geometry = None
    if _zone_exceeded(zone):
        coords = list(zip(zone["Longitude"].tolist(), zone["Latitude"].tolist()))
        geometry = mapping(Polygon(coords))
    return {
        "area_km2": float(zone["Area"]) / 1e6,
        # Mean±std of raw Distance, not area-derived (matches the
        # package's own create_map() legend, mapping.py:560-561).
        "radius_km": float(zone["Distance"].mean()) / 1000,
        "radius_std_km": float(zone["Distance"].std()) / 1000,
        "geometry": geometry,
    }


def _validate_mitigation(mitigation: dict | None) -> dict | None:
    """Checked copy of the picked mitigation, with its label added, or None
    for no mitigation. Each reduction must lie inside the system's
    published range in MITIGATION_SYSTEMS."""
    if not mitigation:
        return None
    system = mitigation["system"]
    if system not in MITIGATION_SYSTEMS:
        raise ValueError(f"Unknown noise mitigation system: {system}")
    cfg = MITIGATION_SYSTEMS[system]
    cleaned = {"system": system, "label": cfg["label"]}
    for key, what in (("il_peak_db", "peak"), ("il_sel_db", "SEL")):
        value = float(mitigation[key])
        lo, hi = cfg[key]
        if not lo <= value <= hi:
            raise ValueError(
                f"{cfg['label']}: the {what} reduction must be between {lo:g} and {hi:g} dB.")
        cleaned[key] = value
    return cleaned


def _validate_source_formula(formula: dict | None, formulas: dict, what: str) -> dict | None:
    """Checked copy of a picked source level formula (reference, energy_kj,
    diameter_m) from `formulas` (PEAK_SPL_FORMULAS or SEL_STRIKE_FORMULAS),
    with its label and coefficients added, and `level_db`, the level it
    gives, rounded to 0.1 dB like the app shows it. None when the level was
    typed in. Energy and diameter outside the reference's ranges are allowed
    (the app shows the ranges)."""
    if not formula:
        return None
    reference = formula["reference"]
    if reference not in formulas:
        raise ValueError(f"Unknown {what} reference: {reference}")
    cfg = formulas[reference]
    energy_kj, diameter_m = float(formula["energy_kj"]), float(formula["diameter_m"])
    if not (energy_kj > 0 or diameter_m > 0):
        raise ValueError("Hammer energy and pile diameter must be greater than 0.")
    if not energy_kj > 0:
        raise ValueError("Hammer energy must be greater than 0 kJ.")
    if not diameter_m > 0:
        raise ValueError("Pile diameter must be greater than 0 m.")
    level_db = cfg["a"] + cfg["b_e"] * math.log10(energy_kj) + cfg["c_d"] * math.log10(diameter_m)
    return {
        "reference": reference, "label": cfg["label"],
        "a": cfg["a"], "b_e": cfg["b_e"], "c_d": cfg["c_d"],
        "energy_kj": energy_kj, "diameter_m": diameter_m,
        "level_db": round(level_db, 1),
    }


# Download formats export_impact supports: key -> (README name, file
# extension). export_hazard_zones picks the format from the extension.
EXPORT_FORMATS = {
    "shp": ("Shapefile", ".shp"),
    "gpkg": ("GeoPackage", ".gpkg"),
}

# The map picture download (export_impact with fmt PICTURE_FORMAT): the
# package's own figure (create_impact_figure), saved as a PNG. Its wind
# energy area outlines come from this folder (a mount in docker-compose);
# its coastline files come from CARTOPY_DATA_DIR (see DEVELOPMENT.md).
PICTURE_FORMAT = "png"
WEA_SHAPEFILE_DIR = os.environ.get("WEA_SHAPEFILE_DIR", "/home/shared/WEA_shapefiles")
# matplotlib's pyplot keeps its figures in shared state that isn't safe
# across threads, and FastAPI runs requests in a thread pool.
_picture_lock = threading.Lock()


def export_impact(
    scenario: dict,
    hearing_groups: list[str],
    impact_types: list[str],
    metrics: list[str],
    depth_range: tuple[float, float],
    spl_peak: float,
    sel_single_strike: float,
    n_strikes_per_pile: int,
    n_piles: int,
    assessment_period_hours: float,
    fmt: str,
    pairs: list[tuple[str, str]] | None = None,
    custom_thresholds: list[dict] | None = None,
    mitigation: dict | None = None,
    peak_spl_formula: dict | None = None,
    sel_strike_formula: dict | None = None,
    show_without: list[tuple[str, str, str]] | None = None,
) -> tuple[str, bytes]:
    """Same run as compute_impact, saved with the package's own
    export_hazard_zones in one of EXPORT_FORMATS, returned as (zip
    filename, zip bytes). Either format is zipped with a README describing
    the scenario and the column names (none of which is stored in the
    file itself) -- and a Shapefile is several files (.shp/.shx/.dbf/.prj/
    .cpg) anyway.

    Only exceeded zones are exported: the package writes not-exceeded ones
    as zero-area polygons (every vertex at the source), which GIS tools
    flag as invalid -- and the app shows no shape for them either. The
    README lists them instead.

    With mitigation, only the zones with mitigation are exported (not the
    "without" ones the app also shows); the README names the system and
    its reductions. With peak_spl_formula or sel_strike_formula, the level
    is worked out as in compute_impact and the README gives the formula.

    With fmt PICTURE_FORMAT it returns (png filename, png bytes) instead:
    a map picture of the same zones (see _impact_picture), no zip. With
    mitigation, the picture also has the "without mitigation" zones listed
    in show_without, as (hearing group, impact, metric) -- the ones the
    user has shown on the map -- from the same run with no mitigation.
    """
    if fmt != PICTURE_FORMAT and fmt not in EXPORT_FORMATS:
        raise ValueError(f"Unknown export format: {fmt}")
    mit = _validate_mitigation(mitigation)
    peak_formula = _validate_source_formula(peak_spl_formula, PEAK_SPL_FORMULAS, "peak SPL")
    sel_formula = _validate_source_formula(sel_strike_formula, SEL_STRIKE_FORMULAS, "SEL")
    if peak_formula:
        spl_peak = peak_formula["level_db"]
    if sel_formula:
        sel_single_strike = sel_formula["level_db"]

    result, tl_model_params, noise_level_params = _run_model(
        scenario, hearing_groups, impact_types, metrics, depth_range, spl_peak,
        sel_single_strike, n_strikes_per_pile, n_piles, assessment_period_hours,
        pairs, custom_thresholds, mit,
    )
    custom_weightings = {
        (ct["name"], ct["metric"]): ct["weighting"]
        for ct in _validate_custom(custom_thresholds or [])
    }

    without = None
    if fmt == PICTURE_FORMAT and mit and show_without:
        result0, _, _ = _run_model(
            scenario, hearing_groups, impact_types, metrics, depth_range, spl_peak,
            sel_single_strike, n_strikes_per_pile, n_piles, assessment_period_hours,
            pairs, custom_thresholds, None,
        )
        wanted = {tuple(k) for k in show_without}
        keep0 = [
            i for i, th in enumerate(result0["df_th"].itertuples())
            if (str(th.HearingGroup), str(th.Impact), str(th.Metric)) in wanted
            and _zone_exceeded(result0["zone_data"][i])
        ]
        without = {
            "zone_data": [result0["zone_data"][i] for i in keep0],
            "df_th": result0["df_th"].iloc[keep0].reset_index(drop=True),
        }

    keep = [i for i, zone in enumerate(result["zone_data"]) if _zone_exceeded(zone)]
    if not keep and not (without and without["zone_data"]):
        raise ValueError("No threshold was exceeded, so there are no zones to export.")
    zone_data = [result["zone_data"][i] for i in keep]
    # reset_index: the package pairs zones with threshold rows by DataFrame
    # index (pd.concat in create_geodataframe), not by position.
    df_th = result["df_th"].iloc[keep].reset_index(drop=True)
    df_th_not_exceeded = result["df_th"].drop(index=result["df_th"].index[keep])

    s = normalize_scenario(scenario)
    place = (s["name"] or f"{abs(s['lat']):.3f}{'N' if s['lat'] >= 0 else 'S'}"
                          f"_{abs(s['lon']):.3f}{'E' if s['lon'] >= 0 else 'W'}")
    name = f"noise-impact_{place.replace(' ', '-')}_{date.today().isoformat()}"
    if fmt == PICTURE_FORMAT:
        png = _impact_picture(result, tl_model_params, noise_level_params, depth_range, without)
        return f"{name}_map.png", png

    format_name, ext = EXPORT_FORMATS[fmt]
    with tempfile.TemporaryDirectory() as tmp:
        out_path = os.path.join(tmp, f"{name}{ext}")
        _npnm_core.export_hazard_zones(zone_data, df_th, out_path)
        # Column names as actually written (the package shortens them to
        # 10 characters for Shapefiles only), so the README can't drift
        # from the file if the package renames them.
        columns = [c for c in gpd.read_file(out_path, rows=0).columns if c != "geometry"]
        readme = _export_readme(
            format_name, s, tl_model_params, depth_range, noise_level_params, zone_data, df_th,
            df_th_not_exceeded, columns, mit, peak_formula, sel_formula, custom_weightings,
        )
        with open(os.path.join(tmp, f"{name}_README.txt"), "w", encoding="utf-8") as f:
            f.write(readme)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for fname in sorted(os.listdir(tmp)):
                zf.write(os.path.join(tmp, fname), arcname=fname)
    # format in the zip name, so downloading both formats doesn't collide
    return f"{name}_{fmt}.zip", buf.getvalue()


def _run_model(
    scenario, hearing_groups, impact_types, metrics, depth_range, spl_peak,
    sel_single_strike, n_strikes_per_pile, n_piles, assessment_period_hours,
    pairs=None, custom_thresholds=None, mitigation=None,
):
    """Build the package's params from plain values and run
    calculate_noise_impact -- shared by compute_impact and
    export_impact so both always run the identical model.

    The package runs every hearing group x impact type combination. With
    `pairs` (the frontend's threshold grid picks), zones for combinations
    outside it are dropped afterwards -- e.g. picking LF Cetaceans TTS and
    Fish Mortality must not also return Fish TTS. An empty `pairs` (nothing
    picked in the grid) skips the workbook run, for custom thresholds only.

    Custom thresholds run separately (_run_custom) and their zones and
    threshold rows are appended after the workbook ones -- returned as one
    {"zone_data", "df_th"} result either way.

    `mitigation` (already checked by _validate_mitigation, or None) lowers
    SPL_peak and SEL_single_strike by its reductions. SEL_cum is worked out
    from SEL_single_strike, so it drops by the same amount. The returned
    noise_level_params hold the lowered values."""
    custom = _validate_custom(custom_thresholds or [])

    s = normalize_scenario(scenario)
    tl_model_params = TLModelParams(model_name=s["name"] or "Custom point", **tl_model_values(scenario))
    if mitigation:
        spl_peak -= mitigation["il_peak_db"]
        sel_single_strike -= mitigation["il_sel_db"]
    noise_level_params = NoiseLevelParams(
        SPL_peak=spl_peak,
        SEL_single_strike=sel_single_strike,
        n_strikes_per_pile=n_strikes_per_pile,
        n_piles=n_piles,
        assessment_period=timedelta(hours=assessment_period_hours),
    )

    parts = []
    if hearing_groups and impact_types and metrics and pairs != []:
        exposure_params = ExposureAssessmentParams(
            hearing_groups=hearing_groups,
            impact_types=impact_types,
            metrics=metrics,
            depth_range=depth_range,
        )
        result = calculate_noise_impact(exposure_params, tl_model_params, noise_level_params)
        if pairs is not None:
            wanted = {tuple(p) for p in pairs}
            keep = [
                i for i, th in enumerate(result["df_th"].itertuples())
                if (str(th.HearingGroup), str(th.Impact)) in wanted
            ]
            result = {
                **result,
                "zone_data": [result["zone_data"][i] for i in keep],
                "df_th": result["df_th"].iloc[keep].reset_index(drop=True),
            }
        parts.append(result)
    if custom:
        parts.append(_run_custom(custom, tl_model_params, noise_level_params, depth_range))
    if not parts:
        raise ValueError("Pick at least one threshold or add a custom threshold.")

    result = {
        "zone_data": [zone for part in parts for zone in part["zone_data"]],
        "df_th": pd.concat([part["df_th"] for part in parts], ignore_index=True),
        # the noise field for the map picture -- the same for every part,
        # since they share the scenario and source levels
        "ds_noisefield": parts[0].get("ds_noisefield"),
    }
    return result, tl_model_params, noise_level_params


def _validate_custom(custom_thresholds: list[dict]) -> list[dict]:
    """Checked, cleaned copies of the custom thresholds (name stripped, dB
    as float, weighting None if not given). Names are unique per metric,
    like a hearing group in the workbook, so (name, Custom, metric)
    identifies one zone."""
    metrics = [m.value for m in Metric]
    weightings = list(weighting_reductions(None)) if any(
        ct.get("weighting") for ct in custom_thresholds) else []
    lo, hi = CUSTOM_DB_RANGE
    seen = set()
    cleaned = []
    for ct in custom_thresholds:
        name = str(ct["name"]).strip()
        metric = ct["metric"]
        db = float(ct["threshold_db"])
        weighting = ct.get("weighting") or None
        if not name:
            raise ValueError("A custom threshold needs a name.")
        if len(name) > CUSTOM_NAME_MAX_LEN:
            raise ValueError(
                f"Custom threshold name is longer than {CUSTOM_NAME_MAX_LEN} characters: {name}")
        if metric not in metrics:
            raise ValueError(f"Unknown metric for custom threshold {name}: {metric}")
        if not lo <= db <= hi:
            raise ValueError(
                f"Custom threshold {name}: enter a value between {lo:g} and {hi:g} dB.")
        if weighting and weighting not in weightings:
            raise ValueError(f"Unknown weighting for custom threshold {name}: {weighting}")
        if weighting and metric != CUSTOM_WEIGHTED_METRIC:
            raise ValueError(f"Custom threshold {name}: {metric} thresholds are not weighted.")
        if (name, metric) in seen:
            raise ValueError(f"{name} has more than one {metric} custom threshold.")
        seen.add((name, metric))
        cleaned.append({"name": name, "metric": metric, "threshold_db": db, "weighting": weighting})
    return cleaned


def _run_custom(custom, tl_model_params, noise_level_params, depth_range) -> dict:
    """Run the model for custom thresholds only, as {"zone_data", "df_th"}
    with the user's names in df_th's HearingGroup column and CUSTOM_IMPACT
    as Impact.

    The package reads thresholds only from a workbook (ExposureAssessmentParams
    file_path), so this writes a temporary copy of the bundled one whose
    Thresholds sheet holds just the custom rows (_CUSTOM_STANDIN_ROW plus
    each one's metric and dB) and points file_path at it. A row without a
    weighting has IsWeighted 0, so it's compared with unweighted noise; one
    with a weighting has that hearing group and IsWeighted 1, so the package
    applies that group's curve exactly as for a workbook threshold. The copy
    keeps every other sheet -- the package reads the weighting parameters
    from it too. A run of its own, not rows added to the workbook run, so
    the hearing groups and the custom metrics can't pull extra workbook
    zones in.

    The package keeps the sheet's row order, so zone i is custom threshold
    i; checked before renaming, so a change in the package fails loudly
    instead of putting a name on the wrong zone."""
    groups = [ct["weighting"] or _CUSTOM_STANDIN_ROW["HearingGroup"] for ct in custom]
    with tempfile.TemporaryDirectory() as tmp:
        file_path = Path(tmp) / "custom_thresholds.xlsx"
        shutil.copy(ExposureAssessmentParams._get_default_data_file_path(), file_path)
        workbook = openpyxl.load_workbook(file_path)
        sheet = workbook["Thresholds"]
        header = [cell.value for cell in sheet[1]]
        sheet.delete_rows(2, sheet.max_row)
        for ct, group in zip(custom, groups):
            row = {
                **_CUSTOM_STANDIN_ROW,
                "HearingGroup": group,
                "IsWeighted": 1 if ct["weighting"] else 0,
                "Metric": ct["metric"],
                "Threshold_dB": ct["threshold_db"],
            }
            sheet.append([row.get(column) for column in header])
        workbook.save(file_path)

        exposure_params = ExposureAssessmentParams(
            hearing_groups=list(dict.fromkeys(groups)),
            impact_types=[_CUSTOM_STANDIN_ROW["Impact"]],
            metrics=list(dict.fromkeys(ct["metric"] for ct in custom)),
            depth_range=depth_range,
            file_path=file_path,
        )
        result = calculate_noise_impact(exposure_params, tl_model_params, noise_level_params)

    df_th = result["df_th"]
    returned = [
        (str(th.HearingGroup), str(th.Metric), float(th.Threshold_dB), int(th.IsWeighted))
        for th in df_th.itertuples()
    ]
    matches = len(returned) == len(custom) == len(result["zone_data"]) and all(
        group == expected_group and metric == ct["metric"]
        and math.isclose(db, ct["threshold_db"]) and weighted == (1 if ct["weighting"] else 0)
        for (group, metric, db, weighted), ct, expected_group in zip(returned, custom, groups)
    )
    if not matches:
        raise RuntimeError(
            "Custom thresholds came back from the noise model in an unexpected "
            "form, so their zones can't be labelled safely. Nothing was shown.")

    df_th = df_th.copy()
    df_th["HearingGroup"] = [ct["name"] for ct in custom]
    df_th["Impact"] = CUSTOM_IMPACT
    return {"zone_data": result["zone_data"], "df_th": df_th, "ds_noisefield": result["ds_noisefield"]}


# Line colour of the "without mitigation" zones in the map picture
WITHOUT_ZONE_COLOUR = (0.55, 0.55, 0.55)


def _impact_picture(result, tl_model_params, noise_level_params, depth_range, without=None) -> bytes:
    """The package's map figure for a _run_model result, as PNG bytes.

    show_dual_metrics=True draws every exceeded zone, as the app lists
    them (by default the package draws only the bigger of a peak and a
    cumulative zone for the same hearing group and impact). The map is
    zoomed to the zones (_picture_extents), since the whole model area is
    many times bigger. The figure is closed after saving, or pyplot keeps
    every one in memory.

    The line styles are passed in (zone_linestyle_override), one per
    df_th row: the package takes each zone's style from its Impact enum
    (TTS dotted, AUD INJ dashed, ...), but a custom threshold's Impact is
    the plain text CUSTOM_IMPACT, which has none, so the package would
    crash on it. Custom zones get a solid line. The colours are passed in
    too (_zone_colours), since the package's own run out after 10 hearing
    groups.

    `without` ({"zone_data", "df_th"}, or None) are "without mitigation"
    zones to draw as well: grey, with their own line styles, and
    "(no mitigation)" after the hearing group in the legend."""
    zones = result["zone_data"]
    df_th = result["df_th"]
    colours = _zone_colours(df_th)
    if without and without["zone_data"]:
        df_without = without["df_th"].copy()
        df_without["HearingGroup"] = [f"{g} (no mitigation)" for g in df_without["HearingGroup"]]
        zones = zones + without["zone_data"]
        df_th = pd.concat([df_th, df_without], ignore_index=True)
        colours = colours + [WITHOUT_ZONE_COLOUR] * len(df_without)
    exceeded = [z for z in zones if _zone_exceeded(z)]
    extents, scalebar_km = _picture_extents(exceeded, tl_model_params.src_lon, tl_model_params.src_lat)
    plot_params = PlotParams(
        wea_shapefile_path=Path(WEA_SHAPEFILE_DIR),
        map_extents=extents,
        scalebar_length_km=scalebar_km,
        zone_linestyle_override=[
            impact.linestyle if isinstance(impact, Impact) else "-"
            for impact in df_th["Impact"]
        ],
        zone_edgecolor_override=colours,
    )
    exposure_params = ExposureAssessmentParams(depth_range=depth_range, show_dual_metrics=True)
    buf = io.BytesIO()
    with _picture_lock:
        fig = None
        try:
            fig, _ax = create_impact_figure(
                result["ds_noisefield"], zones, df_th, exposure_params,
                tl_model_params, noise_level_params, plot_params,
            )
            _npnm_core.export_impact_figure(fig, buf)
        finally:
            if fig is not None:
                plt.close(fig)
    return buf.getvalue()


def _zone_colours(df_th) -> list:
    """One line colour per df_th row for the map picture, picked as the
    package picks them (plot_impact_zones): each hearing group gets a pair
    of shades, dark for its first metric and light for its second, in the
    order the groups and metrics first appear. The package has 10 pairs
    (matplotlib's tab20), so an 11th group -- e.g. all 9 workbook groups
    plus 2 custom thresholds, whose names count as groups -- crashed it.
    The first 10 groups keep the package's exact colours; more get pairs
    from tab20b and tab20c (a dark and a mid shade of each of their 4-shade
    groups), and after 20 groups the colours repeat."""
    pairs = [plt.colormaps["tab20"].colors[i:i + 2] for i in range(0, 20, 2)]
    for name in ("tab20b", "tab20c"):
        colors = plt.colormaps[name].colors
        pairs += [(colors[i], colors[i + 2]) for i in range(0, 20, 4)]
    group_index = {g: i for i, g in enumerate(df_th["HearingGroup"].unique())}
    metric_index = {m: i for i, m in enumerate(df_th["Metric"].unique())}
    return [
        pairs[group_index[g] % len(pairs)][metric_index[m] % 2]
        for g, m in zip(df_th["HearingGroup"], df_th["Metric"])
    ]


def _picture_extents(zones, src_lon: float, src_lat: float) -> tuple[dict, float]:
    """A square map box around the zones and the pile, with a 30% margin
    on each side (at least 1.5 km from the centre to the edge), as the
    package's map_extents, plus a round scale bar length about a fifth of
    the box width."""
    lons = np.concatenate([np.asarray(z["Longitude"], dtype=float) for z in zones] + [[src_lon]])
    lats = np.concatenate([np.asarray(z["Latitude"], dtype=float) for z in zones] + [[src_lat]])
    km_per_deg_lat = 111.2
    clat, clon = (lats.max() + lats.min()) / 2, (lons.max() + lons.min()) / 2
    km_per_deg_lon = km_per_deg_lat * math.cos(math.radians(clat))
    span_km = max((lats.max() - lats.min()) * km_per_deg_lat,
                  (lons.max() - lons.min()) * km_per_deg_lon)
    half_km = max(span_km / 2 * 1.6, 1.5)
    dlat, dlon = half_km / km_per_deg_lat, half_km / km_per_deg_lon
    extents = {"lon_min": clon - dlon, "lon_max": clon + dlon,
               "lat_min": clat - dlat, "lat_max": clat + dlat}
    scalebar_km = max([v for v in (0.5, 1, 2, 5, 10, 20, 50, 100) if v <= 2 * half_km / 5] or [0.5])
    return extents, scalebar_km


def _zone_exceeded(zone) -> bool:
    """A zone whose threshold was never exceeded comes back with every
    boundary distance at 0 (i.e. collapsed onto the source)."""
    return float(zone["Distance"].max()) > 0


# What each exported column means, keyed by the names export_hazard_zones
# writes: full names in a GeoPackage, its shortened SHAPEFILE_FIELDNAMES in
# a Shapefile (10-character limit). Any column not listed here still shows
# up in the README, just without a description.
_AREA = "Zone area (m²)"
_RMIN = "Shortest distance from the pile to the zone edge (m)"
_RMAX = "Longest distance from the pile to the zone edge (m)"
_RMEAN = "Mean distance from the pile to the zone edge (m)"
_RSD = "Standard deviation of that distance across directions (m)"
_HGROUP = "Hearing group (see HEARING GROUPS)"
_TH = "Threshold the noise reaches or exceeds inside the zone (dB)"
_EXPHRS = ("Exposure period the threshold is defined for, in hours, from the "
           "thresholds table (empty if the threshold has none)")
_EXPORT_COLUMN_DESCRIPTIONS = {
    "Area_m2": _AREA,
    "MinRadius_m": _RMIN, "RMin_m": _RMIN,
    "MaxRadius_m": _RMAX, "RMax_m": _RMAX,
    "MeanRadius_m": _RMEAN, "RMean_m": _RMEAN,
    "RadiusSD_m": _RSD, "RSD_m": _RSD,
    "HearingGroup": _HGROUP, "HGroup": _HGROUP,
    "Threshold_dB": _TH, "Th_dB": _TH,
    "Impact": "Impact type (see IMPACT TYPES)",
    "Metric": "Noise metric the threshold applies to (see METRICS)",
    "HoursOfExposure": _EXPHRS, "ExpHrs": _EXPHRS,
    "IsWeighted": "Whether noise levels are weighted by the hearing group's "
                  "hearing sensitivity (see WEIGHTING)",
}


def _export_readme(
    format_name, scenario, tl_model_params, depth_range, noise_level_params, zone_data, df_th,
    df_th_not_exceeded, columns, mitigation=None, peak_formula=None, sel_formula=None,
    custom_weightings=None,
) -> str:
    """Plain-text README for the download zip: the scenario that produced
    the zones (none of which is stored in the file itself), the zones in
    the file and the thresholds that weren't exceeded, and what the column
    names and their values mean. Hearing group / impact / metric /
    weighting wording comes from the thresholds workbook's Info sheet, same
    as the app's tooltips. `custom_weightings` is (name, metric) -> the
    hearing group whose curve a custom threshold used: its zone carries the
    user's name instead, so nothing else says which curve it was."""
    info = _read_info_blocks("HearingGroup", "Impact", "Metric", "IsWeighted")
    # Custom thresholds aren't in the workbook's Info sheet.
    info["Impact"][CUSTOM_IMPACT] = (
        "User-defined threshold entered in the app, not from the thresholds "
        "workbook. Compared with noise without any hearing adjustment "
        "(weighting), unless a hearing group's weighting is named next to it.")
    for th in df_th.itertuples():
        if str(th.Impact) == CUSTOM_IMPACT:
            info["HearingGroup"].setdefault(
                str(th.HearingGroup), "Name given to a user-defined threshold (impact type Custom)")
    lat, lon = tl_model_params.src_lat, tl_model_params.src_lon
    shallow, deep = sorted(abs(d) for d in depth_range)

    def label(th) -> str:
        weighting = None
        if str(th.Impact) == CUSTOM_IMPACT:
            weighting = (custom_weightings or {}).get((str(th.HearingGroup), str(th.Metric)))
        return (f"{th.HearingGroup} – {th.Impact} – {th.Metric} "
                f"(threshold {float(th.Threshold_dB):g} dB"
                f"{f', {weighting} weighting' if weighting else ''})")

    def section(title: str, rows: list[tuple[str, str]]) -> list[str]:
        width = max(len(k) for k, _ in rows) + 2
        out = [title]
        for key, value in rows:
            wrapped = textwrap.wrap(value, 78 - 2 - width) or [""]
            out.append(f"  {key.ljust(width)}{wrapped[0]}")
            out.extend(f"  {' ' * width}{line}" for line in wrapped[1:])
        return out + [""]

    def values_used(column: str, block: str) -> list[tuple[str, str]]:
        keys = dict.fromkeys(
            str(int(v)) if column == "IsWeighted" else str(v) for v in df_th[column]
        )
        return [(k, info[block].get(k, "")) for k in keys]

    lines = [
        f"NOISE IMPACT ZONES – {(scenario['name'] or 'Custom point').upper()}",
        "",
        *textwrap.wrap(
            f"Each shape in this {format_name} is the area around the pile where "
            "pile-driving noise reaches or exceeds the threshold for one "
            "hearing group, impact type and noise metric.", 78),
        "",
    ]
    # noise_level_params already hold the levels after mitigation.
    peak_note = sel_note = ""
    if mitigation:
        peak_note = (f" (after mitigation; "
                     f"{noise_level_params.SPL_peak + mitigation['il_peak_db']:g} without)")
        sel_note = (f" (after mitigation; "
                    f"{noise_level_params.SEL_single_strike + mitigation['il_sel_db']:g} without)")

    def formula_rows(name: str, formula: dict | None) -> list[tuple[str, str]]:
        if not formula:
            return []
        return [(name, f"{formula['label']}: {formula['a']:g} + "
                       f"{formula['b_e']:g}·log({formula['energy_kj']:g} kJ) + "
                       f"{formula['c_d']:g}·log({formula['diameter_m']:g} m) = "
                       f"{formula['level_db']:g} dB")]

    lines += section("SCENARIO", [
        ("Pile location", f"{abs(lat):.4f}° {'N' if lat >= 0 else 'S'}, "
                          f"{abs(lon):.4f}° {'E' if lon >= 0 else 'W'}"),
        ("Source depth", f"{scenario['src_depth']:g} m"),
        ("Sound frequency", f"{scenario['src_freq']:g} Hz"),
        ("Ocean conditions date", scenario["date"].isoformat()),
        ("Water depths assessed", f"{shallow:g} to {deep:g} m below the surface"),
        ("Noise mitigation",
         f"{mitigation['label']}, lowering SPL peak by {mitigation['il_peak_db']:g} dB "
         f"and SEL by {mitigation['il_sel_db']:g} dB" if mitigation else "None"),
        ("SPL peak", f"{noise_level_params.SPL_peak:g} dB re 1 µPa{peak_note}"),
        *formula_rows("SPL peak from", peak_formula),
        ("SEL, single strike",
         f"{noise_level_params.SEL_single_strike:g} dB re 1 µPa²·s{sel_note}"),
        *formula_rows("SEL, single strike from", sel_formula),
        ("Strikes per pile", f"{noise_level_params.n_strikes_per_pile:g}"),
        ("Number of piles", f"{noise_level_params.n_piles:g}"),
        ("SEL, all strikes", f"{noise_level_params.SEL_cum:.1f} dB re 1 µPa²·s"),
    ])
    lines.append(f"ZONES IN THIS FILE ({len(zone_data)})")
    for zone, th in zip(zone_data, df_th.itertuples()):
        dist_km = zone["Distance"] / 1000
        lines.append(f"  {label(th)}")
        lines.append(f"      {float(zone['Area']) / 1e6:.2f} km², zone edge "
                     f"{dist_km.min():.2f}–{dist_km.max():.2f} km from the pile")
    lines.append("")
    if len(df_th_not_exceeded):
        lines.append("THRESHOLDS NOT EXCEEDED (no zone, so not in this file)")
        lines += [f"  {label(th)}" for th in df_th_not_exceeded.itertuples()]
        lines.append("")
    lines += section("COLUMNS", [(c, _EXPORT_COLUMN_DESCRIPTIONS.get(c, "")) for c in columns])
    lines += section("HEARING GROUPS", values_used("HearingGroup", "HearingGroup"))
    lines += section("IMPACT TYPES", values_used("Impact", "Impact"))
    lines += section("METRICS", values_used("Metric", "Metric"))
    lines += section("WEIGHTING", values_used("IsWeighted", "IsWeighted"))
    return "\n".join(lines).rstrip() + "\n"
