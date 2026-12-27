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

export type CheckoutScreenPhase = 'loading' | 'preview_error' | 'summary' | 'expired' | 'cancelled' | 'confirming';

export type CheckoutBackAction = 'ignore' | 'cancel_then_back' | 'back' | 'leave_after_expiry' | 'go_home' | 'go_tickets';

/**
 * Shared decision for the Checkout header back arrow and Android's hardware back button:
 * - While Pay or a cancel is running: ignore both so no request races navigation.
 * - On the summary with an open order: cancel first (exact same flow as Change seats).
 * - On the summary with no open order: go back with the hold still running.
 * - While confirming (or unconfirmed after payment succeeded): go to Tickets instead of back to seats.
 * - On ended-hold and cancelled-showing screens: match the button on that screen.
 */
export function resolveCheckoutBackAction(state: {
  phase: CheckoutScreenPhase;
  hasOpenOrder: boolean;
  paying: boolean;
  cancelling: boolean;
  confirmationPhase?: 'idle' | 'checking' | 'succeeded' | 'refunded' | 'failed' | 'unconfirmed';
  refundDestination?: 'seats' | 'home';
}): CheckoutBackAction {
  if (state.paying || state.cancelling) return 'ignore';
  switch (state.phase) {
    case 'expired':
      return 'leave_after_expiry';
    case 'cancelled':
      return 'go_home';
    case 'confirming':
      if (state.confirmationPhase === 'failed') return 'back';
      if (state.confirmationPhase === 'refunded') return state.refundDestination === 'seats' ? 'back' : 'go_home';
      return 'go_tickets';
    case 'summary':
      return state.hasOpenOrder ? 'cancel_then_back' : 'back';
    default:
      return 'back';
  }
}

export function formatCinemaScreenLine(cinema?: string | null, screen?: string | null): string | null {
  const c = cinema?.trim();
  const s = screen?.trim();
  if (c && s) return `${c} · ${s}`;
  return c || s || null;
}

export function safePosterUrl(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) return trimmed;
  return null;
}
