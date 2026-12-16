import { useCallback, useEffect, useRef, useState } from "react";
import { errorText, trashIcon } from "./FeedbackInbox";
import { STEP_LABELS, formatElapsed, formatLatLon } from "./useNoiseImpact";

// The Preset sites section of the Admin page's Model runs tab: the Scenario
// tab's Site list. A site's point, depth, frequency and date never change
// once it is added (so a name always means the same run); only its name can.
// For a new point or date, add a new site. See analysis/sound_model.py's
// preset functions.

const API = import.meta.env.VITE_API_URL ?? "";

interface PresetSite {
  name: string;
  lat: number;
  lon: number;
  src_depth: number;
  src_freq: number;
  date: string; // YYYY-MM-DD, the day of its model run
  // its model run's state: sound_model.py's run_status
  run: "ready" | "running" | "queued" | "failed" | "none";
  run_error: string | null;
  run_step: string | null; // while running: checks, seafloor, ocean or csnap
  // seconds it has been running or waiting, as the server saw it; null = unknown
  run_seconds: number | null;
}

interface NewSite {
  name: string;
  lat: string;
  lon: string;
  src_depth: string;
  src_freq: string;
  date: string;
  run: boolean;
}

// The days the model has ocean data for, and the Scenario tab's starting
// day (the date box starts there): /api/noise-impact/sites.
interface DateLimits {
  date_range: [string, string];
  default_date: string;
}

// "Jan 15, 2022" (dates are days, so read and shown in UTC)
const formatDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

// While a site's run is waiting or running, the list is asked again this often.
const POLL_MS = 3000;

const cols = "minmax(0,1fr) 5.5rem 5.5rem 4.5rem 5rem 7.5rem 7.5rem 9.5rem";

const pencilIcon = (
  <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </svg>
);

const iconButton =
  "w-[28px] h-[28px] inline-flex items-center justify-center rounded-md border border-slate-300 bg-white text-slate-500 transition disabled:opacity-40";
const inputClass =
  "w-full h-[30px] px-2 text-xs text-slate-700 bg-white border border-slate-300 rounded-md focus:outline-none focus:border-[#3d5a80]";
const smallButton = "px-2 py-0.5 rounded-md border border-slate-300 bg-white text-slate-600 text-xs font-medium hover:bg-slate-100 transition";

// The server's message for a refused change (FastAPI's "detail").
async function failText(r: Response, what: string): Promise<string> {
  try {
    const { detail } = await r.json();
    if (typeof detail === "string") return detail;
  } catch {
    // not JSON
  }
  return `Couldn't ${what} (${r.status}).`;
}

// The section: site list with rename, move to top, run and delete, plus an
// add form. Polls while a site's run is waiting or running.
function AdminPresetSites({
  password,
  onAuthFailed,
  onChanged,
}: {
  password: string;
  onAuthFailed: () => void;
  // the runs list below shows Preset tags and new runs, so it reloads
  onChanged: () => void;
}) {
  const [sites, setSites] = useState<PresetSite[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<NewSite | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ name: string; value: string } | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [limits, setLimits] = useState<DateLimits | null>(null);
  // when the list arrived, and a clock that ticks each second while a run
  // waits or runs, so their times count up between the 3 s reloads
  const [loadedAt, setLoadedAt] = useState(0);
  const [clock, setClock] = useState(0);
  // runs that were waiting or running at the last look, to see them finish
  const pending = useRef<Set<string>>(new Set());

  const show = useCallback(
    (list: PresetSite[]) => {
      const now = new Set(list.filter((s) => s.run === "running" || s.run === "queued").map((s) => s.name));
      const finished = [...pending.current].some((name) => !now.has(name));
      pending.current = now;
      setSites(list);
      setLoadedAt(Date.now());
      setClock(Date.now());
      if (finished) onChanged();
    },
    [onChanged],
  );

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${API}/api/preset-sites`, { headers: { "X-Inbox-Password": password } });
      if (r.status === 401) {
        onAuthFailed();
        return;
      }
      if (!r.ok) throw new Error(`Couldn't load the preset sites (${r.status}).`);
      show(await r.json());
    } catch (err) {
      setError(errorText(err));
    }
  }, [password, onAuthFailed, show]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    fetch(`${API}/api/noise-impact/sites`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: DateLimits | null) => data && setLimits(data))
      .catch(() => {});
  }, []);

  const anyPending = sites?.some((s) => s.run === "running" || s.run === "queued") ?? false;
  useEffect(() => {
    if (!anyPending) return;
    const id = window.setInterval(load, POLL_MS);
    const tick = window.setInterval(() => setClock(Date.now()), 1000);
    return () => {
      window.clearInterval(id);
      window.clearInterval(tick);
    };
  }, [anyPending, load]);

  useEffect(() => {
    if (!confirmDelete) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) setConfirmDelete(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmDelete, busy]);

  // POST a change; the answer is the whole new list. Returns the server's
  // message if it refused, null if it worked.
  async function change(path: string, body: object, what: string): Promise<string | null> {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`${API}/api/preset-sites${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Inbox-Password": password },
        body: JSON.stringify(body),
      });
      if (r.status === 401) {
        onAuthFailed();
        return null;
      }
      if (!r.ok) return await failText(r, what);
      const answer = await r.json();
      show(answer.sites);
      onChanged();
      if (answer.run_error) setError(`The site was added, but its model run didn't start: ${answer.run_error}`);
      return null;
    } catch (err) {
      return errorText(err);
    } finally {
      setBusy(false);
    }
  }

  async function addSite() {
    if (!adding) return;
    const raw = [adding.lat, adding.lon, adding.src_depth, adding.src_freq];
    if (!adding.name.trim() || raw.some((v) => v.trim() === "" || !Number.isFinite(Number(v)))) {
      setAddError("Fill in every box with a number.");
      return;
    }
    if (!adding.date) {
      setAddError("Pick a date.");
      return;
    }
    const [lat, lon, src_depth, src_freq] = raw.map(Number);
    const problem = await change(
      "",
      { name: adding.name, lat, lon, src_depth, src_freq, date: adding.date, run: adding.run },
      "add the site"
    );
    setAddError(problem);
    if (!problem) setAdding(null);
  }

  async function saveName() {
    if (!renaming) return;
    if (renaming.value.trim() === renaming.name) {
      setRenaming(null);
      return;
    }
    const problem = await change("/rename", { name: renaming.name, new_name: renaming.value }, "rename the site");
    setRenameError(problem);
    if (!problem) setRenaming(null);
  }

  async function simple(path: string, name: string, what: string) {
    const problem = await change(path, { name }, what);
    if (problem) setError(problem);
  }

  // " · m:ss" counting up from the server's time; "" when it isn't known
  function runTime(s: PresetSite): string {
    if (s.run_seconds === null) return "";
    return ` · ${formatElapsed(s.run_seconds * 1000 + Math.max(0, clock - loadedAt))}`;
  }

  function runCell(s: PresetSite) {
    if (s.run === "ready") return <span className="text-xs text-slate-500">Ready</span>;
    if (s.run === "running") {
      const step = STEP_LABELS[s.run_step ?? ""] ?? "starting";
      return (
        <span title={step[0].toUpperCase() + step.slice(1)} className="text-xs text-[#3d5a80] whitespace-nowrap cursor-help">
          Running{runTime(s)}
        </span>
      );
    }
    if (s.run === "queued") return <span className="text-xs text-[#3d5a80] whitespace-nowrap">Waiting{runTime(s)}</span>;
    return (
      <span className="flex items-center gap-2">
        {s.run === "failed" ? (
          <span title={s.run_error ?? undefined} className="text-xs text-red-600 cursor-help">
            Failed
          </span>
        ) : (
          <span className="text-xs text-slate-400">Not run</span>
        )}
        <button type="button" disabled={busy} onClick={() => simple("/run", s.name, "start the run")} className={smallButton}>
          Run
        </button>
      </span>
    );
  }

  return (
    <div className="mb-10">
      <div className="flex items-center justify-between gap-3 mb-3 min-h-[30px]">
        <h1 className="text-lg font-semibold text-slate-700">Preset sites</h1>
        <button
          type="button"
          disabled={adding !== null || sites === null || limits === null}
          onClick={() => {
            setAdding({ name: "", lat: "", lon: "", src_depth: "", src_freq: "", date: limits?.default_date ?? "", run: true });
            setAddError(null);
          }}
          className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-slate-600 text-xs font-medium hover:bg-slate-100 transition disabled:opacity-40"
        >
          + Add site
        </button>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg px-4 py-3 mb-4 text-xs text-slate-500">
        The Scenario tab's Site list. Only the name can be changed; for a new point or date, add a new site. Their
        runs are kept until the site is deleted.
      </div>

      {error && <p className="text-sm text-red-600 mb-3">{error}</p>}

      {sites === null ? (
        !error && <p className="text-sm text-slate-500">Loading…</p>
      ) : (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div
            className="grid gap-x-3 px-4 py-2 border-b border-slate-200 text-xs font-semibold text-slate-500 bg-slate-50"
            style={{ gridTemplateColumns: cols }}
          >
            <span>Name</span>
            <span>Latitude</span>
            <span>Longitude</span>
            <span>Depth</span>
            <span>Frequency</span>
            <span>Date</span>
            <span>Model run</span>
            <span />
          </div>

          {sites.length === 0 && !adding && (
            <p className="px-4 py-3 text-sm text-slate-500">No preset sites. The Scenario tab opens on a custom point.</p>
          )}

          {sites.map((s, i) => {
            const isRenaming = renaming?.name === s.name;
            return (
              <div key={s.name} className="border-b border-slate-100 last:border-b-0">
                <div
                  className={`grid gap-x-3 items-center px-4 text-sm text-slate-700 ${isRenaming ? "py-2 bg-slate-50" : "py-2.5"}`}
                  style={{ gridTemplateColumns: cols }}
                >
                  {isRenaming ? (
                    <input
                      autoFocus
                      aria-label={`New name for ${s.name}`}
                      value={renaming.value}
                      maxLength={40}
                      onChange={(e) => setRenaming({ name: s.name, value: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") saveName();
                        if (e.key === "Escape") setRenaming(null);
                      }}
                      className={inputClass}
                    />
                  ) : (
                    <span className="font-medium truncate" title={s.name}>
                      {s.name}
                      {i === 0 && (
                        <span className="ml-1.5 inline-block text-[11px] font-semibold px-1.5 py-0.5 rounded bg-[#e0e7f1] text-[#3d5a80]">
                          Opens first
                        </span>
                      )}
                    </span>
                  )}
                  <span>{formatLatLon(s.lat)}</span>
                  <span>{formatLatLon(s.lon)}</span>
                  <span>{s.src_depth} m</span>
                  <span>{s.src_freq} Hz</span>
                  <span className="whitespace-nowrap">{formatDay(s.date)}</span>
                  {runCell(s)}
                  {isRenaming ? (
                    <span className="flex gap-2 justify-end items-center">
                      <button type="button" onClick={() => setRenaming(null)} className="text-xs text-slate-500 underline hover:text-slate-700">
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={saveName}
                        className="px-2.5 py-1 rounded-md bg-[#3d5a80] text-white text-xs font-medium hover:bg-[#324a69] transition disabled:opacity-60"
                      >
                        Save
                      </button>
                    </span>
                  ) : (
                    <span className="flex gap-2 justify-end items-center">
                      {i > 0 && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => simple("/first", s.name, "move the site")}
                          className="text-xs text-slate-500 underline whitespace-nowrap hover:text-slate-700"
                        >
                          Open first
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        title="Rename"
                        aria-label={`Rename ${s.name}`}
                        onClick={() => {
                          setRenaming({ name: s.name, value: s.name });
                          setRenameError(null);
                        }}
                        className={`${iconButton} hover:text-slate-700 hover:bg-slate-100`}
                      >
                        {pencilIcon}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        title="Delete"
                        aria-label={`Delete ${s.name}`}
                        onClick={() => setConfirmDelete(s.name)}
                        className={`${iconButton} hover:text-red-600 hover:border-red-300 hover:bg-red-50`}
                      >
                        {trashIcon}
                      </button>
                    </span>
                  )}
                </div>
                {isRenaming && renameError && <p className="px-4 pb-2 text-xs text-red-600 bg-slate-50">{renameError}</p>}
              </div>
            );
          })}

          {adding && (
            <div className="bg-slate-50 border-t border-slate-100">
              <div className="grid gap-x-3 items-center px-4 py-2 text-sm" style={{ gridTemplateColumns: cols }}>
                <input
                  autoFocus
                  aria-label="Name"
                  placeholder="Name"
                  maxLength={40}
                  value={adding.name}
                  onChange={(e) => setAdding({ ...adding, name: e.target.value })}
                  className={inputClass}
                />
                {(["lat", "lon", "src_depth", "src_freq"] as const).map((key) => (
                  <input
                    key={key}
                    aria-label={{ lat: "Latitude", lon: "Longitude", src_depth: "Depth (m)", src_freq: "Frequency (Hz)" }[key]}
                    placeholder={{ lat: "Lat", lon: "Lon", src_depth: "m", src_freq: "Hz" }[key]}
                    inputMode="decimal"
                    value={adding[key]}
                    onChange={(e) => setAdding({ ...adding, [key]: e.target.value })}
                    onKeyDown={(e) => e.key === "Enter" && addSite()}
                    className={inputClass}
                  />
                ))}
                <input
                  type="date"
                  aria-label="Date"
                  required
                  min={limits?.date_range[0]}
                  max={limits?.date_range[1]}
                  value={adding.date}
                  onChange={(e) => setAdding({ ...adding, date: e.target.value })}
                  onKeyDown={(e) => e.key === "Enter" && addSite()}
                  className={inputClass}
                />
                <label className="flex items-center gap-1.5 text-xs text-slate-600 whitespace-nowrap cursor-pointer">
                  <input
                    type="checkbox"
                    checked={adding.run}
                    onChange={(e) => setAdding({ ...adding, run: e.target.checked })}
                    className="accent-[#3d5a80]"
                  />
                  Run model now
                </label>
                <span className="flex gap-2 justify-end items-center">
                  <button type="button" onClick={() => setAdding(null)} className="text-xs text-slate-500 underline hover:text-slate-700">
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={addSite}
                    className="px-2.5 py-1 rounded-md bg-[#3d5a80] text-white text-xs font-medium hover:bg-[#324a69] transition disabled:opacity-60"
                  >
                    Add
                  </button>
                </span>
              </div>
              {addError && <p className="px-4 pb-2 text-xs text-red-600">{addError}</p>}
            </div>
          )}
        </div>
      )}

      {confirmDelete && (
        <div
          onClick={() => !busy && setConfirmDelete(null)}
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-site-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl shadow-xl w-[420px] max-w-full p-5"
          >
            <h2 id="delete-site-title" className="text-base font-semibold text-slate-700 mb-1.5">
              Delete the preset site "{confirmDelete}"?
            </h2>
            <p className="text-[13px] text-slate-500 mb-3">
              It will no longer be in the Scenario tab's Site list. Its model run moves to the list below and is
              deleted after 90 days without use.
            </p>
            <div className="flex justify-end gap-2 mt-4">
              <button
                type="button"
                autoFocus
                disabled={busy}
                onClick={() => setConfirmDelete(null)}
                className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-slate-600 text-xs font-medium hover:bg-slate-100 transition disabled:opacity-60"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  await simple("/delete", confirmDelete, "delete the site");
                  setConfirmDelete(null);
                }}
                className="px-3 py-1.5 rounded-md bg-red-600 text-white text-xs font-medium hover:bg-red-700 transition disabled:opacity-60"
              >
                {busy ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default AdminPresetSites;
