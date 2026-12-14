import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import Map from "ol/Map";
import View from "ol/View";
import TileLayer from "ol/layer/Tile";
import ImageLayer from "ol/layer/Image";
import ImageStatic from "ol/source/ImageStatic";
import TileWMS from "ol/source/TileWMS";
import TileGrid from "ol/tilegrid/TileGrid";
import { get as getProjection } from "ol/proj";
import { getTopLeft, getWidth } from "ol/extent";
import { fromLonLat, toLonLat } from "ol/proj";
import Feature from "ol/Feature";
import Point from "ol/geom/Point";
import LineString from "ol/geom/LineString";
import OLPolygon from "ol/geom/Polygon";
import VectorLayer from "ol/layer/Vector";
import WebGLVectorLayer from "ol/layer/WebGLVector";
import VectorSource from "ol/source/Vector";
import { Style, Stroke, Fill, Icon, Circle as CircleStyle, Text } from "ol/style";
import Draw from "ol/interaction/Draw";
import { ScaleLine } from "ol/control";
import GeoJSON from "ol/format/GeoJSON";
import shp from "shpjs";
import "ol/ol.css";
import "./map.css";
import { type PresetRegion, CHA_REGIONS, WEA_REGIONS } from "./data/regions";
import { type Mooring, AMAR_MOORINGS } from "./data/moorings";
import {
  classifyType,
  formatTime,
  formatTimeRange,
  REGION_WEBGL_STYLE,
  REGION_WEBGL_VARIABLES,
  ROUTE_WEBGL_STYLE,
  ROUTE_WEBGL_VARIABLES,
  TYPE_NUM,
  makeMooringCanvas,
  chaFillStyle,
  chaOutlineStyle,
  downloadPlot,
  setSelectedChaName,
  getSelectedChaName,
  setClickedChaNames,
  regionColor,
} from "./utils/mapStyles";
import SidePanel, { PANEL_DEFAULT_WIDTH } from "./components/SidePanel";
import IconBar from "./components/IconBar";
import HeatMapLegend from "./components/HeatMapLegend";
import CursorCoordinates from "./components/CursorCoordinates";
import ClosePanelBtn from "./components/ClosePanelBtn";
import MapPopup from "./components/MapPopup";
import ZonePopup from "./components/noise-impact/ZonePopup";
import FinishedRunsPopup from "./components/noise-impact/FinishedRunsPopup";
import PopupRow from "./components/PopupRow";
import UploadModal from "./components/UploadModal";
import ResultsModal from "./components/ResultsModal";
import VesselTypeFilterModal from "./components/VesselTypeFilterModal";
import MooringPanel from "./components/MooringPanel";
import RegionsPanel from "./components/RegionsPanel";
import LayersPanel from "./components/LayersPanel";
import TracksPanel from "./components/TracksPanel";
import ImpactsPanel from "./components/noise-impact/ImpactsPanel";
import FeedbackPanel from "./components/FeedbackPanel";
import NoiseImpactParamsPanel from "./components/noise-impact/NoiseImpactParamsPanel";
import { useNoiseImpact, zoneKey } from "./useNoiseImpact";
import type { NoiseImpactFinishedRun } from "./useNoiseImpact";
import { zoneColor, zoneShortLabel, IMPACT_DASH, WEA_EDGE_COLOR } from "./utils/noiseImpactStyles";
import { useTheme } from "./useTheme";
import { useDragResize } from "./useDragResize";
import { useStateRef } from "./useStateRef";
import { useNoiseLayer, NOISE_EXTENT } from "./useNoiseLayer";
import { useBathymetry } from "./useBathymetry";
import { useCursorDepth } from "./useCursorDepth";
import { useMeasureTool } from "./useMeasureTool";
import { useBasemap, BASEMAPS, basemapPreload, basemapSource, oceanFillLayer } from "./useBasemap";
import { useTour } from "./useTour";
import { useNewFeedback } from "./useNewFeedback";
import { trackUsage } from "./usage";
import Tour from "./tour/Tour";

// The map page. ShipMap below owns almost all app state and the OpenLayers map;
// the panels in components/ are mostly "controlled": they get values and
// handlers as props from here (see DEVELOPMENT.md).
//
// Rough layout of ShipMap, top to bottom:
// - state and refs (vessels, selected track, regions, panels, popups, ...)
// - effects that load data (vessel list, CCG status, moorings) and keep
//   map layers in step with state
// - the one big map-setup effect (empty deps, runs once): makes every layer,
//   the click / hover handlers and the popups. Code inside it reads state
//   through refs (useStateRef), since it never re-runs.
// - handlers: uploads, regions, routes and trips, drawing, Analyse,
//   All traffic, Heat map
// - the JSX: icon bar, side panels, popups, modals, tour
//
// Backend address: VITE_API_URL, empty in production (nginx sends /api to the
// backend), set to the backend's address when running the Vite dev server.
const API = import.meta.env.VITE_API_URL ?? "";


// One row of /api/vessels: a ship (by MMSI) with pings in the chosen dates.
export interface Vessel {
  mmsi: number;
  vessel_name: string | null;
  ship_type: string | number | null;
  source: string;
  point_count: number;
}

interface RoutePoint {
  time: number;
  latitude: number;
  longitude: number;
  sog: number | null;
  cog: number | null;
  source: string;
}

// One trip = the pings between two gaps of over an hour (times in epoch seconds).
// in_harbour = the ship never really moved (sat at its berth with AIS on).
export interface Trip {
  start: number;
  end: number;
  pings: number;
  in_harbour: boolean;
}

interface RouteData {
  points: RoutePoint[];
  total?: number;
  sampled?: boolean;
  trips?: Trip[];
  // The track line: one list of [lon, lat] per stretch between gaps.
  path?: number[][][];
  // Straight lines across no-signal gaps inside a trip (drawn dashed), with
  // the gap's times (epoch seconds) and length for the hover popup.
  gap_lines?: { start: number; end: number; km: number; line: number[][] }[];
}

interface RegionPosition {
  mmsi: number;
  lat: number;
  lon: number;
  sog: number | null;
  ship_type: number | null;
}

// The answer of /api/analysis/region (Analyse), shown in ResultsModal.
export interface RegionStats {
  total_positions: number;
  unique_vessels: number;
  days: { date: string; vessel_counts: Record<string, number> }[];
  plots: {
    vessel_types?: string;
    speed_overall?: string;
    vessel_density?: string;
    vessel_density_error?: string;
  };
}

// "just now", "5 min ago", "3 h ago", "2 d ago"
export function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const minutes = Math.round(diffMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} d ago`;
}

// Ships with fewer pings than this in the chosen dates are left out of the list.
const MIN_LIST_PINGS = 3;

// Distance in pixels from point p to the segment a-b.
function pixelDistanceToSegment(p: number[], a: number[], b: number[]): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

function ShipMap() {
  const mapRef = useRef<HTMLDivElement>(null);
  const mapObj = useRef<Map | null>(null);
  const scaleLineRef = useRef<ScaleLine | null>(null);
  const sourceRef = useRef(new VectorSource());
  const drawSourceRef = useRef(new VectorSource());
  const chaSourceRef = useRef(new VectorSource());
  const mooringSourceRef = useRef(new VectorSource());
  const highlightedMooringRef = useRef<string | null>(null);
  const drawRef = useRef<Draw | null>(null);
  const routeLayerRef = useRef<WebGLVectorLayer<VectorSource> | null>(null);
  const mooringLayerRef = useRef<VectorLayer | null>(null);
  const chaLayerRef = useRef<VectorLayer | null>(null);
  const regionTrackSourceRef = useRef(new VectorSource());
  const regionTrackLayerRef = useRef<WebGLVectorLayer<VectorSource> | null>(null);
  const heatMapLayerRef = useRef<ImageLayer<ImageStatic> | null>(null);
  const noiseImpactSourceRef = useRef(new VectorSource());
  const noiseImpactLayerRef = useRef<VectorLayer | null>(null);
  // The Scenario tab's chosen pile location, shown while the parameter
  // panel is open (a ring, so the result's source star can sit inside it).
  const scenarioPointSourceRef = useRef(new VectorSource());
  // "Show finished runs on map": one dot per point with finished model
  // runs (feature property finishedRuns = that point's runs).
  const finishedRunsSourceRef = useRef(new VectorSource());
  const finishedRunsLayerRef = useRef<VectorLayer | null>(null);
  interface Popup {
    x: number;
    y: number;
    time: number;
    lat: number;
    lon: number;
    sog: number | null;
    cog: number | null;
    source: string;
    isStart: boolean;
    isEnd: boolean;
  }

  const [vessels, setVessels] = useState<Vessel[]>([]);
  const [selected, setSelected] = useState<Vessel | null>(null);
  const [search, setSearch] = useState("");
  const [start, setStart] = useState("2026-09-01");
  const [end, setEnd] = useState("2026-09-30");
  // Picking a start date that's on or after the current end date would
  // leave an invalid/empty range -- bump end to the day after instead of
  // just letting that happen. Left alone (not reset) if the existing end
  // is still after the new start, so shrinking the range from the front
  // doesn't blow away an intentionally longer one. UTC date math (not
  // setDate/getDate) since these are plain YYYY-MM-DD strings and this
  // app runs in a negative-UTC-offset timezone -- local-time day math on
  // a UTC-midnight Date would silently roll the day back by one.
  function handleStartChange(newStart: string) {
    setStart(newStart);
    setEnd((prevEnd) => {
      if (prevEnd > newStart) return prevEnd;
      const d = new Date(newStart);
      d.setUTCDate(d.getUTCDate() + 1);
      return d.toISOString().slice(0, 10);
    });
  }
  const [pointCount, setPointCount] = useState<number | null>(null);
  const [pointTotal, setPointTotal] = useState<number | null>(null);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [selectedTrip, setSelectedTrip] = useState<number | null>(null);
  const monthRouteRef = useRef<RouteData | null>(null);
  const routeRequestRef = useRef(0);
  // Whether the shown track has dashed "no signal" parts (shows the note
  // under the trip list), and the one under the cursor (hover popup).
  const [hasNoSignal, setHasNoSignal] = useState(false);
  const [noSignalHover, setNoSignalHover] = useState<{
    x: number;
    y: number;
    start: number;
    end: number;
    km: number;
  } | null>(null);
  // Unselecting the ship drops its trips and any route answer still on the way.
  useEffect(() => {
    if (selected) return;
    routeRequestRef.current++;
    monthRouteRef.current = null;
    setTrips([]);
    setSelectedTrip(null);
    setHasNoSignal(false);
  }, [selected]);
  const [popup, setPopup] = useState<Popup | null>(null);
  const [mooringPopup, setMooringPopup] = useState<{
    x: number;
    y: number;
    mooring: Mooring;
  } | null>(null);
  // The clicked noise-impact zone(s) (zoneKey) and where the click was.
  const [zonePopup, setZonePopup] = useState<{
    x: number;
    y: number;
    lon: number;
    lat: number;
    keys: string[];
  } | null>(null);
  // The clicked finished-runs dot's runs and where the click was.
  const [finishedRunsPopup, setFinishedRunsPopup] = useState<{
    x: number;
    y: number;
    runs: NoiseImpactFinishedRun[];
  } | null>(null);
  const [regionStats, setRegionStats] = useState<RegionStats | null>(null);
  const [regionLoading, setRegionLoading] = useState(false);
  const [regionTime, setRegionTime] = useState<number | null>(null);
  const [regionName, setRegionName, regionNameRef] = useStateRef<string | null>(null);
  const [drawnPolygon, setDrawnPolygon] = useState<object | null>(null);
  const [drawing, setDrawing] = useState(false);
  const {
    measureSourceRef,
    measuring, setMeasuring, measuringRef,
    handleMeasureClick,
    handleMeasurePointerMove,
  } = useMeasureTool();
  const {
    bathyLayerRef,
    showBathymetry, setShowBathymetry,
    bathyOpacity, setBathyOpacity,
    bathyLoading, setBathyLoading,
  } = useBathymetry();
  const [userSelectedRegions, setUserSelectedRegions] = useState<
    { name: string; geojson: object; type: string }[]
  >([]);
  const [showResults, setShowResults] = useState(false);
  const [closingResults, setClosingResults] = useState(false);
  function closeResults() {
    setClosingResults(true);
    setTimeout(() => {
      setShowResults(false);
      setClosingResults(false);
    }, 180);
  }
  const [cursorCoord, setCursorCoord] = useState<{
    lat: number;
    lon: number;
  } | null>(null);
  // Name(s) of the noise-impact zone under the cursor, shown above the
  // lat/lon readout (see zoneLabelsAt).
  const [hoverZoneLabels, setHoverZoneLabels] = useState<string[]>([]);
  const { depth: cursorDepth, cursorMoved: cursorDepthMoved } = useCursorDepth();
  const [showVesselPanel, setShowVesselPanel] = useState(false);
  const [showRegionPanel, setShowRegionPanel] = useState(false);
  const [showMooringPanel, setShowMooringPanel] = useState(false);
  const [showLayerPanel, setShowLayerPanel] = useState(false);
  const [showFeedbackPanel, setShowFeedbackPanel] = useState(false);
  const hasNewFeedback = useNewFeedback(API, showFeedbackPanel);
  const [showUploadModal, setShowUploadModal] = useState(false);
  const {
    showImpactsPanel, setShowImpactsPanel,
    showParamsPanel, setShowParamsPanel,
    showNoiseImpact, setShowNoiseImpact,
    sites: noiseImpactSites, scenarioOptions: noiseImpactScenarioOptions,
    options: noiseImpactOptions, info: noiseImpactInfo,
    site: noiseImpactSite, setSite: setNoiseImpactSite,
    setSrcLat: setNoiseImpactSrcLat, setSrcLon: setNoiseImpactSrcLon,
    setNoiseDate: setNoiseImpactDate,
    setSrcDepth: setNoiseImpactSrcDepth, setSrcFreq: setNoiseImpactSrcFreq,
    scenario: noiseImpactScenario, scenarioInvalid: noiseImpactScenarioInvalid,
    pickingPoint: noiseImpactPickingPoint, setPickingPoint: setNoiseImpactPickingPoint,
    pickingPointRef: noiseImpactPickingPointRef, pickPoint: pickNoiseImpactPoint,
    showFinishedRuns: showNoiseImpactFinishedRuns, setShowFinishedRuns: setShowNoiseImpactFinishedRuns,
    finishedRuns: noiseImpactFinishedRuns, applyFinishedRun: applyNoiseImpactFinishedRun,
    modelRun: noiseImpactModelRun, seafloorM: noiseImpactSeafloorM,
    customWeightings: noiseImpactCustomWeightings, runProgress: noiseImpactRunProgress,
    pairs: noiseImpactPairs, setPairs: setNoiseImpactPairs,
    customThresholds: noiseImpactCustomThresholds, setCustomThresholds: setNoiseImpactCustomThresholds,
    metrics: noiseImpactMetrics, toggleMetric: toggleNoiseImpactMetric,
    depthMin: noiseImpactDepthMin, setDepthMin: setNoiseImpactDepthMin,
    depthMax: noiseImpactDepthMax, setDepthMax: setNoiseImpactDepthMax,
    splPeak: noiseImpactSplPeak, setSplPeak: setNoiseImpactSplPeak,
    peakSplMode: noiseImpactPeakSplMode, setPeakSplMode: setNoiseImpactPeakSplMode,
    peakSplReference: noiseImpactPeakSplReference, setPeakSplReference: setNoiseImpactPeakSplReference,
    peakEnergyKj: noiseImpactPeakEnergyKj, setPeakEnergyKj: setNoiseImpactPeakEnergyKj,
    peakDiameterM: noiseImpactPeakDiameterM, setPeakDiameterM: setNoiseImpactPeakDiameterM,
    peakSplUsed: noiseImpactPeakSplUsed,
    selSingleStrike: noiseImpactSelSingleStrike, setSelSingleStrike: setNoiseImpactSelSingleStrike,
    selMode: noiseImpactSelMode, setSelMode: setNoiseImpactSelMode,
    selReference: noiseImpactSelReference, setSelReference: setNoiseImpactSelReference,
    selEnergyKj: noiseImpactSelEnergyKj, setSelEnergyKj: setNoiseImpactSelEnergyKj,
    selDiameterM: noiseImpactSelDiameterM, setSelDiameterM: setNoiseImpactSelDiameterM,
    selUsed: noiseImpactSelUsed,
    syncCalculation: noiseImpactSyncCalculation, toggleSyncCalculation: toggleNoiseImpactSyncCalculation,
    nStrikesPerPile: noiseImpactNStrikesPerPile, setNStrikesPerPile: setNoiseImpactNStrikesPerPile,
    nPiles: noiseImpactNPiles,
    assessmentPeriodHours: noiseImpactAssessmentPeriodHours,
    mitigationSystem: noiseImpactMitigationSystem, setMitigationSystem: setNoiseImpactMitigationSystem,
    mitigationLevel: noiseImpactMitigationLevel, setMitigationLevel: setNoiseImpactMitigationLevel,
    running: noiseImpactRunning, error: noiseImpactError, result: noiseImpactResult,
    resultSite: noiseImpactResultSite,
    visibleZoneKeys: noiseImpactVisibleZoneKeys, toggleZoneVisibility: toggleNoiseImpactZoneVisibility,
    visibleWithoutKeys: noiseImpactVisibleWithoutKeys, toggleWithoutVisibility: toggleNoiseImpactWithoutVisibility,
    undefinedCombos: noiseImpactUndefinedCombos,
    handleRun: handleRunNoiseImpact,
    resetParams: resetNoiseImpactParams,
    exporting: noiseImpactExporting, exportError: noiseImpactExportError, handleExport: handleExportNoiseImpact,
  } = useNoiseImpact(API);
  const [lastOpenedPanel, setLastOpenedPanel] = useState<
    "vessel" | "region" | "layer" | "mooring" | "impacts" | "feedback"
  >("vessel");
  const [clickedRegionNames, setClickedRegionNames] = useState<Set<string>>(
    new Set()
  );
  // Mirrors clickedRegionNames into mapStyles.ts's module-level state and
  // triggers a redraw -- kept as one reactive effect (rather than calling
  // setClickedChaNames()/chaSourceRef.current.changed() at each call site
  // that updates clickedRegionNames) so those side effects can't end up
  // running inside a setState updater, which React may invoke more than once.
  useEffect(() => {
    setClickedChaNames(clickedRegionNames);
    chaSourceRef.current.changed();
  }, [clickedRegionNames]);
  const [uploadedRegions, setUploadedRegions] = useState<PresetRegion[]>([]);
  const [uploadedMoorings, setUploadedMoorings] = useState<Mooring[]>([]);
  const {
    noiseLayerRef,
    setNoiseLayerReady,
    showNoise, setShowNoise,
    noiseOpacity, setNoiseOpacity,
    noiseLoading, setNoiseLoading,
    noiseVariable, setNoiseVariable,
    noiseDate, setNoiseDate,
    noiseFreq, setNoiseFreq,
    noiseDepth, setNoiseDepth,
    noiseRange,
    noiseVminOverride, setNoiseVminOverride,
    noiseVmaxOverride, setNoiseVmaxOverride,
    noiseAvailable,
    noiseDates,
  } = useNoiseLayer(API);
  const {
    basemapLayerRef,
    oceanFillLayerRef,
    basemap, setBasemap,
    basemapOpen, setBasemapOpen,
  } = useBasemap();
  const { isDark, toggleTheme } = useTheme();
  useEffect(() => {
    setBasemap(isDark ? "esri-imagery" : "esri-ocean");
  }, [isDark]);
  // The noise-impact source-marker style below lives inside the map-init
  // effect, which only runs once (see its `[]` deps) -- reading `isDark`
  // directly there would freeze it at whatever theme was active on
  // mount. Mirrored into a ref instead, same pattern as
  // mooringOpacityRef/highlightedMooringRef nearby, so the style callback
  // reads the current value without needing the whole map rebuilt on
  // every theme toggle.
  const isDarkRef = useRef(isDark);
  useEffect(() => {
    isDarkRef.current = isDark;
    noiseImpactLayerRef.current?.changed();
  }, [isDark]);
  const [serverError, setServerError] = useState<string | null>(null);
  const [ccgLastPositionAt, setCcgLastPositionAt] = useState<string | null>(null);
  const [viewVesselsMode, setViewVesselsMode] = useState(false);
  // Colour scale ends of the heat map on the map; null while none is shown
  const [heatMapScale, setHeatMapScale] = useState<{ vmin: number; vmax: number } | null>(null);
  // Stays hidden for later heat maps too, until the page is reloaded
  const [heatMapLegendHidden, setHeatMapLegendHidden] = useState(false);
  const [regionDisplayMode, setRegionDisplayMode] = useStateRef<
    "grey" | "type" | "speed" | "vessel"
  >("grey", (mode) => {
    const modeNum = mode === "type" ? 1 : mode === "speed" ? 2 : mode === "vessel" ? 3 : 0;
    regionTrackLayerRef.current?.updateStyleVariables({ mode: modeNum });
  });
  const defaultFilters = { type: new Set<string>(), source: "all", dfo: "all" };
  const [filters, setFilters] = useState<{
    type: Set<string>;
    source: string;
    dfo: string;
  }>(defaultFilters);
  const [draftFilters, setDraftFilters] = useState<{
    type: Set<string>;
    source: string;
    dfo: string;
  }>(defaultFilters);
  const [showTypeFilter, setShowTypeFilter] = useState(false);
  const [mooringSize, setMooringSize, mooringSizeRef] = useStateRef(10, () => mooringSourceRef.current.changed());
  const [vesselSize, setVesselSize] = useStateRef(3, (v) => routeLayerRef.current?.updateStyleVariables({ dotSize: v }));
  const [regionDotSize, setRegionDotSize] = useState(4);
  const [mooringOpacity, setMooringOpacity, mooringOpacityRef] = useStateRef(1, () => mooringSourceRef.current.changed());
  const [vesselOpacity, setVesselOpacity] = useStateRef(1, (v) => routeLayerRef.current?.updateStyleVariables({ dotOpacity: v }));
  const [regionDotOpacity, setRegionDotOpacity] = useState(0.6);
  const [mooringOpen, setMooringOpen] = useState(false);
  const [vesselOpen, setVesselOpen] = useState(false);
  const [regionDotOpen, setRegionDotOpen] = useState(false);
  // Noise-impact source-star sizing -- same size/opacity + ref pattern as
  // mooring/vessel above, since this also has to be read from inside the
  // map-init effect's style callback (OL-invoked, not React-rendered).
  // 20px is the star's original fixed size, kept as the default so
  // nothing changes until the user actually touches the slider.
  const [starSize, setStarSize, starSizeRef] = useStateRef(20, () => noiseImpactLayerRef.current?.changed());
  const [starOpacity, setStarOpacity, starOpacityRef] = useStateRef(1, () => noiseImpactLayerRef.current?.changed());
  const [starSizeOpen, setStarSizeOpen] = useState(false);
  const [vesselListOpen, setVesselListOpen] = useState(true);
  // ~6 ships. The box shrinks to fit when the panel runs out of room (e.g.
  // while a ship's trip list is open), so a drag starts from the height
  // actually shown, not the stored one.
  const [vesselListHeight, setVesselListHeight] = useState(400);
  const vesselListElRef = useRef<HTMLDivElement>(null);
  const onVesselListResizeMouseDown = useDragResize({
    axis: "y",
    min: 40,
    max: Infinity,
    getStart: () => vesselListElRef.current?.offsetHeight ?? vesselListHeight,
    onChange: setVesselListHeight,
  });

  const [regionListHeight, setRegionListHeight] = useState<number | null>(null);
  const regionListElRef = useRef<HTMLDivElement>(null);
  const onRegionListResizeMouseDown = useDragResize({
    axis: "y",
    min: 40,
    max: Infinity,
    getStart: () => regionListHeight ?? regionListElRef.current?.offsetHeight ?? 320,
    onChange: setRegionListHeight,
  });

  const [mooringListHeight, setMooringListHeight] = useState<number | null>(null);
  const mooringListElRef = useRef<HTMLDivElement>(null);
  const onMooringListResizeMouseDown = useDragResize({
    axis: "y",
    min: 40,
    max: Infinity,
    getStart: () => mooringListHeight ?? mooringListElRef.current?.offsetHeight ?? 384,
    onChange: setMooringListHeight,
  });
  const [panelWidth, setPanelWidth] = useState(PANEL_DEFAULT_WIDTH);
  // Own width, separate from panelWidth's shared right-side group, since
  // the params panel is on the left and can be open at the same time as
  // one of those (e.g. Impacts).
  const [paramsPanelWidth, setParamsPanelWidth] = useState(PANEL_DEFAULT_WIDTH);
  // Measured (not hardcoded) so the params panel starts past IconBar's own
  // width instead of covering it -- IconBar sizes itself to its content
  // (buttons/legend text), so there's no fixed width to offset by.
  const iconBarRef = useRef<HTMLDivElement | null>(null);
  const [iconBarWidth, setIconBarWidth] = useState(0);
  useEffect(() => {
    const el = iconBarRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setIconBarWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const { tourActive, setTourActive, registerTarget, getTourTarget, tourSteps } = useTour({
    mooringListElRef,
    regionListElRef,
    openVesselPanel: () => {
      setShowFeedbackPanel(false);
      setShowRegionPanel(false);
      setShowMooringPanel(false);
      setShowLayerPanel(false);
      setShowVesselPanel(true);
      setVesselListOpen(true);
    },
    openMooringPanel: () => {
      setShowFeedbackPanel(false);
      setShowVesselPanel(false);
      setShowRegionPanel(false);
      setShowLayerPanel(false);
      setShowMooringPanel(true);
    },
    openRegionPanel: () => {
      setShowFeedbackPanel(false);
      setShowVesselPanel(false);
      setShowMooringPanel(false);
      setShowLayerPanel(false);
      setShowRegionPanel(true);
    },
    openMapPanel: () => {
      setShowFeedbackPanel(false);
      setShowVesselPanel(false);
      setShowRegionPanel(false);
      setShowMooringPanel(false);
      setShowLayerPanel(true);
    },
  });
  useEffect(() => {
    if (showVesselPanel) setLastOpenedPanel("vessel");
    else if (showRegionPanel) setLastOpenedPanel("region");
    else if (showLayerPanel) setLastOpenedPanel("layer");
    else if (showMooringPanel) setLastOpenedPanel("mooring");
    else if (showImpactsPanel) setLastOpenedPanel("impacts");
    else if (showFeedbackPanel) setLastOpenedPanel("feedback");
  }, [showVesselPanel, showRegionPanel, showLayerPanel, showMooringPanel, showImpactsPanel, showFeedbackPanel]);
  const anyPanelOpen =
    showVesselPanel || showRegionPanel || showLayerPanel || showMooringPanel || showImpactsPanel || showFeedbackPanel;
  function closeActivePanel() {
    setShowVesselPanel(false);
    setShowRegionPanel(false);
    setShowLayerPanel(false);
    setShowMooringPanel(false);
    setShowImpactsPanel(false);
    setShowFeedbackPanel(false);
  }
  function openLastPanel() {
    if (lastOpenedPanel === "vessel") setShowVesselPanel(true);
    else if (lastOpenedPanel === "region") setShowRegionPanel(true);
    else if (lastOpenedPanel === "layer") setShowLayerPanel(true);
    else if (lastOpenedPanel === "mooring") setShowMooringPanel(true);
    else if (lastOpenedPanel === "impacts") setShowImpactsPanel(true);
    else if (lastOpenedPanel === "feedback") setShowFeedbackPanel(true);
  }
  useEffect(() => {
    regionTrackLayerRef.current?.updateStyleVariables({ dotSize: regionDotSize });
  }, [regionDotSize]);
  useEffect(() => {
    regionTrackLayerRef.current?.updateStyleVariables({ dotOpacity: regionDotOpacity });
  }, [regionDotOpacity]);

  useEffect(() => {
    const fmt = new GeoJSON();
    chaSourceRef.current.clear();
    const allRegions = [
      ...CHA_REGIONS.map((r) => ({ ...r, regionType: "CHA" })),
      ...WEA_REGIONS.map((r) => ({ ...r, regionType: "WEA" })),
      ...uploadedRegions.map((r) => ({ ...r, regionType: "Uploaded" })),
      ...userSelectedRegions.map((r) => ({ ...r, regionType: "Drawn" })),
    ];
    allRegions.forEach((r) => {
      const geom = fmt.readGeometry(r.geojson, {
        dataProjection: "EPSG:4326",
        featureProjection: "EPSG:3857",
      }) as OLPolygon;
      const f = new Feature({
        geometry: geom,
        name: r.name,
        chaRegion: r,
        regionType: r.regionType,
      });
      chaSourceRef.current.addFeature(f);
    });
  }, [uploadedRegions, userSelectedRegions]);

  // Rebuild noise-impact zone polygons whenever a run completes or the
  // panel's per-zone visibility toggles change, then pan/zoom to whatever
  // ends up visible -- both precomputed sites (French Bank, Sydney Bight)
  // sit outside the app's usual default view, so without this the zones
  // render correctly but off-screen. Deliberately ONE effect (not split
  // into "rebuild features" + "fit view" effects with different
  // dependency arrays) -- setResult/setVisibleZoneKeys in handleRun are
  // two separate state updates, and splitting this let the fit-view half
  // read the source's extent before the rebuild half had actually
  // populated it, so it fell back to "zoom to the source point" and never
  // got a re-trigger once the real zones landed a render later.
  useEffect(() => {
    const fmt = new GeoJSON();
    noiseImpactSourceRef.current.clear();
    setHoverZoneLabels([]);
    setZonePopup(null);
    if (!noiseImpactResult) return;
    // Smaller zones draw on top of bigger ones (see the layer's style
    // callback), so every zone keeps a visible, clickable part: rank 1 is
    // the biggest. Equal sizes keep the results order (sort is stable).
    const sizeRank: Record<string, number> = {};
    [...noiseImpactResult.zones]
      .sort((a, b) => b.area_km2 - a.area_km2)
      .forEach((z, i) => { sizeRank[zoneKey(z)] = i + 1; });
    const readPolygon = (geometry: object) =>
      fmt.readGeometry(geometry, {
        dataProjection: "EPSG:4326",
        featureProjection: "EPSG:3857",
      }) as OLPolygon;
    noiseImpactResult.zones.forEach((z) => {
      const key = zoneKey(z);
      const props = {
        hearingGroup: z.hearing_group,
        impact: z.impact,
        metric: z.metric,
        customIndex: z.custom_index,
        thresholdDb: z.threshold_db,
        sizeRank: sizeRank[key],
      };
      // The zone itself, and/or its "without mitigation" shape, each
      // toggled on its own.
      const zoneGeom =
        z.geometry && noiseImpactVisibleZoneKeys.has(key) ? readPolygon(z.geometry) : null;
      if (zoneGeom) {
        noiseImpactSourceRef.current.addFeature(new Feature({ geometry: zoneGeom, ...props, isWithout: false }));
      }
      if (z.without?.geometry && noiseImpactVisibleWithoutKeys.has(key)) {
        const withoutGeom = readPolygon(z.without.geometry);
        // While the zone is shown, the "without" fill is only the ring
        // between the two outlines (the zone cut out as a hole), so the
        // zone's own fill isn't darkened by a second layer under it. The
        // zone always lies inside its "without" shape (less noise in
        // every direction). The outline still uses the full shape.
        const fillGeometry = zoneGeom
          ? new OLPolygon([
              withoutGeom.getLinearRing(0)!.getCoordinates(),
              zoneGeom.getLinearRing(0)!.getCoordinates(),
            ])
          : withoutGeom;
        noiseImpactSourceRef.current.addFeature(
          new Feature({ geometry: withoutGeom, ...props, isWithout: true, fillGeometry })
        );
      }
    });

    if (!mapObj.current) return;
    const view = mapObj.current.getView();
    const extent = noiseImpactSourceRef.current.getExtent();
    const hasVisibleZones =
      noiseImpactSourceRef.current.getFeatures().length > 0 && !!extent && extent.every(Number.isFinite);
    // Nothing to show (every visible threshold came back not-exceeded, or
    // everything's toggled off) -- leave the view exactly where the user
    // already has it instead of jumping to the source point for an empty
    // result.
    if (hasVisibleZones && extent) {
      view.fit(extent, { padding: [80, 80, 80, 80], maxZoom: 11, duration: 500 });
    }

    // Source marker -- always shown once a result exists (matches the
    // legend, which shows it regardless of zone visibility too), added
    // after the fit-view decision above so it never counts as "a zone to
    // fit to" and doesn't trigger an auto-zoom on an otherwise-empty result.
    noiseImpactSourceRef.current.addFeature(
      new Feature({
        geometry: new Point(fromLonLat([noiseImpactResult.source.lon, noiseImpactResult.source.lat])),
        isSource: true,
      })
    );

    // The WEA outline for context -- deliberately its own feature in this
    // source (not a chaSourceRef feature), so it's a completely separate
    // thing from the real, clickable WEA in the Regions feature: no
    // click handling, no shared selection state, so selecting/deselecting
    // a region on the map can never make this disappear or interfere with
    // it. Styled distinctly (see the layer's style callback) and drawn
    // beneath the zone polygons.
    const weaRegion = WEA_REGIONS.find((r) => r.name === noiseImpactResultSite);
    if (weaRegion) {
      const weaGeom = fmt.readGeometry(weaRegion.geojson, {
        dataProjection: "EPSG:4326",
        featureProjection: "EPSG:3857",
      }) as OLPolygon;
      noiseImpactSourceRef.current.addFeature(
        new Feature({ geometry: weaGeom, isWeaOutline: true })
      );
    }
  }, [noiseImpactResult, noiseImpactVisibleZoneKeys, noiseImpactVisibleWithoutKeys, noiseImpactResultSite]);

  // The chosen pile location, while the parameter panel is open.
  useEffect(() => {
    const src = scenarioPointSourceRef.current;
    src.clear();
    if (!showParamsPanel || noiseImpactScenarioInvalid) return;
    src.addFeature(
      new Feature({ geometry: new Point(fromLonLat([noiseImpactScenario.lon, noiseImpactScenario.lat])) })
    );
  }, [showParamsPanel, noiseImpactScenarioInvalid, noiseImpactScenario.lat, noiseImpactScenario.lon]);

  // Finished model runs as dots, one per point, while the parameter panel
  // is open and "Show finished runs on map" is on.
  useEffect(() => {
    const src = finishedRunsSourceRef.current;
    src.clear();
    const byPoint = new globalThis.Map<string, NoiseImpactFinishedRun[]>();
    for (const run of noiseImpactFinishedRuns) {
      const key = `${run.lat},${run.lon}`;
      byPoint.set(key, [...(byPoint.get(key) ?? []), run]);
    }
    src.addFeatures(
      [...byPoint.values()].map(
        (runs) => new Feature({ geometry: new Point(fromLonLat([runs[0].lon, runs[0].lat])), finishedRuns: runs })
      )
    );
  }, [noiseImpactFinishedRuns]);
  useEffect(() => {
    const visible = showParamsPanel && showNoiseImpactFinishedRuns;
    finishedRunsLayerRef.current?.setVisible(visible);
    if (!visible) setFinishedRunsPopup(null);
  }, [showParamsPanel, showNoiseImpactFinishedRuns]);

  // "Impact mode": while the Impacts panel is open, show its zone layer's
  // polygons (they stay populated in the source underneath, see above --
  // this just toggles the layer, so nothing needs recomputing on reopen).
  // Map pan/zoom is deliberately left alone (it was locked here before,
  // which got in the way of just looking around while reviewing a
  // result) -- but the basemap still switches to a plain minimal-canvas
  // style, since zoomed-in street/satellite tiles compete for attention
  // with the zone polygons and read as visual noise. Picks the light or
  // dark variant to match the app's current theme (also re-picks if the
  // user toggles theme while the panel is already open, via isDark in
  // the dependency array). Restores whatever basemap was active before
  // on close, rather than leaving the user stuck on it.
  useEffect(() => {
    noiseImpactLayerRef.current?.setVisible(showNoiseImpact);
    if (!showNoiseImpact) setZonePopup(null);
  }, [showNoiseImpact]);

  // Turn on bathymetry and zoom to the WEA whenever a new noise-impact
  // result comes in -- keyed on the result/site themselves, not the
  // show/hide toggle above, so this fires once per Run regardless of
  // whether the visuals happen to be shown or hidden at that moment.
  // If bathymetry was off before the Run, remember that this turned it on,
  // so Reset (which clears the result) can turn it back off -- see the
  // effect below. If the user already had it on, Reset leaves it on.
  const bathyTurnedOnByImpactRef = useRef(false);
  useEffect(() => {
    if (!noiseImpactResult) return;
    if (!showBathymetry) bathyTurnedOnByImpactRef.current = true;
    setShowBathymetry(true);
    const weaRegion = WEA_REGIONS.find((r) => r.name === noiseImpactResultSite);
    // Zoom to the WEA regardless of whether any threshold was actually
    // exceeded -- a clean result is still a result worth seeing in
    // context of the region it was computed for.
    if (mapObj.current && weaRegion) {
      const fmt = new GeoJSON();
      const geom = fmt.readGeometry(weaRegion.geojson, {
        dataProjection: "EPSG:4326",
        featureProjection: "EPSG:3857",
      }) as OLPolygon;
      mapObj.current.getView().fit(geom.getExtent(), { padding: [80, 80, 80, 80], maxZoom: 11, duration: 500 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noiseImpactResult, noiseImpactResultSite]);

  // Reset clears the result -- undo the bathymetry switch-on above if a
  // Run is what turned it on.
  useEffect(() => {
    if (noiseImpactResult || !bathyTurnedOnByImpactRef.current) return;
    bathyTurnedOnByImpactRef.current = false;
    setShowBathymetry(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noiseImpactResult]);

  // rebuild mooring points when date range or uploaded moorings change
  useEffect(() => {
    mooringSourceRef.current.clear();
    const allMoorings = [...AMAR_MOORINGS, ...uploadedMoorings];
    allMoorings
      .filter((m) => m.deployment <= end && m.recovery >= start)
      .forEach((m) => {
        const f = new Feature({
          geometry: new Point(fromLonLat([m.lon, m.lat])),
          mooring: m,
        });
        mooringSourceRef.current.addFeature(f);
      });
  }, [start, end, uploadedMoorings]);

  useEffect(() => {
    if (!mapRef.current) return;

    const chaFillLayer = new VectorLayer({
      source: chaSourceRef.current,
      style: chaFillStyle,
    });
    const chaLayer = new VectorLayer({
      source: chaSourceRef.current,
      style: chaOutlineStyle,
    });
    chaLayerRef.current = chaLayer;

    const mooringLayer = new VectorLayer({
      source: mooringSourceRef.current,
      style: (feature) => {
        const isHighlighted =
          (feature.get("mooring") as Mooring)?.name ===
          highlightedMooringRef.current;
        return new Style({
          image: new Icon({
            img: makeMooringCanvas(isHighlighted, mooringSizeRef.current),
            anchor: [0.5, 0.5],
            anchorXUnits: "fraction",
            anchorYUnits: "fraction",
            opacity: mooringOpacityRef.current,
          }),
        });
      },
    });
    mooringLayerRef.current = mooringLayer;

    const routeLayer = new WebGLVectorLayer({
      source: sourceRef.current,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      style: ROUTE_WEBGL_STYLE as any,
      variables: ROUTE_WEBGL_VARIABLES,
    });
    routeLayerRef.current = routeLayer;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const regionTrackLayer = new WebGLVectorLayer({
      source: regionTrackSourceRef.current,
      style: REGION_WEBGL_STYLE as any,
      variables: REGION_WEBGL_VARIABLES,
    });
    regionTrackLayerRef.current = regionTrackLayer;

    // DFO bathymetry WMS only supports EPSG:4326 — build a tile grid for it
    const proj4326 = getProjection("EPSG:4326")!;
    const proj4326Extent = proj4326.getExtent()!;
    const proj4326Width = getWidth(proj4326Extent);
    const resolutions = Array.from(
      { length: 14 },
      (_, z) => proj4326Width / (256 * Math.pow(2, z))
    );
    const bathyTileGrid = new TileGrid({
      extent: proj4326Extent,
      origin: getTopLeft(proj4326Extent),
      resolutions,
      tileSize: 256,
    });

    const bathyLayer = new TileLayer({
      source: new TileWMS({
        url: "https://maps-cartes.services.geo.ca/server_serveur/services/NRCan/GSC_Atlantic_bathymetric_compilation_en/MapServer/WmsServer?",
        params: {
          LAYERS: "1",
          VERSION: "1.3.0",
          FORMAT: "image/png",
          CRS: "EPSG:4326",
        },
        projection: "EPSG:4326",
        tileGrid: bathyTileGrid,
        crossOrigin: "anonymous",
        attributions: "Bathymetry © NRCan / DFO",
      }),
      // Visible (not visible: false) from the start so OL starts fetching
      // WMS tiles for the current view as soon as the map loads, instead of
      // only starting once the user first toggles bathymetry on -- opacity
      // 0 keeps it invisible until then; useBathymetry drives the real
      // on/off + opacity via setOpacity rather than setVisible now.
      opacity: 0,
      visible: true,
    });
    bathyLayerRef.current = bathyLayer;
    let bathyPending = 0;
    bathyLayer.getSource()!.on("tileloadstart", () => { bathyPending++; setBathyLoading(true); });
    bathyLayer.getSource()!.on(["tileloadend", "tileloaderror"], () => { if (--bathyPending <= 0) { bathyPending = 0; setBathyLoading(false); } });

    // ocean noise modelling — static raster overlay, one day's mean dB grid.
    // ImageStatic needs *some* url at construction time; this layer starts
    // invisible and useNoiseLayer's effect replaces the source with the real
    // date/variable/freq/depth via setSource() right after mount, so a 1x1
    // transparent placeholder avoids firing a real (and discarded) request
    // to /api/noise/overlay before that happens.
    const noiseLayer = new ImageLayer({
      source: new ImageStatic({
        url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        imageExtent: NOISE_EXTENT,
        projection: "EPSG:3857",
      }),
      opacity: 0.5,
      visible: false,
    });
    noiseLayerRef.current = noiseLayer;
    // Signals useNoiseLayer's overlay-building effect that the ref is
    // actually populated now -- see setNoiseLayerReady's own comment in
    // useNoiseLayer.ts for why a plain ref assignment isn't enough here.
    setNoiseLayerReady(true);
    noiseLayer.getSource()!.on("imageloadstart", () => setNoiseLoading(true));
    noiseLayer.getSource()!.on(["imageloadend", "imageloaderror"], () => setNoiseLoading(false));

    // region traffic heat map -- the Heat map button gives it a new source
    const heatMapLayer = new ImageLayer<ImageStatic>({ opacity: 0.8, visible: false });
    heatMapLayerRef.current = heatMapLayer;

    const map = new Map({
      target: mapRef.current,
      layers: [
        (() => {
          const initialBasemap = BASEMAPS.find((b) => b.id === basemap) ?? BASEMAPS[0];
          const layer = new TileLayer({
            preload: basemapPreload(initialBasemap),
            source: basemapSource(initialBasemap),
          });
          basemapLayerRef.current = layer;
          return layer;
        })(),
        (() => {
          const layer = oceanFillLayer();
          layer.setVisible(basemap === "esri-ocean");
          oceanFillLayerRef.current = layer;
          return layer;
        })(),
        bathyLayer,
        noiseLayer,
        chaFillLayer,
        heatMapLayer,
        chaLayer,
        mooringLayer,
        regionTrackLayer,
        routeLayer,
        new VectorLayer({
          source: drawSourceRef.current,
          style: new Style({
            stroke: new Stroke({ color: "#98c1d9", width: 2 }),
            fill: new Fill({ color: "rgba(152,193,217,0.1)" }),
          }),
        }),
        new VectorLayer({
          source: measureSourceRef.current,
          style: (feature) => {
            if (feature.getGeometry()?.getType() === "Point") {
              return new Style({
                image: new CircleStyle({
                  radius: 4,
                  fill: new Fill({ color: "#e63946" }),
                  stroke: new Stroke({ color: "#fff", width: 1.5 }),
                }),
              });
            }
            return new Style({
              stroke: new Stroke({ color: "#888", width: 1.5, lineDash: [4, 4] }),
            });
          },
        }),
        (() => {
          const layer = new VectorLayer({
            source: noiseImpactSourceRef.current,
            style: (feature) => {
              if (feature.get("isSource")) {
                const starColor = isDarkRef.current ? "152,193,217" : "61,90,128";
                return new Style({
                  text: new Text({
                    text: "★",
                    font: `${starSizeRef.current}px sans-serif`,
                    fill: new Fill({ color: `rgba(${starColor},${starOpacityRef.current})` }),
                  }),
                  // Above every zone's size rank (1 and up).
                  zIndex: 1000,
                });
              }
              if (feature.get("isWeaOutline")) {
                const weaColor = regionColor("WEA").stroke;
                // Solid weaColor line on a thin black edge (0.5 px each
                // side), no dash -- matches the "Designated WEAs" legend
                // swatch (NoiseImpactLegend.tsx). Below every zone's zIndex
                // (size rank, 1 and up) -- it's background context for the
                // zones, not something competing with them for attention.
                return [
                  new Style({
                    stroke: new Stroke({ color: WEA_EDGE_COLOR, width: 2.5 }),
                    fill: new Fill({ color: `${weaColor}0d` }),
                    zIndex: -1,
                  }),
                  new Style({
                    stroke: new Stroke({ color: weaColor, width: 1.5 }),
                    zIndex: -1,
                  }),
                ];
              }
              const impact = feature.get("impact") as string;
              const color = zoneColor(
                feature.get("hearingGroup") as string,
                impact,
                feature.get("customIndex") as number | null
              );
              if (feature.get("isWithout")) {
                // "Without mitigation" shape: drawn like its zone (white
                // edge, same dash) but lighter -- 80% line, 13% fill
                // (0x21) -- and under every zone, so it never covers one.
                // The fill uses fillGeometry (the ring outside the zone
                // while the zone is shown, see where features are built).
                return [
                  new Style({
                    geometry: (f) => f.get("fillGeometry") as OLPolygon,
                    fill: new Fill({ color: `${color}21` }),
                    zIndex: -0.5,
                  }),
                  new Style({
                    stroke: new Stroke({ color: "rgba(255,255,255,0.75)", width: 3, lineDash: IMPACT_DASH[impact] }),
                    zIndex: -0.5,
                  }),
                  new Style({
                    stroke: new Stroke({ color: `${color}cc`, width: 2, lineDash: IMPACT_DASH[impact] }),
                    zIndex: -0.5,
                  }),
                ];
              }
              // Smaller zones on top of bigger ones (sizeRank, set when
              // the features are built), whatever their impact type.
              const zIndex = feature.get("sizeRank") as number;
              return [
                // Thin, 75% white edge under the line (0.5 px each side), so
                // it stands out on the busy bathymetry layer.
                new Style({
                  stroke: new Stroke({ color: "rgba(255,255,255,0.75)", width: 3, lineDash: IMPACT_DASH[impact] }),
                  // 0x38 (~22%), not the old 0x22 (~13%) -- the lighter
                  // fill nearly disappeared against the bathymetry WMS
                  // layer's own busy coloring underneath it.
                  fill: new Fill({ color: `${color}38` }),
                  zIndex,
                }),
                new Style({
                  stroke: new Stroke({ color, width: 2, lineDash: IMPACT_DASH[impact] }),
                  zIndex,
                }),
              ];
            },
          });
          noiseImpactLayerRef.current = layer;
          return layer;
        })(),
        (() => {
          const layer = new VectorLayer({
            source: finishedRunsSourceRef.current,
            visible: false,
            style: new Style({
              image: new CircleStyle({
                radius: 4.5,
                stroke: new Stroke({ color: "#ffffff", width: 1.5 }),
                fill: new Fill({ color: "#5b6b7f" }),
              }),
            }),
          });
          finishedRunsLayerRef.current = layer;
          return layer;
        })(),
        new VectorLayer({
          source: scenarioPointSourceRef.current,
          style: new Style({
            image: new CircleStyle({
              radius: 6,
              stroke: new Stroke({ color: "#3d5a80", width: 2 }),
              fill: new Fill({ color: "rgba(255,255,255,0.35)" }),
            }),
          }),
        }),
      ],
      view: new View({
        center: fromLonLat([-63.5, 44.5]),
        zoom: 6,
      }),
    });

    map.on("click", (e) => {
      if (measuringRef.current) {
        handleMeasureClick(e.coordinate);
        return;
      }

      // "Pick on map" in the noise-impact Scenario tab: this click sets
      // the pile location, and does nothing else.
      if (noiseImpactPickingPointRef.current) {
        const [lon, lat] = toLonLat(e.coordinate);
        pickNoiseImpactPoint(lat, lon);
        return;
      }

      // A finished model run's dot: list its runs to pick from.
      const runsDot = map.forEachFeatureAtPixel(e.pixel, (f) => f as Feature, {
        layerFilter: (l) => l === finishedRunsLayerRef.current,
        hitTolerance: 3,
      });
      if (runsDot) {
        setPopup(null);
        setMooringPopup(null);
        setZonePopup(null);
        setFinishedRunsPopup({ x: e.pixel[0], y: e.pixel[1], runs: runsDot.get("finishedRuns") });
        return;
      }
      setFinishedRunsPopup(null);

      // A noise-impact zone first, as zones are drawn over everything
      // else. Any other click closes the zone popup.
      const zoneFeatures = zoneFeaturesAt(e.coordinate);
      if (zoneFeatures.length > 0) {
        const [lon, lat] = toLonLat(e.coordinate);
        setPopup(null);
        setMooringPopup(null);
        setZonePopup({
          x: e.pixel[0],
          y: e.pixel[1],
          lon,
          lat,
          keys: zoneFeatures.map((f) =>
            zoneKey({ hearing_group: f.get("hearingGroup"), impact: f.get("impact"), metric: f.get("metric") })
          ),
        });
        return;
      }
      setZonePopup(null);

      // then CHA click — select it as active region. Deliberately
      // does NOT touch any panel's open/closed state, matching
      // handleRegionCheckboxClick (the Regions list's own click handler)
      // -- selecting a region from the list never opens/closes a panel
      // either, it only sets the active selection (which is what enables
      // the icon bar's Analyse/All-traffic buttons) and toggles the
      // highlight. A map click should do the same and nothing more, so
      // it can never cause some other open panel to get replaced/hidden.
      let chaClicked = false;
      map.forEachFeatureAtPixel(e.pixel, (feature) => {
        const cha = feature.get("chaRegion") as PresetRegion | undefined;
        if (cha) {
          chaClicked = true;
          if (regionNameRef.current === cha.name) {
            setDrawnPolygon(null);
            setRegionName(null);
            setSelectedChaName(null);
          } else {
            setDrawnPolygon(cha.geojson);
            setRegionName(cha.name);
            drawSourceRef.current.clear();
            setSelectedChaName(cha.name);
          }
          chaSourceRef.current.changed();
          return true;
        }
      });
      if (chaClicked) return;

      // then vessel point click
      map.forEachFeatureAtPixel(e.pixel, (feature) => {
        if (feature.getGeometry()?.getType() !== "Point") return;
        if (feature.get("chaRegion")) return;
        if (feature.get("mooring")) {
          setMooringPopup({
            x: e.pixel[0],
            y: e.pixel[1],
            mooring: feature.get("mooring") as Mooring,
          });
          return true;
        }
        // Only ship pings have a time. Other points (e.g. the noise-impact
        // pile site) get no popup: showing one would format a missing time
        // and crash the page.
        if (feature.get("time") == null) return;
        setPopup({
          x: e.pixel[0],
          y: e.pixel[1],
          time: feature.get("time"),
          lat: feature.get("lat"),
          lon: feature.get("lon"),
          sog: feature.get("sog"),
          cog: feature.get("cog"),
          source: feature.get("source"),
          isStart: feature.get("isStart") ?? false,
          isEnd: feature.get("isEnd") ?? false,
        });
        return true;
      }) ?? (setPopup(null), setMooringPopup(null));
    });

    // The noise-impact zone(s) under the cursor, for the hover name and
    // the click popup: the smallest shape there wins, "without
    // mitigation" shapes included (by their own size, hit only on their
    // ring while the zone is shown), so a
    // "without" ring isn't hidden by a bigger zone drawn over it. Zones
    // with exactly the same shape all count, so none is hidden.
    function zoneFeaturesAt(coordinate: number[]): Feature[] {
      if (!noiseImpactLayerRef.current?.getVisible()) return [];
      const hits: { area: number; feature: Feature }[] = [];
      for (const feature of noiseImpactSourceRef.current.getFeatures()) {
        if (feature.get("isSource") || feature.get("isWeaOutline")) continue;
        const geom = feature.getGeometry() as OLPolygon;
        const hitGeom = (feature.get("fillGeometry") as OLPolygon | undefined) ?? geom;
        if (hitGeom.intersectsCoordinate(coordinate)) {
          hits.push({ area: geom.getArea(), feature });
        }
      }
      if (hits.length === 0) return [];
      const smallest = hits.reduce((a, b) => (b.area < a.area ? b : a));
      const extent = smallest.feature.getGeometry()!.getExtent().join();
      return hits
        .filter(
          (h) =>
            Math.abs(h.area - smallest.area) <= smallest.area * 1e-6 &&
            h.feature.getGeometry()!.getExtent().join() === extent
        )
        .map(({ feature }) => feature);
    }

    function zoneLabelsAt(coordinate: number[]): string[] {
      return zoneFeaturesAt(coordinate).map((feature) =>
        zoneShortLabel(
          feature.get("hearingGroup"),
          feature.get("impact"),
          feature.get("metric"),
          feature.get("customIndex") !== null,
          feature.get("isWithout")
        )
      );
    }

    // hover cursor on moorings and CHA polygons
    map.on("pointermove", (e) => {
      const [lon, lat] = toLonLat(e.coordinate);
      setCursorCoord({ lat, lon });
      cursorDepthMoved(lat, lon);
      const zoneLabels = zoneLabelsAt(e.coordinate);
      setHoverZoneLabels(zoneLabels);

      if (measuringRef.current) {
        handleMeasurePointerMove(e.coordinate);
        map.getTargetElement().style.cursor = "crosshair";
        return;
      }

      // "No signal" popup while over a dashed line. WebGL hit detection
      // misses these thin lines, so measure the pixel distance to each one
      // directly -- a track has only a few.
      let gap: Feature | null = null;
      for (const f of sourceRef.current.getFeatures()) {
        if (!f.get("noSignal")) continue;
        const [a, b] = (f.getGeometry() as LineString).getCoordinates().map((c) => map.getPixelFromCoordinate(c));
        if (pixelDistanceToSegment(e.pixel, a, b) <= 6) { gap = f; break; }
      }
      setNoSignalHover(gap
        ? { x: e.pixel[0], y: e.pixel[1], start: gap.get("start"), end: gap.get("end"), km: gap.get("km") }
        : null);

      let overClickable = false;
      map.forEachFeatureAtPixel(e.pixel, (feature) => {
        if (feature.get("mooring")) {
          overClickable = true;
          return true;
        }
        if (feature.get("chaRegion") || feature.get("finishedRuns")) {
          overClickable = true;
          return true;
        }
      });

      map.getTargetElement().style.cursor = overClickable || zoneLabels.length > 0
        ? "pointer"
        : "crosshair";
    });

    // Scale bar, always shown: distances matter for tracks and regions as
    // well as noise-impact zones.
    scaleLineRef.current = new ScaleLine({ units: "metric" });
    map.addControl(scaleLineRef.current);

    mapObj.current = map;
    return () => map.setTarget(undefined);
  }, []);

  useEffect(() => {
    fetch(`${API}/api/vessels?start=${start}T00:00:00&end=${end}T23:59:59`)
      .then((r) => {
        if (!r.ok) throw new Error(`${r.status}`);
        return r.json();
      })
      .then((d) => {
        setServerError(null);
        setVessels(d.vessels || []);
      })
      .catch((e: Error) => setServerError(e.message));
  }, [start, end]);

  // Live CCG terrestrial AIS feed freshness — polled periodically so the
  // "updated X ago" display stays roughly current without a page reload.
  useEffect(() => {
    function fetchCcgStatus() {
      fetch(`${API}/api/ccg/status`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => setCcgLastPositionAt(d?.last_position_at ?? null))
        .catch(() => {});
    }
    fetchCcgStatus();
    const id = setInterval(fetchCcgStatus, 60_000);
    return () => clearInterval(id);
  }, []);

  function downloadMooringTemplate() {
    const csv = [
      "name,lat,lon,depth,deployment,recovery",
      "MY_MOORING_01,43.0026,-65.5653,101,2023-05-01,2023-10-15",
      "MY_MOORING_02,43.4976,-62.8700,98,2023-06-01,2023-11-01",
    ].join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = "mooring_template.csv";
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function handleMooringUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (evt) => {
      try {
        const lines = (evt.target?.result as string).trim().split(/\r?\n/);
        const header = lines[0]
          .toLowerCase()
          .split(",")
          .map((h) => h.trim());
        const idx = (col: string) => header.indexOf(col);
        const toISO = (d: string) => {
          const dt = new Date(d);
          return isNaN(dt.getTime()) ? d : dt.toISOString().slice(0, 10);
        };
        const parsed: Mooring[] = lines
          .slice(1)
          .map((line) => {
            const cols = line
              .split(",")
              .map((c) => c.trim().replace(/\r/g, ""));
            return {
              name: cols[idx("name")],
              lat: parseFloat(cols[idx("lat")]),
              lon: parseFloat(cols[idx("lon")]),
              depth: parseFloat(cols[idx("depth")] ?? "0"),
              deployment: toISO(cols[idx("deployment")]),
              recovery: toISO(cols[idx("recovery")]),
            };
          })
          .filter((m) => m.name && !isNaN(m.lat) && !isNaN(m.lon));
        setUploadedMoorings((prev) => [...prev, ...parsed]);
        if (parsed.length > 0) trackUsage("mooring_upload");
      } catch {
        alert(
          "Invalid CSV. Expected columns: name, lat, lon, depth, deployment, recovery"
        );
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  }

  function deactivateRegionIfActive(name: string) {
    if (getSelectedChaName() === name) {
      setSelectedChaName(null);
      chaSourceRef.current.changed();
    }
    if (regionName === name) {
      setDrawnPolygon(null);
      setRegionName(null);
      clearRegionTraffic();
    }
  }

  function handleRegionCheckboxClick(r: { name: string; geojson: object }) {
    const hiding = clickedRegionNames.has(r.name);
    toggleClickedRegion(r.name);
    if (hiding) {
      deactivateRegionIfActive(r.name);
    }
  }

  function toggleClickedRegion(name: string) {
    const next = new Set(clickedRegionNames);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setClickedRegionNames(next);
  }

  function handleShapefileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        const buffer = evt.target?.result as ArrayBuffer;
        const fc = await shp(buffer);
        const features = Array.isArray(fc)
          ? fc.flatMap((f) => f.features)
          : fc.features;
        const name = file.name.replace(/\.zip$/i, "");
        features.forEach((feat, i) => {
          const regionName =
            feat.properties?.Name ||
            feat.properties?.name ||
            (features.length === 1 ? name : `${name} ${i + 1}`);
          const geometry = feat.geometry;
          setUploadedRegions((prev) => [
            ...prev,
            { name: regionName, geojson: geometry },
          ]);
          setClickedRegionNames((prev) => {
            const next = new Set(prev);
            next.add(regionName);
            return next;
          });
        });
      } catch {
        alert(
          "Invalid shapefile. Upload a .zip containing .shp, .dbf, and .prj files."
        );
      }
    };
    reader.readAsArrayBuffer(file);
    e.target.value = "";
  }

  // Ask the server for one ship's track between two times. Only the newest
  // request may draw: fast clicks between ships or trips must not leave an
  // older, slower answer on the map.
  function fetchRoute(mmsi: number, from: string, to: string, onData: (data: RouteData) => void) {
    const id = ++routeRequestRef.current;
    const params = new URLSearchParams({ start: from, end: to });
    fetch(`${API}/api/vessel/${mmsi}/route?${params}`)
      .then((r) => r.json())
      .then((data: RouteData) => {
        if (id === routeRequestRef.current) onData(data);
      })
      .catch(console.error);
  }

  function loadRoute(vessel = selected) {
    if (!vessel) return;
    setPointCount(null);
    sourceRef.current.clear();
    monthRouteRef.current = null;
    setTrips([]);
    setSelectedTrip(null);
    setHasNoSignal(false);

    fetchRoute(vessel.mmsi, `${start}T00:00:00`, `${end}T23:59:59`, (data) => {
      // Kept so "All trips" can redraw it without asking the server again.
      monthRouteRef.current = data;
      setTrips(data.trips || []);
      showRoute(data);
    });
  }

  // null = all trips. A picked trip is fetched on its own, so the server
  // thins only that trip's pings and it gets the full point limit.
  function selectTrip(index: number | null) {
    if (!selected) return;
    setSelectedTrip(index);
    setPointCount(null);
    setHasNoSignal(false);
    sourceRef.current.clear();
    if (index === null) {
      routeRequestRef.current++;
      if (monthRouteRef.current) showRoute(monthRouteRef.current);
      return;
    }
    // Ping times come back rounded to whole seconds, so widen by 1 s to be
    // sure the trip's first and last pings are included. Other trips are over
    // an hour away, so they can't slip in.
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const trip = trips[index];
    fetchRoute(selected.mmsi, iso(trip.start - 1), iso(trip.end + 1), showRoute);
  }

  function showRoute(data: RouteData) {
    const pts = data.points || [];
    sourceRef.current.clear();
    setPointCount(pts.length);
    setPointTotal(data.sampled ? data.total ?? null : null);
    if (pts.length === 0) return;

    const dot = (i: number) => {
      const p = pts[i];
      return new Feature({
        geometry: new Point(fromLonLat([p.longitude, p.latitude])),
        sog: p.sog,
        cog: p.cog,
        time: p.time,
        lat: p.latitude,
        lon: p.longitude,
        source: p.source,
        isStart: i === 0,
        isEnd: i === pts.length - 1,
        pointType: i === 0 ? 1 : i === pts.length - 1 ? 2 : 0,
      });
    };
    // WebGL draws dots in the order their features were created (it has no
    // z-index), so create the start and end markers last. Otherwise later
    // pings at the same spot -- often the boat waiting in harbour -- cover
    // the start marker.
    const last = pts.length - 1;
    const dots = pts.slice(1, last).map((_, k) => dot(k + 1));
    dots.push(dot(0));
    if (last > 0) dots.push(dot(last));
    sourceRef.current.addFeatures(dots);

    // Thin line along the real path: the server builds it from every ping
    // (not just these dots), one piece per stretch between gaps of over an
    // hour, so it doesn't cut corners or draw a guessed straight path.
    sourceRef.current.addFeatures((data.path || [])
      .filter((s) => s.length > 1)
      .map((s) => new Feature(new LineString(s.map((c) => fromLonLat(c))))));
    sourceRef.current.addFeatures((data.gap_lines || []).map((g) => new Feature({
      geometry: new LineString(g.line.map((c) => fromLonLat(c))),
      noSignal: 1,
      start: g.start,
      end: g.end,
      km: g.km,
    })));
    setHasNoSignal((data.gap_lines || []).length > 0);

    const extent = sourceRef.current.getExtent();
    if (extent)
      mapObj.current!.getView().fit(extent, {
        padding: [60, 60, 60, 60],
        maxZoom: 12,
        duration: 800,
      });
  }

  function renderRegionPositions(positions: RegionPosition[]) {
    regionTrackSourceRef.current.clear();
    const mmsiList = [...new Set(positions.map((p) => p.mmsi))].sort();
    const mmsiIndex: Record<number, number> = Object.fromEntries(mmsiList.map((m, i) => [m, i]));
    positions.forEach((p) => {
      regionTrackSourceRef.current.addFeature(
        new Feature({
          geometry: new Point(fromLonLat([p.lon, p.lat])),
          mmsi: p.mmsi,
          sog: p.sog ?? 0,
          ship_type: p.ship_type,
          type_num: TYPE_NUM[classifyType(p.ship_type)] ?? 0,
          vesselIndex: mmsiIndex[p.mmsi] ?? 0,
        })
      );
    });
  }

  function startDrawing() {
    if (!mapObj.current) return;
    if (drawRef.current) mapObj.current.removeInteraction(drawRef.current);
    setDrawnPolygon(null);
    setRegionStats(null);
    setRegionName(null);
    setDrawing(true);

    drawSourceRef.current.clear();
    const draw = new Draw({
      type: "Polygon",
      stopClick: true,
    });
    draw.on("drawend", (e) => {
      const fmt = new GeoJSON();
      const geojson = fmt.writeGeometryObject(e.feature.getGeometry()!, {
        dataProjection: "EPSG:4326",
        featureProjection: "EPSG:3857",
      });
      setDrawing(false);
      setUserSelectedRegions((prev) => {
        const n = prev.filter((r) => r.type === "drawn").length + 1;
        const name = `Drawn region ${n}`;
        setClickedRegionNames((prevClicked) => {
          const next = new Set(prevClicked);
          next.add(name);
          return next;
        });
        return [...prev, { name, geojson, type: "drawn" }];
      });
      mapObj.current!.removeInteraction(draw);
      drawRef.current = null;
    });

    drawRef.current = draw;
    mapObj.current.addInteraction(draw);
  }

  function cancelDrawing() {
    if (mapObj.current && drawRef.current) {
      mapObj.current.removeInteraction(drawRef.current);
      drawRef.current = null;
    }
    drawSourceRef.current.clear();
    setDrawing(false);
  }


  function loadRegionStats() {
    if (!drawnPolygon) return;
    trackUsage("analyse");
    setRegionLoading(true);
    setRegionStats(null);
    setRegionTime(null);
    setRegionName((prev) => prev ?? "Custom Region");
    const t0 = performance.now();
    fetch(`${API}/api/analysis/region`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ polygon: drawnPolygon, start, end }),
    })
      .then((r) => r.json())
      .then((d: RegionStats) => {
        setRegionStats(d);
        setRegionTime(Math.round(performance.now() - t0));
        setShowResults(true);
      })
      .catch(console.error)
      .finally(() => setRegionLoading(false));
  }

  function viewVesselsInRegion(polygon: object) {
    if (regionLoading) return;
    trackUsage("all_traffic");
    setRegionLoading(true);
    clearRegionTraffic();
    fetch(`${API}/api/region/vessels`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ polygon, start, end }),
    })
      .then((r) => r.json())
      .then((d: { vessel_mmsis: number[]; positions: RegionPosition[] }) => {
        renderRegionPositions(d.positions ?? []);
        setViewVesselsMode(true);
      })
      .catch(console.error)
      .finally(() => setRegionLoading(false));
  }

  // The heat map replaces the traffic dots, and the dots replace the heat map.
  function showHeatMapInRegion(polygon: object) {
    if (regionLoading) return;
    trackUsage("heat_map");
    setRegionLoading(true);
    clearRegionTraffic();
    fetch(`${API}/api/region/heatmap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ polygon, start, end }),
    })
      .then((r) => r.json())
      .then((d: { image: string | null; extent: [number, number, number, number] | null; vmin?: number; vmax?: number; error: string | null }) => {
        if (!d.image || !d.extent || d.vmin === undefined || d.vmax === undefined) {
          window.alert(d.error ?? "No heat map for this region.");
          return;
        }
        heatMapLayerRef.current?.setSource(
          new ImageStatic({ url: `data:image/png;base64,${d.image}`, imageExtent: d.extent, projection: "EPSG:4326" })
        );
        heatMapLayerRef.current?.setVisible(true);
        setHeatMapScale({ vmin: d.vmin, vmax: d.vmax });
      })
      .catch(console.error)
      .finally(() => setRegionLoading(false));
  }

  function clearRegionTraffic() {
    regionTrackSourceRef.current.clear();
    setViewVesselsMode(false);
    heatMapLayerRef.current?.setVisible(false);
    setHeatMapScale(null);
  }

  // Ships heard fewer than MIN_LIST_PINGS times in the date range are left out
  // of the list (their pings stay in the database and in region analyses):
  // with 1-2 pings there is no track to see, and every garbled copy of another
  // ship's ping we found (e.g. "64J") had only 1-2. Typing a hidden ship's exact
  // MMSI or name still shows it.
  const listedCount = useMemo(
    () => vessels.filter((v) => v.point_count >= MIN_LIST_PINGS).length,
    [vessels]
  );

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    const exact = search.trim().toLowerCase();
    return vessels.filter((v) => {
      if (
        v.point_count < MIN_LIST_PINGS &&
        !(exact && (String(v.mmsi) === exact || (v.vessel_name || "").trim().toLowerCase() === exact))
      )
        return false;
      if (filters.type.size > 0 && !filters.type.has(classifyType(v.ship_type)))
        return false;
      if (filters.source !== "all" && v.source !== filters.source) return false;
      if (
        filters.dfo === "dfo" &&
        !(v.vessel_name || "").toLowerCase().includes("ccgs")
      )
        return false;
      if (
        filters.dfo === "non-dfo" &&
        (v.vessel_name || "").toLowerCase().includes("ccgs")
      )
        return false;
      return (
        String(v.mmsi).includes(q) ||
        (v.vessel_name || "").toLowerCase().includes(q) ||
        String(v.ship_type || "")
          .toLowerCase()
          .includes(q)
      );
    });
  }, [vessels, search, filters]);

  return (
    <div
      className="relative w-full h-screen overflow-hidden"
      // Read by map.css to push OL's built-in zoom control out from under
      // IconBar (a permanent full-height sidebar) and the params panel
      // when it's open -- same offset CursorCoordinates uses below.
      // --map-controls-offset-right does the same for the scale bar:
      // beside the open right-hand panel, or clear of the Feedback/Admin/"i"
      // buttons in the corner when no panel is open (like HeatMapLegend).
      style={{
        "--map-controls-offset": `${iconBarWidth + (showParamsPanel ? paramsPanelWidth : 0)}px`,
        "--map-controls-offset-right": `${anyPanelOpen ? panelWidth : 32}px`,
      } as CSSProperties}
    >
      {/* Map — full screen */}
      <div ref={mapRef} className="absolute inset-0" />

      <CursorCoordinates
        lat={cursorCoord?.lat ?? null}
        lon={cursorCoord?.lon ?? null}
        depth={cursorDepth}
        leftOffset={iconBarWidth + (showParamsPanel ? paramsPanelWidth : 0)}
        zoneLabels={hoverZoneLabels}
      />

      {heatMapScale && (
        <HeatMapLegend
          vmin={heatMapScale.vmin}
          vmax={heatMapScale.vmax}
          rightOffset={anyPanelOpen ? panelWidth + 8 : 40}
          bottomOffset={28}
          hidden={heatMapLegendHidden}
          onHide={() => setHeatMapLegendHidden(true)}
          onShow={() => setHeatMapLegendHidden(false)}
        />
      )}

      {/* Upload modal */}
      {showUploadModal && (
        <UploadModal
          onClose={() => setShowUploadModal(false)}
          onShapefileUpload={handleShapefileUpload}
          onMooringUpload={handleMooringUpload}
          onDownloadMooringTemplate={downloadMooringTemplate}
        />
      )}

      {/* Server error banner */}
      {serverError && (
        <div className="absolute top-0 left-0 right-0 z-50 bg-red-600 text-white text-xs text-center py-2 px-4 flex items-center justify-center gap-3">
          <span>
            Could not reach the server — vessel data unavailable.{" "}
            <span className="opacity-75">({serverError})</span>
          </span>
          <button
            onClick={() => setServerError(null)}
            className="underline opacity-75 hover:opacity-100"
          >
            Dismiss
          </button>
        </div>
      )}

      <IconBar
        showVesselPanel={showVesselPanel}
        showRegionPanel={showRegionPanel}
        showLayerPanel={showLayerPanel}
        showMooringPanel={showMooringPanel}
        showImpactsPanel={showImpactsPanel}
        setShowVesselPanel={setShowVesselPanel}
        setShowRegionPanel={setShowRegionPanel}
        setShowMooringPanel={setShowMooringPanel}
        setShowLayerPanel={setShowLayerPanel}
        setShowImpactsPanel={setShowImpactsPanel}
        setShowFeedbackPanel={setShowFeedbackPanel}
        measuring={measuring}
        setMeasuring={setMeasuring}
        drawnPolygon={drawnPolygon}
        regionLoading={regionLoading}
        trafficShown={viewVesselsMode || heatMapScale !== null}
        onAnalyse={loadRegionStats}
        onAllTraffic={() => drawnPolygon && viewVesselsInRegion(drawnPolygon)}
        onHeatMap={() => drawnPolygon && showHeatMapInRegion(drawnPolygon)}
        onClearTraffic={clearRegionTraffic}
        onStartTour={() => setTourActive(true)}
        registerTarget={registerTarget}
        isDark={isDark}
        toggleTheme={toggleTheme}
        innerRef={(el) => {
          iconBarRef.current = el;
        }}
      />

      <Tour
        active={tourActive}
        steps={tourSteps}
        getTarget={getTourTarget}
        onClose={() => setTourActive(false)}
      />

      {/* Persistent panel toggle button */}
      <div className={`absolute top-3 right-3 z-30 transition-transform duration-300 ease-in-out ${anyPanelOpen ? "" : "rotate-180"}`}>
        <ClosePanelBtn
          onClick={anyPanelOpen ? closeActivePanel : openLastPanel}
          displayType="chevron"
        />
      </div>

      {/* Vessel panel — slides in from the right */}
      <SidePanel open={showVesselPanel} width={panelWidth} onWidthChange={setPanelWidth} innerRef={registerTarget("vesselPanel")}>
        <TracksPanel
          registerTarget={registerTarget}
          ccgLastPositionAt={ccgLastPositionAt}
          start={start}
          end={end}
          setStart={handleStartChange}
          setEnd={setEnd}
          search={search}
          setSearch={setSearch}
          vesselListOpen={vesselListOpen}
          setVesselListOpen={setVesselListOpen}
          filtered={filtered}
          vessels={vessels}
          listedCount={listedCount}
          filters={filters}
          setDraftFilters={setDraftFilters}
          setShowTypeFilter={setShowTypeFilter}
          vesselListHeight={vesselListHeight}
          vesselListElRef={vesselListElRef}
          selected={selected}
          setSelected={setSelected}
          sourceRef={sourceRef}
          setPointCount={setPointCount}
          pointCount={pointCount}
          pointTotal={pointTotal}
          loadRoute={loadRoute}
          trips={trips}
          selectedTrip={selectedTrip}
          onSelectTrip={selectTrip}
          hasNoSignal={hasNoSignal}
          onVesselListResizeMouseDown={onVesselListResizeMouseDown}
          vesselOpen={vesselOpen}
          setVesselOpen={setVesselOpen}
          vesselSize={vesselSize}
          setVesselSize={setVesselSize}
          vesselOpacity={vesselOpacity}
          setVesselOpacity={setVesselOpacity}
        />
      </SidePanel>

      {/* Regions panel — slides in from the right */}
      <SidePanel open={showRegionPanel} width={panelWidth} onWidthChange={setPanelWidth} innerRef={registerTarget("regionPanel")}>
        <RegionsPanel
          registerTarget={registerTarget}
          start={start}
          end={end}
          setStart={handleStartChange}
          setEnd={setEnd}
          drawing={drawing}
          startDrawing={startDrawing}
          cancelDrawing={cancelDrawing}
          onShapefileUpload={handleShapefileUpload}
          viewVesselsMode={viewVesselsMode}
          regionDisplayMode={regionDisplayMode}
          setRegionDisplayMode={setRegionDisplayMode}
          regionListElRef={regionListElRef}
          regionListHeight={regionListHeight}
          clickedRegionNames={clickedRegionNames}
          regionName={regionName}
          onRegionCheckboxClick={handleRegionCheckboxClick}
          uploadedRegions={uploadedRegions}
          userSelectedRegions={userSelectedRegions}
          setUserSelectedRegions={setUserSelectedRegions}
          setDrawnPolygon={setDrawnPolygon}
          setRegionName={setRegionName}
          drawSourceRef={drawSourceRef}
          clearRegionTraffic={clearRegionTraffic}
          setRegionStats={setRegionStats}
          onRegionListResizeMouseDown={onRegionListResizeMouseDown}
          regionDotOpen={regionDotOpen}
          setRegionDotOpen={setRegionDotOpen}
          regionDotSize={regionDotSize}
          setRegionDotSize={setRegionDotSize}
          regionDotOpacity={regionDotOpacity}
          setRegionDotOpacity={setRegionDotOpacity}
        />
      </SidePanel>

      {/* Overlay panel — slides in from the right */}
      {/* Mooring panel */}
      <SidePanel open={showMooringPanel} width={panelWidth} onWidthChange={setPanelWidth} innerRef={registerTarget("mooringPanel")}>
        <MooringPanel
          registerTarget={registerTarget}
          start={start}
          end={end}
          setStart={handleStartChange}
          setEnd={setEnd}
          onMooringUpload={handleMooringUpload}
          onDownloadMooringTemplate={downloadMooringTemplate}
          mooringListElRef={mooringListElRef}
          mooringListHeight={mooringListHeight}
          onMooringListResizeMouseDown={onMooringListResizeMouseDown}
          uploadedMoorings={uploadedMoorings}
          highlightedMooringRef={highlightedMooringRef}
          mooringSourceRef={mooringSourceRef}
          mooringPopup={mooringPopup}
          setMooringPopup={setMooringPopup}
          mapObj={mapObj}
          mooringOpen={mooringOpen}
          setMooringOpen={setMooringOpen}
          mooringSize={mooringSize}
          setMooringSize={setMooringSize}
          mooringOpacity={mooringOpacity}
          setMooringOpacity={setMooringOpacity}
        />
      </SidePanel>

      <SidePanel open={showLayerPanel} width={panelWidth} onWidthChange={setPanelWidth} innerRef={registerTarget("mapPanel")}>
        <LayersPanel
          registerTarget={registerTarget}
          bathymetry={{ bathyLayerRef, showBathymetry, setShowBathymetry, bathyOpacity, setBathyOpacity, bathyLoading, setBathyLoading }}
          noise={{
            noiseLayerRef,
            setNoiseLayerReady,
            showNoise, setShowNoise,
            noiseOpacity, setNoiseOpacity,
            noiseLoading, setNoiseLoading,
            noiseVariable, setNoiseVariable,
            noiseDate, setNoiseDate,
            noiseFreq, setNoiseFreq,
            noiseDepth, setNoiseDepth,
            noiseRange,
            noiseVminOverride, setNoiseVminOverride,
            noiseVmaxOverride, setNoiseVmaxOverride,
            noiseAvailable,
            noiseDates,
          }}
          basemapState={{ basemapLayerRef, oceanFillLayerRef, basemap, setBasemap, basemapOpen, setBasemapOpen }}
        />
      </SidePanel>

      <SidePanel open={showImpactsPanel} width={panelWidth} onWidthChange={setPanelWidth} innerRef={registerTarget("impactsPanel")}>
        <ImpactsPanel
          paramsOpen={showParamsPanel}
          onToggleParams={() => setShowParamsPanel((p) => !p)}
          showOnMap={showNoiseImpact}
          onToggleShowOnMap={() => setShowNoiseImpact((p) => !p)}
          result={noiseImpactResult}
          visibleZoneKeys={noiseImpactVisibleZoneKeys}
          onToggleZone={toggleNoiseImpactZoneVisibility}
          visibleWithoutKeys={noiseImpactVisibleWithoutKeys}
          onToggleWithout={toggleNoiseImpactWithoutVisibility}
          siteName={noiseImpactResultSite}
          undefinedCombos={noiseImpactUndefinedCombos}
          starSize={starSize}
          setStarSize={setStarSize}
          starOpacity={starOpacity}
          setStarOpacity={setStarOpacity}
          starSizeOpen={starSizeOpen}
          setStarSizeOpen={setStarSizeOpen}
          onExport={handleExportNoiseImpact}
          exporting={noiseImpactExporting}
          exportError={noiseImpactExportError}
        />
      </SidePanel>

      <SidePanel open={showFeedbackPanel} width={panelWidth} onWidthChange={setPanelWidth}>
        <FeedbackPanel api={API} />
      </SidePanel>

      {/* Feedback and Admin buttons -- stacked just above OL's attribution
          "i" in the bottom-right corner, only while no right-side panel is
          open (an open panel covers that corner anyway). */}
      {!anyPanelOpen && (
        <>
        <div className="ol-control feedback-control">
          <button
            type="button"
            title="Report an issue or suggest a feature"
            aria-label="Send feedback"
            onClick={() => setShowFeedbackPanel(true)}
          >
            <svg className="w-3.5 h-3.5 mx-auto" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              <line x1="12" y1="7" x2="12" y2="11" />
              <line x1="12" y1="14" x2="12.01" y2="14" />
            </svg>
          </button>
        </div>
        {/* opens in a new tab so the map and its results stay as they are */}
        <div className="ol-control admin-control">
          <button
            type="button"
            title={hasNewFeedback ? "Admin: new feedback" : "Admin"}
            aria-label={hasNewFeedback ? "Admin: new feedback" : "Admin"}
            onClick={() => window.open("/admin", "_blank", "noopener")}
          >
            <svg className="w-3.5 h-3.5 mx-auto" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            </svg>
            {hasNewFeedback && <span className="admin-dot" />}
          </button>
        </div>
        </>
      )}

      {/* Vessel type filter modal */}
      {showTypeFilter && (
        <VesselTypeFilterModal
          draftFilters={draftFilters}
          setDraftFilters={setDraftFilters}
          onApply={() => {
            setFilters(draftFilters);
            setShowTypeFilter(false);
          }}
          onClose={() => setShowTypeFilter(false)}
        />
      )}

      {/* Noise impact parameters — left side panel, can stay open alongside Impacts */}
      <SidePanel
        side="left"
        offset={iconBarWidth}
        open={showParamsPanel}
        width={paramsPanelWidth}
        onWidthChange={setParamsPanelWidth}
        innerRef={registerTarget("paramsPanel")}
      >
        <NoiseImpactParamsPanel
          sites={noiseImpactSites}
          scenarioOptions={noiseImpactScenarioOptions}
          options={noiseImpactOptions}
          info={noiseImpactInfo}
          site={noiseImpactSite}
          setSite={setNoiseImpactSite}
          scenario={noiseImpactScenario}
          setSrcLat={setNoiseImpactSrcLat}
          setSrcLon={setNoiseImpactSrcLon}
          setNoiseDate={setNoiseImpactDate}
          setSrcDepth={setNoiseImpactSrcDepth}
          setSrcFreq={setNoiseImpactSrcFreq}
          pickingPoint={noiseImpactPickingPoint}
          setPickingPoint={setNoiseImpactPickingPoint}
          showFinishedRuns={showNoiseImpactFinishedRuns}
          setShowFinishedRuns={setShowNoiseImpactFinishedRuns}
          seafloorM={noiseImpactSeafloorM}
          modelRun={noiseImpactModelRun}
          customWeightings={noiseImpactCustomWeightings}
          runProgress={noiseImpactRunProgress}
          pairs={noiseImpactPairs}
          setPairs={setNoiseImpactPairs}
          customThresholds={noiseImpactCustomThresholds}
          setCustomThresholds={setNoiseImpactCustomThresholds}
          metrics={noiseImpactMetrics}
          onToggleMetric={toggleNoiseImpactMetric}
          depthMin={noiseImpactDepthMin}
          setDepthMin={setNoiseImpactDepthMin}
          depthMax={noiseImpactDepthMax}
          setDepthMax={setNoiseImpactDepthMax}
          splPeak={noiseImpactSplPeak}
          setSplPeak={setNoiseImpactSplPeak}
          peakSplMode={noiseImpactPeakSplMode}
          setPeakSplMode={setNoiseImpactPeakSplMode}
          peakSplReference={noiseImpactPeakSplReference}
          setPeakSplReference={setNoiseImpactPeakSplReference}
          peakEnergyKj={noiseImpactPeakEnergyKj}
          setPeakEnergyKj={setNoiseImpactPeakEnergyKj}
          peakDiameterM={noiseImpactPeakDiameterM}
          setPeakDiameterM={setNoiseImpactPeakDiameterM}
          peakSplUsed={noiseImpactPeakSplUsed}
          selSingleStrike={noiseImpactSelSingleStrike}
          setSelSingleStrike={setNoiseImpactSelSingleStrike}
          selMode={noiseImpactSelMode}
          setSelMode={setNoiseImpactSelMode}
          selReference={noiseImpactSelReference}
          setSelReference={setNoiseImpactSelReference}
          selEnergyKj={noiseImpactSelEnergyKj}
          setSelEnergyKj={setNoiseImpactSelEnergyKj}
          selDiameterM={noiseImpactSelDiameterM}
          setSelDiameterM={setNoiseImpactSelDiameterM}
          selUsed={noiseImpactSelUsed}
          syncCalculation={noiseImpactSyncCalculation}
          onToggleSyncCalculation={toggleNoiseImpactSyncCalculation}
          nStrikesPerPile={noiseImpactNStrikesPerPile}
          setNStrikesPerPile={setNoiseImpactNStrikesPerPile}
          nPiles={noiseImpactNPiles}
          assessmentPeriodHours={noiseImpactAssessmentPeriodHours}
          mitigationSystem={noiseImpactMitigationSystem}
          setMitigationSystem={setNoiseImpactMitigationSystem}
          mitigationLevel={noiseImpactMitigationLevel}
          setMitigationLevel={setNoiseImpactMitigationLevel}
          running={noiseImpactRunning}
          error={noiseImpactError}
          onRun={handleRunNoiseImpact}
          onReset={resetNoiseImpactParams}
          onClose={() => setShowParamsPanel(false)}
        />
      </SidePanel>

      {/* Results modal */}
      {(showResults || closingResults) && regionStats && (
        <ResultsModal
          closing={closingResults}
          regionStats={regionStats}
          regionName={regionName}
          start={start}
          end={end}
          regionTime={regionTime}
          onClose={closeResults}
          onDownloadPlot={downloadPlot}
        />
      )}

      {/* Mooring popup */}
      {mooringPopup && (
        <MapPopup x={mooringPopup.x} y={mooringPopup.y} title={mooringPopup.mooring.name}>
          <PopupRow label="Latitude" labelWidth="w-20">{mooringPopup.mooring.lat.toFixed(4)}°N</PopupRow>
          <PopupRow label="Longitude" labelWidth="w-20">{mooringPopup.mooring.lon.toFixed(4)}°</PopupRow>
          <PopupRow label="Depth" labelWidth="w-20">{mooringPopup.mooring.depth}m</PopupRow>
          <PopupRow label="Deployed" labelWidth="w-20">{mooringPopup.mooring.deployment}</PopupRow>
          <PopupRow label="Recovered" labelWidth="w-20">{mooringPopup.mooring.recovery}</PopupRow>
        </MapPopup>
      )}

      {/* "No signal" popup while hovering a dashed line */}
      {noSignalHover && (
        <MapPopup x={noSignalHover.x} y={noSignalHover.y} title="No signal">
          <PopupRow label="Time">{formatTimeRange(noSignalHover.start, noSignalHover.end)} UTC</PopupRow>
          <PopupRow label="Length">{((noSignalHover.end - noSignalHover.start) / 3600).toFixed(1)} h</PopupRow>
          <PopupRow label="Distance">{noSignalHover.km} km, no pings heard</PopupRow>
        </MapPopup>
      )}

      {/* Noise-impact zone popup */}
      {zonePopup && noiseImpactResult && (() => {
        const zones = zonePopup.keys
          .map((key) => noiseImpactResult.zones.find((z) => zoneKey(z) === key))
          .filter((z) => z !== undefined);
        return zones.length > 0 && (
          <ZonePopup
            x={zonePopup.x}
            y={zonePopup.y}
            zones={zones}
            lon={zonePopup.lon}
            lat={zonePopup.lat}
            source={noiseImpactResult.source}
          />
        );
      })()}

      {/* Finished model runs popup (Scenario tab's "Show finished runs on map") */}
      {finishedRunsPopup && (
        <FinishedRunsPopup
          x={finishedRunsPopup.x}
          y={finishedRunsPopup.y}
          runs={finishedRunsPopup.runs}
          onPick={(run) => {
            applyNoiseImpactFinishedRun(run);
            setFinishedRunsPopup(null);
          }}
        />
      )}

      {/* Point popup */}
      {popup && (
        <MapPopup x={popup.x} y={popup.y} title={popup.isStart ? "Start" : popup.isEnd ? "End" : popup.source}>
          <PopupRow label="Time">{formatTime(popup.time)}</PopupRow>
          <PopupRow label="Latitude">{popup.lat?.toFixed(5)}°N</PopupRow>
          <PopupRow label="Longitude">{popup.lon?.toFixed(5)}°</PopupRow>
          <PopupRow label="Speed">{popup.sog != null ? `${popup.sog} kt` : "—"}</PopupRow>
          <PopupRow label="Course">{popup.cog != null ? `${popup.cog}°` : "—"}</PopupRow>
        </MapPopup>
      )}
    </div>
  );
}

export default ShipMap;
