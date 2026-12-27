import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CheckoutPreviewResponse } from './checkout';
import {
  applyUpdatedPricing,
  classifyCancelError,
  classifyPayError,
  classifyPreviewError,
  formatCinemaScreenLine,
  formatPreviewSeats,
  resolveCheckoutBackAction,
  safePosterUrl,
  ticketsLineLabel,
} from './checkoutSummary';
import { MovieApiError } from './movies';

const PREVIEW: CheckoutPreviewResponse = {
  showtimeId: '11111111-1111-4111-8111-111111111111',
  seats: [
    { seatId: 's2', row: 'D', number: 9 },
    { seatId: 's1', row: 'D', number: 8 },
  ],
  seatTotalCents: 2400,
  seatTotalFormatted: '£24.00',
  feeCents: 150,
  feeFormatted: '£1.50',
  totalCents: 2550,
  totalFormatted: '£25.50',
  currency: 'gbp',
  expiresInMs: 480_000,
};

test('formatPreviewSeats sorts by row then number and joins with commas', () => {
  assert.equal(formatPreviewSeats(PREVIEW.seats), 'D8, D9');
  assert.equal(
    formatPreviewSeats([
      { seatId: '3', row: 'B', number: 2 },
      { seatId: '1', row: 'A', number: 10 },
      { seatId: '2', row: 'A', number: 2 },
    ]),
    'A2, A10, B2'
  );
  assert.equal(formatPreviewSeats([]), '');
});

test('ticketsLineLabel pluralizes cleanly', () => {
  assert.equal(ticketsLineLabel(1), '1 ticket');
  assert.equal(ticketsLineLabel(2), '2 tickets');
});

test('classifyPreviewError routes expired holds and cancelled showings away from generic error', () => {
  const err = (kind: MovieApiError['kind']) => new MovieApiError('msg', { status: 0, kind });
  assert.equal(classifyPreviewError(err('seat_not_held')), 'expired');
  assert.equal(classifyPreviewError(err('seat_taken')), 'expired');
  assert.equal(classifyPreviewError(err('showtime_cancelled')), 'cancelled');
  assert.equal(classifyPreviewError(err('network_error')), 'error');
  assert.equal(classifyPreviewError(err('holds_unavailable')), 'error');
  assert.equal(classifyPreviewError(new Error('boom')), 'error');
});

test('classifyPayError separates price_changed (with fresh pricing), expired, cancelled, payment_in_progress, and error', () => {
  const freshPricing = {
    seatTotalCents: 2600,
    seatTotalFormatted: '£26.00',
    feeCents: 150,
    feeFormatted: '£1.50',
    totalCents: 2750,
    totalFormatted: '£27.50',
  };

  const priceErr = new MovieApiError('changed', { status: 409, kind: 'price_changed', pricing: freshPricing });
  const priceOutcome = classifyPayError(priceErr);
  assert.equal(priceOutcome.kind, 'price_changed');
  if (priceOutcome.kind === 'price_changed') {
    assert.deepEqual(priceOutcome.pricing, freshPricing);
  }

  const priceWithoutPayload = new MovieApiError('changed', { status: 409, kind: 'price_changed' });
  assert.equal(classifyPayError(priceWithoutPayload).kind, 'refresh_price');

  assert.equal(classifyPayError(new MovieApiError('gone', { status: 409, kind: 'seat_not_held' })).kind, 'expired');
  assert.equal(classifyPayError(new MovieApiError('cancelled', { status: 410, kind: 'showtime_cancelled' })).kind, 'cancelled');
  assert.equal(
    classifyPayError(new MovieApiError('busy', { status: 409, kind: 'payment_in_progress' })).kind,
    'payment_in_progress'
  );
  assert.equal(classifyPayError(new MovieApiError('net', { status: 0, kind: 'network_error' })).kind, 'error');
});

test('applyUpdatedPricing updates every money field without disturbing seats or hold timer', () => {
  const updated = applyUpdatedPricing(PREVIEW, {
    seatTotalCents: 2600,
    seatTotalFormatted: '£26.00',
    feeCents: 150,
    feeFormatted: '£1.50',
    totalCents: 2750,
    totalFormatted: '£27.50',
  });
  assert.deepEqual(updated.seats, PREVIEW.seats);
  assert.equal(updated.expiresInMs, PREVIEW.expiresInMs);
  assert.equal(updated.seatTotalFormatted, '£26.00');
  assert.equal(updated.feeFormatted, '£1.50');
  assert.equal(updated.totalFormatted, '£27.50');
  assert.equal(updated.totalCents, 2750);
});

test('classifyCancelError sends payment_in_progress to confirmation and keeps retryable errors on summary', () => {
  assert.equal(classifyCancelError(new MovieApiError('in prog', { status: 409, kind: 'payment_in_progress' })), 'in_progress');
  assert.equal(classifyCancelError(new MovieApiError('missing', { status: 404, kind: 'not_found' })), 'gone');
  assert.equal(classifyCancelError(new MovieApiError('down', { status: 503, kind: 'payment_unavailable' })), 'retry');
  assert.equal(classifyCancelError(new MovieApiError('net', { status: 0, kind: 'network_error' })), 'retry');
});

test('resolveCheckoutBackAction matches Change seats when an order is open and ignores back while busy', () => {
  assert.equal(
    resolveCheckoutBackAction({ phase: 'summary', hasOpenOrder: true, paying: false, cancelling: false }),
    'cancel_then_back'
  );
  assert.equal(
    resolveCheckoutBackAction({ phase: 'summary', hasOpenOrder: false, paying: false, cancelling: false }),
    'back'
  );
  assert.equal(
    resolveCheckoutBackAction({ phase: 'summary', hasOpenOrder: true, paying: true, cancelling: false }),
    'ignore'
  );
  assert.equal(
    resolveCheckoutBackAction({ phase: 'summary', hasOpenOrder: false, paying: true, cancelling: false }),
    'ignore'
  );
  assert.equal(
    resolveCheckoutBackAction({ phase: 'summary', hasOpenOrder: true, paying: false, cancelling: true }),
    'ignore'
  );
  assert.equal(
    resolveCheckoutBackAction({ phase: 'expired', hasOpenOrder: false, paying: false, cancelling: false }),
    'leave_after_expiry'
  );
  assert.equal(
    resolveCheckoutBackAction({ phase: 'cancelled', hasOpenOrder: false, paying: false, cancelling: false }),
    'go_home'
  );
  assert.equal(
    resolveCheckoutBackAction({ phase: 'loading', hasOpenOrder: false, paying: false, cancelling: false }),
    'back'
  );
  assert.equal(
    resolveCheckoutBackAction({ phase: 'preview_error', hasOpenOrder: false, paying: false, cancelling: false }),
    'back'
  );
  assert.equal(
    resolveCheckoutBackAction({
      phase: 'confirming',
      confirmationPhase: 'checking',
      hasOpenOrder: true,
      paying: false,
      cancelling: false,
    }),
    'go_tickets'
  );
  assert.equal(
    resolveCheckoutBackAction({
      phase: 'confirming',
      confirmationPhase: 'succeeded',
      hasOpenOrder: true,
      paying: false,
      cancelling: false,
    }),
    'go_tickets'
  );
  assert.equal(
    resolveCheckoutBackAction({
      phase: 'confirming',
      confirmationPhase: 'unconfirmed',
      hasOpenOrder: true,
      paying: false,
      cancelling: false,
    }),
    'go_tickets'
  );
  assert.equal(
    resolveCheckoutBackAction({
      phase: 'confirming',
      confirmationPhase: 'failed',
      hasOpenOrder: true,
      paying: false,
      cancelling: false,
    }),
    'back'
  );
  assert.equal(
    resolveCheckoutBackAction({
      phase: 'confirming',
      confirmationPhase: 'refunded',
      refundDestination: 'home',
      hasOpenOrder: true,
      paying: false,
      cancelling: false,
    }),
    'go_home'
  );
  assert.equal(
    resolveCheckoutBackAction({
      phase: 'confirming',
      confirmationPhase: 'refunded',
      refundDestination: 'seats',
      hasOpenOrder: true,
      paying: false,
      cancelling: false,
    }),
    'back'
  );
});

test('formatCinemaScreenLine joins cinema and screen cleanly and skips blanks', () => {
  assert.equal(formatCinemaScreenLine('BFI Southbank', 'IMAX'), 'BFI Southbank · IMAX');
  assert.equal(formatCinemaScreenLine('BFI Southbank', '  '), 'BFI Southbank');
  assert.equal(formatCinemaScreenLine(undefined, 'Screen 1'), 'Screen 1');
  assert.equal(formatCinemaScreenLine('', ''), null);
});

test('safePosterUrl accepts only http(s) poster URLs', () => {
  assert.equal(safePosterUrl('https://image.tmdb.org/t/p/w500/abc.jpg'), 'https://image.tmdb.org/t/p/w500/abc.jpg');
  assert.equal(safePosterUrl('http://localhost:3001/poster.jpg'), 'http://localhost:3001/poster.jpg');
  assert.equal(safePosterUrl(''), null);
  assert.equal(safePosterUrl('   '), null);
  assert.equal(safePosterUrl('file:///etc/passwd'), null);
});
