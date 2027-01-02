import type { IRNode } from '@genui/ir';
import { describe, expect, it } from 'vitest';
import { adaptA2UI, adaptA2UIMessages, A2UISession } from '../src/adapter';
import { parseA2UISpec } from '../src/parse';
import type { A2UIMessage } from '../src/types';

function msg(input: string): A2UIMessage {
  const parsed = parseA2UISpec(input);
  expect(parsed.issues).toEqual([]);
  expect(parsed.messages.length).toBe(1);
  return parsed.messages[0]!;
}

function countNodes(node: IRNode): number {
  let count = 0;
  const stack: IRNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    count += 1;
    for (const slotName of Object.keys(current.slots)) {
      for (const child of current.slots[slotName]!) stack.push(child);
    }
  }
  return count;
}

const CREATE_MAIN =
  '{"version":"1.0","createSurface":{"surfaceId":"main","catalogId":"https://example.test/catalog.json"}}';

describe('A2UISession', () => {
  it('builds a tree from an updateComponents adjacency list', () => {
    const session = new A2UISession();
    session.applyAll([
      msg(CREATE_MAIN),
      msg(
        '{"version":"1.0","updateComponents":{"surfaceId":"main","components":[' +
          '{"id":"root","component":"Column","children":["title","row"]},' +
          '{"id":"title","component":"Text","text":"# Hello"},' +
          '{"id":"row","component":"Row","children":["left","right"]},' +
          '{"id":"left","component":"Text","text":"L"},' +
          '{"id":"right","component":"Text","text":"R"},' +
          '{"id":"unused","component":"Text","text":"orphan"}]}}',
      ),
    ]);
    const snapshot = session.snapshot();
    expect(snapshot.issues).toEqual([]);
    expect(snapshot.surfaces.length).toBe(1);
    const surface = snapshot.surfaces[0]!;
    expect(surface.ir).not.toBeNull();
    expect(surface.componentCount).toBe(6);
    expect(countNodes(surface.ir!)).toBe(5);
    expect(surface.ir!.type).toBe('Column');
    expect(surface.ir!.slots['children']!.map((c) => c.id)).toEqual(['title', 'row']);
    expect(surface.ir!.slots['children']![1]!.slots['children']!.map((c) => c.id)).toEqual(['left', 'right']);
  });

  it('supports the v1.0 single-message instantiation', () => {
    const input =
      '{"version":"1.0","createSurface":{"surfaceId":"inline","components":[' +
      '{"id":"root","component":"Card","child":"body"},' +
      '{"id":"body","component":"Text","text":"inside"}],' +
      '"dataModel":{"user":{"name":"Ada"}}}}';
    const result = adaptA2UI(input);
    expect(result.issues).toEqual([]);
    expect(result.surfaces[0]!.ir!.type).toBe('Card');
    expect(result.surfaces[0]!.ir!.slots['child']![0]!.id).toBe('body');
    expect(result.surfaces[0]!.dataModel).toEqual({ user: { name: 'Ada' } });
  });

  it('keeps component-level envelope fields in props', () => {
    const input =
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
      '{"id":"root","component":"Button","accessibility":{"label":"Go"},"catalogId":"https://x.test/c.json",' +
      '"metadata":{"extensions":{"a2ui_telemetry":{"session":"1"}}}}]}}';
    const result = adaptA2UI(input);
    expect(result.surfaces[0]!.ir!.props).toEqual({
      accessibility: { label: 'Go' },
      catalogId: 'https://x.test/c.json',
      metadata: { extensions: { a2ui_telemetry: { session: '1' } } },
    });
  });

  it('records surface-level catalogId and every protocol version seen', () => {
    const session = new A2UISession();
    session.applyAll([
      msg(CREATE_MAIN),
      msg('{"version":"1.0","updateComponents":{"surfaceId":"main","components":[{"id":"root","component":"Text"}]}}'),
      msg('{"version":"1.0","updateDataModel":{"surfaceId":"main","value":{}}}'),
      msg('{"version":"1.0","deleteSurface":{"surfaceId":"main"}}'),
    ]);
    const snapshot = session.snapshot();
    expect(snapshot.surfaces[0]!.catalogId).toBe('https://example.test/catalog.json');
    expect(snapshot.surfaces[0]!.versions).toEqual(['1.0']);
    expect(snapshot.surfaces[0]!.deleted).toBe(true);
    expect(snapshot.surfaces[0]!.ir).not.toBeNull();
  });

  it('reports a missing root', () => {
    const result = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[{"id":"a","component":"Text"}]}}',
    );
    expect(result.surfaces[0]!.ir).toBeNull();
    expect(result.issues).toEqual([
      { code: 'missing-root', message: 'surface has no component with id "root"', surfaceId: 's' },
    ]);
  });

  it('reports dangling child references and skips them', () => {
    const result = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
        '{"id":"root","component":"Column","children":["a","ghost","b"]},' +
        '{"id":"a","component":"Text"},{"id":"b","component":"Text"}]}}',
    );
    const children = result.surfaces[0]!.ir!.slots['children']!;
    expect(children.map((c) => c.id)).toEqual(['a', 'b']);
    expect(result.issues).toEqual([
      {
        code: 'dangling-child-ref',
        message: 'child reference "ghost" does not match any component',
        surfaceId: 's',
        componentId: 'ghost',
      },
    ]);
  });

  it('detects reference cycles and keeps the first occurrence', () => {
    const result = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
        '{"id":"root","component":"Column","children":["a"]},' +
        '{"id":"a","component":"Column","children":["b"]},' +
        '{"id":"b","component":"Column","children":["a"]}]}}',
    );
    const a = result.surfaces[0]!.ir!.slots['children']![0]!;
    const b = a.slots['children']![0]!;
    expect(b.slots['children']).toEqual([]);
    expect(result.issues.map((i) => i.code)).toEqual(['child-cycle']);
    expect(result.issues[0]).toMatchObject({ surfaceId: 's', componentId: 'a' });
  });

  it('allows the same component to be referenced from two branches', () => {
    const result = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
        '{"id":"root","component":"Column","children":["left","right"]},' +
        '{"id":"left","component":"Row","children":["shared"]},' +
        '{"id":"right","component":"Row","children":["shared"]},' +
        '{"id":"shared","component":"Text","text":"x"}]}}',
    );
    expect(result.issues).toEqual([]);
    const root = result.surfaces[0]!.ir!;
    const left = root.slots['children']![0]!;
    const right = root.slots['children']![1]!;
    expect(left.slots['children']![0]!.id).toBe('shared');
    expect(right.slots['children']![0]!.id).toBe('shared');
  });

  it('preserves ChildList templates in props and records their binding', () => {
    const result = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
        '{"id":"root","component":"List","children":{"componentId":"row","path":"/items"}},' +
        '{"id":"row","component":"Row","children":["cell"]},' +
        '{"id":"cell","component":"Text","text":{"@path":"name"}}]}}',
    );
    const root = result.surfaces[0]!.ir!;
    expect(root.slots).toEqual({});
    expect(root.props['children']).toEqual({ componentId: 'row', path: '/items' });
    expect(root.bindings).toEqual([{ source: 's', path: '/items' }]);
    expect(result.issues).toEqual([]);
  });

  it('collects @path bindings from nested props and function args', () => {
    const result = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
        '{"id":"root","component":"TextField","label":{"@path":"/labels/name"},' +
        '"value":{"@call":"formatString","args":{"value":"${/user/name}"}},' +
        '"checks":[{"condition":{"@call":"required","args":{"value":{"@path":"/user/name"}}},"message":"need"}]}]}}',
    );
    expect(result.surfaces[0]!.ir!.bindings).toEqual([
      { source: 's', path: '/labels/name' },
      { source: 's', path: '/user/name' },
    ]);
  });

  it('collects @path bindings across array elements in document order', () => {
    const result = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
        '{"id":"root","component":"TextField","label":{"@path":"/label"},' +
        '"checks":[{"condition":{"@path":"/first"}},{"condition":{"@path":"/second"}}],' +
        '"items":[{"@path":"/a"},{"@path":"/b"}]}]}}',
    );
    expect(result.surfaces[0]!.ir!.bindings).toEqual([
      { source: 's', path: '/label' },
      { source: 's', path: '/first' },
      { source: 's', path: '/second' },
      { source: 's', path: '/a' },
      { source: 's', path: '/b' },
    ]);
    expect(result.issues).toEqual([]);
  });

  it('upserts components across updates and replaces definitions wholesale', () => {
    const session = new A2UISession();
    session.applyAll([
      msg(CREATE_MAIN),
      msg(
        '{"version":"1.0","updateComponents":{"surfaceId":"main","components":[' +
          '{"id":"root","component":"Column","children":["a"]},{"id":"a","component":"Text","text":"one","extra":true}]}}',
      ),
      msg(
        '{"version":"1.0","updateComponents":{"surfaceId":"main","components":[' +
          '{"id":"a","component":"Text","text":"two"}]}}',
      ),
    ]);
    const root = session.snapshot().surfaces[0]!.ir!;
    expect(root.slots['children']![0]!.props).toEqual({ text: 'two' });
    expect(session.snapshot().issues).toEqual([]);
  });

  it('reports duplicate ids inside one batch (last wins)', () => {
    const result = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
        '{"id":"root","component":"Text","text":"first"},' +
        '{"id":"root","component":"Text","text":"second"}]}}',
    );
    expect(result.surfaces[0]!.ir!.props).toEqual({ text: 'second' });
    expect(result.issues.map((i) => i.code)).toEqual(['duplicate-component-id']);
  });

  it('reports surface lifecycle violations', () => {
    const session = new A2UISession();
    session.applyAll([
      msg('{"version":"1.0","updateComponents":{"surfaceId":"ghost","components":[{"id":"root","component":"Text"}]}}'),
      msg(CREATE_MAIN),
      msg(CREATE_MAIN),
      msg('{"version":"1.0","deleteSurface":{"surfaceId":"main"}}'),
      msg('{"version":"1.0","updateDataModel":{"surfaceId":"main","value":{}}}'),
      msg('{"version":"1.0","deleteSurface":{"surfaceId":"main"}}'),
    ]);
    const snapshot = session.snapshot();
    expect(snapshot.issues.map((i) => i.code)).toEqual([
      'unknown-surface',
      'surface-already-exists',
      'unknown-surface',
      'unknown-surface',
      'missing-root',
    ]);
  });

  it('applies data model updates with JSON pointer upsert semantics', () => {
    const session = new A2UISession();
    session.applyAll([
      msg(CREATE_MAIN),
      msg(
        '{"version":"1.0","updateComponents":{"surfaceId":"main","components":[' +
          '{"id":"root","component":"Text"}]}}',
      ),
      msg('{"version":"1.0","updateDataModel":{"surfaceId":"main","value":{"user":{"name":"Ada"},"list":[1,2]}}}'),
      msg('{"version":"1.0","updateDataModel":{"surfaceId":"main","path":"/user/email","value":"a@b.c"}}'),
      msg('{"version":"1.0","updateDataModel":{"surfaceId":"main","path":"/user/name","value":null}}'),
      msg('{"version":"1.0","updateDataModel":{"surfaceId":"main","path":"/","value":{"fresh":true}}}'),
    ]);
    expect(session.snapshot().surfaces[0]!.dataModel).toEqual({ fresh: true });

    const session2 = new A2UISession();
    session2.applyAll([
      msg(CREATE_MAIN),
      msg(
        '{"version":"1.0","updateComponents":{"surfaceId":"main","components":[' +
          '{"id":"root","component":"Text"}]}}',
      ),
      msg('{"version":"1.0","updateDataModel":{"surfaceId":"main","value":{"a":{"b":1}}}}'),
      msg('{"version":"1.0","updateDataModel":{"surfaceId":"main","path":"/a/c","value":[1,2]}}'),
      msg('{"version":"1.0","updateDataModel":{"surfaceId":"main","path":"/a/c/1","value":9}}'),
    ]);
    expect(session2.snapshot().surfaces[0]!.dataModel).toEqual({ a: { b: 1, c: [1, 9] } });
    expect(session2.snapshot().issues).toEqual([]);
  });

  it('snapshots stateful Proxy data models once for createSurface and updateDataModel', () => {
    const small = { ok: 1 };
    const bad = { fn: () => 1 };
    const makeStateful = (): { proxy: Record<string, unknown>; calls: () => number } => {
      let ownKeysCalls = 0;
      const proxy = new Proxy(small, {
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
      return { proxy, calls: () => ownKeysCalls };
    };

    const createProbe = makeStateful();
    const createSession = new A2UISession();
    createSession.apply({
      kind: 'createSurface',
      payload: {
        surfaceId: 's',
        catalogId: 'https://example.test/catalog.json',
        components: [{ id: 'root', component: 'Text' }],
        dataModel: createProbe.proxy,
      },
    } as never);
    const created = createSession.snapshot();
    expect(createProbe.calls()).toBe(1);
    expect(created.issues).toEqual([]);
    expect(created.surfaces[0]!.dataModel).toEqual(small);

    const updateProbe = makeStateful();
    const updateSession = new A2UISession();
    updateSession.apply({
      kind: 'createSurface',
      payload: {
        surfaceId: 'main',
        catalogId: 'https://example.test/catalog.json',
        components: [{ id: 'root', component: 'Text' }],
      },
    } as never);
    updateSession.apply({
      kind: 'updateDataModel',
      payload: { surfaceId: 'main', value: updateProbe.proxy },
    } as never);
    const updated = updateSession.snapshot();
    expect(updateProbe.calls()).toBe(1);
    expect(updated.issues).toEqual([]);
    expect(updated.surfaces[0]!.dataModel).toEqual(small);
  });

  it('snapshots a stateful component entry once instead of cloning a second view', () => {
    const small = { id: 'root', component: 'Text', text: 'safe' };
    const bad = { id: 'evil', component: 'Text', text: 'bad', fn: () => 1 };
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
    const session = new A2UISession();
    session.apply({
      kind: 'createSurface',
      payload: { surfaceId: 'main', catalogId: 'https://example.test/catalog.json', components: [stateful] },
    } as never);
    const snapshot = session.snapshot();
    expect(ownKeysCalls).toBe(1);
    expect(snapshot.issues).toEqual([]);
    const ir = snapshot.surfaces[0]!.ir as { id: string; props: Record<string, unknown> };
    expect(ir.id).toBe('root');
    expect(ir.props['text']).toBe('safe');
    expect(Object.hasOwn(ir.props, 'fn')).toBe(false);
  });

  it('keeps data model keys from the single validated ownKeys view', () => {
    let ownKeysCalls = 0;
    const dataModel = new Proxy(
      { secret: 'keep-me' },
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
    const session = new A2UISession();
    session.apply({
      kind: 'createSurface',
      payload: { surfaceId: 's', dataModel },
    } as never);
    const snapshot = session.snapshot();
    expect(ownKeysCalls).toBe(1);
    expect(snapshot.issues.map((issue) => issue.code)).toEqual(['missing-root']);
    expect(snapshot.surfaces[0]!.dataModel).toEqual({ secret: 'keep-me' });
  });

  it('flags invalid components entries without dropping the valid ones', () => {
    const result = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
        '{"id":"root","component":"Text"},' +
        '{"id":""},' +
        '{"component":"NoId"},' +
        '{"id":"notype"},' +
        '"string-entry"]}}',
    );
    expect(result.surfaces[0]!.ir).not.toBeNull();
    expect(result.issues.map((i) => i.code)).toEqual([
      'missing-component-id',
      'missing-component-id',
      'missing-component-type',
      'invalid-components',
    ]);
  });

  it('drops components missing a string type instead of emitting empty-type IR nodes', () => {
    const rootMissing = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[{"id":"root","text":"hello"}]}}',
    );
    expect(rootMissing.surfaces[0]!.ir).toBeNull();
    expect(rootMissing.surfaces[0]!.componentCount).toBe(0);
    expect(rootMissing.issues.map((i) => i.code)).toEqual(['missing-component-type', 'missing-root']);

    const childMissing = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
        '{"id":"root","component":"Row","children":["bad","good"]},' +
        '{"id":"bad"},' +
        '{"id":"good","component":"Text","text":"ok"}]}}',
    );
    expect(childMissing.issues.map((i) => i.code)).toEqual([
      'missing-component-type',
      'dangling-child-ref',
    ]);
    expect(childMissing.surfaces[0]!.componentCount).toBe(2);
    const children = childMissing.surfaces[0]!.ir!.slots['children']!;
    expect(children.map((child) => child.id)).toEqual(['good']);
  });

  it('drops components whose component type is empty or whitespace-only', () => {
    const rootEmpty = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[{"id":"root","component":"","text":"hello"}]}}',
    );
    expect(rootEmpty.surfaces[0]!.ir).toBeNull();
    expect(rootEmpty.surfaces[0]!.componentCount).toBe(0);
    expect(rootEmpty.issues.map((i) => i.code)).toEqual(['missing-component-type', 'missing-root']);

    const childBlank = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
        '{"id":"root","component":"Row","children":["bad","good"]},' +
        '{"id":"bad","component":"   "},' +
        '{"id":"good","component":"Text","text":"ok"}]}}',
    );
    expect(childBlank.issues.map((i) => i.code)).toEqual([
      'missing-component-type',
      'dangling-child-ref',
    ]);
    expect(childBlank.surfaces[0]!.componentCount).toBe(2);
    expect(childBlank.surfaces[0]!.ir!.slots['children']!.map((child) => child.id)).toEqual(['good']);
  });

  it('rejects whitespace-only surface ids and component ids', () => {
    for (const surfaceId of ['   ', '\u00a0 ']) {
      const session = new A2UISession();
      session.apply({
        kind: 'createSurface',
        payload: {
          surfaceId,
          components: [{ id: 'root', component: 'Text' }],
        },
      } as never);
      expect(session.snapshot().surfaces).toEqual([]);
      expect(session.snapshot().issues.map((i) => i.code)).toEqual(['invalid-surface-id']);

      session.apply({ kind: 'deleteSurface', payload: { surfaceId } } as never);
      expect(session.snapshot().issues.at(-1)?.code).toBe('invalid-surface-id');
    }

    const result = adaptA2UI(
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
        '{"id":"   ","component":"Text"},' +
        '{"id":"root","component":"Text","text":"ok"}]}}',
    );
    expect(result.surfaces[0]!.componentCount).toBe(1);
    expect(result.issues.map((i) => i.code)).toEqual(['missing-component-id']);

    const hostile = new A2UISession();
    hostile.apply({
      kind: 'createSurface',
      payload: {
        surfaceId: '\r',
        components: [{ id: 'root', component: 'Text' }],
      },
    } as never);
    expect(hostile.snapshot().surfaces.map((s) => s.surfaceId)).toEqual(['\r']);
  });

  it('ignores function messages but records versions for known surfaces', () => {
    const session = new A2UISession();
    session.applyAll([
      msg(CREATE_MAIN),
      msg(
        '{"version":"1.0","updateComponents":{"surfaceId":"main","components":[' +
          '{"id":"root","component":"Text"}]}}',
      ),
      msg(
        '{"version":"1.0","callRendererFunction":{"surfaceId":"main","functionCallId":"c1",' +
          '"callFunction":{"@call":"openUrl","args":{"url":"https://example.test"},"catalogId":"https://example.test/catalog.json"}}}',
      ),
      msg('{"version":"1.0","agentFunctionResponse":{"functionCallId":"c1","value":true}}'),
    ]);
    const snapshot = session.snapshot();
    expect(snapshot.issues).toEqual([]);
    expect(snapshot.surfaces[0]!.versions).toEqual(['1.0']);
  });

  it('supports resync: reset and replay rebuilds identical state', () => {
    const messages = [
      msg(CREATE_MAIN),
      msg(
        '{"version":"1.0","updateComponents":{"surfaceId":"main","components":[' +
          '{"id":"root","component":"Text","text":"x"}]}}',
      ),
    ];
    const session = new A2UISession();
    session.applyAll(messages);
    const first = session.snapshot();
    session.reset();
    session.applyAll(messages);
    const second = session.snapshot();
    expect(JSON.stringify(second.surfaces)).toBe(JSON.stringify(first.surfaces));
    expect(second.issues).toEqual(first.issues);
  });

  it('is deterministic across independent runs (adaptA2UIMessages)', () => {
    const source = [
      '{"version":"1.0","createSurface":{"surfaceId":"s","components":[' +
        '{"id":"root","component":"Row","children":["a","b"]},' +
        '{"id":"a","component":"Text","text":{"@path":"/x"}},' +
        '{"id":"b","component":"Text","text":"ok"}]}}',
    ][0]!;
    const first = adaptA2UI(source);
    const second = adaptA2UI(source);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(adaptA2UIMessages(parseA2UISpec(source).messages).surfaces).toEqual(first.surfaces);
  });

  it('isolates snapshots and stored components from caller mutation', () => {
    const dataModel = { rows: [{ name: 'x' }] };
    const config = { labels: ['a'] };
    const template = { path: '/rows' };
    const session = new A2UISession();
    session.apply({
      kind: 'createSurface',
      payload: {
        surfaceId: 's',
        dataModel,
        components: [{ id: 'root', component: 'Row', config, children: template }],
      },
    });
    const snap1 = session.snapshot();
    expect(snap1.issues).toEqual([]);
    expect(snap1.surfaces[0]!.ir!.props['children']).toEqual({ path: '/rows' });

    // Mutate the first snapshot returned to the caller.
    (snap1.surfaces[0]!.dataModel['rows'] as unknown[]).push({ name: 'snapshot' });
    (snap1.surfaces[0]!.ir!.props['config'] as { labels: string[] }).labels.push('snapshot');
    (snap1.surfaces[0]!.ir!.props['children'] as { path: string }).path = '/snapshot';

    // Mutate the original caller-owned values after apply().
    dataModel.rows.push({ name: 'caller' });
    config.labels.push('caller');
    template.path = '/caller';

    const snap2 = session.snapshot();
    expect(snap2.surfaces[0]!.dataModel).toEqual({ rows: [{ name: 'x' }] });
    expect(snap2.surfaces[0]!.ir!.props['config']).toEqual({ labels: ['a'] });
    expect(snap2.surfaces[0]!.ir!.props['children']).toEqual({ path: '/rows' });
  });
});

describe('input boundary hardening (adapter-side TD-004, v2 §14 adapter row)', () => {
  it('rejects a cyclic createSurface.dataModel instead of hanging', () => {
    const cyclic: Record<string, unknown> = { self: null };
    cyclic['self'] = cyclic;
    const session = new A2UISession();
    session.apply({ kind: 'createSurface', payload: { surfaceId: 's', dataModel: cyclic } });
    const snapshot = session.snapshot();
    expect(snapshot.issues.map((i) => i.code)).toEqual(['invalid-data-model', 'missing-root']);
    expect(snapshot.surfaces[0]!.dataModel).toEqual({});
  });

  it('rejects a cyclic updateDataModel.value and keeps the prior model', () => {
    const cyclic: Record<string, unknown> = { self: null };
    cyclic['self'] = cyclic;
    const session = new A2UISession();
    session.applyAll([
      msg(CREATE_MAIN),
      msg('{"version":"1.0","updateDataModel":{"surfaceId":"main","value":{"user":"Ada"}}}'),
    ]);
    session.apply({ kind: 'updateDataModel', payload: { surfaceId: 'main', value: cyclic } });
    const snapshot = session.snapshot();
    expect(snapshot.issues.map((i) => i.code)).toEqual(['invalid-data-model', 'missing-root']);
    expect(snapshot.surfaces[0]!.dataModel).toEqual({ user: 'Ada' });
  });

  it('rejects an own value: undefined and ignores an inherited value key', () => {
    const session = new A2UISession();
    session.applyAll([
      msg(CREATE_MAIN),
      msg('{"version":"1.0","updateDataModel":{"surfaceId":"main","value":{"user":"Ada"}}}'),
    ]);
    session.apply({
      kind: 'updateDataModel',
      payload: { surfaceId: 'main', path: '/user', value: undefined } as unknown as Record<string, unknown>,
    });
    const inherited = Object.assign(Object.create({ value: 'inherited' }) as object, {
      surfaceId: 'main',
      path: '/user',
    });
    session.apply({ kind: 'updateDataModel', payload: inherited });
    const snapshot = session.snapshot();
    expect(snapshot.issues.map((i) => i.code)).toEqual(['invalid-data-model', 'invalid-data-model', 'missing-root']);
    expect(snapshot.surfaces[0]!.dataModel).toEqual({ user: 'Ada' });
  });

  it('rejects a cyclic components entry and keeps the valid ones', () => {
    const cyclic: Record<string, unknown> = { id: 'cyc', component: 'Text' };
    cyclic['props'] = { back: cyclic };
    const session = new A2UISession();
    session.apply(msg(CREATE_MAIN));
    session.apply({
      kind: 'updateComponents',
      payload: {
        surfaceId: 'main',
        components: [cyclic, { id: 'root', component: 'Text' }],
      },
    });
    const snapshot = session.snapshot();
    expect(snapshot.issues.map((i) => i.code)).toEqual(['invalid-components']);
    expect(snapshot.surfaces[0]!.ir).not.toBeNull();
    expect(snapshot.surfaces[0]!.ir!.id).toBe('root');
  });

  it('rejects a component entry carrying a function-valued prop', () => {
    const session = new A2UISession();
    session.apply(msg(CREATE_MAIN));
    session.apply({
      kind: 'updateComponents',
      payload: {
        surfaceId: 'main',
        components: [{ id: 'root', component: 'Button', onClick: () => 'nope' }],
      },
    });
    const snapshot = session.snapshot();
    expect(snapshot.issues.map((i) => i.code)).toEqual(['invalid-components', 'missing-root']);
    expect(snapshot.surfaces[0]!.ir).toBeNull();
  });

  it('rejects dataModel deeper than the canonical JSON depth limit (256)', () => {
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 300; i++) deep = { n: deep };
    const session = new A2UISession();
    session.apply({ kind: 'createSurface', payload: { surfaceId: 's', dataModel: deep } });
    const snapshot = session.snapshot();
    expect(snapshot.issues.map((i) => i.code)).toEqual(['invalid-data-model', 'missing-root']);
    expect(snapshot.surfaces[0]!.dataModel).toEqual({});
  });

  it('keeps a "__proto__" component property as an own JSON key (no props prototype swap)', () => {
    const spec =
      '{"createSurface":{"surfaceId":"s","components":[{"id":"root","component":"Text",' +
      '"__proto__":{"text":"phantom","action":{"event":{"name":"x"}}}}]}}';
    const result = adaptA2UI(spec);
    expect(result.issues).toEqual([]);
    const props = result.surfaces[0]!.ir!.props;
    expect(Object.getPrototypeOf(props)).toBe(Object.prototype);
    expect(Object.keys(props)).toEqual(['__proto__']);
    expect(Object.hasOwn(props, '__proto__')).toBe(true);
    expect(props['text']).toBeUndefined();
    expect(props['action']).toBeUndefined();
  });

  it('rejects an updateDataModel array index beyond the pointer array limit as an issue', () => {
    const session = new A2UISession();
    session.apply({
      kind: 'createSurface',
      payload: {
        surfaceId: 's',
        dataModel: { items: [] },
        components: [{ id: 'root', component: 'Text' }],
      },
    });
    session.apply({
      kind: 'updateDataModel',
      payload: { surfaceId: 's', path: '/items/9007199254740991', value: 'x' },
    });
    const snapshot = session.snapshot();
    expect(snapshot.issues.map((i) => i.code)).toEqual(['invalid-data-model']);
    expect(snapshot.surfaces[0]!.dataModel).toEqual({ items: [] });
    expect((snapshot.surfaces[0]!.dataModel['items'] as unknown[]).length).toBe(0);
  });

  it('boundary rejects are deterministic across runs', () => {
    const run = (): string => {
      const cyclic: Record<string, unknown> = { self: null };
      cyclic['self'] = cyclic;
      const session = new A2UISession();
      session.apply({ kind: 'createSurface', payload: { surfaceId: 's', dataModel: cyclic } });
      return JSON.stringify(session.snapshot());
    };
    expect(run()).toBe(run());
  });
});

describe('buildTree expansion budget (billion-laughs defense)', () => {
  function bombSpec(levels: number): string {
    const components: string[] = ['{"id":"root","component":"Column","children":["c1","c1"]}'];
    for (let i = 1; i < levels; i++) {
      components.push(`{"id":"c${i}","component":"Column","children":["c${i + 1}","c${i + 1}"]}`);
    }
    components.push(`{"id":"c${levels}","component":"Text"}`);
    return `{"createSurface":{"surfaceId":"bomb","components":[${components.join(',')}]}}`;
  }

  it('blocks exponential shared-subtree expansion fail-closed instead of hanging or OOM', () => {
    // 20 层二叉共享 → 展开 2^21-1 ≈ 2.1M 节点 >> 预算 100k：
    // 修复前 ~1.2KB 输入可展开到 2^24 打爆 Node 堆（V8 FATAL OOM）
    const result = adaptA2UI(bombSpec(20));
    expect(result.issues.some((issue) => issue.code === 'expansion-budget-exceeded')).toBe(true);
    const surface = result.surfaces[0]!;
    expect(surface.ir).toBeNull();
    expect(surface.componentCount).toBe(21);
  });

  it('still builds linear trees well above the corpus scale and gate default node limit', () => {
    const components: string[] = ['{"id":"root","component":"Column","children":["c1"]}'];
    for (let i = 1; i < 5000; i++) {
      components.push(`{"id":"c${i}","component":"Column","children":["c${i + 1}"]}`);
    }
    components.push('{"id":"c5000","component":"Text"}');
    const result = adaptA2UI(`{"createSurface":{"surfaceId":"linear","components":[${components.join(',')}]}}`);
    expect(result.issues).toEqual([]);
    expect(countNodes(result.surfaces[0]!.ir!)).toBe(5001);
  });

  it('is deterministic at the budget cutoff (same bomb, same issues, same null IR)', () => {
    const first = adaptA2UI(bombSpec(18));
    const second = adaptA2UI(bombSpec(18));
    expect(first.issues).toEqual(second.issues);
    expect(first.surfaces[0]!.ir).toBeNull();
    expect(second.surfaces[0]!.ir).toBeNull();
  });

  it('snapshot issues are owned copies (mutating one cannot poison later snapshots)', () => {
    const session = new A2UISession();
    session.apply(msg(CREATE_MAIN));
    session.apply(msg(CREATE_MAIN));
    const first = session.snapshot();
    expect(first.issues.length).toBeGreaterThan(0);
    const issue = first.issues[0]!;
    const original = issue.message;
    (issue as { message: string }).message = 'tampered';
    const second = session.snapshot();
    expect(second.issues[0]!.message).toBe(original);
  });

  it('records issues instead of throwing on malformed messages and never reads accessors', () => {
    const session = new A2UISession();
    const malformed = [
      null,
      'not a message',
      { kind: 'createSurface' },
      { kind: 'updateComponents' },
      { kind: 'updateDataModel' },
      { kind: 'deleteSurface' },
      { kind: 'callRendererFunction' },
      { kind: 'agentFunctionResponse' },
      { kind: 'createSurface', payload: null },
      { kind: 'updateComponents', payload: [] },
    ] as unknown as A2UIMessage[];
    expect(() => {
      for (const message of malformed) session.apply(message);
    }).not.toThrow();
    const snapshot = session.snapshot();
    expect(snapshot.surfaces).toEqual([]);
    expect(snapshot.issues).toHaveLength(malformed.length);
    expect(snapshot.issues.every((issue) => issue.code === 'invalid-message-payload')).toBe(true);

    let reads = 0;
    const accessor = {};
    Object.defineProperty(accessor, 'kind', {
      get() {
        reads += 1;
        throw new Error('must not read accessor kind');
      },
    });
    expect(() => session.apply(accessor as unknown as A2UIMessage)).not.toThrow();
    expect(reads).toBe(0);
  });

  it('records issues for unknown or missing message kinds without touching payload getters', () => {
    let reads = 0;
    const payload: Record<string, unknown> = {};
    Object.defineProperty(payload, 'surfaceId', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('payload getter must not run');
      },
    });
    const session = new A2UISession();
    expect(() => {
      session.apply({ kind: 'bogus', payload } as unknown as A2UIMessage);
      session.apply({} as unknown as A2UIMessage);
      session.apply({ kind: 42, payload } as unknown as A2UIMessage);
    }).not.toThrow();
    expect(session.snapshot().issues.map((issue) => issue.code)).toEqual([
      'unknown-message-kind',
      'invalid-message-payload',
      'invalid-message-payload',
    ]);
    expect(session.snapshot().surfaces).toEqual([]);
    expect(reads).toBe(0);
  });

  it('records issues instead of throwing on hostile payloads and components arrays', () => {
    let reads = 0;
    const session = new A2UISession();

    const payload: Record<string, unknown> = {};
    Object.defineProperty(payload, 'surfaceId', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('payload surfaceId getter must not run');
      },
    });
    expect(() => session.apply({ kind: 'createSurface', payload })).not.toThrow();
    expect(session.snapshot().issues.map((issue) => issue.code)).toEqual(['invalid-message-payload']);

    const proxyPayload = new Proxy({}, {
      ownKeys(): never {
        throw new Error('payload ownKeys trap');
      },
    });
    expect(() =>
      session.apply({ kind: 'deleteSurface', payload: proxyPayload }),
    ).not.toThrow();
    expect(session.snapshot().issues.at(-1)!.code).toBe('invalid-message-payload');

    const hostileComponents: unknown[] = [];
    Object.defineProperty(hostileComponents, '0', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('components entry getter must not run');
      },
    });
    hostileComponents.length = 1;
    session.apply({
      kind: 'createSurface',
      payload: { surfaceId: 's', components: hostileComponents },
    });
    expect(session.snapshot().issues.some((issue) => issue.code === 'invalid-components')).toBe(true);

    const componentWithGetter = { component: 'Text' };
    Object.defineProperty(componentWithGetter, 'id', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('component id getter must not run');
      },
    });
    session.apply({
      kind: 'updateComponents',
      payload: { surfaceId: 's', components: [componentWithGetter] },
    });
    expect(session.snapshot().issues.some((issue) => issue.code === 'invalid-components')).toBe(true);
    expect(reads).toBe(0);
  });

  it('rejects nested arrays carrying extra own properties in components and data model values', () => {
    const hidden: unknown[] = ['a'];
    Object.defineProperty(hidden, 'extra', { value: 'hidden', enumerable: false });

    const session = new A2UISession();
    session.apply({
      kind: 'createSurface',
      payload: {
        surfaceId: 's',
        components: [{ id: 'root', component: 'Text', data: hidden as never }],
      },
    });
    expect(session.snapshot().issues.some((issue) => issue.code === 'invalid-components')).toBe(true);

    const dataSession = new A2UISession();
    dataSession.apply({
      kind: 'createSurface',
      payload: {
        surfaceId: 's',
        dataModel: { list: hidden } as never,
        components: [{ id: 'root', component: 'Text' }],
      },
    });
    expect(dataSession.snapshot().issues.some((issue) => issue.code === 'invalid-data-model')).toBe(true);

    const updateSession = new A2UISession();
    updateSession.apply({
      kind: 'createSurface',
      payload: { surfaceId: 's', components: [{ id: 'root', component: 'Text' }] },
    });
    const symbolic: unknown[] = ['a'];
    (symbolic as unknown as Record<symbol, unknown>)[Symbol('extra')] = true;
    updateSession.apply({
      kind: 'updateDataModel',
      payload: { surfaceId: 's', value: symbolic as never },
    });
    expect(updateSession.snapshot().issues.some((issue) => issue.code === 'invalid-data-model')).toBe(true);

    const clean = new A2UISession();
    clean.apply({
      kind: 'createSurface',
      payload: {
        surfaceId: 's',
        dataModel: { list: ['a'] } as never,
        components: [{ id: 'root', component: 'Text', data: ['a'] as never }],
      },
    });
    expect(clean.snapshot().issues).toEqual([]);
  });

  it('ignores hidden non-enumerable toJSON getters when snapshotting JSON values', () => {
    let reads = 0;
    const hostile = { user: 'Ada' } as Record<string, unknown>;
    Object.defineProperty(hostile, 'toJSON', {
      enumerable: false,
      get() {
        reads += 1;
        throw new Error('hidden toJSON getter must not run');
      },
    });
    const session = new A2UISession();
    expect(() =>
      session.apply({
        kind: 'createSurface',
        payload: {
          surfaceId: 's',
          dataModel: hostile,
          components: [{ id: 'root', component: 'Text', text: hostile }],
        },
      }),
    ).not.toThrow();
    const snapshot = session.snapshot();
    expect(reads).toBe(0);
    expect(snapshot.issues).toEqual([]);
    expect(snapshot.surfaces).toHaveLength(1);
    expect(snapshot.surfaces[0]!.dataModel).toEqual({ user: 'Ada' });
    expect(snapshot.surfaces[0]!.ir?.props).toEqual({ text: { user: 'Ada' } });
  });

  it('preserves hidden non-enumerable data fields in JSON snapshots', () => {
    const dataModel: Record<string, unknown> = { visible: 'v' };
    Object.defineProperty(dataModel, 'hidden', { value: 'h', enumerable: false, configurable: true });
    const componentData: Record<string, unknown> = { shown: 's' };
    Object.defineProperty(componentData, 'secret', { value: 'x', enumerable: false, configurable: true });
    const session = new A2UISession();
    session.apply({
      kind: 'createSurface',
      payload: {
        surfaceId: 's',
        dataModel,
        components: [{ id: 'root', component: 'Text', data: componentData }],
      },
    });
    const snapshot = session.snapshot();
    expect(snapshot.issues).toEqual([]);
    expect(snapshot.surfaces[0]!.dataModel).toEqual({ visible: 'v', hidden: 'h' });
    expect(Object.getOwnPropertyDescriptor(snapshot.surfaces[0]!.dataModel, 'hidden')?.enumerable).toBe(true);
    expect(snapshot.surfaces[0]!.ir?.props['data']).toEqual({ shown: 's', secret: 'x' });
  });

  it('ignores non-string message versions so versions stays string[] and never aliases caller objects', () => {
    const version = { forged: true };
    const session = new A2UISession();
    session.apply({
      kind: 'createSurface',
      payload: { surfaceId: 's', components: [{ id: 'root', component: 'Text' }] },
      version: version as unknown as string,
    });
    session.apply({
      kind: 'updateComponents',
      payload: { surfaceId: 's', components: [{ id: 'root', component: 'Text' }] },
      version: 7 as unknown as string,
    });
    const snapshot = session.snapshot();
    expect(snapshot.surfaces[0]!.versions).toEqual([]);
    expect(snapshot.issues).toEqual([]);
    expect(version).toEqual({ forged: true });
  });
  it('ignores non-safe-integer messageIndex values so issues never carry bogus indices', () => {
    const session = new A2UISession();
    const badIndices: number[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ];
    for (const bad of badIndices) {
      session.apply({
        kind: 'deleteSurface',
        payload: { surfaceId: 'ghost' },
        messageIndex: bad,
      });
    }
    const issues = session.snapshot().issues;
    expect(issues.map((issue) => issue.code)).toEqual(badIndices.map(() => 'unknown-surface'));
    expect(issues.map((issue) => issue.messageIndex)).toEqual(badIndices.map(() => undefined));
    session.apply({ kind: 'deleteSurface', payload: { surfaceId: 'ghost2' }, messageIndex: 2 });
    expect(session.snapshot().issues.at(-1)?.messageIndex).toBe(2);
  });
  it('reports revoked proxy messages as invalid-message-payload without throwing', () => {
    const revocable = Proxy.revocable({ kind: 'deleteSurface', payload: { surfaceId: 's' } }, {});
    revocable.revoke();
    const session = new A2UISession();
    expect(() => session.apply(revocable.proxy as unknown as A2UIMessage)).not.toThrow();
    expect(session.snapshot().issues).toEqual([
      { code: 'invalid-message-payload', message: 'message is not a JSON object' },
    ]);
  });

  it('records unexpected-envelope-key for unknown message envelope keys instead of dropping them', () => {
    let reads = 0;
    const session = new A2UISession();
    const extra: Record<string, unknown> = {
      kind: 'createSurface',
      payload: { surfaceId: 's', components: [{ id: 'root', component: 'Text' }] },
    };
    Object.defineProperty(extra, 'versoin', {
      enumerable: true,
      get() {
        reads += 1;
        return '1.0';
      },
    });
    expect(() => session.apply(extra as unknown as A2UIMessage)).not.toThrow();
    const snapshot = session.snapshot();
    expect(snapshot.surfaces).toEqual([]);
    expect(snapshot.issues).toEqual([
      { code: 'unexpected-envelope-key', message: 'message carries unexpected key "versoin"' },
    ]);
    expect(reads).toBe(0);
    session.apply({
      kind: 'createSurface',
      payload: { surfaceId: 'ok', components: [{ id: 'root', component: 'Text' }] },
      version: '1.0',
      messageIndex: 0,
    });
    expect(session.snapshot().surfaces.map((surface) => surface.surfaceId)).toEqual(['ok']);
  });

  it('rejects stateful envelope proxies that hide listed version/messageIndex descriptors', () => {
    const hideDescriptor = <T extends object>(target: T, hidden: string): T =>
      new Proxy(target, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === hidden ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      });

    const versionTarget = {
      kind: 'createSurface',
      payload: { surfaceId: 's', components: [{ id: 'root', component: 'Text' }] },
      version: '1.0',
    };
    const versionMessage = hideDescriptor(versionTarget, 'version');
    const versionSession = new A2UISession();
    expect(() => versionSession.apply(versionMessage as unknown as A2UIMessage)).not.toThrow();
    expect(versionSession.snapshot().surfaces).toEqual([]);
    expect(versionSession.snapshot().issues).toEqual([
      { code: 'invalid-message-payload', message: 'message.version must be an own data property' },
    ]);
    expect((versionMessage as { version?: string }).version).toBe('1.0');

    const indexTarget = { kind: 'deleteSurface', payload: { surfaceId: 'ghost' }, messageIndex: 7 };
    const indexMessage = hideDescriptor(indexTarget, 'messageIndex');
    const indexSession = new A2UISession();
    expect(() => indexSession.apply(indexMessage as unknown as A2UIMessage)).not.toThrow();
    expect(indexSession.snapshot().issues).toEqual([
      { code: 'invalid-message-payload', message: 'message.messageIndex must be an own data property' },
    ]);
    expect((indexMessage as { messageIndex?: number }).messageIndex).toBe(7);
  });

  it('flags non-enumerable unexpected own envelope keys in session.apply', () => {
    const session = new A2UISession();
    const message: Record<string, unknown> = {
      kind: 'createSurface',
      payload: { surfaceId: 's', components: [{ id: 'root', component: 'Text' }] },
    };
    Object.defineProperty(message, 'extra', { value: 1, enumerable: false });
    expect(() => session.apply(message as unknown as A2UIMessage)).not.toThrow();
    const snapshot = session.snapshot();
    expect(snapshot.surfaces).toEqual([]);
    expect(snapshot.issues).toEqual([
      { code: 'unexpected-envelope-key', message: 'message carries unexpected key "extra"' },
    ]);
  });

  it('rejects symbol own keys on message envelopes and payloads', () => {
    const session = new A2UISession();
    const message: Record<PropertyKey, unknown> = {
      kind: 'createSurface',
      payload: { surfaceId: 's', components: [{ id: 'root', component: 'Text' }] },
    };
    message[Symbol('extra')] = 'hidden';
    session.apply(message as unknown as A2UIMessage);
    expect(session.snapshot().issues).toEqual([
      { code: 'unexpected-envelope-key', message: 'message carries unexpected key "Symbol(extra)"' },
    ]);
    expect(session.snapshot().surfaces).toEqual([]);

    const payloadSession = new A2UISession();
    const payload: Record<PropertyKey, unknown> = {
      surfaceId: 's',
      components: [{ id: 'root', component: 'Text' }],
    };
    payload[Symbol('extra')] = true;
    payloadSession.apply({ kind: 'createSurface', payload } as unknown as A2UIMessage);
    expect(payloadSession.snapshot().issues).toEqual([
      { code: 'invalid-message-payload', message: '"createSurface" payload is not a JSON object' },
    ]);
    expect(payloadSession.snapshot().surfaces).toEqual([]);
  });

  it('reports revoked proxy createSurface dataModel as invalid-data-model without throwing', () => {
    const revocable = Proxy.revocable({ user: 'Ada' }, {});
    revocable.revoke();
    const session = new A2UISession();
    expect(() =>
      session.apply({
        kind: 'createSurface',
        payload: { surfaceId: 's', dataModel: revocable.proxy },
      }),
    ).not.toThrow();
    const snapshot = session.snapshot();
    expect(snapshot.issues.map((issue) => issue.code)).toEqual(['invalid-data-model', 'missing-root']);
    expect(snapshot.surfaces[0]!.dataModel).toEqual({});
  });

  it('contains a stateful proxy that throws during its dataModel snapshot read', () => {
    let reads = 0;
    const target = { user: 'Ada' };
    const dataModel = new Proxy(target, {
      ownKeys(value) {
        return Reflect.ownKeys(value);
      },
      getOwnPropertyDescriptor(value, key) {
        reads += 1;
        if (reads >= 1) throw new Error('stateful proxy trap');
        return Reflect.getOwnPropertyDescriptor(value, key);
      },
    });
    const session = new A2UISession();
    expect(() =>
      session.apply({
        kind: 'createSurface',
        payload: { surfaceId: 's', dataModel: dataModel as never },
      }),
    ).not.toThrow();
    const snapshot = session.snapshot();
    expect(snapshot.issues.map((issue) => issue.code)).toEqual(['invalid-data-model', 'missing-root']);
    expect(snapshot.surfaces[0]!.dataModel).toEqual({});
  });

  it('drops a component whose snapshot read throws without aborting valid updates', () => {
    const session = new A2UISession();
    session.apply(
      msg(
        '{"version":"1.0","createSurface":{"surfaceId":"s","components":[{"id":"root","component":"Text","text":"before"}]}}',
      ),
    );

    let ownKeysCalls = 0;
    const unstable = new Proxy(
      { id: 'late', component: 'Text', text: 'late' },
      {
        ownKeys(target) {
          ownKeysCalls += 1;
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, key) {
          if (key === 'text') throw new Error('stateful proxy trap');
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    expect(() =>
      session.apply({
        kind: 'updateComponents',
        payload: {
          surfaceId: 's',
          components: [{ id: 'root', component: 'Text', text: 'after' }, unstable],
        },
      }),
    ).not.toThrow();

    const snapshot = session.snapshot();
    expect(snapshot.surfaces[0]?.componentCount).toBe(1);
    expect(snapshot.surfaces[0]?.ir?.props['text']).toBe('after');
    expect(snapshot.issues.map((issue) => issue.code)).toEqual(['invalid-components']);
  });

  it('rejects message and components arrays carrying extra own named or symbol properties', () => {
    const validMessage: A2UIMessage = {
      kind: 'createSurface',
      payload: { surfaceId: 's', components: [{ id: 'root', component: 'Text' }] },
    };
    const attach = (array: unknown[], enumerable?: boolean): void => {
      if (enumerable === undefined) {
        (array as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'hidden';
      } else {
        Object.defineProperty(array, 'extra', { value: 'hidden', enumerable, configurable: true });
      }
    };
    for (const enumerable of [true, false, undefined]) {
      const messages = [validMessage];
      attach(messages, enumerable);
      const messageSession = new A2UISession();
      expect(() => messageSession.applyAll(messages as A2UIMessage[])).not.toThrow();
      expect(messageSession.snapshot().surfaces).toEqual([]);
      expect(messageSession.snapshot().issues).toEqual([
        { code: 'invalid-message-payload', message: 'messages is not an array' },
      ]);

      const components = [{ id: 'root', component: 'Text' }];
      attach(components, enumerable);
      const componentSession = new A2UISession();
      expect(() =>
        componentSession.apply({
          kind: 'createSurface',
          payload: { surfaceId: 's', components },
        }),
      ).not.toThrow();
      expect(componentSession.snapshot().issues[0]?.code).toBe('invalid-components');
      expect(componentSession.snapshot().issues.some((issue) => issue.code === 'missing-root')).toBe(true);
    }
  });

  it('snapshots a stateful nested array using one length/keys view without scanning indices', () => {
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
    const session = new A2UISession();
    expect(() =>
      session.apply({
        kind: 'createSurface',
        payload: { surfaceId: 's', dataModel: { arr: stateful as never } },
      }),
    ).not.toThrow();
    const snapshot = session.snapshot();
    expect(snapshot.issues.map((issue) => issue.code)).toEqual(['missing-root']);
    expect(snapshot.surfaces[0]!.dataModel).toEqual({ arr: [1] });
    expect(descriptorReads).toBeLessThanOrEqual(1);
  });

  it('rejects sparse applyAll message arrays before scanning index descriptors', () => {
    const length = 20_000;
    let reads = 0;
    const forged = new Proxy([] as unknown[], {
      getOwnPropertyDescriptor(_target, prop) {
        if (prop === 'length') {
          return { value: length, writable: true, enumerable: false, configurable: false };
        }
        reads += 1;
        return {
          value: { kind: 'callRendererFunction', payload: { surfaceId: 's', name: 'f', args: {} } },
          writable: true,
          enumerable: true,
          configurable: true,
        };
      },
      ownKeys() {
        return ['length'];
      },
    });
    const session = new A2UISession();
    expect(() => session.applyAll(forged as unknown as A2UIMessage[])).not.toThrow();
    expect(reads).toBe(0);
    expect(session.snapshot().issues).toEqual([
      { code: 'invalid-message-payload', message: 'messages is not an array' },
    ]);
  });

  it('snapshots applyAll message arrays via data descriptors without running getters', () => {
    let reads = 0;
    const hostile: unknown[] = [];
    Object.defineProperty(hostile, '0', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('messages entry getter must not run');
      },
    });
    hostile.length = 1;
    const session = new A2UISession();
    expect(() => session.applyAll(hostile as unknown as A2UIMessage[])).not.toThrow();
    expect(reads).toBe(0);
    expect(session.snapshot().issues).toEqual([
      { code: 'invalid-message-payload', message: 'messages is not an array' },
    ]);

    const revocable = Proxy.revocable([], {});
    revocable.revoke();
    const revokedSession = new A2UISession();
    expect(() =>
      revokedSession.applyAll(revocable.proxy as unknown as A2UIMessage[]),
    ).not.toThrow();
    expect(revokedSession.snapshot().issues).toEqual([
      { code: 'invalid-message-payload', message: 'messages is not an array' },
    ]);
  });
});
