import type { HoldPhase } from './holdMachine';

/**
 * Pure guards for the seat selection screen (no React Native, so unit-tested with `node --test`).
 */

/** Only a focused seat screen may display the hold-expired modal sheet. */
export function shouldShowExpirySheet(state: { phase: HoldPhase; focused: boolean }): boolean {
  return state.focused && state.phase === 'expired';
}

export interface ShowtimeOpenGuard {
  /** Returns true the first time a showtime is opened until `reset()` is called (e.g. on refocus). */
  tryOpen(): boolean;
  reset(): void;
}

/** Prevents rapid double-taps on a showtime chip from pushing two seat screens onto the stack. */
export function createShowtimeOpenGuard(): ShowtimeOpenGuard {
  let opening = false;
  return {
    tryOpen() {
      if (opening) return false;
      opening = true;
      return true;
    },
    reset() {
      opening = false;
    },
  };
}

export interface HoldCompletionBus {
  /** Registers a callback to finish a mounted hold controller for `showtimeId` after payment succeeds. */
  register(showtimeId: string, onComplete: () => void): () => void;
  /** Marks all mounted hold controllers for `showtimeId` as completed (no expiry timer, no DELETE /holds). */
  notify(showtimeId: string): void;
}

/** Scoped per `showtimeId` so paying for one film finishes only that film's hold controller(s). */
export function createHoldCompletionBus(): HoldCompletionBus {
  const listeners = new Map<string, Set<() => void>>();
  return {
    register(showtimeId, onComplete) {
      let bucket = listeners.get(showtimeId);
      if (!bucket) {
        bucket = new Set();
        listeners.set(showtimeId, bucket);
      }
      bucket.add(onComplete);
      return () => {
        const current = listeners.get(showtimeId);
        if (!current) return;
        current.delete(onComplete);
        if (current.size === 0) listeners.delete(showtimeId);
      };
    },
    notify(showtimeId) {
      const bucket = listeners.get(showtimeId);
      if (!bucket) return;
      for (const callback of [...bucket]) callback();
    },
  };
}

const defaultBus = createHoldCompletionBus();

export const registerHoldCompletion = defaultBus.register;
export const notifyHoldCompleted = defaultBus.notify;
