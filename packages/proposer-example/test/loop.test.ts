import { A2UISession } from '@genui/adapter-a2ui';
import type { A2UIMessage } from '@genui/adapter-a2ui';
import type { Catalog } from '@genui/gate';
import type { IRNode } from '@genui/ir';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { InteractionCounts, ZoneReport } from '@genui/session';
import { ClosedLoop, createDemoRules, DEMO_SURFACE_ID } from '../src';
import type { ClosedLoopOptions, ClosedLoopState, ProposerGoal, ProposerRule } from '../src';

// Full closed-loop determinism/property checks can exceed Vitest's 5s default
// when this file runs beside the TypeScript-heavy catalog and integration suite.
vi.setConfig({ testTimeout: 30_000 });

const RESTAURANTS = [
  { name: 'The Italian Kitchen', cuisine: 'Italian', rating: '4.8' },
  { name: 'Golden Dragon', cuisine: 'Chinese', rating: '4.5' },
  { name: 'Blue Ocean Sushi', cuisine: 'Japanese', rating: '4.6' },
];

const CREATE: ProposerGoal = { ruleId: 'create-restaurant-list', params: { restaurants: RESTAURANTS } };
const CHIP: ProposerGoal = { ruleId: 'add-filter-chip', params: { label: 'Open now' } };
const DETAILS: ProposerGoal = {
  ruleId: 'show-restaurant-details',
  params: { name: 'Pasta Bar', rating: '4.7', distance: '0.4 mi', deliveryTime: '15-25 min' },
};
const SORT: ProposerGoal = { ruleId: 'set-sort-order', params: { field: 'rating' } };
const BLOCKED: ProposerGoal = { ruleId: 'blocked-deep-chain' };

/** 故障注入规则（性质测试/拒绝路径装置）：garbage 走 gate-error，stray 走 gate-error，
 *  invalid 走 dropped-invalid，oversized 走 dropped-oversized（TD-004/005 入口兜底） */
const SPECIAL_RULES: ProposerRule[] = [
  {
    id: 'garbage',
    description: 'emits a frame with an unknown message kind (gate-error path)',
    instantiate: (): A2UIMessage => ({ kind: 'nonsense', payload: {} }) as unknown as A2UIMessage,
  },
  {
    id: 'stray-surface',
    description: 'targets a foreign surface (gate-error path)',
    instantiate: (): A2UIMessage => ({
      kind: 'updateComponents',
      payload: { surfaceId: 'elsewhere', components: [{ id: 'root', component: 'Column' }] },
    }),
  },
  {
    id: 'invalid-frame',
    description: 'emits a non-JSON frame (dropped-invalid)',
    instantiate: (): A2UIMessage =>
      ({
        kind: 'createSurface',
        payload: {
          surfaceId: DEMO_SURFACE_ID,
          components: [{ id: 'root', component: 'Text', text: () => {} }],
        },
      }) as unknown as A2UIMessage,
  },
  {
    id: 'invalid-components',
    description: 'emits a frame with adapter-invalid components',
    instantiate: (): A2UIMessage => ({
      kind: 'updateComponents',
      payload: { surfaceId: DEMO_SURFACE_ID, components: [] },
    }),
  },
  {
    id: 'oversized-frame',
    description: 'emits a frame above the queue byte budget (dropped-oversized)',
    instantiate: (): A2UIMessage => ({
      kind: 'createSurface',
      payload: {
        surfaceId: 'big',
        components: [{ id: 'root', component: 'Text', text: 'x'.repeat(300 * 1024) }],
      },
    }),
  },
];

function createLoop(options?: Partial<ClosedLoopOptions>): ClosedLoop {
  return new ClosedLoop({
    rules: createDemoRules(DEMO_SURFACE_ID),
    surfaceId: DEMO_SURFACE_ID,
    ...options,
  });
}

function surfaceOf(loop: ClosedLoop) {
  const surface = loop
    .adapterSnapshot()
    .surfaces.find((entry) => entry.surfaceId === DEMO_SURFACE_ID);
  expect(surface).toBeDefined();
  return surface!;
}

function findById(root: IRNode, id: string): IRNode | null {
  if (root.id === id) return root;
  for (const children of Object.values(root.slots)) {
    for (const child of children) {
      const found = findById(child, id);
      if (found !== null) return found;
    }
  }
  return null;
}

function zoneReport(loop: ClosedLoop): ZoneReport {
  const zone = loop.metrics.snapshot().zones.find((entry) => entry.zone === 'main');
  expect(zone).toBeDefined();
  return zone!;
}

function zoneCounts(loop: ClosedLoop): InteractionCounts {
  return zoneReport(loop).counts;
}

/** adapter 一致性不变量：任意操作后 adapter ≡ committed(+staged) 全量重放 */
function assertReplayInvariant(loop: ClosedLoop): void {
  const state = loop.state();
  const fresh = new A2UISession();
  for (const record of loop.getCommittedFrames()) {
    fresh.apply(record.message);
  }
  if (state.staged !== null) {
    const frame = loop.getStagedFrame();
    expect(frame).not.toBeNull();
    fresh.apply(frame!);
  } else {
    expect(loop.getStagedFrame()).toBeNull();
  }
  expect(loop.adapterSnapshot()).toEqual(fresh.snapshot());
}

describe('ClosedLoop 构造校验（fail-loud）', () => {
  it('surfaceId 空/非字符串抛 RangeError', () => {
    expect(() => new ClosedLoop({ rules: [], surfaceId: '' })).toThrow(RangeError);
    expect(() => new ClosedLoop({ rules: [], surfaceId: 7 as unknown as string })).toThrow(RangeError);
    for (const blank of ['   ', '\u00a0', '\u2003']) {
      expect(() => new ClosedLoop({ rules: [], surfaceId: blank })).toThrow(RangeError);
    }
    expect(new ClosedLoop({ rules: [], surfaceId: '\r' })).toBeInstanceOf(ClosedLoop);
  });

  it('zone 空/非字符串/保留聚合标签 * 抛 RangeError', () => {
    expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', zone: '' })).toThrow(RangeError);
    expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', zone: '*' })).toThrow(RangeError);
    for (const blank of ['   ', '\u00a0', '\u2003']) {
      expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', zone: blank })).toThrow(RangeError);
    }
    for (const padded of [' * ', '\t*\n', '\u00a0*\u2003']) {
      expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', zone: padded })).toThrow(RangeError);
    }
  });

  it('rules 非数组抛 TypeError', () => {
    expect(() => new ClosedLoop({ rules: 'nope' as unknown as readonly ProposerRule[], surfaceId: 'x' })).toThrow(TypeError);
  });

  it('reads options via own data descriptors without running getters', () => {
    let reads = 0;
    const surfaceGetter: Record<string, unknown> = { rules: [] };
    Object.defineProperty(surfaceGetter, 'surfaceId', {
      enumerable: true,
      get() {
        reads += 1;
        return 'x';
      },
    });
    expect(() => new ClosedLoop(surfaceGetter as never)).toThrow(RangeError);

    const rulesGetter: Record<string, unknown> = { surfaceId: 'x' };
    Object.defineProperty(rulesGetter, 'rules', {
      enumerable: true,
      get() {
        reads += 1;
        return [];
      },
    });
    expect(() => new ClosedLoop(rulesGetter as never)).toThrow(TypeError);

    const metricsGetter: Record<string, unknown> = { surfaceId: 'x', rules: [] };
    Object.defineProperty(metricsGetter, 'metricsOptions', {
      enumerable: true,
      get() {
        reads += 1;
        return {};
      },
    });
    expect(() => new ClosedLoop(metricsGetter as never)).toThrow(RangeError);

    const ringGetter: Record<string, unknown> = { surfaceId: 'x', rules: [] };
    Object.defineProperty(ringGetter, 'ringSize', {
      enumerable: true,
      get() {
        reads += 1;
        return 5;
      },
    });
    expect(() => new ClosedLoop(ringGetter as never)).toThrow(RangeError);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => new ClosedLoop(revoked as never)).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(new ClosedLoop({ surfaceId: 'x', rules: [] })).toBeInstanceOf(ClosedLoop);
  });

  it('rejects non-plain root options instead of silently dropping inherited gateOptions and arbitration', () => {
    const inherited = Object.create({
      gateOptions: { limits: { maxNodes: 1 } },
      arbitration: { userPreference: 'auto' },
      metricsOptions: { maxEventLog: 1 },
      ringSize: 1,
    }) as Record<string, unknown>;
    inherited['surfaceId'] = DEMO_SURFACE_ID;
    inherited['rules'] = createDemoRules(DEMO_SURFACE_ID);
    expect(() => new ClosedLoop(inherited as never)).toThrow(/options must be a plain object/);

    expect(() => new ClosedLoop(new Date() as never)).toThrow(/options must be a plain object/);

    const ownOnCustomProto = Object.create(
      { gateOptions: { limits: { maxNodes: 1 } } },
      {
        surfaceId: { value: DEMO_SURFACE_ID, enumerable: true, configurable: true, writable: true },
        rules: { value: createDemoRules(DEMO_SURFACE_ID), enumerable: true, configurable: true, writable: true },
      },
    ) as Record<string, unknown>;
    expect(() => new ClosedLoop(ownOnCustomProto as never)).toThrow(/options must be a plain object/);

    const hostileProto = new Proxy(
      { surfaceId: DEMO_SURFACE_ID, rules: [] },
      {
        getPrototypeOf(): never {
          throw new Error('proto trap');
        },
      },
    );
    expect(() => new ClosedLoop(hostileProto as never)).toThrow(RangeError);

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto['surfaceId'] = DEMO_SURFACE_ID;
    nullProto['rules'] = createDemoRules(DEMO_SURFACE_ID);
    expect(new ClosedLoop(nullProto as never)).toBeInstanceOf(ClosedLoop);
  });

  it('rejects explicit null or invalid optional options instead of falling back', () => {
    expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', zone: null as never })).toThrow(RangeError);
    for (const bad of [null, 42, 'auto', []]) {
      expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', gateOptions: bad as never })).toThrow(RangeError);
      expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', metricsOptions: bad as never })).toThrow(RangeError);
      expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', arbitration: bad as never })).toThrow(RangeError);
    }
  });

  it('rejects non-plain, unknown, or malformed gateOptions at construction', () => {
    const inheritedLimits = Object.create({ limits: { maxNodes: 0 } }) as Record<string, unknown>;
    const badGateOptions: Array<[string, unknown, RegExp]> = [
      ['inherited limits', inheritedLimits, /options\.gateOptions must be a plain object/],
      ['Date record', new Date(), /options\.gateOptions must be a plain object/],
      ['unknown key', { limitz: { maxNodes: 0 } }, /options\.gateOptions has unknown key "limitz"/],
      ['null limits', { limits: null }, /options\.gateOptions\.limits must be a plain object/],
      ['array limits', { limits: [] }, /options\.gateOptions\.limits must be a plain object/],
      ['primitive budget', { budget: 42 }, /options\.gateOptions\.budget must be a plain object/],
      ['array fixers', { fixers: [] }, /options\.gateOptions\.fixers must be a plain object/],
      [
        'non-function fixer',
        { fixers: { textLength: 42 } },
        /options\.gateOptions\.fixers\.textLength must be a function/,
      ],
      ['invalid policy', { policy: 'never' }, /options\.gateOptions\.policy must be a function/],
      ['array catalog', { catalog: [] }, /options\.gateOptions\.catalog must be a plain object/],
      ['null catalog', { catalog: null }, /options\.gateOptions\.catalog must be a plain object/],
    ];
    for (const [label, gateOptions, expected] of badGateOptions) {
      expect(
        () => new ClosedLoop({ rules: [], surfaceId: 'x', gateOptions: gateOptions as never }),
        label,
      ).toThrow(expected);
    }
    expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', metricsOptions: new Date() as never })).toThrow(
      /options\.metricsOptions must be an object/,
    );
    expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', arbitration: new Date() as never })).toThrow(
      /options\.arbitration must be an object/,
    );
  });

  it('rejects unknown keys and non-finite/negative values in nested limits/budget at construction', () => {
    const badNestedOptions: Array<[string, unknown, RegExp]> = [
      [
        'limits typo',
        { limits: { maxNode: 1 } },
        /options\.gateOptions\.limits has unknown key "maxNode" \(known: maxDepth, maxNodes, maxChildrenPerNode, maxPropBytes\)/,
      ],
      [
        'limits negative',
        { limits: { maxDepth: -1 } },
        /options\.gateOptions\.limits\.maxDepth must be a finite non-negative number/,
      ],
      [
        'limits NaN',
        { limits: { maxNodes: Number.NaN } },
        /options\.gateOptions\.limits\.maxNodes must be a finite non-negative number/,
      ],
      [
        'budget typo',
        { budget: { maxTextTypo: 10 } },
        /options\.gateOptions\.budget has unknown key "maxTextTypo" \(known: maxTextLength, maxListLength\)/,
      ],
      [
        'budget Infinity',
        { budget: { maxListLength: Number.POSITIVE_INFINITY } },
        /options\.gateOptions\.budget\.maxListLength must be a finite non-negative number/,
      ],
    ];
    for (const [label, gateOptions, expected] of badNestedOptions) {
      expect(
        () => new ClosedLoop({ rules: [], surfaceId: 'x', gateOptions: gateOptions as never }),
        label,
      ).toThrow(expected);
    }
    expect(
      () =>
        new ClosedLoop({
          rules: [],
          surfaceId: 'x',
          gateOptions: { limits: { maxDepth: undefined }, budget: { maxTextLength: undefined } } as never,
        }),
    ).not.toThrow();
  });

  it('snapshots gateOptions at construction so caller mutation cannot alter gating', () => {
    const gateOptions: Record<string, unknown> = {};
    const loop = createLoop({ gateOptions: gateOptions as never });
    gateOptions['policy'] = () => ({
      entries: [
        { ruleId: 'late-block', severity: 'critical', action: 'block', nodePath: '<root>', message: 'late' },
      ],
      fixRequests: [],
    });
    gateOptions['limits'] = { maxNodes: 1 };
    const state = loop.propose(CREATE);
    expect(state.staged).not.toBeNull();
    expect(state.denied).toBeNull();

    const limits = { maxNodes: 10_000 };
    const nestedLoop = createLoop({ gateOptions: { limits } });
    limits.maxNodes = 1;
    const nestedState = nestedLoop.propose(CREATE);
    expect(nestedState.staged).not.toBeNull();
    expect(nestedState.denied).toBeNull();
  });

  it('deeply snapshots catalog schemas at construction', () => {
    const catalog = {
      Text: { propsSchema: { type: 'object' as const, required: ['mustRemain'] } },
    };
    const loop = new ClosedLoop({
      rules: [
        {
          id: 'text',
          description: 'emits a Text surface',
          instantiate: (): A2UIMessage => ({
            kind: 'createSurface',
            payload: {
              surfaceId: 'x',
              components: [{ id: 'root', component: 'Text', text: 'hello' }],
            },
          }),
        },
      ],
      surfaceId: 'x',
      gateOptions: { catalog: catalog as Catalog },
    });
    catalog.Text.propsSchema.required.length = 0;

    const state = loop.propose({ ruleId: 'text' });
    expect(state.denied).toEqual({ reason: 'blocked', message: 'proposal blocked by gate' });
    expect(state.staged).toBeNull();
  });

  it('rejects non-JSON catalog values at construction instead of deferring to gate-error', () => {
    const badSchemas = [
      { type: 'object', properties: { text: { const: undefined } } },
      { type: 'object', properties: { text: { const: Number.NaN } } },
      { type: 'object', enum: [Number.POSITIVE_INFINITY] },
      { type: 'object', enum: [Number.NEGATIVE_INFINITY] },
      { type: 'object', required: [undefined] },
    ];
    for (const propsSchema of badSchemas) {
      const catalog = { Text: { propsSchema } } as unknown as Catalog;
      expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', gateOptions: { catalog } })).toThrow(
        /must contain only JSON-like data/,
      );
    }
    const valid = { Text: { propsSchema: { type: 'object', enum: [{ ok: 1 }] } } } as unknown as Catalog;
    expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', gateOptions: { catalog: valid } })).not.toThrow();
  });

  it('preserves own __proto__ catalog keys during the snapshot', () => {
    const catalog = JSON.parse('{"__proto__":{"propsSchema":{"type":"object"}}}') as Record<string, unknown>;
    const loop = new ClosedLoop({
      rules: [
        {
          id: 'proto',
          description: 'emits a __proto__ component',
          instantiate: (): A2UIMessage => ({
            kind: 'createSurface',
            payload: {
              surfaceId: 'x',
              components: [{ id: 'root', component: '__proto__' }],
            },
          }),
        },
      ],
      surfaceId: 'x',
      gateOptions: { catalog: catalog as Catalog },
    });

    const state = loop.propose({ ruleId: 'proto' });
    expect(state.denied).toBeNull();
    expect(state.staged).not.toBeNull();
  });

  it('rejects sparse catalog arrays before scanning index descriptors', () => {
    const length = 20_000;
    let reads = 0;
    const forged = new Proxy([] as unknown[], {
      getOwnPropertyDescriptor(_target, prop) {
        if (prop === 'length') {
          return { value: length, writable: true, enumerable: false, configurable: false };
        }
        reads += 1;
        return { value: 'Text', writable: true, enumerable: true, configurable: true };
      },
      ownKeys() {
        return ['length'];
      },
    });
    expect(() => createLoop({ gateOptions: { catalog: forged } as never })).toThrow(
      'options.gateOptions.catalog must not be sparse',
    );
    expect(reads).toBe(0);
  });

  it('rejects accessor gateOptions slots at construction without running getters', () => {
    let reads = 0;
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'policy', {
      enumerable: true,
      get() {
        reads += 1;
        return () => ({ entries: [], fixRequests: [] });
      },
    });
    expect(() => createLoop({ gateOptions: hostile as never })).toThrow(RangeError);
    expect(reads).toBe(0);
  });

  it('rejects option and gateOptions keys listed in ownKeys whose descriptors vanish', () => {
    const vanishingGateOptions = new Proxy(
      {},
      {
        ownKeys: () => ['policy'],
        getOwnPropertyDescriptor: () => undefined,
      },
    );
    expect(
      () => new ClosedLoop({ rules: [], surfaceId: 'x', gateOptions: vanishingGateOptions as never }),
    ).toThrow(/options\.gateOptions\.policy must be an own data property/);
    const vanishingLimits = new Proxy(
      {},
      {
        ownKeys: () => ['maxDepth'],
        getOwnPropertyDescriptor: () => undefined,
      },
    );
    expect(
      () => new ClosedLoop({ rules: [], surfaceId: 'x', gateOptions: { limits: vanishingLimits as never } }),
    ).toThrow(/options\.gateOptions\.limits\.maxDepth must be an own data property/);
    const vanishingZone = new Proxy(
      { rules: [], surfaceId: 'x' },
      {
        ownKeys: (target) => [...Reflect.ownKeys(target), 'zone'],
        getOwnPropertyDescriptor: (target, key) =>
          key === 'zone' ? undefined : Reflect.getOwnPropertyDescriptor(target, key),
      },
    );
    expect(() => new ClosedLoop(vanishingZone as never)).toThrow(/options\.zone must be an own data property/);
    const vanishingArbitration = new Proxy(
      {},
      {
        ownKeys: () => ['platformPolicy'],
        getOwnPropertyDescriptor: () => undefined,
      },
    );
    expect(
      () => new ClosedLoop({ rules: [], surfaceId: 'x', arbitration: vanishingArbitration as never }),
    ).toThrow(/options\.arbitration\.platformPolicy must be an own data property/);
    expect(
      new ClosedLoop({ rules: [], surfaceId: 'x', gateOptions: { limits: { maxDepth: 8 } } }),
    ).toBeInstanceOf(ClosedLoop);
  });

  it('rejects an array passed as constructor options', () => {
    const arrayOptions = Object.assign([], { surfaceId: 'x', rules: [] });
    expect(() => new ClosedLoop(arrayOptions as never)).toThrow(TypeError);
  });

  it('rejects unknown option keys instead of silently dropping host intent', () => {
    // "gateOption" (typo) used to be ignored, so the loop ran the gate with {}
    // options (no catalog whitelist, no policy) while the host believed they
    // were configured; "zoneName" silently fell back to the "main" zone.
    expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', gateOption: {} } as never)).toThrow(RangeError);
    expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', zoneName: 'panel' } as never)).toThrow(RangeError);
    expect(() => new ClosedLoop({ rules: [], surfaceId: 'x', ruleset: [] } as never)).toThrow(RangeError);
  });

  it('rejects unknown arbitration keys instead of silently dropping host intent', () => {
    // "userPrefernce" (typo) used to be ignored, so the platform policy applied
    // while the host believed the user preference won.
    expect(() =>
      new ClosedLoop({ rules: [], surfaceId: 'x', arbitration: { userPrefernce: 'never' } as never }),
    ).toThrow(RangeError);
    expect(() =>
      new ClosedLoop({ rules: [], surfaceId: 'x', arbitration: { platformPolicy: 'auto', extra: 1 } as never }),
    ).toThrow(RangeError);
  });

  it('rejects invalid arbitration policy values at construction', () => {
    for (const key of ['userPreference', 'platformPolicy', 'agentRequest'] as const) {
      for (const bad of ['yes', '', 'never ', 1, null, true]) {
        expect(
          () => new ClosedLoop({ rules: [], surfaceId: 'x', arbitration: { [key]: bad } as never }),
        ).toThrow(RangeError);
      }
    }
    const valid = new ClosedLoop({
      rules: [],
      surfaceId: 'x',
      arbitration: { userPreference: 'never', platformPolicy: 'auto', agentRequest: 'user-confirm' },
    });
    expect(valid).toBeInstanceOf(ClosedLoop);
    expect(
      new ClosedLoop({ rules: [], surfaceId: 'x', arbitration: { userPreference: undefined } }),
    ).toBeInstanceOf(ClosedLoop);
  });

  it('rejects non-enumerable unknown option and arbitration keys', () => {
    const hiddenOptions: Record<string, unknown> = { rules: [], surfaceId: 'x' };
    Object.defineProperty(hiddenOptions, 'gateOption', { value: {}, enumerable: false });
    expect(() => new ClosedLoop(hiddenOptions as never)).toThrow(/unknown key "gateOption"/);
    const hiddenArbitration: Record<string, unknown> = { platformPolicy: 'auto' };
    Object.defineProperty(hiddenArbitration, 'userPrefernce', { value: 'never', enumerable: false });
    expect(() =>
      new ClosedLoop({ rules: [], surfaceId: 'x', arbitration: hiddenArbitration as never }),
    ).toThrow(/unknown key "userPrefernce"/);
  });

  it('rejects symbol own option, arbitration, and gateOptions keys', () => {
    const symbolicOptions: Record<PropertyKey, unknown> = { rules: [], surfaceId: 'x' };
    symbolicOptions[Symbol('extra')] = true;
    expect(() => new ClosedLoop(symbolicOptions as never)).toThrow(/unknown key "Symbol\(extra\)"/);

    const symbolicArbitration: Record<PropertyKey, unknown> = { platformPolicy: 'auto' };
    symbolicArbitration[Symbol('extra')] = true;
    expect(() =>
      new ClosedLoop({ rules: [], surfaceId: 'x', arbitration: symbolicArbitration as never }),
    ).toThrow(/unknown key "Symbol\(extra\)"/);

    const symbolicGateOptions: Record<PropertyKey, unknown> = {};
    symbolicGateOptions[Symbol('extra')] = true;
    expect(() =>
      new ClosedLoop({ rules: [], surfaceId: 'x', gateOptions: symbolicGateOptions as never }),
    ).toThrow(/Symbol\(extra\)/);
  });

  it('snapshots arbitration request at construction so later mutation cannot alter staging', () => {
    const arbitration: { platformPolicy?: 'auto' | 'user-confirm' } = { platformPolicy: 'auto' };
    const loop = createLoop({ arbitration });
    arbitration.platformPolicy = 'user-confirm';
    const state = loop.propose(CREATE);
    expect(state.staged).not.toBeNull();
    expect(state.staged!.confirmation).toBe('auto');
  });
});

describe('stage 异常单帧隔离', () => {
  it('hostile non-Error thrown by policy evaluation becomes a block without coercion', () => {
    let reads = 0;
    const hostile = {
      toString() {
        reads += 1;
        throw new Error('toString must not run');
      },
      valueOf() {
        reads += 1;
        throw new Error('valueOf must not run');
      },
      [Symbol.toPrimitive]() {
        reads += 1;
        throw new Error('toPrimitive must not run');
      },
    };
    const loop = createLoop({
      gateOptions: {
        policy: () => {
          throw hostile;
        },
      },
    });
    const state = loop.propose(CREATE);
    expect(state.denied).toEqual({ reason: 'blocked', message: 'proposal blocked by gate' });
    expect(state.staged).toBeNull();
    expect(state.applied).toBeNull();
    expect(state.queueFrames).toBe(0);
    expect(loop.adapterSnapshot().surfaces).toEqual([]);
    expect(reads).toBe(0);
  });
});

describe('闭环主流程（propose → gate → preview → confirm）', () => {
  it('全链路：create → chip → details 三次确认，树逐级生长', () => {
    const loop = createLoop();
    expect(loop.getRuleIds()[0]).toBe('create-restaurant-list');
    expect(loop.getLastIngestResult()).toBeNull();

    let state: ClosedLoopState = loop.propose(CREATE);
    expect(state.staged).not.toBeNull();
    expect(state.applied).toBeNull();
    expect(state.denied).toBeNull();
    expect(state.locked).toBe(false);
    expect(state.queueFrames).toBe(0); // 同步帧边界流：处理完即清空
    expect(state.resyncRequired).toBe(false);
    const createStaged = state.staged!;
    expect(createStaged.verdict).toBe('pass');
    expect(createStaged.diff.added.length).toBeGreaterThan(0);
    expect(createStaged.diff.removed).toHaveLength(0);
    expect(createStaged.diff.unchangedCount).toBe(0); // 基线为 null：全树 added

    // 预览与 commit 消费同一 IR′ 引用（v2 §9.1 判定标准）
    const committed = loop.confirm();
    expect(committed.status).toBe('committed');
    expect(committed.proposal!.irPrime).toBe(createStaged.irPrime);

    state = loop.state();
    expect(state.applied!.id).toBe(createStaged.id);
    expect(state.staged).toBeNull();
    expect(loop.getCommittedFrames()).toHaveLength(1);
    expect(loop.getStagedFrame()).toBeNull();

    state = loop.propose(CHIP);
    expect(state.staged).not.toBeNull();
    // 位置键控 diff：chip 插入引起兄弟索引整体漂移（added+removed+changed 并存）
    expect(state.staged!.diff.added.length).toBeGreaterThan(0);
    expect(state.staged!.diff.removed.length).toBeGreaterThan(0);
    loop.confirm();

    state = loop.propose(DETAILS);
    expect(state.staged).not.toBeNull();
    loop.confirm();

    const surface = surfaceOf(loop);
    expect(findById(surface.ir!, 'filter_chip')).not.toBeNull();
    expect(findById(surface.ir!, 'details_card')).not.toBeNull();
    expect(findById(surface.ir!, 'footer')!.slots['children']!).toHaveLength(1);
    expect(loop.getCommittedFrames().map((record) => record.committedSeq)).toEqual([2, 4, 6]);
    assertReplayInvariant(loop);
  });

  it('getStagedFrame/getCommittedFrames 返回隔离副本：外部变异不污染内部重放源', () => {
    const loop = createLoop();
    loop.propose(CREATE);
    const stagedBefore = JSON.stringify(loop.getStagedFrame());
    const stagedCopy = loop.getStagedFrame()!;
    (stagedCopy.payload as Record<string, unknown>)['surfaceId'] = 'tampered';
    expect(JSON.stringify(loop.getStagedFrame())).toBe(stagedBefore);

    loop.confirm();
    const committedBefore = JSON.stringify(loop.getCommittedFrames());
    const framesCopy = loop.getCommittedFrames() as Array<{ committedSeq: number; message: typeof stagedCopy }>;
    framesCopy.push({ committedSeq: 999, message: stagedCopy });
    (framesCopy[0]!.message.payload as Record<string, unknown>)['surfaceId'] = 'tampered-again';
    expect(loop.getCommittedFrames()).toHaveLength(1);
    expect(JSON.stringify(loop.getCommittedFrames())).toBe(committedBefore);
    assertReplayInvariant(loop);
  });

  it('state()/getLastIngestResult() expose frozen snapshots: mutation cannot poison loop', () => {
    const loop = createLoop();
    loop.propose(CREATE);
    loop.confirm();
    const deniedState = loop.propose(BLOCKED);
    expect(deniedState.denied).not.toBeNull();
    expect(Object.isFrozen(deniedState)).toBe(true);
    expect(Object.isFrozen(deniedState.denied)).toBe(true);
    expect(() => {
      (deniedState.denied as { message: string }).message = 'forged';
    }).toThrow(TypeError);
    expect(loop.state().denied?.message).toBe('proposal blocked by gate');

    const ingest = loop.getLastIngestResult()!;
    expect(Object.isFrozen(ingest)).toBe(true);
    expect(() => {
      (ingest as { status: string }).status = 'dropped-invalid';
    }).toThrow(TypeError);
    expect(loop.getLastIngestResult()!.status).toBe('queued');
  });

  it('confirm/discard 无 staged 时为幂等 no-op（不抛错）', () => {
    const loop = createLoop();
    expect(loop.confirm().status).toBe('no-staged');
    expect(loop.discard().status).toBe('no-staged');
    expect(loop.revert().status).toBe('no-snapshot');
  });

  it('discard：staged 中止 + adapter 回滚到 applied 基线', () => {
    const loop = createLoop();
    loop.propose(CREATE);
    loop.confirm();
    const baselineSnapshot = loop.adapterSnapshot();

    loop.propose(CHIP);
    expect(loop.state().staged).not.toBeNull();
    expect(findById(surfaceOf(loop).ir!, 'filter_chip')).not.toBeNull(); // 预览可见

    const result = loop.discard();
    expect(result.status).toBe('aborted');
    const state = loop.state();
    expect(state.staged).toBeNull();
    expect(loop.getStagedFrame()).toBeNull();
    expect(loop.adapterSnapshot()).toEqual(baselineSnapshot);
    expect(findById(surfaceOf(loop).ir!, 'filter_chip')).toBeNull();
    expect(zoneCounts(loop).ignore).toBe(1);
  });
});

describe('回滚（revert）', () => {
  it('session 与 adapter 同步回滚；dataModel.sortOrder 一并恢复（resync 纪律测量点）', () => {
    const loop = createLoop();
    loop.propose(CREATE);
    loop.confirm();
    loop.propose(CHIP);
    loop.confirm();

    loop.propose(SORT);
    // 结构不变提案：diff 全 unchanged（dataModel 不进 IR 树）
    const sortStaged = loop.state().staged!;
    expect(sortStaged.diff.added).toHaveLength(0);
    expect(sortStaged.diff.removed).toHaveLength(0);
    expect(sortStaged.diff.changed).toHaveLength(0);
    expect(sortStaged.diff.unchangedCount).toBeGreaterThan(0);
    loop.confirm();

    let surface = surfaceOf(loop);
    expect(surface.dataModel['sortOrder']).toBe('rating');
    expect(findById(surface.ir!, 'filter_chip')).not.toBeNull();

    const result = loop.revert(1);
    expect(result.status).toBe('reverted');
    expect(result.snapshot!.id).toBe(loop.state().applied!.id);

    surface = surfaceOf(loop);
    expect(surface.dataModel['sortOrder']).toBeUndefined(); // 回滚只能经 adapter 重放
    expect(findById(surface.ir!, 'filter_chip')).not.toBeNull(); // chip 是第 2 次提交，保留
    expect(findById(surface.ir!, 'details_card')).toBeNull();
    expect(loop.getCommittedFrames().map((record) => record.committedSeq)).toEqual([2, 4]);

    // 再回滚两步越界 → no-snapshot；一步回到 create
    expect(loop.revert(2).status).toBe('no-snapshot');
    expect(loop.revert(1).status).toBe('reverted');
    surface = surfaceOf(loop);
    expect(surface.dataModel['restaurants']).toBeDefined();
    expect(findById(surface.ir!, 'filter_chip')).toBeNull();
    expect(zoneCounts(loop).rollback).toBe(2);
    assertReplayInvariant(loop);
  });

  it('revert clears a staged preview based on the reverted cursor', () => {
    const loop = createLoop();
    loop.propose(CREATE);
    loop.confirm();
    loop.propose(CHIP);
    loop.confirm();
    loop.propose(DETAILS);
    expect(loop.state().staged).not.toBeNull();
    expect(loop.revert(1).status).toBe('reverted');
    expect(loop.state().staged).toBeNull();
    expect(loop.getStagedFrame()).toBeNull();
    expect(findById(surfaceOf(loop).ir!, 'details_card')).toBeNull();
    assertReplayInvariant(loop);
  });

  it('ringSize 3：第 4 次提交逐出最旧快照；帧日志保留全链（重放源不因逐出而剪）', () => {
    const loop = createLoop({ ringSize: 3 });
    loop.propose(CREATE);
    loop.confirm();
    loop.propose(CHIP);
    loop.confirm();
    loop.propose(DETAILS);
    loop.confirm();
    loop.propose(SORT);
    loop.confirm();
    expect(loop.getCommittedFrames()).toHaveLength(4); // createSurface 帧仍在日志

    expect(loop.revert(3).status).toBe('no-snapshot'); // 深度只剩 2
    expect(loop.revert(2).status).toBe('reverted'); // 回到 chip
    const surface = surfaceOf(loop);
    expect(findById(surface.ir!, 'filter_chip')).not.toBeNull();
    expect(findById(surface.ir!, 'details_card')).toBeNull();
    expect(loop.getCommittedFrames().map((record) => record.committedSeq)).toEqual([2, 4]);
    assertReplayInvariant(loop);
  });
});

describe('拒绝路径（fail-closed：denied + adapter 回滚）', () => {
  it('gate 拦截（blocked-deep-chain，33 > maxDepth 32）→ denied(blocked)', () => {
    const loop = createLoop();
    loop.propose(CREATE);
    loop.confirm();
    const before = loop.adapterSnapshot();

    const state = loop.propose(BLOCKED);
    expect(state.denied).toEqual({ reason: 'blocked', message: 'proposal blocked by gate' });
    expect(state.staged).toBeNull();
    expect(loop.adapterSnapshot()).toEqual(before);
    expect(loop.getLastIngestResult()!.status).toBe('queued');
    const counts = zoneCounts(loop);
    expect(counts.deniedBlocked).toBe(1);
    expect(counts.proposals).toBe(1); // stage 被拒不进 proposals 口径
  });

  it('rejects adapter issues instead of staging a partial/no-op IR', () => {
    const loop = createLoop({ rules: [SPECIAL_RULES.find((rule) => rule.id === 'invalid-components')!, ...createDemoRules(DEMO_SURFACE_ID)] });
    loop.propose(CREATE);
    loop.confirm();
    const before = loop.adapterSnapshot();
    const state = loop.propose({ ruleId: 'invalid-components' });
    expect(state.denied?.reason).toBe('gate-error');
    expect(state.denied?.message).toContain('adapter rejected frame');
    expect(state.staged).toBeNull();
    expect(loop.adapterSnapshot()).toEqual(before);
  });

  it('rejects a foreign surface even when the target surface already exists', () => {
    const loop = createLoop({ rules: [SPECIAL_RULES[1]!, ...createDemoRules(DEMO_SURFACE_ID)] });
    loop.propose(CREATE);
    loop.confirm();
    const before = loop.adapterSnapshot();
    const state = loop.propose({ ruleId: 'stray-surface' });
    expect(state.denied?.reason).toBe('gate-error');
    expect(state.staged).toBeNull();
    expect(loop.adapterSnapshot()).toEqual(before);
  });

  it('帧结构非法（未知 kind）→ denied(gate-error)，不触碰 adapter', () => {
    const loop = createLoop({ rules: [SPECIAL_RULES[0]!, ...createDemoRules(DEMO_SURFACE_ID)] });
    const state = loop.propose({ ruleId: 'garbage' });
    expect(state.denied).toEqual({
      reason: 'gate-error',
      message: 'frame is not a valid A2UI message',
    });
    expect(loop.adapterSnapshot().surfaces).toHaveLength(0);
    expect(loop.metrics.snapshot().global.counts.proposals).toBe(0);
  });

  it('规则帧指向未知 surface → denied(gate-error) + 回滚', () => {
    const loop = createLoop({ rules: [SPECIAL_RULES[1]!, ...createDemoRules(DEMO_SURFACE_ID)] });
    const state = loop.propose({ ruleId: 'stray-surface' });
    expect(state.denied!.reason).toBe('gate-error');
    expect(state.denied!.message).toContain('not renderable');
    expect(loop.adapterSnapshot().surfaces).toHaveLength(0);
    expect(loop.adapterSnapshot().issues).toHaveLength(0); // 回滚清掉了 unknown-surface 记录
  });

  it('非 JSON 帧（函数值）→ dropped-invalid，不进帧边界流', () => {
    const loop = createLoop({ rules: [SPECIAL_RULES[2]!, ...createDemoRules(DEMO_SURFACE_ID)] });
    const state = loop.propose({ ruleId: 'invalid-frame' });
    expect(loop.getLastIngestResult()!.status).toBe('dropped-invalid');
    expect(state.staged).toBeNull();
    expect(state.denied).toBeNull();
    expect(state.queueFrames).toBe(0);
    expect(loop.metrics.snapshot().global.counts.proposals).toBe(0);
  });

  it('超预算帧（300KB > maxFrameBytes 256KB）→ dropped-oversized', () => {
    const loop = createLoop({ rules: [SPECIAL_RULES.find((rule) => rule.id === 'oversized-frame')!, ...createDemoRules(DEMO_SURFACE_ID)] });
    const state = loop.propose({ ruleId: 'oversized-frame' });
    const ingest = loop.getLastIngestResult()!;
    expect(ingest.status).toBe('dropped-oversized');
    expect(ingest.frameBytes).toBeGreaterThan(256 * 1024);
    expect(state.staged).toBeNull();
    expect(state.queueFrames).toBe(0);
    expect(loop.metrics.snapshot().global.counts.proposals).toBe(0);
  });
});

describe('zone 锁与 supersede（v2 §9.1/§9.2）', () => {
  it('user-lock：lock 中止 staged 并回滚；锁内提议 denied(user-lock)；unlock 恢复', () => {
    const loop = createLoop();
    loop.propose(CREATE);
    loop.confirm();
    loop.propose(CHIP);
    expect(loop.state().staged).not.toBeNull();

    loop.lock();
    let state = loop.state();
    expect(state.locked).toBe(true);
    expect(state.staged).toBeNull();
    expect(loop.getStagedFrame()).toBeNull();
    expect(findById(surfaceOf(loop).ir!, 'filter_chip')).toBeNull(); // staged 效果已回滚

    state = loop.propose(CHIP);
    expect(state.denied).toEqual({ reason: 'user-lock', message: 'zone is locked by user' });
    expect(zoneCounts(loop).deniedUserLock).toBe(1);

    loop.unlock();
    state = loop.propose(CHIP);
    expect(state.locked).toBe(false);
    expect(state.denied).toBeNull();
    expect(state.staged).not.toBeNull();
    assertReplayInvariant(loop);
  });

  it('supersede：新提议取代旧 staged，源帧与预览树同步切换', () => {
    const loop = createLoop();
    loop.propose(CREATE);
    loop.confirm();

    loop.propose(CHIP);
    const chipFrame = loop.getStagedFrame();
    const chipStagedId = loop.state().staged!.id;

    loop.propose(DETAILS);
    const state = loop.state();
    expect(state.staged!.id).not.toBe(chipStagedId);
    expect(loop.getStagedFrame()).not.toEqual(chipFrame);
    // 预览树 = applied 基线 + 新帧（不叠加未确认的 chip）
    expect(findById(surfaceOf(loop).ir!, 'details_card')).not.toBeNull();
    expect(findById(surfaceOf(loop).ir!, 'filter_chip')).toBeNull();
    const counts = zoneCounts(loop);
    expect(counts.proposals).toBe(3);
    expect(counts.ignore).toBe(1); // chip 提案被 superseded
  });
});

describe('指标口径校准（测量装置标定，v2 §11.2）', () => {
  it('全类别脚本 → 精确计数/比率/健康判定', () => {
    const loop = createLoop();
    loop.propose(CREATE);
    loop.confirm(); // acceptAsIs
    loop.propose(CHIP);
    loop.discard(); // ignore
    loop.propose(CHIP);
    loop.noteUserEdit();
    loop.confirm(); // acceptAfterEdit
    loop.propose(DETAILS);
    loop.propose(SORT); // details 被 superseded → ignore；sort staged
    loop.confirm(); // acceptAsIs
    loop.propose(BLOCKED); // denied-blocked
    loop.revert(1); // rollback（撤 sort，恢复到 chip）
    loop.lock(); // activeLock（staged 为空，无中止）
    loop.propose(CHIP); // denied-user-lock
    loop.unlock();

    expect(zoneCounts(loop)).toEqual({
      proposals: 5,
      committed: 3,
      transformedCommitted: 0,
      acceptAsIs: 2,
      acceptAfterEdit: 1,
      autoApplied: 0,
      rollback: 1,
      ignore: 2,
      abandonedAfterEdit: 0,
      activeLock: 1,
      dormantLock: 0,
      deniedBlocked: 1,
      deniedUserLock: 1,
      edits: 1,
    });

    const zone = zoneReport(loop);
    expect(zone.rates.interactionRate).toBe(0.8);
    expect(zone.rates.directAcceptRate).toBe(0.5);
    expect(zone.rates.rollbackRate).toBeCloseTo(1 / 3, 12);
    expect(zone.rates.dormantShare).toBe(0);
    expect(zone.rates.gateBlockRate).toBeCloseTo(1 / 3, 12);
    expect(zone.rates.autoFixRate).toBe(0);
    expect(zone.health.engagementGate).toBe('pass');
    expect(zone.health.falseGreenRisk).toBe(false);
    expect(zone.everInteracted).toBe(true);

    // 终态：帧日志剪到恢复点，adapter 无 sortOrder（resync 已恢复）
    expect(loop.getCommittedFrames().map((record) => record.committedSeq)).toEqual([2, 5]);
    expect(surfaceOf(loop).dataModel['sortOrder']).toBeUndefined();
    // 单 zone：全局聚合 = zone 口径
    expect(loop.metrics.snapshot().global.counts).toEqual(zone.counts);
    assertReplayInvariant(loop);
  });
});

describe('确定性（无时钟无随机）', () => {
  it('同一脚本 ×100 恒得同一终态（状态/adapter/指标/帧日志）', () => {
    const run = (): string => {
      const loop = createLoop();
      loop.propose(CREATE);
      loop.confirm();
      loop.propose(CHIP);
      loop.discard();
      loop.propose(CHIP);
      loop.noteUserEdit();
      loop.confirm();
      loop.propose(DETAILS);
      loop.propose(SORT);
      loop.confirm();
      loop.propose(BLOCKED);
      loop.revert(1);
      loop.lock();
      loop.propose(CHIP);
      loop.unlock();
      return JSON.stringify({
        state: loop.state(),
        adapter: loop.adapterSnapshot(),
        metrics: loop.metrics.snapshot(),
        frames: loop.getCommittedFrames(),
        stagedFrame: loop.getStagedFrame(),
        ingest: loop.getLastIngestResult(),
      });
    };
    const expected = run();
    for (let i = 0; i < 100; i++) {
      expect(run()).toBe(expected);
    }
  });
});

describe('性质测试（fast-check）', () => {
  type Op =
    | { kind: 'propose'; goal: ProposerGoal }
    | { kind: 'confirm' }
    | { kind: 'discard' }
    | { kind: 'revert'; steps: number }
    | { kind: 'lock' }
    | { kind: 'unlock' }
    | { kind: 'noteUserEdit' };

  const OP_GOALS: ProposerGoal[] = [
    CREATE,
    CHIP,
    DETAILS,
    SORT,
    BLOCKED,
    { ruleId: 'garbage' },
    { ruleId: 'stray-surface' },
    { ruleId: 'invalid-frame' },
    { ruleId: 'oversized-frame' },
  ];

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.constantFrom(...OP_GOALS).map((goal): Op => ({ kind: 'propose', goal })),
    fc.constant<Op>({ kind: 'confirm' }),
    fc.constant<Op>({ kind: 'discard' }),
    fc.integer({ min: 1, max: 3 }).map((steps): Op => ({ kind: 'revert', steps })),
    fc.constant<Op>({ kind: 'lock' }),
    fc.constant<Op>({ kind: 'unlock' }),
    fc.constant<Op>({ kind: 'noteUserEdit' }),
  );

  function propertyLoop(): ClosedLoop {
    return new ClosedLoop({
      rules: [...SPECIAL_RULES, ...createDemoRules(DEMO_SURFACE_ID)],
      surfaceId: DEMO_SURFACE_ID,
    });
  }

  function applyOp(loop: ClosedLoop, op: Op): void {
    switch (op.kind) {
      case 'propose':
        loop.propose(op.goal);
        break;
      case 'confirm':
        loop.confirm();
        break;
      case 'discard':
        loop.discard();
        break;
      case 'revert':
        loop.revert(op.steps);
        break;
      case 'lock':
        loop.lock();
        break;
      case 'unlock':
        loop.unlock();
        break;
      case 'noteUserEdit':
        loop.noteUserEdit();
        break;
    }
  }

  it('重放不变量 ×100：任意操作序列后 adapter ≡ committed(+staged) 重放', () => {
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 24 }), (ops) => {
        const loop = propertyLoop();
        for (const op of ops) {
          applyOp(loop, op);
          assertReplayInvariant(loop);
        }
      }),
      { numRuns: 100 },
    );
  }, 30_000);

  it('确定性 ×100：同一操作序列双执行恒得同一终态', () => {
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 24 }), (ops) => {
        const a = propertyLoop();
        const b = propertyLoop();
        for (const op of ops) {
          applyOp(a, op);
          applyOp(b, op);
        }
        expect(JSON.stringify(a.state())).toBe(JSON.stringify(b.state()));
        expect(JSON.stringify(a.adapterSnapshot())).toBe(JSON.stringify(b.adapterSnapshot()));
        expect(JSON.stringify(a.metrics.snapshot())).toBe(JSON.stringify(b.metrics.snapshot()));
        expect(JSON.stringify(a.getCommittedFrames())).toBe(JSON.stringify(b.getCommittedFrames()));
      }),
      { numRuns: 100 },
    );
  }, 30_000);
});

describe('ClosedLoop gate option integer validation (KAN-507)', () => {
  it('rejects fractional and unsafe integer limits/budget values at construction', () => {
    for (const gateOptions of [
      { limits: { maxDepth: 1.5 } },
      { budget: { maxListLength: Number.MAX_SAFE_INTEGER + 1 } },
    ]) {
      expect(
        () => new ClosedLoop({ rules: [], surfaceId: 'x', gateOptions: gateOptions as never }),
      ).toThrow(/safe integer/);
    }
  });
});
