import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { launchCamera } from 'react-native-image-picker';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  apiRequest,
  generateIdempotencyKey,
  resolveFileUrl,
} from '../../api/client';
import type { RoleKey } from '@field-sales/shared';

import { ROLE_LABELS } from '../admin/adminDesign';
import {
  ShopPhotoPill,
  ShopPhotosSheet,
  type ShopPhoto,
} from '../../components/ShopPhotosSheet';
import {
  cameraPermissionMessage,
  ensureCameraPermission,
} from '../../lib/permissions';
import { AccountMenu } from '../../components/AccountMenu';
import { ExecutiveBottomNav } from '../../components/ExecutiveBottomNav';
import type { ExecutiveStackParamList } from '../../navigation/RootNavigator';
import { DashedAction } from './DashedAction';
import {
  OutlineIcon,
  type IconShape,
} from '../../components/icons/OutlineIcon';
import { getCurrentPosition, locationFailureMessage } from '../../lib/location';
import {
  discard as discardHeld,
  discardRejected,
  logoutBlockedMessage,
  startOutboxSync,
  subscribeOutbox,
  sync as syncOutbox,
  type HeldSubmission,
} from '../../lib/outbox';
import { clearSession, getSession } from '../../lib/secureSession';

import {
  AMBER_ACCENT,
  BG,
  BLUE,
  BLUE_CHIP,
  BORDER,
  CHIP_NEUTRAL_BG,
  CHIP_PENDING_BG,
  CHIP_PENDING_FG,
  CHIP_PIN_MISSING_BG,
  CHIP_PIN_MISSING_FG,
  CHIP_PIN_OK_BG,
  CHIP_PIN_OK_FG,
  CHIP_VIOLET_BG,
  CHIP_VIOLET_FG,
  CONFIRM_BG,
  CONFIRM_BORDER,
  CONFIRM_INK,
  DANGER,
  ENDED_BG,
  ENDED_CHIP,
  ENDED_MUTED,
  INK,
  LOCKED_BG,
  LOCKED_INK,
  MUTED,
  ON_BLUE_MUTED,
  RUNNING_BG,
  RUNNING_BORDER,
  RUNNING_INK,
  TAB_TRACK,
  formatClock,
  formatDuration,
  formatHeaderDate,
  greetingFor,
} from './executiveDesign';

/**
 * PRD §4 screen 1.3 ("Today's beat"). Every hex value, dimension, radius and
 * SVG path below is taken verbatim from
 * `docs/ui-design/Field_Sales_Beat_App.html` board 1.3 (decode it with the
 * recipe in CLAUDE.md; uuid `20463df0-5cdd-44a1-bce2-f24ff89bf4c6`) — not
 * approximated from the NativeWind/Tailwind scale.
 *
 * The board drives all four states from one enum, and so does this screen:
 * not started → running → ending (an inline confirmation in the same card,
 * never a separate screen) → ended.
 *
 * Three parts of the board depend on features that do not exist yet and are
 * rendered with their honest empty value rather than hidden (research.md §8),
 * so the cards keep their shape when those features land: each row's history
 * chip reads "First visit"; the Revisit and Extra counts read zero; and the
 * closed card's Orders and No-order totals read zero.
 */

const ICON_REFRESH: IconShape[] = [
  { d: 'M20 11a8 8 0 1 0-2.3 5.7' },
  { d: 'M20 4v7h-7' },
];
const ICON_PLAY: IconShape[] = [
  { circle: [12, 12, 9] },
  { d: 'M10 8.5l6 3.5-6 3.5z' },
];
const ICON_STOP: IconShape[] = [{ rect: [7, 7, 10, 10, 2] }];
const ICON_LOCK: IconShape[] = [
  { rect: [5, 11, 14, 10, 2] },
  { d: 'M8 11V8a4 4 0 0 1 8 0v3' },
];
const ICON_WARN: IconShape[] = [
  { d: 'M12 3l10 18H2L12 3z' },
  { d: 'M12 10v5M12 18h.01' },
];

/** FR-007's cap, mirrored from the API's own `MAX_SHOP_PHOTOS`. */
const MAX_SHOP_PHOTOS = 3;

type BeatState = 'NOT_STARTED' | 'RUNNING' | 'ENDED';
type Tab = 'todo' | 'done' | 'all';

interface Stop {
  id: string;
  sequence: number;
  source: 'PLAN' | 'EXEC_EXTRA' | 'MANAGER_EXTRA';
  status: 'PENDING' | 'COMPLETED' | 'SKIPPED' | 'REVISIT';
  shop: {
    id: string;
    name: string;
    addressLine: string | null;
    // 006-visit-outcomes widened LocationStatus with PENDING_VERIFICATION —
    // the server has been able to return it since then and this type still
    // omitted it. 007-extra-shops makes it reachable for the first time: a
    // shop an executive created from the field waits for the Company
    // Admin's confirmation unless the company auto-approves. The routing
    // below already does the right thing with it (anything but APPROVED
    // goes to capture), so this is the type catching up with the server.
    pinStatus: 'NONE' | 'PENDING_VERIFICATION' | 'APPROVED';
    /** Same shape the admin directory carries — see `ShopPhotosSheet`. */
    photos: ShopPhoto[];
  };
  previousOutcome: string | null;
}

interface Assignment {
  id: string;
  businessDate: string;
  beatPlanName: string | null;
  state: BeatState;
  startedAt: string | null;
  endedAt: string | null;
  nearestShopName: string | null;
  counts: {
    total: number;
    pending: number;
    completed: number;
    revisit: number;
    extra: number;
    visited: number;
    orders: number;
    noOrder: number;
    notVisited: number;
  };
  stops: Stop[];
}

interface TodayResponse {
  assignment: Assignment | null;
  noBeatReason: 'NO_BEAT_PLAN' | 'NOT_A_WORKING_DAY' | null;
}

/** Only the field this screen needs from `GET /me` — the header greeting. */
interface MeResponse {
  name: string;
  /** `?thumb=1` variant — what the 44px `AccountMenu` avatar renders. */
  photoThumbUrl: string | null;
  /**
   * Read rather than assumed: this screen is registered on the ADMIN stack
   * too, for a Company Admin who runs a route themselves. The label used to
   * be hard-coded to `MARKETING_EXECUTIVE`, which told that admin they were
   * a Marketing Executive.
   */
  role: RoleKey;
}

export function TodaysBeatScreen() {
  const insets = useSafeAreaInsets();
  const navigation =
    useNavigation<
      NativeStackNavigationProp<ExecutiveStackParamList, 'TodaysBeat'>
    >();

  // 006-visit-outcomes: submissions held on the device waiting for a
  // connection. Shown so the executive can tell at a glance that work is
  // saved but not yet sent (FR-039).
  const [held, setHeld] = useState<HeldSubmission[]>([]);
  useEffect(() => subscribeOutbox(setHeld), []);
  /** Refused by the server, so no amount of reconnecting will send them. */
  const rejected = held.filter((item) => item.permanentlyRejected);
  useEffect(() => startOutboxSync(), []);

  const [data, setData] = useState<TodayResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('todo');
  const [confirmingEnd, setConfirmingEnd] = useState(false);
  const [name, setName] = useState<string | undefined>(undefined);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [role, setRole] = useState<RoleKey | null>(null);

  // Ticks once a minute so the elapsed time stays current. The value itself
  // is always derived from `startedAt`, never counted up — so backgrounding
  // the app and returning cannot drift it (SC-009).
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    // The stored session carries only the tokens and the role, so the
    // display name comes from /me — the same source the admin home uses.
    void apiRequest<MeResponse>('/me')
      .then((me) => {
        setName(me.name);
        setPhotoUrl(me.photoThumbUrl ? resolveFileUrl(me.photoThumbUrl) : null);
        setRole(me.role);
      })
      .catch(() => {
        // Best-effort: the greeting degrades to the time of day without a
        // name rather than blocking the screen, and the avatar falls back
        // to initials.
      });
  }, []);

  /**
   * The shop whose photos the sheet is showing — the SHOP id, not the stop,
   * and not the row itself: a refresh replaces every row object, and the
   * sheet has to keep showing the shop it was opened on.
   */
  const [photoSheetShopId, setPhotoSheetShopId] = useState<string | null>(null);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);

  /**
   * The design's two behaviours for the card pill (board "Shop list · tap
   * photo icon"): a shop WITH photos opens the sheet, a shop with none goes
   * straight to the camera, because opening an empty sheet only to press
   * its add tile is a step that buys nothing.
   */
  function openPhotos(stop: Stop): void {
    if (stop.shop.photos.length > 0) {
      setPhotoSheetShopId(stop.shop.id);
      return;
    }
    void addPhoto(stop.shop.id);
  }

  /**
   * Camera → `POST /shops/:id/photos` → reload the day, so the new photo is
   * on the row and in the sheet.
   *
   * **Not queued through the outbox**, unlike everything else this screen
   * sends. The queue exists for work an executive cannot redo — a visit, a
   * pin, an extra stop are each tied to a moment and a place — whereas a
   * photo of a shopfront can be taken again on the spot, and multipart
   * bodies are not what `outbox.ts` stores. So a failed upload says so and
   * the executive retries, rather than sitting in a queue claiming to be
   * saved.
   */
  async function addPhoto(shopId: string): Promise<void> {
    const permission = await ensureCameraPermission();
    if (permission !== 'GRANTED') {
      Alert.alert('Camera unavailable', cameraPermissionMessage(permission));
      return;
    }

    const result = await launchCamera({ mediaType: 'photo', quality: 0.8 });
    if (result.didCancel) {
      return;
    }
    if (result.errorCode) {
      Alert.alert(
        'Could not open the camera',
        result.errorMessage ?? 'Something went wrong. Please try again.',
      );
      return;
    }
    const asset = result.assets?.[0];
    if (!asset?.uri) {
      return;
    }

    setUploadingPhoto(true);
    try {
      const formData = new FormData();
      // SAFETY: the RN FormData file-descriptor shape — same as the admin
      // directory's upload; no RN-specific FormData types ship with this
      // project to express it more precisely.
      formData.append('photo', {
        uri: asset.uri,
        name: asset.fileName ?? 'photo.jpg',
        type: asset.type ?? 'image/jpeg',
      });
      await apiRequest(`/shops/${shopId}/photos`, {
        method: 'POST',
        body: formData,
        idempotencyKey: generateIdempotencyKey(),
      });
      await load();
      // Only after the first upload succeeds, so "tap the dashed pill"
      // reads as one action rather than two.
      setPhotoSheetShopId(shopId);
    } catch {
      Alert.alert(
        'Could not add the photo',
        'Check your connection and try again.',
      );
    } finally {
      setUploadingPhoto(false);
    }
  }

  // Whether a day is already on screen, read through a ref so `load` keeps a
  // stable identity. Deriving this from `data` instead would make `load`
  // change on every successful fetch, and `useFocusEffect` would then re-run
  // on each one — a fetch loop.
  const hasDataRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const result = await apiRequest<TodayResponse>('/assignments/today');
      setData(result);
      hasDataRef.current = true;
      setError(null);
      // A successful request is the only real evidence of a connection
      // (research.md §2) — so it is also the best moment to drain the queue.
      void syncOutbox();
    } catch (err) {
      // Keep whatever is already on screen. Stale data is never silently
      // presented as fresh — the message says the refresh failed — but it
      // beats blanking a day the executive is working from (FR-025).
      setError(
        hasDataRef.current
          ? 'Could not refresh. Showing the last loaded day.'
          : messageFor(err),
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const assignment = data?.assignment ?? null;
  /**
   * Resolved from the CURRENT day on every render: after an upload the day
   * is reloaded, and a sheet holding the old row would keep showing the
   * photo list as it was before the one just taken.
   */
  const photoSheetStop =
    assignment?.stops.find((stop) => stop.shop.id === photoSheetShopId) ?? null;
  const state: BeatState = assignment?.state ?? 'NOT_STARTED';
  const startedAt = assignment?.startedAt
    ? new Date(assignment.startedAt)
    : null;
  const endedAt = assignment?.endedAt ? new Date(assignment.endedAt) : null;

  async function runCommand(path: string): Promise<void> {
    if (!assignment) {
      return;
    }
    setBusy(true);
    // `fast`, not the default `precise`: start/end accuracy is recorded for
    // the manager and never judged, so the 12-second GPS attempt the precise
    // path leads with was buying nothing and was the whole reason Start beat
    // took 20 seconds. A visit submission still asks for `precise` — there
    // the fix is what `distanceMeters` is computed from.
    const fix = await getCurrentPosition('fast');
    if (!fix.ok) {
      // This handler serves both commands, so name the button the executive
      // is actually looking at rather than always saying "Start beat".
      setError(
        locationFailureMessage(
          fix.failure,
          path === 'start' ? 'Start beat' : 'End beat',
        ),
      );
      setBusy(false);
      return;
    }
    try {
      const updated = await apiRequest<Assignment>(
        `/assignments/${assignment.id}/${path}`,
        {
          method: 'POST',
          body: fix.position,
          idempotencyKey: generateIdempotencyKey(),
        },
      );
      setData({ assignment: updated, noBeatReason: null });
      setConfirmingEnd(false);
      setError(null);
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setBusy(false);
    }
  }

  /** Mirrors the admin home's logout: revoke server-side, then clear locally regardless. */
  async function handleLogout(): Promise<void> {
    // FR-041: logging out would strand submissions the executive believes
    // are saved, so the session is KEPT and they are told why.
    //
    // Only SENDABLE items hold the session. An item the server has already
    // refused outright (`permanentlyRejected`) will never be sent however
    // long the executive waits, so counting it here produced a dead end:
    // the message asks them to reconnect, reconnecting cannot help, and
    // there was no way out of the app. Those are surfaced by the strip
    // above, which now carries its own Dismiss.
    const waiting = held.filter((item) => !item.permanentlyRejected);
    if (waiting.length > 0) {
      setError(logoutBlockedMessage(waiting.length));
      return;
    }

    try {
      const session = await getSession();
      if (session) {
        await apiRequest('/auth/logout', {
          method: 'POST',
          body: { refreshToken: session.refreshToken },
        });
      }
    } catch {
      // Clear regardless — never strand the user looking logged in because
      // of a network error.
    } finally {
      // Nothing sendable is left — only items the server refused, which do
      // not belong to whoever signs in next on this phone.
      await discardRejected();
      await clearSession();
    }
  }

  const visible = (assignment?.stops ?? []).filter((stop) => {
    if (tab === 'all') return true;
    if (tab === 'done') return stop.status === 'COMPLETED';
    return stop.status !== 'COMPLETED';
  });

  const counts = assignment?.counts;
  const todoCount = counts ? counts.total - counts.completed : 0;
  const pendingNames = (assignment?.stops ?? [])
    .filter((s) => s.status === 'PENDING')
    .map((s) => s.shop.name);

  return (
    <View style={{ flex: 1, backgroundColor: BG }}>
      <ScrollView
        contentContainerStyle={{ paddingBottom: 84 + insets.bottom + 20 }}
        refreshControl={
          <RefreshControl
            onRefresh={() => {
              setRefreshing(true);
              void load();
            }}
            refreshing={refreshing}
          />
        }
        showsVerticalScrollIndicator={false}
      >
        <View
          style={{
            paddingTop: insets.top + 16,
            paddingHorizontal: 20,
            paddingBottom: 16,
            gap: 14,
          }}
        >
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
            }}
          >
            <View style={{ gap: 2, flexShrink: 1 }}>
              <Text style={{ fontSize: 14, color: MUTED, fontWeight: '500' }}>
                {formatHeaderDate(now)} · {greetingFor(now, name)}
              </Text>
              <Text style={{ fontSize: 30, fontWeight: '700', color: INK }}>
                Today&apos;s beat
              </Text>
            </View>

            <View
              style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}
            >
              <Pressable
                accessibilityLabel="Refresh assignment"
                onPress={() => void load()}
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: BORDER,
                  backgroundColor: '#FFFFFF',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <OutlineIcon color={INK} shapes={ICON_REFRESH} size={20} />
              </Pressable>

              <AccountMenu
                name={name}
                onLogoutPress={() => void handleLogout()}
                onProfilePress={() => navigation.navigate('Profile')}
                photoUrl={photoUrl}
                roleLabel={
                  role ? ROLE_LABELS[role] : ROLE_LABELS.MARKETING_EXECUTIVE
                }
                testIDPrefix="executive"
              />
            </View>
          </View>

          {loading && !data ? null : assignment === null ? (
            <NoBeatCard reason={data?.noBeatReason ?? null} />
          ) : state === 'ENDED' ? (
            <EndedCard
              assignment={assignment}
              endedAt={endedAt}
              startedAt={startedAt}
            />
          ) : (
            <>
              {state === 'NOT_STARTED' ? (
                <NotStartedCard
                  assignment={assignment}
                  busy={busy}
                  onStart={() => void runCommand('start')}
                />
              ) : (
                <RunningCard assignment={assignment} />
              )}

              {state === 'RUNNING' && !confirmingEnd ? (
                <RunningStrip
                  nearestShopName={assignment.nearestShopName}
                  now={now}
                  onEnd={() => setConfirmingEnd(true)}
                  startedAt={startedAt}
                />
              ) : null}

              {state === 'RUNNING' && confirmingEnd ? (
                <EndConfirmation
                  busy={busy}
                  now={now}
                  onCancel={() => setConfirmingEnd(false)}
                  onConfirm={() => void runCommand('end')}
                  pendingNames={pendingNames}
                />
              ) : null}
            </>
          )}

          {assignment ? (
            <View
              style={{
                flexDirection: 'row',
                gap: 4,
                padding: 4,
                borderRadius: 12,
                backgroundColor: TAB_TRACK,
              }}
            >
              <FilterTab
                active={tab === 'todo'}
                label={`To do · ${todoCount}`}
                onPress={() => setTab('todo')}
              />
              <FilterTab
                active={tab === 'done'}
                label={`Done · ${counts?.completed ?? 0}`}
                onPress={() => setTab('done')}
              />
              <FilterTab
                active={tab === 'all'}
                label={`All · ${counts?.total ?? 0}`}
                onPress={() => setTab('all')}
              />
            </View>
          ) : null}
        </View>

        <View style={{ paddingHorizontal: 20, gap: 10 }}>
          {error ? (
            <Text style={{ fontSize: 13, color: DANGER, paddingHorizontal: 4 }}>
              {error}
            </Text>
          ) : null}

          {loading && !data ? (
            <View style={{ paddingVertical: 60, alignItems: 'center' }}>
              <ActivityIndicator testID="todays-beat-loading" />
            </View>
          ) : null}

          {held.length > 0 ? (
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 10,
                paddingVertical: 11,
                paddingHorizontal: 14,
                borderRadius: 14,
                backgroundColor: RUNNING_BG,
                borderWidth: 1,
                borderColor: RUNNING_BORDER,
              }}
            >
              <Text style={{ fontSize: 13, color: RUNNING_INK, flexShrink: 1 }}>
                {rejected.length > 0
                  ? `${rejected.length} submission${rejected.length === 1 ? '' : 's'} could not be saved — ${rejected[0]?.lastError ?? ''}`
                  : waitingLabel(held)}
              </Text>
              {rejected.length > 0 ? (
                /*
                  FR-040 surfaces a refused submission; this is the way out
                  of it. Only ever offered for items the SERVER refused —
                  nothing is pending for them, so discarding loses no work
                  that could still have been sent. Items still waiting for
                  a connection have no Dismiss, and must not.
                */
                <Pressable
                  accessibilityLabel="Dismiss the submissions that could not be saved"
                  onPress={() => {
                    void Promise.all(
                      rejected.map((item) => discardHeld(item.id)),
                    );
                  }}
                  style={{ paddingVertical: 4, paddingHorizontal: 8 }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: '700',
                      color: RUNNING_INK,
                    }}
                  >
                    Dismiss
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {assignment && state === 'NOT_STARTED' ? (
            <LockedStrip text="Start the beat to record visits and add extra shops." />
          ) : null}

          {/*
            007-extra-shops, FR-001. Board 1.3 draws this under
            `<sc-if value="{{active}}">` in exactly this slot — the one that
            holds the locked strip for NOT_STARTED and ENDED — NOT beside
            "End beat" in the running strip. The RUNNING case rendered
            nothing here before; this is the gap the slice fills.
          */}
          {assignment && state === 'RUNNING' ? (
            <DashedAction
              label="Add extra shop to today"
              onPress={() =>
                navigation.navigate('AddExtraShop', {
                  assignmentId: assignment.id,
                  beatPlanName: assignment.beatPlanName,
                  totalStopsToday: assignment.counts.total,
                })
              }
            />
          ) : null}

          {assignment && state === 'ENDED' ? (
            <LockedStrip text="Beat ended for today. Your list starts again tomorrow morning." />
          ) : null}

          {assignment && visible.length === 0 ? (
            <View style={{ alignItems: 'center', paddingVertical: 40 }}>
              <Text style={{ fontSize: 14, color: MUTED }}>
                {tab === 'done' ? 'Nothing completed yet.' : 'Nothing here.'}
              </Text>
            </View>
          ) : null}

          {visible.map((stop) => (
            <StopRow
              key={stop.id}
              locked={state !== 'RUNNING'}
              onPress={() => {
                if (state !== 'RUNNING') {
                  return;
                }
                // FR-001: a shop with no saved location goes to capture, not
                // to the outcome path — recording there is impossible until
                // the pin exists.
                if (stop.shop.pinStatus === 'APPROVED') {
                  navigation.navigate('ShopVisit', { stopId: stop.id });
                } else {
                  navigation.navigate('CaptureShopPin', {
                    stopId: stop.id,
                    shopId: stop.shop.id,
                    shopName: stop.shop.name,
                    shopCode: stop.shop.id.slice(0, 8),
                    addressLine: stop.shop.addressLine,
                    maxAccuracyMeters: 20,
                  });
                }
              }}
              onPhotoPress={() => openPhotos(stop)}
              stop={stop}
              uploadingPhoto={uploadingPhoto}
            />
          ))}
        </View>
      </ScrollView>

      {photoSheetStop ? (
        <ShopPhotosSheet
          canAddPhoto={photoSheetStop.shop.photos.length < MAX_SHOP_PHOTOS}
          onAddPhoto={() => void addPhoto(photoSheetStop.shop.id)}
          onClose={() => setPhotoSheetShopId(null)}
          photos={photoSheetStop.shop.photos}
          shopCode={photoSheetStop.shop.id.slice(0, 8)}
          shopName={photoSheetStop.shop.name}
          visible
        />
      ) : null}

      <ExecutiveBottomNav
        active="Today"
        bottomInset={insets.bottom}
        // 008-my-visits / 009-my-totals: both boards are built, so these
        // tabs navigate instead of raising the "coming in a later update"
        // alert — which no longer exists.
        onMyTotalsPress={() => navigation.navigate('MyTotals')}
        onMyVisitsPress={() => navigation.navigate('MyVisits')}
        onTodayPress={() => void load()}
      />
    </View>
  );
}

function NotStartedCard({
  assignment,
  busy,
  onStart,
}: {
  assignment: Assignment;
  busy: boolean;
  onStart: () => void;
}) {
  const { counts } = assignment;
  const planned = counts.total - counts.extra;
  return (
    <View
      style={{
        backgroundColor: BLUE,
        borderRadius: 18,
        padding: 16,
        gap: 14,
      }}
    >
      <View
        style={{
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: 10,
        }}
      >
        <View style={{ gap: 2, flexShrink: 1 }}>
          <Text style={{ fontSize: 13, color: ON_BLUE_MUTED }}>Beat plan</Text>
          <Text style={{ fontSize: 19, fontWeight: '700', color: '#FFFFFF' }}>
            {assignment.beatPlanName ?? 'Today'}
          </Text>
          <Text style={{ fontSize: 12, color: ON_BLUE_MUTED }}>
            {counts.total} stops today · {planned} planned + {counts.extra}{' '}
            extra
          </Text>
        </View>
        <Chip bg={BLUE_CHIP} fg="#FFFFFF" label="Not started" />
      </View>

      <Pressable
        accessibilityLabel="Start beat"
        disabled={busy}
        onPress={onStart}
        style={{
          height: 54,
          borderRadius: 14,
          backgroundColor: '#FFFFFF',
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          opacity: busy ? 0.6 : 1,
        }}
      >
        <OutlineIcon
          color={BLUE}
          shapes={ICON_PLAY}
          size={20}
          strokeWidth={2}
        />
        <Text style={{ fontSize: 17, fontWeight: '700', color: BLUE }}>
          {busy ? 'Starting…' : 'Start beat'}
        </Text>
      </Pressable>

      <Text style={{ fontSize: 12, color: ON_BLUE_MUTED, lineHeight: 17 }}>
        Your location and the time are saved when you start. Visits can be
        recorded only after the beat starts.
      </Text>
    </View>
  );
}

function RunningCard({ assignment }: { assignment: Assignment }) {
  const { counts } = assignment;
  const planned = counts.total - counts.extra;
  const pct = counts.total === 0 ? 0 : (counts.completed / counts.total) * 100;
  return (
    <View
      style={{ backgroundColor: BLUE, borderRadius: 18, padding: 16, gap: 12 }}
    >
      <View
        style={{
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'baseline',
        }}
      >
        <View style={{ gap: 2, flexShrink: 1 }}>
          <Text style={{ fontSize: 13, color: ON_BLUE_MUTED }}>Beat plan</Text>
          <Text style={{ fontSize: 19, fontWeight: '700', color: '#FFFFFF' }}>
            {assignment.beatPlanName ?? 'Today'}
          </Text>
          <Text
            style={{ fontSize: 12, color: AMBER_ACCENT, fontWeight: '600' }}
          >
            {planned} planned + {counts.extra} extra
          </Text>
        </View>
        <Text style={{ fontSize: 28, fontWeight: '700', color: '#FFFFFF' }}>
          {counts.completed}
          <Text style={{ fontSize: 16, color: ON_BLUE_MUTED }}>
            /{counts.total}
          </Text>
        </Text>
      </View>

      <View
        style={{
          height: 8,
          borderRadius: 999,
          backgroundColor: BLUE_CHIP,
          overflow: 'hidden',
        }}
      >
        <View
          style={{
            width: `${pct}%`,
            height: 8,
            backgroundColor: AMBER_ACCENT,
            borderRadius: 999,
          }}
        />
      </View>

      <View style={{ flexDirection: 'row', gap: 6 }}>
        <Stat label="Pending" value={counts.pending} />
        <Stat label="Completed" value={counts.completed} />
        <Stat label="Revisit" value={counts.revisit} />
        <Stat label="Extra" value={counts.extra} />
      </View>
    </View>
  );
}

function RunningStrip({
  startedAt,
  now,
  nearestShopName,
  onEnd,
}: {
  startedAt: Date | null;
  now: Date;
  nearestShopName: string | null;
  onEnd: () => void;
}) {
  const elapsed = startedAt
    ? formatDuration(now.getTime() - startedAt.getTime())
    : '';
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingVertical: 8,
        paddingLeft: 14,
        paddingRight: 10,
        borderRadius: 14,
        backgroundColor: RUNNING_BG,
        borderWidth: 1,
        borderColor: RUNNING_BORDER,
      }}
    >
      <View
        style={{
          width: 10,
          height: 10,
          borderRadius: 5,
          backgroundColor: BLUE,
        }}
      />
      <View style={{ flexGrow: 1, flexShrink: 1 }}>
        <Text style={{ fontSize: 13, fontWeight: '700', color: RUNNING_INK }}>
          Beat running ·{' '}
          <Text style={{ fontFamily: 'monospace' }}>{elapsed}</Text>
        </Text>
        <Text style={{ fontSize: 12, color: '#3A4353' }}>
          Started{' '}
          <Text style={{ fontFamily: 'monospace' }}>
            {startedAt ? formatClock(startedAt) : '--:--'}
          </Text>
          {nearestShopName ? ` at ${nearestShopName}` : ''}
        </Text>
      </View>
      <Pressable
        accessibilityLabel="End beat"
        onPress={onEnd}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
          height: 40,
          paddingHorizontal: 14,
          borderRadius: 10,
          borderWidth: 1.5,
          borderColor: INK,
          backgroundColor: '#FFFFFF',
        }}
      >
        <OutlineIcon color={INK} shapes={ICON_STOP} size={16} strokeWidth={2} />
        <Text style={{ fontSize: 14, fontWeight: '700', color: INK }}>
          End beat
        </Text>
      </Pressable>
    </View>
  );
}

/** FR-018: the confirmation lives inline in the same card, never on a separate screen. */
function EndConfirmation({
  now,
  pendingNames,
  busy,
  onCancel,
  onConfirm,
}: {
  now: Date;
  pendingNames: string[];
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const named = pendingNames.slice(0, 3).join(', ');
  const extra =
    pendingNames.length > 3 ? ` and ${pendingNames.length - 3} more` : '';
  return (
    <View
      style={{
        gap: 10,
        paddingVertical: 12,
        paddingHorizontal: 14,
        borderRadius: 14,
        backgroundColor: CONFIRM_BG,
        borderWidth: 1,
        borderColor: CONFIRM_BORDER,
      }}
    >
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <OutlineIcon color={CONFIRM_INK} shapes={ICON_WARN} size={20} />
        <Text
          style={{
            fontSize: 13,
            lineHeight: 20,
            color: CONFIRM_INK,
            flexShrink: 1,
          }}
        >
          End the beat at{' '}
          <Text style={{ fontFamily: 'monospace' }}>{formatClock(now)}</Text>?
          {pendingNames.length > 0 ? (
            <Text>
              {' '}
              <Text style={{ fontWeight: '700' }}>
                {pendingNames.length} shop
                {pendingNames.length === 1 ? ' is' : 's are'} still pending
              </Text>{' '}
              — {named}
              {extra} will be recorded as not visited today.
            </Text>
          ) : null}{' '}
          No more visits can be added.
        </Text>
      </View>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Pressable
          disabled={busy}
          onPress={onCancel}
          style={{
            flex: 1,
            height: 44,
            borderRadius: 11,
            borderWidth: 1.5,
            borderColor: '#CBD2DD',
            backgroundColor: '#FFFFFF',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Text style={{ fontSize: 15, fontWeight: '600', color: INK }}>
            Keep going
          </Text>
        </Pressable>
        <Pressable
          disabled={busy}
          onPress={onConfirm}
          style={{
            flex: 1,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 7,
            height: 44,
            borderRadius: 11,
            backgroundColor: INK,
            opacity: busy ? 0.6 : 1,
          }}
        >
          <OutlineIcon
            color="#FFFFFF"
            shapes={ICON_STOP}
            size={16}
            strokeWidth={2}
          />
          <Text style={{ fontSize: 15, fontWeight: '700', color: '#FFFFFF' }}>
            {busy ? 'Ending…' : 'End beat'}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function EndedCard({
  assignment,
  startedAt,
  endedAt,
}: {
  assignment: Assignment;
  startedAt: Date | null;
  endedAt: Date | null;
}) {
  const { counts } = assignment;
  const duration =
    startedAt && endedAt
      ? formatDuration(endedAt.getTime() - startedAt.getTime())
      : '';
  return (
    <View
      style={{
        backgroundColor: ENDED_BG,
        borderRadius: 18,
        padding: 16,
        gap: 12,
      }}
    >
      <View
        style={{
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: 10,
        }}
      >
        <View style={{ gap: 2, flexShrink: 1 }}>
          <Text style={{ fontSize: 13, color: ENDED_MUTED }}>
            {assignment.beatPlanName ?? 'Today'}
          </Text>
          <Text style={{ fontSize: 20, fontWeight: '700', color: '#FFFFFF' }}>
            Beat ended
          </Text>
          <Text
            style={{
              fontFamily: 'monospace',
              fontSize: 12,
              color: ENDED_MUTED,
            }}
          >
            {startedAt ? formatClock(startedAt) : '--:--'} →{' '}
            {endedAt ? formatClock(endedAt) : '--:--'} · {duration}
          </Text>
        </View>
        <Chip bg={ENDED_CHIP} fg="#FFFFFF" label="Closed" />
      </View>
      <View style={{ flexDirection: 'row', gap: 6 }}>
        <Stat label="Visited" muted={ENDED_MUTED} value={counts.visited} />
        <Stat label="Orders" muted={ENDED_MUTED} value={counts.orders} />
        <Stat label="No order" muted={ENDED_MUTED} value={counts.noOrder} />
        <Stat
          label="Not visited"
          muted={ENDED_MUTED}
          value={counts.notVisited}
        />
      </View>
    </View>
  );
}

/** FR-008: the two reasons must be distinguishable — they call for different actions. */
function NoBeatCard({
  reason,
}: {
  reason: 'NO_BEAT_PLAN' | 'NOT_A_WORKING_DAY' | null;
}) {
  const copy =
    reason === 'NOT_A_WORKING_DAY'
      ? {
          title: 'No beat today',
          body: 'Today is not a working day on your beat plan. Your list starts again on your next working day.',
        }
      : {
          title: 'No beat plan yet',
          body: 'You have not been assigned an active beat plan. Ask your administrator to set one up.',
        };
  return (
    <View
      style={{
        backgroundColor: '#FFFFFF',
        borderRadius: 18,
        padding: 16,
        gap: 6,
        borderWidth: 1,
        borderColor: BORDER,
      }}
    >
      <Text style={{ fontSize: 19, fontWeight: '700', color: INK }}>
        {copy.title}
      </Text>
      <Text style={{ fontSize: 13, color: MUTED, lineHeight: 19 }}>
        {copy.body}
      </Text>
    </View>
  );
}

function StopRow({
  stop,
  locked,
  onPress,
  onPhotoPress,
  uploadingPhoto,
}: {
  stop: Stop;
  locked: boolean;
  onPress: () => void;
  onPhotoPress: () => void;
  /** Dims the pill while an upload is in flight, so a second tap is visibly pointless. */
  uploadingPhoto: boolean;
}) {
  const isExtra = stop.source !== 'PLAN';
  const statusChip =
    stop.status === 'REVISIT' || isExtra
      ? { bg: CHIP_VIOLET_BG, fg: CHIP_VIOLET_FG }
      : { bg: CHIP_PENDING_BG, fg: CHIP_PENDING_FG };
  const statusLabel = isExtra
    ? 'Extra'
    : stop.status === 'REVISIT'
      ? 'Revisit'
      : stop.status === 'COMPLETED'
        ? 'Done'
        : 'Pending';
  const pinOk = stop.shop.pinStatus === 'APPROVED';

  return (
    <Pressable
      disabled={locked}
      onPress={onPress}
      style={{
        flexDirection: 'row',
        gap: 12,
        padding: 14,
        backgroundColor: '#FFFFFF',
        borderRadius: 16,
        borderWidth: 1,
        borderColor: BORDER,
        opacity: locked ? 0.75 : 1,
      }}
    >
      <View
        style={{
          width: 34,
          height: 34,
          borderRadius: 10,
          backgroundColor: CHIP_NEUTRAL_BG,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Text style={{ fontSize: 15, fontWeight: '700', color: INK }}>
          {isExtra ? 'EX' : String(stop.sequence + 1).padStart(2, '0')}
        </Text>
      </View>

      <View style={{ flexGrow: 1, flexShrink: 1, gap: 6 }}>
        <View
          style={{
            flexDirection: 'row',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <Text
            numberOfLines={1}
            style={{
              fontSize: 16,
              fontWeight: '700',
              color: INK,
              flexShrink: 1,
            }}
          >
            {stop.shop.name}
          </Text>
          <Chip bg={statusChip.bg} fg={statusChip.fg} label={statusLabel} />
        </View>

        <Text numberOfLines={1} style={{ fontSize: 13, color: MUTED }}>
          {stop.shop.addressLine ?? ''}
        </Text>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <View
            style={{
              flexDirection: 'row',
              gap: 6,
              flexWrap: 'wrap',
              flexShrink: 1,
            }}
          >
            <Chip
              bg={pinOk ? CHIP_PIN_OK_BG : CHIP_PIN_MISSING_BG}
              fg={pinOk ? CHIP_PIN_OK_FG : CHIP_PIN_MISSING_FG}
              label={pinOk ? 'Pin saved' : 'No pin yet — capture first'}
            />
            {/* Until visit history exists this is always the design's own
                "First visit" wording, which is literally true today. */}
            <Chip
              bg={CHIP_NEUTRAL_BG}
              fg="#3A4353"
              label={stop.previousOutcome ?? 'First visit'}
            />
          </View>
          {/*
            The design's photo pill, on the trailing edge of the card's last
            row exactly as board "Shop list · tap photo icon" places it —
            filled with a count when the shop has photos, dashed "+ Photo"
            when it has none.

            Deliberately live even when the row is `locked`. The row is
            disabled outside a RUNNING beat because an OUTCOME cannot be
            recorded then; a photo of a shopfront is not an outcome, carries
            no measurement, and an executive who walks past a shop before
            starting the beat should still be able to add one.
          */}
          <View style={{ opacity: uploadingPhoto ? 0.5 : 1 }}>
            <ShopPhotoPill
              count={stop.shop.photos.length}
              onPress={onPhotoPress}
              shopName={stop.shop.name}
            />
          </View>
        </View>
      </View>
    </Pressable>
  );
}

/**
 * The waiting-to-sync strip's copy.
 *
 * 007-extra-shops: the queue can now hold an extra-shop add as well as a
 * visit and a pin, so the strip names what is actually waiting. A queued add
 * matters to the executive for a reason a queued visit does not — the stop
 * does not exist on today's list yet and cannot be opened until it syncs,
 * because the id a visit is recorded against is the server's (FR-023/FR-024,
 * research.md §9). Saying "N visits" when a shop is waiting would hide that.
 */
function waitingLabel(held: HeldSubmission[]): string {
  const shops = held.filter((item) => item.kind === 'STOP').length;
  const others = held.length - shops;
  const parts: string[] = [];
  if (others > 0) {
    parts.push(`${others} visit${others === 1 ? '' : 's'}`);
  }
  if (shops > 0) {
    parts.push(`${shops} extra shop${shops === 1 ? '' : 's'}`);
  }
  const subject = parts.join(' and ');
  const tail =
    shops > 0
      ? ' They are saved on your phone. An extra shop can be opened once it has synced.'
      : ' They are saved on your phone.';
  return `${subject} waiting to sync.${tail}`;
}

function LockedStrip({ text }: { text: string }) {
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingVertical: 11,
        paddingHorizontal: 14,
        borderRadius: 14,
        backgroundColor: LOCKED_BG,
      }}
    >
      <OutlineIcon color={LOCKED_INK} shapes={ICON_LOCK} size={18} />
      <Text
        style={{
          fontSize: 13,
          lineHeight: 18,
          color: LOCKED_INK,
          flexShrink: 1,
        }}
      >
        {text}
      </Text>
    </View>
  );
}

function FilterTab({
  active,
  label,
  onPress,
}: {
  active: boolean;
  label: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={{
        flex: 1,
        height: 38,
        borderRadius: 10,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: active ? '#FFFFFF' : 'transparent',
      }}
    >
      <Text
        style={{ fontSize: 14, fontWeight: '600', color: active ? INK : MUTED }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function Stat({
  value,
  label,
  muted = ON_BLUE_MUTED,
}: {
  value: number;
  label: string;
  muted?: string;
}) {
  return (
    <View style={{ flex: 1 }}>
      <Text style={{ fontSize: 17, fontWeight: '700', color: '#FFFFFF' }}>
        {value}
      </Text>
      <Text style={{ fontSize: 12, color: muted }}>{label}</Text>
    </View>
  );
}

function Chip({ label, bg, fg }: { label: string; bg: string; fg: string }) {
  return (
    <View
      style={{
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        backgroundColor: bg,
      }}
    >
      <Text style={{ fontSize: 12, fontWeight: '600', color: fg }}>
        {label}
      </Text>
    </View>
  );
}

function messageFor(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return 'Something went wrong at our end. Try again in a moment.';
}
