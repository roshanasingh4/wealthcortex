import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// wdth.css carries both the weight and the width axis of Archivo.
import '@fontsource-variable/archivo/wdth.css';
import './ui/tokens.css';
import './ui/base.css';
import App from './App.jsx';

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
