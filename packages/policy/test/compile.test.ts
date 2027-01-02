import { describe, expect, it } from 'vitest';
import { BUILTIN_CHECKS, PolicyCompileError, compilePolicy } from '../src/index';
import type { CompilePolicyOptions, PolicyDocument, PolicyRuleData } from '../src/index';
import type { Severity, VerdictAction } from '@genui/gate';

function expectIssue(doc: PolicyDocument, fragment: string): PolicyCompileError {
  try {
    compilePolicy(doc);
  } catch (error) {
    expect(error).toBeInstanceOf(PolicyCompileError);
    const compileError = error as PolicyCompileError;
    expect(compileError.message).toContain(fragment);
    return compileError;
  }
  throw new Error(`expected compilePolicy to fail (fragment: ${fragment})`);
}

describe('compilePolicy', () => {
  it('compiles a minimal baseline document with a deterministic policyHash', () => {
    const doc: PolicyDocument = {
      baseline: [
        {
          id: 'button-needs-label',
          match: { component: 'Button', props: { absent: ['label'] } },
          severity: 'warn',
          action: 'requireApproval',
          message: 'button has no label',
        },
      ],
    };
    const compiled = compilePolicy(doc);
    expect(compiled.rules).toHaveLength(1);
    expect(compiled.rules[0]!.mode).toBe('enforce');
    expect(compiled.rules[0]!.check).toBe('always');
    expect(compiled.rules[0]!.fixer).toBeNull();
    expect(compiled.policyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(compilePolicy(doc).policyHash).toBe(compiled.policyHash);
  });

  it('rejects whitespace-only rule messages', () => {
    for (const message of ['   ', '\t\n', '\u00a0', '\u2003']) {
      expectIssue(
        {
          baseline: [{ id: 'r', severity: 'info', action: 'pass', message }],
        },
        'rule.message must be a non-empty string (<= 200 chars)',
      );
    }
  });

  it('compiles an empty document', () => {
    const compiled = compilePolicy({});
    expect(compiled.rules).toHaveLength(0);
    expect(compiled.policyHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects non-object documents and unknown top-level fields (no silent empty policy)', () => {
    for (const bad of [null, undefined, 42, 'baseline', []]) {
      const error = expectIssue(bad as unknown as PolicyDocument, 'policy document must be an object');
      expect(error.issues).toEqual([
        { layer: null, ruleId: null, message: 'policy document must be an object' },
      ]);
    }
    const typo = expectIssue(
      { basline: [{ id: 'r', severity: 'error', action: 'block', message: 'm' }] } as unknown as PolicyDocument,
      'policy document has unknown field "basline"',
    );
    expect(typo.issues).toEqual([
      {
        layer: null,
        ruleId: null,
        message: 'policy document has unknown field "basline" (closed field set: baseline, org, app, runtime)',
      },
    ]);
    const mixed = expectIssue(
      {
        baseline: [{ id: 'r', severity: 'info', action: 'pass', message: 'm' }],
        app: [{ id: 'bad', check: 'nope', severity: 'info', action: 'pass', message: 'm' }],
        extra: true,
      } as unknown as PolicyDocument,
      'policy document has unknown field "extra"',
    );
    expect(mixed.issues).toHaveLength(2);
    expect(mixed.issues[1]).toEqual({ layer: 'app', ruleId: 'bad', message: 'unknown check "nope"' });
  });

  it('defaults mode to enforce and check to always', () => {
    const compiled = compilePolicy({
      baseline: [{ id: 'r1', severity: 'info', action: 'pass', message: 'm' }],
    });
    expect(compiled.rules[0]!.mode).toBe('enforce');
    expect(compiled.rules[0]!.check).toBe('always');
    expect(compiled.checks['always']).toBe(BUILTIN_CHECKS['always']);
  });

  it('allows higher layers to tighten an existing rule (severity/action/mode up)', () => {
    const compiled = compilePolicy({
      baseline: [{ id: 'shared', severity: 'warn', action: 'pass', mode: 'shadow', message: 'base' }],
      app: [{ id: 'shared', severity: 'warn', action: 'requireApproval', mode: 'enforce', message: 'tightened' }],
    });
    expect(compiled.rules).toHaveLength(1);
    expect(compiled.rules[0]!.action).toBe('requireApproval');
    expect(compiled.rules[0]!.mode).toBe('enforce');
    expect(compiled.rules[0]!.layer).toBe('app');
  });

  it('rejects relaxing a lower-layer rule with the rule id in the error', () => {
    expectIssue(
      {
        baseline: [{ id: 'shared', severity: 'error', action: 'block', message: 'base' }],
        app: [{ id: 'shared', severity: 'error', action: 'requireApproval', message: 'relaxed' }],
      },
      'app/shared',
    );
    const runtimeError = expectIssue(
      {
        baseline: [{ id: 'shared', severity: 'error', action: 'requireApproval', message: 'base' }],
        runtime: [{ id: 'shared', severity: 'warn', action: 'requireApproval', message: 'relaxed' }],
      },
      'shared',
    );
    expect(runtimeError.issues[0]!.message).toContain('monotone tighten-only');
    expectIssue(
      {
        baseline: [{ id: 'shared', severity: 'warn', action: 'requireApproval', mode: 'enforce', message: 'base' }],
        app: [{ id: 'shared', severity: 'warn', action: 'requireApproval', mode: 'shadow', message: 'relaxed' }],
      },
      'mode enforce -> shadow',
    );
  });

  it('rejects higher-layer changes to match/check/fixer even when severity tightens', () => {
    expectIssue(
      {
        baseline: [{ id: 'shared', match: { component: 'Text' }, check: 'always', severity: 'warn', action: 'pass', message: 'base' }],
        runtime: [{ id: 'shared', match: { component: 'NoSuchComponent' }, check: 'always', severity: 'error', action: 'block', message: 'tightened' }],
      },
      'match/check/fixer changes are not allowed across layers',
    );
  });

  it('rejects duplicate rule ids within a layer but allows cross-layer overrides', () => {
    expectIssue(
      {
        baseline: [
          { id: 'dup', severity: 'info', action: 'pass', message: 'a' },
          { id: 'dup', severity: 'info', action: 'pass', message: 'b' },
        ],
      },
      'duplicate rule id "dup"',
    );
  });

  it('rejects unknown checks', () => {
    expectIssue(
      { baseline: [{ id: 'r', check: 'definitelyNotBuiltin', severity: 'info', action: 'pass', message: 'm' }] },
      'unknown check "definitelyNotBuiltin"',
    );
  });

  it('rejects every illegal severity+action combo (v2 6.2 matrix)', () => {
    const illegal: Array<[Severity, VerdictAction]> = [
      ['info', 'transform'],
      ['info', 'requireApproval'],
      ['info', 'block'],
      ['warn', 'block'],
      ['critical', 'pass'],
      ['critical', 'transform'],
      ['critical', 'requireApproval'],
      ['error', 'pass'],
    ];
    for (const [severity, action] of illegal) {
      expectIssue(
        { baseline: [{ id: 'r', severity, action, message: 'm' }] },
        `illegal severity+action combo "${severity}+${action}"`,
      );
    }
  });

  it('requires a named fixer on transform rules and forbids it elsewhere', () => {
    expectIssue(
      { baseline: [{ id: 'r', severity: 'warn', action: 'transform', message: 'm' }] },
      'transform rules must declare a named fixer',
    );
    expectIssue(
      { baseline: [{ id: 'r', severity: 'critical', action: 'block', fixer: 'nope', message: 'm' }] },
      'fixer is only allowed on transform rules',
    );
  });

  it('rejects unknown fields on rule, match and match.props (closed field set)', () => {
    const hostileRule: Record<string, unknown> = {
      baseline: [
        {
          id: 'r',
          severity: 'info',
          action: 'pass',
          message: 'm',
          execute: '(node) => process.exit(1)',
        },
      ],
    };
    expectIssue(hostileRule as unknown as PolicyDocument, 'rule has unknown field "execute"');
    const hostileMatch: Record<string, unknown> = {
      baseline: [
        { id: 'r', match: { component: 'Button', where: '1=1' }, severity: 'info', action: 'pass', message: 'm' },
      ],
    };
    expectIssue(hostileMatch as unknown as PolicyDocument, 'match has unknown field "where"');
    const hostileProps: Record<string, unknown> = {
      baseline: [
        { id: 'r', match: { props: { equals: { label: 'x' } } }, severity: 'info', action: 'pass', message: 'm' },
      ],
    };
    expectIssue(hostileProps as unknown as PolicyDocument, 'match.props has unknown field "equals"');
  });

  it('rejects contradictory match.props when a prop is both present and absent', () => {
    const error = expectIssue(
      {
        baseline: [
          {
            id: 'r',
            match: { component: 'Button', props: { present: ['label', 'label'], absent: ['label', 'disabled'] } },
            severity: 'error',
            action: 'block',
            message: 'm',
          },
        ],
      },
      'match.props cannot both require and forbid "label"',
    );
    expect(error.issues).toEqual([
      {
        layer: 'baseline',
        ruleId: 'r',
        message: 'match.props cannot both require and forbid "label" (contradictory match would never fire)',
      },
    ]);
    const valid = compilePolicy({
      baseline: [
        {
          id: 'ok',
          match: { component: 'Button', props: { present: ['label'], absent: ['disabled'] } },
          severity: 'error',
          action: 'block',
          message: 'm',
        },
      ],
    });
    expect(valid.rules).toHaveLength(1);
  });

  it('collects multiple issues into one fail-closed error', () => {
    const error = expectIssue(
      {
        baseline: [
          { id: 'a', severity: 'info', action: 'block', message: 'm' },
          { id: 'b', check: 'missing', severity: 'info', action: 'pass', message: 'm' },
        ],
      },
      'policy compilation failed with 2 issue(s)',
    );
    expect(error.issues).toHaveLength(2);
  });

  it('registers host-side checks without removing builtins', () => {
    const compiled = compilePolicy(
      {
        baseline: [{ id: 'r', check: 'customCheck', severity: 'info', action: 'pass', message: 'm' }],
      },
      { checks: { customCheck: () => true } },
    );
    expect(compiled.checks['customCheck']).toBeDefined();
    expect(compiled.checks['always']).toBe(BUILTIN_CHECKS['always']);
  });

  it('refuses host checks that shadow a builtin check name', () => {
    const shadow = (): boolean => false;
    const compiled = compilePolicy(
      {
        baseline: [{ id: 'r', check: 'always', severity: 'info', action: 'pass', message: 'm' }],
      },
      { checks: { always: shadow } },
    );
    expect(compiled.checks['always']).toBe(BUILTIN_CHECKS['always']);
    expect(compiled.rules[0]!.checkFn).toBe(BUILTIN_CHECKS['always']);
  });

  it('rejects host checks whose values are not functions', () => {
    // 修复前：非函数值被原样装进 checks，规则 checkFn 拿到不可调用值——
    // 编译阶段静默通过，evaluatePolicy 在 gate 里才抛 TypeError（fail-open 的编译边界）。
    for (const bad of ['nope', 42, null, {}, []]) {
      expect(
        () =>
          compilePolicy(
            {
              baseline: [{ id: 'r', check: 'customCheck', severity: 'info', action: 'pass', message: 'm' }],
            },
            { checks: { customCheck: bad } as never },
          ),
        String(bad),
      ).toThrow(PolicyCompileError);
    }
    const valid = compilePolicy(
      {
        baseline: [{ id: 'r', check: 'customCheck', severity: 'info', action: 'pass', message: 'm' }],
      },
      { checks: { customCheck: () => true } },
    );
    expect(typeof valid.rules[0]!.checkFn).toBe('function');
  });

  it('validates and registers non-enumerable host checks instead of skipping them', () => {
    const doc: PolicyDocument = {
      baseline: [{ id: 'r', check: 'hiddenCheck', severity: 'info', action: 'pass', message: 'm' }],
    };
    const good: Record<string, unknown> = {};
    const hiddenFn = () => true;
    Object.defineProperty(good, 'hiddenCheck', { value: hiddenFn, enumerable: false });
    const compiled = compilePolicy(doc, { checks: good as never });
    expect(compiled.rules[0]!.checkFn).toBe(hiddenFn);

    const badValue: Record<string, unknown> = {};
    Object.defineProperty(badValue, 'hiddenCheck', { value: 42, enumerable: false });
    expect(() => compilePolicy({ baseline: [] }, { checks: badValue as never })).toThrow(PolicyCompileError);

    let reads = 0;
    const badGetter: Record<string, unknown> = {};
    Object.defineProperty(badGetter, 'hiddenGetter', {
      enumerable: false,
      get() {
        reads += 1;
        return () => true;
      },
    });
    expect(() => compilePolicy({ baseline: [] }, { checks: badGetter as never })).toThrow(PolicyCompileError);
    expect(reads).toBe(0);
  });

  it('rejects prototype-method check names instead of silently matching them', () => {
    // 修复前：`checks['toString']` 等命中原型链非 undefined → 编译静默通过，
    // 且 `rule.checkFn(...)` 方法调用形态 this=rule → 原型方法恒真 → 规则全树命中
    for (const check of ['toString', 'valueOf', 'constructor', 'hasOwnProperty']) {
      expectIssue(
        {
          baseline: [{ id: 'r', check, severity: 'error', action: 'block', message: 'm' }],
        },
        `unknown check "${check}"`,
      );
    }
  });

  it('still accepts an own-property host check named like a prototype method', () => {
    const compiled = compilePolicy(
      {
        baseline: [{ id: 'r', check: 'toString', severity: 'info', action: 'pass', message: 'm' }],
      },
      { checks: { toString: () => true } },
    );
    expect(compiled.rules).toHaveLength(1);
    expect(compiled.rules[0]!.check).toBe('toString');
  });

  it('rejects policy documents whose fields live on a custom prototype', () => {
    const rule = Object.create({ id: 'proto-rule', severity: 'error', action: 'block', message: 'm' });
    expect(() => compilePolicy({ baseline: [rule] } as unknown as PolicyDocument)).toThrow(PolicyCompileError);

    const doc = Object.create({
      baseline: [{ id: 'r', severity: 'error', action: 'block', message: 'm' }],
    });
    expect(() => compilePolicy(doc as PolicyDocument)).toThrow(PolicyCompileError);

    const match = Object.create({ component: 'Text' });
    expect(() =>
      compilePolicy({ baseline: [{ id: 'r', match, severity: 'error', action: 'block', message: 'm' }] } as unknown as PolicyDocument),
    ).toThrow(PolicyCompileError);
  });

  it('fails closed with PolicyCompileError on hostile proxies and never invokes accessors', () => {
    let reads = 0;
    const hostileDoc: Record<string, unknown> = {};
    Object.defineProperty(hostileDoc, 'baseline', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('document getter must not run');
      },
    });
    expect(() => compilePolicy(hostileDoc as unknown as PolicyDocument)).toThrow(PolicyCompileError);
    expect(() => compilePolicy(new Proxy({}, {
      getPrototypeOf() {
        throw new Error('prototype trap');
      },
    }) as unknown as PolicyDocument)).toThrow(PolicyCompileError);
    expect(() => compilePolicy(new Proxy({}, {
      ownKeys() {
        throw new Error('ownKeys trap');
      },
    }) as unknown as PolicyDocument)).toThrow(PolicyCompileError);

    const accessorRule: Record<string, unknown> = {
      severity: 'info',
      action: 'pass',
      message: 'm',
    };
    Object.defineProperty(accessorRule, 'id', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('rule getter must not run');
      },
    });
    expect(() =>
      compilePolicy({ baseline: [accessorRule] } as unknown as PolicyDocument),
    ).toThrow(PolicyCompileError);
    const accessorMatch = {
      component: 'Text',
    };
    Object.defineProperty(accessorMatch, 'props', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('match getter must not run');
      },
    });
    expect(() => compilePolicy({
      baseline: [{ id: 'r', match: accessorMatch, severity: 'info', action: 'pass', message: 'm' }],
    } as unknown as PolicyDocument)).toThrow(PolicyCompileError);
    const accessorPresent = ['label'];
    Object.defineProperty(accessorPresent, '0', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('array getter must not run');
      },
    });
    expect(() => compilePolicy({
      baseline: [{ id: 'r', match: { props: { present: accessorPresent } }, severity: 'info', action: 'pass', message: 'm' }],
    } as unknown as PolicyDocument)).toThrow(PolicyCompileError);
    expect(reads).toBe(0);
  });

  it('rejects unsafe array length descriptors before iterating over entries', () => {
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
          return {
            get() {
              throw new Error('index getter must not run');
            },
            enumerable: true,
            configurable: true,
          };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    let caught: unknown;
    try {
      compilePolicy({
        baseline: [{ id: 'r', match: { props: { present: proxy } }, severity: 'info', action: 'pass', message: 'm' }],
      } as unknown as PolicyDocument);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PolicyCompileError);
    const compileError = caught as PolicyCompileError;
    expect(compileError.message).toContain('match.props.present could not be read safely');
    expect(compileError.message).not.toContain('accessor');
  });

  it('rejects sparse arrays before scanning index descriptors', () => {
    const length = 20_000;
    let reads = 0;
    const forged = new Proxy([] as unknown[], {
      getOwnPropertyDescriptor(_target, prop) {
        if (prop === 'length') {
          return { value: length, writable: true, enumerable: false, configurable: false };
        }
        reads += 1;
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    const error = expectIssue({ baseline: forged } as unknown as PolicyDocument, 'layer must not be sparse');
    expect(error.issues).toEqual([
      { layer: 'baseline', ruleId: null, message: 'layer must not be sparse' },
    ]);
    expect(reads).toBe(0);

    let presentReads = 0;
    const forgedPresent = new Proxy(['label'], {
      getOwnPropertyDescriptor(_target, prop) {
        if (prop === 'length') {
          return { value: length, writable: true, enumerable: false, configurable: false };
        }
        presentReads += 1;
        return undefined;
      },
      ownKeys() {
        return ['length'];
      },
    });
    const presentError = expectIssue(
      {
        baseline: [{ id: 'r', match: { props: { present: forgedPresent } }, severity: 'info', action: 'pass', message: 'm' }],
      } as unknown as PolicyDocument,
      'match.props.present must not be sparse',
    );
    expect(presentError.issues).toEqual([
      { layer: 'baseline', ruleId: 'r', message: 'match.props.present must not be sparse' },
    ]);
    expect(presentReads).toBe(0);
  });

  it('rejects policy arrays carrying extra own properties', () => {
    const baseline = [{ id: 'r', severity: 'info', action: 'pass', message: 'm' }];
    Object.defineProperty(baseline, 'extra', { value: 'hidden', enumerable: false });
    const named = expectIssue({ baseline } as unknown as PolicyDocument, 'layer must not carry extra properties');
    expect(named.issues).toEqual([
      { layer: 'baseline', ruleId: null, message: 'layer must not carry extra properties' },
    ]);

    const symbolicBaseline = [{ id: 'r', severity: 'info', action: 'pass', message: 'm' }] as unknown as Record<
      PropertyKey,
      unknown
    >;
    symbolicBaseline[Symbol('extra')] = true;
    expectIssue(
      { baseline: symbolicBaseline } as unknown as PolicyDocument,
      'layer must not carry extra properties',
    );

    const present = ['label'];
    Object.defineProperty(present, 'extra', { value: true, enumerable: false });
    expectIssue(
      {
        baseline: [
          { id: 'r', match: { props: { present } }, severity: 'info', action: 'pass', message: 'm' },
        ],
      } as unknown as PolicyDocument,
      'match.props.present must not carry extra properties',
    );
    expect(
      compilePolicy({ baseline: [{ id: 'r', severity: 'info', action: 'pass', message: 'm' }] }).rules,
    ).toHaveLength(1);
  });

  it('never coerces non-string enum values while formatting compile issues', () => {
    let reads = 0;
    const hostile: Record<PropertyKey, unknown> = {};
    Object.defineProperty(hostile, 'toString', {
      enumerable: true,
      get() {
        reads += 1;
        return () => 'x';
      },
    });
    Object.defineProperty(hostile, Symbol.toPrimitive, {
      enumerable: true,
      get() {
        reads += 1;
        return () => 'x';
      },
    });
    for (const field of ['severity', 'action', 'mode'] as const) {
      const rule: Record<string, unknown> = {
        id: 'r',
        severity: 'info',
        action: 'pass',
        message: 'm',
      };
      rule[field] = hostile;
      expect(() =>
        compilePolicy({ baseline: [rule] } as unknown as PolicyDocument),
      ).toThrow(PolicyCompileError);
    }
    expect(reads).toBe(0);
  });
});

describe('compilePolicy hostile options descriptors', () => {
  it('fails closed on hostile compile options without invoking accessors', () => {
    let reads = 0;
    const doc: PolicyDocument = {
      baseline: [{ id: 'r', check: 'customCheck', severity: 'info', action: 'pass', message: 'm' }],
    };
    const checks: Record<string, unknown> = {};
    Object.defineProperty(checks, 'customCheck', {
      enumerable: true,
      get() {
        reads += 1;
        return () => true;
      },
    });
    expect(() => compilePolicy(doc, { checks: checks as never })).toThrow(PolicyCompileError);

    const options: Record<string, unknown> = {};
    Object.defineProperty(options, 'checks', {
      enumerable: true,
      get() {
        reads += 1;
        return { customCheck: () => true };
      },
    });
    expect(() => compilePolicy(doc, options as unknown as CompilePolicyOptions)).toThrow(PolicyCompileError);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => compilePolicy({ baseline: [] }, revoked as CompilePolicyOptions)).toThrow(PolicyCompileError);
    expect(reads).toBe(0);

    const valid = compilePolicy(doc, { checks: { customCheck: () => true } });
    expect(valid.rules[0]!.checkFn).toBeTypeOf('function');
  });

  it('rejects a listed compile options.checks whose descriptor disappears', () => {
    const target = { checks: { customCheck: () => true } };
    const options = new Proxy(target, {
      ownKeys: (value) => Reflect.ownKeys(value),
      getOwnPropertyDescriptor: (value, key) =>
        key === 'checks' ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
    });
    expect(() => compilePolicy({ baseline: [] }, options as unknown as CompilePolicyOptions)).toThrow(
      PolicyCompileError,
    );
    expect(() => compilePolicy({ baseline: [] }, options as unknown as CompilePolicyOptions)).toThrow(
      /compile options\.checks must be an own data property/,
    );
    expect(typeof target.checks.customCheck).toBe('function');
  });

  it('rejects non-enumerable unknown compile option keys', () => {
    const options: Record<string, unknown> = { checks: { customCheck: () => true } };
    Object.defineProperty(options, 'check', {
      value: { customCheck: () => true },
      enumerable: false,
    });
    expect(() => compilePolicy({ baseline: [] }, options as unknown as CompilePolicyOptions)).toThrow(/unknown key "check"/);
  });

  it('rejects non-plain compile options and custom check registries', () => {
    const options = Object.assign(new Date('2027-01-02T00:00:00Z'), {
      checks: { customCheck: () => true },
    });
    expect(() => compilePolicy({ baseline: [] }, options as unknown as CompilePolicyOptions)).toThrow(
      /compile options must be a plain object/,
    );
    const inherited = Object.create({ checks: { customCheck: () => true } });
    expect(() => compilePolicy({ baseline: [] }, inherited as unknown as CompilePolicyOptions)).toThrow(
      /compile options must be a plain object/,
    );
    const mapChecks = Object.assign(new Map(), { customCheck: () => true });
    expect(() => compilePolicy({ baseline: [] }, { checks: mapChecks as never })).toThrow(
      /compile options\.checks must be a plain object/,
    );
    const hostileProto = new Proxy(
      { checks: {} },
      {
        getPrototypeOf(): never {
          throw new Error('proto trap');
        },
      },
    );
    expect(() => compilePolicy({ baseline: [] }, hostileProto as never)).toThrow(
      /compile options could not be read safely/,
    );
  });

  it('rejects unknown option keys and array options instead of ignoring them', () => {
    expect(() =>
      compilePolicy(
        { baseline: [] },
        { check: { customCheck: () => true } } as unknown as CompilePolicyOptions,
      ),
    ).toThrow(/unknown key "check"/);
    expect(() =>
      compilePolicy(
        { baseline: [] },
        Object.assign([], { checks: { customCheck: () => true } }) as unknown as CompilePolicyOptions,
      ),
    ).toThrow(/compile options must be an object/);
  });
});

describe('compilePolicy symbol keys', () => {
  it('rejects symbol keys on policy documents, options, and custom check registries', () => {
    const doc: Record<PropertyKey, unknown> = { baseline: [] };
    doc[Symbol('extra-document-field')] = true;
    expectIssue(
      doc as unknown as PolicyDocument,
      'policy document must not carry extra properties',
    );

    const options: Record<PropertyKey, unknown> = {};
    options[Symbol('extra-option')] = true;
    expect(() => compilePolicy({ baseline: [] }, options as unknown as CompilePolicyOptions)).toThrow(
      /Symbol\(extra-option\)/,
    );

    const checks: Record<PropertyKey, unknown> = {};
    checks[Symbol('extra-check')] = () => true;
    expect(() =>
      compilePolicy({ baseline: [] }, { checks: checks as never }),
    ).toThrow(/Symbol\(extra-check\)/);
  });
});
