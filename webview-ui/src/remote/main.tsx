/**
 * The phone page's UI — the entry of the remote build (`vite.config.remote.ts`).
 *
 * The loader checks this build against its hash, publishes its interface
 * (`window.wingmanLoader`) and then runs it from a `blob:` URL (design doc
 * §8.1). The theme comes first: the app's styles read the `--vscode-*`
 * variables that VS Code would define.
 */

import React from 'react';
import ReactDOM from 'react-dom/client';
import './theme.css';
import { RemoteApp } from './RemoteApp';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('[wingman] Root element #root not found in the phone page.');
}

ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <RemoteApp />
  </React.StrictMode>,
);
