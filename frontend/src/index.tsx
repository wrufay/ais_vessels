// Entry point of the frontend: picks which page to show from the URL path.
import { createRoot } from 'react-dom/client';
import AboutPage from './AboutPage';
import AdminPage from './AdminPage';
import App from './App';
import FeedbackInbox from './FeedbackInbox';
import { startHeartbeat, trackVisit } from './usage';
import './index.css';

// /feedback-inbox, /admin and /about get their own pages -- nginx (and Vite in dev)
// serve this same index.html for every path, so the choice is made here.
const path = window.location.pathname.replace(/\/+$/, '');

const root = createRoot(document.getElementById('root') as HTMLElement);
if (path === '/feedback-inbox') root.render(<FeedbackInbox />);
else if (path === '/admin') root.render(<AdminPage />);
else if (path === '/about') root.render(<AboutPage />);
else {
  trackVisit();
  startHeartbeat();
  root.render(<App />);
}
