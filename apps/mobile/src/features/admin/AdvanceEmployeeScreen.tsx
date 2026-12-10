import { useCallback, useRef, useState } from 'react';
import {
  useFocusEffect,
  useNavigation,
  useRoute,
  type RouteProp,
} from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { recordSalaryAdvanceSchema } from '@field-sales/shared';

import { ApiError, apiRequest, generateIdempotencyKey } from '../../api/client';
import {
  OutlineIcon,
  type IconShape,
} from '../../components/icons/OutlineIcon';
import type { AdminStackParamList } from '../../navigation/RootNavigator';
import { BG, BLUE, BORDER, DANGER, INK, LABEL, MUTED } from './adminDesign';
import { formatAmount, formatDate } from './salaryFormat';

/**
 * Salary advances · one employee (013-salary-advances).
 *
 * **No board** — same FR-047 precedent as `SalaryEmployeeDetailScreen`: 4.13's
 * visual language, nothing new invented.
 *
 * The screen answers one question in one glance — *how much of this month's
 * salary has this person already drawn?* — and then lets the admin add to it.
 * The history below is the second half of the answer, and the reason the
 * feature exists: a habit is only visible as a list of dates.
 *
 * **The device computes no money, and does not decide what is affordable.**
 * The balance is the server's; the over-balance warning below is drawn from
 * the figure the server returned, and the `409` the server raises is what
 * actually gates the save. The client cannot talk itself into an advance.
 */

const ICON_BACK: IconShape[] = [{ d: 'M15 18l-6-6 6-6' }];
const ICON_PLUS: IconShape[] = [{ d: 'M12 5v14M5 12h14' }];
const ICON_WARN: IconShape[] = [
  { d: 'M12 3l9 16H3l9-16z' },
  { d: 'M12 10v4M12 17v.5' },
];

const CARD_INK = '#141A26';
const CARD_SUBTLE = '#C4CBD8';
const ROW_SEPARATOR = '#ECEFF4';
const NOTICE_BG = '#FCEFD9';
const NOTICE_FG = '#6B3904';
const VOID_FG = '#8A9099';

interface AdvanceHistoryEntry {
  id: string;
  advanceDate: string;
  period: { year: number; month: number; label: string };
  amount: string;
  settledAmount: string;
  outstanding: string;
  note: string | null;
  exceededBalance: boolean;
  monthlySalarySnapshot: string | null;
  status: 'OUTSTANDING' | 'VOIDED';
  recordedByName: string | null;
  recordedAt: string;
  voidedAt: string | null;
  voidedByName: string | null;
  voidReason: string | null;
  canVoid: boolean;
}

interface AdvanceEmployeeResponse {
  userId: string;
  employeeName: string;
  status: 'ACTIVE' | 'INACTIVE';
  period: { year: number; month: number; label: string };
  monthlySalary: string | null;
  advancedThisPeriod: string;
  availableNow: string | null;
  outstandingTotal: string;
  lifetimeTotal: string;
  lifetimeCount: number;
  periodFinalised: boolean;
  history: { items: AdvanceHistoryEntry[]; nextCursor: string | null };
}

/** `"1,200"` / `"₹1200"` → `"1200"`. The server's contract is bare digits. */
function normaliseAmount(text: string): string {
  return text.replace(/[^\d.]/g, '');
}

/** Compares two decimal strings without ever making them floats. */
function exceeds(amount: string, available: string): boolean {
  const toPaise = (value: string): number => {
    const [whole = '0', fraction = ''] = value.split('.');
    return Number(whole) * 100 + Number(fraction.padEnd(2, '0').slice(0, 2));
  };
  return toPaise(amount) > toPaise(available);
}

export function AdvanceEmployeeScreen() {
  const insets = useSafeAreaInsets();
  const navigation =
    useNavigation<
      NativeStackNavigationProp<AdminStackParamList, 'AdvanceEmployee'>
    >();
  const route = useRoute<RouteProp<AdminStackParamList, 'AdvanceEmployee'>>();
  const { userId } = route.params;

  const [data, setData] = useState<AdvanceEmployeeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [staleNote, setStaleNote] = useState<string | null>(null);
  const hasData = useRef(false);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [amountInput, setAmountInput] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [amountError, setAmountError] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /**
   * Set only after the SERVER has refused the amount as over-balance. It is
   * never set from the client's own comparison — the live warning below is a
   * courtesy, the `409` is the gate.
   */
  const [overrideArmed, setOverrideArmed] = useState(false);

  /** The advance whose void-reason sheet is open, and that reason. */
  const [voidTarget, setVoidTarget] = useState<AdvanceHistoryEntry | null>(
    null,
  );
  const [voidReason, setVoidReason] = useState('');
  const [voidError, setVoidError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await apiRequest<AdvanceEmployeeResponse>(
        `/salary-advances/employees/${userId}`,
      );
      setData(next);
      hasData.current = true;
      setError(null);
      setStaleNote(null);
    } catch (err) {
      // Keep whatever is on screen and say it is not fresh; only a first
      // load with nothing to show becomes an error (Constitution rule 7).
      if (hasData.current) {
        setStaleNote('Showing saved data — could not refresh.');
      } else {
        setError(
          err instanceof ApiError ? err.message : 'Could not load advances.',
        );
      }
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  function openSheet(): void {
    setAmountInput('');
    setNoteInput('');
    setAmountError(null);
    setNoteError(null);
    setSheetError(null);
    setOverrideArmed(false);
    setSheetOpen(true);
  }

  const amount = normaliseAmount(amountInput);
  const available = data?.availableNow ?? null;
  /**
   * The live warning. Drawn from the server's figure, and deliberately shown
   * BEFORE the save is attempted — the whole point of the screen is that the
   * admin sees the shortfall at the moment of deciding, not after.
   */
  const wouldExceed =
    available !== null && amount.length > 0 && exceeds(amount, available);
  const overBy =
    wouldExceed && available !== null
      ? (Number(amount) - Number(available)).toFixed(2)
      : null;

  async function save(): Promise<void> {
    if (saving || !data) return;
    setAmountError(null);
    setNoteError(null);
    setSheetError(null);

    const payload = {
      userId: data.userId,
      amount,
      ...(noteInput.trim() ? { note: noteInput.trim() } : {}),
      ...(overrideArmed ? { acknowledgeExceedsBalance: true } : {}),
    };

    // The same schema the API validates with, so an obvious mistake is caught
    // without a round trip. It is NOT the authority — the server re-runs it.
    const parsed = recordSalaryAdvanceSchema.safeParse(payload);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field = issue.path[0];
        if (field === 'amount') setAmountError(issue.message);
        else if (field === 'note') setNoteError(issue.message);
        else setSheetError(issue.message);
      }
      return;
    }

    setSaving(true);
    try {
      const next = await apiRequest<AdvanceEmployeeResponse>(
        '/salary-advances',
        {
          method: 'POST',
          body: parsed.data,
          idempotencyKey: generateIdempotencyKey(),
        },
      );
      setData(next);
      setSheetOpen(false);
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.code === 'SALARY_ADVANCE_EXCEEDS_BALANCE'
      ) {
        // The server's refusal, carrying ITS balance — which may differ from
        // the one on screen if another admin recorded an advance meanwhile.
        // Arm the override and re-read, so the figure the admin confirms
        // against is the server's current one.
        setOverrideArmed(true);
        setAmountError(err.details?.[0]?.message ?? err.message);
        setSheetError('Add a reason and press Record anyway to override this.');
        void load();
      } else if (err instanceof ApiError && err.code === 'VALIDATION_FAILED') {
        for (const detail of err.details ?? []) {
          if (detail.path === 'amount') setAmountError(detail.message);
          else if (detail.path === 'note') setNoteError(detail.message);
          else setSheetError(detail.message);
        }
        if ((err.details ?? []).length === 0) setSheetError(err.message);
      } else {
        setSheetError(
          err instanceof ApiError
            ? err.message
            : 'Could not record the advance.',
        );
      }
    } finally {
      setSaving(false);
    }
  }

  /**
   * Voiding needs a typed reason, so it opens a sheet rather than an alert.
   *
   * `Alert.prompt` would do it in one step, but it is iOS-only and this app
   * ships Android-only — and a reason is not optional here: it is what makes
   * the reversal an auditable decision instead of a row quietly changing.
   */
  async function voidAdvance(id: string, reason: string): Promise<void> {
    if (reason.trim().length < 3) {
      setVoidError('Give a reason of at least 3 characters.');
      return;
    }
    setSaving(true);
    setVoidError(null);
    try {
      const next = await apiRequest<AdvanceEmployeeResponse>(
        `/salary-advances/${id}/void`,
        {
          method: 'POST',
          body: { reason: reason.trim() },
          idempotencyKey: generateIdempotencyKey(),
        },
      );
      setData(next);
      setVoidTarget(null);
      setVoidReason('');
    } catch (err) {
      setVoidError(
        err instanceof ApiError ? err.message : 'Could not void the advance.',
      );
    } finally {
      setSaving(false);
    }
  }

  const canRecord =
    data !== null && data.status === 'ACTIVE' && !data.periodFinalised;

  return (
    <View style={{ flex: 1, backgroundColor: BG }}>
      <View
        style={{
          paddingTop: insets.top + 12,
          paddingHorizontal: 20,
          paddingBottom: 12,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
        }}
      >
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
        <View style={{ flex: 1, flexShrink: 1 }}>
          <Text style={{ fontSize: 13, color: MUTED }}>
            Advances · {data?.period.label ?? ''}
          </Text>
          <Text
            numberOfLines={1}
            style={{ fontSize: 22, fontWeight: '700', color: INK }}
          >
            {data?.employeeName ?? 'Employee'}
          </Text>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingBottom: insets.bottom + 96,
          gap: 14,
        }}
      >
        {loading && !data ? (
          <View style={{ paddingVertical: 48, alignItems: 'center' }}>
            <ActivityIndicator color={BLUE} />
          </View>
        ) : null}

        {staleNote ? (
          <Text style={{ fontSize: 12, color: MUTED }}>{staleNote}</Text>
        ) : null}
        {error ? (
          <Text style={{ fontSize: 13, color: NOTICE_FG }}>{error}</Text>
        ) : null}

        {data ? (
          <>
            {/* The balance card — the question the screen exists to answer. */}
            <View
              style={{
                backgroundColor: CARD_INK,
                borderRadius: 18,
                padding: 16,
                gap: 6,
              }}
            >
              <Text style={{ fontSize: 13, color: CARD_SUBTLE }}>
                Available this month
              </Text>
              {data.availableNow === null ? (
                <>
                  <Text
                    style={{
                      fontSize: 22,
                      fontWeight: '700',
                      color: '#FFFFFF',
                    }}
                  >
                    No monthly salary on record
                  </Text>
                  {/* NOT "₹0". A missing salary and a spent one are different
                      statements, and only one of them is the employee's fault. */}
                  <Text style={{ fontSize: 12, color: CARD_SUBTLE }}>
                    Set a monthly salary on this user to see a balance.
                  </Text>
                </>
              ) : (
                <>
                  <Text
                    style={{
                      fontSize: 34,
                      fontWeight: '700',
                      color: '#FFFFFF',
                    }}
                  >
                    {formatAmount(data.availableNow)}
                  </Text>
                  <Text
                    style={{
                      fontSize: 12,
                      color: CARD_SUBTLE,
                      fontFamily: 'monospace',
                    }}
                  >
                    {formatAmount(data.monthlySalary ?? '0.00')} salary −{' '}
                    {formatAmount(data.advancedThisPeriod)} advanced
                  </Text>
                </>
              )}
            </View>

            <View
              style={{
                flexDirection: 'row',
                gap: 10,
              }}
            >
              <Stat
                label="Still to recover"
                value={formatAmount(data.outstandingTotal)}
              />
              <Stat
                label={`Taken all-time · ${data.lifetimeCount}`}
                value={formatAmount(data.lifetimeTotal)}
              />
            </View>

            {data.periodFinalised ? (
              <Notice
                text={`${data.period.label} is finalised, so no advance can be recorded against it.`}
              />
            ) : null}
            {data.status === 'INACTIVE' ? (
              <Notice text="This employee is deactivated. Existing advances still show, but no new one can be recorded." />
            ) : null}

            <View style={{ gap: 8 }}>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '700',
                  letterSpacing: 0.72,
                  color: MUTED,
                }}
              >
                HISTORY
              </Text>
              {data.history.items.length === 0 ? (
                <Text style={{ fontSize: 13, color: MUTED }}>
                  No advance has ever been recorded for this employee.
                </Text>
              ) : (
                <View
                  style={{
                    backgroundColor: '#FFFFFF',
                    borderWidth: 1,
                    borderColor: BORDER,
                    borderRadius: 16,
                    overflow: 'hidden',
                  }}
                >
                  {data.history.items.map((entry, index) => {
                    const voided = entry.status === 'VOIDED';
                    return (
                      <View
                        key={entry.id}
                        style={{
                          paddingVertical: 12,
                          paddingHorizontal: 14,
                          gap: 4,
                          borderBottomWidth:
                            index === data.history.items.length - 1 ? 0 : 1,
                          borderBottomColor: ROW_SEPARATOR,
                        }}
                      >
                        <View
                          style={{
                            flexDirection: 'row',
                            justifyContent: 'space-between',
                            alignItems: 'baseline',
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 15,
                              fontWeight: '700',
                              color: voided ? VOID_FG : INK,
                              textDecorationLine: voided
                                ? 'line-through'
                                : 'none',
                            }}
                          >
                            {formatDate(entry.advanceDate)}
                          </Text>
                          <Text
                            style={{
                              fontSize: 15,
                              fontWeight: '700',
                              color: voided ? VOID_FG : INK,
                              fontFamily: 'monospace',
                              textDecorationLine: voided
                                ? 'line-through'
                                : 'none',
                            }}
                          >
                            {formatAmount(entry.amount)}
                          </Text>
                        </View>

                        <Text
                          style={{
                            fontSize: 12,
                            color: MUTED,
                            fontFamily: 'monospace',
                          }}
                        >
                          {voided
                            ? `voided${entry.voidedByName ? ` by ${entry.voidedByName}` : ''}`
                            : entry.settledAmount === '0.00'
                              ? `${entry.period.label} · not yet recovered`
                              : `${entry.period.label} · ${formatAmount(entry.settledAmount)} recovered · ${formatAmount(entry.outstanding)} left`}
                        </Text>

                        {entry.exceededBalance && !voided ? (
                          <Text style={{ fontSize: 12, color: NOTICE_FG }}>
                            Recorded above the available balance
                          </Text>
                        ) : null}
                        {entry.note ? (
                          <Text style={{ fontSize: 12, color: LABEL }}>
                            “{entry.note}”
                          </Text>
                        ) : null}
                        {voided && entry.voidReason ? (
                          <Text style={{ fontSize: 12, color: VOID_FG }}>
                            “{entry.voidReason}”
                          </Text>
                        ) : null}
                        {entry.recordedByName && !voided ? (
                          <Text style={{ fontSize: 11, color: MUTED }}>
                            recorded by {entry.recordedByName}
                          </Text>
                        ) : null}

                        {entry.canVoid ? (
                          <Pressable
                            onPress={() => {
                              setVoidReason('');
                              setVoidError(null);
                              setVoidTarget(entry);
                            }}
                            style={{ alignSelf: 'flex-start', paddingTop: 4 }}
                          >
                            <Text
                              style={{
                                fontSize: 12,
                                fontWeight: '700',
                                color: DANGER,
                              }}
                            >
                              Void
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              )}
            </View>
          </>
        ) : null}
      </ScrollView>

      {canRecord ? (
        <View
          style={{
            position: 'absolute',
            left: 20,
            right: 20,
            bottom: insets.bottom + 16,
          }}
        >
          <Pressable
            onPress={openSheet}
            style={{
              height: 52,
              borderRadius: 14,
              backgroundColor: BLUE,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
            }}
            testID="advance-add"
          >
            <OutlineIcon
              color="#FFFFFF"
              shapes={ICON_PLUS}
              size={18}
              strokeWidth={2}
            />
            <Text style={{ fontSize: 15, fontWeight: '700', color: '#FFFFFF' }}>
              Record an advance
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* ─── Add-advance sheet ─────────────────────────────────────────── */}
      <Modal
        animationType="slide"
        onRequestClose={() => setSheetOpen(false)}
        statusBarTranslucent
        transparent
        visible={sheetOpen}
      >
        {/* Scrim and sheet are one flex column INSIDE the
            KeyboardAvoidingView, and the KeyboardAvoidingView must carry a
            height of its own.

            It previously had no style prop at all, and the scrim sat OUTSIDE
            it holding `flex: 1` — so the scrim took the modal's full height
            and the KeyboardAvoidingView was left 0pt tall. The sheet's
            `maxHeight: '90%'` is a percentage, and percentages resolve
            against the parent, so the cap evaluated to 90% of zero and
            clamped the sheet flat: tapping "Record an advance" dimmed the
            screen and left a sliver of white and the grab handle wedged
            against the bottom edge. Its `position: absolute; bottom: 0`
            anchor was just as meaningless against a zero-height parent.

            With the scrim moved inside and flexing, the sheet wraps its own
            content at the end of a full-height column — `maxHeight: '90%'`
            means 90% of the screen again, nothing is positioned absolutely,
            and the iOS keyboard lift still works. */}
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={{ flex: 1 }}
        >
          <Pressable
            onPress={() => setSheetOpen(false)}
            style={{ flex: 1, backgroundColor: 'rgba(11, 11, 15, 0.55)' }}
          />
          <View
            style={{
              // Wraps its content rather than taking a fixed height — the fix
              // `ShopPhotosSheet` needed, applied from the start here.
              maxHeight: '90%',
              paddingBottom: insets.bottom + 16,
              paddingHorizontal: 20,
              paddingTop: 10,
              gap: 12,
              backgroundColor: '#FFFFFF',
              borderTopLeftRadius: 24,
              borderTopRightRadius: 24,
            }}
            testID="advance-sheet"
          >
            <View style={{ alignItems: 'center' }}>
              <View
                style={{
                  width: 40,
                  height: 5,
                  borderRadius: 999,
                  backgroundColor: '#D1D5DB',
                }}
              />
            </View>

            <Text style={{ fontSize: 18, fontWeight: '700', color: INK }}>
              Record an advance
            </Text>
            <Text style={{ fontSize: 13, color: MUTED }}>
              {data?.employeeName} ·{' '}
              {data?.availableNow === null
                ? 'no monthly salary on record'
                : `${formatAmount(data?.availableNow ?? '0.00')} available`}
            </Text>

            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, fontWeight: '700', color: LABEL }}>
                Amount
              </Text>
              <TextInput
                keyboardType="numeric"
                onChangeText={(text) => {
                  setAmountInput(text);
                  setAmountError(null);
                }}
                placeholder="0"
                placeholderTextColor={MUTED}
                style={{
                  height: 48,
                  paddingHorizontal: 12,
                  borderRadius: 12,
                  borderWidth: 1.5,
                  borderColor: amountError ? DANGER : '#CBD2DD',
                  fontSize: 17,
                  fontWeight: '700',
                  color: INK,
                }}
                testID="advance-amount"
                value={amountInput}
              />
              {amountError ? (
                <Text style={{ fontSize: 12, color: DANGER }}>
                  {amountError}
                </Text>
              ) : null}
            </View>

            {/* The live over-balance warning — the point of the whole screen. */}
            {wouldExceed ? (
              <View
                style={{
                  flexDirection: 'row',
                  gap: 10,
                  paddingVertical: 12,
                  paddingHorizontal: 14,
                  borderRadius: 14,
                  backgroundColor: NOTICE_BG,
                }}
              >
                <OutlineIcon
                  color={NOTICE_FG}
                  shapes={ICON_WARN}
                  size={18}
                  strokeWidth={2}
                />
                <Text style={{ flex: 1, fontSize: 12, color: NOTICE_FG }}>
                  Exceeds the available balance by{' '}
                  {formatAmount(overBy ?? '0.00')}. A reason is required to
                  record it anyway.
                </Text>
              </View>
            ) : null}

            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, fontWeight: '700', color: LABEL }}>
                Reason {wouldExceed || overrideArmed ? '' : '(optional)'}
              </Text>
              <TextInput
                multiline
                onChangeText={(text) => {
                  setNoteInput(text);
                  setNoteError(null);
                }}
                placeholder="Why is this advance being given?"
                placeholderTextColor={MUTED}
                style={{
                  minHeight: 64,
                  paddingHorizontal: 12,
                  paddingTop: 10,
                  borderRadius: 12,
                  borderWidth: 1.5,
                  borderColor: noteError ? DANGER : '#CBD2DD',
                  fontSize: 15,
                  color: INK,
                  textAlignVertical: 'top',
                }}
                testID="advance-note"
                value={noteInput}
              />
              {noteError ? (
                <Text style={{ fontSize: 12, color: DANGER }}>{noteError}</Text>
              ) : null}
            </View>

            {sheetError ? (
              <Text style={{ fontSize: 13, color: DANGER }}>{sheetError}</Text>
            ) : null}

            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Pressable
                onPress={() => setSheetOpen(false)}
                style={{
                  height: 50,
                  flex: 1,
                  borderRadius: 14,
                  borderWidth: 1,
                  borderColor: BORDER,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Text style={{ fontSize: 15, fontWeight: '700', color: LABEL }}>
                  Cancel
                </Text>
              </Pressable>
              <Pressable
                disabled={saving || amount.length === 0}
                onPress={() => void save()}
                style={{
                  height: 50,
                  flex: 1.4,
                  borderRadius: 14,
                  backgroundColor:
                    saving || amount.length === 0
                      ? '#9DB2E8'
                      : overrideArmed
                        ? NOTICE_FG
                        : BLUE,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
                testID="advance-save"
              >
                {saving ? (
                  <ActivityIndicator color="#FFFFFF" />
                ) : (
                  <Text
                    style={{
                      fontSize: 15,
                      fontWeight: '700',
                      color: '#FFFFFF',
                    }}
                  >
                    {overrideArmed ? 'Record anyway' : 'Record advance'}
                  </Text>
                )}
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* ─── Void-reason sheet (Android has no Alert.prompt) ───────────── */}
      <Modal
        animationType="slide"
        onRequestClose={() => setVoidTarget(null)}
        statusBarTranslucent
        transparent
        visible={voidTarget !== null}
      >
        <Pressable
          onPress={() => setVoidTarget(null)}
          style={{ flex: 1, backgroundColor: 'rgba(11, 11, 15, 0.55)' }}
        />
        <View
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            paddingBottom: insets.bottom + 16,
            paddingHorizontal: 20,
            paddingTop: 16,
            gap: 12,
            backgroundColor: '#FFFFFF',
            borderTopLeftRadius: 24,
            borderTopRightRadius: 24,
          }}
          testID="advance-void-sheet"
        >
          <Text style={{ fontSize: 18, fontWeight: '700', color: INK }}>
            Void this advance?
          </Text>
          <Text style={{ fontSize: 13, color: MUTED }}>
            {voidTarget
              ? `This reverses ${formatAmount(voidTarget.amount)} from ${formatDate(voidTarget.advanceDate)}. `
              : ''}
            The record stays on file with your reason against it. Nothing is
            deleted.
          </Text>
          <TextInput
            multiline
            onChangeText={(text) => {
              setVoidReason(text);
              setVoidError(null);
            }}
            placeholder="Reason for voiding"
            placeholderTextColor={MUTED}
            style={{
              minHeight: 64,
              paddingHorizontal: 12,
              paddingTop: 10,
              borderRadius: 12,
              borderWidth: 1.5,
              borderColor: voidError ? DANGER : '#CBD2DD',
              fontSize: 15,
              color: INK,
              textAlignVertical: 'top',
            }}
            testID="advance-void-reason"
            value={voidReason}
          />
          {voidError ? (
            <Text style={{ fontSize: 12, color: DANGER }}>{voidError}</Text>
          ) : null}
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Pressable
              onPress={() => setVoidTarget(null)}
              style={{
                height: 50,
                flex: 1,
                borderRadius: 14,
                borderWidth: 1,
                borderColor: BORDER,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Text style={{ fontSize: 15, fontWeight: '700', color: LABEL }}>
                Cancel
              </Text>
            </Pressable>
            <Pressable
              disabled={saving}
              onPress={() => void voidAdvance(voidTarget?.id ?? '', voidReason)}
              style={{
                height: 50,
                flex: 1,
                borderRadius: 14,
                backgroundColor: saving ? '#C9A6A1' : DANGER,
                alignItems: 'center',
                justifyContent: 'center',
              }}
              testID="advance-void-confirm"
            >
              {saving ? (
                <ActivityIndicator color="#FFFFFF" />
              ) : (
                <Text
                  style={{ fontSize: 15, fontWeight: '700', color: '#FFFFFF' }}
                >
                  Void
                </Text>
              )}
            </Pressable>
          </View>
        </View>
      </Modal>
    </View>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: '#FFFFFF',
        borderWidth: 1,
        borderColor: BORDER,
        borderRadius: 16,
        paddingVertical: 12,
        paddingHorizontal: 14,
        gap: 2,
      }}
    >
      <Text style={{ fontSize: 11, color: MUTED }}>{label}</Text>
      <Text
        style={{
          fontSize: 18,
          fontWeight: '700',
          color: INK,
          fontFamily: 'monospace',
        }}
      >
        {value}
      </Text>
    </View>
  );
}

function Notice({ text }: { text: string }) {
  return (
    <View
      style={{
        flexDirection: 'row',
        gap: 10,
        paddingVertical: 12,
        paddingHorizontal: 14,
        borderRadius: 14,
        backgroundColor: NOTICE_BG,
      }}
    >
      <OutlineIcon
        color={NOTICE_FG}
        shapes={ICON_WARN}
        size={18}
        strokeWidth={2}
      />
      <Text style={{ flex: 1, fontSize: 12, color: NOTICE_FG }}>{text}</Text>
    </View>
  );
}
