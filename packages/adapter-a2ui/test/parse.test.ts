import { describe, expect, it } from 'vitest';
import { extractMessage, parseA2UISpec } from '../src/parse';

const CREATE = '{"version":"1.0","createSurface":{"surfaceId":"s1","catalogId":"https://example.test/catalog.json"}}';
const UPDATE = '{"version":"1.0","updateComponents":{"surfaceId":"s1","components":[{"id":"root","component":"Text","text":"hi"}]}}';
const DATA = '{"version":"1.0","updateDataModel":{"surfaceId":"s1","path":"/a","value":1}}';
const DELETE = '{"version":"1.0","deleteSurface":{"surfaceId":"s1"}}';

describe('extractMessage', () => {
  it('extracts each of the six message kinds', () => {
    const kinds = [
      'createSurface',
      'updateComponents',
      'updateDataModel',
      'deleteSurface',
      'callRendererFunction',
      'agentFunctionResponse',
    ];
    for (const kind of kinds) {
      const outcome = extractMessage({ version: '1.0', [kind]: { any: true } }, 0);
      expect(outcome.message?.kind).toBe(kind);
      expect(outcome.issue).toBeUndefined();
    }
  });

  it('keeps the version when present and omits it otherwise', () => {
    expect(extractMessage(JSON.parse(CREATE), 0).message?.version).toBe('1.0');
    expect(extractMessage({ createSurface: { surfaceId: 's' } }, 0).message?.version).toBeUndefined();
  });

  it('flags non-string envelope versions instead of silently dropping them', () => {
    for (const bad of [7, null, true, { version: '1.0' }, ['1.0']]) {
      const outcome = extractMessage({ version: bad, createSurface: { surfaceId: 's' } }, 1);
      expect(outcome.message).toBeUndefined();
      expect(outcome.issue?.code).toBe('parse-error');
      expect(outcome.issue?.messageIndex).toBe(1);
      expect(outcome.issue?.message).toMatch(/version/);
    }
    const undefinedVersion = extractMessage(
      { version: undefined, createSurface: { surfaceId: 's' } },
      2,
    );
    expect(undefinedVersion.issue).toBeUndefined();
    expect(undefinedVersion.message?.version).toBeUndefined();
  });

  it('flags non-object entries', () => {
    expect(extractMessage('nope', 3).issue?.code).toBe('parse-error');
    expect(extractMessage([1], 3).issue?.code).toBe('parse-error');
  });

  it('flags envelopes without a message key', () => {
    expect(extractMessage({ version: '1.0' }, 0).issue?.code).toBe('unknown-message-kind');
  });

  it('flags envelopes with several message keys', () => {
    const outcome = extractMessage({ createSurface: {}, deleteSurface: {} }, 0);
    expect(outcome.issue?.code).toBe('duplicate-message-key');
  });

  it('flags non-object payloads', () => {
    const outcome = extractMessage({ createSurface: 'nope' }, 0);
    expect(outcome.issue?.code).toBe('invalid-message-payload');
  });

  it('flags unexpected envelope keys', () => {
    const outcome = extractMessage({ version: '1.0', createSurface: {}, extra: 1 }, 0);
    expect(outcome.issue?.code).toBe('unexpected-envelope-key');
  });

  it('flags non-enumerable unexpected own envelope keys instead of silently ignoring them', () => {
    const envelope: Record<string, unknown> = { version: '1.0', createSurface: { surfaceId: 's1' } };
    Object.defineProperty(envelope, 'extra', { value: 1, enumerable: false });
    const outcome = extractMessage(envelope, 0);
    expect(outcome.message).toBeUndefined();
    expect(outcome.issue?.code).toBe('unexpected-envelope-key');
    expect(outcome.issue?.message).toContain('extra');
  });

  it('flags symbol own envelope keys instead of silently ignoring them', () => {
    const envelope: Record<PropertyKey, unknown> = {
      version: '1.0',
      createSurface: { surfaceId: 's1' },
    };
    envelope[Symbol('extra')] = true;
    const outcome = extractMessage(envelope, 0);
    expect(outcome.message).toBeUndefined();
    expect(outcome.issue).toMatchObject({
      code: 'unexpected-envelope-key',
      message: 'envelope carries unexpected key "Symbol(extra)"',
    });
  });

  it('ignores message keys and version inherited from the prototype chain', () => {
    const inheritedKey = Object.create({ createSurface: { surfaceId: 's' } }) as unknown;
    expect(extractMessage(inheritedKey, 0).issue?.code).toBe('unknown-message-kind');
    const inheritedVersion = Object.assign(Object.create({ version: '1.0' }) as object, {
      createSurface: { surfaceId: 's' },
    });
    const outcome = extractMessage(inheritedVersion, 0);
    expect(outcome.message?.kind).toBe('createSurface');
    expect(outcome.message?.version).toBeUndefined();
  });
});

describe('parseA2UISpec', () => {
  it('parses a JSONL stream', () => {
    const parsed = parseA2UISpec([CREATE, UPDATE, DATA, DELETE].join('\n'));
    expect(parsed.issues).toEqual([]);
    expect(parsed.messages.map((m) => m.kind)).toEqual([
      'createSurface',
      'updateComponents',
      'updateDataModel',
      'deleteSurface',
    ]);
    expect(parsed.messages.map((m) => m.messageIndex)).toEqual([0, 1, 2, 3]);
  });

  it('tolerates blank lines and CRLF in JSONL', () => {
    const parsed = parseA2UISpec(`\r\n${CREATE}\r\n\r\n${DELETE}\r\n`);
    expect(parsed.messages.length).toBe(2);
    expect(parsed.issues).toEqual([]);
  });

  it('collects issues per bad line without dropping good ones', () => {
    const parsed = parseA2UISpec([CREATE, '{broken', UPDATE].join('\n'));
    expect(parsed.messages.length).toBe(2);
    expect(parsed.issues.length).toBe(1);
    expect(parsed.issues[0]).toMatchObject({ code: 'parse-error', messageIndex: 1 });
  });

  it('parses a bare JSON array of messages', () => {
    const parsed = parseA2UISpec(`[${CREATE},${DELETE}]`);
    expect(parsed.messages.map((m) => m.kind)).toEqual(['createSurface', 'deleteSurface']);
    expect(parsed.messages[1]!.messageIndex).toBe(1);
  });

  it('parses the official example wrapper', () => {
    const input = `{"name":"Demo","description":"d","messages":[${CREATE},${UPDATE}]}`;
    const parsed = parseA2UISpec(input);
    expect(parsed.issues).toEqual([]);
    expect(parsed.messages.length).toBe(2);
  });

  it('parses a single message object', () => {
    const parsed = parseA2UISpec(CREATE);
    expect(parsed.messages.length).toBe(1);
    expect(parsed.messages[0]!.kind).toBe('createSurface');
    expect(parsed.messages[0]!.messageIndex).toBe(0);
  });

  it('rejects an ambiguous object carrying both message keys and a messages array', () => {
    const input = JSON.stringify({ ...JSON.parse(CREATE), messages: [] });
    const parsed = parseA2UISpec(input);
    expect(parsed.messages).toEqual([]);
    expect(parsed.issues).toEqual([
      expect.objectContaining({ code: 'unexpected-envelope-key', messageIndex: 0 }),
    ]);
    expect(parsed.issues[0]!.message).toContain('messages');
  });

  it('reports issues on invalid entries inside arrays and wrappers', () => {
    const arrayParsed = parseA2UISpec('[{"version":"1.0"},' + CREATE + ']');
    expect(arrayParsed.messages.length).toBe(1);
    expect(arrayParsed.issues[0]).toMatchObject({ code: 'unknown-message-kind', messageIndex: 0 });

    const wrapperParsed = parseA2UISpec(`{"messages":[${CREATE},"nope"]}`);
    expect(wrapperParsed.messages.length).toBe(1);
    expect(wrapperParsed.issues[0]).toMatchObject({ code: 'parse-error', messageIndex: 1 });
  });

  it('rejects empty input and non-container top-level JSON', () => {
    expect(parseA2UISpec('   ').issues[0]?.code).toBe('parse-error');
    expect(parseA2UISpec('42').issues[0]?.code).toBe('parse-error');
  });
});

describe('extractMessage hostile descriptors', () => {
  it('rejects accessor and revoked envelopes/payloads without running getters', () => {
    let reads = 0;
    const accessorEnvelope: Record<string, unknown> = { version: '1.0' };
    Object.defineProperty(accessorEnvelope, 'createSurface', {
      enumerable: true,
      get() {
        reads += 1;
        return { surfaceId: 's1' };
      },
    });
    const accessorOutcome = extractMessage(accessorEnvelope, 0);
    expect(accessorOutcome.issue?.code).toBe('parse-error');

    const versionAccessor: Record<string, unknown> = {};
    Object.defineProperty(versionAccessor, 'version', {
      enumerable: true,
      get() {
        reads += 1;
        return '1.0';
      },
    });
    versionAccessor['createSurface'] = { surfaceId: 's1' };
    const versionOutcome = extractMessage(versionAccessor, 1);
    expect(versionOutcome.issue?.code).toBe('parse-error');

    const { proxy: revokedEnvelope, revoke: revokeEnvelope } = Proxy.revocable({}, {});
    revokeEnvelope();
    expect(() => extractMessage(revokedEnvelope, 2)).not.toThrow();
    expect(extractMessage(revokedEnvelope, 2).issue?.code).toBe('parse-error');

    const { proxy: revokedPayload, revoke: revokePayload } = Proxy.revocable({}, {});
    revokePayload();
    const payloadOutcome = extractMessage({ createSurface: revokedPayload }, 3);
    expect(payloadOutcome.issue?.code).toBe('invalid-message-payload');
    expect(reads).toBe(0);
  });
});

describe('parseA2UISpec raw input validation', () => {
  it('rejects non-string input with RangeError before touching its properties', () => {
    let reads = 0;
    const hostile = {
      trim() {
        reads += 1;
        return '';
      },
    };
    expect(() => parseA2UISpec(hostile as unknown as string)).toThrow(RangeError);
    expect(() => parseA2UISpec(null as unknown as string)).toThrow(RangeError);
    expect(() => parseA2UISpec(new String('{}') as unknown as string)).toThrow(RangeError);
    expect(() => parseA2UISpec(42 as unknown as string)).toThrow(RangeError);
    expect(reads).toBe(0);
  });
});
describe('KAN-491 extractMessage payload descriptor snapshot', () => {
  it('rejects payload accessors without running getters', () => {
    let reads = 0;
    const payload: Record<string, unknown> = {};
    Object.defineProperty(payload, 'surfaceId', { enumerable: true, get() { reads += 1; return 's1'; } });
    const outcome = extractMessage({ createSurface: payload }, 3);
    expect(outcome.message).toBeUndefined();
    expect(outcome.issue?.code).toBe('invalid-message-payload');
    expect(outcome.issue?.messageIndex).toBe(3);
    expect(reads).toBe(0);
  });
  it('rejects payload symbol keys and detaches plain payloads', () => {
    const symbolic: Record<PropertyKey, unknown> = { surfaceId: 's1' };
    symbolic[Symbol('x')] = true;
    expect(extractMessage({ createSurface: symbolic }, 0).issue?.code).toBe('invalid-message-payload');
    const payload = { surfaceId: 's1' };
    const outcome = extractMessage({ createSurface: payload }, 0);
    expect(outcome.message?.payload).toEqual({ surfaceId: 's1' });
    payload.surfaceId = 'changed';
    expect(outcome.message?.payload['surfaceId']).toBe('s1');
  });
  it('copies hidden non-enumerable payload data fields as enumerable snapshot fields', () => {
    const payload: Record<string, unknown> = { surfaceId: 's1' };
    Object.defineProperty(payload, 'components', {
      value: [{ id: 'root', type: 'Text' }],
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const outcome = extractMessage({ createSurface: payload }, 0);
    expect(outcome.message).toBeDefined();
    expect(Object.keys(outcome.message!.payload)).toEqual(['surfaceId', 'components']);
    expect(Object.getOwnPropertyDescriptor(outcome.message!.payload, 'components')?.enumerable).toBe(true);
    expect(JSON.parse(JSON.stringify(outcome.message!)).payload).toEqual({
      surfaceId: 's1',
      components: [{ id: 'root', type: 'Text' }],
    });
  });
  it('rejects a hidden payload accessor without invoking its getter', () => {
    let reads = 0;
    const payload: Record<string, unknown> = { surfaceId: 's1' };
    Object.defineProperty(payload, 'toJSON', {
      enumerable: false,
      get() {
        reads += 1;
        return () => ({});
      },
    });
    const outcome = extractMessage({ createSurface: payload }, 1);
    expect(outcome.message).toBeUndefined();
    expect(outcome.issue?.code).toBe('invalid-message-payload');
    expect(reads).toBe(0);
  });
});
