// The example methods use the same single-request protocol as external adapters.
import { readFileSync } from 'node:fs';
import { audit } from './methods.mjs';

const request = JSON.parse(readFileSync(0, 'utf8'));
const result = await audit(process.argv[2], request);
console.log(JSON.stringify({
  ...result,
  usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, toolCalls: 0, retries: 0, costUSD: 0 },
}));
