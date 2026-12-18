import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import './ui.css';
import './styles.css';
import './styles/palettes.css';
import './styles/ai-routing.css';
import './styles/shell.css';
import './styles/mobile.css';
import './styles/adwaita.css';
import './styles/storefront.css';

const root = document.getElementById('root');

if (!root) {
  throw new Error('Operator console root node is missing.');
}

createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
