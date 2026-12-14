// The About page ("/about"): background and limits of the noise impact
// estimates. The text is edited on the Admin page (Disclaimer tab, About
// page); see content/markdown.ts. Opened by the About button on the map and
// the link in the disclaimer popup, in a new tab. It doesn't show the
// disclaimer itself, so the popup's link works before the user has agreed.
import { useEffect, useState } from "react";
import { loadSiteTexts, renderMarkdown } from "./content/markdown";

function AboutPage() {
  // null while the text loads (a moment), so the old text never flashes up
  const [html, setHtml] = useState<string | null>(null);

  useEffect(() => {
    document.title = "About – Scotian Shelf Noise Impact Tool";
    loadSiteTexts().then((texts) => setHtml(renderMarkdown(texts.about)));
  }, []);

  // its own scroll box: index.css turns off scrolling on <body> for the map.
  // scroll-pt-16 keeps a [1] reference jump from hiding under the top bar.
  return (
    <div className="fixed inset-0 overflow-y-auto scroll-pt-16 bg-slate-50 dark:bg-slate-950 font-inter">
      <div className="sticky top-0 z-10 flex items-center justify-between gap-4 px-6 py-3 bg-white/90 dark:bg-slate-900/90 border-b border-slate-200 dark:border-slate-800">
        <span className="font-stack-headline text-sm font-semibold text-slate-700 dark:text-slate-200">
          Scotian Shelf Noise Impact Tool
        </span>
        <a href="/" className="text-[13px] text-[#3d5a80] dark:text-[#93b4dc] hover:underline">
          ← Back to the map
        </a>
      </div>
      {html !== null && (
        <article
          className="md-page max-w-[760px] mx-auto px-6 pt-8 pb-16"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      )}
    </div>
  );
}

export default AboutPage;
