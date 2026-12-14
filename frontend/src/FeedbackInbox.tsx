import { useEffect, useState } from "react";
import { FEEDBACK_CATEGORIES } from "./components/FeedbackPanel";

// The /feedback-inbox page (picked in index.tsx by URL path) -- lists every
// Feedback panel submission, newest first, with a status dropdown on each.
// Gated by one shared password that the backend checks on every request
// (FEEDBACK_INBOX_PASSWORD in the server's .env); kept in sessionStorage so
// it's only asked for once per browser tab. The Admin page (AdminPage.tsx)
// also shows this inbox: it passes in its own password, so no second password
// is asked, and logging in there doesn't unlock the /feedback-inbox link.

const API = import.meta.env.VITE_API_URL ?? "";
const PASSWORD_KEY = "feedbackInboxPassword";

type Status = "new" | "pending" | "in_progress" | "completed" | "rejected";

interface FeedbackItem {
  id: number;
  created_at: string;
  category: string;
  title: string;
  message: string;
  email: string | null;
  status: Status;
  updated_at: string;
}

const STATUSES: { value: Status; label: string; description: string; legendClass: string; selectClass: string }[] = [
  {
    value: "new",
    label: "New",
    description: "newly received",
    legendClass: "text-amber-700",
    selectClass: "bg-amber-100 text-amber-800 border-amber-300",
  },
  {
    value: "pending",
    label: "Pending",
    description: "waiting in line to be reviewed",
    legendClass: "text-slate-700",
    selectClass: "bg-white text-slate-700 border-slate-300",
  },
  {
    value: "in_progress",
    label: "In progress",
    description: "accepted and being worked on",
    legendClass: "text-blue-700",
    selectClass: "bg-blue-100 text-blue-800 border-blue-300",
  },
  {
    value: "completed",
    label: "Completed",
    description: "accepted and finished",
    legendClass: "text-green-700",
    selectClass: "bg-green-100 text-green-800 border-green-300",
  },
  {
    value: "rejected",
    label: "Rejected",
    description: "reviewed, but won't be added",
    legendClass: "text-red-700",
    selectClass: "bg-red-100 text-red-800 border-red-300",
  },
];

const CATEGORY_CLASS: Record<string, string> = {
  issue: "bg-red-100 text-red-700",
  feature: "bg-sky-100 text-sky-700",
  other: "bg-purple-100 text-purple-700",
};

// Trash can icon, shared with the Admin page tabs.
export const trashIcon = (
  <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 6h18" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    <path d="M10 11v6M14 11v6" />
  </svg>
);

// The admin password is kept in sessionStorage: gone when the tab closes.
export function readStoredPassword(key: string): string {
  try {
    return sessionStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function storePassword(key: string, password: string | null) {
  try {
    if (password) sessionStorage.setItem(key, password);
    else sessionStorage.removeItem(key);
  } catch {
    // storage blocked -- the password just won't be remembered
  }
}

// fetch() itself throws a TypeError ("Failed to fetch") when the server
// can't be reached at all -- reworded, since that's what it means here.
export function errorText(err: unknown): string {
  if (err instanceof TypeError) return "Couldn't reach the server. Check that it's running and try again.";
  return err instanceof Error ? err.message : String(err);
}

// "2026-10-13 14:02" in the viewer's local time
function formatTime(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// the password box used by both this page and the Admin page
export function PasswordForm({
  title,
  submitLabel,
  busy,
  error,
  onSubmit,
}: {
  title: string;
  submitLabel: string;
  busy: boolean;
  error: string | null;
  onSubmit: (password: string) => void;
}) {
  const [draft, setDraft] = useState("");
  return (
    <div className="w-full h-screen overflow-y-auto bg-slate-50 flex items-center justify-center">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (draft) onSubmit(draft);
        }}
        className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 w-80 flex flex-col gap-3"
      >
        <h1 className="text-sm font-semibold text-slate-700">{title}</h1>
        <input
          type="password"
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Password"
          className="rounded-md border border-slate-300 px-2.5 py-1.5 text-sm focus:outline-none focus:border-[#3d5a80]"
        />
        <button
          type="submit"
          disabled={busy}
          className="px-4 py-1.5 rounded-md bg-[#3d5a80] text-white text-xs font-medium hover:bg-[#2e4460] transition disabled:opacity-60"
        >
          {busy ? "Checking…" : submitLabel}
        </button>
        {error && <p className="text-xs text-red-600">{error}</p>}
      </form>
    </div>
  );
}

// The feedback inbox: every submission, newest first, with status changes and
// delete. Shown on its own at /feedback-inbox (asks for the password), or as
// the first tab of /admin (adminPassword given, no login form of its own).
function FeedbackInbox({
  adminPassword,
  onAuthFailed,
}: {
  adminPassword?: string;
  onAuthFailed?: () => void;
}) {
  const embedded = adminPassword !== undefined;
  const [password, setPassword] = useState(() => adminPassword ?? readStoredPassword(PASSWORD_KEY));
  const [items, setItems] = useState<FeedbackItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // bumped on every password submit so retrying the same password refetches
  const [attempt, setAttempt] = useState(0);
  // delete mode (opened with the trash-can button): ticked ids, and whether
  // the confirmation box is up
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!embedded) document.title = "Feedback inbox";
  }, [embedded]);

  function forgetPassword() {
    if (onAuthFailed) {
      onAuthFailed();
    } else {
      storePassword(PASSWORD_KEY, null);
      setPassword("");
    }
  }

  useEffect(() => {
    if (!confirming) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !deleting) setConfirming(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirming, deleting]);

  useEffect(() => {
    if (!password) return;
    setLoading(true);
    setError(null);
    fetch(`${API}/api/feedback`, { headers: { "X-Inbox-Password": password } })
      .then(async (r) => {
        if (r.status === 401) {
          forgetPassword();
          throw new Error("Wrong password.");
        }
        if (!r.ok) throw new Error(`Couldn't load feedback (${r.status}).`);
        const data: FeedbackItem[] = await r.json();
        if (!embedded) storePassword(PASSWORD_KEY, password);
        setItems(data);
      })
      .catch((err) => setError(errorText(err)))
      .finally(() => setLoading(false));
  }, [password, attempt]);

  async function changeStatus(id: number, status: Status) {
    const previous = items;
    setItems((cur) => cur?.map((it) => (it.id === id ? { ...it, status } : it)) ?? cur);
    setError(null);
    try {
      const r = await fetch(`${API}/api/feedback/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Inbox-Password": password },
        body: JSON.stringify({ status }),
      });
      if (r.status === 401) {
        forgetPassword();
        throw new Error("Wrong password.");
      }
      if (!r.ok) throw new Error(`Couldn't save the status change (${r.status}).`);
    } catch (err) {
      setItems(previous);
      setError(errorText(err));
    }
  }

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
    setConfirming(false);
  }

  async function deletePicked() {
    setDeleting(true);
    setError(null);
    try {
      const r = await fetch(`${API}/api/feedback/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Inbox-Password": password },
        body: JSON.stringify({ ids: [...picked] }),
      });
      if (r.status === 401) {
        forgetPassword();
        throw new Error("Wrong password.");
      }
      if (!r.ok) throw new Error(`Couldn't delete the feedback (${r.status}).`);
      const { deleted }: { deleted: number[] } = await r.json();
      const gone = new Set(deleted);
      setItems((cur) => cur?.filter((it) => !gone.has(it.id)) ?? cur);
      stopSelecting();
    } catch (err) {
      setConfirming(false);
      setError(errorText(err));
    } finally {
      setDeleting(false);
    }
  }

  if (embedded && items === null) {
    return (
      <div className={`h-full flex items-center justify-center text-sm ${error ? "text-red-600" : "text-slate-500"}`}>
        {error ?? "Loading…"}
      </div>
    );
  }

  if (!password || items === null) {
    return (
      <PasswordForm
        title="Feedback inbox"
        submitLabel="Open inbox"
        busy={loading}
        error={error}
        onSubmit={(draft) => {
          setPassword(draft);
          setAttempt((a) => a + 1);
        }}
      />
    );
  }

  return (
    <div className={`w-full ${embedded ? "h-full" : "h-screen"} overflow-y-auto bg-slate-50`}>
      <div className="max-w-4xl mx-auto px-4 py-8">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4 min-h-[30px]">
          <h1 className="text-lg font-semibold text-slate-700">Feedback inbox</h1>
          {!selecting ? (
            <div className="flex items-center gap-3">
              <span className="text-sm text-slate-500">{items.length} total</span>
              {items.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelecting(true)}
                  title="Delete feedback"
                  aria-label="Delete feedback"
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
                onClick={() => setPicked(picked.size === items.length ? new Set() : new Set(items.map((it) => it.id)))}
                className="text-xs text-slate-500 underline hover:text-slate-700"
              >
                {picked.size === items.length ? "Clear selection" : "Select all"}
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
                onClick={() => setConfirming(true)}
                className="px-3 py-1.5 rounded-md bg-red-600 text-white text-xs font-medium hover:bg-red-700 transition disabled:opacity-40 disabled:hover:bg-red-600"
              >
                Delete selected{picked.size > 0 && ` (${picked.size})`}
              </button>
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-lg px-4 py-3 mb-4 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-xs text-slate-500">
          {STATUSES.map((s) => (
            <div key={s.value}>
              <span className={`font-semibold ${s.legendClass}`}>{s.label}</span> — {s.description}
            </div>
          ))}
        </div>

        {error && <p className="text-sm text-red-600 mb-3">{error}</p>}

        {items.length === 0 ? (
          <p className="text-sm text-slate-500">No feedback yet.</p>
        ) : (
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            {items.map((it) => {
              const closed = it.status === "completed" || it.status === "rejected";
              const statusInfo = STATUSES.find((s) => s.value === it.status) ?? STATUSES[0];
              const categoryLabel = FEEDBACK_CATEGORIES.find((c) => c.value === it.category)?.label ?? it.category;
              const isPicked = picked.has(it.id);
              return (
                <div
                  key={it.id}
                  // in delete mode the whole row ticks its checkbox, except
                  // clicks on the status dropdown or the email link
                  onClick={
                    selecting
                      ? (e) => {
                          if (!(e.target as HTMLElement).closest("select, a, input")) togglePicked(it.id);
                        }
                      : undefined
                  }
                  className={`grid gap-x-4 gap-y-2 items-start px-4 py-3 border-b border-slate-100 last:border-b-0 ${
                    selecting
                      ? "grid-cols-[1.25rem_minmax(0,1fr)_9rem] sm:grid-cols-[1.25rem_7rem_minmax(0,1fr)_9rem] cursor-pointer"
                      : "grid-cols-[minmax(0,1fr)_9rem] sm:grid-cols-[7rem_minmax(0,1fr)_9rem]"
                  } ${
                    isPicked
                      ? "bg-red-50"
                      : it.status === "new"
                        ? "bg-amber-50"
                        : it.status === "in_progress"
                          ? "bg-blue-50"
                          : ""
                  }`}
                >
                  {selecting && (
                    <input
                      type="checkbox"
                      aria-label={`Select "${it.title}"`}
                      checked={isPicked}
                      onChange={() => togglePicked(it.id)}
                      className="mt-0.5 w-4 h-4 accent-red-600 cursor-pointer"
                    />
                  )}
                  <div className="order-1">
                    <span
                      className={`inline-block text-xs font-semibold px-2 py-0.5 rounded ${CATEGORY_CLASS[it.category] ?? ""} ${
                        closed ? "grayscale opacity-60" : ""
                      }`}
                    >
                      {categoryLabel}
                    </span>
                  </div>
                  <div className="order-3 col-span-full sm:order-2 sm:col-span-1">
                    <p className={`text-sm font-semibold break-words ${closed ? "text-slate-400" : "text-slate-700"}`}>
                      {it.title}
                    </p>
                    <p
                      className={`text-sm whitespace-pre-wrap break-words mt-0.5 ${closed ? "text-slate-400" : "text-slate-600"}`}
                    >
                      {it.message}
                    </p>
                    <p className="text-xs text-slate-400 mt-0.5">
                      {formatTime(it.created_at)}
                      {it.email && (
                        <>
                          {" · "}
                          <a href={`mailto:${it.email}`} className="hover:underline">
                            {it.email}
                          </a>
                        </>
                      )}
                    </p>
                  </div>
                  <select
                    aria-label="Status"
                    value={it.status}
                    onChange={(e) => changeStatus(it.id, e.target.value as Status)}
                    className={`order-2 sm:order-3 w-full rounded-md border text-xs font-semibold px-2 py-1.5 focus:outline-none ${statusInfo.selectClass}`}
                  >
                    {/* Chromium (Edge/Chrome) paints the open list with the select's
                        colours unless each option sets its own -- keep it plain */}
                    {STATUSES.map((s) => (
                      <option key={s.value} value={s.value} className="bg-white text-slate-700 font-normal">
                        {s.label}
                      </option>
                    ))}
                  </select>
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
            aria-labelledby="delete-feedback-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl shadow-xl w-[420px] max-w-full p-5"
          >
            <h2 id="delete-feedback-title" className="text-base font-semibold text-slate-700 mb-1.5">
              Delete {picked.size} feedback item{picked.size === 1 ? "" : "s"}?
            </h2>
            <p className="text-[13px] text-slate-500 mb-3">These will be removed from the inbox:</p>
            <ul className="list-disc pl-7 pr-3 py-2 mb-3 bg-slate-50 border border-slate-200 rounded-md text-[13px] text-slate-700 max-h-36 overflow-y-auto space-y-1">
              {items
                .filter((it) => picked.has(it.id))
                .map((it) => (
                  <li key={it.id} className="break-words">
                    <span className="font-semibold">{it.title}</span>{" "}
                    <span className="text-slate-400">
                      — {it.message.length > 40 ? `${it.message.slice(0, 40)}…` : it.message}
                    </span>
                  </li>
                ))}
            </ul>
            <p className="text-[13px] text-red-700 font-medium">This can't be undone.</p>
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

export default FeedbackInbox;
