import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createTicketCache,
  fetchWithTimeout,
  formatSavedAt,
  hasSafeQrQuietZone,
  mergeMissingSavedTickets,
  mergeTicketTitle,
  QR_CARD_PADDING,
  QR_QUIET_ZONE,
  QR_SIZE,
  refreshBannerMessage,
  RequestTimeoutError,
  TICKET_CACHE_GRACE_MS,
  TICKET_FETCH_TIMEOUT_MS,
  ticketStepsFor,
  type TicketCacheStorage,
} from './ticketCache';
import { MovieApiError } from './movies';
import { fetchTickets, type TicketItem } from './tickets';

const NOW = Date.parse('2026-12-27T14:05:00.000Z');
const FUTURE = '2027-01-02T20:00:00.000Z';
const PAST = '2026-12-20T20:00:00.000Z';

function memoryStorage(options: { failWriteKeys?: Set<string>; failRead?: boolean } = {}): TicketCacheStorage & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>();
  return {
    data,
    async read(key) {
      if (options.failRead) throw new Error('keystore read failed');
      return data.get(key) ?? null;
    },
    async write(key, value) {
      if (options.failWriteKeys?.has(key)) throw new Error('keystore write failed');
      data.set(key, value);
    },
    async remove(key) {
      data.delete(key);
    },
  };
}

const makeTicket = (overrides: Partial<TicketItem> = {}): TicketItem => ({
  reference: '3f2c1b7e-6a1d-4c8e-9a52-0b1d2e3f4a5b',
  status: 'succeeded',
  movieId: 42,
  movieTitle: 'The Lantern Road',
  cinemaName: 'BFI Southbank',
  screenName: 'IMAX',
  format: 'IMAX',
  startsAt: FUTURE,
  time: '20:00',
  seats: [
    { row: 'G', number: 11 },
    { row: 'G', number: 12 },
  ],
  totalFormatted: '£25.50',
  ...overrides,
});

test('saveTicket persists an upcoming succeeded ticket and readSavedTicket returns it offline', async () => {
  const storage = memoryStorage();
  const cache = createTicketCache(storage);
  const ticket = makeTicket();

  const saved = await cache.saveTicket(ticket, NOW);
  assert.equal(saved, true);

  // Fresh cache instance simulates force-closing and reopening the app offline.
  const reopened = createTicketCache(storage);
  const loaded = await reopened.readSavedTicket(ticket.reference, NOW + 60_000);
  assert.ok(loaded);
  assert.deepEqual(loaded.ticket, ticket);
  assert.equal(loaded.savedAt, NOW);

  const list = await reopened.readAllSavedTickets(NOW + 60_000);
  assert.equal(list.length, 1);
  assert.equal(list[0]?.ticket.reference, ticket.reference);
});

test('syncTickets removes refunded, cancelled (missing), and past tickets', async () => {
  const storage = memoryStorage();
  const cache = createTicketCache(storage);

  const keep = makeTicket({ reference: '11111111-1111-4111-8111-111111111111', startsAt: '2027-01-03T20:00:00.000Z' });
  const soon = makeTicket({ reference: '22222222-2222-4222-8222-222222222222', startsAt: '2027-01-02T20:00:00.000Z' });
  const refunded = makeTicket({ reference: '33333333-3333-4333-8333-333333333333', startsAt: FUTURE });
  const cancelled = makeTicket({ reference: '44444444-4444-4444-8444-444444444444', startsAt: FUTURE });
  const past = makeTicket({ reference: '55555555-5555-4555-8555-555555555555', startsAt: PAST });

  await cache.saveTicket(keep, NOW);
  await cache.saveTicket(soon, NOW);
  await cache.saveTicket(refunded, NOW);
  await cache.saveTicket(cancelled, NOW);
  await cache.saveTicket(past, NOW);

  // Server now reports keep & soon as succeeded upcoming, refunded as refunded, past as past, and cancelled gone.
  const savedRefs = await cache.syncTickets(
    [keep, soon, { ...refunded, status: 'refunded' }, past],
    NOW
  );

  assert.equal(savedRefs.has(keep.reference), true);
  assert.equal(savedRefs.has(soon.reference), true);
  assert.equal(savedRefs.has(refunded.reference), false);
  assert.equal(savedRefs.has(cancelled.reference), false);
  assert.equal(savedRefs.has(past.reference), false);

  const offline = await cache.readAllSavedTickets(NOW);
  assert.deepEqual(
    offline.map((entry) => entry.ticket.reference),
    [soon.reference, keep.reference],
    'only upcoming succeeded tickets remain, sorted soonest first'
  );
  assert.equal(await cache.readSavedTicket(refunded.reference, NOW), null);
  assert.equal(await cache.readSavedTicket(cancelled.reference, NOW), null);
  assert.equal(await cache.readSavedTicket(past.reference, NOW), null);
});

test('if saving fails, saveTicket returns false and syncTickets does not claim that ticket is saved', async () => {
  const failingRef = '99999999-9999-4999-8999-999999999999';
  const okRef = '88888888-8888-4888-8888-888888888888';
  const storage = memoryStorage({ failWriteKeys: new Set([`matinee.ticket.${failingRef}`]) });
  const cache = createTicketCache(storage);

  const failing = makeTicket({ reference: failingRef });
  const ok = makeTicket({ reference: okRef });

  assert.equal(await cache.saveTicket(failing, NOW), false);
  const savedRefs = await cache.syncTickets([failing, ok], NOW);
  assert.equal(savedRefs.has(failingRef), false);
  assert.equal(savedRefs.has(okRef), true);
  assert.equal(await cache.readSavedTicket(failingRef, NOW), null);
});

test('ticket stays saved and readable offline until 6 hours after start (1 min before, 5 min after, 7 hr after)', async () => {
  const storage = memoryStorage();
  const cache = createTicketCache(storage);
  const startIso = '2026-12-27T15:00:00.000Z';
  const startMs = Date.parse(startIso);
  const ticket = makeTicket({ startsAt: startIso });

  assert.equal(TICKET_CACHE_GRACE_MS, 6 * 60 * 60 * 1000);
  await cache.saveTicket(ticket, startMs - 60 * 60_000);

  // 1 minute before start: kept & readable offline.
  assert.ok(await cache.readSavedTicket(ticket.reference, startMs - 60_000));
  assert.equal((await cache.readAllSavedTickets(startMs - 60_000)).length, 1);

  // 5 minutes after start (late arrival): still kept & readable offline.
  assert.ok(await cache.readSavedTicket(ticket.reference, startMs + 5 * 60_000));
  assert.equal((await cache.readAllSavedTickets(startMs + 5 * 60_000)).length, 1);

  // 7 hours after start: pruned and no longer returned.
  assert.equal(await cache.readSavedTicket(ticket.reference, startMs + 7 * 60 * 60_000), null);
  assert.equal((await cache.readAllSavedTickets(startMs + 7 * 60 * 60_000)).length, 0);
});

test('fetchWithTimeout throws RequestTimeoutError even when Expo-style fetch rejects with a plain Error', async () => {
  assert.equal(TICKET_FETCH_TIMEOUT_MS, 10_000);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        // Mirrors Expo fetch on Android: FetchError whose name is "Error", not "AbortError".
        reject(new Error('The operation was aborted.'));
      });
    })) as typeof fetch;

  try {
    let caught: unknown;
    try {
      await fetchWithTimeout(
        (signal) => fetchTickets('58d44dcd-fd56-4cb7-9169-f231725c432c', signal, 'http://local.test'),
        25
      );
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof RequestTimeoutError, 'must throw RequestTimeoutError instead of MovieApiError(network_error)');
    const savedAt = Date.parse('2026-12-27T14:05:00.000Z');
    assert.match(refreshBannerMessage(caught, savedAt, savedAt + 60_000), /^Couldn’t refresh · Last updated /);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('syncTickets keeps the older saved copy and index entry when rewriting a ticket fails', async () => {
  const keepRef = '11111111-1111-4111-8111-111111111111';
  const dropRef = '22222222-2222-4222-8222-222222222222';
  const failWriteKeys = new Set<string>();
  const storage = memoryStorage({ failWriteKeys });
  const cache = createTicketCache(storage);

  const oldTicket = makeTicket({ reference: keepRef, movieTitle: 'Original Title' });
  const goneTicket = makeTicket({ reference: dropRef, movieTitle: 'Gone Film' });
  await cache.saveTicket(oldTicket, NOW);
  await cache.saveTicket(goneTicket, NOW);

  // Now rewriting keepRef fails during syncTickets, while dropRef is no longer returned by the server.
  failWriteKeys.add(`matinee.ticket.${keepRef}`);
  const savedRefs = await cache.syncTickets(
    [makeTicket({ reference: keepRef, movieTitle: 'Updated Title' })],
    NOW + 60_000
  );

  assert.equal(savedRefs.has(keepRef), true, 'older valid copy remains saved and indexed');
  assert.equal(savedRefs.has(dropRef), false, 'ticket missing from server is still removed');

  const kept = await cache.readSavedTicket(keepRef, NOW + 60_000);
  assert.ok(kept, 'older saved copy must NOT be deleted when rewrite fails');
  assert.equal(kept.ticket.movieTitle, 'Original Title');
  assert.equal(kept.savedAt, NOW, 'keeps original savedAt timestamp');

  const all = await cache.readAllSavedTickets(NOW + 60_000);
  assert.deepEqual(
    all.map((entry) => entry.ticket.reference),
    [keepRef]
  );
});

test('refreshBannerMessage says You are offline only for network_error, otherwise Couldn not refresh', () => {
  const savedAt = Date.parse('2026-12-27T14:05:00.000Z');
  const now = Date.parse('2026-12-27T14:15:00.000Z');

  assert.match(
    refreshBannerMessage(new MovieApiError('offline', { status: 0, kind: 'network_error' }), savedAt, now),
    /^You’re offline · Last updated /
  );
  assert.match(
    refreshBannerMessage(new MovieApiError('boom', { status: 500, kind: 'internal_error' }), savedAt, now),
    /^Couldn’t refresh · Last updated /
  );
  const timeoutErr = new Error('The operation was aborted.');
  timeoutErr.name = 'AbortError';
  assert.match(refreshBannerMessage(timeoutErr, savedAt, now), /^Couldn’t refresh · Last updated /);
  assert.match(refreshBannerMessage(new Error('unexpected'), savedAt, now), /^Couldn’t refresh · Last updated /);
});

test('saveTicket and syncTickets never overwrite a saved film title with an empty one', async () => {
  const storage = memoryStorage();
  const cache = createTicketCache(storage);
  const original = makeTicket({ movieTitle: 'The Lantern Road' });
  await cache.saveTicket(original, NOW);

  const emptyTitle = makeTicket({ movieTitle: '   ' });
  assert.equal(mergeTicketTitle(emptyTitle, original).movieTitle, 'The Lantern Road');
  assert.equal(mergeTicketTitle(makeTicket({ movieTitle: 'New Title' }), original).movieTitle, 'New Title');

  await cache.saveTicket(emptyTitle, NOW + 1_000);
  assert.equal((await cache.readSavedTicket(original.reference, NOW + 1_000))?.ticket.movieTitle, 'The Lantern Road');

  await cache.syncTickets([emptyTitle], NOW + 2_000);
  assert.equal((await cache.readSavedTicket(original.reference, NOW + 2_000))?.ticket.movieTitle, 'The Lantern Road');
});

test('ticketStepsFor includes the offline line only when the ticket really is saved', () => {
  assert.equal(
    ticketStepsFor(true).some((line) => line.includes('without a signal')),
    true
  );
  assert.equal(
    ticketStepsFor(false).some((line) => line.includes('without a signal') || line.includes('saved on this phone')),
    false
  );
});

test('formatSavedAt returns a readable timestamp label', () => {
  const sameDay = Date.parse('2026-12-27T16:30:00.000Z');
  const label = formatSavedAt(Date.parse('2026-12-27T14:05:00.000Z'), sameDay);
  assert.match(label, /^Last updated /);
});

test('QR white margin is at least 4 modules on every side for a UUID at ECC M', () => {
  assert.equal(hasSafeQrQuietZone(QR_CARD_PADDING + QR_QUIET_ZONE, QR_SIZE), true);
  assert.equal(hasSafeQrQuietZone(8, QR_SIZE), false);
});

test('mergeMissingSavedTickets adds missing saved tickets without changing existing, Past, or Confirming ones', () => {
  const existingUpcoming = makeTicket({
    reference: '11111111-1111-4111-8111-111111111111',
    movieTitle: 'Existing Title',
  });
  const confirming = makeTicket({
    reference: '22222222-2222-4222-8222-222222222222',
    status: 'requires_payment',
    movieTitle: 'Confirming Film',
  });
  const past = makeTicket({
    reference: '33333333-3333-4333-8333-333333333333',
    startsAt: PAST,
    movieTitle: 'Past Film',
  });
  const newlyBooked = makeTicket({
    reference: '44444444-4444-4444-8444-444444444444',
    movieTitle: 'Newly Booked Film',
  });
  const duplicateWithDifferentTitle = makeTicket({
    reference: existingUpcoming.reference,
    movieTitle: 'Older Cached Title',
  });

  const current = [existingUpcoming, confirming, past];
  const merged = mergeMissingSavedTickets(current, [duplicateWithDifferentTitle, newlyBooked]);

  assert.deepEqual(merged.addedRefs, [newlyBooked.reference]);
  assert.equal(merged.tickets.length, 4);
  assert.equal(merged.tickets[0], existingUpcoming, 'existing ticket is not duplicated or changed');
  assert.equal(merged.tickets[1], confirming, 'Confirming ticket stays untouched');
  assert.equal(merged.tickets[2], past, 'Past ticket stays untouched');
  assert.equal(merged.tickets[3], newlyBooked, 'missing saved ticket is added');

  // When nothing is missing, the original array reference is returned untouched.
  const unchanged = mergeMissingSavedTickets(current, [duplicateWithDifferentTitle]);
  assert.deepEqual(unchanged.addedRefs, []);
  assert.equal(unchanged.tickets, current);
});
