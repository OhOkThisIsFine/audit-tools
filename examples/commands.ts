import { format } from './format.js';

export const commands = [
  ['show', format],
  ['preview', format],
  ['status', () => 'ready'],
] as const;
