import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { apiRequest } from '../../api/client';
import {
  OutlineIcon,
  type IconShape,
} from '../../components/icons/OutlineIcon';
import type { AdminStackParamList } from '../../navigation/RootNavigator';
import {
  BG,
  BLUE,
  BORDER,
  INK,
  LABEL,
  MUTED,
  initialsFor,
} from './adminDesign';
import { formatAmount } from './salaryFormat';

/**
 * Salary advances · the roster (013-salary-advances).
 *
 * **No board.** `docs/ui-design/Field_Sales_Beat_App.html` ends its salary
 * screens at 4.13, so this follows the precedent FR-047 set for the salary
 * employee detail: the same visual language as the boards that do exist —
 * 4.13's dark summary card and white bordered rows, "Shops"' search field and
 * pagination — and no new style invented for it.
 *
 * **The device computes no money.** Every figure arrives as a decimal string
 * and is rendered as given.
 */

const PAGE_SIZE = 20;

const ICON_BACK: IconShape[] = [{ d: 'M15 18l-6-6 6-6' }];
const ICON_SEARCH: IconShape[] = [
  { circle: [11, 11, 7] },
  { d: 'M20 20l-3.5-3.5' },
];
const ICON_CHEVRON: IconShape[] = [{ d: 'M9 6l6 6-6 6' }];

const ROW_SEPARATOR = '#ECEFF4';
const CARD_INK = '#141A26';
const CARD_SUBTLE = '#C4CBD8';
const NOTICE_FG = '#6B3904';

interface AdvanceEmployeeRow {
  userId: string;
  name: string;
  status: 'ACTIVE' | 'INACTIVE';
  availableNow: string | null;
  advancedThisPeriod: string;
  outstanding: string;
  monthlySalary: string | null;
}

interface AdvanceEmployeesResponse {
  items: AdvanceEmployeeRow[];
  nextCursor: string | null;
  period: { year: number; month: number; label: string };
  companyOutstanding: string;
  employeesWithOutstanding: number;
}

export function AdvancesEmployeeListScreen() {
  const insets = useSafeAreaInsets();
  const navigation =
    useNavigation<
      NativeStackNavigationProp<AdminStackParamList, 'AdvancesEmployeeList'>
    >();

  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [items, setItems] = useState<AdvanceEmployeeRow[]>([]);
  const [periodLabel, setPeriodLabel] = useState('');
  const [companyOutstanding, setCompanyOutstanding] = useState('0.00');
  const [owingCount, setOwingCount] = useState(0);
  const [loading, setLoading] = useState(true);
  /** Cursor for the NEXT page; `null` means there is no next page. */
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  /** True only while an append is in flight — drives the footer spinner, and stops `onEndReached` stacking requests. */
  const [loadingMore, setLoadingMore] = useState(false);

  /**
   * Bumped by every search change and every fresh `load()`. An in-flight
   * append compares the generation it started under before committing, so a
   * page arriving after the admin retyped the search is DISCARDED rather
   * than appended to a list it does not belong to — the same guard
   * `ShopsListScreen` carries.
   */
  const requestGeneration = useRef(0);

  useEffect(() => {
    const handle = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 400);
    return () => clearTimeout(handle);
  }, [searchInput]);

  const buildQuery = useCallback(
    (cursor: string | null): string => {
      const params = new URLSearchParams();
      params.set('limit', String(PAGE_SIZE));
      if (debouncedSearch) {
        params.set('search', debouncedSearch);
      }
      if (cursor) {
        params.set('cursor', cursor);
      }
      return params.toString();
    },
    [debouncedSearch],
  );

  /** First page: REPLACES the list. Every search change and every focus comes through here. */
  const load = useCallback(async () => {
    const generation = (requestGeneration.current += 1);
    setLoading(true);
    try {
      const result = await apiRequest<AdvanceEmployeesResponse>(
        `/salary-advances/employees?${buildQuery(null)}`,
      );
      if (generation !== requestGeneration.current) {
        return;
      }
      setItems(result.items);
      setNextCursor(result.nextCursor);
      setPeriodLabel(result.period.label);
      setCompanyOutstanding(result.companyOutstanding);
      setOwingCount(result.employeesWithOutstanding);
    } catch {
      // Leave the previous list visible on a transient failure.
    } finally {
      if (generation === requestGeneration.current) {
        setLoading(false);
      }
    }
  }, [buildQuery]);

  /** Next page: APPENDS. Three guards, as `ShopsListScreen` documents. */
  const loadMore = useCallback(async () => {
    if (nextCursor === null || loadingMore || loading) {
      return;
    }
    const generation = requestGeneration.current;
    setLoadingMore(true);
    try {
      const result = await apiRequest<AdvanceEmployeesResponse>(
        `/salary-advances/employees?${buildQuery(nextCursor)}`,
      );
      if (generation !== requestGeneration.current) {
        return;
      }
      setItems((prev) => {
        const seen = new Set(prev.map((row) => row.userId));
        return [
          ...prev,
          ...result.items.filter((row) => !seen.has(row.userId)),
        ];
      });
      setNextCursor(result.nextCursor);
      setCompanyOutstanding(result.companyOutstanding);
      setOwingCount(result.employeesWithOutstanding);
    } catch {
      // Keep what is on screen and keep the cursor, so the next scroll retries.
    } finally {
      setLoadingMore(false);
    }
  }, [buildQuery, loading, loadingMore, nextCursor]);

  /**
   * The only loader for the first page — focus AND a changed `load` identity
   * (i.e. the search changed) both come through here. A separate mount-time
   * effect is what made `ShopsListScreen` fire two identical requests.
   *
   * Refetching on focus is what refreshes a balance after returning from
   * recording an advance.
   */
  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  return (
    <View style={{ flex: 1, backgroundColor: BG }}>
      <View
        style={{
          paddingTop: insets.top + 12,
          paddingHorizontal: 20,
          paddingBottom: 12,
          gap: 12,
        }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <Pressable
            accessibilityLabel="Back"
            onPress={() => navigation.goBack()}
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
            <OutlineIcon
              color={INK}
              shapes={ICON_BACK}
              size={20}
              strokeWidth={2}
            />
          </Pressable>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ fontSize: 13, color: MUTED }}>
              {periodLabel || 'Salary advances'}
            </Text>
            <Text style={{ fontSize: 22, fontWeight: '700', color: INK }}>
              Advances
            </Text>
          </View>
        </View>

        {/* 4.13's dark summary card, carrying the company-wide figure rather
            than a gross. Counted by the SERVER across every employee, not
            summed from the page on screen. */}
        <View
          style={{
            backgroundColor: CARD_INK,
            borderRadius: 18,
            padding: 16,
            gap: 6,
          }}
        >
          <Text style={{ fontSize: 13, color: CARD_SUBTLE }}>
            Outstanding advances ·{' '}
            {owingCount === 1 ? '1 employee' : `${owingCount} employees`}
          </Text>
          <Text style={{ fontSize: 34, fontWeight: '700', color: '#FFFFFF' }}>
            {formatAmount(companyOutstanding)}
          </Text>
          <Text
            style={{
              fontSize: 12,
              color: CARD_SUBTLE,
              fontFamily: 'monospace',
            }}
          >
            recovered when the month is finalised
          </Text>
        </View>

        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            height: 48,
            paddingHorizontal: 12,
            borderRadius: 12,
            backgroundColor: '#FFFFFF',
            borderWidth: 1.5,
            borderColor: '#CBD2DD',
          }}
        >
          <OutlineIcon color={MUTED} shapes={ICON_SEARCH} size={18} />
          <TextInput
            autoCapitalize="words"
            autoCorrect={false}
            onChangeText={setSearchInput}
            placeholder="Search employee name"
            placeholderTextColor={MUTED}
            style={{ flexGrow: 1, fontSize: 15, fontWeight: '500', color: INK }}
            testID="advances-list-search"
            value={searchInput}
          />
        </View>
      </View>

      {loading && items.length === 0 ? (
        <View style={{ paddingVertical: 48, alignItems: 'center' }}>
          <ActivityIndicator color={BLUE} testID="advances-list-loading" />
        </View>
      ) : (
        <FlatList
          contentContainerStyle={{
            paddingHorizontal: 20,
            paddingBottom: insets.bottom + 24,
          }}
          data={items}
          keyExtractor={(row) => row.userId}
          ListEmptyComponent={
            <Text style={{ fontSize: 13, color: MUTED, paddingVertical: 24 }}>
              {debouncedSearch
                ? 'No employee matches that name.'
                : 'No employees yet.'}
            </Text>
          }
          ListFooterComponent={
            loadingMore ? (
              <View style={{ paddingVertical: 16, alignItems: 'center' }}>
                <ActivityIndicator testID="advances-list-loading-more" />
              </View>
            ) : undefined
          }
          onEndReached={() => void loadMore()}
          onEndReachedThreshold={0.5}
          renderItem={({ item, index }) => (
            <Pressable
              onPress={() =>
                navigation.navigate('AdvanceEmployee', { userId: item.userId })
              }
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 12,
                paddingVertical: 12,
                paddingHorizontal: 14,
                backgroundColor: '#FFFFFF',
                borderWidth: 1,
                borderColor: BORDER,
                borderTopWidth: index === 0 ? 1 : 0,
                borderTopLeftRadius: index === 0 ? 16 : 0,
                borderTopRightRadius: index === 0 ? 16 : 0,
                borderBottomLeftRadius: index === items.length - 1 ? 16 : 0,
                borderBottomRightRadius: index === items.length - 1 ? 16 : 0,
              }}
            >
              <View
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 19,
                  backgroundColor: BG,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Text style={{ fontSize: 13, fontWeight: '700', color: LABEL }}>
                  {initialsFor(item.name)}
                </Text>
              </View>

              <View style={{ flex: 1, gap: 2 }}>
                <Text
                  numberOfLines={1}
                  style={{ fontSize: 15, fontWeight: '700', color: INK }}
                >
                  {item.name}
                  {item.status === 'INACTIVE' ? ' · Inactive' : ''}
                </Text>
                {/* `availableNow` is null, not zero, when there is no monthly
                    salary on record — and those two must never read alike. */}
                <Text
                  style={{
                    fontSize: 12,
                    color: item.availableNow === null ? NOTICE_FG : MUTED,
                    fontFamily: 'monospace',
                  }}
                >
                  {item.availableNow === null
                    ? 'no monthly salary on record'
                    : `${formatAmount(item.availableNow)} available · ${formatAmount(item.advancedThisPeriod)} taken`}
                </Text>
              </View>

              <View style={{ alignItems: 'flex-end', gap: 2 }}>
                <Text
                  style={{
                    fontSize: 15,
                    fontWeight: '700',
                    color: item.outstanding === '0.00' ? MUTED : INK,
                    fontFamily: 'monospace',
                  }}
                >
                  {formatAmount(item.outstanding)}
                </Text>
                <Text style={{ fontSize: 11, color: MUTED }}>outstanding</Text>
              </View>
              <OutlineIcon color={MUTED} shapes={ICON_CHEVRON} size={18} />
            </Pressable>
          )}
          ItemSeparatorComponent={() => (
            <View
              style={{
                height: 1,
                backgroundColor: ROW_SEPARATOR,
                marginHorizontal: 1,
              }}
            />
          )}
        />
      )}
    </View>
  );
}
