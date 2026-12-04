/** Lets any screen open the deposit dialog, optionally with a bonus coupon already applied. */
type Listener = (couponCode: string | null) => void;
const listeners = new Set<Listener>();

export function requestDeposit(couponCode: string | null = null): void {
  for (const l of listeners) l(couponCode);
}

export function onDepositRequest(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

