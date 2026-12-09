import MapPopup from "../MapPopup";
import PopupRow from "../PopupRow";
import { formatLatLon } from "../../useNoiseImpact";
import type { NoiseImpactFinishedRun } from "../../useNoiseImpact";

// "Jan 15, 2022" (dates are days, so read and shown in UTC).
const formatDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

// The card shown when a finished run's dot is clicked (Scenario tab's
// "Show finished runs on map"): where it is, then the runs at that point,
// one per line.
// Clicking one fills in its settings, so its results are reused.
function FinishedRunsPopup({
  x,
  y,
  runs,
  onPick,
}: {
  x: number;
  y: number;
  runs: NoiseImpactFinishedRun[];
  onPick: (run: NoiseImpactFinishedRun) => void;
}) {
  return (
    <MapPopup x={x} y={y} selectable title={runs.length === 1 ? "Finished run here" : "Finished runs here"}>
      <PopupRow label="Latitude">{formatLatLon(runs[0].lat)}</PopupRow>
      <PopupRow label="Longitude">{formatLatLon(runs[0].lon)}</PopupRow>
      {runs.map((run) => (
        <button
          key={`${run.date}|${run.src_depth}|${run.src_freq}`}
          type="button"
          onClick={() => onPick(run)}
          className="block w-full text-left px-2 py-1 rounded-sm bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 cursor-pointer"
        >
          {formatDay(run.date)} · {run.src_depth} m · {run.src_freq} Hz
        </button>
      ))}
      <div className="text-[11px] text-slate-400 dark:text-slate-500 pt-0.5">
        {runs.length === 1 ? "Click to use these settings." : "Click one to use its settings."}
      </div>
    </MapPopup>
  );
}

export default FinishedRunsPopup;
