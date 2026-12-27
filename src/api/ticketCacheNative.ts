import { deleteItemAsync, getItemAsync, setItemAsync } from 'expo-secure-store';
import { Platform } from 'react-native';
import { createTicketCache, type TicketCacheStorage } from './ticketCache';

/**
 * Native wiring for `ticketCache.ts`: persists upcoming confirmed tickets in `expo-secure-store`
 * (Android Keystore / iOS Keychain), with no new native modules. On web there is no secure storage,
 * so saves return `false` and the UI does not claim offline availability.
 */
const storage: TicketCacheStorage = {
  read: (key) => getItemAsync(key),
  write: (key, value) => setItemAsync(key, value),
  remove: (key) => deleteItemAsync(key),
};

export const ticketCache = createTicketCache(Platform.OS === 'web' ? null : storage);
