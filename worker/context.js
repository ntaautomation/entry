import { AsyncLocalStorage } from 'node:async_hooks';

export const runtimeContext = new AsyncLocalStorage();
export function runtime() {
  const value = runtimeContext.getStore();
  if (!value) throw new Error('Entry storage is only available inside its Durable Object request.');
  return value;
}
