import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';

/* Self-hosted typefaces (Astrikos theme §3): bundled, precached, so the guard
   app looks right with no network. */
import '@fontsource/lexend-deca/400.css';
import '@fontsource/lexend-deca/600.css';
import '@fontsource/lato/400.css';
import '@fontsource/lato/700.css';
import './styles/theme.css';
import { applyTheme } from './lib/ui';
import { startI18n } from './lib/i18n';

/**
 * Two surfaces, one bundle:
 *   /app          → the guard app (installable, works offline)
 *   / and /team   → the control-room dashboard (online)
 * Each is its own chunk, so the phone does not download the dashboard's map.
 * The service worker serves the cached index.html for any path offline, and
 * this check picks the guard app from the path.
 */
const GuardApp = lazy(() => import('./guard/GuardApp'));
const ConsoleApp = lazy(() => import('./console/ConsoleApp'));

// The installed Android app (VITE_NATIVE) is the guard app only.
const isGuardApp = import.meta.env.VITE_NATIVE === '1' || /^\/app(\/|$)/i.test(window.location.pathname);
applyTheme();
startI18n(); // Arabic (right-to-left) when chosen in Settings / the dashboard header

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Suspense fallback={null}>{isGuardApp ? <GuardApp /> : <ConsoleApp />}</Suspense>
  </StrictMode>,
);
