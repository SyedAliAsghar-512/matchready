import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter } from 'react-router';
import './styles/global.css';
import './components/charts/charts.css';
import { App } from './App';
import { Widget } from './pages/Widget';

const isWidget = location.hash.startsWith('#/widget');
if (isWidget) document.documentElement.classList.add('widget-window');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isWidget ? (
      <Widget />
    ) : (
      <HashRouter>
        <App />
      </HashRouter>
    )}
  </StrictMode>,
);
