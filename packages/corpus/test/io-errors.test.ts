import { describe, expect, it } from 'vitest';
import { errorMessage } from '../src/io-errors';

describe('corpus errorMessage', () => {
  it('reads own data message strings and keeps primitive error values', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage({ message: 'hello' })).toBe('hello');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage(42)).toBe('42');
  });

  it('does not run coercion hooks or message getters on hostile thrown objects', () => {
    let toStringCalls = 0;
    const ownToString = {
      toString() {
        toStringCalls += 1;
        return 'from toString';
      },
    };
    expect(errorMessage(ownToString)).toBe('unknown error');
    expect(toStringCalls).toBe(0);

    let getterCalls = 0;
    let primitiveCalls = 0;
    const primitiveObject = {
      get [Symbol.toPrimitive]() {
        getterCalls += 1;
        return () => {
          primitiveCalls += 1;
          return 'from toPrimitive';
        };
      },
    };
    expect(errorMessage(primitiveObject)).toBe('unknown error');
    expect(getterCalls).toBe(0);
    expect(primitiveCalls).toBe(0);

    let messageGetterCalls = 0;
    const accessorMessage = {};
    Object.defineProperty(accessorMessage, 'message', {
      get() {
        messageGetterCalls += 1;
        return 'from getter';
      },
    });
    expect(errorMessage(accessorMessage)).toBe('unknown error');
    expect(messageGetterCalls).toBe(0);
  });
});
