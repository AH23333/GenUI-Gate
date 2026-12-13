import { useState } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { PendingBoundary } from '@genui/gate-react';

/**
 * pending-inert e2e harness (v2 §5.2):
 * two structurally identical interactive sets - one inside PendingBoundary
 * (pending), one outside (control, positive control that event wiring works).
 * Every dispatched event is recorded to window.__e2eLog with its source,
 * so the spec can prove "zero dispatch from pending" is inertness, not a
 * broken harness (control events must flow).
 */

interface E2eEvent {
  source: 'pending' | 'control';
  type: 'click' | 'keydown' | 'focus';
}

declare global {
  interface Window {
    __e2eLog: E2eEvent[];
  }
}

const initialLog: E2eEvent[] = [];
window.__e2eLog = initialLog;

function log(source: E2eEvent['source'], type: E2eEvent['type']): void {
  window.__e2eLog.push({ source, type });
}

function InteractiveSet({ source }: { source: E2eEvent['source'] }): ReactElement {
  const handlers = {
    onClick: (): void => log(source, 'click'),
    onKeyDown: (): void => log(source, 'keydown'),
    onFocus: (): void => log(source, 'focus'),
  };
  return (
    <div id={`${source}-interactive-set`}>
      <button type="button" id={`${source}-button`} {...handlers}>
        {source} button
      </button>
      <a href="#" id={`${source}-link`} onClick={(e) => { e.preventDefault(); log(source, 'click'); }} onFocus={handlers.onFocus} onKeyDown={handlers.onKeyDown}>
        {source} link
      </a>
      <input id={`${source}-input`} {...handlers} placeholder={`${source} input`} />
    </div>
  );
}

function App(): ReactElement {
  const [applied, setApplied] = useState(false);
  return (
    <div id="app">
      <section id="pending-section">
        {applied ? (
          <InteractiveSet source="pending" />
        ) : (
          <PendingBoundary>
            <InteractiveSet source="pending" />
          </PendingBoundary>
        )}
      </section>
      <section id="control-section">
        <InteractiveSet source="control" />
      </section>
      <button type="button" id="toggle-pending" onClick={(): void => setApplied(true)}>
        Apply pending frame
      </button>
    </div>
  );
}

const root = document.getElementById('root');
if (root === null) throw new Error('#root not found');
createRoot(root).render(<App />);

