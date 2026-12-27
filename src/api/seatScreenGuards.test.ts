import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHoldController } from './holdMachine';
import {
  createHoldCompletionBus,
  createShowtimeOpenGuard,
  onCheckoutHoldReleased,
  onPaymentSheetSuccess,
  openTicketAfterBooking,
  shouldShowExpirySheet,
  shouldShowSeatCountdown,
  shouldShowSeatToast,
} from './seatScreenGuards';

const SHOWTIME = '3f2c1b7e-6a1d-4c8e-9a52-0b1d2e3f4a5b';
const SEAT_A = 'aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const SEAT_B = 'aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function holdHarness() {
  let mono = 1_000;
  let wall = 1_763_328_000_000;
  const released: string[][] = [];
  const controller = createHoldController({
    acquire: async (seatIds) => ({
      showtimeId: SHOWTIME,
      seatIds: [...seatIds],
      expiresAt: '2026-12-01T20:10:00.000Z',
      expiresInMs: 600_000,
    }),
    release: async (seatIds) => {
      released.push([...seatIds]);
      return { released: [...seatIds] };
    },
    now: () => ({ mono, wall }),
    schedule: () => () => {},
  });
  return { controller, released };
}

test('only a focused seat screen may show the expiry sheet', () => {
  assert.equal(shouldShowExpirySheet({ phase: 'expired', focused: true }), true);
  assert.equal(shouldShowExpirySheet({ phase: 'expired', focused: false }), false);
  assert.equal(shouldShowExpirySheet({ phase: 'held', focused: true }), false);
  assert.equal(shouldShowExpirySheet({ phase: 'idle', focused: true }), false);
  assert.equal(shouldShowExpirySheet({ phase: 'acquiring', focused: true }), false);
});

test('showtime open guard blocks double taps until reset on refocus', () => {
  const guard = createShowtimeOpenGuard();
  assert.equal(guard.tryOpen(), true);
  assert.equal(guard.tryOpen(), false, 'second tap while navigating must be ignored');
  guard.reset();
  assert.equal(guard.tryOpen(), true, 'opening works again after returning to Showtimes');
});

test('hold completion bus completes only the paid showing and respects unsubscribe', () => {
  const bus = createHoldCompletionBus();
  let duneCompleted = 0;
  let revengeCompleted = 0;
  let staleCompleted = 0;

  const stopDune = bus.register('showtime-dune', () => {
    duneCompleted += 1;
  });
  const stopStale = bus.register('showtime-dune', () => {
    staleCompleted += 1;
  });
  bus.register('showtime-revenge', () => {
    revengeCompleted += 1;
  });

  stopStale();
  bus.notify('showtime-dune');

  assert.equal(duneCompleted, 1);
  assert.equal(staleCompleted, 0, 'unsubscribed listener must not be called');
  assert.equal(revengeCompleted, 0, 'other film must not be affected');

  stopDune();
  bus.notify('showtime-dune');
  assert.equal(duneCompleted, 1);
});

test('paid with slow confirmation: tapping Go to Tickets before webhook confirms sends NO DELETE /holds', async () => {
  const bus = createHoldCompletionBus();
  const h = holdHarness();
  const unregister = bus.register(SHOWTIME, () => h.controller.complete());

  h.controller.acquire([SEAT_A, SEAT_B]);
  await flush();
  assert.equal(h.controller.getState().phase, 'held');

  // Stripe reported success; confirmation is still 'checking' (slow webhook).
  onPaymentSheetSuccess(SHOWTIME, bus);

  // User taps "Go to Tickets" -> dismissAll() unmounts the seat screen -> detach() runs.
  unregister();
  h.controller.detach();

  assert.deepEqual(
    h.released,
    [],
    'Go to Tickets while confirmation is slow must NOT send DELETE /holds for paid seats'
  );
});

test('openTicketAfterBooking dismisses seat and checkout screens and pushes ticket over tabs', () => {
  const calls: string[] = [];
  let pushed: unknown = null;
  openTicketAfterBooking(
    {
      canDismiss: () => {
        calls.push('canDismiss');
        return true;
      },
      dismissAll: () => {
        calls.push('dismissAll');
      },
      push: (href) => {
        calls.push('push');
        pushed = href;
      },
    },
    'ref-123'
  );

  assert.deepEqual(calls, ['canDismiss', 'dismissAll', 'push']);
  assert.deepEqual(pushed, { pathname: '/ticket/[reference]', params: { reference: 'ref-123' } });
});

test('if payment fails or is refunded after Stripe success, going back to seats allows re-acquiring normally', async () => {
  const bus = createHoldCompletionBus();
  const h = holdHarness();
  bus.register(SHOWTIME, () => h.controller.complete());

  h.controller.acquire([SEAT_A, SEAT_B]);
  await flush();
  assert.equal(h.controller.getState().phase, 'held');

  // Stripe reported success, so hold completed locally without releasing.
  bus.notify(SHOWTIME);
  assert.equal(h.controller.getState().phase, 'idle');
  assert.deepEqual(h.released, []);

  // Payment then failed/refunded -> user taps Back to seats -> picks/continues again.
  h.controller.acquire([SEAT_A, SEAT_B]);
  await flush();
  assert.equal(h.controller.getState().phase, 'held', 'user can hold seats again normally');
});

test('seat countdown and seat toasts hide while Checkout covers the seat screen', () => {
  assert.equal(shouldShowSeatCountdown({ phase: 'held', focused: true, hasClock: true }), true);
  assert.equal(shouldShowSeatCountdown({ phase: 'held', focused: false, hasClock: true }), false);
  assert.equal(shouldShowSeatCountdown({ phase: 'expired', focused: true, hasClock: false }), true);
  assert.equal(shouldShowSeatCountdown({ phase: 'expired', focused: false, hasClock: false }), false);
  assert.equal(shouldShowSeatCountdown({ phase: 'held', focused: true, hasClock: false }), false);
  assert.equal(shouldShowSeatToast(true), true);
  assert.equal(shouldShowSeatToast(false), false);
});

test('onCheckoutHoldReleased clears the underlying seat hold without sending DELETE /holds or showing the expiry sheet', async () => {
  const bus = createHoldCompletionBus();
  const h = holdHarness();
  bus.register(SHOWTIME, () => h.controller.complete());

  h.controller.acquire([SEAT_A, SEAT_B]);
  await flush();
  assert.equal(h.controller.getState().phase, 'held');

  onCheckoutHoldReleased(SHOWTIME, bus);
  assert.equal(h.controller.getState().phase, 'idle');
  assert.equal(shouldShowExpirySheet({ phase: h.controller.getState().phase, focused: true }), false);
  assert.deepEqual(h.released, []);
});
