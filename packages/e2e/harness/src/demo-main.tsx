import { createRoot } from 'react-dom/client';
import { StrictMode } from 'react';
import { ClosedLoop, createDemoRules, DEMO_SURFACE_ID } from '@genui/proposer-example';
import { DemoApp, LoopBridge } from '@genui/demo-app';

/**
 * closed-loop e2e entry: mounts the REAL demo app (DemoApp + LoopBridge +
 * ClosedLoop + GateSurface, v3 §6-M1) — identical wiring to the pnpm demo
 * entry (packages/demo-app/src/main.tsx) so the browser spec exercises the
 * shipped components end to end, not a re-implementation.
 */

const loop = new ClosedLoop({ rules: createDemoRules(), surfaceId: DEMO_SURFACE_ID });
const bridge = new LoopBridge(loop);

const container = document.getElementById('root');
if (container === null) {
  throw new Error('closed-loop demo e2e requires a #root container');
}

createRoot(container).render(
  <StrictMode>
    <DemoApp bridge={bridge} />
  </StrictMode>,
);
