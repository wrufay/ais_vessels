# Changing the disclaimer or About text

The texts are changed on the **Admin page** (`/admin`, same password as the
feedback inbox), **Disclaimer** tab:

1. Pick **Popup** (the disclaimer people must agree to before using the map)
   or **About page** (`/about`, opened by the About button and the "here"
   link in the popup).
2. Edit the text on the left. The right side shows how it will look.
3. Click **Save**. The new text shows on the site right away.

## Good to know

- After a save, **everyone sees the popup once more**, including people who
  already agreed. This happens for any change to either text, even a typo
  fix.
- Each browser also sees the popup again **30 days** after it last agreed,
  as a reminder.
- Live and preview share the database, so they always show the same text.
  Saving on either Admin page changes both.
- To ask everyone to agree again without changing the text, click the
  round-arrow button at the top right of the tab.
- Keep the link in the last line of the popup text written as
  `[here](/about)`. The tab warns if it is missing.
- Every save is kept. **Saved versions** lists them, and **Restore** puts an
  old one back in the editor (then Save it). The trash button above the list
  deletes old versions you pick; the current one can't be deleted.
- Plain markdown works: `#` headings, `**bold**`, `*italic*`,
  `[text](link)`, numbered lists. HTML works too. The About page uses it for
  `<sub>` and the `[1]` reference links (`<a href="#ref1">` pointing to
  `<a id="ref1"></a>` in the reference list). Anything that could run code
  (scripts, `onclick`) is removed.

## The two .md files in this folder

`noise_impact_tool_disclaimer.md` and `noise_impact_tool_info.md` are the
built-in texts. The site uses them until a text is first saved on the Admin
page, and whenever the server can't be reached. Editing them changes nothing
once a text has been saved.
