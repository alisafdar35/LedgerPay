import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { ProviderEvent } from '../common/validation';
export interface PaymentProvider {
  createReference(): string;
  sign(raw: Buffer): string;
  event(
    input:
      | Omit<Extract<ProviderEvent, { type: 'payment.succeeded' }>, 'eventId' | 'occurredAt'>
      | Omit<Extract<ProviderEvent, { type: 'payment.refunded' }>, 'eventId' | 'occurredAt'>,
  ): ProviderEvent;
}
export class MockPaymentProvider implements PaymentProvider {
  constructor(private readonly secret: string) {}
  createReference() {
    return `mock_${randomUUID()}`;
  }
  sign(raw: Buffer) {
    return createHmac('sha256', this.secret).update(raw).digest('hex');
  }
  event(input: Parameters<PaymentProvider['event']>[0]): ProviderEvent {
    return { ...input, eventId: randomUUID(), occurredAt: new Date().toISOString() };
  }
}
export function validSignature(
  raw: Buffer,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature || !/^[a-fA-F0-9]{64}$/.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
