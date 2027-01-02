import type { A2UIMessage } from '@genui/adapter-a2ui';
import { describe, expect, it } from 'vitest';
import { createDemoRules, DEMO_SURFACE_ID, RuleProposer } from '../src';
import type { ProposerGoal, ProposerRule } from '../src';

const RESTAURANTS = [
  { name: 'The Italian Kitchen', cuisine: 'Italian', rating: '4.8' },
  { name: 'Golden Dragon', cuisine: 'Chinese', rating: '4.5' },
  { name: 'Blue Ocean Sushi', cuisine: 'Japanese', rating: '4.6' },
];

const CREATE: ProposerGoal = {
  ruleId: 'create-restaurant-list',
  params: { restaurants: RESTAURANTS },
};
const CHIP: ProposerGoal = { ruleId: 'add-filter-chip', params: { label: 'Open now' } };
const DETAILS: ProposerGoal = {
  ruleId: 'show-restaurant-details',
  params: { name: 'Pasta Bar', rating: '4.7', distance: '0.4 mi', deliveryTime: '15-25 min' },
};
const SORT: ProposerGoal = { ruleId: 'set-sort-order', params: { field: 'rating' } };
const BLOCKED: ProposerGoal = { ruleId: 'blocked-deep-chain' };

const DEMO_GOALS: ProposerGoal[] = [CREATE, CHIP, DETAILS, SORT, BLOCKED];

function record(value: A2UIMessage, key: string): unknown {
  return value.payload[key];
}

describe('demo 规则目录（1.11 提议源，5 规则）', () => {
  it('createDemoRules 返回 5 条固定顺序规则（pin 1.10/1.11 目录）', () => {
    expect(createDemoRules(DEMO_SURFACE_ID).map((rule) => rule.id)).toEqual([
      'create-restaurant-list',
      'add-filter-chip',
      'show-restaurant-details',
      'set-sort-order',
      'blocked-deep-chain',
    ]);
  });

  it('DEMO_SURFACE_ID 固定为 restaurant-finder（demo/e2e 契约）', () => {
    expect(DEMO_SURFACE_ID).toBe('restaurant-finder');
  });

  it('demo rule.instantiate snapshots params instead of reading inherited fields or invoking getters', () => {
    const rules = createDemoRules();
    const chip = rules.find((rule) => rule.id === 'add-filter-chip')!;
    const list = rules.find((rule) => rule.id === 'create-restaurant-list')!;
    const blocked = rules.find((rule) => rule.id === 'blocked-deep-chain')!;
    const inherited = Object.assign(Object.create({ label: 'inherited-label' }), {});
    expect(() => chip.instantiate(inherited as never)).toThrow(/params must be a JSON object/);

    let labelGetterCalls = 0;
    const getterParams: Record<string, unknown> = {};
    Object.defineProperty(getterParams, 'label', {
      enumerable: true,
      get() {
        labelGetterCalls += 1;
        return 'getter-label';
      },
    });
    expect(() => chip.instantiate(getterParams as never)).toThrow(/params must be a JSON object/);
    expect(labelGetterCalls).toBe(0);

    const arrayParams: unknown[] = [];
    (arrayParams as unknown as Record<string, unknown>)['label'] = 'array-label';
    expect(() => chip.instantiate(arrayParams as never)).toThrow(/params must be a JSON object/);

    let entryGetterCalls = 0;
    const arrayWithGetter: unknown[] = [];
    Object.defineProperty(arrayWithGetter, '0', {
      enumerable: true,
      configurable: true,
      get() {
        entryGetterCalls += 1;
        return RESTAURANTS[0]!;
      },
    });
    arrayWithGetter.length = 1;
    expect(() => list.instantiate({ restaurants: arrayWithGetter } as never)).toThrow(/params must be a JSON object/);
    expect(entryGetterCalls).toBe(0);
    expect(() => list.instantiate(Object.create({ restaurants: RESTAURANTS }) as never)).toThrow(
      /params must be a JSON object/,
    );
    expect(() => blocked.instantiate('nope' as never)).toThrow(/params must be a JSON object/);

    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { label: 'Open now' });
    const frame = chip.instantiate(nullProto as never);
    expect(frame.kind).toBe('updateComponents');
    expect(JSON.stringify(frame)).toContain('Open now');
  });
});

describe('RuleProposer 注册期校验（fail-loud）', () => {
  it('rules 非数组抛 TypeError', () => {
    expect(() => new RuleProposer('nope' as unknown as readonly ProposerRule[])).toThrow(TypeError);
    expect(() => new RuleProposer(42 as unknown as readonly ProposerRule[])).toThrow(TypeError);
  });

  it('规则非对象抛 TypeError', () => {
    expect(() => new RuleProposer([null as unknown as ProposerRule])).toThrow(TypeError);
    expect(() => new RuleProposer(['x' as unknown as ProposerRule])).toThrow(TypeError);
  });

  it('rule.id 空/非字符串抛 RangeError', () => {
    expect(() => new RuleProposer([{ ...CHIP_RULE(), id: '' }])).toThrow(RangeError);
    expect(() => new RuleProposer([{ ...CHIP_RULE(), id: 7 as unknown as string }])).toThrow(RangeError);
    for (const blank of ['   ', '\t\n', '\u00a0', '\u2003']) {
      expect(() => new RuleProposer([{ ...CHIP_RULE(), id: blank }])).toThrow(RangeError);
    }
  });

  it('description 非字符串抛 TypeError', () => {
    expect(() => new RuleProposer([{ ...CHIP_RULE(), description: 1 as unknown as string }])).toThrow(TypeError);
  });

  it('rejects unknown own rule fields instead of silently dropping configuration', () => {
    const customRule = {
      id: 'custom-prefix',
      description: 'uses a prefix field',
      prefix: 'Hi',
      instantiate(params: Record<string, unknown>) {
        return {
          kind: 'createSurface',
          surfaceId: 's',
          payload: { text: `${String((this as { prefix?: unknown }).prefix)}:${String(params['name'] ?? '')}` },
        };
      },
    };
    expect(() => new RuleProposer([customRule as never])).toThrow(
      /rule "custom-prefix" has unknown key "prefix"/,
    );
    const typoRule = CHIP_RULE();
    Object.defineProperty(typoRule, 'preifx', { value: 'Hi', enumerable: false });
    expect(() => new RuleProposer([typoRule])).toThrow(/unknown key "preifx"/);
    const symbolRule: Record<string | symbol, unknown> = { ...CHIP_RULE() };
    symbolRule[Symbol('extra')] = true;
    expect(() => new RuleProposer([symbolRule as unknown as ProposerRule])).toThrow(
      /unknown key "Symbol\(extra\)"/,
    );
    expect(new RuleProposer(createDemoRules()).getRuleIds()).toHaveLength(5);
  });

  it('instantiate 非函数抛 TypeError', () => {
    expect(() => new RuleProposer([{ ...CHIP_RULE(), instantiate: 'nope' as unknown as ProposerRule['instantiate'] }])).toThrow(TypeError);
  });

  it('重复规则 id 抛 RangeError', () => {
    const rules = createDemoRules();
    expect(() => new RuleProposer([...rules, rules[0]!])).toThrow(/duplicate rule id/u);
  });

  it('rejects prototype-inherited rule fields, goals, params and restaurant entries', () => {
    const rule = CHIP_RULE();
    expect(() => new RuleProposer([Object.create(rule) as ProposerRule])).toThrow(TypeError);
    const proposer = new RuleProposer(createDemoRules());
    expect(() =>
      proposer.propose(Object.create({ ruleId: 'add-filter-chip', params: { label: 'Open now' } }) as ProposerGoal),
    ).toThrow(TypeError);
    expect(() =>
      proposer.propose({ ruleId: 'add-filter-chip', params: Object.create({ label: 'Open now' }) }),
    ).toThrow(RangeError);
    expect(() =>
      proposer.propose({
        ruleId: 'create-restaurant-list',
        params: { restaurants: [Object.create({ name: 'A', cuisine: 'B', rating: '4.0' })] },
      }),
    ).toThrow(RangeError);
  });

  it('rejects a listed goal.params whose descriptor disappears', () => {
    const proposer = new RuleProposer(createDemoRules());
    const hideParams = <T extends object>(target: T): T =>
      new Proxy(target, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === 'params' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      });
    const chipTarget = { ruleId: 'add-filter-chip', params: { label: 'Open now' } };
    const hiddenChip = hideParams(chipTarget);
    expect(() => proposer.propose(hiddenChip as ProposerGoal)).toThrow(
      /goal\.params must be an own data property/,
    );
    expect(chipTarget.params.label).toBe('Open now');

    const blockedTarget = { ruleId: 'blocked-deep-chain', params: { invalid: () => 1 } };
    expect(() => proposer.propose(hideParams(blockedTarget) as unknown as ProposerGoal)).toThrow(
      /goal\.params must be an own data property/,
    );
    expect(typeof blockedTarget.params.invalid).toBe('function');
  });

  it('rejects goal params arrays carrying extra own named or symbol properties', () => {
    const proposer = new RuleProposer(createDemoRules());
    const decorate = (array: unknown[], kind: 'named' | 'symbol', enumerable = true): void => {
      if (kind === 'named') {
        Object.defineProperty(array, 'extra', { value: 'hidden', enumerable, configurable: true });
      } else {
        (array as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'hidden';
      }
    };
    for (const kind of ['named', 'symbol'] as const) {
      for (const enumerable of kind === 'named' ? [true, false] : [true]) {
        const restaurants = [...RESTAURANTS];
        decorate(restaurants, kind, enumerable);
        expect(() =>
          proposer.propose({ ruleId: 'create-restaurant-list', params: { restaurants } }),
        ).toThrow(RangeError);
      }
    }
    expect(proposer.propose(CREATE)).toBeDefined();
  });

  it('rejects goal params objects carrying extra symbol properties', () => {
    const proposer = new RuleProposer(createDemoRules());
    const params: Record<string | symbol, unknown> = { restaurants: [...RESTAURANTS] };
    params[Symbol('extra')] = 'hidden';
    expect(() =>
      proposer.propose({ ruleId: 'create-restaurant-list', params } as unknown as ProposerGoal),
    ).toThrow(RangeError);

    const restaurants = RESTAURANTS.map((entry) => ({ ...entry }));
    (restaurants[0] as unknown as Record<string | symbol, unknown>)[Symbol('extra')] = 'hidden';
    expect(() =>
      proposer.propose({ ruleId: 'create-restaurant-list', params: { restaurants } }),
    ).toThrow(RangeError);
  });

  it('snapshots hidden non-enumerable params data fields instead of dropping them', () => {
    let seen: Record<string, unknown> = {};
    const rule = {
      id: 'inspect-hidden',
      description: 'inspect params keys',
      instantiate(params: Record<string, unknown>) {
        seen = params;
        return { kind: 'createSurface', payload: {} };
      },
    };
    const proposer = new RuleProposer([rule as never]);
    const params: Record<string, unknown> = { visible: 'v' };
    Object.defineProperty(params, 'hidden', { value: 'h', enumerable: false, configurable: true });
    proposer.propose({ ruleId: 'inspect-hidden', params } as never);
    expect(Object.keys(seen)).toEqual(['visible', 'hidden']);
    expect(seen.hidden).toBe('h');
    expect(Object.getOwnPropertyDescriptor(seen, 'hidden')?.enumerable).toBe(true);

    let reads = 0;
    const accessorParams: Record<string, unknown> = { visible: 'v' };
    Object.defineProperty(accessorParams, 'secret', {
      enumerable: false,
      get() {
        reads += 1;
        return 'x';
      },
    });
    expect(() =>
      proposer.propose({ ruleId: 'inspect-hidden', params: accessorParams } as never),
    ).toThrow(RangeError);
    expect(reads).toBe(0);
  });

  it('rejects goal objects carrying symbol own keys', () => {
    const proposer = new RuleProposer(createDemoRules());
    const goal: Record<string | symbol, unknown> = {
      ruleId: 'create-restaurant-list',
      params: { restaurants: [...RESTAURANTS] },
    };
    goal[Symbol('extra')] = 'hidden';
    expect(() => proposer.propose(goal as unknown as ProposerGoal)).toThrow(/unknown key/);
  });

  it('snapshots under-reported nested param array indexes using one view without scanning descriptors', () => {
    const proposer = new RuleProposer(createDemoRules());
    const length = 5_000;
    const target = [1];
    let ownKeysCalls = 0;
    let descriptorReads = 0;
    const stateful = new Proxy(target, {
      ownKeys(t) {
        ownKeysCalls += 1;
        return ownKeysCalls === 1 ? ['0', 'length'] : ['length'];
      },
      getOwnPropertyDescriptor(t, key) {
        if (ownKeysCalls === 0) return Reflect.getOwnPropertyDescriptor(t, key);
        if (key === 'length') {
          return { value: length, writable: true, enumerable: false, configurable: false };
        }
        if (typeof key === 'string' && /^\d+$/.test(key)) {
          descriptorReads += 1;
          return { value: 1, writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      },
    });
    expect(() =>
      proposer.propose({
        ruleId: 'add-filter-chip',
        params: { label: 'Open now', extra: stateful as never },
      }),
    ).not.toThrow();
    expect(descriptorReads).toBeLessThanOrEqual(1);
  });

  it('snapshots stateful params once instead of validating multiple views then canonicalizing', () => {
    const small = { label: 'Open now' };
    const bad = { label: () => 1 };
    let ownKeysCalls = 0;
    const stateful = new Proxy(small, {
      ownKeys(target) {
        ownKeysCalls += 1;
        return Reflect.ownKeys(ownKeysCalls <= 1 ? target : bad);
      },
      getOwnPropertyDescriptor(target, key) {
        return Reflect.getOwnPropertyDescriptor(ownKeysCalls <= 1 ? target : bad, key);
      },
      getPrototypeOf() {
        return Object.prototype;
      },
    });
    const proposer = new RuleProposer(createDemoRules());
    const message = proposer.propose({
      ruleId: 'add-filter-chip',
      params: stateful as never,
    });
    expect(ownKeysCalls).toBe(1);
    expect(message.kind).toBe('updateComponents');
  });

  it('keeps params keys from the single validated ownKeys view', () => {
    let ownKeysCalls = 0;
    const params = new Proxy(
      { label: 'Open now' },
      {
        ownKeys(target) {
          ownKeysCalls += 1;
          return ownKeysCalls <= 1 ? Reflect.ownKeys(target) : [];
        },
        getOwnPropertyDescriptor(target, key) {
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        getPrototypeOf() {
          return Object.prototype;
        },
      },
    );
    const proposer = new RuleProposer(createDemoRules());
    const message = proposer.propose({ ruleId: 'add-filter-chip', params: params as never });
    expect(ownKeysCalls).toBe(1);
    expect(message.kind).toBe('updateComponents');
    expect(JSON.stringify(message)).toContain('Open now');
  });

  it('rejects unsafe rule array length descriptors before probing entries', () => {
    let indexReads = 0;
    const proxy = new Proxy([] as unknown[], {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'length') {
          return {
            value: Number.MAX_SAFE_INTEGER + 1,
            writable: true,
            enumerable: false,
            configurable: false,
          };
        }
        if (prop === '0') {
          indexReads += 1;
          throw new Error('must not probe entry zero');
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    expect(() => new RuleProposer(proxy as unknown as readonly ProposerRule[])).toThrow(TypeError);
    expect(indexReads).toBe(0);
  });

  it('rejects rule arrays carrying extra own named or symbol properties', () => {
    for (const enumerable of [true, false]) {
      const rules = [CHIP_RULE()];
      Object.defineProperty(rules, 'extra', { value: 'hidden', enumerable, configurable: true });
      expect(() => new RuleProposer(rules)).toThrow(RangeError);
    }
    const symbolRules = [CHIP_RULE()] as ProposerRule[] & Record<symbol, unknown>;
    symbolRules[Symbol('extra')] = 'hidden';
    expect(() => new RuleProposer(symbolRules)).toThrow(RangeError);
    expect(new RuleProposer([CHIP_RULE()])).toBeInstanceOf(RuleProposer);
  });

  it('rejects sparse rule arrays before scanning index descriptors', () => {
    const length = 20_000;
    const target: unknown[] = [];
    Object.defineProperty(target, 'length', { value: length, writable: true });
    let reads = 0;
    const forged = new Proxy(target, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'length') return Reflect.getOwnPropertyDescriptor(t, 'length');
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop) && Number(prop) < length) {
          reads += 1;
          return undefined;
        }
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    expect(() => new RuleProposer(forged as unknown as readonly ProposerRule[])).toThrow(/rules must not be sparse/);
    expect(reads).toBe(0);
  });

  it('fails closed on hostile proxies and never invokes accessors', () => {
    let reads = 0;
    const accessorRule = CHIP_RULE();
    Object.defineProperty(accessorRule, 'id', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('rule id getter must not run');
      },
    });
    expect(() => new RuleProposer([accessorRule])).toThrow(RangeError);
    expect(() =>
      new RuleProposer([
        new Proxy({}, {
          getPrototypeOf() {
            throw new Error('prototype trap');
          },
        }) as unknown as ProposerRule,
      ]),
    ).toThrow(TypeError);
    expect(() =>
      new RuleProposer(new Proxy([], {
        getOwnPropertyDescriptor() {
          throw new Error('rules length trap');
        },
      }) as unknown as readonly ProposerRule[]),
    ).toThrow(TypeError);

    const proposer = new RuleProposer(createDemoRules());
    const accessorGoal: Record<string, unknown> = {};
    Object.defineProperty(accessorGoal, 'ruleId', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('goal ruleId getter must not run');
      },
    });
    expect(() => proposer.propose(accessorGoal as unknown as ProposerGoal)).toThrow(RangeError);

    const accessorParamsGoal: Record<string, unknown> = { ruleId: 'add-filter-chip' };
    Object.defineProperty(accessorParamsGoal, 'params', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('goal params getter must not run');
      },
    });
    expect(() => proposer.propose(accessorParamsGoal as unknown as ProposerGoal)).toThrow(RangeError);

    const nestedParams: Record<string, unknown> = {};
    Object.defineProperty(nestedParams, 'label', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('nested param getter must not run');
      },
    });
    expect(() =>
      proposer.propose({
        ruleId: 'add-filter-chip',
        params: nestedParams as unknown as ProposerGoal['params'],
      }),
    ).toThrow(RangeError);

    const hostileParamsProxy = new Proxy({}, {
      getPrototypeOf() {
        throw new Error('params prototype trap');
      },
    });
    expect(() =>
      proposer.propose({ ruleId: 'add-filter-chip', params: hostileParamsProxy }),
    ).toThrow(RangeError);
    expect(reads).toBe(0);
  });
});

function CHIP_RULE(): ProposerRule {
  return createDemoRules().find((rule) => rule.id === 'add-filter-chip')!;
}

describe('RuleProposer.propose 校验（fail-loud，不静默降级）', () => {
  const proposer = new RuleProposer(createDemoRules());

  it('goal 非对象抛 TypeError', () => {
    expect(() => proposer.propose(null as unknown as ProposerGoal)).toThrow(TypeError);
    expect(() => proposer.propose('create' as unknown as ProposerGoal)).toThrow(TypeError);
  });

  it('ruleId 空/非字符串抛 RangeError', () => {
    expect(() => proposer.propose({ ruleId: '' })).toThrow(RangeError);
    expect(() => proposer.propose({ ruleId: 1 as unknown as string })).toThrow(RangeError);
    expect(() => proposer.propose({} as ProposerGoal)).toThrow(RangeError);
    for (const blank of ['   ', '\t\n', '\u00a0', '\u2003']) {
      expect(() => proposer.propose({ ruleId: blank })).toThrow(/goal\.ruleId must be a non-empty string/u);
    }
  });

  it('params 非对象抛 RangeError', () => {
    expect(() => proposer.propose({ ruleId: 'add-filter-chip', params: 'x' as unknown as ProposerGoal['params'] })).toThrow(RangeError);
    expect(() => proposer.propose({ ruleId: 'add-filter-chip', params: [1] as unknown as ProposerGoal['params'] })).toThrow(RangeError);
  });

  it('rejects unknown goal keys instead of silently dropping a typoed params field', () => {
    expect(() =>
      proposer.propose({ ruleId: 'blocked-deep-chain', parmas: { label: 'Open now' } } as unknown as ProposerGoal),
    ).toThrow(RangeError);
    expect(() =>
      proposer.propose({
        ruleId: 'add-filter-chip',
        params: { label: 'Open now' },
        extra: true,
      } as unknown as ProposerGoal),
    ).toThrow(RangeError);
  });

  it('rejects non-enumerable unknown goal keys', () => {
    const goal: Record<string, unknown> = { ruleId: 'blocked-deep-chain' };
    Object.defineProperty(goal, 'parmas', { value: { label: 'Open now' }, enumerable: false });
    expect(() => proposer.propose(goal as unknown as ProposerGoal)).toThrow(/unknown key "parmas"/);
  });

  it('未知规则抛 RangeError', () => {
    expect(() => proposer.propose({ ruleId: 'no-such-rule' })).toThrow(/unknown rule/u);
  });

  it('getRuleIds 按注册序；has 查询', () => {
    expect(proposer.getRuleIds()).toEqual([
      'create-restaurant-list',
      'add-filter-chip',
      'show-restaurant-details',
      'set-sort-order',
      'blocked-deep-chain',
    ]);
    expect(proposer.has('set-sort-order')).toBe(true);
    expect(proposer.has('no-such-rule')).toBe(false);
  });
});

describe('demo 规则目录', () => {
  const proposer = new RuleProposer(createDemoRules());

  it('createDemoRules 空 surfaceId 抛 RangeError', () => {
    expect(() => createDemoRules('')).toThrow(RangeError);
    for (const blank of ['   ', '\u00a0', '\u2003']) {
      expect(() => createDemoRules(blank)).toThrow(RangeError);
    }
  });

  it('create-restaurant-list：root[title, cards, footer] + dataModel.restaurants', () => {
    const frame = proposer.propose(CREATE);
    expect(frame.kind).toBe('createSurface');
    expect(record(frame, 'surfaceId')).toBe(DEMO_SURFACE_ID);
    const components = record(frame, 'components') as Array<Record<string, unknown>>;
    const root = components.find((entry) => entry['id'] === 'root')!;
    expect(root['children']).toEqual(['title', 'cards', 'footer']);
    const cards = components.find((entry) => entry['id'] === 'cards')!;
    expect((cards['children'] as string[]).length).toBe(3);
    expect(components.find((entry) => entry['id'] === 'card_0_name')!['text']).toBe(RESTAURANTS[0]!.name);
    expect(record(frame, 'dataModel')).toEqual({ restaurants: RESTAURANTS });
  });

  it('create-restaurant-list：params 校验（空数组/超上限/坏条目/缺字段）', () => {
    const bad: ProposerGoal[] = [
      { ruleId: 'create-restaurant-list', params: {} },
      { ruleId: 'create-restaurant-list', params: { restaurants: [] } },
      { ruleId: 'create-restaurant-list', params: { restaurants: 'x' } },
      { ruleId: 'create-restaurant-list', params: { restaurants: [{ name: 'A' }] } },
      { ruleId: 'create-restaurant-list', params: { restaurants: [{ name: 'A', cuisine: 'B' }] } },
      { ruleId: 'create-restaurant-list', params: { restaurants: [{ name: 'A', cuisine: 'B', rating: '' }] } },
      { ruleId: 'create-restaurant-list', params: { restaurants: [{ name: '   ', cuisine: 'B', rating: '4.0' }] } },
      { ruleId: 'create-restaurant-list', params: { restaurants: [{ name: 'A', cuisine: '\u00a0', rating: '4.0' }] } },
      { ruleId: 'create-restaurant-list', params: { restaurants: [{ name: 'A', cuisine: 'B', rating: '\u2003' }] } },
    ];
    for (const goal of bad) {
      expect(() => proposer.propose(goal), JSON.stringify(goal.params)).toThrow(RangeError);
    }
    const many = Array.from({ length: 21 }, (_, i) => ({ name: `R${i}`, cuisine: 'C', rating: '4.0' }));
    expect(() => proposer.propose({ ruleId: 'create-restaurant-list', params: { restaurants: many } })).toThrow(/at most 20/u);
  });

  it('add-filter-chip：重定义 root + filter_row/filter_chip；label 校验', () => {
    const frame = proposer.propose(CHIP);
    expect(frame.kind).toBe('updateComponents');
    const components = record(frame, 'components') as Array<Record<string, unknown>>;
    expect(components.find((entry) => entry['id'] === 'root')!['children']).toEqual([
      'filter_row',
      'title',
      'cards',
      'footer',
    ]);
    expect(components.find((entry) => entry['id'] === 'filter_chip')!['text']).toBe('Open now');
    expect(() => proposer.propose({ ruleId: 'add-filter-chip', params: {} })).toThrow(RangeError);
    expect(() => proposer.propose({ ruleId: 'add-filter-chip', params: { label: '' } })).toThrow(RangeError);
    for (const blank of ['   ', '\t\n', '\u00a0', '\u2003']) {
      expect(() => proposer.propose({ ruleId: 'add-filter-chip', params: { label: blank } })).toThrow(RangeError);
      expect(() =>
        proposer.propose({ ruleId: 'set-sort-order', params: { field: blank } }),
      ).toThrow(RangeError);
    }
  });

  it('show-restaurant-details：footer 挂载 details 卡；字段校验', () => {
    const frame = proposer.propose(DETAILS);
    expect(frame.kind).toBe('updateComponents');
    const components = record(frame, 'components') as Array<Record<string, unknown>>;
    expect(components.find((entry) => entry['id'] === 'footer')!['children']).toEqual(['details_card']);
    expect(components.find((entry) => entry['id'] === 'details_name')!['text']).toBe('Pasta Bar');
    for (const key of ['name', 'rating', 'distance', 'deliveryTime']) {
      const params: Record<string, string> = { name: 'A', rating: '4.0', distance: '1 mi', deliveryTime: '10 min' };
      delete params[key];
      expect(() => proposer.propose({ ruleId: 'show-restaurant-details', params })).toThrow(RangeError);
    }
    for (const blank of ['   ', '\t\n', '\u00a0', '\u2003']) {
      for (const key of ['name', 'rating', 'distance', 'deliveryTime']) {
        const params: Record<string, string> = { name: 'A', rating: '4.0', distance: '1 mi', deliveryTime: '10 min' };
        params[key] = blank;
        expect(() => proposer.propose({ ruleId: 'show-restaurant-details', params })).toThrow(RangeError);
      }
    }
  });

  it('set-sort-order：updateDataModel /sortOrder；field 校验', () => {
    const frame = proposer.propose(SORT);
    expect(frame.kind).toBe('updateDataModel');
    expect(record(frame, 'path')).toBe('/sortOrder');
    expect(record(frame, 'value')).toBe('rating');
    expect(() => proposer.propose({ ruleId: 'set-sort-order', params: {} })).toThrow(RangeError);
  });

  it('blocked-deep-chain：33 层链恒超 DEFAULT_LIMITS.maxDepth（32）', () => {
    const frame = proposer.propose(BLOCKED);
    expect(frame.kind).toBe('updateComponents');
    const components = record(frame, 'components') as Array<Record<string, unknown>>;
    expect(components.length).toBe(34); // root + chain_1..chain_33
    expect(components.find((entry) => entry['id'] === 'chain_33')).toBeDefined();
  });

  it('自定义 surfaceId 透传到每条规则', () => {
    const custom = new RuleProposer(createDemoRules('my-surface'));
    expect(record(custom.propose(CREATE), 'surfaceId')).toBe('my-surface');
    expect(record(custom.propose(CHIP), 'surfaceId')).toBe('my-surface');
    expect(record(custom.propose(SORT), 'surfaceId')).toBe('my-surface');
  });
});

describe('确定性（无时钟无随机）', () => {
  it('同 params 恒得同一帧：跨实例 ×100', () => {
    const a = new RuleProposer(createDemoRules());
    const b = new RuleProposer(createDemoRules());
    for (let i = 0; i < 100; i++) {
      for (const goal of DEMO_GOALS) {
        expect(a.propose(goal)).toEqual(b.propose(goal));
      }
    }
  });
});
