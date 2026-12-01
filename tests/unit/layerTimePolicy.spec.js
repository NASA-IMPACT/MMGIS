import { describe, test, expect, vi } from 'vitest'
import {
    resolveTimePolicy,
    resolveTemporalExtent,
    parseISODuration,
    stepsBetween,
    addDuration,
    layerRequestWindow,
    isPeriodicRequest,
    takesPeriodWindow,
    periodAnchorOf,
    temporalExtentOf,
} from '../../src/essence/Basics/TimeControl_/layerTimePolicy'

/**
 * Every time a layer config names is UTC. The timezone is pinned behind UTC
 * so a reader that fell back to local time would surface here. `vi.hoisted`
 * runs before the imports, so the module loads with the offset already set.
 */
vi.hoisted(() => {
    process.env.TZ = 'America/Los_Angeles'
})

// Injected "now" so results are exact: mid-afternoon UTC.
const NOW = new Date('2026-08-25T15:42:31.500Z')

describe('layer time policy', () => {
    describe('parseISODuration', () => {
        test.each([
            ['P1D', { days: 1 }],
            ['PT1H', { hours: 1 }],
            ['P1M', { months: 1 }],
            ['P2W', { weeks: 2 }],
            ['P1DT12H', { days: 1, hours: 12 }],
        ])('parses %s', (value, expected) => {
            expect(parseISODuration(value)).toMatchObject(expected)
        })

        test.each([['garbage'], ['P'], ['1D'], ['']])('rejects %s', (value) => {
            expect(parseISODuration(value)).toBeNull()
        })
    })

    describe('resolveTimePolicy', () => {
        test('concrete ISO datetimes pass through, normalized', () => {
            expect(
                resolveTimePolicy('2025-01-12T23:59:59+00:00', { now: NOW }),
            ).toBe('2025-01-12T23:59:59Z')
        })

        test('concrete datetimes with no zone are read in UTC', () => {
            expect(resolveTimePolicy('2025-01-12T23:59', { now: NOW })).toBe(
                '2025-01-12T23:59:00Z'
            )
            expect(
                resolveTimePolicy('2025/01/12 23:59:59', { now: NOW })
            ).toBe('2025-01-12T23:59:59Z')
        })

        test('a zone a looser datetime names is kept', () => {
            expect(
                resolveTimePolicy('2025/01/12 23:59:59 GMT+0200', { now: NOW })
            ).toBe('2025-01-12T21:59:59Z')
        })

        test('absent or unparseable values resolve to null', () => {
            expect(resolveTimePolicy(null, { now: NOW })).toBeNull()
            expect(resolveTimePolicy(undefined, { now: NOW })).toBeNull()
            expect(resolveTimePolicy('', { now: NOW })).toBeNull()
            expect(resolveTimePolicy('not-a-date', { now: NOW })).toBeNull()
            expect(resolveTimePolicy('now - garbage', { now: NOW })).toBeNull()
        })

        test('an offset past the representable date range resolves to null', () => {
            // Durations are unbounded; these push the Date past its
            // +/-273,790-year limit, where toISOString() would throw.
            expect(
                resolveTimePolicy('now - P999999999Y', { now: NOW }),
            ).toBeNull()
            expect(
                resolveTimePolicy('now + P20000000000D', { now: NOW }),
            ).toBeNull()
        })

        test('"now" is the raw current moment — no rounding (veda-ui rule)', () => {
            expect(resolveTimePolicy('now', { now: NOW })).toBe(
                '2026-08-25T15:42:31Z',
            )
        })

        test('offsets: "now - P1D" and forecast-style "now + P5D"', () => {
            expect(resolveTimePolicy('now - P1D', { now: NOW })).toBe(
                '2026-08-24T15:42:31Z',
            )
            expect(resolveTimePolicy('now + P5D', { now: NOW })).toBe(
                '2026-08-30T15:42:31Z',
            )
        })

        test('sub-day and calendar-unit offsets use date math, not ms math', () => {
            expect(resolveTimePolicy('now - PT6H', { now: NOW })).toBe(
                '2026-08-25T09:42:31Z',
            )
            // One month back from late August is late July — a fixed-ms
            // implementation would drift.
            expect(resolveTimePolicy('now - P1M', { now: NOW })).toBe(
                '2026-07-25T15:42:31Z',
            )
        })

        test('spacing around the sign is flexible', () => {
            expect(resolveTimePolicy('now-P1D', { now: NOW })).toBe(
                '2026-08-24T15:42:31Z',
            )
            expect(resolveTimePolicy('now  +  P1D', { now: NOW })).toBe(
                '2026-08-26T15:42:31Z',
            )
        })

        test('"/unit" rounds down to the start of that UTC unit', () => {
            expect(resolveTimePolicy('now/d', { now: NOW })).toBe(
                '2026-08-25T00:00:00Z',
            )
            expect(resolveTimePolicy('now/h', { now: NOW })).toBe(
                '2026-08-25T15:00:00Z',
            )
            expect(resolveTimePolicy('now/M', { now: NOW })).toBe(
                '2026-08-01T00:00:00Z',
            )
            expect(resolveTimePolicy('now/y', { now: NOW })).toBe(
                '2026-01-01T00:00:00Z',
            )
        })

        test('rounding applies after the offset', () => {
            expect(resolveTimePolicy('now - P1D/d', { now: NOW })).toBe(
                '2026-08-24T00:00:00Z',
            )
            expect(resolveTimePolicy('now-P1D / d', { now: NOW })).toBe(
                '2026-08-24T00:00:00Z',
            )
        })

        test('a time already on the unit boundary rounds to itself', () => {
            const midnight = new Date('2026-08-25T00:00:00Z')
            expect(resolveTimePolicy('now/d', { now: midnight })).toBe(
                '2026-08-25T00:00:00Z',
            )
        })

        test('rounding keeps years 0-99 as written', () => {
            expect(resolveTimePolicy('now - P2000Y/y', { now: NOW })).toBe(
                '0026-01-01T00:00:00Z',
            )
        })

        test('an unknown rounding unit resolves to null', () => {
            expect(resolveTimePolicy('now/q', { now: NOW })).toBeNull()
            expect(resolveTimePolicy('now/toString', { now: NOW })).toBeNull()
            expect(resolveTimePolicy('now/D', { now: NOW })).toBeNull()
            expect(resolveTimePolicy('now/d - P1D', { now: NOW })).toBeNull()
        })
    })

    describe('resolveTemporalExtent', () => {
        test('without an interval both policies resolve, nothing snaps', () => {
            expect(
                resolveTemporalExtent(
                    {
                        dataStartTime: '2026-08-15T00:00:00Z',
                        dataEndTime: 'now',
                    },
                    { now: NOW },
                ),
            ).toEqual({
                start: '2026-08-15T00:00:00Z',
                end: '2026-08-25T15:42:31Z',
            })
        })

        test('a 7-day cadence begun ten days ago ends three days ago, not now', () => {
            // NOW is Aug 25; steps land Aug 15, Aug 22, (Aug 29 is future).
            expect(
                resolveTemporalExtent(
                    {
                        dataStartTime: '2026-08-15T00:00:00Z',
                        dataEndTime: 'now',
                        interval: 'P7D',
                    },
                    { now: NOW },
                ),
            ).toEqual({
                start: '2026-08-15T00:00:00Z',
                end: '2026-08-22T00:00:00Z',
            })
        })

        test('an end exactly on a step stays put', () => {
            expect(
                resolveTemporalExtent(
                    {
                        dataStartTime: '2026-08-01T00:00:00Z',
                        dataEndTime: '2026-08-15T00:00:00Z',
                        interval: 'P7D',
                    },
                    { now: NOW },
                ),
            ).toEqual({
                start: '2026-08-01T00:00:00Z',
                end: '2026-08-15T00:00:00Z',
            })
        })

        test('a concrete off-step end also floors — no data exists there', () => {
            expect(
                resolveTemporalExtent(
                    {
                        dataStartTime: '2026-08-01T00:00:00Z',
                        dataEndTime: '2026-08-20T00:00:00Z',
                        interval: 'P7D',
                    },
                    { now: NOW },
                ),
            ).toEqual({
                start: '2026-08-01T00:00:00Z',
                end: '2026-08-15T00:00:00Z',
            })
        })

        test('monthly cadence steps by calendar months, not fixed ms', () => {
            expect(
                resolveTemporalExtent(
                    {
                        dataStartTime: '2026-01-15T00:00:00Z',
                        dataEndTime: 'now',
                        interval: 'P1M',
                    },
                    { now: NOW },
                ),
            ).toEqual({
                start: '2026-01-15T00:00:00Z',
                end: '2026-08-15T00:00:00Z',
            })
        })

        test('monthly cadence stays anchored to the start day-of-month', () => {
            // Jan 31 + N months in one calendar operation: Jul 31 fits,
            // Aug 31 is past NOW. Iterated stepping would have drifted
            // to Mar 3 at the first short month.
            expect(
                resolveTemporalExtent(
                    {
                        dataStartTime: '2026-01-31T00:00:00Z',
                        dataEndTime: 'now',
                        interval: 'P1M',
                    },
                    { now: NOW },
                ),
            ).toEqual({
                start: '2026-01-31T00:00:00Z',
                end: '2026-07-31T00:00:00Z',
            })
        })

        test('policy start anchors the grid too', () => {
            // start = now - P1M = Jul 25 15:42:31; weekly steps reach
            // Aug 22 15:42:31 before overshooting NOW.
            expect(
                resolveTemporalExtent(
                    {
                        dataStartTime: 'now - P1M',
                        dataEndTime: 'now',
                        interval: 'P7D',
                    },
                    { now: NOW },
                ),
            ).toEqual({
                start: '2026-07-25T15:42:31Z',
                end: '2026-08-22T15:42:31Z',
            })
        })

        test('an end before the start clamps to the start', () => {
            expect(
                resolveTemporalExtent(
                    {
                        dataStartTime: '2026-08-20T00:00:00Z',
                        dataEndTime: '2026-08-10T00:00:00Z',
                        interval: 'P1D',
                    },
                    { now: NOW },
                ),
            ).toEqual({
                start: '2026-08-20T00:00:00Z',
                end: '2026-08-20T00:00:00Z',
            })
        })

        test.each([['every tuesday'], ['P0D'], ['PT0S']])(
            'interval %s is ignored, never breaking the extent',
            (interval) => {
                expect(
                    resolveTemporalExtent(
                        {
                            dataStartTime: '2026-08-15T00:00:00Z',
                            dataEndTime: 'now',
                            interval,
                        },
                        { now: NOW },
                    ),
                ).toEqual({
                    start: '2026-08-15T00:00:00Z',
                    end: '2026-08-25T15:42:31Z',
                })
            },
        )

        test('an interval without a start has no anchor — end unsnapped', () => {
            expect(
                resolveTemporalExtent(
                    { dataEndTime: 'now', interval: 'P7D' },
                    { now: NOW },
                ),
            ).toEqual({ start: null, end: '2026-08-25T15:42:31Z' })
        })

        test('an out-of-range policy nulls only its own end, never throws', () => {
            // The bulk `layers:getTemporalExtent` handler resolves every
            // layer in one pass — one unbounded config must not reject it.
            expect(
                resolveTemporalExtent(
                    {
                        dataStartTime: '2026-01-01T00:00:00Z',
                        dataEndTime: 'now + P999999999Y',
                    },
                    { now: NOW },
                ),
            ).toEqual({ start: '2026-01-01T00:00:00Z', end: null })
        })

        test('a cadence longer than the span floors to the start itself', () => {
            // The last 1000-year step at or before now is step 0.
            expect(
                resolveTemporalExtent(
                    {
                        dataStartTime: '2020-01-01T00:00:00Z',
                        dataEndTime: 'now',
                        interval: 'P1000Y',
                    },
                    { now: NOW },
                ),
            ).toEqual({
                start: '2020-01-01T00:00:00Z',
                end: '2020-01-01T00:00:00Z',
            })
        })

        test('an absent time block resolves to a null extent', () => {
            expect(resolveTemporalExtent(undefined, { now: NOW })).toEqual({
                start: null,
                end: null,
            })
            expect(resolveTemporalExtent(null, { now: NOW })).toEqual({
                start: null,
                end: null,
            })
        })
    })
})

describe('stepsBetween', () => {
    const at = (iso) => new Date(iso)
    const step = (iso) => parseISODuration(iso)

    test.each([
        ['PT1H', '2026-09-21T06:00:00Z', '2026-09-22T00:00:00Z', 18],
        ['PT1H', '2026-09-21T06:00:00Z', '2026-09-21T11:40:00Z', 5],
        ['PT1H', '2026-09-21T06:00:00Z', '2026-09-21T11:20:00Z', 5],
        ['PT1H', '2026-09-21T06:00:00Z', '2026-09-21T02:30:00Z', -4],
        ['P1D', '2026-09-01T00:00:00Z', '2026-09-04T00:00:00Z', 3],
        ['P1M', '2026-01-31T00:00:00Z', '2026-02-28T00:00:00Z', 1],
        ['P1M', '2026-01-31T00:00:00Z', '2026-03-31T00:00:00Z', 2],
        ['P1Y', '2024-02-29T00:00:00Z', '2026-02-28T00:00:00Z', 2],
        ['PT1H', '2026-09-21T06:00:00Z', '2026-09-21T03:00:00Z', -3],
        ['PT1H', '2026-09-21T06:00:00Z', '2026-09-21T06:00:00Z', 0],
    ])('%s from %s to %s is %i steps', (s, from, to, expected) => {
        expect(stepsBetween(at(from), at(to), step(s))).toBe(expected)
    })
})

describe('addDuration month clamp', () => {
    test('a month step from a month end lands on the next month end, not the overflow', () => {
        expect(addDuration(new Date('2026-01-31T00:00:00Z'), parseISODuration('P1M'), 1).toISOString()).toBe('2026-02-28T00:00:00.000Z')
        expect(addDuration(new Date('2024-01-31T00:00:00Z'), parseISODuration('P1M'), 1).toISOString()).toBe('2024-02-29T00:00:00.000Z')
        expect(addDuration(new Date('2026-03-31T00:00:00Z'), parseISODuration('P1M'), -1).toISOString()).toBe('2026-02-28T00:00:00.000Z')
    })
    test('a day step still crosses month ends the ordinary way', () => {
        expect(addDuration(new Date('2026-01-31T00:00:00Z'), parseISODuration('P1D'), 1).toISOString()).toBe('2026-02-01T00:00:00.000Z')
    })
})

describe('layerRequestWindow', () => {
    const WINDOW_START = '2026-07-26T15:42:31Z'
    const CURSOR = '2026-08-25T15:42:31Z'
    const passthrough = { start: WINDOW_START, end: CURSOR, periodic: false }
    const time = (fields) => ({ enabled: true, type: 'requery', ...fields })
    const at = (fields, cursor = CURSOR) =>
        layerRequestWindow(time(fields), WINDOW_START, cursor)

    test('a layer without an interval requests the Time Control window', () => {
        expect(at({})).toEqual(passthrough)
        expect(at({ interval: 'garbage' })).toEqual(passthrough)
        expect(at({ interval: 'P0D' })).toEqual(passthrough)
    })

    test('steps periods from a dataStartTime with no zone read in UTC', () => {
        expect(
            at(
                { interval: 'P1D', dataStartTime: '2026-01-01T06:00' },
                '2026-08-25T03:00:00Z'
            )
        ).toEqual({
            start: '2026-08-24T06:00:00Z',
            end: '2026-08-25T05:59:59Z',
            periodic: true,
        })
    })

    test('a disabled or absent time block requests the window', () => {
        expect(
            layerRequestWindow(
                { enabled: false, interval: 'P1D' },
                WINDOW_START,
                CURSOR
            )
        ).toEqual(passthrough)
        expect(layerRequestWindow(null, WINDOW_START, CURSOR)).toEqual(
            passthrough
        )
    })

    test('P1D without an anchor requests the UTC day, ending on its last second', () => {
        expect(at({ interval: 'P1D' })).toEqual({
            start: '2026-08-25T00:00:00Z',
            end: '2026-08-25T23:59:59Z',
            periodic: true,
        })
    })

    test('P1Y, P1M and PT1H without an anchor follow UTC calendar boundaries', () => {
        expect(at({ interval: 'P1Y' })).toEqual({
            start: '2026-01-01T00:00:00Z',
            end: '2026-12-31T23:59:59Z',
            periodic: true,
        })
        expect(at({ interval: 'P1M' })).toEqual({
            start: '2026-08-01T00:00:00Z',
            end: '2026-08-31T23:59:59Z',
            periodic: true,
        })
        expect(at({ interval: 'PT1H' })).toEqual({
            start: '2026-08-25T15:00:00Z',
            end: '2026-08-25T15:59:59Z',
            periodic: true,
        })
    })

    test('a cursor exactly on a boundary opens the next period', () => {
        expect(at({ interval: 'P1D' }, '2026-08-25T00:00:00Z')).toEqual({
            start: '2026-08-25T00:00:00Z',
            end: '2026-08-25T23:59:59Z',
            periodic: true,
        })
    })

    test('P1M anchored on Jan 31 steps from the anchor without overlapping', () => {
        const monthly = (cursor) =>
            at(
                { interval: 'P1M', dataStartTime: '2025-01-31T00:00:00Z' },
                cursor
            )
        // Jan 31 + 1 month clamps to Feb 28; + 2 months lands on Mar 31.
        const feb = monthly('2025-02-15T12:00:00Z')
        const mar = monthly('2025-03-15T12:00:00Z')
        expect(feb).toEqual({
            start: '2025-01-31T00:00:00Z',
            end: '2025-02-27T23:59:59Z',
            periodic: true,
        })
        expect(mar).toEqual({
            start: '2025-02-28T00:00:00Z',
            end: '2025-03-30T23:59:59Z',
            periodic: true,
        })
        expect(new Date(feb.end).getTime()).toBeLessThan(
            new Date(mar.start).getTime()
        )
        expect(monthly('2025-04-01T00:00:00Z').start).toBe(
            '2025-03-31T00:00:00Z'
        )
    })

    test('an anchored cadence that is not a calendar unit steps from the anchor', () => {
        expect(
            at(
                { interval: 'P7D', dataStartTime: '2026-08-01T06:00:00Z' },
                '2026-08-15T00:00:00Z'
            )
        ).toEqual({
            start: '2026-08-08T06:00:00Z',
            end: '2026-08-15T05:59:59Z',
            periodic: true,
        })
    })

    test('a cursor before the anchor requests the window', () => {
        expect(
            at({ interval: 'P1D', dataStartTime: '2026-09-01T00:00:00Z' })
        ).toEqual(passthrough)
    })

    test('a "now - P1Y" dataStartTime anchors nothing', () => {
        expect(
            at({ interval: 'P1D', dataStartTime: 'now - P1Y' })
        ).toEqual({
            start: '2026-08-25T00:00:00Z',
            end: '2026-08-25T23:59:59Z',
            periodic: true,
        })
        expect(
            at({ interval: 'P7D', dataStartTime: 'now - P1Y' })
        ).toEqual(passthrough)
    })

    test('a cadence under an hour is a run of scenes, not a period', () => {
        expect(at({ interval: 'PT30M' })).toEqual(passthrough)
        expect(
            at({ interval: 'PT30M', dataStartTime: '2026-01-01T00:00:00Z' })
        ).toEqual(passthrough)
    })

    test('a week without an anchor is ambiguous and requests the window', () => {
        expect(at({ interval: 'P1W' })).toEqual(passthrough)
        expect(at({ interval: 'P7D' })).toEqual(passthrough)
    })

    test('a local layer is placed like any other', () => {
        expect(at({ interval: 'P1D', type: 'local' })).toEqual({
            start: '2026-08-25T00:00:00Z',
            end: '2026-08-25T23:59:59Z',
            periodic: true,
        })
    })

    test('an unreadable cursor or out-of-range period requests the window', () => {
        expect(
            layerRequestWindow(time({ interval: 'P1D' }), WINDOW_START, 'nope')
        ).toEqual({ start: WINDOW_START, end: 'nope', periodic: false })
        expect(
            at({ interval: 'P999999999Y', dataStartTime: '2020-01-01T00:00:00Z' })
        ).toEqual(passthrough)
    })
})

describe('isPeriodicRequest', () => {
    test('agrees with layerRequestWindow at a cursor', () => {
        const time = { enabled: true, interval: 'P1D', dataStartTime: '2026-09-01T00:00:00Z' }
        expect(isPeriodicRequest(time, '2026-08-25T00:00:00Z')).toBe(false)
        expect(isPeriodicRequest(time, '2026-09-02T00:00:00Z')).toBe(true)
    })

    test('without a cursor, says whether the layer is periodic at all', () => {
        expect(isPeriodicRequest({ enabled: true, interval: 'P1D' })).toBe(true)
        expect(isPeriodicRequest({ enabled: true, interval: 'P7D' })).toBe(false)
        expect(isPeriodicRequest({ enabled: true })).toBe(false)
    })

    test('a rounded now start anchors nothing, so periods follow the calendar', () => {
        const daily = { enabled: true, interval: 'P1D', dataStartTime: 'now/d' }
        const weekly = { enabled: true, interval: 'P7D', dataStartTime: 'now/d' }
        expect(isPeriodicRequest(daily)).toBe(true)
        expect(isPeriodicRequest(weekly)).toBe(false)
    })
})

describe('a layer listing Data Dates', () => {
    const WINDOW_START = '2025-02-18T00:00:00Z'
    const CURSOR = '2025-03-20T00:00:00Z'
    const passthrough = { start: WINDOW_START, end: CURSOR, periodic: false }
    const time = (fields) => ({ enabled: true, type: 'requery', ...fields })

    test('requests the window, not a period, though it has an interval', () => {
        const listed = time({
            interval: 'P1M',
            dataDates: ['2025-03-03', '2025-03-09'],
        })
        expect(layerRequestWindow(listed, WINDOW_START, CURSOR)).toEqual(
            passthrough
        )
        expect(isPeriodicRequest(listed, CURSOR)).toBe(false)
        expect(isPeriodicRequest(listed)).toBe(false)
    })

    test('is still periodic when no listed entry is readable', () => {
        const unreadable = time({ interval: 'P1D', dataDates: ['not-a-date'] })
        expect(layerRequestWindow(unreadable, WINDOW_START, CURSOR)).toEqual({
            start: '2025-03-20T00:00:00Z',
            end: '2025-03-20T23:59:59Z',
            periodic: true,
        })
        expect(isPeriodicRequest(unreadable)).toBe(true)
    })

    test('reads a single bare string as a list of one', () => {
        const single = time({ interval: 'P1M', dataDates: '2025-03-03' })
        expect(layerRequestWindow(single, WINDOW_START, CURSOR)).toEqual(
            passthrough
        )
        expect(isPeriodicRequest(single)).toBe(false)
    })
})

describe('takesPeriodWindow', () => {
    const layer = (type, time = {}) => ({
        type,
        time: { enabled: true, type: 'requery', ...time },
    })

    test('tile, vector and vector tile layers, under either engine', () => {
        for (const type of ['tile', 'vector', 'GeoJsonLayer', 'MVTLayer'])
            expect(takesPeriodWindow(layer(type)), type).toBe(true)
        for (const type of ['query', 'velocity', undefined])
            expect(takesPeriodWindow(layer(type)), type).toBe(false)
    })

    test('a local layer only when it is a vector with an End Time Property', () => {
        const local = { type: 'local', endProp: 'when' }
        expect(takesPeriodWindow(layer('vector', local))).toBe(true)
        expect(takesPeriodWindow(layer('vector', { type: 'local' }))).toBe(false)
        expect(takesPeriodWindow(layer('vectortile', local))).toBe(false)
    })
})

describe('periodAnchorOf', () => {
    const time = (fields) => ({ enabled: true, ...fields })

    test('a concrete start anchors the periods', () => {
        expect(
            periodAnchorOf(
                time({ interval: 'P7D', dataStartTime: '2024-01-03T06:00:00Z' })
            )
        ).toBe('2024-01-03T06:00:00Z')
    })

    test('a calendar cadence without a concrete start steps from the epoch', () => {
        expect(
            periodAnchorOf(time({ interval: 'P1D', dataStartTime: 'now - P30D' }))
        ).toBe('1970-01-01T00:00:00Z')
    })

    test('an unplaceable or absent cadence has no anchor', () => {
        expect(periodAnchorOf(time({ interval: 'P7D' }))).toBeNull()
        expect(periodAnchorOf(time({ interval: 'PT30M' }))).toBeNull()
        expect(periodAnchorOf(time({}))).toBeNull()
    })
})

describe('temporalExtentOf', () => {
    // NOW is 2026-08-25T15:42:31.5Z.
    const layer = (type, time) => ({ type, time: { enabled: true, ...time } })

    test.each([
        [
            // NAQFC: hourly forecast leads 1-72 from a 12Z run.
            'a periodic layer ends on its last period\'s last second',
            layer('tile', {
                dataStartTime: '2026-08-25T13:00:00Z',
                dataEndTime: '2026-08-28T12:00:00Z',
                interval: 'PT1H',
            }),
            '2026-08-25T13:00:00Z',
            '2026-08-28T12:59:59Z',
        ],
        [
            'a daily layer ending now runs to the end of today (UTC)',
            layer('tile', {
                dataStartTime: 'now - P30D',
                dataEndTime: 'now',
                interval: 'P1D',
            }),
            '2026-07-26T15:42:31Z',
            '2026-08-25T23:59:59Z',
        ],
        [
            'a daily layer anchored at 06:00 runs into tomorrow morning',
            layer('tile', {
                dataStartTime: '2026-08-01T06:00:00Z',
                dataEndTime: 'now',
                interval: 'P1D',
            }),
            '2026-08-01T06:00:00Z',
            '2026-08-26T05:59:59Z',
        ],
        [
            'an hourly layer ending now runs to the end of the hour',
            layer('vector', {
                dataStartTime: 'now - P1D',
                dataEndTime: 'now',
                interval: 'PT1H',
            }),
            '2026-08-24T15:42:31Z',
            '2026-08-25T15:59:59Z',
        ],
        [
            'a layer listing Data Dates keeps the floored end',
            layer('tile', {
                dataStartTime: '2026-08-01T06:00:00Z',
                dataEndTime: 'now',
                interval: 'P1D',
                dataDates: ['2026-08-01', '2026-08-25'],
            }),
            '2026-08-01T06:00:00Z',
            '2026-08-25T06:00:00Z',
        ],
        [
            'a layer type that never requests periods keeps the floored end',
            layer('image', {
                dataStartTime: '2026-08-01T06:00:00Z',
                dataEndTime: 'now',
                interval: 'P1D',
            }),
            '2026-08-01T06:00:00Z',
            '2026-08-25T06:00:00Z',
        ],
        [
            'a sub-hour cadence keeps the floored end',
            layer('tile', {
                dataStartTime: '2026-08-25T00:00:00Z',
                dataEndTime: 'now',
                interval: 'PT15M',
            }),
            '2026-08-25T00:00:00Z',
            '2026-08-25T15:30:00Z',
        ],
        [
            // The end clamps to the start, whose period is the last one.
            'an end before the start ends with the start\'s period',
            layer('tile', {
                dataStartTime: '2026-08-25T00:00:00Z',
                dataEndTime: '2026-08-20T00:00:00Z',
                interval: 'P1D',
            }),
            '2026-08-25T00:00:00Z',
            '2026-08-25T23:59:59Z',
        ],
    ])('%s', (_name, config, start, end) => {
        expect(temporalExtentOf(config, { now: NOW })).toEqual({ start, end })
    })

    test('an unresolvable end stays null', () => {
        expect(
            temporalExtentOf(
                layer('tile', {
                    dataStartTime: '2026-08-25T00:00:00Z',
                    dataEndTime: 'now + P999999999Y',
                    interval: 'P1D',
                }),
                { now: NOW },
            ),
        ).toEqual({ start: '2026-08-25T00:00:00Z', end: null })
    })

    test('a missing layer resolves to a null extent', () => {
        expect(temporalExtentOf(undefined, { now: NOW })).toEqual({
            start: null,
            end: null,
        })
    })
})
