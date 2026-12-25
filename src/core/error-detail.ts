import { inspect } from 'node:util';

/** Preserve Error stacks, causes and native error fields without JSON's Error-to-{} loss. */
export function formatErrorDetail(error: unknown): string {
  if (error === undefined || error === null || (typeof error === 'string' && !error.trim())) {
    return '上游未提供具体错误内容。';
  }
  if (typeof error === 'string') return error;
  return inspect(error, {
    depth: null, colors: false, customInspect: false,
    maxArrayLength: null, maxStringLength: null, breakLength: 120,
  });
}
