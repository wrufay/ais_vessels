// The main page ("/"): the full-screen map. index.tsx picks this page.
import { useEffect, useState } from 'react';
import ShipMap from './Map';
import Disclaimer, { disclaimerAccepted } from './components/Disclaimer';
import { loadSiteTexts, renderMarkdown, textsVersion } from './content/markdown';

// What the disclaimer needs once the texts are loaded: null = nothing to show
// (already agreed to this version), else the popup's HTML and the version.
type Popup = { html: string; version: string } | null;

function App() {
  // undefined while the texts load (a moment; at most 5 s if the server is down)
  const [popup, setPopup] = useState<Popup | undefined>(undefined);

  useEffect(() => {
    loadSiteTexts().then((texts) => {
      const version = textsVersion(texts);
      setPopup(disclaimerAccepted(version) ? null : { html: renderMarkdown(texts.disclaimer), version });
    });
  }, []);

  return (
    <>
      {/* inert until we know the disclaimer is agreed to: no clicks or Tab key
          into the map before or behind the popup */}
      <div className="relative w-full h-screen" inert={popup !== null}>
        <ShipMap />
      </div>
      {popup && <Disclaimer html={popup.html} version={popup.version} onAccept={() => setPopup(null)} />}
    </>
  );
}

export default App;
