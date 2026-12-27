import { clientIdHeaders } from './clientId';
import { readApiBaseUrl } from './config';
import { fetchApiJson, MovieApiError, type CheckoutPricing } from './movies';

/**
 * Mirrors matinee-server/src/payments/payments.ts (`POST /showtimes/:id/checkout/preview`,
 * `POST /showtimes/:id/checkout`, `POST /orders/:reference/cancel`, ADR 0019). Any contract change lands in a
 * matinee-server PR first. Hand-written, like the seats and holds contracts: interfaces plus type guards.
 *
 * The server prices the order (seats + one flat service fee) and formats every display string; the app never
 * computes or formats money.
 */

export interface PreviewSeat {
  seatId: string;
  row: string;
  number: number;
}

export interface CheckoutPreviewResponse extends CheckoutPricing {
  showtimeId: string;
  seats: PreviewSeat[];
  currency: string;
  /** Live remaining hold time (ms) from Redis PTTL; never extends the hold. */
  expiresInMs: number;
}

export interface CheckoutResponse {
  reference: string;
  showtimeId: string;
  seatIds: string[];
  seatTotalCents: number;
  seatTotalFormatted?: string;
  feeCents: number;
  feeFormatted?: string;
  totalCents: number;
  totalFormatted: string;
  currency: string;
  /** For the PaymentSheet. `null` once the PaymentIntent can no longer be confirmed. */
  clientSecret: string | null;
  status: string;
}

export interface CancelOrderResponse {
  reference: string;
  status: 'canceled' | 'failed' | 'refunded';
  released: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isWholeCents(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPreviewSeat(value: unknown): value is PreviewSeat {
  if (!isRecord(value)) return false;
  return (
    typeof value.seatId === 'string' &&
    typeof value.row === 'string' &&
    typeof value.number === 'number' &&
    Number.isInteger(value.number) &&
    value.number > 0
  );
}

export function isCheckoutPreviewResponse(value: unknown): value is CheckoutPreviewResponse {
  if (!isRecord(value)) return false;
  return (
    typeof value.showtimeId === 'string' &&
    Array.isArray(value.seats) &&
    value.seats.length > 0 &&
    value.seats.every(isPreviewSeat) &&
    isWholeCents(value.seatTotalCents) &&
    typeof value.seatTotalFormatted === 'string' &&
    isWholeCents(value.feeCents) &&
    typeof value.feeFormatted === 'string' &&
    isWholeCents(value.totalCents) &&
    typeof value.totalFormatted === 'string' &&
    typeof value.currency === 'string' &&
    isWholeCents(value.expiresInMs)
  );
}

export function isCheckoutResponse(value: unknown): value is CheckoutResponse {
  if (!isRecord(value)) return false;
  return (
    typeof value.reference === 'string' &&
    typeof value.showtimeId === 'string' &&
    isStringArray(value.seatIds) &&
    value.seatIds.length > 0 &&
    isWholeCents(value.seatTotalCents) &&
    isWholeCents(value.feeCents) &&
    isWholeCents(value.totalCents) &&
    typeof value.totalFormatted === 'string' &&
    typeof value.currency === 'string' &&
    (typeof value.clientSecret === 'string' || value.clientSecret === null) &&
    typeof value.status === 'string'
  );
}

export function isCancelOrderResponse(value: unknown): value is CancelOrderResponse {
  if (!isRecord(value)) return false;
  return (
    typeof value.reference === 'string' &&
    (value.status === 'canceled' || value.status === 'failed' || value.status === 'refunded') &&
    isStringArray(value.released)
  );
}

/** The header Stripe's idempotency convention uses, mirrored by the server (ADR 0019). */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/**
 * A deterministic idempotency key for one (showtime, seats). The server scopes it per owner and derives a fresh
 * suffix after cancelled (`failed`) or refunded (`refunded`) orders, while replaying any open `requires_payment`
 * order — so retrying a dismissed sheet reuses the same PaymentIntent and never double-charges.
 */
export function idempotencyKeyFor(showtimeId: string, seatIds: readonly string[]): string {
  return `checkout:${showtimeId}:${[...seatIds].sort().join('.')}`;
}

export async function fetchCheckoutPreview(
  showtimeId: string,
  seatIds: readonly string[],
  clientId: string,
  signal?: AbortSignal,
  baseUrl: string = readApiBaseUrl()
): Promise<CheckoutPreviewResponse> {
  const { data } = await fetchApiJson(`${baseUrl}/showtimes/${showtimeId}/checkout/preview`, isCheckoutPreviewResponse, signal, {
    method: 'POST',
    headers: clientIdHeaders(clientId),
    body: { seatIds },
  });
  return data;
}

export async function acquireCheckout(
  showtimeId: string,
  seatIds: readonly string[],
  idempotencyKey: string,
  clientId: string,
  signal?: AbortSignal,
  baseUrl: string = readApiBaseUrl(),
  expectedTotalCents?: number
): Promise<CheckoutResponse> {
  const { data } = await fetchApiJson(`${baseUrl}/showtimes/${showtimeId}/checkout`, isCheckoutResponse, signal, {
    method: 'POST',
    headers: { ...clientIdHeaders(clientId), [IDEMPOTENCY_KEY_HEADER]: idempotencyKey },
    body: expectedTotalCents !== undefined ? { seatIds, expectedTotalCents } : { seatIds },
  });
  return data;
}

export async function cancelOrder(
  reference: string,
  clientId: string,
  signal?: AbortSignal,
  baseUrl: string = readApiBaseUrl()
): Promise<CancelOrderResponse> {
  const { data } = await fetchApiJson(`${baseUrl}/orders/${reference}/cancel`, isCancelOrderResponse, signal, {
    method: 'POST',
    headers: clientIdHeaders(clientId),
  });
  return data;
}

/**
 * What a refused `POST /checkout` means for the screen.
 */
export function checkoutFailureMessage(error: unknown): string {
  if (!(error instanceof MovieApiError)) return 'Could not start the payment. Check your connection and try again.';
  switch (error.kind) {
    case 'seat_not_held':
    case 'seat_taken':
      return 'Those seats are no longer available. Go back and pick different ones.';
    case 'holds_unavailable':
      return 'Seats are temporarily unavailable. Try again in a moment.';
    case 'payment_unavailable':
      return 'Payment is temporarily unavailable. Try again shortly.';
    case 'price_changed':
      return 'The ticket price changed. Review the updated total and tap Pay again.';
    case 'payment_in_progress':
      return 'This payment is already going through. Checking your booking now.';
    case 'showtime_cancelled':
      return 'This showing has been cancelled.';
    case 'rate_limited':
      return 'Slow down a moment, then try again.';
    case 'server_busy':
      return "We're very busy right now. Try again in a moment.";
    case 'network_error':
      return 'Could not reach the Matinee server. Check your connection and try again.';
    case 'idempotency_mismatch':
      return 'This order was already started with different seats. Go back and start again.';
    default:
      return error.message;
  }
}

export function previewFailureMessage(error: unknown): string {
  if (!(error instanceof MovieApiError)) return 'Could not load the price breakdown. Check your connection and try again.';
  switch (error.kind) {
    case 'seat_not_held':
    case 'seat_taken':
      return 'Those seats are no longer held. Go back and pick again.';
    case 'holds_unavailable':
      return 'Seats are temporarily unavailable. Try again in a moment.';
    case 'showtime_cancelled':
      return 'This showing has been cancelled.';
    case 'rate_limited':
      return 'Slow down a moment, then try again.';
    case 'server_busy':
      return "We're very busy right now. Try again in a moment.";
    case 'network_error':
      return 'Could not reach the Matinee server. Check your connection and try again.';
    default:
      return 'Could not load the price breakdown. Try again in a moment.';
  }
}

export function cancelFailureMessage(error: unknown): string {
  if (!(error instanceof MovieApiError)) return 'Could not cancel the payment right now. Try again in a moment.';
  switch (error.kind) {
    case 'payment_unavailable':
      return 'Could not cancel the payment right now. Try again in a moment.';
    case 'network_error':
      return 'Could not reach the Matinee server to cancel this payment. Check your connection and try again.';
    case 'rate_limited':
      return 'Slow down a moment, then try again.';
    case 'server_busy':
      return "We're very busy right now. Try again in a moment.";
    default:
      return 'Could not cancel the payment right now. Try again in a moment.';
  }
}
