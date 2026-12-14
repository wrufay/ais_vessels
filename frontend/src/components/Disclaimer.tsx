import { useState } from "react";
import { contentVersion, disclaimerHtml } from "../content/markdown";
import { trackUsage } from "../usage";

// The disclaimer shows over the map the first time a browser opens the site,
// until the user ticks the box and clicks Continue. Like the usage counts
// (usage.ts), the answer is kept only in this browser's localStorage: no names
// or IP addresses. A new browser, private window or cleared site data sees it
// again. The saved answer is a fingerprint of the disclaimer and About texts
// (contentVersion), so any change to either .md file shows the popup once more
// to everyone, with no code change.
const DISCLAIMER_KEY = "disclaimerAccepted";
const DISCLAIMER_VERSION = contentVersion;

export function disclaimerAccepted(): boolean {
  try {
    return localStorage.getItem(DISCLAIMER_KEY) === DISCLAIMER_VERSION;
  } catch {
    return false; // storage blocked: ask every time
  }
}

// No close button, and clicking outside or pressing Esc does nothing: the only
// way on is to agree. App.tsx makes the map behind it unreachable meanwhile.
function Disclaimer({ onAccept }: { onAccept: () => void }) {
  const [ticked, setTicked] = useState(false);

  function accept() {
    try {
      localStorage.setItem(DISCLAIMER_KEY, DISCLAIMER_VERSION);
    } catch {
      // can't remember it; the popup just comes back next time
    }
    trackUsage("disclaimer_accepted");
    onAccept();
  }

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-900/45 backdrop-blur-[3px]">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Disclaimer"
        className="bg-white dark:bg-slate-900 rounded-xl shadow-2xl w-[560px] max-w-full max-h-full flex flex-col font-inter"
      >
        <div
          className="md-popup px-7 pt-6 pb-2 overflow-y-auto"
          dangerouslySetInnerHTML={{ __html: disclaimerHtml }}
        />
        <div className="flex flex-wrap items-center justify-between gap-3 px-7 pt-3.5 pb-[18px] border-t border-slate-100 dark:border-slate-800">
          <label className="flex items-center gap-2 text-[13px] text-slate-700 dark:text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              autoFocus
              checked={ticked}
              onChange={(e) => setTicked(e.target.checked)}
              className="w-4 h-4 m-0 accent-[#3d5a80]"
            />
            I have read and understood this disclaimer
          </label>
          <button
            type="button"
            disabled={!ticked}
            onClick={accept}
            className="px-[18px] py-[7px] rounded-md text-[13px] font-medium text-white bg-[#3d5a80] hover:bg-[#2e4460] transition disabled:bg-slate-300 disabled:cursor-not-allowed dark:disabled:bg-slate-700 dark:disabled:text-slate-500"
          >
            Continue
          </button>
        </div>
      </div>
    </div>
  );
}

export default Disclaimer;
