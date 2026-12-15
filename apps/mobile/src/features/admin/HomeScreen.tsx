import { useEffect, useState } from 'react';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { RoleKey, UserStatus } from '@field-sales/shared';

import { apiRequest, resolveFileUrl } from '../../api/client';
import { AccountMenu } from '../../components/AccountMenu';
import { AdminBottomNav } from '../../components/AdminBottomNav';
import {
  OutlineIcon,
  type IconShape,
} from '../../components/icons/OutlineIcon';
import { clearSession, getSession } from '../../lib/secureSession';
import type { AdminStackParamList } from '../../navigation/RootNavigator';
import {
  BG,
  BLUE,
  BORDER,
  INK,
  MUTED,
  ROLE_LABELS,
  comingSoon,
} from './adminDesign';
import { formatAmount } from './salaryFormat';

/**
 * PRD §4 screen 4.1 ("Company admin · Home"). Layout/colors/icons below are
 * taken verbatim from `docs/ui-design/Field_Sales_Beat_App.html` §4.1 — see
 * that board for the source of every hex value and SVG path here.
 *
 * Tiles are retired from the "coming soon" alert one slice at a time as
 * their backend lands — masters, shops, beat plans and, as of
 * 012-monthly-salary-run, Salary. Reports is the one still unbuilt.
 * "Users & roles" shows a real count from `GET /users`; "Company settings"
 * shows the fixed architecture defaults every company is created with
 * (`CompanySettings`'s `@default(...)`s) since no endpoint exists yet to
 * change them, so these values are accurate today, not placeholders.
 *
 * The "Today's assignments" banner reads `GET /assignments/today` and opens
 * the admin's OWN beat — the executive's screen, which a Company Admin may
 * now run (see `AdminStackParamList`'s beat block). It used to be a
 * "coming soon" alert under a line that always read "Beat plans not set up
 * yet".
 *
 * What is left unbuilt — Reports, and editing company settings — stays an
 * honest "coming soon": matching the design's exact shape and colour, but
 * never showing an invented number for a module that does not exist yet.
 */

/** contracts/me.md's exact `GET /me` response shape. */
/**
 * Only what the banner renders from `GET /assignments/today` — the executive's
 * own screen reads the whole thing, including every stop.
 */
interface TodayBeatResponse {
  assignment: {
    beatPlanName: string | null;
    state: 'NOT_STARTED' | 'RUNNING' | 'ENDED';
    counts: { total: number; completed: number };
  } | null;
  noBeatReason: 'NO_BEAT_PLAN' | 'NOT_A_WORKING_DAY' | null;
}

interface MeResponse {
  id: string;
  name: string;
  email: string | null;
  username: string | null;
  role: RoleKey;
  companyId: string | null;
  status: UserStatus;
  photoUrl: string | null;
  /** `?thumb=1` variant — what the 44px `AccountMenu` avatar renders. */
  photoThumbUrl: string | null;
  permissions: string[];
  company: { code: string; name: string; timezone: string } | null;
}

interface UsersListResponse {
  items: Array<{ status: UserStatus }>;
  nextCursor: string | null;
}

interface ShopsListResponse {
  items: Array<{ pinStatus: 'NONE' | 'APPROVED' | 'PENDING_VERIFICATION' }>;
  nextCursor: string | null;
  /** Server-counted; see `shops.service.ts`'s `list`. */
  total: number;
  noPinTotal: number;
}

interface BeatPlansListResponse {
  items: Array<{ executive: { id: string; name: string } | null }>;
  nextCursor: string | null;
}

/** 004-brands-reasons-crud: `/brands` and `/reasons` share one shape and, unlike the three above, carry no `nextCursor` — both are deliberately unpaginated (contracts/masters.md). */
/** 012-monthly-salary-run: only the fields the tile's subtitle needs. */
interface SalaryRunSummaryResponse {
  period: { label: string };
  run: { status: 'DRAFT' | 'FINALISED'; version: number } | null;
}

/** 013-salary-advances: only the fields the tile's subtitle needs. */
interface AdvancesSummaryResponse {
  companyOutstanding: string;
  employeesWithOutstanding: number;
}

interface MastersListResponse {
  items: Array<{ id: string }>;
}

type HomeNavigationProp = NativeStackNavigationProp<
  AdminStackParamList,
  'Home'
>;

const ICON_USERS: IconShape[] = [
  { circle: [9, 8, 3.5] },
  {
    d: 'M2.5 20c1-3.5 3.5-5 6.5-5s5.5 1.5 6.5 5M16 4.5a3.5 3.5 0 0 1 0 7M18 15c2 .6 3.2 2.2 3.8 5',
  },
];
const ICON_BEAT_PLANS: IconShape[] = [
  { circle: [6, 18, 2.5] },
  { circle: [18, 6, 2.5] },
  { d: 'M8.5 18H15a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h6.5' },
];
const ICON_SHOPS: IconShape[] = [
  { d: 'M3 9l1.5-5h15L21 9M3 9h18M3 9v11h18V9M9 20v-6h6v6' },
];
const ICON_MASTERS: IconShape[] = [
  { d: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01' },
];
const ICON_SALARY: IconShape[] = [{ d: 'M7 4h10M7 9h10M7 4c5 0 5 5 0 5l7 11' }];
const ICON_REPORTS: IconShape[] = [{ d: 'M4 20V10M10 20V4M16 20v-7M22 20H2' }];
/**
 * Advances: the Salary rupee with an outgoing arrow under it — money leaving
 * ahead of the month, which is exactly what an advance is. Deliberately a
 * variation on ICON_SALARY rather than a new shape, because the two tiles
 * are the same subject seen from different ends.
 */
const ICON_ADVANCES: IconShape[] = [
  { d: 'M6 4h9M6 8h9M6 4c4 0 4 4 0 4l5 7' },
  { d: 'M15 17h6M18 14l3 3-3 3' },
];
/** The calendar-with-a-tick from `ManagerBottomNav`'s own Attendance item, so the two entrances to the same sheet look like the same thing. */
const ICON_ATTENDANCE: IconShape[] = [
  { rect: [3, 5, 18, 16, 2] },
  { d: 'M3 10h18M8 3v4M16 3v4M9 15l2 2 4-4' },
];
const ICON_ARROW: IconShape[] = [{ d: 'M9 6l6 6-6 6' }];

interface TileProps {
  icon: IconShape[];
  title: string;
  subtitle: string;
  subtitleColor?: string;
  onPress: () => void;
}

function Tile({ icon, title, subtitle, subtitleColor, onPress }: TileProps) {
  return (
    <Pressable
      onPress={onPress}
      style={{
        flexBasis: '48%',
        flexGrow: 1,
        backgroundColor: '#FFFFFF',
        borderWidth: 1,
        borderColor: BORDER,
        borderRadius: 16,
        padding: 12,
        gap: 8,
        minHeight: 96,
      }}
    >
      <View
        style={{
          width: 34,
          height: 34,
          borderRadius: 10,
          backgroundColor: '#E3EBFC',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <OutlineIcon color={BLUE} shapes={icon} size={18} />
      </View>
      <Text style={{ fontSize: 15, fontWeight: '700', color: INK }}>
        {title}
      </Text>
      <Text style={{ fontSize: 12, color: subtitleColor ?? MUTED }}>
        {subtitle}
      </Text>
    </Pressable>
  );
}

export function HomeScreen() {
  const navigation = useNavigation<HomeNavigationProp>();
  const insets = useSafeAreaInsets();
  const [me, setMe] = useState<MeResponse | null>(null);
  /** Today's own beat, for the banner. Null until it loads, or if it fails. */
  const [todayBeat, setTodayBeat] = useState<TodayBeatResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loggingOut, setLoggingOut] = useState(false);
  const [userCounts, setUserCounts] = useState<{
    active: number;
    inactive: number;
  } | null>(null);
  const [shopCounts, setShopCounts] = useState<{
    total: number;
    withoutPin: number;
  } | null>(null);
  const [beatPlanCounts, setBeatPlanCounts] = useState<{
    total: number;
    unassigned: number;
  } | null>(null);
  const [masterCounts, setMasterCounts] = useState<{
    brands: number;
    reasons: number;
  } | null>(null);
  // 012-monthly-salary-run. The period comes from the SERVER — asking the
  // device which month is "last month" would make the tile disagree with
  // the screen it opens whenever a timezone boundary is near (FR-002).
  const [salarySummary, setSalarySummary] = useState<{
    label: string;
    status: 'DRAFT' | 'FINALISED' | null;
    version: number | null;
  } | null>(null);

  // 013-salary-advances. The company-wide outstanding, counted by the server
  // across every employee — never summed from a page of rows.
  const [advancesSummary, setAdvancesSummary] = useState<{
    outstanding: string;
    employees: number;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;

    void apiRequest<MeResponse>('/me')
      .then((data) => {
        if (!cancelled) {
          setMe(data);
        }
      })
      .catch(() => {
        // A failed /me call here is almost always the API client's own
        // refresh-retry interceptor having already cleared the session
        // store on an unrecoverable 401 — RootNavigator is about to swap
        // back to Sign In on its own (subscribeSession()), so there is
        // nothing useful to show the user in the moment before that
        // happens.
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    // Best-effort — the "Users & roles" tile's count, not the screen's
    // primary data. Up to 100 users (the API's max `limit`), counted by
    // status client-side; there is no dedicated count endpoint and this
    // slice's company scale doesn't warrant building one yet.
    void apiRequest<UsersListResponse>('/users?limit=100')
      .then((result) => {
        if (cancelled) {
          return;
        }
        const active = result.items.filter((u) => u.status === 'ACTIVE').length;
        const inactive = result.items.length - active;
        setUserCounts({ active, inactive });
      })
      .catch(() => {
        // Leave userCounts null — the tile falls back to a neutral subtitle.
      });

    // The "Shops" tile's count. `limit=1` because nothing here reads the
    // rows — `GET /shops` now returns server-side `total`/`noPinTotal`, so
    // this no longer fetches 100 shops to count them, and no longer reports
    // "100 shops" for a company that has more.
    void apiRequest<ShopsListResponse>('/shops?limit=1')
      .then((result) => {
        if (cancelled) {
          return;
        }
        setShopCounts({ total: result.total, withoutPin: result.noPinTotal });
      })
      .catch(() => {
        // Leave shopCounts null — the tile falls back to a neutral subtitle.
      });

    // Best-effort — the "Beat plans" tile's count, same posture as
    // shopCounts above (up to 100 plans, counted client-side, no dedicated
    // count endpoint).
    void apiRequest<BeatPlansListResponse>('/beat-plans?limit=100')
      .then((result) => {
        if (cancelled) {
          return;
        }
        const unassigned = result.items.filter(
          (p) => p.executive === null,
        ).length;
        setBeatPlanCounts({ total: result.items.length, unassigned });
      })
      .catch(() => {
        // Leave beatPlanCounts null — the tile falls back to a neutral subtitle.
      });

    // Best-effort — the "Brands & reasons" tile's count, same posture as the
    // three above. Simpler than its siblings: 004-brands-reasons-crud's two
    // list endpoints are deliberately unpaginated (research.md §2), so these
    // are complete counts with no `?limit=100` truncation caveat.
    void Promise.all([
      apiRequest<MastersListResponse>('/brands'),
      apiRequest<MastersListResponse>('/reasons'),
    ])
      .then(([brandsResult, reasonsResult]) => {
        if (cancelled) {
          return;
        }
        setMasterCounts({
          brands: brandsResult.items.length,
          reasons: reasonsResult.items.length,
        });
      })
      .catch(() => {
        // Leave masterCounts null — the tile falls back to a neutral subtitle.
      });

    // 012-monthly-salary-run: the previous month and whether it has been run
    // yet. One request, same shape as the siblings above.
    void apiRequest<SalaryRunSummaryResponse>('/salary-runs')
      .then((result) => {
        if (cancelled) {
          return;
        }
        setSalarySummary({
          label: result.period.label,
          status: result.run?.status ?? null,
          version: result.run?.version ?? null,
        });
      })
      .catch(() => {
        // Leave salarySummary null — the tile falls back to a neutral subtitle.
      });

    // The admin's OWN beat for today, behind the banner at the top.
    //
    // Note this request has a side effect by design: `GET /assignments/today`
    // is the one read in the API permitted to write, creating the day's
    // `DailyAssignment` if a plan covers today. So an admin who merely opens
    // this screen gets a NOT_STARTED row, exactly as an executive who opens
    // their dashboard and never starts does. That is the existing behaviour
    // for the role that runs a beat, not a new one introduced here.
    void apiRequest<TodayBeatResponse>('/assignments/today')
      .then((result) => {
        if (cancelled) {
          return;
        }
        setTodayBeat(result);
      })
      .catch(() => {
        // Leave todayBeat null — the banner falls back to a neutral line.
      });

    // 013-salary-advances: what the company currently has out in advances.
    // `limit=1` because only the two company-wide totals are read here —
    // the roster itself belongs to the screen, not the tile.
    void apiRequest<AdvancesSummaryResponse>(
      '/salary-advances/employees?limit=1',
    )
      .then((result) => {
        if (cancelled) {
          return;
        }
        setAdvancesSummary({
          outstanding: result.companyOutstanding,
          employees: result.employeesWithOutstanding,
        });
      })
      .catch(() => {
        // Leave advancesSummary null — the tile falls back to a neutral subtitle.
      });

    return () => {
      cancelled = true;
    };
  }, []);

  async function handleLogout(): Promise<void> {
    setLoggingOut(true);
    try {
      const session = await getSession();
      if (session) {
        await apiRequest('/auth/logout', {
          method: 'POST',
          body: { refreshToken: session.refreshToken },
        });
      }
    } catch {
      // Clear the session regardless — never strand the user looking
      // logged-in because of a network error.
    } finally {
      await clearSession();
      setLoggingOut(false);
      // No explicit navigation call: clearing the session store notifies
      // RootNavigator (subscribeSession()), which swaps back to Sign In.
    }
  }

  if (loading) {
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: BG,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <ActivityIndicator testID="home-loading" />
      </View>
    );
  }

  /**
   * The banner's headline. Each branch is a different question the admin is
   * actually asking: is there a beat for me today, has it started, how far
   * through is it. A single static line answered none of them.
   */
  const todayBeatHeadline = ((): string => {
    if (todayBeat === null) {
      // Still loading, or the request failed. Neutral and still truthful —
      // the banner opens the beat either way.
      return "Today's beat";
    }
    const assignment = todayBeat.assignment;
    if (assignment === null) {
      return todayBeat.noBeatReason === 'NOT_A_WORKING_DAY'
        ? 'Not a working day'
        : 'No beat assigned to you';
    }
    if (assignment.state === 'RUNNING') {
      return `${assignment.counts.completed} of ${assignment.counts.total} shops done`;
    }
    if (assignment.state === 'ENDED') {
      return 'Day ended';
    }
    return "Start today's beat";
  })();

  const usersSubtitle = userCounts
    ? `${userCounts.active} active · ${userCounts.inactive} inactive`
    : 'View all';

  const shopsSubtitle = shopCounts
    ? `${shopCounts.total} ${shopCounts.total === 1 ? 'shop' : 'shops'} · ${
        shopCounts.withoutPin
      } without pin`
    : 'View all';

  const beatPlansSubtitle = beatPlanCounts
    ? `${beatPlanCounts.total} plans · ${beatPlanCounts.unassigned} unassigned`
    : 'View all';

  const mastersSubtitle = masterCounts
    ? `${masterCounts.brands} brands · ${masterCounts.reasons} reasons`
    : 'View all';

  const advancesSubtitle = advancesSummary
    ? advancesSummary.employees === 0
      ? 'Nothing outstanding'
      : `${formatAmount(advancesSummary.outstanding)} with ${advancesSummary.employees} ${advancesSummary.employees === 1 ? 'employee' : 'employees'}`
    : 'Record an advance';

  const salarySubtitle = salarySummary
    ? salarySummary.status === null
      ? `${salarySummary.label} · not run yet`
      : `${salarySummary.label} · ${salarySummary.status === 'FINALISED' ? 'Finalised' : 'Draft'} v${salarySummary.version}`
    : 'View run';

  return (
    <View style={{ flex: 1, backgroundColor: BG }}>
      <View
        style={{
          paddingTop: insets.top + 12,
          paddingHorizontal: 20,
          paddingBottom: 12,
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
        }}
      >
        <View style={{ gap: 2 }}>
          <Text style={{ fontSize: 13, color: MUTED }}>
            Company administrator
          </Text>
          <Text style={{ fontSize: 26, fontWeight: '700', color: INK }}>
            {me?.company?.name ?? 'Field Sales'}
          </Text>
          <Text style={{ fontSize: 12, color: MUTED }}>
            {me?.company?.code}
            {me?.company?.code && me?.company?.timezone ? ' · ' : ''}
            {me?.company?.timezone}
          </Text>
        </View>

        <AccountMenu
          loggingOut={loggingOut}
          name={me?.name}
          onLogoutPress={() => void handleLogout()}
          onProfilePress={() => navigation.navigate('Profile')}
          photoUrl={me?.photoThumbUrl ? resolveFileUrl(me.photoThumbUrl) : null}
          roleLabel={me ? ROLE_LABELS[me.role] : ''}
          testIDPrefix="home"
        />
      </View>

      <ScrollView
        contentContainerStyle={{
          paddingHorizontal: 20,
          gap: 14,
          paddingBottom: 84 + insets.bottom + 20,
        }}
        style={{ flex: 1 }}
      >
        {/*
          The banner is the admin's way into running their own beat — the
          same screen the executive lands on at sign-in, reached from the
          control the board already draws here rather than from a second
          entry point invented beside it.

          It states the day rather than just opening it: "Beat plans not set
          up yet" was a placeholder from before any of this existed, and a
          banner that always says the same thing is a banner nobody reads.

          Tapping it always opens the beat, even with nothing assigned —
          `TodaysBeat` explains why (no plan / not a working day) far better
          than a dead button does.
        */}
        <Pressable
          onPress={() => navigation.navigate('TodaysBeat')}
          testID="admin-home-todays-beat"
          style={{
            backgroundColor: BLUE,
            borderRadius: 18,
            padding: 14,
            flexDirection: 'row',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <View style={{ gap: 2 }}>
            <Text style={{ fontSize: 12, color: '#D3DFFB' }}>
              Today&apos;s assignments
            </Text>
            <Text style={{ fontSize: 20, fontWeight: '700', color: '#FFFFFF' }}>
              {todayBeatHeadline}
            </Text>
          </View>
          <OutlineIcon
            color="#FFFFFF"
            shapes={ICON_ARROW}
            size={22}
            strokeWidth={2}
          />
        </Pressable>

        <View
          style={{
            flexDirection: 'row',
            flexWrap: 'wrap',
            gap: 10,
          }}
        >
          <Tile
            icon={ICON_USERS}
            onPress={() => navigation.navigate('UsersList')}
            subtitle={usersSubtitle}
            title="Users & roles"
          />
          <Tile
            icon={ICON_BEAT_PLANS}
            onPress={() => navigation.navigate('BeatPlansList')}
            subtitle={beatPlansSubtitle}
            title="Beat plans"
          />
          <Tile
            icon={ICON_SHOPS}
            onPress={() => navigation.navigate('ShopsList')}
            subtitle={shopsSubtitle}
            title="Shops"
          />
          <Tile
            icon={ICON_MASTERS}
            onPress={() => navigation.navigate('BrandsReasonsList')}
            subtitle={mastersSubtitle}
            title="Brands & reasons"
          />
          <Tile
            icon={ICON_SALARY}
            onPress={() => navigation.navigate('SalaryRun')}
            subtitle={salarySubtitle}
            title="Salary"
          />
          {/*
            013-salary-advances. Next to Salary, not inside it: the salary run
            opens on the PREVIOUS month and advances are about the CURRENT
            one, and putting two different periods behind one tile is how an
            admin ends up reading the wrong number.
          */}
          <Tile
            icon={ICON_ADVANCES}
            onPress={() => navigation.navigate('AdvancesEmployeeList')}
            subtitle={advancesSubtitle}
            title="Advances"
          />
          <Tile
            icon={ICON_REPORTS}
            onPress={() => comingSoon('Reports')}
            subtitle="Coming soon"
            title="Reports"
          />
          {/*
            Last on purpose. The grid is `flexBasis: 48%` + `flexGrow: 1`,
            so with an odd tile count the final one stretches the full
            width — and of the seven, the daily operational job is the one
            that earns that slot, rather than a master-data list or the
            "coming soon" placeholder.

            `chrome: 'admin'` picks the bottom bar: the screen itself is
            the manager's, shared rather than copied (see
            `AdminStackParamList.AttendanceDay`).
          */}
          <Tile
            icon={ICON_ATTENDANCE}
            onPress={() =>
              navigation.navigate('AttendanceDay', { chrome: 'admin' })
            }
            subtitle="Mark today's attendance"
            title="Attendance"
          />
        </View>

        <View style={{ gap: 8 }}>
          <View
            style={{
              flexDirection: 'row',
              justifyContent: 'space-between',
              alignItems: 'baseline',
            }}
          >
            <Text
              style={{
                fontSize: 12,
                fontWeight: '700',
                letterSpacing: 0.6,
                textTransform: 'uppercase',
                color: MUTED,
              }}
            >
              Company settings
            </Text>
            <Pressable onPress={() => comingSoon('Edit company settings')}>
              <Text style={{ fontSize: 13, fontWeight: '700', color: BLUE }}>
                Edit
              </Text>
            </Pressable>
          </View>

          <View
            style={{
              backgroundColor: '#FFFFFF',
              borderWidth: 1,
              borderColor: BORDER,
              borderRadius: 16,
              overflow: 'hidden',
            }}
          >
            {[
              ['Default visit radius', '5 m'],
              ['Max GPS accuracy / age', '20 m · 2 min'],
              ['Session start (AM / PM)', '09:00 · 14:00'],
            ].map(([label, value], index, arr) => (
              <View
                key={label}
                style={{
                  flexDirection: 'row',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  minHeight: 40,
                  borderBottomWidth: index === arr.length - 1 ? 0 : 1,
                  borderBottomColor: '#ECEFF4',
                  paddingHorizontal: 14,
                }}
              >
                <Text style={{ fontSize: 13, color: MUTED }}>{label}</Text>
                <Text style={{ fontSize: 13, fontWeight: '700', color: INK }}>
                  {value}
                </Text>
              </View>
            ))}
          </View>
        </View>
      </ScrollView>

      <AdminBottomNav
        active="Home"
        bottomInset={insets.bottom}
        onHomePress={() => {}}
        onVisitsPress={() => navigation.navigate('AdminVisits', {})}
        onBeatsPress={() => navigation.navigate('BeatPlansList')}
        onShopsPress={() => navigation.navigate('ShopsList')}
      />
    </View>
  );
}
