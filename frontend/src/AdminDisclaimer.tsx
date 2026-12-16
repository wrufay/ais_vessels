import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { DisclaimerCard } from "./components/Disclaimer";
import { DEFAULT_TEXTS, renderMarkdown, type SiteTexts } from "./content/markdown";
import { errorText, trashIcon } from "./FeedbackInbox";

// The Admin page's Disclaimer tab: edit the disclaimer popup and About page
// texts (markdown) with a live preview, save them, put back an earlier
// version, and delete old versions (never the current one). Each save is a
// new row on the server (main.py, site_texts), shown on the map and the About
// page at once; live and preview share the database, so they share the texts.
// Saving either text changes the version (content/markdown.ts), so everyone
// sees the popup again. The reset button does the same without a new text.

const API = import.meta.env.VITE_API_URL ?? "";

type Name = keyof SiteTexts;

interface SavedText {
  id: number;
  text: string;
  saved_at: string; // ISO time
}

// newest first; the first is the one shown. Empty = never saved (built-in text)
type History = Record<Name, SavedText[]>;

// the newest "ask everyone again" click; null = never
type Reset = { id: number; reset_at: string } | null;

const NAMES: { value: Name; label: string }[] = [
  { value: "disclaimer", label: "Popup" },
  { value: "about", label: "About page" },
];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatSaved(iso: string): string {
  const d = new Date(iso);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()} ${hh}:${mm}`;
}

function AdminDisclaimer({ password, onAuthFailed }: { password: string; onAuthFailed: () => void }) {
  const [history, setHistory] = useState<History | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState<Name>("disclaimer");
  // the text being edited, per text; null = not edited (the saved one)
  const [drafts, setDrafts] = useState<Record<Name, string | null>>({ disclaimer: null, about: null });
  const [showHistory, setShowHistory] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reloads, setReloads] = useState(0);
  // deleting old versions: tick boxes shown, which are ticked, the check box
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [lastReset, setLastReset] = useState<Reset>(null);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const previewRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setError(null);
    fetch(`${API}/api/admin/site-texts`, { headers: { "X-Inbox-Password": password }, cache: "no-store" })
      .then(async (r) => {
        if (r.status === 401) {
          onAuthFailed();
          return;
        }
        if (!r.ok) throw new Error(`Couldn't load the texts (${r.status}).`);
        const data: History & { reset: Reset } = await r.json();
        setHistory({ disclaimer: data.disclaimer, about: data.about });
        setLastReset(data.reset);
      })
      .catch((err) => setError(errorText(err)));
  }, [password, onAuthFailed, reloads]);

  const savedText = useCallback(
    (n: Name) => history?.[n][0]?.text ?? DEFAULT_TEXTS[n],
    [history]
  );
  const isChanged = useCallback(
    (n: Name) => drafts[n] !== null && drafts[n] !== savedText(n),
    [drafts, savedText]
  );
  const text = drafts[name] ?? savedText(name);
  const html = useMemo(() => renderMarkdown(text), [text]);
  const changed = isChanged(name);
  const anyChanged = isChanged("disclaimer") || isChanged("about");

  // the browser asks before leaving or reloading with unsaved changes
  useEffect(() => {
    if (!anyChanged) return;
    const onLeave = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, [anyChanged]);

  useEffect(() => {
    if (!confirming) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) setConfirming(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirming, saving]);

  useEffect(() => {
    if (!confirmingDelete) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !deleting) setConfirmingDelete(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmingDelete, deleting]);

  useEffect(() => {
    if (!confirmingReset) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !resetting) setConfirmingReset(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmingReset, resetting]);

  // switching text or closing the list ends deleting
  useEffect(() => {
    setSelecting(false);
    setPicked(new Set());
  }, [name, showHistory]);

  function togglePicked(id: number) {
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
  }

  async function deletePicked() {
    setDeleting(true);
    setError(null);
    try {
      const r = await fetch(`${API}/api/admin/site-texts/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Inbox-Password": password },
        body: JSON.stringify({ ids: [...picked] }),
      });
      if (r.status === 401) {
        onAuthFailed();
        return;
      }
      if (!r.ok) throw new Error(`Couldn't delete the versions (${r.status}).`);
      const { deleted }: { deleted: number[] } = await r.json();
      const gone = new Set(deleted);
      setHistory((cur) => cur && { ...cur, [name]: cur[name].filter((s) => !gone.has(s.id)) });
      if (deleted.length < picked.size) setError("Some versions weren't deleted. The current one can't be.");
      stopSelecting();
      setReloads((n) => n + 1);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setDeleting(false);
      setConfirmingDelete(false);
    }
  }

  async function resetPopup() {
    setResetting(true);
    setError(null);
    try {
      const r = await fetch(`${API}/api/admin/disclaimer-reset`, {
        method: "POST",
        headers: { "X-Inbox-Password": password },
      });
      if (r.status === 401) {
        onAuthFailed();
        return;
      }
      if (!r.ok) throw new Error(`Couldn't reset the popup (${r.status}).`);
      setLastReset(await r.json());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setResetting(false);
      setConfirmingReset(false);
    }
  }

  function setDraft(value: string | null) {
    setDrafts((cur) => ({ ...cur, [name]: value }));
  }

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const r = await fetch(`${API}/api/admin/site-texts`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Inbox-Password": password },
        body: JSON.stringify({ name, text }),
      });
      if (r.status === 401) {
        onAuthFailed();
        return;
      }
      if (!r.ok) throw new Error(`Couldn't save the text (${r.status}).`);
      const saved: { id: number; saved_at: string } = await r.json();
      // show the new version right away; the reload below confirms it
      setHistory((cur) => cur && { ...cur, [name]: [{ ...saved, text }, ...cur[name]] });
      setDraft(null);
      setReloads((n) => n + 1);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
      setConfirming(false);
    }
  }

  // [1]-style links jump within the preview; the page's own address (which
  // picks the Admin tab) must not change
  function onPreviewClick(e: MouseEvent) {
    const link = (e.target as HTMLElement).closest("a");
    const href = link?.getAttribute("href") ?? "";
    if (!href.startsWith("#")) return;
    e.preventDefault();
    previewRef.current?.querySelector(`[id="${CSS.escape(href.slice(1))}"]`)?.scrollIntoView({ block: "nearest" });
  }

  const saves = history?.[name] ?? [];
  // every version but the current one can be deleted
  const deletable = saves.slice(1);
  const pickedSaves = saves.filter((s) => picked.has(s.id));
  const missingLink = name === "disclaimer" && !text.includes("](/about)");
  const label = NAMES.find((n) => n.value === name)!.label;

  return (
    <div className="w-full h-full overflow-y-auto bg-slate-50">
      <div className="max-w-6xl mx-auto px-4 py-8">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4 min-h-[30px]">
          <div className="flex items-center gap-4">
            <h1 className="text-lg font-semibold text-slate-700">Disclaimer</h1>
            <div className="inline-flex rounded-md border border-slate-300 bg-white p-0.5 text-xs">
              {NAMES.map((n) => (
                <button
                  key={n.value}
                  type="button"
                  onClick={() => setName(n.value)}
                  aria-pressed={name === n.value}
                  className={`px-3 py-1 rounded transition ${
                    name === n.value ? "bg-[#3d5a80] text-white" : "text-slate-600 hover:bg-slate-100"
                  }`}
                >
                  {n.label}
                  {n.value !== name && isChanged(n.value) && (
                    <span className="ml-1 text-amber-600" title="Unsaved changes">•</span>
                  )}
                </button>
              ))}
            </div>
          </div>
          {history && (
            <span className="text-sm text-slate-500">
              {saves.length ? `Last saved ${formatSaved(saves[0].saved_at)}` : "Built-in text, not saved yet"}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-slate-200 rounded-lg px-4 py-2 mb-4 min-h-[48px] text-xs text-slate-500">
          <span>Saving shows the popup again to everyone, once. Live and preview use the same text.</span>
          {history && (
            <div className="flex items-center gap-3">
              {lastReset && <span>Everyone asked again {formatSaved(lastReset.reset_at)}</span>}
              <button
                type="button"
                onClick={() => setConfirmingReset(true)}
                title="Ask everyone to agree again"
                aria-label="Ask everyone to agree again"
                className="w-[30px] h-[30px] inline-flex items-center justify-center rounded-md border border-slate-300 bg-white text-slate-500 hover:text-[#3d5a80] hover:bg-slate-100 transition"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                </svg>
              </button>
            </div>
          )}
        </div>

        {error && <p className="text-sm text-red-600 mb-3">{error}</p>}

        {!history ? (
          !error && <p className="text-sm text-slate-500">Loading…</p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-4">
              <div className="flex flex-col min-w-0">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs font-semibold text-slate-500">Text (markdown)</span>
                  {changed && <span className="text-xs font-medium text-amber-700">Unsaved changes</span>}
                </div>
                <textarea
                  value={text}
                  onChange={(e) => setDraft(e.target.value)}
                  spellCheck={false}
                  aria-label={`${label} text`}
                  className="h-[440px] w-full resize-none rounded-lg border border-slate-300 bg-white p-3 font-mono text-[12px] leading-[1.55] text-slate-700 focus:outline-none focus:border-[#3d5a80]"
                />
                {missingLink && (
                  <p className="mt-2 text-xs text-amber-700">
                    No link to the About page. Keep <code className="font-mono">[here](/about)</code> in the last line.
                  </p>
                )}
              </div>
              <div className="flex flex-col min-w-0">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs font-semibold text-slate-500">Preview</span>
                </div>
                <div
                  ref={previewRef}
                  onClick={onPreviewClick}
                  className={`h-[440px] rounded-lg border border-slate-200 overflow-y-auto ${
                    name === "disclaimer" ? "bg-slate-400/40 p-4" : "bg-slate-50 dark:bg-slate-950"
                  }`}
                >
                  {name === "disclaimer" ? (
                    <DisclaimerCard html={html} preview />
                  ) : (
                    <article
                      className="md-page px-6 pt-6 pb-10 font-inter"
                      dangerouslySetInnerHTML={{ __html: html }}
                    />
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 mt-4">
              {saves.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setShowHistory((s) => !s)}
                  aria-expanded={showHistory}
                  className="text-xs text-slate-500 underline hover:text-slate-700"
                >
                  Saved versions ({saves.length})
                </button>
              ) : (
                <span />
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setDraft(null)}
                  disabled={!changed || saving}
                  className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-slate-600 text-xs font-medium hover:bg-slate-100 transition disabled:opacity-40 disabled:hover:bg-white"
                >
                  Undo changes
                </button>
                <button
                  type="button"
                  onClick={() => setConfirming(true)}
                  disabled={!changed || !text.trim() || saving}
                  className="px-3 py-1.5 rounded-md bg-[#3d5a80] text-white text-xs font-medium hover:bg-[#2e4460] transition disabled:opacity-40 disabled:hover:bg-[#3d5a80]"
                >
                  Save
                </button>
              </div>
            </div>

            {showHistory && saves.length > 0 && (
              <div className="mt-3">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-2 min-h-[30px]">
                  <span className="text-xs text-slate-500">Newest first. The current version can't be deleted.</span>
                  {!selecting ? (
                    deletable.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelecting(true)}
                        title="Delete saved versions"
                        aria-label="Delete saved versions"
                        className="w-[30px] h-[30px] inline-flex items-center justify-center rounded-md border border-slate-300 bg-white text-slate-500 hover:text-red-600 hover:border-red-300 hover:bg-red-50 transition"
                      >
                        {trashIcon}
                      </button>
                    )
                  ) : (
                    <div className="flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        onClick={() =>
                          setPicked(picked.size === deletable.length ? new Set() : new Set(deletable.map((s) => s.id)))
                        }
                        className="text-xs text-slate-500 underline hover:text-slate-700"
                      >
                        {picked.size === deletable.length ? "Clear selection" : "Select all"}
                      </button>
                      <span className="text-sm text-slate-500">{picked.size} selected</span>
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
                        onClick={() => setConfirmingDelete(true)}
                        className="px-3 py-1.5 rounded-md bg-red-600 text-white text-xs font-medium hover:bg-red-700 transition disabled:opacity-40 disabled:hover:bg-red-600"
                      >
                        Delete selected{picked.size > 0 && ` (${picked.size})`}
                      </button>
                    </div>
                  )}
                </div>
                <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                  <div
                    className={`grid gap-x-4 px-4 py-2 border-b border-slate-200 text-xs font-semibold text-slate-500 bg-slate-50 ${
                      selecting ? "grid-cols-[24px_200px_1fr_auto]" : "grid-cols-[200px_1fr_auto]"
                    }`}
                  >
                    {selecting && <span />}
                    <span>Saved</span>
                    <span>Length</span>
                    <span />
                  </div>
                  {saves.map((s, i) => {
                    const current = i === 0;
                    const isPicked = picked.has(s.id);
                    return (
                      <div
                        key={s.id}
                        // in delete mode the whole row ticks its box
                        onClick={
                          selecting && !current
                            ? (e) => !(e.target as HTMLElement).closest("input") && togglePicked(s.id)
                            : undefined
                        }
                        className={`grid gap-x-4 items-center px-4 py-2 border-b last:border-b-0 border-slate-100 ${
                          selecting ? "grid-cols-[24px_200px_1fr_auto]" : "grid-cols-[200px_1fr_auto]"
                        } ${selecting && !current ? "cursor-pointer" : ""} ${isPicked ? "bg-red-50" : ""}`}
                      >
                        {selecting &&
                          (current ? (
                            <span />
                          ) : (
                            <input
                              type="checkbox"
                              aria-label={`Select the version saved ${formatSaved(s.saved_at)}`}
                              checked={isPicked}
                              onChange={() => togglePicked(s.id)}
                              className="w-4 h-4 accent-red-600 cursor-pointer"
                            />
                          ))}
                        <span className="text-xs text-slate-500 whitespace-nowrap">
                          {formatSaved(s.saved_at)}
                          {current && (
                            <span className="ml-1.5 inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">
                              current
                            </span>
                          )}
                        </span>
                        <span className="text-xs text-slate-600">{s.text.length.toLocaleString("en-CA")} characters</span>
                        {current || selecting ? (
                          <span />
                        ) : (
                          <button
                            type="button"
                            onClick={() => setDraft(s.text)}
                            title="Put this version in the editor; Save to use it"
                            className="px-2.5 py-1 rounded-md border border-slate-300 bg-white text-slate-600 text-xs font-medium hover:bg-slate-100 transition"
                          >
                            Restore
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {confirmingDelete && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
          onClick={() => !deleting && setConfirmingDelete(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-versions-title"
            className="bg-white rounded-xl shadow-xl w-[420px] max-w-full p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="delete-versions-title" className="text-base font-semibold text-slate-700 mb-1.5">
              Delete {pickedSaves.length} saved version{pickedSaves.length === 1 ? "" : "s"}?
            </h2>
            <p className="text-[13px] text-slate-500 mb-3">
              These saved versions of the {name === "disclaimer" ? "popup" : "About page"} text will be deleted:
            </p>
            <ul className="list-disc pl-7 pr-3 py-2 mb-3 bg-slate-50 border border-slate-200 rounded-md text-[13px] text-slate-700 max-h-36 overflow-y-auto space-y-1">
              {pickedSaves.map((s) => (
                <li key={s.id}>
                  <span className="font-semibold">{formatSaved(s.saved_at)}</span>{" "}
                  <span className="text-slate-400">— {s.text.length.toLocaleString("en-CA")} characters</span>
                </li>
              ))}
            </ul>
            <p className="text-[13px] text-red-700 font-medium">This can't be undone. The text on the site doesn't change.</p>
            <div className="flex justify-end gap-2 mt-4">
              <button
                type="button"
                onClick={() => setConfirmingDelete(false)}
                disabled={deleting}
                className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-slate-600 text-xs font-medium hover:bg-slate-100 transition disabled:opacity-60"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={deletePicked}
                disabled={deleting}
                className="px-3 py-1.5 rounded-md bg-red-600 text-white text-xs font-medium hover:bg-red-700 transition disabled:opacity-60"
              >
                {deleting ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmingReset && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
          onClick={() => !resetting && setConfirmingReset(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="reset-popup-title"
            className="bg-white rounded-xl shadow-xl w-[420px] max-w-full p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="reset-popup-title" className="text-base font-semibold text-slate-700 mb-1.5">
              Ask everyone to agree again?
            </h2>
            <p className="text-[13px] text-slate-500 mb-3">
              Everyone sees the popup again the next time they open the map, including people who already agreed.
              The text doesn't change.
            </p>
            <div className="flex justify-end gap-2 mt-4">
              <button
                type="button"
                onClick={() => setConfirmingReset(false)}
                disabled={resetting}
                className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-slate-600 text-xs font-medium hover:bg-slate-100 transition disabled:opacity-60"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={resetPopup}
                disabled={resetting}
                autoFocus
                className="px-3 py-1.5 rounded-md bg-[#3d5a80] text-white text-xs font-medium hover:bg-[#2e4460] transition disabled:opacity-60"
              >
                {resetting ? "Asking…" : "Ask again"}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirming && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
          onClick={() => !saving && setConfirming(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="save-text-title"
            className="bg-white rounded-xl shadow-xl w-[420px] max-w-full p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="save-text-title" className="text-base font-semibold text-slate-700 mb-1.5">
              Save the {name === "disclaimer" ? "popup" : "About page"} text?
            </h2>
            <p className="text-[13px] text-slate-500 mb-3">
              Everyone sees the popup again the next time they open the map.
            </p>
            <div className="flex justify-end gap-2 mt-4">
              <button
                type="button"
                onClick={() => setConfirming(false)}
                disabled={saving}
                className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-slate-600 text-xs font-medium hover:bg-slate-100 transition disabled:opacity-60"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={save}
                disabled={saving}
                autoFocus
                className="px-3 py-1.5 rounded-md bg-[#3d5a80] text-white text-xs font-medium hover:bg-[#2e4460] transition disabled:opacity-60"
              >
                {saving ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default AdminDisclaimer;
