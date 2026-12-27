import { checkoutFailureMessage, type CheckoutPreviewResponse, type PreviewSeat } from './checkout';
import { MovieApiError, type CheckoutPricing } from './movies';

/**
 * Pure helpers for the Checkout summary screen (no React Native, so unit-tested with `node --test`).
 */

/** Formats preview seats in room order (`D8, D9`). */
export function formatPreviewSeats(seats: readonly PreviewSeat[]): string {
  if (seats.length === 0) return '';
  return [...seats]
    .sort((a, b) => (a.row === b.row ? a.number - b.number : a.row < b.row ? -1 : 1))
    .map((seat) => `${seat.row}${seat.number}`)
    .join(', ');
}

export function ticketsLineLabel(count: number): string {
  return count === 1 ? '1 ticket' : `${count} tickets`;
}

export type PreviewErrorOutcome = 'expired' | 'cancelled' | 'error';

export function classifyPreviewError(error: unknown): PreviewErrorOutcome {
  if (!(error instanceof MovieApiError)) return 'error';
  if (error.kind === 'seat_not_held' || error.kind === 'seat_taken') return 'expired';
  if (error.kind === 'showtime_cancelled') return 'cancelled';
  return 'error';
}

export type PayErrorOutcome =
  | { kind: 'price_changed'; pricing: CheckoutPricing; message: string }
  | { kind: 'refresh_price'; message: string }
  | { kind: 'expired'; message: string }
  | { kind: 'cancelled'; message: string }
  | { kind: 'payment_in_progress'; message: string }
  | { kind: 'error'; message: string };

export function classifyPayError(error: unknown): PayErrorOutcome {
  const message = checkoutFailureMessage(error);
  if (!(error instanceof MovieApiError)) return { kind: 'error', message };

  switch (error.kind) {
    case 'price_changed':
      return error.pricing
        ? { kind: 'price_changed', pricing: error.pricing, message }
        : { kind: 'refresh_price', message };
    case 'seat_not_held':
    case 'seat_taken':
      return { kind: 'expired', message };
    case 'showtime_cancelled':
      return { kind: 'cancelled', message };
    case 'payment_in_progress':
      return { kind: 'payment_in_progress', message };
    default:
      return { kind: 'error', message };
  }
}

export function applyUpdatedPricing(
  preview: CheckoutPreviewResponse,
  pricing: CheckoutPricing
): CheckoutPreviewResponse {
  return {
    ...preview,
    seatTotalCents: pricing.seatTotalCents,
    seatTotalFormatted: pricing.seatTotalFormatted,
    feeCents: pricing.feeCents,
    feeFormatted: pricing.feeFormatted,
    totalCents: pricing.totalCents,
    totalFormatted: pricing.totalFormatted,
  };
}

export type CancelErrorOutcome = 'in_progress' | 'gone' | 'retry';

export function classifyCancelError(error: unknown): CancelErrorOutcome {
  if (!(error instanceof MovieApiError)) return 'retry';
  if (error.kind === 'payment_in_progress') return 'in_progress';
  if (error.kind === 'not_found') return 'gone';
  return 'retry';
}
