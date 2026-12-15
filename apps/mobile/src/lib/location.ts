import Geolocation from '@react-native-community/geolocation';

import { ensureLocationPermission } from './permissions';

/**
 * Device positioning for the beat-day commands (005-executive-dashboard,
 * research.md §3). This is the first time the app reads the device's own
 * location — before this slice the only mapping was an admin tapping a point
 * on a map, which needs no permission and no native module.
 *
 * The permission itself lives in `./permissions`, which both this module and
 * the app's launch-time ask share — the rationale copy below the fold there
 * is the only disclosure of what location is used for, so it must have one
 * home, not two.
 *
 * Failures are returned as a discriminated union rather than thrown, because
 * the three cases need visibly different copy (FR-015) and a raw platform
 * error string must never reach the executive.
 */

export type LocationFailure =
  | 'PERMISSION_DENIED'
  | 'PERMISSION_BLOCKED'
  | 'TIMED_OUT'
  | 'POSITION_UNAVAILABLE';

export interface Position {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  /** The device's claim about when it read this. The server's clock remains authoritative. */
  capturedAt: string;
}

export type LocationResult =
  { ok: true; position: Position } | { ok: false; failure: LocationFailure };

/**
 * The outcome of {@link acquireAccuratePosition}.
 *
 * `metTarget` is the part that matters: a fix can arrive and still be too
 * coarse to save, and the caller must be able to tell those apart. "±48 m,
 * still improving" is a different thing to say than "no location at all",
 * and before this existed the screen could only say the second.
 */
export type AcquireResult =
  | { ok: true; position: Position; metTarget: boolean }
  | { ok: false; failure: LocationFailure };

export interface AcquireOptions {
  /** The accuracy that ends the search early — the company's pin limit. */
  targetAccuracyMeters: number;
  /** How long to keep trying before returning the best fix seen. */
  budgetMs?: number;
  /** Called with the best fix so far, every time it improves. */
  onProgress?: (position: Position) => void;
}

/**
 * How long this caller is willing to wait for precision.
 *
 * **`precise`** — the measurement depends on it. A visit's `distanceMeters`
 * is computed from the position this returns, so a 500 m cell-tower fix
 * there would manufacture a range exception out of nothing. Worth up to 22
 * seconds.
 *
 * **`fast`** — the beat-day commands. `startAccuracyMeters` is *recorded and
 * never judged* (FR-014, and the server's own comment on the column: "for
 * the manager's later review; never a reason to reject"), so a coarse fix is
 * exactly as good an answer as a precise one — and waiting 12 seconds for
 * GPS to lock indoors buys literally nothing that is ever read.
 *
 * **`fresh`** — capturing a shop pin, the one place in the product where
 * accuracy *blocks* instead of flagging (`shop-pin.service.ts`: "a bad pin
 * becomes the fixed point every future visit at this shop is measured
 * against"). Here a cached fix is not a shortcut, it is the bug: the screen's
 * Retry GPS button could hand back the very same stale coarse reading that
 * just failed the gate, so retrying changed nothing and there was no way
 * forward. This mode refuses cached readings outright.
 */
export type Precision = 'precise' | 'fast' | 'fresh';

interface ReadOptions {
  enableHighAccuracy: boolean;
  timeout: number;
  maximumAge: number;
}

/**
 * Attempts in order, per precision. `maximumAge` is non-zero everywhere so a
 * fix the phone already has counts: demanding `maximumAge: 0` means "ignore
 * everything you know and re-acquire from scratch", which is what made this
 * fail on a real device.
 *
 * **`precise` tries the GPS hardware first**, then falls back to whatever the
 * fused provider knows from Wi-Fi and cell towers — because the first
 * routinely fails indoors, and a coarse fix still beats refusing to record
 * the visit.
 *
 * **`fast` inverts that order**, and the inversion is the whole point: the
 * cheap read is tried first and the expensive one only if it finds nothing.
 * Android almost always has a last-known location, so in practice this
 * returns in well under a second instead of the 12 s the GPS attempt spends
 * failing. Its worst case is 12 s rather than 22 s, and it only reaches that
 * on a phone that has no idea where it is at all.
 */
const ATTEMPTS: Record<Precision, readonly ReadOptions[]> = {
  precise: [
    { enableHighAccuracy: true, timeout: 12_000, maximumAge: 30_000 },
    { enableHighAccuracy: false, timeout: 10_000, maximumAge: 120_000 },
  ],
  fast: [
    { enableHighAccuracy: false, timeout: 4_000, maximumAge: 120_000 },
    { enableHighAccuracy: true, timeout: 8_000, maximumAge: 30_000 },
  ],
  // Kept for callers that want one honest GPS read and no cached answer.
  // **The pin screens no longer use it** — see
  // {@link acquireAccuratePosition}, which is what a 20 m gate actually
  // requires.
  fresh: [{ enableHighAccuracy: true, timeout: 15_000, maximumAge: 0 }],
};

/**
 * How long {@link acquireAccuratePosition} keeps listening before giving up
 * on reaching the target.
 *
 * 60 s, not the 15 s the single-shot read used. A cold GPS fix — phone just
 * unlocked, first use of the day, standing in a street of two-storey
 * shopfronts — routinely takes 30-45 s to reach 20 m, and the first fix it
 * delivers is typically 30-60 m and then tightens every second after that.
 * Giving up at 15 s meant giving up a few seconds before the useful part.
 */
const ACQUIRE_BUDGET_MS = 60_000;

/** A fix older than this is somewhere the executive has already been. */
const MAX_FIX_AGE_MS = 120_000;

/**
 * How long a search with nothing at all — no fix, and the provider saying
 * location is unavailable — runs before it is called off early rather than
 * sitting out the full budget. That combination is what device location
 * switched off looks like; an ordinary indoor cold start produces a first
 * fix well inside this.
 */
const BARREN_MS = 20_000;

/** Android's `PositionError` codes, which the platform sends back as numbers. */
const POSITION_ERROR = {
  PERMISSION_DENIED: 1,
  POSITION_UNAVAILABLE: 2,
  TIMEOUT: 3,
} as const;

let configured = false;

function configureOnce(): void {
  if (configured) {
    return;
  }
  // `android` (the legacy LocationManager), NOT `playServices`.
  //
  // This was briefly set to `playServices` for its faster Wi-Fi/cell fix, and
  // that **crashed the app natively** on a real device. The library's
  // PlayServicesLocationManager keeps ONE `mSingleLocationCallback` field,
  // nulls it after delivering a fix, and then calls
  // `removeLocationUpdates(mSingleLocationCallback)` with that now-null value
  // when a second read has already reset it:
  //
  //   java.lang.NullPointerException: Listener must not be null
  //     at ...location.zzbi.removeLocationUpdates
  //     at ...PlayServicesLocationManager$2.onLocationResult(:170)
  //
  // The retry in getCurrentPosition below makes exactly that overlap happen
  // whenever the first attempt times out and its fix lands late. The legacy
  // manager cannot hit it: its listener is a `final` field that is never
  // nulled, and it carries its own `mTriggered` guard.
  //
  // Nothing is lost by switching back. What actually fixed the original
  // "could not get your location" failure was allowing a cached fix
  // (`maximumAge`) and falling back to a coarse read — not the provider.
  useProvider('android');
  configured = true;
}

/**
 * Switches the native module's location manager.
 *
 * The crash quoted above is real, but it lives entirely in
 * `PlayServicesLocationManager`'s **single-shot** path: that path keeps one
 * `mSingleLocationCallback` field, nulls it after delivering a fix, and a
 * second overlapping read then removes updates with the now-null value. Its
 * **watch** path is a different field (`mLocationCallback`), removed only by
 * `stopObserving`, which null-guards first.
 *
 * So the two are not equally dangerous, and the product does not have to
 * choose one provider for everything:
 *
 * - every single-shot read ({@link getCurrentPosition}) stays on the legacy
 *   manager, which is where the crash was and where it cannot happen;
 * - the pin acquisition ({@link acquireAccuratePosition}) borrows the fused
 *   provider for the duration of one watch, then hands the module back.
 *
 * That matters because the fused provider is the only one that uses what
 * the phone's own "Improve Location Accuracy" setting enables — GPS **plus**
 * Wi-Fi, cell and the motion sensors, at `PRIORITY_HIGH_ACCURACY`. The legacy
 * `GPS_PROVIDER` is satellites alone, which is why this screen could sit for
 * a minute at a shopfront while Google Maps on the same phone locked on at
 * once.
 *
 * Safe to toggle because every read in this module is serialised through
 * {@link queueRead} — two of them are never in flight at the same time, so
 * the provider can never change under a read that is already running.
 */
function useProvider(locationProvider: 'android' | 'playServices'): void {
  Geolocation.setRNConfiguration({
    skipPermissionRequests: true,
    authorizationLevel: 'whenInUse',
    locationProvider,
  });
}

/** The platform's reading in this module's shape. */
function toPosition(raw: {
  coords: { latitude: number; longitude: number; accuracy: number | null };
  timestamp: number;
}): Position {
  return {
    latitude: raw.coords.latitude,
    longitude: raw.coords.longitude,
    // Android can report accuracy as a float; the contract is an integer.
    accuracyMeters: Math.max(0, Math.round(raw.coords.accuracy ?? 0)),
    capturedAt: new Date(raw.timestamp).toISOString(),
  };
}

/** One attempt at a fix. Resolves either a position or the platform's own error. */
function readOnce(
  options: ReadOptions,
): Promise<
  | { ok: true; position: Position }
  | { ok: false; code: number; message: string }
> {
  return new Promise((resolve) => {
    Geolocation.getCurrentPosition(
      (position) => {
        resolve({ ok: true, position: toPosition(position) });
      },
      (error) => {
        // Keep what the platform actually said. Discarding it here is what
        // made a real-device failure undiagnosable: every cause collapsed
        // into one message that blamed the user's location settings, even
        // when location was switched on and permission was granted.
        resolve({
          ok: false,
          code: error?.code ?? POSITION_ERROR.POSITION_UNAVAILABLE,
          message: error?.message ?? 'unknown',
        });
      },
      { ...options },
    );
  });
}

/**
 * A position for starting or ending a beat.
 *
 * Tries a precise fix first, then falls back to whatever the phone already
 * knows (see {@link ATTEMPTS}) — because FR-014 records accuracy rather than
 * judging it, a coarse fix is a valid answer and far better than refusing to
 * start the beat.
 *
 * Accuracy is never a reason to fail. The only failures returned are "no
 * permission" and "no fix of any kind".
 */
/**
 * Guards against two position reads being in flight at once.
 *
 * Defensive in depth alongside the provider choice above: the native crash
 * that motivated it needed two overlapping reads, and the UI can produce
 * them easily — a double tap on Submit, or Submit pressed while the pin
 * screen is still acquiring. Sharing the in-flight promise means a second
 * caller waits for the first result instead of starting a parallel read.
 *
 * Two precisions make that a queue rather than a single slot. Callers
 * wanting the SAME precision still share one read; a caller wanting the
 * other one waits its turn and then reads for itself, because sharing
 * across precisions would silently answer the wrong question — a `fast`
 * read's coarse fix is not an acceptable basis for a visit's distance.
 * Either way, never two reads at once.
 */
let inFlight: { key: string; read: Promise<unknown> } | null = null;

/**
 * Runs a read once the one before it has settled, never alongside it. The
 * returned promise is the queue's new tail.
 */
function queueRead<T>(key: string, start: () => Promise<T>): Promise<T> {
  const previous = inFlight?.read ?? null;
  const read = (
    previous ? previous.catch(() => undefined) : Promise.resolve()
  ).then(start);

  const entry = { key, read };
  inFlight = entry;
  void read.finally(() => {
    // Only clear if nobody has queued behind us; otherwise the queue's tail
    // is theirs, not ours.
    if (inFlight === entry) {
      inFlight = null;
    }
  });
  return read;
}

export function getCurrentPosition(
  precision: Precision = 'precise',
): Promise<LocationResult> {
  // The same read is already running — join it. This is the double-tap case
  // the guard was written for.
  if (inFlight?.key === precision) {
    return inFlight.read as Promise<LocationResult>;
  }

  // A read of the OTHER precision is running. Joining it would hand back the
  // wrong answer — a `fast` read's coarse fix must never become the position
  // a visit's distance is measured against — but starting a second read now
  // is the overlap that crashed the app natively. So queue: wait for the
  // current one to settle, then take our turn.
  return queueRead(precision, () => readPositionWithFallback(precision));
}

/**
 * Keeps listening until the fix is good enough to save — the pin screens'
 * way of reading a position, and the only one that matches what the server
 * demands of a pin.
 *
 * **Why a watch and not a read.** `getCurrentPosition('fresh')` asked the
 * GPS hardware once and took whatever came back first, with a 15 s deadline.
 * On a real phone at a real shop that fails in both directions: a cold GPS
 * engine often has nothing at all within 15 s (the executive sees "Still
 * looking for your location", and retrying starts the whole cold search
 * again from zero), and when it *does* answer in time, the first fix is
 * typically 30-60 m — refused by the 20 m gate, reported as "Too low —
 * retry", with no hint that simply waiting ten more seconds is what works.
 * GPS accuracy is not a coin flip, it converges: more satellites lock in
 * every second, and the figure walks down 60 → 35 → 18 → 9. The old code
 * sampled that curve once, early, and threw the rest away.
 *
 * So this subscribes instead, keeps the best fix it has seen, reports every
 * improvement to the caller so the screen can show the number moving, and
 * stops the moment the target is reached. If the budget runs out it returns
 * the best fix anyway rather than nothing: a too-coarse pin still puts the
 * map and the marker on screen, which tells the executive far more than a
 * spinner does, and the gate still refuses to save it.
 *
 * Deliberately GPS-only (`enableHighAccuracy`), with no coarse fallback and
 * no cached fix: a Wi-Fi or cell reading is tens to hundreds of metres and
 * can never pass a 20 m gate, so offering one would only reach an unsaveable
 * answer sooner.
 */
export function acquireAccuratePosition(
  options: AcquireOptions,
): Promise<AcquireResult> {
  // Never shared with another caller the way a plain read can be: each call
  // carries its own target and its own progress callback.
  return queueRead('acquire', () => watchUntilAccurate(options));
}

async function watchUntilAccurate({
  targetAccuracyMeters,
  budgetMs = ACQUIRE_BUDGET_MS,
  onProgress,
}: AcquireOptions): Promise<AcquireResult> {
  configureOnce();

  const permission = await ensureLocationPermission();
  if (permission !== 'GRANTED') {
    return {
      ok: false,
      failure:
        permission === 'BLOCKED' ? 'PERMISSION_BLOCKED' : 'PERMISSION_DENIED',
    };
  }

  // The fused provider for the length of this one watch — see
  // {@link useProvider}. Falls back to the legacy manager by itself on a
  // phone without Play Services, so there is nothing to detect here.
  useProvider('playServices');
  try {
    return await watchLoop({ targetAccuracyMeters, budgetMs, onProgress });
  } finally {
    // Back to the manager every other read in the app expects, and only
    // after the watch above has been cleared.
    useProvider('android');
  }
}

function watchLoop({
  targetAccuracyMeters,
  budgetMs = ACQUIRE_BUDGET_MS,
  onProgress,
}: AcquireOptions): Promise<AcquireResult> {
  return new Promise<AcquireResult>((resolve) => {
    let best: Position | null = null;
    let settled = false;
    let watchId: number | null = null;
    /**
     * The fused provider reports "location not available" the moment it is
     * asked indoors, before it has had any chance to acquire — so an
     * unavailability error is NOT by itself a reason to stop. It only
     * becomes one if nothing at all has arrived by {@link BARREN_MS}, which
     * is what device-location-switched-off actually looks like.
     */
    let sawUnavailable = false;

    const finish = (result: AcquireResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(barrenTimer);
      if (watchId !== null) {
        Geolocation.clearWatch(watchId);
      }
      resolve(result);
    };

    // Nothing whatsoever after this long, having been told location is
    // unavailable, means waiting out the rest of the budget would only make
    // the executive stare at a spinner for another 40 seconds.
    const barrenTimer = setTimeout(() => {
      if (!best && sawUnavailable) {
        finish({ ok: false, failure: 'POSITION_UNAVAILABLE' });
      }
    }, BARREN_MS);

    const timer = setTimeout(() => {
      // Out of time. A fix in hand still beats nothing — the caller can show
      // it, say how coarse it is, and let the executive move and wait.
      finish(
        best
          ? {
              ok: true,
              position: best,
              metTarget: best.accuracyMeters <= targetAccuracyMeters,
            }
          : { ok: false, failure: 'TIMED_OUT' },
      );
    }, budgetMs);

    watchId = Geolocation.watchPosition(
      (raw) => {
        // A fix from two minutes ago is somewhere the executive has already
        // walked away from; it must never become a shop's pin.
        if (Date.now() - raw.timestamp > MAX_FIX_AGE_MS) {
          return;
        }

        const position = toPosition(raw);
        if (best && best.accuracyMeters <= position.accuracyMeters) {
          return;
        }

        best = position;
        onProgress?.(position);
        if (position.accuracyMeters <= targetAccuracyMeters) {
          finish({ ok: true, position, metTarget: true });
        }
      },
      (error) => {
        const code = error?.code ?? POSITION_ERROR.POSITION_UNAVAILABLE;
        // Never the coordinates themselves (Constitution rule 9).
        console.warn(
          `[location] watch error (code=${code}): ${error?.message ?? 'unknown'}`,
        );

        if (code === POSITION_ERROR.PERMISSION_DENIED) {
          finish({ ok: false, failure: 'PERMISSION_DENIED' });
          return;
        }

        // Everything else: keep listening. An "unavailable" arriving while
        // the phone is still acquiring is normal — ending the search on it
        // would reproduce the original bug with a different message. The
        // budget, and the barren check above, are what end a search that is
        // genuinely going nowhere.
        sawUnavailable = true;
      },
      {
        enableHighAccuracy: true,
        // Every update, however small the movement: standing still at a shop
        // door is the normal case, and a distance filter would silence the
        // very updates whose accuracy is improving.
        distanceFilter: 0,
        interval: 1_000,
        fastestInterval: 1_000,
        maximumAge: 0,
      },
    );
  });
}

async function readPositionWithFallback(
  precision: Precision,
): Promise<LocationResult> {
  configureOnce();

  const permission = await ensureLocationPermission();
  if (permission !== 'GRANTED') {
    return {
      ok: false,
      failure:
        permission === 'BLOCKED' ? 'PERMISSION_BLOCKED' : 'PERMISSION_DENIED',
    };
  }

  let lastCode: number = POSITION_ERROR.POSITION_UNAVAILABLE;

  for (const options of ATTEMPTS[precision]) {
    const attempt = await readOnce(options);
    if (attempt.ok) {
      return { ok: true, position: attempt.position };
    }
    lastCode = attempt.code;

    // The platform can still report a permission failure even after our own
    // check passed — for example when the user grants "approximate only" and
    // the request asked for precise. Retrying cannot fix that, so stop.
    if (attempt.code === POSITION_ERROR.PERMISSION_DENIED) {
      return { ok: false, failure: 'PERMISSION_DENIED' };
    }

    // Never log the coordinates themselves (Constitution rule 9) — only the
    // platform's error code, which is what makes this diagnosable.
    console.warn(
      `[location] attempt failed (highAccuracy=${String(options.enableHighAccuracy)}, code=${attempt.code}): ${attempt.message}`,
    );
  }

  return {
    ok: false,
    failure:
      lastCode === POSITION_ERROR.TIMEOUT
        ? 'TIMED_OUT'
        : 'POSITION_UNAVAILABLE',
  };
}

/**
 * User-facing copy per failure, in the product's plain-language register
 * (PRD §5).
 *
 * `retryLabel` names the button the reader is actually looking at. It was
 * hardwired to "Start beat", which was already wrong on the End beat
 * command, on the pin screen and on the create-shop screen, and only stayed
 * invisible because those paths rarely failed. The `fresh` mode above makes
 * the pin screen's timeout a normal, expected outcome, so the wrong button
 * name would now be read often.
 *
 * Omit it where the screen has no retry button — the copy then says "try
 * again" rather than sending the reader to look for a control that is not
 * on their screen.
 */
export function locationFailureMessage(
  failure: LocationFailure,
  retryLabel?: string,
): string {
  const retry = retryLabel ? `tap ${retryLabel} again` : 'try again';
  switch (failure) {
    case 'PERMISSION_DENIED':
      return `Location permission is needed. Allow it, then ${retry}.`;
    case 'PERMISSION_BLOCKED':
      return 'Location permission is turned off for this app. Enable it in Settings, then try again.';
    case 'TIMED_OUT':
      // Distinct from the case below on purpose: location IS on and the app
      // IS allowed, the phone just has not got a fix yet. Telling someone to
      // check a setting that is already correct sends them hunting for a
      // problem that is not there.
      return `Still looking for your location. Move near a window or outside, then ${retry}.`;
    case 'POSITION_UNAVAILABLE':
      return 'Could not get your location. Check that location is switched on, then try again.';
  }
}
