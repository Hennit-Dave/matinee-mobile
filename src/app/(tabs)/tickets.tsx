import { useFocusEffect, useRouter, type Href } from 'expo-router';
import { useCallback, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { getClientId } from '../../api/clientIdNative';
import { requireBaseUrl } from '../../api/requireBaseUrl';
import { formatTicketDate, formatTicketSeats } from '../../api/ticket';
import { formatSavedAt } from '../../api/ticketCache';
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
  const [offlineSavedAt, setOfflineSavedAt] = useState<number | null>(null);
  const [segment, setSegment] = useState<Segment>('upcoming');
  const [now, setNow] = useState(0);

  const load = useCallback(async () => {
    const currentNow = Date.now();
    setNow(currentNow);
    setPhase('loading');
    try {
      const result = await fetchTickets(await getClientId(), undefined, requireBaseUrl());
      const persisted = await ticketCache.syncTickets(result, currentNow);
      setTickets(result);
      setSavedRefs(persisted);
      setOfflineSavedAt(null);
      setPhase('ready');
    } catch {
      const saved = await ticketCache.readAllSavedTickets(currentNow);
      if (saved.length > 0) {
        const latestSavedAt = saved.reduce((max, entry) => Math.max(max, entry.savedAt), 0);
        setTickets(saved.map((entry) => entry.ticket));
        setSavedRefs(new Set(saved.map((entry) => entry.ticket.reference)));
        setOfflineSavedAt(latestSavedAt);
        setSegment('upcoming');
        setPhase('ready');
      } else {
        setOfflineSavedAt(null);
        setPhase('error');
      }
    }
  }, []);

  // Fetch on every focus so a just-booked ticket appears on return to the tab and back-online refreshes automatically.
  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load])
  );

  const retry = () => void load();
  const isOffline = offlineSavedAt !== null;

  const visible = tickets.filter((t) => (segment === 'upcoming') === isUpcomingTicket(t.status, t.startsAt, now));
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
          {isOffline ? (
            <View
              style={[
                styles.offlineBanner,
                { backgroundColor: colors['surface/raised'], borderColor: colors['border/default'] },
              ]}
            >
              <Icon name="info" size="md" color="text/secondary" />
              <Text variant="caption" color="text/secondary" style={styles.offlineText}>
                {`You’re offline · ${formatSavedAt(offlineSavedAt, now)}`}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Try again" onPress={retry}>
                <Text variant="caption" color="text/primary">
                  Try again
                </Text>
              </Pressable>
            </View>
          ) : null}

          {!isOffline ? (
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
