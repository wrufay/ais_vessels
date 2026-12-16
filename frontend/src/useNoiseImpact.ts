// All state and server calls for the noise-impact feature (Impacts panel).
// The UI is in components/noise-impact/; Map.tsx draws the zones on the map.
//
// Flow: pick a scenario (site or point, date, depth, frequency) -> the status
// of its sound model run is checked (/api/noise-impact/model-run) -> Run starts
// the model run if needed, waits for it, then calls /api/noise-impact/compute
// -> zones come back and are shown. Download sends the last Run's exact
// request to /api/noise-impact/export.
//
// The types below mirror the backend's answers (main.py, analysis/*.py).
import { useEffect, useState } from "react";
import { trackUsage } from "./usage";
import { useStateRef } from "./useStateRef";

// A ready-made site: fills in the Scenario tab's location, date, source
// depth and frequency (analysis/sound_model.py's preset sites, edited on the
// Admin page).
export interface NoiseImpactSite {
  lat: number;
  lon: number;
  src_depth: number;
  src_freq: number;
  date: string; // YYYY-MM-DD, the day of the site's own model run
}

// The Scenario tab's sites and limits (analysis/sound_model.py's
// list_scenario_options). Ranges are [low, high]; dates are YYYY-MM-DD.
export interface NoiseImpactScenarioOptions {
  sites: Record<string, NoiseImpactSite>;
  date_range: [string, string];
  default_date: string;
  freq_range_hz: [number, number];
  src_depth_range_m: [number, number];
}

// Where and when the pile is driven -- what a sound model run is for.
// name: a ready-made site's name, or null for any other point.
export interface NoiseImpactScenario {
  name: string | null;
  lat: number;
  lon: number;
  date: string;
  src_depth: number;
  src_freq: number;
}

// Where a scenario's sound model run stands (analysis/sound_model.py's
// run_status): "ready" = done, so zones can be worked out right away;
// "none" = never run.
export interface NoiseImpactModelRun {
  state: "ready" | "running" | "queued" | "failed" | "none";
  step: string | null;
  ahead: number | null;
  error: string | null;
  runner_ok: boolean;
}

// A finished sound model run's settings (analysis/sound_model.py's
// list_finished_runs): picking one gives back exactly that run.
export interface NoiseImpactFinishedRun {
  lat: number;
  lon: number;
  date: string;
  src_depth: number;
  src_freq: number;
}

// Latitude or longitude as the app shows it: always 4 decimals (~10 m,
// e.g. 44.7200), with a minus sign for south/west. Only for showing: the
// value itself is kept exact, so a ready-made site still finds its run.
export const formatLatLon = (v: number) => v.toFixed(4);

// Site dropdown value for a point that isn't a ready-made site.
export const CUSTOM_SITE = "Custom point";

// One row of the workbook's Thresholds sheet that the package can run
// (see analysis/noise_impact.py's _list_thresholds).
export interface NoiseImpactThreshold {
  hearing_group: string;
  impact: string;
  metric: string;
  reference: string;
}

// A pile-driving noise mitigation system and its published noise
// reduction ranges in dB, [low, high] -- analysis/noise_impact.py's
// MITIGATION_SYSTEMS.
export interface NoiseImpactMitigationSystem {
  key: string;
  label: string;
  il_peak_db: [number, number];
  il_sel_db: [number, number];
  // Works less well in strong currents (bubble curtains).
  current_sensitive: boolean;
}

// An empirical formula for a pile's source level (peak SPL or SEL / strike)
// from hammer energy and pile diameter -- analysis/noise_impact.py's
// PEAK_SPL_FORMULAS and SEL_STRIKE_FORMULAS. The ranges, [low, high], are
// what the formula was fitted on.
export interface NoiseImpactSourceFormula {
  key: string;
  label: string;
  a: number;
  b_e: number;
  c_d: number;
  diameter_m: [number, number];
  energy_kj: [number, number];
}

// How the Source tab gets a source level: typed in, or worked out with a
// NoiseImpactSourceFormula.
export type SourceLevelMode = "value" | "formula";

// Hearing groups, impacts, metrics, thresholds etc. offered in the Species and
// Source tabs (/api/noise-impact/options).
export interface NoiseImpactOptions {
  hearing_groups: string[];
  impact_types: string[];
  metrics: string[];
  thresholds: NoiseImpactThreshold[];
  mitigation_systems: NoiseImpactMitigationSystem[];
  peak_spl_formulas: NoiseImpactSourceFormula[];
  sel_strike_formulas: NoiseImpactSourceFormula[];
  custom_weightings: NoiseImpactCustomWeighting[];
}

// Hover-tooltip text, keyed by the same strings as NoiseImpactOptions --
// sourced from the thresholds workbook's own Info sheet (see
// analysis/noise_impact.py's list_parameter_info), not duplicated here.
export interface NoiseImpactInfo {
  hearing_groups: Record<string, string>;
  impact_types: Record<string, string>;
}

// A zone's size and outline.
export interface NoiseImpactZoneShape {
  area_km2: number;
  // Mean/std of the zone boundary's raw per-azimuth distances, in km --
  // same "Radius = mean ± std" convention ns_pile_driving_noise_mapping's
  // own reference plots use (not an equivalent-circle-from-area estimate).
  radius_km: number;
  radius_std_km: number;
  geometry: object | null; // GeoJSON Polygon, or null if the threshold was never exceeded
}

// One zone of a result: one hearing group x impact x metric.
export interface NoiseImpactZone extends NoiseImpactZoneShape {
  hearing_group: string;
  impact: string;
  metric: string;
  threshold_db: number;
  // Custom thresholds only (impact "Custom", hearing_group = the user's
  // name): picks its colour (see zoneColor). The backend numbers the
  // distinct names in order; handleRun swaps that for the name's own
  // color_index. null for workbook thresholds.
  custom_index: number | null;
  // The same zone with no mitigation, when the run had a mitigation
  // system (the shape fields above are then the mitigated zone). null
  // when no system was picked.
  without: NoiseImpactZoneShape | null;
}

// A hearing group a custom threshold can be weighted by, and the dB its
// curve takes off the noise at the picked frequency (null until known).
export interface NoiseImpactCustomWeighting {
  hearing_group: string;
  reduction_db: number | null;
}

// A user-entered threshold (Species tab), sent with the run and compared
// with noise weighted by that hearing group's curve, or unweighted noise
// when null -- see analysis/noise_impact.py's _run_custom.
export interface NoiseImpactCustomThreshold {
  name: string;
  metric: string;
  threshold_db: number;
  weighting: string | null;
  // Which custom colour this name uses (see zoneColor), given when the
  // name is first added and kept until it is removed, so removing another
  // name doesn't change it. Thresholds with the same name share it. Sent
  // with the run but not used by the backend.
  color_index: number;
}

// What a run's mitigation was (null for none) -- the system's label and
// the dB taken off peak SPL and SEL / strike.
export interface NoiseImpactMitigation {
  system: string;
  label: string;
  il_peak_db: number;
  il_sel_db: number;
}

// The answer of /api/noise-impact/compute.
export interface NoiseImpactResult {
  source: { lon: number; lat: number };
  // The scenario the zones are for (date as YYYY-MM-DD).
  scenario: NoiseImpactScenario;
  mitigation: NoiseImpactMitigation | null;
  zones: NoiseImpactZone[];
}

// The dB a mitigation system takes off peak SPL and SEL at a slider
// level (0 = low end of both ranges, 1 = high end), rounded to 0.5 dB.
export function mitigationReductions(
  system: NoiseImpactMitigationSystem,
  level: number
): { il_peak_db: number; il_sel_db: number } {
  const at = ([lo, hi]: [number, number]) => Math.round((lo + (hi - lo) * level) * 2) / 2;
  return { il_peak_db: at(system.il_peak_db), il_sel_db: at(system.il_sel_db) };
}

// A source level (dB @ 1 m) from a formula, rounded to 0.1 dB like the
// backend's _validate_source_formula; null until energy and diameter are
// both above 0.
export function levelFromFormula(
  formula: NoiseImpactSourceFormula,
  energyKj: number,
  diameterM: number
): number | null {
  if (!(energyKj > 0 && diameterM > 0)) return null;
  const db = formula.a + formula.b_e * Math.log10(energyKj) + formula.c_d * Math.log10(diameterM);
  return Math.round(db * 10) / 10;
}

// Download formats -- keys of analysis/noise_impact.py's EXPORT_FORMATS
// (zipped zones), plus its PICTURE_FORMAT "png" (a map picture).
export const EXPORT_FORMATS = [
  { value: "shp", label: "Shapefile (.shp)" },
  { value: "gpkg", label: "GeoPackage (.gpkg)" },
  { value: "png", label: "Map picture (.png)" },
] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number]["value"];

// Unique key of a zone, "hearing group|impact|metric".
export function zoneKey(z: { hearing_group: string; impact: string; metric: string }): string {
  return `${z.hearing_group}|${z.impact}|${z.metric}`;
}

// A threshold-grid cell: one hearing group + one impact type.
export function pairKey(hearingGroup: string, impact: string): string {
  return `${hearingGroup}|${impact}`;
}

// Metrics the workbook defines a threshold for, for one grid cell.
export function pairMetrics(
  thresholds: NoiseImpactThreshold[],
  hearingGroup: string,
  impact: string
): string[] {
  return thresholds
    .filter((t) => t.hearing_group === hearingGroup && t.impact === impact)
    .map((t) => t.metric);
}

// A picked cell only runs if it has a threshold for a ticked metric -- a
// cell that doesn't stays picked (so re-ticking the metric brings it
// back) but is left out of the run.
export function runnablePairs(
  thresholds: NoiseImpactThreshold[],
  pairs: string[],
  metrics: string[]
): string[] {
  const runnable = new Set(
    thresholds
      .filter((t) => metrics.includes(t.metric))
      .map((t) => pairKey(t.hearing_group, t.impact))
  );
  return pairs.filter((p) => runnable.has(p));
}

// Owns state for the noise-impact feature: the "Impacts" side panel, its
// parameter panel (Scenario/Source/Species tabs), and the run. A run first
// makes sure the scenario (location, date, source depth, frequency) has a
// finished sound model run -- starting one and waiting for it if not (see
// analysis/sound_model.py) -- then gets the zones from
// POST /api/noise-impact/compute. The location can be picked on the map
// (pickingPoint, read by Map.tsx's click handler).
// Negative metres below the surface (0 at the surface) -- matches the
// underlying model's own depth coordinate convention, see main.py's
// NoiseImpactRequest.depth_range. Exported for the panel's depth Reset.
export const DEFAULT_DEPTH_MIN = -40;
export const DEFAULT_DEPTH_MAX = -0.01;
// Mitigation slider starts in the middle of the system's ranges.
const DEFAULT_MITIGATION_LEVEL = 0.5;
// How often a model run's progress is checked, and how often its time
// shown in the Run area goes up.
const MODEL_RUN_POLL_MS = 3000;
const MODEL_RUN_CLOCK_MS = 1000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// "m:ss" for a run's elapsed time (also the Admin page's Preset sites).
export function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// The Scenario tab's own checks (the backend checks the same limits again,
// and the model checks the point itself): a message per bad field, so
// the panel can mark each one.
export function scenarioProblems(
  scenario: NoiseImpactScenario,
  limits: NoiseImpactScenarioOptions | null
): { location?: string; date?: string; depth?: string; freq?: string } {
  const out: { location?: string; date?: string; depth?: string; freq?: string } = {};
  const { lat, lon } = scenario;
  if (!(Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180))
    out.location = "Enter a valid latitude and longitude.";
  if (!limits) return out;
  const [d0, d1] = limits.date_range;
  if (!(scenario.date >= d0 && scenario.date <= d1)) out.date = "Pick a day in January 2022.";
  const [z0, z1] = limits.src_depth_range_m;
  if (!(Number.isInteger(scenario.src_depth) && scenario.src_depth >= z0 && scenario.src_depth <= z1))
    out.depth = `Depth: whole number, ${z0}–${z1} m.`;
  const [f0, f1] = limits.freq_range_hz;
  if (!(Number.isInteger(scenario.src_freq) && scenario.src_freq >= f0 && scenario.src_freq <= f1))
    out.freq = `Frequency: whole number, ${f0}–${f1} Hz.`;
  return out;
}

// Query string for GET /api/noise-impact/model-run.
function scenarioQuery(s: NoiseImpactScenario): string {
  return new URLSearchParams({
    lat: String(s.lat), lon: String(s.lon), date: s.date,
    src_depth: String(s.src_depth), src_freq: String(s.src_freq),
  }).toString();
}

// What the Run area says while a model run goes on.
export const STEP_LABELS: Record<string, string> = {
  checks: "checking the point",
  seafloor: "seafloor step",
  ocean: "ocean step",
  csnap: "sound step",
};
function modelRunProgress(run: NoiseImpactModelRun, elapsedMs: number): string {
  const time = formatElapsed(elapsedMs);
  // ahead 0: queued, but the runner takes it within a few seconds.
  if (run.state === "queued" && run.ahead)
    return `Model run waiting for ${run.ahead} other run${run.ahead === 1 ? "" : "s"} · ${time}`;
  return `Model run: ${STEP_LABELS[run.step ?? ""] ?? "starting"} · ${time}`;
}

// The hook Map.tsx calls once; returns every value and handler the panels need.
export function useNoiseImpact(apiBase: string) {
  const [showImpactsPanel, setShowImpactsPanel] = useState(false);
  const [showParamsPanel, setShowParamsPanel] = useState(false);

  // Params tracks Impacts open/closed exactly -- opening Impacts opens
  // Params too (so there's always something to configure/run right away
  // instead of an extra click), and it closes right back down whenever
  // Impacts does, so it never lingers open on its own once its parent
  // panel is gone.
  useEffect(() => {
    setShowParamsPanel(showImpactsPanel);
  }, [showImpactsPanel]);

  // A direct show/hide switch for the noise-impact map visuals (zones,
  // source star, WEA outline -- see the layer built in Map.tsx), fully
  // independent of which side panel happens to be open. Simpler than an
  // earlier "isolated mode" version of this that tied visibility to
  // showImpactsPanel and tried to keep other map layers hidden while it
  // was active -- that whole mechanic's gone now; other features (vessel/
  // mooring/region layers, panel switching) just always work normally.
  const [showNoiseImpact, setShowNoiseImpact] = useState(true);

  const [scenarioOptions, setScenarioOptions] = useState<NoiseImpactScenarioOptions | null>(null);
  const sites = scenarioOptions?.sites ?? {};
  const [options, setOptions] = useState<NoiseImpactOptions>({
    hearing_groups: [],
    impact_types: [],
    metrics: [],
    thresholds: [],
    mitigation_systems: [],
    peak_spl_formulas: [],
    sel_strike_formulas: [],
    custom_weightings: [],
  });
  const [info, setInfo] = useState<NoiseImpactInfo>({
    hearing_groups: {},
    impact_types: {},
  });

  // The Site dropdown: a ready-made site's name, or CUSTOM_SITE. Picking a
  // site fills in its location, depth and frequency; typing or picking
  // another location switches it to CUSTOM_SITE.
  const [site, setSiteValue] = useState("");
  // 0 until the sites load (not NaN: NumberField compares values with
  // !==, and NaN never equals itself). Nothing is checked or fetched
  // before then (see scenarioKey).
  const [srcLat, setSrcLatValue] = useState(0);
  const [srcLon, setSrcLonValue] = useState(0);
  const [noiseDate, setNoiseDate] = useState("");
  const [srcDepth, setSrcDepth] = useState(0);
  const [srcFreq, setSrcFreq] = useState(0);
  // "Pick on map" is on: the next map click sets the location (Map.tsx
  // reads the ref in its click handler).
  const [pickingPoint, setPickingPoint, pickingPointRef] = useStateRef(false);
  // The model run for the current inputs (null while unknown or invalid).
  const [modelRun, setModelRun] = useState<NoiseImpactModelRun | null>(null);
  // "Show finished runs on map" (Scenario tab): the runs behind the dots.
  const [showFinishedRuns, setShowFinishedRuns] = useState(false);
  const [finishedRuns, setFinishedRuns] = useState<NoiseImpactFinishedRun[]>([]);
  // Water depth (m) at the location from the sound model's seafloor file:
  // 0 or less over land, null outside the model's data, undefined while
  // loading (or if the lookup fails).
  const [seafloorM, setSeafloorM] = useState<number | null | undefined>(undefined);
  // dB each hearing group's weighting takes off at the picked frequency.
  const [weightingDb, setWeightingDb] = useState<Record<string, number>>({});
  // While Run waits for a model run: what to show in the Run area.
  const [runProgress, setRunProgress] = useState<string | null>(null);
  // Picked threshold-grid cells, as pairKey strings.
  const [pairs, setPairs] = useState<string[]>([]);
  const [metrics, setMetrics] = useState<string[]>([]);
  const [customThresholds, setCustomThresholds] = useState<NoiseImpactCustomThreshold[]>([]);
  const DEFAULT_SPL_PEAK = 220;
  const DEFAULT_SEL_SINGLE_STRIKE = 200;
  const DEFAULT_N_STRIKES_PER_PILE = 5000;
  // Starting values for both "Calculate" sections.
  const DEFAULT_HAMMER_ENERGY_KJ = 2000;
  const DEFAULT_PILE_DIAMETER_M = 2;
  // Backend defaults (main.py's NoiseImpactRequest) -- now sent explicitly
  // instead of relying on the backend filling them in, so they're
  // adjustable like every other pile-driving param.
  const DEFAULT_N_PILES = 1;
  const DEFAULT_ASSESSMENT_PERIOD_HOURS = 24;
  const [depthMin, setDepthMin] = useState(DEFAULT_DEPTH_MIN);
  const [depthMax, setDepthMax] = useState(DEFAULT_DEPTH_MAX);
  const [splPeak, setSplPeak] = useState(DEFAULT_SPL_PEAK);
  // "Calculate" mode: the picked formula's key ("" until the options
  // load, then the first one), hammer energy and pile diameter. Peak SPL
  // and SEL / strike each keep their own.
  const [peakSplMode, setPeakSplMode] = useState<SourceLevelMode>("value");
  const [peakSplReference, setPeakSplReference] = useState("");
  const [peakEnergyKj, setPeakEnergyKj] = useState(DEFAULT_HAMMER_ENERGY_KJ);
  const [peakDiameterM, setPeakDiameterM] = useState(DEFAULT_PILE_DIAMETER_M);
  const [selSingleStrike, setSelSingleStrike] = useState(DEFAULT_SEL_SINGLE_STRIKE);
  const [selMode, setSelMode] = useState<SourceLevelMode>("value");
  const [selReference, setSelReference] = useState("");
  const [selEnergyKj, setSelEnergyKj] = useState(DEFAULT_HAMMER_ENERGY_KJ);
  const [selDiameterM, setSelDiameterM] = useState(DEFAULT_PILE_DIAMETER_M);
  // Keeps the two "Calculate" sections' reference, energy and diameter the
  // same: see the change* functions below.
  const [syncCalculation, setSyncCalculation] = useState(true);
  const [nStrikesPerPile, setNStrikesPerPile] = useState(DEFAULT_N_STRIKES_PER_PILE);
  const [nPiles, setNPiles] = useState(DEFAULT_N_PILES);
  const [assessmentPeriodHours, setAssessmentPeriodHours] = useState(DEFAULT_ASSESSMENT_PERIOD_HOURS);
  // Picked mitigation system's key ("" = none) and the slider's level,
  // 0-1 (see mitigationReductions).
  const [mitigationSystem, setMitigationSystem] = useState("");
  const [mitigationLevel, setMitigationLevel] = useState(DEFAULT_MITIGATION_LEVEL);

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<NoiseImpactResult | null>(null);
  // The site name `result` was computed for ("" for a custom point) --
  // NOT `site`, which changes the moment the user picks another one. The
  // map/legend read this, so switching sites changes nothing on screen
  // until the next Run.
  const resultSite = result?.scenario.name ?? "";
  const [visibleZoneKeys, setVisibleZoneKeys] = useState<Set<string>>(new Set());
  // Zones whose "without mitigation" outline is shown too (zoneKey) --
  // none by default, each turned on from its results row.
  const [visibleWithoutKeys, setVisibleWithoutKeys] = useState<Set<string>>(new Set());
  // Picked hearing-group/impact-type/metric combos with no matching row
  // in Noise_Impact_Thresholds.xlsx at all -- see the diff in handleRun.
  const [undefinedCombos, setUndefinedCombos] = useState<string[]>([]);
  // The exact request body `result` came from -- like resultSite, so the
  // zones download matches what's on the map even if the inputs were
  // edited after Run.
  const [lastRunRequest, setLastRunRequest] = useState<object | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  // The source levels the model gets (before any mitigation): the typed
  // value, or the picked formula's result (null while energy/diameter are
  // unset).
  const peakSplFormula = options.peak_spl_formulas.find((f) => f.key === peakSplReference);
  const peakSplUsed =
    peakSplMode === "value"
      ? splPeak
      : peakSplFormula
        ? levelFromFormula(peakSplFormula, peakEnergyKj, peakDiameterM)
        : null;
  const selFormula = options.sel_strike_formulas.find((f) => f.key === selReference);
  const selUsed =
    selMode === "value"
      ? selSingleStrike
      : selFormula
        ? levelFromFormula(selFormula, selEnergyKj, selDiameterM)
        : null;

  // Populate the Scenario/Species cards from the backend so this never
  // hardcodes a site list or threshold-category list that could drift from
  // analysis/noise_impact.py's SITES dict or the thresholds workbook.
  useEffect(() => {
    fetch(`${apiBase}/api/noise-impact/sites`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: NoiseImpactScenarioOptions | null) => {
        if (!data) return;
        setScenarioOptions(data);
        // the default date first: the first site then sets its own
        setNoiseDate(data.default_date);
        const first = Object.keys(data.sites)[0];
        if (first) applySite(first, data.sites);
      })
      .catch(() => {});
    fetch(`${apiBase}/api/noise-impact/options`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: NoiseImpactOptions | null) => {
        if (!data) return;
        // Only populate the option lists (for the checkboxes to render) --
        // leave pairs at its empty-array initial
        // state so nothing is pre-checked; the user picks. Metrics is the
        // one exception: both start selected (see handleRun, which only
        // shows the larger-zone metric per hearing group by default) so
        // the common case needs no setup at all.
        setOptions(data);
        setMetrics((prev) => (prev.length > 0 ? prev : data.metrics));
        setPeakSplReference((prev) => prev || data.peak_spl_formulas[0]?.key || "");
        setSelReference((prev) => prev || data.sel_strike_formulas[0]?.key || "");
      })
      .catch(() => {});
    fetch(`${apiBase}/api/noise-impact/info`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: NoiseImpactInfo | null) => {
        if (data) setInfo(data);
      })
      .catch(() => {});
  }, [apiBase]);

  // The scenario as the inputs stand. name only when the location is
  // still exactly the picked site's.
  const preset = sites[site];
  const scenario: NoiseImpactScenario = {
    name: preset && preset.lat === srcLat && preset.lon === srcLon ? site : null,
    lat: srcLat,
    lon: srcLon,
    date: noiseDate,
    src_depth: srcDepth,
    src_freq: srcFreq,
  };
  const scenarioInvalid =
    !scenarioOptions || Object.keys(scenarioProblems(scenario, scenarioOptions)).length > 0;
  const scenarioKey = scenarioInvalid ? "" : scenarioQuery(scenario);

  function applySite(name: string, from: Record<string, NoiseImpactSite> = sites) {
    setSiteValue(name);
    const s = from[name];
    if (!s) return;
    setSrcLatValue(s.lat);
    setSrcLonValue(s.lon);
    setSrcDepth(s.src_depth);
    setSrcFreq(s.src_freq);
    if (s.date) setNoiseDate(s.date);
  }
  function setSrcLat(v: number) {
    setSrcLatValue(v);
    setSiteValue(CUSTOM_SITE);
  }
  function setSrcLon(v: number) {
    setSrcLonValue(v);
    setSiteValue(CUSTOM_SITE);
  }
  // A map click while picking: 4 decimals (~10 m) is plenty for a pile.
  function pickPoint(lat: number, lon: number) {
    setSrcLatValue(Math.round(lat * 1e4) / 1e4);
    setSrcLonValue(Math.round(lon * 1e4) / 1e4);
    setSiteValue(CUSTOM_SITE);
    setPickingPoint(false);
  }

  // A finished run's settings, from a click on its dot: the ready-made
  // site's name when it's that site's point (the run's point is rounded to
  // 5 decimals, as the backend does), else a custom point.
  function applyFinishedRun(run: NoiseImpactFinishedRun) {
    const name = Object.keys(sites).find(
      (n) => Math.round(sites[n].lat * 1e5) / 1e5 === run.lat && Math.round(sites[n].lon * 1e5) / 1e5 === run.lon
    );
    setSiteValue(name ?? CUSTOM_SITE);
    setSrcLatValue(name ? sites[name].lat : run.lat);
    setSrcLonValue(name ? sites[name].lon : run.lon);
    setNoiseDate(run.date);
    setSrcDepth(run.src_depth);
    setSrcFreq(run.src_freq);
    setPickingPoint(false);
  }

  // The finished runs, while they're shown; again when a run finishes.
  const modelRunReady = modelRun?.state === "ready";
  useEffect(() => {
    if (!showFinishedRuns) return;
    let stop = false;
    fetch(`${apiBase}/api/noise-impact/finished-runs`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: NoiseImpactFinishedRun[] | null) => {
        if (!stop && data) setFinishedRuns(data);
      })
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, [apiBase, showFinishedRuns, modelRunReady]);

  // Status of the model run for the current inputs, checked shortly after
  // they stop changing, and every few seconds while one runs or waits.
  useEffect(() => {
    setModelRun(null);
    if (!scenarioKey) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      fetch(`${apiBase}/api/noise-impact/model-run?${scenarioKey}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data: NoiseImpactModelRun | null) => {
          if (stop) return;
          setModelRun(data);
          if (data && (data.state === "running" || data.state === "queued"))
            timer = setTimeout(check, MODEL_RUN_POLL_MS);
        })
        .catch(() => {});
    };
    timer = setTimeout(check, 400);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [apiBase, scenarioKey]);

  // Water depth at the location as the model sees it, for the Scenario
  // tab's hint and its "below the seafloor" warning.
  useEffect(() => {
    setSeafloorM(undefined);
    if (!scenarioOptions) return;
    let stop = false;
    const timer = setTimeout(() => {
      fetch(`${apiBase}/api/noise-impact/seafloor?lat=${srcLat}&lon=${srcLon}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { depth_m: number | null } | null) => {
          if (!stop && data) setSeafloorM(data.depth_m);
        })
        .catch(() => {});
    }, 300);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [apiBase, srcLat, srcLon, scenarioOptions]);

  // Weighting reductions at the picked frequency (Species tab).
  useEffect(() => {
    setWeightingDb({});
    if (!(srcFreq > 0)) return;
    let stop = false;
    const timer = setTimeout(() => {
      fetch(`${apiBase}/api/noise-impact/weightings?freq=${srcFreq}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data: Record<string, number> | null) => {
          if (!stop && data) setWeightingDb(data);
        })
        .catch(() => {});
    }, 300);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [apiBase, srcFreq]);
  const customWeightings: NoiseImpactCustomWeighting[] = options.custom_weightings.map((w) => ({
    hearing_group: w.hearing_group,
    reduction_db: weightingDb[w.hearing_group] ?? null,
  }));

  // Makes sure the scenario has a finished model run: starts one if
  // needed and waits for it, showing its progress. Throws with the run's
  // message if it fails.
  async function ensureModelRun(s: NoiseImpactScenario) {
    const query = scenarioQuery(s);
    let run: NoiseImpactModelRun | null = await fetch(`${apiBase}/api/noise-impact/model-run?${query}`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    if (run?.state === "ready") return;
    const started = Date.now();
    setRunProgress("Starting model run…");
    try {
      const res = await fetch(`${apiBase}/api/noise-impact/model-run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(s),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.detail || `Model run request failed (${res.status})`);
      }
      run = await res.json();
      let checked = Date.now();
      while (run && (run.state === "queued" || run.state === "running")) {
        setRunProgress(modelRunProgress(run, Date.now() - started));
        setModelRun(run);
        await sleep(MODEL_RUN_CLOCK_MS);
        if (Date.now() - checked < MODEL_RUN_POLL_MS) continue;
        checked = Date.now();
        const r = await fetch(`${apiBase}/api/noise-impact/model-run?${query}`);
        if (r.ok) run = await r.json();
      }
      if (run) setModelRun(run);
      if (run?.state !== "ready") throw new Error(`Model run failed: ${run?.error ?? "unknown error"}`);
    } finally {
      setRunProgress(null);
    }
  }

  // With sync on, a change in either "Calculate" section is copied to the
  // other. The exception is a peak SPL reference with no SEL formula
  // (Reinhall & Dahl): while peak SPL is on one, the references don't sync
  // either way (numbers still do).
  function hasSelFormula(reference: string) {
    return options.sel_strike_formulas.some((f) => f.key === reference);
  }
  function changePeakReference(v: string) {
    setPeakSplReference(v);
    if (syncCalculation && hasSelFormula(v)) setSelReference(v);
  }
  function changeSelReference(v: string) {
    setSelReference(v);
    if (syncCalculation && hasSelFormula(peakSplReference)) setPeakSplReference(v);
  }
  function changePeakEnergy(v: number) {
    setPeakEnergyKj(v);
    if (syncCalculation) setSelEnergyKj(v);
  }
  function changeSelEnergy(v: number) {
    setSelEnergyKj(v);
    if (syncCalculation) setPeakEnergyKj(v);
  }
  function changePeakDiameter(v: number) {
    setPeakDiameterM(v);
    if (syncCalculation) setSelDiameterM(v);
  }
  function changeSelDiameter(v: number) {
    setSelDiameterM(v);
    if (syncCalculation) setPeakDiameterM(v);
  }
  // Turning sync on makes SEL take peak SPL's values; peak SPL doesn't change.
  function toggleSyncCalculation() {
    if (!syncCalculation) {
      setSelEnergyKj(peakEnergyKj);
      setSelDiameterM(peakDiameterM);
      if (hasSelFormula(peakSplReference)) setSelReference(peakSplReference);
    }
    setSyncCalculation(!syncCalculation);
  }

  function toggleMetric(value: string) {
    setMetrics((prev) => (prev.includes(value) ? prev.filter((v) => v !== value) : [...prev, value]));
  }
  function toggleInSet(setter: (f: (prev: Set<string>) => Set<string>) => void, key: string) {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }
  function toggleZoneVisibility(key: string) {
    toggleInSet(setVisibleZoneKeys, key);
  }
  function toggleWithoutVisibility(key: string) {
    toggleInSet(setVisibleWithoutKeys, key);
  }

  // Puts every input field back to its just-loaded state -- site back to
  // the sites list's first entry (same fallback the initial /sites fetch
  // above uses), everything else back to its blank/default value -- and
  // clears whatever Run already produced (zones/source/WEA on the map, the
  // results list, legend, and any error), so Reset is a full "start over".
  function resetParams() {
    setResult(null);
    setVisibleZoneKeys(new Set());
    setVisibleWithoutKeys(new Set());
    setUndefinedCombos([]);
    setError(null);
    setLastRunRequest(null);
    setExportError(null);
    setNoiseDate(scenarioOptions?.default_date ?? "");
    applySite(Object.keys(sites)[0] ?? "");
    setPickingPoint(false);
    setPairs([]);
    setMetrics(options.metrics);
    setCustomThresholds([]);
    setDepthMin(DEFAULT_DEPTH_MIN);
    setDepthMax(DEFAULT_DEPTH_MAX);
    setSplPeak(DEFAULT_SPL_PEAK);
    setPeakSplMode("value");
    setPeakSplReference(options.peak_spl_formulas[0]?.key ?? "");
    setPeakEnergyKj(DEFAULT_HAMMER_ENERGY_KJ);
    setPeakDiameterM(DEFAULT_PILE_DIAMETER_M);
    setSelSingleStrike(DEFAULT_SEL_SINGLE_STRIKE);
    setSelMode("value");
    setSelReference(options.sel_strike_formulas[0]?.key ?? "");
    setSelEnergyKj(DEFAULT_HAMMER_ENERGY_KJ);
    setSelDiameterM(DEFAULT_PILE_DIAMETER_M);
    setSyncCalculation(true);
    setNStrikesPerPile(DEFAULT_N_STRIKES_PER_PILE);
    setNPiles(DEFAULT_N_PILES);
    setAssessmentPeriodHours(DEFAULT_ASSESSMENT_PERIOD_HOURS);
    setMitigationSystem("");
    setMitigationLevel(DEFAULT_MITIGATION_LEVEL);
  }

  async function handleRun() {
    const runPairs = runnablePairs(options.thresholds, pairs, metrics).map(
      (p) => p.split("|") as [string, string]
    );
    // Custom thresholds carry their own metric, so they run even with no
    // grid pick or no metric ticked.
    const ready =
      !scenarioInvalid &&
      (runPairs.length > 0 || customThresholds.length > 0) &&
      peakSplUsed !== null &&
      peakSplUsed > 0 &&
      selUsed !== null &&
      selUsed > 0 &&
      nStrikesPerPile > 0 &&
      nPiles > 0 &&
      assessmentPeriodHours > 0;
    if (!ready || running) return;
    trackUsage("impact_run");
    setRunning(true);
    setError(null);
    setExportError(null);
    // The package takes hearing-group and impact-type lists and runs every
    // combination of them; `pairs` tells the backend which of those
    // combinations were actually picked (see main.py's NoiseImpactRequest).
    // An empty pairs list (only custom thresholds) skips the workbook run.
    const mitigation = options.mitigation_systems.find((m) => m.key === mitigationSystem);
    const request = {
      scenario,
      hearing_groups: [...new Set(runPairs.map(([hg]) => hg))],
      impact_types: [...new Set(runPairs.map(([, it]) => it))],
      pairs: runPairs,
      metrics,
      depth_range: [depthMin, depthMax],
      // With a formula the backend works the level out again itself (and
      // writes the formula into the download's README).
      spl_peak: peakSplUsed,
      sel_single_strike: selUsed,
      n_strikes_per_pile: nStrikesPerPile,
      n_piles: nPiles,
      assessment_period_hours: assessmentPeriodHours,
      custom_thresholds: customThresholds,
      mitigation: mitigation
        ? { system: mitigation.key, ...mitigationReductions(mitigation, mitigationLevel) }
        : null,
      peak_spl_formula:
        peakSplMode === "formula"
          ? { reference: peakSplReference, energy_kj: peakEnergyKj, diameter_m: peakDiameterM }
          : null,
      sel_strike_formula:
        selMode === "formula"
          ? { reference: selReference, energy_kj: selEnergyKj, diameter_m: selDiameterM }
          : null,
    };
    try {
      await ensureModelRun(scenario);
      const res = await fetch(`${apiBase}/api/noise-impact/compute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.detail || `Request failed (${res.status})`);
      }
      const data: NoiseImpactResult = await res.json();
      const colorByName = new Map(customThresholds.map((t) => [t.name, t.color_index]));
      data.zones.forEach((z) => {
        if (z.custom_index !== null) z.custom_index = colorByName.get(z.hearing_group) ?? z.custom_index;
      });
      setResult(data);
      setLastRunRequest(request);

      // Default visibility: when a hearing-group/impact-type pair has a
      // zone under more than one metric (the common case, since Metrics
      // defaults to both selected -- see the options-fetch effect above),
      // only the larger of the two starts visible, matching the "just
      // show me the worst case" behavior described in the Metrics
      // advanced-parameters note. Every zone still exists in the results
      // list either way -- this only picks what's pre-toggled on; the
      // smaller one is one click away.
      const byGroup = new Map<string, typeof data.zones>();
      data.zones.forEach((z) => {
        const groupKey = `${z.hearing_group}|${z.impact}`;
        const group = byGroup.get(groupKey);
        if (group) group.push(z);
        else byGroup.set(groupKey, [z]);
      });
      const defaultVisible = new Set<string>();
      byGroup.forEach((zonesForGroup) => {
        const largest = zonesForGroup.reduce((a, b) => (b.area_km2 > a.area_km2 ? b : a));
        defaultVisible.add(zoneKey(largest));
      });
      setVisibleZoneKeys(defaultVisible);
      setVisibleWithoutKeys(new Set());

      // A picked hearing-group/impact-type/metric combo with no matching
      // row in Noise_Impact_Thresholds.xlsx never appears in data.zones
      // at all -- distinct from a zone that DID compute but found zero
      // exceedance (that's a normal, expected result, shown inline in the
      // panel instead). Combos the workbook leaves out on purpose (e.g.
      // fish TTS has no SPL_peak) are already shown in the threshold
      // grid, so only flag ones the loaded threshold list said exist but
      // didn't come back -- e.g. the workbook changed since the page
      // loaded. Surfaced as an inline panel note (see ImpactsPanel)
      // rather than a blocking alert() -- worth flagging (silently
      // dropping it would be misleading), but not worth interrupting the
      // flow for.
      const expected = new Set(options.thresholds.map((t) => zoneKey(t)));
      const returned = new Set(data.zones.map(zoneKey));
      const missing: string[] = [];
      for (const [hg, it] of runPairs) {
        for (const m of metrics) {
          const key = zoneKey({ hearing_group: hg, impact: it, metric: m });
          if (expected.has(key) && !returned.has(key)) missing.push(`${hg} – ${it} – ${m}`);
        }
      }
      setUndefinedCombos(missing);

      // Params panel stays open (not auto-closed) -- surface results in
      // the Impacts panel underneath while leaving inputs visible/editable
      // for another run, rather than forcing a re-open to tweak anything.
      setShowImpactsPanel(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to compute noise impact.");
    } finally {
      setRunning(false);
    }
  }

  // Downloads the last Run's exceeded zones as a zip (the file in the
  // chosen format + a README), built server-side by
  // ns_pile_driving_noise_mapping's export_hazard_zones, or as a map
  // picture (.png) drawn by its create_impact_figure, with any "without
  // mitigation" shapes shown on the map (see analysis/noise_impact.py's
  // export_impact).
  async function handleExport(format: ExportFormat) {
    if (!lastRunRequest || exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      const res = await fetch(`${apiBase}/api/noise-impact/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...lastRunRequest,
          format,
          // the map picture also draws the "without mitigation" shapes
          // shown on the map (the zip downloads ignore this)
          show_without:
            result?.zones
              .filter((z) => visibleWithoutKeys.has(zoneKey(z)))
              .map((z) => [z.hearing_group, z.impact, z.metric]) ?? [],
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.detail || `Download failed (${res.status})`);
      }
      const filename =
        res.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1] ??
        "noise-impact.zip";
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setExportError(e instanceof Error ? e.message : "Failed to download zones.");
    } finally {
      setExporting(false);
    }
  }

  return {
    showImpactsPanel, setShowImpactsPanel,
    showParamsPanel, setShowParamsPanel,
    showNoiseImpact, setShowNoiseImpact,
    sites, scenarioOptions, options, info,
    site, setSite: applySite,
    srcLat, setSrcLat, srcLon, setSrcLon,
    noiseDate, setNoiseDate,
    srcDepth, setSrcDepth, srcFreq, setSrcFreq,
    scenario, scenarioInvalid,
    pickingPoint, setPickingPoint, pickingPointRef, pickPoint,
    showFinishedRuns, setShowFinishedRuns, finishedRuns, applyFinishedRun,
    modelRun, seafloorM, customWeightings, runProgress,
    pairs, setPairs,
    metrics, toggleMetric,
    customThresholds, setCustomThresholds,
    depthMin, setDepthMin,
    depthMax, setDepthMax,
    splPeak, setSplPeak,
    peakSplMode, setPeakSplMode,
    peakSplReference, setPeakSplReference: changePeakReference,
    peakEnergyKj, setPeakEnergyKj: changePeakEnergy,
    peakDiameterM, setPeakDiameterM: changePeakDiameter,
    peakSplUsed,
    selSingleStrike, setSelSingleStrike,
    selMode, setSelMode,
    selReference, setSelReference: changeSelReference,
    selEnergyKj, setSelEnergyKj: changeSelEnergy,
    selDiameterM, setSelDiameterM: changeSelDiameter,
    selUsed,
    syncCalculation, toggleSyncCalculation,
    nStrikesPerPile, setNStrikesPerPile,
    nPiles, setNPiles,
    assessmentPeriodHours, setAssessmentPeriodHours,
    mitigationSystem, setMitigationSystem,
    mitigationLevel, setMitigationLevel,
    running, error, result, resultSite,
    resetParams,
    visibleZoneKeys, toggleZoneVisibility,
    visibleWithoutKeys, toggleWithoutVisibility,
    undefinedCombos,
    handleRun,
    exporting, exportError, handleExport,
  };
}
