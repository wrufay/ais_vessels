import { useCallback, useEffect, useState } from "react";
import AdminPresetSites from "./AdminPresetSites";
import { errorText, trashIcon } from "./FeedbackInbox";
import { formatLatLon } from "./useNoiseImpact";

// The Model runs tab of the Admin page -- every saved sound model run
// (finished or failed), so old ones can be deleted to free disk space.
// Deleting removes both copies of a run (see analysis/sound_model.py's
// delete_runs); a deleted run can be made again from the Scenario tab.
// The Preset sites section above the list is AdminPresetSites.

const API = import.meta.env.VITE_API_URL ?? "";

interface ModelRun {
  id: string;
  lat: number;
  lon: number;
  date: string; // YYYY-MM-DD
  src_depth: number;
  src_freq: number;
  state: "done" | "failed";
  made: string | null; // server time, YYYY-MM-DDTHH:MM:SS
  size_bytes: number;
  preset: string | null;
  last_used: number | null; // Unix time; null until the runner starts the clock
  delete_at: number | null; // Unix time the runner deletes it for age; null = never
}

// A "days left" tag shows this close to the clean-up by age.
const SOON_DAYS = 14;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "Jan 15, 2022"
function formatDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

// "Dec 3, 2026 14:58", as the server wrote it
function formatMade(made: string | null): string {
  if (!made) return "—";
  const [day, time] = made.split("T");
  return `${formatDay(day)} ${time.slice(0, 5)}`;
}

function formatSize(bytes: number): string {
  const mb = bytes / 2 ** 20;
  return mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(mb))} MB`;
}

// "Dec 9, 2026", in the viewer's time
function formatDate(unix: number): string {
  const d = new Date(unix * 1000);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

// Whole days until the clean-up by age deletes the run, at least 1
const daysLeft = (r: ModelRun) =>
  r.delete_at === null ? null : Math.max(1, Math.ceil((r.delete_at - Date.now() / 1000) / 86400));

const totalBytes = (runs: ModelRun[]) => runs.reduce((sum, r) => sum + r.size_bytes, 0);

const settingsText = (r: ModelRun) => `${formatDay(r.date)} · ${r.src_depth} m · ${r.src_freq} Hz`;

function AdminModelRuns({ password, onAuthFailed }: { password: string; onAuthFailed: () => void }) {
  const [runs, setRuns] = useState<ModelRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // delete mode (opened with the trash-can button): ticked ids, and whether
  // the confirmation box is up
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // bumped when the preset sites change, to load the list again
  const [reloads, setReloads] = useState(0);
  const reload = useCallback(() => setReloads((n) => n + 1), []);

  useEffect(() => {
    setError(null);
    fetch(`${API}/api/model-runs`, { headers: { "X-Inbox-Password": password } })
      .then(async (r) => {
        if (r.status === 401) {
          onAuthFailed();
          return;
        }
        if (!r.ok) throw new Error(`Couldn't load the model runs (${r.status}).`);
        setRuns(await r.json());
      })
      .catch((err) => setError(errorText(err)));
  }, [password, onAuthFailed, reloads]);

  useEffect(() => {
    if (!confirming) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !deleting) setConfirming(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirming, deleting]);

  function togglePicked(id: string) {
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function stopSelecting() {
    setSelecting(false);
    setPicked(new Set());
    setConfirming(false);
  }

  async function deletePicked() {
    setDeleting(true);
    setError(null);
    try {
      const r = await fetch(`${API}/api/model-runs/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Inbox-Password": password },
        body: JSON.stringify({ ids: [...picked] }),
      });
      if (r.status === 401) {
        onAuthFailed();
        return;
      }
      if (!r.ok) throw new Error(`Couldn't delete the model runs (${r.status}).`);
      const { deleted }: { deleted: string[] } = await r.json();
      const gone = new Set(deleted);
      setRuns((cur) => cur?.filter((run) => !gone.has(run.id)) ?? cur);
      // A run that started again since the list was loaded is skipped.
      if (deleted.length < picked.size) {
        setError("Some runs weren't deleted: they are running again or already gone. Reload to see.");
      }
      stopSelecting();
    } catch (err) {
      setConfirming(false);
      setError(errorText(err));
    } finally {
      setDeleting(false);
    }
  }

  if (runs === null) {
    return (
      <div className={`h-full flex items-center justify-center text-sm ${error ? "text-red-600" : "text-slate-500"}`}>
        {error ?? "Loading…"}
      </div>
    );
  }

  const pickedRuns = runs.filter((r) => picked.has(r.id));
  const cols = `${selecting ? "1.25rem " : ""}5.5rem 5.5rem 6.5rem 4rem 4.5rem 4.5rem minmax(0,1fr) 6.5rem 6rem`;

  return (
    <div className="w-full h-full overflow-y-auto bg-slate-50">
      <div className="max-w-5xl mx-auto px-4 py-8">
        <AdminPresetSites password={password} onAuthFailed={onAuthFailed} onChanged={reload} />
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4 min-h-[30px]">
          <h1 className="text-lg font-semibold text-slate-700">Model runs</h1>
          {!selecting ? (
            <div className="flex items-center gap-3">
              <span className="text-sm text-slate-500">
                {runs.length} run{runs.length === 1 ? "" : "s"} · {formatSize(totalBytes(runs))}
              </span>
              {runs.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelecting(true)}
                  title="Delete model runs"
                  aria-label="Delete model runs"
                  className="w-[30px] h-[30px] inline-flex items-center justify-center rounded-md border border-slate-300 bg-white text-slate-500 hover:text-red-600 hover:border-red-300 hover:bg-red-50 transition"
                >
                  {trashIcon}
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => setPicked(picked.size === runs.length ? new Set() : new Set(runs.map((r) => r.id)))}
                className="text-xs text-slate-500 underline hover:text-slate-700"
              >
                {picked.size === runs.length ? "Clear selection" : "Select all"}
              </button>
              <span className="text-sm text-slate-500">
                {picked.size} selected{picked.size > 0 && ` · ${formatSize(totalBytes(pickedRuns))}`}
              </span>
              <button
                type="button"
                onClick={stopSelecting}
                className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-slate-600 text-xs font-medium hover:bg-slate-100 transition"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={picked.size === 0}
                onClick={() => setConfirming(true)}
                className="px-3 py-1.5 rounded-md bg-red-600 text-white text-xs font-medium hover:bg-red-700 transition disabled:opacity-40 disabled:hover:bg-red-600"
              >
                Delete selected{picked.size > 0 && ` (${picked.size})`}
              </button>
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-lg px-4 py-3 mb-4 text-xs text-slate-500">
          Saved sound model results, newest first. Runs not used for 90 days are deleted automatically, except
          presets. Runs that are waiting or running can't be deleted.
        </div>

        {error && <p className="text-sm text-red-600 mb-3">{error}</p>}

        {runs.length === 0 ? (
          <p className="text-sm text-slate-500">No saved model runs.</p>
        ) : (
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div
              className="grid gap-x-4 px-4 py-2 border-b border-slate-200 text-xs font-semibold text-slate-500 bg-slate-50"
              style={{ gridTemplateColumns: cols }}
            >
              {selecting && <span />}
              <span>Latitude</span>
              <span>Longitude</span>
              <span>Day</span>
              <span>Depth</span>
              <span>Frequency</span>
              <span>Size</span>
              <span>Made</span>
              <span>Last used</span>
              <span />
            </div>
            {runs.map((r) => {
              const isPicked = picked.has(r.id);
              const left = daysLeft(r);
              const soon = left !== null && left <= SOON_DAYS;
              const deleteNote = r.delete_at === null ? undefined : `Deleted on ${formatDate(r.delete_at)} if not used`;
              return (
                <div
                  key={r.id}
                  // in delete mode the whole row ticks its checkbox
                  onClick={selecting ? (e) => !(e.target as HTMLElement).closest("input") && togglePicked(r.id) : undefined}
                  className={`grid gap-x-4 items-center px-4 py-2.5 border-b border-slate-100 last:border-b-0 text-sm text-slate-700 ${
                    selecting ? "cursor-pointer" : ""
                  } ${isPicked ? "bg-red-50" : ""}`}
                  style={{ gridTemplateColumns: cols }}
                >
                  {selecting && (
                    <input
                      type="checkbox"
                      aria-label={`Select the run at ${formatLatLon(r.lat)}, ${formatLatLon(r.lon)}, ${settingsText(r)}`}
                      checked={isPicked}
                      onChange={() => togglePicked(r.id)}
                      className="w-4 h-4 accent-red-600 cursor-pointer"
                    />
                  )}
                  <span>{formatLatLon(r.lat)}</span>
                  <span>{formatLatLon(r.lon)}</span>
                  <span>{formatDay(r.date)}</span>
                  <span>{r.src_depth} m</span>
                  <span>{r.src_freq} Hz</span>
                  <span>{formatSize(r.size_bytes)}</span>
                  <span className="text-xs text-slate-400 whitespace-nowrap">{formatMade(r.made)}</span>
                  <span
                    className={`text-xs whitespace-nowrap ${soon && r.state === "done" ? "text-amber-700" : "text-slate-400"}`}
                  >
                    {r.state === "done" && r.last_used !== null ? formatDate(r.last_used) : "—"}
                  </span>
                  <span>
                    {r.state === "failed" ? (
                      <span
                        title={r.delete_at === null ? undefined : `Deleted on ${formatDate(r.delete_at)}`}
                        className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-red-100 text-red-700"
                      >
                        Failed
                      </span>
                    ) : r.preset ? (
                      <span
                        title={r.preset}
                        className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-[#e0e7f1] text-[#3d5a80]"
                      >
                        Preset
                      </span>
                    ) : soon ? (
                      <span
                        title={deleteNote}
                        className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-amber-100 text-amber-700 whitespace-nowrap"
                      >
                        {left} day{left === 1 ? "" : "s"} left
                      </span>
                    ) : null}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {confirming && (
        <div
          onClick={() => !deleting && setConfirming(false)}
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-runs-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl shadow-xl w-[420px] max-w-full p-5"
          >
            <h2 id="delete-runs-title" className="text-base font-semibold text-slate-700 mb-1.5">
              Delete {picked.size} model run{picked.size === 1 ? "" : "s"}?
            </h2>
            <p className="text-[13px] text-slate-500 mb-3">
              These will be removed from the server ({formatSize(totalBytes(pickedRuns))}):
            </p>
            <ul className="list-disc pl-7 pr-3 py-2 mb-3 bg-slate-50 border border-slate-200 rounded-md text-[13px] text-slate-700 max-h-36 overflow-y-auto space-y-1">
              {pickedRuns.map((r) => (
                <li key={r.id}>
                  <span className="font-semibold">
                    {formatLatLon(r.lat)}, {formatLatLon(r.lon)}
                  </span>{" "}
                  <span className="text-slate-400">— {settingsText(r)}</span>
                </li>
              ))}
            </ul>
            <p className="text-[13px] text-red-700 font-medium">
              This can't be undone. A deleted run can be made again from the Scenario tab.
            </p>
            <div className="flex justify-end gap-2 mt-4">
              <button
                type="button"
                autoFocus
                disabled={deleting}
                onClick={() => setConfirming(false)}
                className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-slate-600 text-xs font-medium hover:bg-slate-100 transition disabled:opacity-60"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={deletePicked}
                className="px-3 py-1.5 rounded-md bg-red-600 text-white text-xs font-medium hover:bg-red-700 transition disabled:opacity-60"
              >
                {deleting ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default AdminModelRuns;
