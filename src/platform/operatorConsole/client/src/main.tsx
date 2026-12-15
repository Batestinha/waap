import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import './ui.css';
import './styles.css';
import './skins/palettes.css';
import './skins/m3.css';
import './skins/breeze.css';
import './skins/ai-routing.css';
import './skins/shell.css';
import './skins/mobile.css';
import './skins/adwaita.css';
import './skins/navigation.css';

const root = document.getElementById('root');

if (!root) {
  throw new Error('Operator console root node is missing.');
}

createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
