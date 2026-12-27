import { useFocusEffect, useRouter, type Href } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { getClientId } from '../../api/clientIdNative';
import { requireBaseUrl } from '../../api/requireBaseUrl';
import { formatTicketDate, formatTicketSeats } from '../../api/ticket';
import {
  fetchWithTimeout,
  mergeMissingSavedTickets,
  mergeTicketTitle,
  refreshBannerMessage,
  shouldShowTicketSegments,
  TICKET_FETCH_TIMEOUT_MS,
} from '../../api/ticketCache';
import { ticketCache } from '../../api/ticketCacheNative';
import { fetchTickets, isUpcomingTicket, ticketBadge, ticketNote, type TicketItem } from '../../api/tickets';
import { Badge, Card, Chip, EmptyState, Icon, Skeleton, Text, useNavBarClearance } from '../../components';
import { useTheme } from '../../theme';
import { primitives } from '../../tokens/tokens';

type Segment = 'upcoming' | 'past';
type Phase = 'loading' | 'ready' | 'error';

const SKELETON_CARDS = [0, 1, 2];

/** One ticket, as a tappable Card: title, "cinema · date, time · Seats …", a status badge, and "Saved on this phone" only when saved. */
function TicketCard({
  ticket,
  now,
  saved,
  onPress,
}: {
  ticket: TicketItem;
  now: number;
  saved: boolean;
  onPress: () => void;
}) {
  const badge = ticketBadge(ticket.status, ticket.startsAt, now);
  const note = ticketNote(ticket.status, ticket.startsAt, now, saved);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${ticket.movieTitle}, ${ticket.cinemaName}, ${badge.label}`}
      onPress={onPress}
      style={({ pressed }) => (pressed ? styles.cardPressed : undefined)}
    >
      <Card
        title={ticket.movieTitle}
        body={`${ticket.cinemaName} · ${formatTicketDate(ticket.startsAt)}, ${ticket.time} · Seats ${formatTicketSeats(ticket.seats)}`}
      >
        <View style={styles.cardFooter}>
          <Badge tone={badge.tone} label={badge.label} />
          {note !== null ? (
            <Text variant="caption" color="text/secondary">
              {note}
            </Text>
          ) : null}
        </View>
      </Card>
    </Pressable>
  );
}

function SkeletonTickets() {
  const { colors } = useTheme();
  return (
    <View style={styles.list}>
      {SKELETON_CARDS.map((i) => (
        <View key={i} style={[styles.skeletonCard, { backgroundColor: colors['surface/raised'], borderColor: colors['border/default'] }]}>
          <Skeleton shape="text" width={primitives['space/16']} height={20} />
          <Skeleton shape="text" width="100%" height={14} />
          <Skeleton shape="text" width={primitives['space/10']} height={14} />
        </View>
      ))}
    </View>
  );
}

export default function Tickets() {
  const router = useRouter();
  const { colors } = useTheme();
  const navClearance = useNavBarClearance();

  const [phase, setPhase] = useState<Phase>('loading');
  const [tickets, setTickets] = useState<TicketItem[]>([]);
  const [savedRefs, setSavedRefs] = useState<Set<string>>(() => new Set());
  const [hasFullList, setHasFullList] = useState(false);
  const [refreshBanner, setRefreshBanner] = useState<string | null>(null);
  const [segment, setSegment] = useState<Segment>('upcoming');
  const [now, setNow] = useState(0);
  const loadSeqRef = useRef(0);
  const hasListRef = useRef(false);
  const currentTicketsRef = useRef<TicketItem[]>([]);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const currentNow = Date.now();
    setNow(currentNow);

    // Read cached entries silently for title merging and last-updated timestamp.
    const cached = await ticketCache.readAllSavedTickets(currentNow);
    if (seq !== loadSeqRef.current) return;

    const cachedByRef = new Map(cached.map((entry) => [entry.ticket.reference, entry.ticket]));
    const latestSavedAt = cached.reduce((max, entry) => Math.max(max, entry.savedAt), 0);

    // Show the saved copy only when there is no list on screen yet. Otherwise leave the current
    // full list untouched and add any newly saved ticket (e.g. booked just before losing signal).
    if (!hasListRef.current) {
      if (cached.length > 0) {
        const savedTickets = cached.map((entry) => entry.ticket);
        hasListRef.current = true;
        currentTicketsRef.current = savedTickets;
        setTickets(savedTickets);
        setSavedRefs(new Set(savedTickets.map((t) => t.reference)));
        setHasFullList(false);
        setPhase('ready');
      } else {
        setPhase('loading');
      }
    } else if (cached.length > 0) {
      const mergedCached = mergeMissingSavedTickets(
        currentTicketsRef.current,
        cached.map((entry) => entry.ticket)
      );
      if (mergedCached.addedRefs.length > 0) {
        currentTicketsRef.current = mergedCached.tickets;
        setTickets(mergedCached.tickets);
        setSavedRefs((prev) => new Set([...prev, ...mergedCached.addedRefs]));
      }
    }

    try {
      const result = await fetchWithTimeout(
        async (signal) => fetchTickets(await getClientId(), signal, requireBaseUrl()),
        TICKET_FETCH_TIMEOUT_MS
      );
      if (seq !== loadSeqRef.current) return;

      const existingByRef = new Map(currentTicketsRef.current.map((t) => [t.reference, t]));
      const merged = result.map((item) =>
        mergeTicketTitle(item, cachedByRef.get(item.reference) ?? existingByRef.get(item.reference))
      );
      const persisted = await ticketCache.syncTickets(merged, currentNow);
      if (seq !== loadSeqRef.current) return;

      hasListRef.current = true;
      currentTicketsRef.current = merged;
      setTickets(merged);
      setSavedRefs(persisted);
      setHasFullList(true);
      setRefreshBanner(null);
      setPhase('ready');
    } catch (error) {
      if (seq !== loadSeqRef.current) return;
      if (hasListRef.current) {
        setRefreshBanner(refreshBannerMessage(error, latestSavedAt, currentNow));
        setPhase('ready');
      } else {
        setRefreshBanner(null);
        setPhase('error');
      }
    }
  }, []);

  // Fetch on every focus so a just-booked ticket appears on return to the tab and back-online refreshes automatically.
  useFocusEffect(
    useCallback(() => {
      void load();
      return () => {
        loadSeqRef.current += 1;
      };
    }, [load])
  );

  const retry = () => void load();
  const showingStaleBanner = refreshBanner !== null;
  const showSegments = shouldShowTicketSegments(hasFullList);

  const visible = showSegments
    ? tickets.filter((t) => (segment === 'upcoming') === isUpcomingTicket(t.status, t.startsAt, now))
    : tickets;
  const browse = () => router.navigate('/' as Href);
  const openTicket = (reference: string) =>
    router.push({ pathname: '/ticket/[reference]', params: { reference } } as unknown as Href);

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: colors['surface/default'], paddingBottom: navClearance }]} edges={['top']}>
      <Text variant="title" color="text/primary" accessibilityRole="header">
        Tickets
      </Text>

      {phase === 'loading' ? <SkeletonTickets /> : null}

      {phase === 'error' ? (
        <View style={styles.stateWrap}>
          <EmptyState
            icon="error"
            headline="Couldn’t load your tickets"
            body="Check your connection and try again."
            actionLabel="Try again"
            onAction={retry}
          />
        </View>
      ) : null}

      {phase === 'ready' && tickets.length === 0 ? (
        <View style={styles.stateWrap}>
          <EmptyState
            icon="info"
            headline="No tickets yet"
            body="Book a film and your ticket will be kept here, ready for the door."
            actionLabel="Browse films"
            onAction={browse}
          />
        </View>
      ) : null}

      {phase === 'ready' && tickets.length > 0 ? (
        <>
          {showingStaleBanner ? (
            <View
              style={[
                styles.offlineBanner,
                { backgroundColor: colors['surface/raised'], borderColor: colors['border/default'] },
              ]}
            >
              <Icon name="info" size="md" color="text/secondary" />
              <Text variant="caption" color="text/secondary" style={styles.offlineText}>
                {refreshBanner}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Try again" onPress={retry}>
                <Text variant="caption" color="text/primary">
                  Try again
                </Text>
              </Pressable>
            </View>
          ) : null}

          {showSegments ? (
            <View style={styles.segments}>
              <Chip label="Upcoming" selected={segment === 'upcoming'} accessibilityLabel="Upcoming tickets" onPress={() => setSegment('upcoming')} />
              <Chip label="Past" selected={segment === 'past'} accessibilityLabel="Past tickets" onPress={() => setSegment('past')} />
            </View>
          ) : (
            <View style={styles.offlineSpacer} />
          )}

          {visible.length > 0 ? (
            <ScrollView contentContainerStyle={styles.list}>
              {visible.map((t) => (
                <TicketCard
                  key={t.reference}
                  ticket={t}
                  now={now}
                  saved={savedRefs.has(t.reference)}
                  onPress={() => openTicket(t.reference)}
                />
              ))}
            </ScrollView>
          ) : (
            <View style={styles.stateWrap}>
              <Text variant="body" color="text/secondary" style={styles.segmentEmpty}>
                Nothing here yet.
              </Text>
            </View>
          )}
        </>
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, padding: primitives['space/6'] },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: primitives['space/2'],
    marginTop: primitives['space/4'],
    paddingHorizontal: primitives['space/3'],
    paddingVertical: primitives['space/2'],
    borderRadius: primitives['radius/md'],
    borderWidth: primitives['border-width/default'],
  },
  offlineText: {
    flex: 1,
  },
  offlineSpacer: {
    height: primitives['space/3'],
  },
  segments: {
    flexDirection: 'row',
    gap: primitives['space/2'],
    marginTop: primitives['space/4'],
    marginBottom: primitives['space/3'],
  },
  list: {
    gap: primitives['space/3'],
    paddingBottom: primitives['space/4'],
  },
  cardPressed: {
    opacity: 0.7,
  },
  cardFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: primitives['space/2'],
    marginTop: primitives['space/2'],
  },
  stateWrap: {
    flex: 1,
  },
  segmentEmpty: {
    textAlign: 'center',
    marginTop: primitives['space/12'],
  },
  skeletonCard: {
    padding: primitives['space/4'],
    borderRadius: primitives['radius/lg'],
    borderWidth: primitives['border-width/default'],
    gap: primitives['space/2'],
  },
});
