import { parseJson } from '../common/json';
import { readFile } from 'node:fs/promises';
import { MockPaymentProvider } from '../providers/mock';
import { eventSchema } from '../common/validation';
async function main() {
  const file = process.argv[2];
  const secret = process.env.WEBHOOK_SECRET;
  if (!file || !secret)
    throw new Error('Usage: npm run webhook:sign -- event.json; WEBHOOK_SECRET required');
  const raw = await readFile(file);
  eventSchema.parse(parseJson(raw.toString('utf8')));
  console.log(new MockPaymentProvider(secret).sign(raw));
}
void main().catch(() => {
  console.error('Signing failed; check the event file and WEBHOOK_SECRET.');
  process.exitCode = 1;
});
