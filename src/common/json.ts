// Node 22 supplies the original primitive token through the JSON.parse reviver context.
// Inspect it before precision loss can disguise a fractional amount as a safe integer.
export function monetaryJsonReviver(
  key: string,
  value: unknown,
  context?: { source?: string },
): unknown {
  if (
    key === 'amountMinor' &&
    typeof value === 'number' &&
    (!context?.source || !/^[1-9][0-9]*$/.test(context.source))
  ) {
    // The existing strict amount schema reports INVALID_AMOUNT uniformly.
    return null;
  }
  return value;
}
export function parseJson(raw: string): unknown {
  return JSON.parse(raw, monetaryJsonReviver);
}
