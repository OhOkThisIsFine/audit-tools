import { format } from './format.js';

export const commands = [
  ['show', format],
  ['preview', format],
] as const;
