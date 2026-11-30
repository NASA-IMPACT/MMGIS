import { describe, test, expect, vi, afterEach } from 'vitest'
import {
    resolveDataCoverage,
    parseRequestedWindow,
    evaluateLayerDataCoverage,
    isCoverageGated,
    isSameCoverage,
} from '../../src/essence/Basics/TimeControl_/layerDataCoverage.js'

/**
 * The core's one reading of a layer's declared data coverage. The timezone
 * is pinned behind UTC so a resolver that snapped days in local time would
 * surface as a wrong day here rather than only for a viewer in the Americas.
 * `vi.hoisted` runs before the imports above whatever its position in the
 * file, so the module under test loads with the offset already set.
 */
vi.hoisted(() => {
    process.env.TZ = 'America/Los_Angeles'
})

const ms = (iso) => new Date(iso).getTime()

afterEach(() => {
    vi.restoreAllMocks()
})

const span = (start, end, at, unit) => ({
    start: ms(start),
    end: ms(end),
    at: ms(at),
    unit,
})

const listed = (...entries) =>
    resolveDataCoverage({ enabled: true, dataDates: entries })

describe('resolveDataCoverage', () => {
    test('is null for a layer that is not time-enabled', () => {
        expect(
            resolveDataCoverage({
                enabled: false,
                dataStartTime: '2020-01-01T00:00:00Z',
            })
        ).toBeNull()
    })

    test('is null when no coverage is declared', () => {
        expect(resolveDataCoverage({ enabled: true })).toBeNull()
        expect(resolveDataCoverage(undefined)).toBeNull()
    })
})

/**
 * A listed entry covers the whole unit it names — a year, a month, a day or
 * an hour — and keeps one timestamp, with any part left out
 * filled with its start. The hour is the finest unit: the timeline steps no
 * finer, so an entry written to the minute covers its hour but keeps its
 * exact time as the place navigation lands.
 */
describe('resolveDataCoverage over listed entries', () => {
    test('covers a whole year', () => {
        expect(listed('2020').spans).toEqual([
            span('2020-01-01T00:00:00Z', '2020-12-31T23:59:59.999Z', '2020-01-01T00:00:00Z', 'year'),
        ])
    })

    test('covers a whole month, to its true last day', () => {
        expect(listed('2020-02').spans).toEqual([
            span('2020-02-01T00:00:00Z', '2020-02-29T23:59:59.999Z', '2020-02-01T00:00:00Z', 'month'),
        ])
    })

    test('covers a whole day', () => {
        expect(listed('2020-03-04').spans).toEqual([
            span('2020-03-04T00:00:00Z', '2020-03-04T23:59:59.999Z', '2020-03-04T00:00:00Z', 'day'),
        ])
    })

    test('reads the other ISO day forms as days', () => {
        const day = span('2020-03-04T00:00:00Z', '2020-03-04T23:59:59.999Z', '2020-03-04T00:00:00Z', 'day')
        expect(listed('20200304').spans).toEqual([day])
        expect(listed('2020-064').spans).toEqual([day])
    })

    test('covers a whole hour', () => {
        expect(listed('2020-03-04T14').spans).toEqual([
            span('2020-03-04T14:00:00Z', '2020-03-04T14:59:59.999Z', '2020-03-04T14:00:00Z', 'hour'),
        ])
    })

    test('covers the hour of a time given to the minute, keeping the exact time', () => {
        expect(listed('2020-03-04T14:30').spans).toEqual([
            span('2020-03-04T14:00:00Z', '2020-03-04T14:59:59.999Z', '2020-03-04T14:30:00Z', 'hour'),
        ])
        expect(listed('2020-03-04T14:30:15.250Z').spans[0].at).toBe(
            ms('2020-03-04T14:30:15.250Z')
        )
    })

    test('reads a time given with an offset in UTC', () => {
        expect(listed('2020-03-04T09:30-05:00').spans).toEqual([
            span('2020-03-04T14:00:00Z', '2020-03-04T14:59:59.999Z', '2020-03-04T14:30:00Z', 'hour'),
        ])
    })

    // Each listed entry is its own place to move the timeline to, so a month
    // and a day inside it are both served.
    test('keeps an entry nested inside another', () => {
        expect(listed('2020-03', '2020-03-04').spans.map((s) => s.unit)).toEqual([
            'month',
            'day',
        ])
    })

    test('keeps two times in one hour as two entries', () => {
        expect(
            listed('2020-03-04T14:45Z', '2020-03-04T14:05Z').spans.map((s) => s.at)
        ).toEqual([ms('2020-03-04T14:05:00Z'), ms('2020-03-04T14:45:00Z')])
    })

    test('merges an entry listed twice', () => {
        expect(listed('2020-03-04', '2020-03-04', ' 2020-03-04 ').spans).toHaveLength(1)
    })

    test('orders entries by where they start, then by their timestamp', () => {
        const coverage = listed('2020-07-19', '2020-03-04T00:30Z', '2020-03-04', '2020-03')
        expect(coverage.spans.map((s) => s.unit)).toEqual(['month', 'day', 'hour', 'day'])
    })

    test('drops an entry it cannot read without losing the others', () => {
        expect(listed('2020-03-04', 'not-a-date', '2020-3-4', 'March 2020').spans).toHaveLength(1)
    })

    test('accepts dataDates as a single bare string', () => {
        const coverage = resolveDataCoverage({ enabled: true, dataDates: '2020-03' })

        expect(coverage.kind).toBe('sparse')
        expect(coverage.spans).toHaveLength(1)
    })

    test('lets listed entries win over a configured extent', () => {
        const coverage = resolveDataCoverage({
            enabled: true,
            dataStartTime: '2020-01-01T00:00:00Z',
            dataEndTime: '2020-12-31T00:00:00Z',
            dataDates: ['2020-03-04'],
        })

        expect(coverage.kind).toBe('sparse')
        expect(coverage.spans).toHaveLength(1)
    })
})

/**
 * An extent bound is the exact instant it names, read in UTC, unless the
 * layer is periodic.
 */
describe('resolveDataCoverage over an extent', () => {
    const extent = (dataStartTime, dataEndTime) =>
        resolveDataCoverage({ enabled: true, dataStartTime, dataEndTime })

    test('reads bounds given to the second as those instants', () => {
        expect(extent('2026-11-20T00:00:00Z', '2026-11-20T14:15:27Z').spans).toEqual([
            { start: ms('2026-11-20T00:00:00Z'), end: ms('2026-11-20T14:15:27Z') },
        ])
    })

    test('reads a date-only or month-only start as its first instant', () => {
        expect(extent('2020-01', '2020-03-04T12:00Z').spans).toEqual([
            { start: ms('2020-01-01T00:00:00Z'), end: ms('2020-03-04T12:00:00Z') },
        ])
    })

    test('runs a date-only, month-only or year-only end to the close of its unit', () => {
        expect(extent('2020-01-01', '2020-12-31').spans[0].end).toBe(
            ms('2020-12-31T23:59:59.999Z')
        )
        expect(extent('2020-01-01', '2020-03').spans[0].end).toBe(
            ms('2020-03-31T23:59:59.999Z')
        )
        expect(extent('2019-01-01', '2020').spans[0].end).toBe(
            ms('2020-12-31T23:59:59.999Z')
        )
    })

    test('reads an end with a time of day exactly, even at midnight', () => {
        expect(extent('2020-01-01', '2020-12-31T00:00:00Z').spans[0].end).toBe(
            ms('2020-12-31T00:00:00Z')
        )
    })

    test('reads an ISO 8601 bound with no offset in UTC', () => {
        expect(extent('2020-03-04T14:30', '2020-03-04T16:10').spans).toEqual([
            { start: ms('2020-03-04T14:30:00Z'), end: ms('2020-03-04T16:10:00Z') },
        ])
    })

    test('reads a looser bound with no zone in UTC', () => {
        expect(extent('2020/03/04 14:30:00', '2020/03/05').spans).toEqual([
            { start: ms('2020-03-04T14:30:00Z'), end: ms('2020-03-05T00:00:00Z') },
        ])
    })

    test('keeps the zone a looser bound names', () => {
        expect(
            extent('2020/03/04 14:30:00 GMT+0200', 'Wed, 04 Mar 2020 16:10:00 GMT').spans
        ).toEqual([
            { start: ms('2020-03-04T12:30:00Z'), end: ms('2020-03-04T16:10:00Z') },
        ])
    })

    test('falls back to the extent when nothing listed is readable', () => {
        const coverage = resolveDataCoverage({
            enabled: true,
            dataStartTime: '2020-01-01',
            dataEndTime: '2020-12-31',
            dataDates: ['March 4th', ''],
        })

        expect(coverage.kind).toBe('continuous')
        expect(coverage.spans).toEqual([
            { start: ms('2020-01-01T00:00:00Z'), end: ms('2020-12-31T23:59:59.999Z') },
        ])
    })

    test('leaves an absent bound open', () => {
        expect(extent('2020-01-01', undefined).spans).toEqual([
            { start: ms('2020-01-01T00:00:00Z'), end: Infinity },
        ])
        expect(extent(undefined, '2020-12-31').spans).toEqual([
            { start: -Infinity, end: ms('2020-12-31T23:59:59.999Z') },
        ])
    })

    test('leaves an unparseable bound open', () => {
        expect(extent('yesterday', '2020-12-31').spans[0].start).toBe(-Infinity)
    })

    // Configs carry bounds in looser formats than ISO 8601; those are read as
    // the exact instant they name.
    test('reads a bound that is not ISO 8601 as the instant it names', () => {
        const coverage = extent('2020/01/01 00:00:00 UTC', '2020/12/31 00:00:00 UTC')

        expect(coverage.kind).toBe('continuous')
        expect(coverage.spans).toEqual([
            { start: ms('2020-01-01T00:00:00Z'), end: ms('2020-12-31T00:00:00Z') },
        ])
    })

    test("resolves dataEndTime 'now' to the current instant", () => {
        vi.spyOn(Date, 'now').mockReturnValue(ms('2026-06-01T12:00:00Z'))

        expect(extent('2020-01-01', 'now').spans[0].end).toBe(
            ms('2026-06-01T12:00:00Z')
        )
    })

    test("offsets a 'now' bound by an ISO 8601 duration", () => {
        vi.spyOn(Date, 'now').mockReturnValue(ms('2026-06-01T12:00:00Z'))

        expect(extent('now - P1D', 'now + P5D').spans).toEqual([
            { start: ms('2026-05-31T12:00:00Z'), end: ms('2026-06-06T12:00:00Z') },
        ])
    })

    test("rounds a 'now/d' bound down to the start of the UTC day", () => {
        vi.spyOn(Date, 'now').mockReturnValue(ms('2026-06-01T12:00:00Z'))

        expect(extent('now/d', 'now').spans).toEqual([
            { start: ms('2026-06-01T00:00:00Z'), end: ms('2026-06-01T12:00:00Z') },
        ])
    })

    test("leaves a 'now' bound with an unreadable offset open", () => {
        vi.spyOn(Date, 'now').mockReturnValue(ms('2026-06-01T12:00:00Z'))

        expect(extent('2020-01-01', 'now + 5 days').spans[0].end).toBe(Infinity)
    })

    test('treats an inverted extent as no coverage and warns', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

        expect(extent('2020-12-31', '2020-01-01')).toBeNull()
        expect(warn).toHaveBeenCalledTimes(1)
    })
})

/**
 * A periodic layer (`time.interval` of an hour or more) holds data a whole
 * period at a time. Its published spans are the exact instants its extent
 * names, so they match the timeline; only the cursor test widens each bound
 * to the period holding it: a start to the period's first instant, an end to
 * its last. Periods step from a concrete `dataStartTime`, or follow UTC
 * calendar boundaries for a cadence of exactly one year, month, day or hour.
 * A query layer is used throughout: it never requests periods, so it is
 * judged at the cursor.
 */
describe('evaluateLayerDataCoverage over a periodic extent', () => {
    const judge = (dataStartTime, dataEndTime, interval, cursor) =>
        evaluateLayerDataCoverage({
            name: 'Periodic',
            type: 'query',
            time: {
                enabled: true,
                type: 'requery',
                dataStartTime,
                dataEndTime,
                interval,
                start: '1970-01-01T00:00:00Z',
                end: cursor,
            },
        })
    const shown = (...args) => !judge(...args).outOfDataRange

    test('publishes the exact extent', () => {
        expect(
            judge('2020-01-01', '2020-03-04T14:30Z', 'P1D', '2020-03-04T20:00Z')
                .spans
        ).toEqual([
            { start: ms('2020-01-01T00:00:00Z'), end: ms('2020-03-04T14:30:00Z') },
        ])
    })

    test('holds a daily layer through the close of its last day', () => {
        const args = ['2020-01-01', '2020-03-04T14:30Z', 'P1D']
        expect(shown(...args, '2020-03-04T23:59:59Z')).toBe(true)
        expect(shown(...args, '2020-03-05T00:00:00Z')).toBe(false)
    })

    test('steps periods from a concrete start', () => {
        const args = ['2020-01-01T06:00Z', '2020-01-10T12:00Z', 'P7D']
        expect(shown(...args, '2020-01-15T05:59:59Z')).toBe(true)
        expect(shown(...args, '2020-01-15T06:00:00Z')).toBe(false)
    })

    test('steps periods from a start with no offset read in UTC', () => {
        const args = ['2020-01-01T06:00', '2020-01-10T12:00', 'P7D']
        expect(shown(...args, '2020-01-15T05:59:59Z')).toBe(true)
        expect(shown(...args, '2020-01-15T06:00:00Z')).toBe(false)
    })

    test('widens moving bounds to calendar periods when nothing anchors them', () => {
        vi.spyOn(Date, 'now').mockReturnValue(ms('2026-06-01T12:30:00Z'))
        const args = ['now - PT3H', 'now', 'PT1H']
        expect(shown(...args, '2026-06-01T09:00:00Z')).toBe(true)
        expect(shown(...args, '2026-06-01T12:59:59Z')).toBe(true)
        expect(shown(...args, '2026-06-01T08:59:59Z')).toBe(false)
        expect(shown(...args, '2026-06-01T13:00:00Z')).toBe(false)
    })

    test('widens a bound open on one side only on the other', () => {
        const args = [undefined, '2025-03-17', 'P1M']
        expect(shown(...args, '2000-01-01T00:00:00Z')).toBe(true)
        expect(shown(...args, '2025-03-31T23:59:59Z')).toBe(true)
        expect(shown(...args, '2025-04-01T00:00:00Z')).toBe(false)
    })

    test('reads exact instants when the period cannot be placed', () => {
        vi.spyOn(Date, 'now').mockReturnValue(ms('2026-06-01T12:30:00Z'))
        const args = ['now - P7D', 'now', 'P7D']
        expect(shown(...args, '2026-06-01T12:30:00Z')).toBe(true)
        expect(shown(...args, '2026-06-01T12:31:00Z')).toBe(false)
    })

    test('reads exact instants for an interval shorter than an hour', () => {
        const args = ['2020-03-04T14:05Z', '2020-03-04T14:35Z', 'PT10M']
        expect(shown(...args, '2020-03-04T14:35:00Z')).toBe(true)
        expect(shown(...args, '2020-03-04T14:36:00Z')).toBe(false)
    })

    test('reads exact instants for a layer with no interval', () => {
        const args = ['2020-01-01', '2020-03-04T14:30Z', undefined]
        expect(shown(...args, '2020-03-04T14:30:00Z')).toBe(true)
        expect(shown(...args, '2020-03-04T14:31:00Z')).toBe(false)
    })
})

/**
 * Coverage is resolved for every time-enabled layer on every time step, and
 * a layer may list years of dates, so the resolution is kept per config and
 * only redone when the config it was read from changes.
 */
describe('resolveDataCoverage caching', () => {
    test('resolves a config once', () => {
        const time = { enabled: true, dataDates: ['2020-03-04', '2020-07-19'] }

        expect(resolveDataCoverage(time).spans).toBe(
            resolveDataCoverage(time).spans
        )
    })

    test('resolves again when the listed entries change', () => {
        const time = { enabled: true, dataDates: ['2020-03-04'] }
        const first = resolveDataCoverage(time)

        time.dataDates = ['2020-03-04', '2020-07-19']

        expect(resolveDataCoverage(time).spans).toHaveLength(2)
        expect(first.spans).toHaveLength(1)
    })

    test('resolves again when an extent bound changes', () => {
        const time = { enabled: true, dataStartTime: '2020-01-01' }
        resolveDataCoverage(time)

        time.dataEndTime = '2020-06-30'

        expect(resolveDataCoverage(time).spans[0].end).toBe(
            ms('2020-06-30T23:59:59.999Z')
        )
    })

    test('warns once for an inverted extent however often it is asked', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const time = {
            enabled: true,
            dataStartTime: '2020-12-31',
            dataEndTime: '2020-01-01',
        }

        resolveDataCoverage(time)
        resolveDataCoverage(time)

        expect(warn).toHaveBeenCalledTimes(1)
    })

    test("resolves a 'now' bound afresh on every call", () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(ms('2026-06-01T12:00:00Z'))
        const time = { enabled: true, dataStartTime: '2020-01-01', dataEndTime: 'now' }
        resolveDataCoverage(time)

        now.mockReturnValue(ms('2026-06-01T13:00:00Z'))

        expect(resolveDataCoverage(time).spans[0].end).toBe(
            ms('2026-06-01T13:00:00Z')
        )
    })

    test("resolves an offset 'now' bound afresh on every call", () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(ms('2026-06-01T12:00:00Z'))
        const time = { enabled: true, dataStartTime: 'now - P7D' }
        resolveDataCoverage(time)

        now.mockReturnValue(ms('2026-06-02T12:00:00Z'))

        expect(resolveDataCoverage(time).spans[0].start).toBe(
            ms('2026-05-26T12:00:00Z')
        )
    })
})

/**
 * Whether the gate may take a layer off the map at all. A controlled layer
 * is driven by an external caller and moves only when that caller reloads
 * it; a dynamicExtent layer fetches through its own extent subscription,
 * which the gate does not reach, so hiding it would cost visibility and save
 * nothing.
 */
describe('isCoverageGated', () => {
    test('gates an ordinary layer', () => {
        expect(isCoverageGated({ name: 'Plain' })).toBe(true)
    })

    test('does not gate a controlled layer unless the caller may touch it', () => {
        expect(isCoverageGated({ name: 'Driven', controlled: true })).toBe(false)
        expect(isCoverageGated({ name: 'Driven', controlled: true }, true)).toBe(true)
    })

    test('never gates a dynamicExtent layer', () => {
        const layer = { name: 'Extent', variables: { dynamicExtent: true } }
        expect(isCoverageGated(layer)).toBe(false)
        expect(isCoverageGated(layer, true)).toBe(false)
    })
})

const sparseLayer = (start, end) => ({
    name: 'Flood Days',
    time: {
        enabled: true,
        dataDates: ['2020-03-04T14:30:00Z', '2020-07-19T06:30:00Z'],
        start,
        end,
    },
})

describe('parseRequestedWindow', () => {
    test('reads the layer window as epoch milliseconds', () => {
        expect(
            parseRequestedWindow({
                start: '2020-03-01T00:00:00Z',
                end: '2020-03-02T00:00:00Z',
            })
        ).toEqual({
            start: ms('2020-03-01T00:00:00Z'),
            end: ms('2020-03-02T00:00:00Z'),
        })
    })

    test('reads a window with no zone in UTC, like the extent', () => {
        expect(
            parseRequestedWindow({
                start: '2020-03-04T14:30',
                end: '2020/03/04 16:10:00',
            })
        ).toEqual({
            start: ms('2020-03-04T14:30:00Z'),
            end: ms('2020-03-04T16:10:00Z'),
        })
    })

    test('gates a window with no zone against the extent in UTC', () => {
        const layer = {
            time: {
                enabled: true,
                dataStartTime: '2020-03-04T00:00:00Z',
                dataEndTime: '2020-03-04T18:00:00Z',
                start: '2020-03-04T10:00',
                end: '2020-03-04T17:00',
            },
        }
        expect(evaluateLayerDataCoverage(layer).outOfDataRange).toBe(false)
        layer.time.end = '2020-03-04T19:00'
        expect(evaluateLayerDataCoverage(layer).outOfDataRange).toBe(true)
    })

    test('is null when a bound is missing or unreadable', () => {
        expect(
            parseRequestedWindow({ start: '2020-03-01T00:00:00Z' })
        ).toBeNull()
        expect(
            parseRequestedWindow({
                start: 'soon',
                end: '2020-03-02T00:00:00Z',
            })
        ).toBeNull()
        expect(parseRequestedWindow(undefined)).toBeNull()
    })
})

const hasData = (layer) => !evaluateLayerDataCoverage(layer).outOfDataRange

// The verdict tests the current time, which is the requested window's end.
// Where the window starts plays no part.
describe('evaluateLayerDataCoverage verdict', () => {
    test('is false when the window overlaps a listed entry but ends past it', () => {
        expect(
            hasData(
                sparseLayer('2020-01-01T00:00:00Z', '2020-05-01T00:00:00Z')
            )
        ).toBe(false)
    })

    test('is true when the window ends inside a listed entry, whatever its start', () => {
        expect(
            hasData(
                sparseLayer('2012-01-19T00:00:00Z', '2020-03-04T14:20:00Z')
            )
        ).toBe(true)
        expect(
            hasData(
                sparseLayer('2020-03-04T14:10:00Z', '2020-03-04T14:20:00Z')
            )
        ).toBe(true)
    })

    test('is false for a window ending between two listed entries', () => {
        expect(
            hasData(
                sparseLayer('2020-04-01T00:00:00Z', '2020-05-01T00:00:00Z')
            )
        ).toBe(false)
    })

    // The whole hour counts, not only the listed minute: an hour is the
    // finest step the timeline takes.
    test('counts the whole of a listed hour, both edges included', () => {
        const at = (end) => hasData(sparseLayer('2020-03-04T13:00:00Z', end))
        expect(at('2020-03-04T14:00:00.000Z')).toBe(true)
        expect(at('2020-03-04T14:59:59.999Z')).toBe(true)
        expect(at('2020-03-04T15:00:00.000Z')).toBe(false)
    })

    test('counts the whole of a listed day and nothing after it', () => {
        const layer = (end) => ({
            name: 'DIST-S1',
            time: {
                enabled: true,
                dataDates: ['2025-01-09'],
                start: '2025-01-09T00:00:00Z',
                end,
            },
        })
        expect(hasData(layer('2025-01-09T00:00:00Z'))).toBe(true)
        expect(hasData(layer('2025-01-09T23:59:59Z'))).toBe(true)
        expect(hasData(layer('2025-01-10T00:00:00Z'))).toBe(false)
    })

    test('is false past an extent end given to the second, within its hour', () => {
        const layer = (end) => ({
            name: 'Fire detection (NRT)',
            time: {
                enabled: true,
                dataStartTime: '2026-11-20T00:00:00Z',
                dataEndTime: '2026-11-20T14:15:27Z',
                start: '2020-01-01T00:00:00Z',
                end,
            },
        })
        expect(hasData(layer('2026-11-20T14:15:27Z'))).toBe(true)
        expect(hasData(layer('2026-11-20T14:39:08Z'))).toBe(false)
    })

    test('reads listed times over the extent', () => {
        const layer = {
            name: 'Listed within an extent',
            time: {
                enabled: true,
                dataStartTime: '2020-01-01T00:00:00Z',
                dataEndTime: '2020-12-31T23:59:59Z',
                dataDates: ['2020-03-04'],
                start: '2020-01-01T00:00:00Z',
                end: '2020-06-01T00:00:00Z',
            },
        }
        expect(hasData(layer)).toBe(false)
    })

    test('is true inside a continuous extent and false either side of it', () => {
        const layer = (start, end) => ({
            name: 'NO2',
            time: {
                enabled: true,
                dataStartTime: '2020-01-01T00:00:00Z',
                dataEndTime: '2020-03-01T00:00:00Z',
                start,
                end,
            },
        })
        expect(
            hasData(layer('2019-12-01T00:00:00Z', '2019-12-31T23:59:59Z'))
        ).toBe(false)
        expect(
            hasData(layer('2020-02-01T00:00:00Z', '2020-02-04T00:00:00Z'))
        ).toBe(true)
        expect(
            hasData(layer('2020-02-01T00:00:00Z', '2020-05-04T00:00:00Z'))
        ).toBe(false)
    })

    // A startup window running from 2012 to 2026 overlaps almost any extent;
    // what counts is that 2026-08-12 lies outside this one.
    test('is false when a wide window spans the extent but ends past it', () => {
        expect(
            hasData({
                name: 'Sentinel-1',
                time: {
                    enabled: true,
                    dataStartTime: '2025-01-09T00:00:00Z',
                    dataEndTime: '2025-01-21T23:59:59Z',
                    start: '2012-01-19T00:00:00Z',
                    end: '2026-08-12T00:00:00Z',
                },
            })
        ).toBe(false)
    })

    test('is gated before a lone start bound and unconstrained after it', () => {
        const layer = (end) => ({
            name: 'Ongoing',
            time: {
                enabled: true,
                dataStartTime: '2020-01-01T00:00:00Z',
                start: '2010-01-01T00:00:00Z',
                end,
            },
        })
        expect(hasData(layer('2019-05-04T00:00:00Z'))).toBe(false)
        expect(hasData(layer('2030-05-04T00:00:00Z'))).toBe(true)
    })

    test('is unconstrained before a lone end bound and gated after it', () => {
        const layer = (end) => ({
            name: 'Retired',
            time: {
                enabled: true,
                dataEndTime: '2020-01-01T00:00:00Z',
                start: '2010-01-01T00:00:00Z',
                end,
            },
        })
        expect(hasData(layer('2015-05-04T00:00:00Z'))).toBe(true)
        expect(hasData(layer('2020-05-04T00:00:00Z'))).toBe(false)
    })

    test('follows an end bound of now', () => {
        const day = 24 * 60 * 60 * 1000
        const layer = (end) => ({
            name: 'Growing',
            time: {
                enabled: true,
                dataStartTime: '2020-01-01T00:00:00Z',
                dataEndTime: 'now',
                start: '2010-01-01T00:00:00Z',
                end: new Date(end).toISOString(),
            },
        })
        expect(hasData(layer(Date.now() - day))).toBe(true)
        expect(hasData(layer(Date.now() + day))).toBe(false)
    })

    // The gate may only suppress on positive evidence of absence.
    test('is true whenever it cannot tell', () => {
        expect(hasData({ name: 'No time' })).toBe(true)
        expect(
            hasData({
                name: 'No coverage',
                time: {
                    enabled: true,
                    start: '2020-01-01T00:00:00Z',
                    end: '2020-01-02T00:00:00Z',
                },
            })
        ).toBe(true)
        expect(
            hasData(sparseLayer(undefined, '2020-05-01T00:00:00Z'))
        ).toBe(true)
        expect(
            hasData(sparseLayer('garbage', '2020-05-01T00:00:00Z'))
        ).toBe(true)
        expect(
            hasData(sparseLayer('2020-01-01T00:00:00Z', 'garbage'))
        ).toBe(true)
    })
})

// A tile, vector or vector tile layer with a periodic interval is stamped
// with the one period holding the cursor, its end the period's last second; the whole
// period is the request, so it is out of range only when no span meets it.
describe('evaluateLayerDataCoverage for a periodic request', () => {
    const periodicLayer = (time, type = 'tile') => ({
        name: 'Periodic',
        type,
        time: { enabled: true, type: 'requery', ...time },
    })

    test('a daily layer ending now is in range for today\'s period', () => {
        const today = new Date()
        const day = today.toISOString().split('T')[0]
        const record = evaluateLayerDataCoverage(
            periodicLayer({
                interval: 'P1D',
                dataStartTime: '2020-01-01T00:00:00Z',
                dataEndTime: 'now',
                start: `${day}T00:00:00Z`,
                end: `${day}T23:59:59Z`,
            })
        )
        expect(record.periodic).toBe(true)
        expect(record.outOfDataRange).toBe(false)
    })

    test('a monthly layer is in range though its extent ends before the period does', () => {
        const record = evaluateLayerDataCoverage(
            periodicLayer({
                interval: 'P1M',
                dataStartTime: '2025-01-01T00:00:00Z',
                dataEndTime: '2025-03-17T00:00:00Z',
                start: '2025-03-01T00:00:00Z',
                end: '2025-03-31T23:59:59Z',
            })
        )
        expect(record.periodic).toBe(true)
        expect(record.outOfDataRange).toBe(false)
    })

    test('a monthly period that misses the extent is out of range', () => {
        const record = evaluateLayerDataCoverage(
            periodicLayer({
                interval: 'P1M',
                dataEndTime: '2025-03-17T00:00:00Z',
                start: '2025-04-01T00:00:00Z',
                end: '2025-04-30T23:59:59Z',
            })
        )
        expect(record.periodic).toBe(true)
        expect(record.outOfDataRange).toBe(true)
    })

    test('a period that misses a continuous extent is out of range', () => {
        const record = evaluateLayerDataCoverage(
            periodicLayer({
                interval: 'P1D',
                dataStartTime: '2025-01-09T00:00:00Z',
                dataEndTime: '2025-01-21T23:59:59Z',
                start: '2025-01-22T00:00:00Z',
                end: '2025-01-22T23:59:59Z',
            })
        )
        expect(record.periodic).toBe(true)
        expect(record.outOfDataRange).toBe(true)
    })

    test.each([
        ['vector', 'requery'],
        ['MVTLayer', 'requery'],
        ['vector', 'local'],
    ])('a periodic %s %s layer is judged on the whole period', (type, timeType) => {
        const record = evaluateLayerDataCoverage(
            periodicLayer(
                {
                    type: timeType,
                    endProp: 'when',
                    interval: 'P1M',
                    dataEndTime: '2025-03-17T00:00:00Z',
                    start: '2025-03-01T00:00:00Z',
                    end: '2025-03-31T23:59:59Z',
                },
                type
            )
        )
        expect(record.periodic).toBe(true)
        expect(record.outOfDataRange).toBe(false)
    })

    test.each([
        ['vectortile', 'local'],
        ['query', 'requery'],
    ])('a %s %s layer with an interval keeps the end-only test', (type, timeType) => {
        const record = evaluateLayerDataCoverage(
            periodicLayer(
                {
                    type: timeType,
                    interval: 'P1M',
                    dataEndTime: '2025-02-17T00:00:00Z',
                    start: '2025-02-01T00:00:00Z',
                    end: '2025-03-31T23:59:59Z',
                },
                type
            )
        )
        expect(record.periodic).toBe(false)
        expect(record.outOfDataRange).toBe(true)
    })

    test('a vector layer listing Data Dates keeps the end-only test', () => {
        const record = evaluateLayerDataCoverage(
            periodicLayer(
                {
                    interval: 'P1M',
                    dataDates: ['2025-03-03'],
                    start: '2025-03-01T00:00:00Z',
                    end: '2025-03-31T23:59:59Z',
                },
                'vector'
            )
        )
        expect(record.periodic).toBe(false)
        expect(record.outOfDataRange).toBe(true)
    })

    test('a raster layer without an interval keeps the end-only test', () => {
        const record = evaluateLayerDataCoverage(
            periodicLayer({
                dataDates: ['2025-03-03'],
                start: '2025-03-01T00:00:00Z',
                end: '2025-03-31T23:59:59Z',
            })
        )
        expect(record.periodic).toBe(false)
        expect(record.outOfDataRange).toBe(true)
    })
})

// A layer that lists Data Dates is never periodic: its interval shapes
// neither the request nor the verdict, which tests the listed entries at the
// current time.
describe('evaluateLayerDataCoverage for a layer listing Data Dates and an interval', () => {
    const listedLayer = (end) => ({
        name: 'Listed',
        type: 'tile',
        time: {
            enabled: true,
            type: 'requery',
            interval: 'P1M',
            dataDates: ['2025-03-03', '2025-03-09'],
            start: '2025-02-18T00:00:00Z',
            end,
        },
    })

    test('is out of range at a cursor on no listed date, though the month holds some', () => {
        const record = evaluateLayerDataCoverage(
            listedLayer('2025-03-20T00:00:00Z')
        )
        expect(record.periodic).toBe(false)
        expect(record.outOfDataRange).toBe(true)
    })

    test('is in range at a cursor on a listed date', () => {
        const record = evaluateLayerDataCoverage(
            listedLayer('2025-03-09T12:00:00Z')
        )
        expect(record.periodic).toBe(false)
        expect(record.outOfDataRange).toBe(false)
    })
})

describe('evaluateLayerDataCoverage', () => {
    test('carries every fact a subscriber needs', () => {
        const record = evaluateLayerDataCoverage(
            sparseLayer('2020-04-01T00:00:00Z', '2020-05-01T00:00:00Z')
        )

        expect(record).toEqual({
            outOfDataRange: true,
            kind: 'sparse',
            spans: [
                span('2020-03-04T14:00:00Z', '2020-03-04T14:59:59.999Z', '2020-03-04T14:30:00Z', 'hour'),
                span('2020-07-19T06:00:00Z', '2020-07-19T06:59:59.999Z', '2020-07-19T06:30:00Z', 'hour'),
            ],
            requestedWindow: {
                start: ms('2020-04-01T00:00:00Z'),
                end: ms('2020-05-01T00:00:00Z'),
            },
            periodic: false,
        })
    })

    test('reports a layer with no coverage as never gated', () => {
        expect(
            evaluateLayerDataCoverage({
                name: 'Plain',
                time: { enabled: false },
            })
        ).toEqual({
            outOfDataRange: false,
            kind: null,
            spans: null,
            requestedWindow: null,
            periodic: false,
        })
    })
})

describe('evaluateLayerDataCoverage for a layer with a run source', () => {
    const forecast = (runs) => ({
        name: 'fc',
        type: 'tile',
        time: {
            enabled: true,
            start: '2026-09-21T00:00:00Z',
            end: '2026-09-22T00:00:00Z',
            runs: { url: 'https://svc/runs', ...runs },
        },
    })

    test('is out of range when no run is pinned', () => {
        expect(evaluateLayerDataCoverage(forecast({})).outOfDataRange).toBe(true)
    })

    test('is judged on its window once pinned', () => {
        const layer = forecast({ selected: '2026-09-21T12:00:00' })
        expect(evaluateLayerDataCoverage(layer).outOfDataRange).toBe(false)
    })

    test('is not held back by a blank run source', () => {
        const layer = forecast({})
        layer.time.runs.url = '   '
        expect(evaluateLayerDataCoverage(layer).outOfDataRange).toBe(false)
    })
})

describe('isSameCoverage', () => {
    const base = () => ({
        outOfDataRange: true,
        kind: 'continuous',
        spans: [
            {
                start: ms('2020-01-01T00:00:00Z'),
                end: ms('2020-03-01T00:00:00Z'),
            },
        ],
        requestedWindow: {
            start: ms('2020-05-01T00:00:00Z'),
            end: ms('2020-05-04T00:00:00Z'),
        },
    })

    test('ignores the requested window', () => {
        const next = base()
        next.requestedWindow = {
            start: ms('2020-06-01T00:00:00Z'),
            end: ms('2020-06-04T00:00:00Z'),
        }
        expect(isSameCoverage(base(), next)).toBe(true)
    })

    test('sees a change of verdict', () => {
        const next = base()
        next.outOfDataRange = false
        expect(isSameCoverage(base(), next)).toBe(false)
    })

    test('sees a change of which rule decided the verdict', () => {
        const next = base()
        next.periodic = true
        expect(isSameCoverage(base(), next)).toBe(false)
    })

    test('sees a change of span bounds', () => {
        const next = base()
        next.spans[0].end = ms('2020-04-01T00:00:00Z')
        expect(isSameCoverage(base(), next)).toBe(false)
    })

    // A `dataEndTime: 'now'` layer resolves a fresh end on every step; at
    // minute granularity a scrub does not read as a stream of changes.
    test('treats span bounds within the same minute as equal', () => {
        const next = base()
        next.spans[0].end = base().spans[0].end + 45 * 1000
        expect(isSameCoverage(base(), next)).toBe(true)
    })

    // Two listed times in one hour share a span, so only their timestamps
    // tell a move within that hour apart — and navigation depends on them.
    test('sees a listed time move within the same hour', () => {
        const sparse = (at) => ({
            outOfDataRange: false,
            kind: 'sparse',
            spans: [
                span('2020-03-04T14:00:00Z', '2020-03-04T14:59:59.999Z', at, 'hour'),
            ],
            requestedWindow: null,
        })
        expect(
            isSameCoverage(
                sparse('2020-03-04T14:05:00Z'),
                sparse('2020-03-04T14:45:00Z')
            )
        ).toBe(false)
    })

    test('treats a missing previous record as different', () => {
        expect(isSameCoverage(undefined, base())).toBe(false)
        expect(isSameCoverage(null, base())).toBe(false)
    })
})
