// The main page ("/"): the full-screen map. index.tsx picks this page.
import ShipMap from './Map';

function App() {
  return (
    <div className="relative w-full h-screen">
      <ShipMap />
    </div>
  );
}

export default App;
