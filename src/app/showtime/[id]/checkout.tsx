import { useStripe } from '@stripe/stripe-react-native';
import { useFocusEffect, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, BackHandler, Image, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  acquireCheckout,
  cancelFailureMessage,
  cancelOrder,
  fetchCheckoutPreview,
  idempotencyKeyFor,
  previewFailureMessage,
  type CheckoutPreviewResponse,
} from '../../../api/checkout';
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
  type CheckoutScreenPhase,
} from '../../../api/checkoutSummary';
import { getClientId } from '../../../api/clientIdNative';
import { readClock, remainingMs, startHoldClock, type HoldClock } from '../../../api/holdClock';
import { refundReasonCopy } from '../../../api/refundCopy';
import {
  onCheckoutHoldReleased,
  onPaymentSheetSuccess,
  openTicketAfterBooking,
} from '../../../api/seatScreenGuards';
import { usePaymentConfirmation } from '../../../api/usePaymentConfirmation';
import { Badge, Button, Card, EmptyState, Icon, LiveCountdown, Skeleton, Text } from '../../../components';
import * as haptics from '../../../lib/haptics';
import { classifyPaymentSheetError, MERCHANT_DISPLAY_NAME, readStripePublishableKey } from '../../../lib/stripe';
import { useTheme } from '../../../theme';
import { primitives } from '../../../tokens/tokens';

/**
 * Checkout (Figma 60:12130), pushed as a MODAL over the seat screen so the hold survives:
 * - Opening the screen calls `POST /showtimes/:id/checkout/preview` (read-only: creates no order or PaymentIntent).
 * - Only tapping Pay calls `POST /showtimes/:id/checkout` with `expectedTotalCents`, then opens Stripe PaymentSheet.
 * - Closing Stripe returns to this summary with the same countdown running.
 * - "Change seats" after Stripe was opened cancels the order first (`POST /orders/:reference/cancel`).
 *   If Stripe reports the payment already went through (`409 payment_in_progress`), it moves to confirmation instead.
 * - When the hold ends on this screen, any open order is cancelled and the underlying seat screen is cleared so it
 *   never shows a second expiry message.
 */

type Phase = CheckoutScreenPhase;

interface SummaryNotice {
  tone: 'warning' | 'error';
  badge?: string;
  message: string;
}

/** The booking card shown while confirming: the film, showing + seats, and server-formatted total. */
function BookingCard({
  title,
  showing,
  seatsLabel,
  total,
}: {
  title?: string;
  showing?: string;
  seatsLabel: string;
  total: string | null;
}) {
  const details = [showing, seatsLabel ? `Seats ${seatsLabel}` : null].filter(Boolean).join(' · ');
  return (
    <Card title={title ?? 'Your booking'} body={details || 'Your seats'}>
      {total ? (
        <Text variant="label-lg" color="text/primary" tabularNums>
          Total {total}
        </Text>
      ) : null}
    </Card>
  );
}

export default function CheckoutScreen() {
  const router = useRouter();
  const { colors, elevation } = useTheme();
  const insets = useSafeAreaInsets();
  const { initPaymentSheet, presentPaymentSheet } = useStripe();

  const params = useLocalSearchParams<{
    id?: string;
    seats?: string;
    title?: string;
    showing?: string;
    cinema?: string;
    screen?: string;
    posterUrl?: string;
  }>();
  const showtimeId = typeof params.id === 'string' ? params.id : '';
  const title = typeof params.title === 'string' && params.title ? params.title : undefined;
  const showing = typeof params.showing === 'string' && params.showing ? params.showing : undefined;
  const cinema = typeof params.cinema === 'string' && params.cinema ? params.cinema : undefined;
  const screen = typeof params.screen === 'string' && params.screen ? params.screen : undefined;
  const posterUrl = safePosterUrl(typeof params.posterUrl === 'string' ? params.posterUrl : undefined);
  const [posterFailed, setPosterFailed] = useState(false);
  const cinemaScreenLine = useMemo(() => formatCinemaScreenLine(cinema, screen), [cinema, screen]);
  const seatIds = useMemo(() => {
    try {
      const parsed: unknown = params.seats ? JSON.parse(params.seats) : [];
      return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
    } catch {
      return [];
    }
  }, [params.seats]);

  const { state: confirmation, controller: confirmationController } = usePaymentConfirmation();

  const [phase, setPhase] = useState<Phase>('loading');
  const [preview, setPreview] = useState<CheckoutPreviewResponse | null>(null);
  const [holdClock, setHoldClock] = useState<HoldClock | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [notice, setNotice] = useState<SummaryNotice | null>(null);
  const [paying, setPaying] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [total, setTotal] = useState<string | null>(null);

  const openOrderRef = useRef<string | null>(null);
  const handlingExpiryRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refund = refundReasonCopy(confirmation.refundReason);
  const seatsLabel = useMemo(() => (preview ? formatPreviewSeats(preview.seats) : ''), [preview]);
  const shadow = elevation['elevation/1'];
  const cardSurfaceStyle = {
    backgroundColor: colors['surface/raised'],
    borderColor: colors['border/default'],
    boxShadow: [
      {
        offsetX: shadow.offsetX,
        offsetY: shadow.offsetY,
        blurRadius: shadow.blur,
        spreadDistance: shadow.spread,
        color: shadow.color,
      },
    ],
  };

  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);

  const goHome = useCallback(() => {
    if (router.canDismiss()) router.dismissAll();
    else router.replace('/');
  }, [router]);

  const goToTickets = useCallback(() => {
    if (router.canDismiss()) router.dismissAll();
    router.navigate('/tickets' as Href);
  }, [router]);

  const enterConfirming = useCallback(
    (reference: string) => {
      openOrderRef.current = reference;
      onPaymentSheetSuccess(showtimeId);
      setPaying(false);
      setCancelling(false);
      setNotice(null);
      setPhase('confirming');
      confirmationController.start(reference);
    },
    [showtimeId, confirmationController]
  );

  const leaveAfterExpiry = useCallback(() => {
    onCheckoutHoldReleased(showtimeId);
    goBack();
  }, [showtimeId, goBack]);

  const handleHoldExpired = useCallback(async () => {
    if (handlingExpiryRef.current) return;
    handlingExpiryRef.current = true;
    setPaying(false);
    setNotice(null);

    const openRef = openOrderRef.current;
    if (openRef) {
      setCancelling(true);
      try {
        await cancelOrder(openRef, await getClientId());
        openOrderRef.current = null;
      } catch (err) {
        if (!mountedRef.current) return;
        const outcome = classifyCancelError(err);
        if (outcome === 'in_progress') {
          enterConfirming(openRef);
          return;
        }
        if (outcome === 'gone') {
          openOrderRef.current = null;
        }
        // On a transient failure the abandoned-orders cleanup job cancels it after the hold window.
      } finally {
        if (mountedRef.current) setCancelling(false);
      }
    }

    if (!mountedRef.current) return;
    onCheckoutHoldReleased(showtimeId);
    setPhase('expired');
  }, [showtimeId, enterConfirming]);

  const loadPreview = useCallback(async () => {
    if (!showtimeId || seatIds.length === 0) {
      setPreview(null);
      setHoldClock(null);
      setPreviewError('This order has no seats. Go back and pick again.');
      setPhase('preview_error');
      return;
    }

    setPhase('loading');
    setPreviewError(null);
    setNotice(null);
    handlingExpiryRef.current = false;

    try {
      const data = await fetchCheckoutPreview(showtimeId, seatIds, await getClientId());
      if (!mountedRef.current) return;
      if (data.expiresInMs <= 0) {
        void handleHoldExpired();
        return;
      }
      setPreview(data);
      setTotal(data.totalFormatted);
      setHoldClock(startHoldClock(data.expiresInMs, readClock()));
      setPhase('summary');
    } catch (error) {
      if (!mountedRef.current) return;
      const outcome = classifyPreviewError(error);
      if (outcome === 'expired') {
        void handleHoldExpired();
      } else if (outcome === 'cancelled') {
        onCheckoutHoldReleased(showtimeId);
        setPhase('cancelled');
      } else {
        setPreview(null);
        setHoldClock(null);
        setPreviewError(previewFailureMessage(error));
        setPhase('preview_error');
      }
    }
  }, [showtimeId, seatIds, handleHoldExpired]);

  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void loadPreview();
  }, [loadPreview]);

  // Re-check expiry when returning from background on the summary screen.
  useEffect(() => {
    if (phase !== 'summary' || !holdClock) return;
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active' && remainingMs(holdClock, readClock()) <= 0) {
        void handleHoldExpired();
      }
    });
    return () => subscription.remove();
  }, [phase, holdClock, handleHoldExpired]);

  // The confirmation machine's terminal states.
  useEffect(() => {
    if (confirmation.phase === 'succeeded') {
      haptics.success();
      openTicketAfterBooking(router as Parameters<typeof openTicketAfterBooking>[0], confirmation.reference);
    } else if (confirmation.phase === 'refunded') {
      haptics.warning();
    }
  }, [confirmation.phase, confirmation.reference, router]);

  const onPay = useCallback(async () => {
    if (!preview || paying || cancelling) return;
    if (holdClock && remainingMs(holdClock, readClock()) <= 0) {
      void handleHoldExpired();
      return;
    }
    if (!readStripePublishableKey()) {
      setNotice({ tone: 'error', message: 'Payments are not set up on this build.' });
      return;
    }

    setPaying(true);
    setNotice(null);
    try {
      const checkout = await acquireCheckout(
        showtimeId,
        seatIds,
        idempotencyKeyFor(showtimeId, seatIds),
        await getClientId(),
        undefined,
        undefined,
        preview.totalCents
      );
      if (!mountedRef.current) return;
      openOrderRef.current = checkout.reference;
      setTotal(checkout.totalFormatted);

      if (!checkout.clientSecret) {
        enterConfirming(checkout.reference);
        return;
      }

      const { error: initError } = await initPaymentSheet({
        paymentIntentClientSecret: checkout.clientSecret,
        merchantDisplayName: MERCHANT_DISPLAY_NAME,
      });
      if (!mountedRef.current) return;
      if (initError) {
        setNotice({ tone: 'error', message: initError.message });
        return;
      }

      const { error: presentError } = await presentPaymentSheet();
      if (!mountedRef.current) return;
      const outcome = classifyPaymentSheetError(presentError);
      if (outcome === 'success') {
        enterConfirming(checkout.reference);
      } else if (outcome === 'canceled') {
        // Closed Stripe without paying: keep the summary, the open order ref, and the running countdown.
        if (holdClock && remainingMs(holdClock, readClock()) <= 0) {
          void handleHoldExpired();
        }
      } else {
        setNotice({
          tone: 'error',
          message: outcome === 'timeout' ? 'Payment timed out. Please try again.' : 'Payment could not be completed.',
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const outcome = classifyPayError(error);
      if (outcome.kind === 'price_changed') {
        haptics.warning();
        setPreview((current) => (current ? applyUpdatedPricing(current, outcome.pricing) : current));
        setTotal(outcome.pricing.totalFormatted);
        setNotice({ tone: 'warning', badge: 'Price updated', message: outcome.message });
      } else if (outcome.kind === 'refresh_price') {
        haptics.warning();
        await loadPreview();
      } else if (outcome.kind === 'expired') {
        void handleHoldExpired();
      } else if (outcome.kind === 'cancelled') {
        onCheckoutHoldReleased(showtimeId);
        setPhase('cancelled');
      } else if (outcome.kind === 'payment_in_progress' && openOrderRef.current) {
        enterConfirming(openOrderRef.current);
      } else {
        setNotice({ tone: 'error', message: outcome.message });
      }
    } finally {
      if (mountedRef.current) setPaying(false);
    }
  }, [
    preview,
    paying,
    cancelling,
    holdClock,
    handleHoldExpired,
    showtimeId,
    seatIds,
    enterConfirming,
    initPaymentSheet,
    presentPaymentSheet,
    loadPreview,
  ]);

  const onChangeSeats = useCallback(async () => {
    if (paying || cancelling) return;
    const openRef = openOrderRef.current;
    if (!openRef) {
      goBack();
      return;
    }

    setCancelling(true);
    setNotice(null);
    try {
      await cancelOrder(openRef, await getClientId());
      if (!mountedRef.current) return;
      openOrderRef.current = null;
      onCheckoutHoldReleased(showtimeId);
      goBack();
    } catch (err) {
      if (!mountedRef.current) return;
      const outcome = classifyCancelError(err);
      if (outcome === 'in_progress') {
        enterConfirming(openRef);
      } else if (outcome === 'gone') {
        openOrderRef.current = null;
        onCheckoutHoldReleased(showtimeId);
        goBack();
      } else {
        haptics.warning();
        setNotice({ tone: 'error', message: cancelFailureMessage(err) });
      }
    } finally {
      if (mountedRef.current) setCancelling(false);
    }
  }, [paying, cancelling, goBack, showtimeId, enterConfirming]);

  const handleBack = useCallback(() => {
    const action = resolveCheckoutBackAction({
      phase,
      hasOpenOrder: openOrderRef.current !== null,
      paying,
      cancelling,
      confirmationPhase: confirmation.phase,
      refundDestination: refund.destination,
    });
    switch (action) {
      case 'ignore':
        return;
      case 'cancel_then_back':
        void onChangeSeats();
        return;
      case 'leave_after_expiry':
        leaveAfterExpiry();
        return;
      case 'go_home':
        goHome();
        return;
      case 'go_tickets':
        goToTickets();
        return;
      case 'back':
        goBack();
        return;
    }
  }, [phase, paying, cancelling, confirmation.phase, refund.destination, onChangeSeats, leaveAfterExpiry, goHome, goToTickets, goBack]);

  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        handleBack();
        return true;
      });
      return () => subscription.remove();
    }, [handleBack])
  );

  const showCountdown = phase === 'summary' && holdClock !== null;

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: colors['surface/default'] }]} edges={['top']}>
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Go back"
          disabled={paying || cancelling}
          onPress={handleBack}
          style={({ pressed }) => [styles.backButton, pressed ? { backgroundColor: colors['secondary/pressed'] } : undefined]}
        >
          <Icon name="chevron-left" size="md" color={paying || cancelling ? 'text/disabled' : 'text/primary'} />
        </Pressable>
        <View style={styles.titles}>
          <Text variant="title" color="text/primary" accessibilityRole="header">
            Checkout
          </Text>
        </View>
        {showCountdown ? <LiveCountdown clock={holdClock} onExpire={handleHoldExpired} /> : null}
      </View>

      {phase === 'loading' ? (
        <View style={[styles.body, { paddingBottom: primitives['space/4'] + insets.bottom }]}>
          <View style={[styles.card, cardSurfaceStyle]}>
            <Skeleton shape="text" width={primitives['size/poster-width']} height={primitives['space/5']} />
            <Skeleton shape="text" width={primitives['size/poster-height']} height={primitives['space/4']} />
            <Skeleton shape="text" width={primitives['size/poster-width']} height={primitives['space/4']} />
          </View>
          <View style={[styles.card, cardSurfaceStyle]}>
            <Skeleton shape="text" width={primitives['size/poster-height']} height={primitives['space/4']} />
            <Skeleton shape="text" width={primitives['size/poster-width']} height={primitives['space/4']} />
            <Skeleton shape="text" width={primitives['size/poster-height']} height={primitives['space/5']} />
          </View>
        </View>
      ) : null}

      {phase === 'preview_error' ? (
        <EmptyState
          icon="error"
          headline="Couldn't load checkout"
          body={previewError ?? 'Check your connection and try again.'}
          actionLabel="Try again"
          onAction={() => void loadPreview()}
        />
      ) : null}

      {phase === 'summary' && preview ? (
        <>
          <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
            <View style={[styles.card, cardSurfaceStyle, styles.summaryCard]}>
              {posterUrl && !posterFailed ? (
                <Image
                  source={{ uri: posterUrl }}
                  accessibilityLabel={title ? `${title} poster` : 'Film poster'}
                  onError={() => setPosterFailed(true)}
                  style={[
                    styles.posterThumb,
                    {
                      backgroundColor: colors['skeleton/base'],
                      borderColor: colors['border/default'],
                    },
                  ]}
                />
              ) : null}
              <View style={styles.summaryDetails}>
                <Text variant="title-lg" color="text/primary">
                  {title ?? 'Your booking'}
                </Text>
                {showing ? (
                  <Text variant="body" color="text/secondary">
                    {showing}
                  </Text>
                ) : null}
                {cinemaScreenLine ? (
                  <Text variant="body" color="text/secondary">
                    {cinemaScreenLine}
                  </Text>
                ) : null}
                <Text variant="body" color="text/secondary" tabularNums>
                  {`${preview.seats.length} ${preview.seats.length === 1 ? 'seat' : 'seats'} · ${seatsLabel}`}
                </Text>
              </View>
            </View>

            <View style={[styles.card, cardSurfaceStyle, styles.priceCard]}>
              <View style={styles.priceRow}>
                <Text variant="body" color="text/secondary">
                  {ticketsLineLabel(preview.seats.length)}
                </Text>
                <Text variant="body" color="text/primary" tabularNums>
                  {preview.seatTotalFormatted}
                </Text>
              </View>
              <View style={styles.priceRow}>
                <Text variant="body" color="text/secondary">
                  Service fee
                </Text>
                <Text variant="body" color="text/primary" tabularNums>
                  {preview.feeFormatted}
                </Text>
              </View>
              <View style={[styles.divider, { backgroundColor: colors['border/default'] }]} />
              <View style={styles.priceRow}>
                <Text variant="label-lg" color="text/primary">
                  Total
                </Text>
                <Text variant="label-lg" color="text/primary" tabularNums>
                  {preview.totalFormatted}
                </Text>
              </View>
            </View>

            {notice ? (
              <View
                style={[
                  styles.noticeBox,
                  cardSurfaceStyle,
                  {
                    borderColor:
                      notice.tone === 'warning' ? colors['status/warning'] : colors['status/error'],
                  },
                ]}
              >
                {notice.badge ? <Badge tone={notice.tone} label={notice.badge} /> : null}
                <Text
                  variant="body"
                  color={notice.tone === 'warning' ? 'text/primary' : 'status/error'}
                >
                  {notice.message}
                </Text>
              </View>
            ) : null}
          </ScrollView>

          <View
            style={[
              styles.footer,
              {
                backgroundColor: colors['surface/overlay'],
                borderTopColor: colors['border/default'],
                paddingBottom: primitives['space/4'] + insets.bottom,
              },
            ]}
          >
            <Button
              variant="primary"
              fullWidth
              label={`Pay ${preview.totalFormatted}`}
              loading={paying}
              disabled={paying || cancelling}
              onPress={() => void onPay()}
            />
            <Button
              variant="text"
              fullWidth
              label="Change seats"
              loading={cancelling}
              disabled={paying || cancelling}
              onPress={() => void onChangeSeats()}
            />
          </View>
        </>
      ) : null}

      {phase === 'expired' ? (
        <EmptyState
          icon="info"
          headline="Your seats were released"
          body="The 10-minute hold ended before payment finished. Go back to choose seats again."
          actionLabel="Back to seats"
          onAction={leaveAfterExpiry}
        />
      ) : null}

      {phase === 'cancelled' ? (
        <EmptyState
          icon="info"
          headline="This showing was cancelled"
          body="Browse other showings to pick a different time."
          actionLabel="Back to home"
          onAction={goHome}
        />
      ) : null}

      {phase === 'confirming' && (confirmation.phase === 'checking' || confirmation.phase === 'succeeded') ? (
        <View style={[styles.body, { paddingBottom: primitives['space/4'] + insets.bottom }]}>
          <View style={styles.dots} aria-hidden>
            <View style={[styles.dot, { backgroundColor: colors['primary/default'] }]} />
            <View style={[styles.dot, { backgroundColor: colors['primary/default'] }]} />
            <View style={[styles.dot, { backgroundColor: colors['primary/default'] }]} />
          </View>
          <Text variant="title-lg" color="text/primary" accessibilityRole="header">
            Confirming your booking
          </Text>
          <Text variant="body" color="text/secondary">
            This usually takes a few seconds. Please keep the app open.
          </Text>
          <BookingCard title={title} showing={showing} seatsLabel={seatsLabel} total={total} />
        </View>
      ) : null}

      {phase === 'confirming' && confirmation.phase === 'refunded' ? (
        <EmptyState
          icon="info"
          headline={refund.headline}
          body={refund.body}
          actionLabel={refund.destination === 'seats' ? 'Back to seats' : 'Back to home'}
          onAction={refund.destination === 'seats' ? goBack : goHome}
        />
      ) : null}

      {phase === 'confirming' && confirmation.phase === 'failed' ? (
        <EmptyState
          icon="error"
          headline="Payment didn't go through"
          body="No charge was made. Go back and try again."
          actionLabel="Back to seats"
          onAction={goBack}
        />
      ) : null}

      {phase === 'confirming' && confirmation.phase === 'unconfirmed' ? (
        <View style={[styles.body, { paddingBottom: primitives['space/4'] + insets.bottom }]}>
          <Icon name="success" size="xl" color="status/success" />
          <Text variant="title-lg" color="text/primary" accessibilityRole="header">
            Your payment went through
          </Text>
          <Text variant="body" color="text/secondary">
            Confirmation is taking longer than usual. Your ticket will appear in Tickets as soon as it&apos;s ready.
            You don&apos;t need to pay again.
          </Text>
          <BookingCard title={title} showing={showing} seatsLabel={seatsLabel} total={total} />
          <View style={styles.confirmFooter}>
            <Button variant="primary" fullWidth label="Go to Tickets" onPress={goToTickets} />
            <Button variant="secondary" fullWidth label="Back to Home" onPress={goHome} />
          </View>
        </View>
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: primitives['space/2'],
    paddingHorizontal: primitives['space/4'],
    paddingTop: primitives['space/4'],
    paddingBottom: primitives['space/2'],
  },
  backButton: {
    width: primitives['size/touch-min'],
    height: primitives['size/touch-min'],
    borderRadius: primitives['radius/full'],
    alignItems: 'center',
    justifyContent: 'center',
  },
  titles: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: primitives['space/4'],
    paddingTop: primitives['space/4'],
    paddingBottom: primitives['space/6'],
    gap: primitives['space/4'],
  },
  body: {
    flex: 1,
    paddingHorizontal: primitives['space/4'],
    paddingTop: primitives['space/4'],
    gap: primitives['space/4'],
  },
  card: {
    padding: primitives['space/4'],
    borderRadius: primitives['radius/lg'],
    borderWidth: primitives['border-width/default'],
    gap: primitives['space/2'],
  },
  summaryCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: primitives['space/3'],
  },
  posterThumb: {
    width: primitives['size/thumb-width'],
    height: primitives['size/thumb-height'],
    borderRadius: primitives['radius/sm'],
    borderWidth: primitives['border-width/default'],
  },
  summaryDetails: {
    flex: 1,
    gap: primitives['space/1'],
  },
  priceCard: {
    gap: primitives['space/3'],
  },
  priceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: primitives['space/4'],
  },
  divider: {
    height: primitives['border-width/default'],
  },
  noticeBox: {
    padding: primitives['space/4'],
    borderRadius: primitives['radius/md'],
    borderWidth: primitives['border-width/default'],
    gap: primitives['space/2'],
    alignItems: 'flex-start',
  },
  footer: {
    borderTopWidth: primitives['border-width/default'],
    paddingHorizontal: primitives['space/4'],
    paddingTop: primitives['space/4'],
    gap: primitives['space/2'],
  },
  dots: {
    flexDirection: 'row',
    gap: primitives['space/1'],
  },
  dot: {
    width: primitives['space/2'],
    height: primitives['space/2'],
    borderRadius: primitives['radius/full'],
  },
  confirmFooter: {
    marginTop: 'auto',
    gap: primitives['space/3'],
  },
});
