import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireCheckout,
  cancelFailureMessage,
  cancelOrder,
  checkoutFailureMessage,
  fetchCheckoutPreview,
  idempotencyKeyFor,
  isCancelOrderResponse,
  isCheckoutPreviewResponse,
  isCheckoutResponse,
  previewFailureMessage,
  type CheckoutPreviewResponse,
  type CheckoutResponse,
} from './checkout';
import { fetchApiJson, MovieApiError } from './movies';

const VALID: CheckoutResponse = {
  reference: '33333333-3333-4333-8333-333333333333',
  showtimeId: '11111111-1111-4111-8111-111111111111',
  seatIds: ['aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaa1'],
  seatTotalCents: 1850,
  seatTotalFormatted: '£18.50',
  feeCents: 150,
  feeFormatted: '£1.50',
  totalCents: 2000,
  totalFormatted: '£20.00',
  currency: 'gbp',
  clientSecret: 'pi_secret',
  status: 'requires_payment',
};

const VALID_PREVIEW: CheckoutPreviewResponse = {
  showtimeId: '11111111-1111-4111-8111-111111111111',
  seats: [
    { seatId: 'aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaa1', row: 'D', number: 8 },
    { seatId: 'aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaa2', row: 'D', number: 9 },
  ],
  seatTotalCents: 2400,
  seatTotalFormatted: '£24.00',
  feeCents: 150,
  feeFormatted: '£1.50',
  totalCents: 2550,
  totalFormatted: '£25.50',
  currency: 'gbp',
  expiresInMs: 540_000,
};

test('a well-formed checkout response passes the guard; a clientSecret of null is allowed', () => {
  assert.equal(isCheckoutResponse(VALID), true);
  assert.equal(isCheckoutResponse({ ...VALID, clientSecret: null }), true);
});

test('a malformed checkout response is refused (money must be whole pence, seats non-empty)', () => {
  assert.equal(isCheckoutResponse({ ...VALID, totalCents: 19.99 }), false);
  assert.equal(isCheckoutResponse({ ...VALID, seatIds: [] }), false);
  assert.equal(isCheckoutResponse({ ...VALID, reference: 42 }), false);
  assert.equal(isCheckoutResponse(null), false);
  assert.equal(isCheckoutResponse({ ...VALID, totalFormatted: 2000 }), false);
});

test('a preview response requires formatted subtotal, fee, total, non-empty seats and valid expiresInMs', () => {
  assert.equal(isCheckoutPreviewResponse(VALID_PREVIEW), true);
  assert.equal(isCheckoutPreviewResponse({ ...VALID_PREVIEW, seatTotalFormatted: undefined }), false);
  assert.equal(isCheckoutPreviewResponse({ ...VALID_PREVIEW, feeFormatted: undefined }), false);
  assert.equal(isCheckoutPreviewResponse({ ...VALID_PREVIEW, totalFormatted: undefined }), false);
  assert.equal(isCheckoutPreviewResponse({ ...VALID_PREVIEW, seats: [] }), false);
  assert.equal(isCheckoutPreviewResponse({ ...VALID_PREVIEW, expiresInMs: -1 }), false);
  assert.equal(isCheckoutPreviewResponse({ ...VALID_PREVIEW, expiresInMs: 12.5 }), false);
  assert.equal(isCheckoutPreviewResponse({ ...VALID_PREVIEW, feeCents: 1.5 }), false);
});

test('cancel order response guard accepts only canceled, failed, or refunded', () => {
  assert.equal(
    isCancelOrderResponse({
      reference: VALID.reference,
      status: 'canceled',
      released: [VALID.seatIds[0]],
    }),
    true
  );
  assert.equal(isCancelOrderResponse({ reference: VALID.reference, status: 'failed', released: [] }), true);
  assert.equal(isCancelOrderResponse({ reference: VALID.reference, status: 'refunded', released: [] }), true);
  assert.equal(isCancelOrderResponse({ reference: VALID.reference, status: 'succeeded', released: [] }), false);
  assert.equal(isCancelOrderResponse({ reference: VALID.reference, status: 'canceled', released: 'bad' }), false);
});

test('fetchCheckoutPreview, acquireCheckout (with expectedTotalCents) and cancelOrder send the expected requests', async () => {
  const calls: { url: string; method?: string; headers?: Record<string, string>; body?: string }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method,
      headers: init?.headers as Record<string, string> | undefined,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    const url = String(input);
    const payload = url.endsWith('/checkout/preview')
      ? VALID_PREVIEW
      : url.endsWith('/cancel')
        ? { reference: VALID.reference, status: 'canceled', released: VALID.seatIds }
        : VALID;
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    await fetchCheckoutPreview(VALID.showtimeId, VALID.seatIds, 'client-1', undefined, 'http://local.test');
    await acquireCheckout(VALID.showtimeId, VALID.seatIds, 'idem-1', 'client-1', undefined, 'http://local.test', 2550);
    await acquireCheckout(VALID.showtimeId, VALID.seatIds, 'idem-2', 'client-1', undefined, 'http://local.test');
    await cancelOrder(VALID.reference, 'client-1', undefined, 'http://local.test');
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(calls[0]?.url, `http://local.test/showtimes/${VALID.showtimeId}/checkout/preview`);
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.headers?.['X-Client-Id'], 'client-1');
  assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), { seatIds: VALID.seatIds });

  assert.equal(calls[1]?.url, `http://local.test/showtimes/${VALID.showtimeId}/checkout`);
  assert.deepEqual(JSON.parse(calls[1]?.body ?? '{}'), { seatIds: VALID.seatIds, expectedTotalCents: 2550 });

  assert.deepEqual(JSON.parse(calls[2]?.body ?? '{}'), { seatIds: VALID.seatIds });

  assert.equal(calls[3]?.url, `http://local.test/orders/${VALID.reference}/cancel`);
  assert.equal(calls[3]?.method, 'POST');
  assert.equal(calls[3]?.headers?.['X-Client-Id'], 'client-1');
});

test('fetchApiJson parses fresh pricing from 409 price_changed and drops malformed pricing', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        error: {
          code: 'price_changed',
          message: 'The ticket price changed.',
          requestId: 'req-1',
          pricing: {
            seatTotalCents: 2600,
            seatTotalFormatted: '£26.00',
            feeCents: 150,
            feeFormatted: '£1.50',
            totalCents: 2750,
            totalFormatted: '£27.50',
          },
        },
      }),
      { status: 409, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;

  try {
    await assert.rejects(
      fetchApiJson('http://local.test/showtimes/1/checkout', isCheckoutResponse),
      (err: unknown) => {
        assert.ok(err instanceof MovieApiError);
        assert.equal(err.kind, 'price_changed');
        assert.deepEqual(err.pricing, {
          seatTotalCents: 2600,
          seatTotalFormatted: '£26.00',
          feeCents: 150,
          feeFormatted: '£1.50',
          totalCents: 2750,
          totalFormatted: '£27.50',
        });
        return true;
      }
    );

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'price_changed',
            message: 'The ticket price changed.',
            requestId: 'req-2',
            pricing: { totalCents: 27.5 },
          },
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    await assert.rejects(
      fetchApiJson('http://local.test/showtimes/1/checkout', isCheckoutResponse),
      (err: unknown) => {
        assert.ok(err instanceof MovieApiError);
        assert.equal(err.pricing, undefined);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the idempotency key is deterministic on (showtime, seats): a retry reuses it, a different seat does not', () => {
  const showtime = '11111111-1111-4111-8111-111111111111';
  const a1 = 'aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const a2 = 'aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  assert.equal(idempotencyKeyFor(showtime, [a1, a2]), idempotencyKeyFor(showtime, [a2, a1]), 'order-insensitive');
  assert.notEqual(idempotencyKeyFor(showtime, [a1]), idempotencyKeyFor(showtime, [a2]));
  assert.notEqual(idempotencyKeyFor('99999999-9999-4999-8999-999999999999', [a1]), idempotencyKeyFor(showtime, [a1]));
});

test('checkout, preview, and cancel failures map to clear lines and never a raw 5xx', () => {
  const err = (kind: MovieApiError['kind']) => new MovieApiError('x', { status: 0, kind });
  assert.equal(checkoutFailureMessage(err('seat_not_held')), 'Those seats are no longer available. Go back and pick different ones.');
  assert.equal(checkoutFailureMessage(err('seat_taken')), 'Those seats are no longer available. Go back and pick different ones.');
  assert.equal(checkoutFailureMessage(err('rate_limited')), 'Slow down a moment, then try again.');
  assert.equal(checkoutFailureMessage(err('payment_unavailable')), 'Payment is temporarily unavailable. Try again shortly.');
  assert.equal(checkoutFailureMessage(err('network_error')), 'Could not reach the Matinee server. Check your connection and try again.');
  assert.equal(checkoutFailureMessage(err('price_changed')), 'The ticket price changed. Review the updated total and tap Pay again.');
  assert.equal(checkoutFailureMessage(err('payment_in_progress')), 'This payment is already going through. Checking your booking now.');
  assert.equal(checkoutFailureMessage(err('showtime_cancelled')), 'This showing has been cancelled.');
  assert.equal(checkoutFailureMessage(new Error('boom')), 'Could not start the payment. Check your connection and try again.');

  assert.equal(previewFailureMessage(err('network_error')), 'Could not reach the Matinee server. Check your connection and try again.');
  assert.equal(previewFailureMessage(err('holds_unavailable')), 'Seats are temporarily unavailable. Try again in a moment.');
  assert.equal(cancelFailureMessage(err('payment_unavailable')), 'Could not cancel the payment right now. Try again in a moment.');
  assert.equal(cancelFailureMessage(err('network_error')), 'Could not reach the Matinee server to cancel this payment. Check your connection and try again.');
});
