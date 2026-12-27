import { primitives } from '../tokens/tokens';
import { MovieApiError } from './movies';
import type { OrderStatusResponse } from './orderStatus';
import { isStillInUpcomingWindow, isTicketItem, TICKET_UPCOMING_GRACE_MS, type TicketItem } from './tickets';

/**
 * Offline cache for upcoming confirmed tickets (pure logic, unit-tested with `node --test`).
 * Native wiring (`ticketCacheNative.ts`) backs this with `expo-secure-store` (one key per ticket so we stay
 * well under Android/iOS's ~2 KB per-key limit). No new native module required.
 */

export const TICKET_CACHE_GRACE_MS = TICKET_UPCOMING_GRACE_MS;
export const TICKET_FETCH_TIMEOUT_MS = 10_000;

export const TICKETS_INDEX_KEY = 'matinee.tickets.index';
export const ticketStorageKey = (reference: string) => `matinee.ticket.${reference}`;

/** QR dimensions and quiet zone (Figma 59:3968). White card padding + quietZone guarantees >= 4 modules on every side. */
export const QR_SIZE = 177;
export const QR_QUIET_ZONE = 8;
export const QR_CARD_PADDING = primitives['space/6'];

/** UUIDs encoded at ECC M are QR version 3 (29x29 modules). Checking against 25x25 adds extra safety margin. */
export function hasSafeQrQuietZone(marginPx: number, qrSizePx: number, modules = 29): boolean {
  if (marginPx <= 0 || qrSizePx <= 0 || modules <= 0) return false;
  const modulePx = qrSizePx / modules;
  return marginPx >= modulePx * 4;
}

export interface TicketCacheStorage {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface SavedTicket {
  ticket: TicketItem;
  savedAt: number;
}

export interface TicketCache {
  saveTicket(ticket: TicketItem, now?: number): Promise<boolean>;
  removeTicket(reference: string): Promise<void>;
  syncTickets(items: readonly TicketItem[], now?: number): Promise<Set<string>>;
  readSavedTicket(reference: string, now?: number): Promise<SavedTicket | null>;
  readAllSavedTickets(now?: number): Promise<SavedTicket[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isSavedTicket(value: unknown): value is SavedTicket {
  return (
    isRecord(value) &&
    typeof value.savedAt === 'number' &&
    Number.isFinite(value.savedAt) &&
    value.savedAt > 0 &&
    isTicketItem(value.ticket) &&
    value.ticket.status === 'succeeded'
  );
}

export function isCacheableTicket(ticket: Pick<TicketItem, 'status' | 'startsAt'>, now: number): boolean {
  if (ticket.status !== 'succeeded') return false;
  return isStillInUpcomingWindow(ticket.startsAt, now);
}

/** Never overwrite a known non-empty film title with an empty one (e.g. when TMDB is down). */
export function mergeTicketTitle(incoming: TicketItem, existing: TicketItem | null | undefined): TicketItem {
  if (incoming.movieTitle.trim().length > 0) return incoming;
  if (existing && existing.movieTitle.trim().length > 0) {
    return { ...incoming, movieTitle: existing.movieTitle };
  }
  return incoming;
}

/**
 * Adds any saved ticket whose reference is missing from the list already on screen, leaving every
 * existing item (including Past and Confirming tickets) untouched and returning the same array when
 * nothing is missing.
 */
export function mergeMissingSavedTickets(
  current: readonly TicketItem[],
  saved: readonly TicketItem[]
): { tickets: TicketItem[]; addedRefs: string[] } {
  const seen = new Set(current.map((item) => item.reference));
  const added: TicketItem[] = [];
  const addedRefs: string[] = [];

  for (const ticket of saved) {
    if (seen.has(ticket.reference)) continue;
    seen.add(ticket.reference);
    added.push(ticket);
    addedRefs.push(ticket.reference);
  }

  if (added.length === 0) {
    return { tickets: current as TicketItem[], addedRefs };
  }
  return { tickets: [...current, ...added], addedRefs };
}

/** Thrown by `fetchWithTimeout` when its own timer fires, regardless of how the underlying fetch reports abort. */
export class RequestTimeoutError extends Error {
  constructor(message = 'The request timed out.') {
    super(message);
    this.name = 'RequestTimeoutError';
  }
}

/**
 * Runs a fetch with an AbortController timeout so a hanging weak signal falls back cleanly.
 * Remembers that its own timer fired so Expo's Android fetch (which rejects aborts with a plain Error named
 * "Error", turned into `network_error` by `fetchApiJson`) is still reported as a timeout, not offline.
 */
export async function fetchWithTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number = TICKET_FETCH_TIMEOUT_MS
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await run(controller.signal);
  } catch (err) {
    if (timedOut) throw new RequestTimeoutError();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Say "You’re offline" only when there is no connection; otherwise say "Couldn’t refresh". */
export function refreshBannerMessage(error: unknown, savedAt: number, now = Date.now()): string {
  const isOffline = error instanceof MovieApiError && error.kind === 'network_error';
  const prefix = isOffline ? 'You’re offline' : 'Couldn’t refresh';
  return savedAt > 0 ? `${prefix} · ${formatSavedAt(savedAt, now)}` : prefix;
}

/** Show the Upcoming/Past tabs whenever we hold a full server list (even if a background refresh failed). */
export function shouldShowTicketSegments(hasFullList: boolean): boolean {
  return hasFullList;
}

function parseIndex(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  } catch {
    return [];
  }
}

function parseSavedTicket(raw: string | null): SavedTicket | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isSavedTicket(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function safeRead(storage: TicketCacheStorage | null, key: string): Promise<string | null> {
  if (!storage) return null;
  try {
    return await storage.read(key);
  } catch {
    return null;
  }
}

async function safeWrite(storage: TicketCacheStorage | null, key: string, value: string): Promise<boolean> {
  if (!storage) return false;
  try {
    await storage.write(key, value);
    return true;
  } catch {
    return false;
  }
}

async function safeRemove(storage: TicketCacheStorage | null, key: string): Promise<void> {
  if (!storage) return;
  try {
    await storage.remove(key);
  } catch {
    // Best-effort cleanup.
  }
}

export function createTicketCache(storage: TicketCacheStorage | null): TicketCache {
  async function writeIndex(refs: readonly string[]): Promise<boolean> {
    const unique = [...new Set(refs)];
    return safeWrite(storage, TICKETS_INDEX_KEY, JSON.stringify(unique));
  }

  async function removeTicket(reference: string): Promise<void> {
    await safeRemove(storage, ticketStorageKey(reference));
    const current = parseIndex(await safeRead(storage, TICKETS_INDEX_KEY));
    if (current.includes(reference)) {
      await writeIndex(current.filter((id) => id !== reference));
    }
  }

  async function saveTicket(ticket: TicketItem, now = Date.now()): Promise<boolean> {
    if (!isCacheableTicket(ticket, now)) {
      await removeTicket(ticket.reference);
      return false;
    }
    const existing = parseSavedTicket(await safeRead(storage, ticketStorageKey(ticket.reference)));
    const merged = mergeTicketTitle(ticket, existing?.ticket);
    const payload: SavedTicket = { ticket: merged, savedAt: now };
    const wrote = await safeWrite(storage, ticketStorageKey(ticket.reference), JSON.stringify(payload));
    if (!wrote) return false;

    const current = parseIndex(await safeRead(storage, TICKETS_INDEX_KEY));
    if (!current.includes(ticket.reference)) {
      await writeIndex([...current, ticket.reference]);
    }
    return true;
  }

  async function syncTickets(items: readonly TicketItem[], now = Date.now()): Promise<Set<string>> {
    const existing = parseIndex(await safeRead(storage, TICKETS_INDEX_KEY));
    const eligibleRefs = new Set<string>();
    const savedRefs = new Set<string>();

    for (const item of items) {
      if (!isCacheableTicket(item, now)) continue;
      eligibleRefs.add(item.reference);
      const previous = parseSavedTicket(await safeRead(storage, ticketStorageKey(item.reference)));
      const merged = mergeTicketTitle(item, previous?.ticket);
      const payload: SavedTicket = { ticket: merged, savedAt: now };
      const wrote = await safeWrite(storage, ticketStorageKey(item.reference), JSON.stringify(payload));
      if (wrote || (previous && isCacheableTicket(previous.ticket, now))) {
        savedRefs.add(item.reference);
      }
    }

    // Remove only tickets the server no longer lists, or that are refunded, cancelled, or past the 6h window.
    // A failed rewrite on an eligible ticket keeps its older valid copy intact.
    for (const oldRef of existing) {
      if (!eligibleRefs.has(oldRef)) {
        await safeRemove(storage, ticketStorageKey(oldRef));
      }
    }

    await writeIndex([...savedRefs]);
    return savedRefs;
  }

  async function readSavedTicket(reference: string, now = Date.now()): Promise<SavedTicket | null> {
    const entry = parseSavedTicket(await safeRead(storage, ticketStorageKey(reference)));
    if (!entry) return null;
    if (!isCacheableTicket(entry.ticket, now)) {
      await removeTicket(reference);
      return null;
    }
    return entry;
  }

  async function readAllSavedTickets(now = Date.now()): Promise<SavedTicket[]> {
    const refs = parseIndex(await safeRead(storage, TICKETS_INDEX_KEY));
    const kept: SavedTicket[] = [];
    const keptRefs: string[] = [];
    let pruned = false;

    for (const ref of refs) {
      const entry = parseSavedTicket(await safeRead(storage, ticketStorageKey(ref)));
      if (!entry || !isCacheableTicket(entry.ticket, now)) {
        await safeRemove(storage, ticketStorageKey(ref));
        pruned = true;
        continue;
      }
      kept.push(entry);
      keptRefs.push(ref);
    }

    if (pruned) {
      await writeIndex(keptRefs);
    }

    return kept.sort(
      (a, b) => new Date(a.ticket.startsAt).getTime() - new Date(b.ticket.startsAt).getTime()
    );
  }

  return { saveTicket, removeTicket, syncTickets, readSavedTicket, readAllSavedTickets };
}

export function orderStatusToTicketItem(order: OrderStatusResponse): TicketItem | null {
  if (order.status !== 'succeeded' || !order.ticket) return null;
  return {
    reference: order.reference,
    status: 'succeeded',
    movieId: order.ticket.movieId,
    movieTitle: order.ticket.movieTitle,
    cinemaName: order.ticket.cinemaName,
    screenName: order.ticket.screenName,
    format: order.ticket.format,
    startsAt: order.ticket.startsAt,
    time: order.ticket.time,
    seats: order.ticket.seats,
    totalFormatted: order.ticket.totalFormatted,
  };
}

export function savedTicketToOrderStatus(saved: SavedTicket): OrderStatusResponse {
  return {
    reference: saved.ticket.reference,
    status: 'succeeded',
    ticket: {
      movieId: saved.ticket.movieId,
      movieTitle: saved.ticket.movieTitle,
      cinemaName: saved.ticket.cinemaName,
      screenName: saved.ticket.screenName,
      format: saved.ticket.format,
      startsAt: saved.ticket.startsAt,
      time: saved.ticket.time,
      seats: saved.ticket.seats,
      totalFormatted: saved.ticket.totalFormatted,
    },
  };
}

export function ticketStepsFor(saved: boolean): readonly string[] {
  if (saved) {
    return [
      'Show this code at the door.',
      'It works without a signal. It is saved on this phone.',
      'One scan lets everyone in this booking through.',
    ];
  }
  return [
    'Show this code at the door.',
    'One scan lets everyone in this booking through.',
  ];
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatSavedAt(savedAt: number, now = Date.now()): string {
  const savedDate = new Date(savedAt);
  const nowDate = new Date(now);
  const time = `${pad2(savedDate.getHours())}:${pad2(savedDate.getMinutes())}`;
  const sameDay =
    savedDate.getFullYear() === nowDate.getFullYear() &&
    savedDate.getMonth() === nowDate.getMonth() &&
    savedDate.getDate() === nowDate.getDate();
  if (sameDay) return `Last updated ${time}`;
  return `Last updated ${WEEKDAYS[savedDate.getDay()]} ${savedDate.getDate()} ${MONTHS[savedDate.getMonth()]}, ${time}`;
}
