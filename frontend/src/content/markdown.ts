// The disclaimer popup and the About page show these two markdown files. They
// are copies of the ones in the shared vessel-tracks folder: edit them here
// and redeploy to change the text. Only the disclaimer copy differs: its word
// "here" links to /about. The HTML is made once, when the page loads; the files
// are our own, so their HTML (<sup>, <sub>, anchors) is shown as is.
//
// contentVersion is a short fingerprint of both texts. The disclaimer popup
// saves it when the user agrees, so after any edit to either file (and a
// redeploy) everyone is asked to agree again.
import { Marked } from "marked";
import disclaimerMd from "./noise_impact_tool_disclaimer.md?raw";
import aboutMd from "./noise_impact_tool_info.md?raw";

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

export const disclaimerHtml = marked.parse(disclaimerMd, { async: false });
export const aboutHtml = marked.parse(aboutMd, { async: false });

// FNV-1a, 32 bit: a fixed short code that changes whenever the text does. Not
// for security, only to notice a change. (crypto.subtle would need https.)
// Windows line endings and trailing spaces are ignored, so re-saving a file
// in another editor doesn't count as a change.
function fingerprint(text: string): string {
  const clean = text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < clean.length; i++) {
    h ^= clean.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export const contentVersion = fingerprint(disclaimerMd + "\n\u0000\n" + aboutMd);
