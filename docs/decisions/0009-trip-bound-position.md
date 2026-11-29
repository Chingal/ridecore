# ADR 0009: A driver position reaches only the passenger of the trip the image names

Date: 2026-11-27.
Status: Proposed (2026-11-27)

Supersedes the late-record limit noted as a known limit in ADR 0005.

## Context

The positions mapping (ADR 0005) turns driver items from the table stream into map pushes. An on-trip
driver's position (`driver_position`) must reach only the passenger of that driver's current trip.

The first reader took the coordinates from the stream image but the recipient from the driver's current
reservation (`activeTripId('DRIVER', id)`). The two could name different trips: a position written late
during trip A, delivered while the driver is already on trip B, reached trip B's passenger with trip A's
coordinates. ADR 0005 noted this as a known limit, "a record from the previous trip that arrives late,
but within 30 s, can give the new trip's passenger that driver's position", because the driver item did
not name its trip.

Issue #40 (part of #28) made the driver item name its trip: accepting a trip sets `tripId` (with no
`tripPosition`), and every later position write during that trip also sets `tripPosition` to those
coordinates, bound to the same `tripId`. With that in place the reader no longer needs the reservation.

## Decision

**The image names its trip; the reader trusts only `tripId` and `tripPosition`.** For an `ON_TRIP` image
the reader reads the recipient from the trip the image names (`trips.get(tripId)`), never from the
driver's current reservation, and pushes the image's `tripPosition`, never its map `position`. A
`driver_position` is sent only when the image carries both `tripId` and `tripPosition`, `trips.get` finds
the trip, the trip's `driverId` is the image's driver, and the trip is in an on-trip state (`ACCEPTED`,
`DRIVER_ARRIVED` or `IN_PROGRESS`). An accept image (no `tripPosition`), a release image (`AVAILABLE`, no
`tripId`), an `ON_TRIP` image without `tripId`, an unknown trip, a finished or not-yet-accepted trip, or a
trip driven by someone else all send nothing.

**The checks run before the throttle slot.** The eligibility checks run before the reader takes the
`position` throttle slot, so a rejected image never spends it: a valid image of the same driver right
after it, at the same instant, is still delivered.

**`car.left` stays keyed on the image's `tripId`.** It goes to the watchers once per trip, keyed on the
image's `tripId`; several images of one trip send it once, an image of another trip sends it again, and an
`ON_TRIP` image without `tripId` falls back to the short per-driver window, as the no-reservation case
did before. The per-trip marker lasts 30 days, so `car.left` goes out
once for the whole trip; the lifecycle sets no maximum, so a trip left open past 30 days would send it once more.

## Consequences

- A passenger can no longer see the location of a driver who is now serving someone else.
- The absence guarantee ("a late image of trip A never reaches the passenger of trip B") is proven by
  unit tests over the reader (`tests/unit/realtime/positions.test.ts`), not end to end: asserting an
  absence over WebSockets depends on delivery order and is not deterministic, so the e2e flow stays a
  positive check.
- A dropped record leaves the passenger waiting for the next eligible position write, which can take longer
  than the 3 s throttle window. Positions are best effort, so the next write replaces the lost one.

## Still open

- A sample captured during trip A but first written after trip B's accept, and the release image still
  showing trip A's drop-off point on the public map, are out of scope here and tracked in #15.
- A driver already on a trip before the `tripId` change (#40) landed carries no `tripId` until their next
  accept, so their `ON_TRIP` images send no `driver_position` in the meantime; this is out of scope.
- The `position` throttle slot is still taken just before the push, so a push that then fails loses its
  retry for that window (review checklist C11); it is left as a follow-up because the next write recovers.
