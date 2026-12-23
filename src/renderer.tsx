import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';

const rootElement = document.getElementById('root');

if (!rootElement) {
  throw new Error('Root element was not found');
}

function App() {
  return <h1>React + TypeScript</h1>;
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
