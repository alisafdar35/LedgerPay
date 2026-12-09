import { parseJson } from '../common/json';
import { readFile } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { MockPaymentProvider } from '../providers/mock';
import { eventSchema } from '../common/validation';
async function main() {
  const file = process.argv[2];
  const secret = process.env.WEBHOOK_SECRET;
  if (!file || !secret)
    throw new Error('Usage: npm run webhook:sign -- event.json; WEBHOOK_SECRET required');
  const raw = await readFile(file);
  if (!isUtf8(raw)) throw new Error('Invalid UTF-8');
  eventSchema.parse(parseJson(raw.toString('utf8')));
  console.log(new MockPaymentProvider(secret).sign(raw));
}
void main().catch(() => {
  console.error('Signing failed; check the event file and WEBHOOK_SECRET.');
  process.exitCode = 1;
});
