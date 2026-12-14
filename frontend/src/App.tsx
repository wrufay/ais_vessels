// The main page ("/"): the full-screen map. index.tsx picks this page.
import { useState } from 'react';
import ShipMap from './Map';
import Disclaimer, { disclaimerAccepted } from './components/Disclaimer';

function App() {
  const [accepted, setAccepted] = useState(disclaimerAccepted);
  return (
    <>
      {/* inert until the disclaimer is accepted: no clicks or Tab key into
          the map behind the popup */}
      <div className="relative w-full h-screen" inert={!accepted}>
        <ShipMap />
      </div>
      {!accepted && <Disclaimer onAccept={() => setAccepted(true)} />}
    </>
  );
}

export default App;
