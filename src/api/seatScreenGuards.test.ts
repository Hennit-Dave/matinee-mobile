import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHoldCompletionBus, createShowtimeOpenGuard, shouldShowExpirySheet } from './seatScreenGuards';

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
