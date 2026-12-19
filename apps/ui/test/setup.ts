import { cleanup } from '@testing-library/preact';
import { afterEach } from 'vitest';

// Tests never reach a live API: any fetch not replaced by a test fails loudly.
const blocked: typeof fetch = async (input) => {
  throw new Error(`live fetch blocked in tests: ${String(input)}`);
};
globalThis.fetch = blocked;

afterEach(() => {
  globalThis.fetch = blocked;
  if (typeof document === 'undefined') return;
  cleanup();
  document.body.innerHTML = '';
  history.replaceState(null, '', '/');
  localStorage.clear();
});
