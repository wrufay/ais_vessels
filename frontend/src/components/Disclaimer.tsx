import { useState } from "react";
import { trackUsage } from "../usage";

// The disclaimer shows over the map the first time a browser opens the site,
// until the user ticks the box and clicks Continue. Like the usage counts
// (usage.ts), the answer is kept only in this browser's localStorage: no names
// or IP addresses. A new browser, private window or cleared site data sees it
// again. The saved answer is the texts' version (textsVersion in
// content/markdown.ts), so a change to either text, saved on the Admin page,
// or the Admin page's reset button shows the popup once more to everyone.
// The time of agreeing is kept too, and the popup comes back as a reminder
// REMIND_DAYS after it.
const DISCLAIMER_KEY = "disclaimerAccepted";
const DISCLAIMER_AT_KEY = "disclaimerAcceptedAt"; // ms since 1970
const REMIND_DAYS = 30;
const REMIND_MS = REMIND_DAYS * 24 * 60 * 60 * 1000;

export function disclaimerAccepted(version: string): boolean {
  try {
    if (localStorage.getItem(DISCLAIMER_KEY) !== version) return false;
    const at = Number(localStorage.getItem(DISCLAIMER_AT_KEY));
    if (!at) {
      // agreed before the time was kept: the 30 days start now, so nobody
      // is asked again just because this came in
      localStorage.setItem(DISCLAIMER_AT_KEY, String(Date.now()));
      return true;
    }
    return Date.now() - at < REMIND_MS;
  } catch {
    return false; // storage blocked: ask every time
  }
}

// The white card: the text, the tick box and Continue. Also shown, inactive,
// as the preview on the Admin page's Disclaimer tab (preview = true).
export function DisclaimerCard({
  html,
  preview = false,
  onContinue,
}: {
  html: string;
  preview?: boolean;
  onContinue?: () => void;
}) {
  const [ticked, setTicked] = useState(false);
  return (
    <div
      role={preview ? undefined : "dialog"}
      aria-modal={preview ? undefined : true}
      aria-label={preview ? undefined : "Disclaimer"}
      className={`bg-white dark:bg-slate-900 rounded-xl shadow-2xl flex flex-col font-inter ${
        preview ? "w-full" : "w-[560px] max-w-full max-h-full"
      }`}
    >
      <div
        className={`md-popup px-7 pt-6 pb-2 ${preview ? "" : "overflow-y-auto"}`}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      <div className="flex flex-wrap items-center justify-between gap-3 px-7 pt-3.5 pb-[18px] border-t border-slate-100 dark:border-slate-800">
        <label className="flex items-center gap-2 text-[13px] text-slate-700 dark:text-slate-200 cursor-pointer">
          <input
            type="checkbox"
            autoFocus={!preview}
            disabled={preview}
            checked={ticked}
            onChange={(e) => setTicked(e.target.checked)}
            className="w-4 h-4 m-0 accent-[#3d5a80]"
          />
          I have read and understood this disclaimer
        </label>
        <button
          type="button"
          disabled={!ticked}
          onClick={onContinue}
          className="px-[18px] py-[7px] rounded-md text-[13px] font-medium text-white bg-[#3d5a80] hover:bg-[#2e4460] transition disabled:bg-slate-300 disabled:cursor-not-allowed dark:disabled:bg-slate-700 dark:disabled:text-slate-500"
        >
          Continue
        </button>
      </div>
    </div>
  );
}

// No close button, and clicking outside or pressing Esc does nothing: the only
// way on is to agree. App.tsx makes the map behind it unreachable meanwhile.
function Disclaimer({ html, version, onAccept }: { html: string; version: string; onAccept: () => void }) {
  function accept() {
    try {
      localStorage.setItem(DISCLAIMER_KEY, version);
      localStorage.setItem(DISCLAIMER_AT_KEY, String(Date.now()));
    } catch {
      // can't remember it; the popup just comes back next time
    }
    trackUsage("disclaimer_accepted");
    onAccept();
  }

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-900/45 backdrop-blur-[3px]">
      <DisclaimerCard html={html} onContinue={accept} />
    </div>
  );
}

export default Disclaimer;
