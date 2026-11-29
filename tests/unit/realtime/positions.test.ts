import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';
import ngeohash from 'ngeohash';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Actor, LatLng, Trip, TripState } from '../../../src/domain/trip.ts';
import { cellOf } from '../../../src/infra/dynamo/driver-repo.ts';
import type { ServerMessage } from '../../../src/realtime/messages.ts';
import { createPositionsHandler, type PositionsDeps, POSITION_THROTTLE_MS } from '../../../src/realtime/positions.ts';

const POPAYAN: LatLng = { lat: 2.4448, lng: -76.6147 };
/** A trip position distinct from the driver's map `position`, so a reader that pushes the wrong one is caught. */
const TRIP_POS: LatLng = { lat: 2.5, lng: -76.7 };
const CELL = cellOf(POPAYAN);
const T0 = new Date('2026-11-11T12:00:00.000Z');

let now: Date;
let watchers: Record<string, string[]>;
let sockets: Record<string, string[]>;
let pushed: [string, ServerMessage][];
let failOn: string | undefined;
let lastAllowed: Map<string, number>;
let tripsById: Record<string, Trip>;
let watchedCellsAsked: string[][];

const trip = (id: string, extra: Partial<Trip> = {}): Trip => ({
  id,
  passengerId: 'p1',
  driverId: 'd1',
  serviceType: 'STANDARD',
  origin: POPAYAN,
  destination: POPAYAN,
  state: 'ACCEPTED',
  fareEstimate: 0,
  timestamps: {},
  version: 1,
  createdAt: T0.toISOString(),
  ...extra,
});

const driverItem = (availability: string, extra: Record<string, unknown> = {}) => ({
  PK: 'DRIVER#d1',
  SK: 'META',
  entity: 'DRIVER',
  id: 'd1',
  name: 'Demo Driver',
  vehicle: { plate: 'DEMO01', model: 'Sedan', category: 'STANDARD' },
  availability,
  position: POPAYAN,
  geohash5: CELL,
  ...extra,
});

/** An ON_TRIP position write: names its trip and carries the `tripPosition` for that trip. */
const onTripItem = (extra: Record<string, unknown> = {}) => driverItem('ON_TRIP', { tripId: 't1', tripPosition: TRIP_POS, ...extra });

let seq = 0;
const record = (item: Record<string, unknown>, createdAt: Date = T0): DynamoDBRecord =>
  ({
    eventName: 'MODIFY',
    dynamodb: {
      SequenceNumber: String(++seq),
      ApproximateCreationDateTime: Math.floor(createdAt.getTime() / 1000),
      NewImage: marshall(item, { removeUndefinedValues: true }),
    },
  }) as unknown as DynamoDBRecord;
const stream = (...records: DynamoDBRecord[]): DynamoDBStreamEvent => ({ Records: records });

const handler = (trips: PositionsDeps['trips'] = { get: async (id) => tripsById[id] ?? null }) =>
  createPositionsHandler({
    connections: {
      watchersOf: async (cells) => {
        watchedCellsAsked.push([...cells]);
        return [...new Set(cells.flatMap((c) => watchers[c] ?? []))];
      },
      byActor: async (a: Actor) => sockets[`${a.role}:${a.id}`] ?? [],
      remove: async () => undefined,
    },
    throttle: {
      once: async (scope, id, at, windowMs) => {
        const key = `${scope}/${id}`;
        const last = lastAllowed.get(key);
        if (last !== undefined && at.getTime() - last < windowMs) return false;
        lastAllowed.set(key, at.getTime());
        return true;
      },
    },
    trips,
    pusher: {
      send: async (id, m) => {
        if (id === failOn) throw Object.assign(new Error('boom'), { name: 'InternalServerError' });
        pushed.push([id, m]);
        return 'sent';
      },
    },
    log: () => undefined,
    now: () => now,
  });

const driverPositions = () => pushed.filter(([, m]) => m.type === 'driver_position');

beforeEach(() => {
  now = T0;
  watchers = { [CELL]: ['w1'], [ngeohash.neighbors(CELL)[0] as string]: ['w2'] };
  sockets = { 'passenger:p1': ['pc'], 'passenger:p2': ['pc2'] };
  pushed = [];
  failOn = undefined;
  lastAllowed = new Map();
  tripsById = { t1: trip('t1') };
  watchedCellsAsked = [];
});

describe('positions handler', () => {
  it('broadcasts an AVAILABLE car to watchers of its cell and the 8 neighbours, without the driver name or plate', async () => {
    expect(await handler()(stream(record(driverItem('AVAILABLE'))))).toEqual({ batchItemFailures: [] });
    expect(watchedCellsAsked[0]?.sort()).toEqual([CELL, ...ngeohash.neighbors(CELL)].sort());
    expect(pushed.map(([id]) => id).sort()).toEqual(['w1', 'w2']);
    expect(pushed[0]?.[1]).toEqual({ type: 'car', schemaVersion: 1, driverId: 'd1', category: 'STANDARD', position: POPAYAN, at: T0.toISOString() });
    expect(JSON.stringify(pushed)).not.toMatch(/Demo Driver|DEMO01/);
  });

  it(`sends at most one update per driver every ${POSITION_THROTTLE_MS} ms`, async () => {
    expect(POSITION_THROTTLE_MS).toBe(3000);
    const h = handler();
    await h(stream(record(driverItem('AVAILABLE'))));
    now = new Date(T0.getTime() + 200);
    await h(stream(record(driverItem('AVAILABLE'))));
    expect(pushed.filter(([id]) => id === 'w1')).toHaveLength(1);
    now = new Date(T0.getTime() + 3000);
    await h(stream(record(driverItem('AVAILABLE'))));
    expect(pushed.filter(([id]) => id === 'w1')).toHaveLength(2);
  });

  it('ON_TRIP: watchers get car.left and never car; only the trip passenger gets driver_position', async () => {
    await handler()(stream(record(onTripItem())));
    expect(pushed).toEqual(
      expect.arrayContaining([
        ['w1', { type: 'car.left', schemaVersion: 1, driverId: 'd1' }],
        ['w2', { type: 'car.left', schemaVersion: 1, driverId: 'd1' }],
        ['pc', { type: 'driver_position', schemaVersion: 1, tripId: 't1', position: TRIP_POS, at: T0.toISOString() }],
      ]),
    );
    expect(pushed).toHaveLength(3);
    expect(pushed.some(([, m]) => m.type === 'car')).toBe(false);
  });

  it('OFFLINE: watchers of the stored cell get car.left, even right after a car push', async () => {
    const h = handler();
    await h(stream(record(driverItem('AVAILABLE'))));
    await h(stream(record(driverItem('OFFLINE'))));
    expect(pushed.filter(([id, m]) => id === 'w1' && m.type === 'car.left')).toHaveLength(1);
  });

  it('OFFLINE positions every 200 ms send car.left at most once per window', async () => {
    const h = handler();
    for (let k = 0; k < 10; k++) {
      now = new Date(T0.getTime() + k * 200);
      await h(stream(record(driverItem('OFFLINE'), now)));
    }
    expect(pushed.filter(([id, m]) => id === 'w1' && m.type === 'car.left')).toHaveLength(1);
  });

  it('ON_TRIP: car.left goes out once per trip, not on every position during the trip', async () => {
    const h = handler();
    for (const ms of [0, 3500, 7000, 10500]) {
      now = new Date(T0.getTime() + ms);
      await h(stream(record(onTripItem(), now)));
    }
    expect(pushed.filter(([id, m]) => id === 'w1' && m.type === 'car.left')).toHaveLength(1);
    expect(pushed.filter(([id, m]) => id === 'pc' && m.type === 'driver_position')).toHaveLength(4);
  });

  it('ignores items that are not drivers, and drivers with no position or cell', async () => {
    await handler()(
      stream(
        record({ PK: 'TRIP#t1', SK: 'META', entity: 'TRIP', id: 't1' }),
        record(driverItem('AVAILABLE', { position: undefined, geohash5: undefined })),
      ),
    );
    expect(pushed).toEqual([]);
  });

  it('ON_TRIP right after an AVAILABLE update still tells watchers the car left (its own throttle scope)', async () => {
    const h = handler();
    await h(stream(record(driverItem('AVAILABLE'))));
    now = new Date(T0.getTime() + 500);
    await h(stream(record(onTripItem(), now)));
    expect(pushed.filter(([id, m]) => id === 'w1' && m.type === 'car.left')).toHaveLength(1);
  });

  it(`skips records older than ${30} s (a late position must not reach a later trip's passenger)`, async () => {
    now = new Date(T0.getTime() + 31_000);
    await handler()(stream(record(onTripItem(), T0), record(driverItem('AVAILABLE'), T0)));
    expect(pushed).toEqual([]);
  });

  it('a failing push reports that record and stops, so the stream retries from it', async () => {
    failOn = 'w1';
    const first = record(driverItem('OFFLINE'));
    const res = await handler()(stream(first, record(driverItem('OFFLINE', { id: 'd2', PK: 'DRIVER#d2' }))));
    expect(res).toEqual({ batchItemFailures: [{ itemIdentifier: first.dynamodb?.SequenceNumber }] });
  });

  // --- Issue #41 (part of #28): the reader trusts only the image's `tripId` and `tripPosition` ---

  it('#15 reproduction: a late image of trip A never reaches the passenger of trip B', async () => {
    // The driver `d1` has moved on to trip `t2` for passenger `p2`; the reservation would answer `t2`.
    // A late image still names the old trip `t1`, which `trips.get` no longer finds.
    tripsById = { t2: trip('t2', { passengerId: 'p2', driverId: 'd1', state: 'ACCEPTED' }) };
    let activeTripIdCalls = 0;
    const trips = {
      get: async (id: string) => tripsById[id] ?? null,
      activeTripId: async () => {
        activeTripIdCalls++;
        return 't2';
      },
    };
    await handler(trips)(stream(record(onTripItem({ tripId: 't1' }))));
    expect(activeTripIdCalls).toBe(0);
    expect(driverPositions()).toEqual([]);
    expect(pushed.some(([id]) => id === 'pc2')).toBe(false);
  });

  it('the recipient comes from the trip the image names, not the reservation', async () => {
    let activeTripIdCalls = 0;
    const trips = {
      get: async (id: string) => tripsById[id] ?? null,
      activeTripId: async () => {
        activeTripIdCalls++;
        return 't2';
      },
    };

    // The named trip `t1` is COMPLETED; the reservation would answer the active `t2` of passenger `p2`.
    tripsById = { t1: trip('t1', { state: 'COMPLETED' }), t2: trip('t2', { passengerId: 'p2', driverId: 'd1' }) };
    await handler(trips)(stream(record(onTripItem())));
    expect(driverPositions()).toEqual([]);

    // The named trip `t1` is active and driven by `d1`: exactly one position, to `t1`'s passenger,
    // with the image's `tripPosition` (not its map `position`).
    pushed = [];
    lastAllowed = new Map();
    tripsById = { t1: trip('t1', { passengerId: 'p1', driverId: 'd1', state: 'ACCEPTED' }), t2: trip('t2', { passengerId: 'p2', driverId: 'd1' }) };
    await handler(trips)(stream(record(onTripItem())));
    expect(driverPositions()).toEqual([['pc', { type: 'driver_position', schemaVersion: 1, tripId: 't1', position: TRIP_POS, at: T0.toISOString() }]]);

    expect(activeTripIdCalls).toBe(0);
  });

  it('images that do not prove an in-flight trip of this driver send no driver_position', async () => {
    // A reservation-based reader would answer the active `t2` (this driver, passenger `p2`) and deliver
    // there; the correct reader never consults it. Each case carries that active `t2`, so a fallback would
    // really push a `driver_position` (the absence is a real drop, not a swallowed batch failure).
    const activeT2 = (): Record<string, Trip> => ({ t2: trip('t2', { passengerId: 'p2', driverId: 'd1', state: 'ACCEPTED' }) });
    const cases: { name: string; item: Record<string, unknown>; trips: Record<string, Trip> }[] = [
      { name: 'accept image (no tripPosition)', item: driverItem('ON_TRIP', { tripId: 't1' }), trips: { ...activeT2(), t1: trip('t1') } },
      { name: 'release image (AVAILABLE)', item: driverItem('AVAILABLE'), trips: { ...activeT2(), t1: trip('t1') } },
      { name: 'ON_TRIP without a tripId', item: driverItem('ON_TRIP', { tripPosition: TRIP_POS }), trips: { ...activeT2(), t1: trip('t1') } },
      { name: 'trip not found', item: onTripItem({ tripId: 'gone' }), trips: activeT2() },
      { name: 'trip in REQUESTED', item: onTripItem(), trips: { ...activeT2(), t1: trip('t1', { state: 'REQUESTED' }) } },
      { name: 'trip in COMPLETED', item: onTripItem(), trips: { ...activeT2(), t1: trip('t1', { state: 'COMPLETED' }) } },
      { name: 'trip in RATED', item: onTripItem(), trips: { ...activeT2(), t1: trip('t1', { state: 'RATED' }) } },
      { name: 'trip in CANCELLED', item: onTripItem(), trips: { ...activeT2(), t1: trip('t1', { state: 'CANCELLED' }) } },
      { name: 'trip driven by someone else', item: onTripItem(), trips: { ...activeT2(), t1: trip('t1', { driverId: 'other' }) } },
    ];
    let activeTripIdCalls = 0;
    const trips = {
      get: async (id: string) => tripsById[id] ?? null,
      activeTripId: async () => {
        activeTripIdCalls++;
        return 't2';
      },
    };
    for (const c of cases) {
      pushed = [];
      lastAllowed = new Map();
      tripsById = c.trips;
      const res = await handler(trips)(stream(record(c.item)));
      expect(res, c.name).toEqual({ batchItemFailures: [] });
      expect(driverPositions(), c.name).toEqual([]);
    }
    expect(activeTripIdCalls).toBe(0);
  });

  it('a rejected image does not take the position throttle slot', async () => {
    const activeT1 = { t1: trip('t1', { passengerId: 'p1', driverId: 'd1', state: 'ACCEPTED' }) };
    const rejections: { name: string; item: Record<string, unknown>; trips: Record<string, Trip> }[] = [
      { name: 'no tripPosition', item: driverItem('ON_TRIP', { tripId: 't1' }), trips: activeT1 },
      { name: 'no tripId', item: driverItem('ON_TRIP', { tripPosition: TRIP_POS }), trips: activeT1 },
      { name: 'trip not found', item: onTripItem({ tripId: 'gone' }), trips: activeT1 },
      { name: 'REQUESTED', item: onTripItem({ tripId: 'bad' }), trips: { ...activeT1, bad: trip('bad', { state: 'REQUESTED' }) } },
      { name: 'COMPLETED', item: onTripItem({ tripId: 'bad' }), trips: { ...activeT1, bad: trip('bad', { state: 'COMPLETED' }) } },
      { name: 'RATED', item: onTripItem({ tripId: 'bad' }), trips: { ...activeT1, bad: trip('bad', { state: 'RATED' }) } },
      { name: 'CANCELLED', item: onTripItem({ tripId: 'bad' }), trips: { ...activeT1, bad: trip('bad', { state: 'CANCELLED' }) } },
      { name: 'other driver', item: onTripItem({ tripId: 'bad' }), trips: { ...activeT1, bad: trip('bad', { driverId: 'other' }) } },
    ];
    for (const c of rejections) {
      pushed = [];
      lastAllowed = new Map();
      tripsById = c.trips;
      const h = handler();
      // A rejected ON_TRIP image...
      await h(stream(record(c.item)));
      // ...then a valid image of the same driver, at the same instant, is still delivered.
      await h(stream(record(onTripItem())));
      now = new Date(T0.getTime() + POSITION_THROTTLE_MS - 1); // a second valid image inside the window is throttled
      await h(stream(record(onTripItem(), now)));
      now = T0;
      expect(driverPositions(), c.name).toHaveLength(1);
      expect(driverPositions()[0]?.[1], c.name).toMatchObject({ type: 'driver_position', tripId: 't1', position: TRIP_POS });
    }
  });

  it('a trip in DRIVER_ARRIVED or IN_PROGRESS still delivers the driver position', async () => {
    for (const state of ['DRIVER_ARRIVED', 'IN_PROGRESS'] as TripState[]) {
      pushed = [];
      lastAllowed = new Map();
      tripsById = { t1: trip('t1', { state }) };
      await handler()(stream(record(onTripItem())));
      expect(driverPositions(), state).toHaveLength(1);
    }
  });

  it('car.left goes out once per trip named by the image', async () => {
    // Keyed by the image's tripId: every image of t1 — the accept image (no `tripPosition`) and the
    // later position images alike — sends one `car.left`; an image of t2 sends another.
    tripsById = { t1: trip('t1'), t2: trip('t2') };
    const h = handler();
    const leftToW1 = () => pushed.filter(([id, m]) => id === 'w1' && m.type === 'car.left').length;
    now = T0;
    await h(stream(record(driverItem('ON_TRIP', { tripId: 't1' })))); // accept image: tripId, no tripPosition
    expect(leftToW1()).toBe(1);
    now = new Date(T0.getTime() + 200);
    await h(stream(record(onTripItem({ tripId: 't2' }), now))); // another trip inside the 3 s window: no per-driver gate
    expect(leftToW1()).toBe(2);
    // Later images of t1 (not keyed on `tripPosition`, so they share the accept image's slot), even hours
    // or days apart, never send it again: the marker outlives the trip.
    for (const ms of [3500, 3 * 60 * 60 * 1000 + 1, 7 * 24 * 60 * 60 * 1000]) {
      now = new Date(T0.getTime() + ms);
      await h(stream(record(onTripItem({ tripId: 't1' }), now)));
      expect(leftToW1()).toBe(2);
    }

    // car.left is keyed only on the image's `tripId`, decided before the eligibility checks that gate
    // `driver_position`: an image naming a COMPLETED trip, a trip `trips.get` does not find, or a trip of
    // another driver still removes the car from the watchers' map. (A variant that required an active trip
    // — a non-null `trips.get`, a matching `driverId` or an on-trip state — would send nothing here.)
    tripsById = { ...tripsById, done: trip('done', { state: 'COMPLETED' }), elsewhere: trip('elsewhere', { driverId: 'other' }) };
    now = new Date(T0.getTime() + 10500);
    await h(stream(record(onTripItem({ tripId: 'done' }), now))); // COMPLETED trip → one more car.left
    expect(leftToW1()).toBe(3);
    now = new Date(T0.getTime() + 14000);
    await h(stream(record(onTripItem({ tripId: 'done' }), now))); // same trip again → no new car.left
    expect(leftToW1()).toBe(3);
    now = new Date(T0.getTime() + 17500);
    await h(stream(record(onTripItem({ tripId: 'missing' }), now))); // trips.get finds nothing → still car.left
    expect(leftToW1()).toBe(4);
    now = new Date(T0.getTime() + 21000);
    await h(stream(record(onTripItem({ tripId: 'elsewhere' }), now))); // another driver's trip → still car.left
    expect(leftToW1()).toBe(5);

    // Without a tripId it falls back to the short per-driver window (POSITION_THROTTLE_MS), keyed per
    // driver — a shared slot or a shorter window would change these counts.
    pushed = [];
    lastAllowed = new Map();
    const h2 = handler();
    const leftTo = (driverId: string) =>
      pushed.filter(([id, m]) => id === 'w1' && m.type === 'car.left' && m.driverId === driverId).length;
    now = T0;
    await h2(stream(record(driverItem('ON_TRIP'), now)));
    expect(leftTo('d1')).toBe(1);
    now = new Date(T0.getTime() + 200);
    await h2(stream(record(driverItem('ON_TRIP', { id: 'd2', PK: 'DRIVER#d2' }), now)));
    expect(leftTo('d2')).toBe(1); // a per-driver window, not one slot shared across drivers
    now = new Date(T0.getTime() + POSITION_THROTTLE_MS - 1);
    await h2(stream(record(driverItem('ON_TRIP'), now)));
    expect(leftTo('d1')).toBe(1); // still inside d1's window — a shorter (e.g. 1,000 ms) fallback would have fired
    now = new Date(T0.getTime() + POSITION_THROTTLE_MS);
    await h2(stream(record(driverItem('ON_TRIP', { tripPosition: TRIP_POS }), now))); // a tripPosition alone falls back too
    expect(leftTo('d1')).toBe(2);
  });

  it('ADR 0009 records the trip-bound position', async () => {
    const fs = await import('node:fs/promises');
    const url = await import('node:url');
    const path = url.fileURLToPath(new URL('../../../docs/decisions/0009-trip-bound-position.md', import.meta.url));
    const text = await fs.readFile(path, 'utf8');
    const flat = text.replace(/\s+/g, ' ');
    const section = (title: string): string => ((flat.split(`## ${title}`)[1] ?? '').split(' ## ')[0] ?? '');

    expect(text).toMatch(/^Status: Proposed(?: \(\d{4}-\d{2}-\d{2}\))?$/m);
    expect(text.toLowerCase()).toContain('unit test');
    expect(text.toLowerCase()).toMatch(/not end to end|not end-to-end/);

    // The absence guarantee itself must be the thing proven by unit tests and not end to end — bind the
    // subject to the predicate, so an ADR that proves the absence end to end (mentioning unit tests and
    // "not end to end" only for the throttle) or that claims it is NOT proven by unit tests fails here.
    const low = flat.toLowerCase();
    expect(low).toMatch(/absence guarantee.{0,120}\bis proven by unit tests\b.{0,120}not end[ -]to[ -]end/);
    expect(low).not.toMatch(/absence guarantee.{0,160}\bproven end[ -]to[ -]end\b/);
    expect(low).not.toMatch(/absence guarantee.{0,120}\bnot proven by unit tests\b/);

    // The Decision must state the rule affirmatively — the reader trusts these two attributes, it does
    // not ignore them — and run the checks before the throttle slot. A negating ADR fails here.
    const decision = section('Decision');
    expect(decision).toContain('names its trip');
    expect(decision).toContain('trusts only `tripId` and `tripPosition`');
    expect(decision).toMatch(/\bchecks run before the (reader takes the `position` )?throttle slot\b/);

    // Still open keeps the two follow-ups the issue names (not just a bare `#15`), both tracked in #15.
    const open = section('Still open');
    expect(open).toContain('first written after trip B');
    expect(open).toContain('drop-off point');
    expect(open).toContain('#15');
  });
});
