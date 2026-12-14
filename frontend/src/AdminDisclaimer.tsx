import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { DisclaimerCard } from "./components/Disclaimer";
import { DEFAULT_TEXTS, renderMarkdown, type SiteTexts } from "./content/markdown";
import { errorText } from "./FeedbackInbox";

// The Admin page's Disclaimer tab: edit the disclaimer popup and About page
// texts (markdown) with a live preview, save them, and put back an earlier
// version. Each save is a new row on the server (main.py, site_texts), shown
// on the map and the About page at once; live and preview share the database,
// so they share the texts. Saving either text changes the version
// (content/markdown.ts), so everyone sees the popup again.

const API = import.meta.env.VITE_API_URL ?? "";

type Name = keyof SiteTexts;

interface SavedText {
  id: number;
  text: string;
  saved_at: string; // ISO time
}

// newest first; the first is the one shown. Empty = never saved (built-in text)
type History = Record<Name, SavedText[]>;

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
        setHistory(await r.json());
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

        <div className="bg-white border border-slate-200 rounded-lg px-4 py-3 mb-4 text-xs text-slate-500">
          Saving shows the popup again to everyone, once. Live and preview use the same text.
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
              <div className="mt-3 bg-white border border-slate-200 rounded-lg overflow-hidden">
                <div className="grid grid-cols-[200px_1fr_auto] gap-x-4 px-4 py-2 border-b border-slate-200 text-xs font-semibold text-slate-500 bg-slate-50">
                  <span>Saved</span>
                  <span>Length</span>
                  <span />
                </div>
                {saves.map((s, i) => (
                  <div
                    key={s.id}
                    className="grid grid-cols-[200px_1fr_auto] gap-x-4 items-center px-4 py-2 border-b last:border-b-0 border-slate-100"
                  >
                    <span className="text-xs text-slate-500 whitespace-nowrap">
                      {formatSaved(s.saved_at)}
                      {i === 0 && (
                        <span className="ml-1.5 inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">
                          current
                        </span>
                      )}
                    </span>
                    <span className="text-xs text-slate-600">{s.text.length.toLocaleString("en-CA")} characters</span>
                    {i === 0 ? (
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
                ))}
              </div>
            )}
          </>
        )}
      </div>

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
