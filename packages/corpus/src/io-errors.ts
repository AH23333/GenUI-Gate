/**
 * Small helpers for surfacing I/O errors from the loader/CLI seam without
 * running getters on hostile thrown values.
 */
export function isMissingFileError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  let code: unknown;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
    if (descriptor !== undefined && 'value' in descriptor) code = descriptor.value;
  } catch {
    return false;
  }
  if (code === 'ENOENT' || code === 'ENOTDIR') return true;
  let message: unknown;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'message');
    if (descriptor !== undefined && 'value' in descriptor) message = descriptor.value;
  } catch {
    return false;
  }
  return typeof message === 'string' && /^(?:ENOENT|ENOTDIR)\b/.test(message);
}

export function errorMessage(error: unknown): string {
  if (error === null || typeof error !== 'object') {
    if (typeof error === 'string') return error;
    try {
      return String(error);
    } catch {
      return 'unknown error';
    }
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'message');
    if (descriptor !== undefined && 'value' in descriptor && typeof descriptor.value === 'string') {
      return descriptor.value;
    }
  } catch {
    return 'unknown error';
  }
  try {
    return String(error);
  } catch {
    return 'unknown error';
  }
}
