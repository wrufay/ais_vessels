// The disclaimer popup and the About page texts: markdown, edited on the Admin
// page's Disclaimer tab and saved in the database. The two .md files here are
// the built-in texts, used until a text is first saved and whenever the server
// can't be reached (see README.md in this folder).
import DOMPurify from "dompurify";
import { Marked } from "marked";
import defaultDisclaimer from "./noise_impact_tool_disclaimer.md?raw";
import defaultAbout from "./noise_impact_tool_info.md?raw";

export interface SiteTexts {
  disclaimer: string;
  about: string;
}

export const DEFAULT_TEXTS: SiteTexts = { disclaimer: defaultDisclaimer, about: defaultAbout };

const API = import.meta.env.VITE_API_URL ?? "";
// after this long without an answer, the built-in texts are used
const LOAD_TIMEOUT_MS = 5000;

// The texts to show now: the newest saved ones, or the built-in ones for any
// text never saved or when the server doesn't answer. Never throws.
export async function loadSiteTexts(): Promise<SiteTexts> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), LOAD_TIMEOUT_MS);
  try {
    const r = await fetch(`${API}/api/site-texts`, { signal: abort.signal, cache: "no-store" });
    if (!r.ok) return DEFAULT_TEXTS;
    const saved: Record<keyof SiteTexts, { text: string } | null> = await r.json();
    return {
      disclaimer: saved.disclaimer?.text ?? DEFAULT_TEXTS.disclaimer,
      about: saved.about?.text ?? DEFAULT_TEXTS.about,
    };
  } catch {
    return DEFAULT_TEXTS;
  } finally {
    clearTimeout(timer);
  }
}

const marked = new Marked({
  renderer: {
    // links open in a new tab (so the popup or the page stays where it is),
    // except jumps within the page like the [1] reference links
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const titleAttr = title ? ` title="${escapeAttr(title)}"` : "";
      const tab = href.startsWith("#") ? "" : ' target="_blank" rel="noopener"';
      return `<a href="${escapeAttr(href)}"${titleAttr}${tab}>${text}</a>`;
    },
  },
});

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

// Markdown -> HTML that is safe to put in the page. HTML written in the text
// (<sub>, <sup>, <a id>) is kept, but DOMPurify removes anything that could
// run code (scripts, onclick=..., javascript: links), since anyone with the
// admin password can change the text.
export function renderMarkdown(md: string): string {
  return DOMPurify.sanitize(marked.parse(md, { async: false }), { ADD_ATTR: ["target"] });
}

// A short code (8 hex digits) that changes whenever either text does. The
// disclaimer popup saves it when the user agrees, so any change to either text
// asks everyone to agree again.
export function textsVersion(texts: SiteTexts): string {
  return fingerprint(texts.disclaimer + "\n\u0000\n" + texts.about);
}

// FNV-1a, 32 bit: a fixed short code that changes whenever the text does. Not
// for security, only to notice a change. (crypto.subtle would need https.)
// Windows line endings and trailing spaces are ignored, so they don't count
// as a change.
function fingerprint(text: string): string {
  const clean = text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < clean.length; i++) {
    h ^= clean.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}
