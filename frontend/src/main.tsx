import React from 'react';
import { ErrorBoundary } from './components/ErrorBoundary';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './styles.css';

import {restoreTerminalPosition} from './services/terminalPosition';

void restoreTerminalPosition().catch(()=>undefined).then(()=>{
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ErrorBoundary root><App /></ErrorBoundary>
    </React.StrictMode>
  );
});
