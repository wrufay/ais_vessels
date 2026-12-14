# Frontend

React + TypeScript + Vite, Tailwind CSS v3, OpenLayers for the map. Every
file starts with a comment saying what it is. Conventions are in
[DEVELOPMENT.md](../DEVELOPMENT.md).

Run locally: `npm ci`, then `VITE_API_URL=<backend address> npm run dev`.
Type check: `npx tsc --noEmit`. Production build: the `Dockerfile` here
(nginx serves the built files and passes `/api/` to the backend, see
`nginx.conf`).

## Pages

`src/index.tsx` picks the page by URL path:

- `/`: the map (`App.tsx` → `Map.tsx`), with the disclaimer popup
  (`components/Disclaimer.tsx`) on a browser's first visit.
- `/about`: `AboutPage.tsx`, the About text.
- `/admin`: `AdminPage.tsx`, password protected, with four tabs:
  Feedback inbox (`FeedbackInbox.tsx`), Usage (`AdminUsage.tsx`),
  Model runs (`AdminModelRuns.tsx` + `AdminPresetSites.tsx`) and
  Disclaimer (`AdminDisclaimer.tsx`, edits the popup and About texts; see
  `src/content/README.md`).
- `/feedback-inbox`: the inbox on its own (older address, still works).

## Map page structure

- **`src/Map.tsx`**: the main component. Owns almost all state and the
  OpenLayers map, layers and click handlers. Its header comment gives a
  map of the file.
- **`src/components/`**: panels and small pieces, mostly controlled by
  `Map.tsx` through props:
  - `IconBar.tsx`: the left bar with the panel buttons.
  - `SidePanel.tsx`: the sliding, resizable panel each feature lives in.
  - `TracksPanel.tsx`, `RegionsPanel.tsx`, `MooringPanel.tsx`,
    `LayersPanel.tsx`, `FeedbackPanel.tsx`: one per feature.
  - `ResultsModal.tsx`: the Analyse charts.
  - `noise-impact/`: the Impacts feature: settings panel
    (`NoiseImpactParamsPanel.tsx`, tabs Scenario / Source / Species),
    results panel (`ImpactsPanel.tsx`), legend, popups.
- **Hooks** in `src/`: feature state and logic kept out of `Map.tsx`:
  `useNoiseImpact.ts` (Impacts feature, talks to `/api/noise-impact/*`),
  `useNoiseLayer.ts` (noise overlay), `useBasemap.ts`, `useBathymetry.ts`,
  `useCursorDepth.ts`, `useMeasureTool.ts`, `useTour.ts`, `useTheme.ts`
  (dark mode), `useNewFeedback.ts` (red dot on the Admin button),
  `useStateRef.ts`, `useDragResize.ts`.
- **`src/usage.ts`**: anonymous usage counts sent to the backend.
- **`src/tour/`**: the guided tour (steps in `steps.tsx`).
- **`src/utils/`**: map styles (`mapStyles.ts`), noise-impact zone colours
  (`noiseImpactStyles.ts`), custom threshold CSV import/export.
- **`src/data/`**: data shipped with the app:
  - `colors.json`: every colour in the app, also read by the backend's
    charts. The comment in `vesselTypeColors.ts` says what each group
    changes.
  - `cha_regions.json`, `wea_regions.json`: preset region shapes (GeoJSON,
    editable in QGIS or geojson.io).
  - `moorings.ts`: AMAR mooring records, typed by hand.

Not used right now (safe to delete): `components/BottomBar.tsx`,
`components/RightPanel.tsx`, `src/assets/github.png`.

## Style rules

- Body text `slate-600`; every colour has a `dark:` pair.
- Pressed buttons shrink a little: `active:scale-95`.
- Fonts: `font-stack-headline` for headers and panel descriptions,
  `geologica` for labels and tags, `inter` for body text.
- Native inputs (`<input type="date">`) also need
  `[color-scheme:light] dark:[color-scheme:dark]`.
