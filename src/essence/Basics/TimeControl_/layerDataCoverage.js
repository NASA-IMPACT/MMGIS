import {
    resolveTimePolicy,
    isPeriodicRequest,
    takesPeriodWindow,
    periodHolding,
    parseUtc,
} from './layerTimePolicy'
import { readEntry, resolveListedEntries } from './listedDates'

/**
 * A layer's declared data coverage, read from its `time` config.
 *
 * Pure: config in, spans out. Nothing here touches the DOM, an engine, or
 * the layer registry, and nothing here produces a sentence — wording and
 * date formatting belong to whatever renders the result.
 *
 * Epoch milliseconds throughout. An open bound is -Infinity / Infinity.
 */

// A `now` bound, bare, offset (`now - P1D`) or rounded (`now/d`), names a
// moving instant rather than a fixed one.
const isMovingBound = (raw) =>
    typeof raw === 'string' && raw.trim().startsWith('now')

/**
 * The instant one extent bound names, or null when it is absent or
 * unreadable. A `now` bound is resolved by the core's time-policy reader,
 * so it accepts the same `now [± <ISO 8601 duration>] [/ y|M|d|h]` forms
 * every other reader of these fields does. Anything else is a concrete
 * datetime read in UTC (`parseUtc`), any part left out filled with its
 * start, so 2020-03 is 1 March 00:00.
 */
function resolveInstant(raw) {
    if (raw == null || raw === '') return null
    if (isMovingBound(raw)) {
        const iso = resolveTimePolicy(raw, { now: new Date(Date.now()) })
        return iso == null ? null : new Date(iso).getTime()
    }
    return parseUtc(raw)
}

/**
 * One bound of an extent: the instant it names, or open. An ISO 8601 end
 * with no time of day runs to the close of the year, month or day it names,
 * so 2020-12-31 covers all of 31 December; any other bound is exact.
 */
function resolveBound(raw, open, edge) {
    if (edge === 'end' && !isMovingBound(raw)) {
        const entry = raw == null ? null : readEntry(raw)
        if (entry != null && entry.unit !== 'hour') return entry.end
    }
    const instant = resolveInstant(raw)
    return instant == null ? open : instant
}

// time config -> its resolved coverage and the fields it was read from
const resolved = new WeakMap()

/**
 * `{ kind, spans }` for a time-enabled layer that declares coverage, or null
 * for one that places no temporal limit on its requests. A sparse layer's
 * spans each carry the entry's `at` and `unit`; a continuous layer's single
 * span carries neither.
 *
 * Kept per `time` object and read again only when the fields it came from
 * change: this runs for every time-enabled layer on every time step, and a
 * layer may list years of entries. A `now` bound names a moving instant, so
 * an extent carrying one is read afresh each call.
 */
export function resolveDataCoverage(time) {
    if (time?.enabled !== true) return null

    const { dataDates, dataStartTime, dataEndTime } = time
    const hit = resolved.get(time)
    if (
        hit &&
        hit.dataDates === dataDates &&
        hit.dataStartTime === dataStartTime &&
        hit.dataEndTime === dataEndTime
    )
        return hit.coverage

    const coverage = readDataCoverage(time)
    const moving =
        coverage?.kind !== 'sparse' &&
        (isMovingBound(dataStartTime) || isMovingBound(dataEndTime))
    if (!moving)
        resolved.set(time, {
            dataDates,
            dataStartTime,
            dataEndTime,
            coverage,
        })
    return coverage
}

/**
 * Listed times win over the extent whenever they yield anything: a layer
 * that lists times is sparse, and its extent describes the outer bounds of
 * those times, not continuous coverage between them.
 *
 * An extent whose start is after its end is a span the layer cannot hold
 * data in. It resolves to null with a warning, because ignoring the
 * constraint is the recoverable failure; blanking the layer at every
 * instant is not.
 */
function readDataCoverage(time) {
    const entries = resolveListedEntries(time.dataDates)
    if (entries.length > 0) return { kind: 'sparse', spans: entries }

    const hasStart = time.dataStartTime != null && time.dataStartTime !== ''
    const hasEnd = time.dataEndTime != null && time.dataEndTime !== ''
    if (!hasStart && !hasEnd) return null

    const start = resolveBound(time.dataStartTime, -Infinity, 'start')
    const end = resolveBound(time.dataEndTime, Infinity, 'end')

    if (start > end) {
        console.warn(
            `layerDataCoverage: dataStartTime (${time.dataStartTime}) is after ` +
                `dataEndTime (${time.dataEndTime}); the layer is treated as unconstrained.`
        )
        return null
    }

    return { kind: 'continuous', spans: [{ start, end }] }
}

/**
 * The window a layer would request, `[time.start, time.end]`, as epoch
 * milliseconds, read in UTC like the extent it is compared against. Null
 * when either bound is missing or unreadable. The current instant is the
 * window's end, not its middle — see TimeControl.updateLayersTime.
 */
export function parseRequestedWindow(time) {
    if (time == null) return null
    const start = parseUtc(time.start)
    const end = parseUtc(time.end)
    if (start == null || end == null) return null
    return { start, end }
}

/** Whether any span holds the instant. Inclusive at both edges. */
function spansContain(spans, instant) {
    return spans.some((span) => span.start <= instant && instant <= span.end)
}

/** Whether any span shares an instant with `[start, end]`. Inclusive. */
function spansOverlap(spans, start, end) {
    return spans.some((span) => span.start <= end && start <= span.end)
}

/**
 * A continuous layer's spans as the cursor test reads them. A periodic layer
 * (see `periodHolding`) has its data a whole period at a time, so each span
 * opens at the start of the period holding its start and closes at the last
 * instant of the period holding its end. Any other layer, and every listed
 * entry, is read as declared. The published spans stay exact; only the
 * verdict sees these.
 */
function spansForCursor(time, coverage) {
    if (coverage.kind !== 'continuous') return coverage.spans
    return coverage.spans.map(({ start, end }) => {
        const first = Number.isFinite(start)
            ? periodHolding(time, new Date(start))
            : null
        const last = Number.isFinite(end)
            ? periodHolding(time, new Date(end))
            : null
        return {
            start: first == null ? start : first[0].getTime(),
            end: last == null ? end : last[1].getTime() - 1,
        }
    })
}

/**
 * Whether the layer requests one period rather than the Time Control
 * window: a layer that takes periods (takesPeriodWindow), lists no readable
 * Data Dates and whose `time.interval` places a period at the cursor.
 * Decided by the rule TimeControl stamps with (layerRequestWindow), read at
 * the stamped end — for a periodic stamp that end lies inside the period it
 * closes, so the same period is found again.
 */
function requestsPeriod(layer) {
    return (
        takesPeriodWindow(layer) &&
        typeof layer?.time?.end === 'string' &&
        isPeriodicRequest(layer.time, layer.time.end)
    )
}

// A layer with a run source (`time.runs.url`) that no run could be pinned
// from has no run or lead for its tile URL, so nothing it requests holds data.
function awaitsRun(time) {
    const runs = time?.runs
    if (time?.enabled !== true || String(runs?.url ?? '').trim() === '')
        return false
    return !runs.selected
}

/**
 * The full coverage record for a layer: what it declares, what it would
 * request, and the verdict.
 *
 * For a layer requesting the Time Control window, the verdict tests the
 * current time — the requested window's end — and nothing else: a layer has
 * data only where its listed times, or failing those its extent, cover that
 * instant. The window's start is the chart's left edge and says nothing
 * about the layer, so however much coverage the rest of the window holds, a
 * layer is out of range at an instant it has nothing for, and the gate
 * agrees with where the timeline draws the layer's data. A periodic layer's
 * extent is first widened to whole periods (`spansForCursor`).
 *
 * For a layer requesting one period (`periodic: true`), the whole period is
 * the request: it is out of range only when `[start, end]` overlaps no
 * span. Its end is the period's last second, which may lie past a
 * `dataEndTime: 'now'`, and that does not mean the period is empty. A layer
 * that lists Data Dates is never periodic, so its listed entries are always
 * tested at the current time.
 *
 * A layer with a run source but no pinned run is out of range whatever the
 * time.
 *
 * `outOfDataRange` is false whenever the question cannot be answered — no
 * coverage declared, no readable window, no `time` at all. The gate may
 * only suppress on positive evidence of absence; a bug here must cost a
 * wasted request, never a missing layer.
 */
export function evaluateLayerDataCoverage(layer) {
    const coverage = resolveDataCoverage(layer?.time)
    const requestedWindow = parseRequestedWindow(layer?.time)
    const periodic = requestedWindow != null && requestsPeriod(layer)

    const outOfDataRange =
        awaitsRun(layer?.time) ||
        (coverage != null &&
        requestedWindow != null &&
        !(periodic
            ? spansOverlap(
                  coverage.spans,
                  requestedWindow.start,
                  requestedWindow.end
              )
            : spansContain(
                  spansForCursor(layer.time, coverage),
                  requestedWindow.end
              )))

    return {
        outOfDataRange,
        kind: coverage?.kind ?? null,
        spans: coverage?.spans ?? null,
        requestedWindow,
        periodic,
    }
}

/**
 * Whether the gate may take a layer off the map. A controlled layer is
 * driven by an external caller and moves only when that caller reloads it
 * with `evenIfControlled`. A dynamicExtent layer fetches through its own
 * extent subscription, which the gate does not reach, so hiding it would
 * cost visibility and save nothing. Either is still reported.
 */
export function isCoverageGated(layer, evenIfControlled) {
    if (layer?.variables?.dynamicExtent === true) return false
    return evenIfControlled === true || layer?.controlled !== true
}

const MINUTE_MS = 60 * 1000
const toMinute = (ms) => (Number.isFinite(ms) ? Math.floor(ms / MINUTE_MS) : ms)

/**
 * Whether two records say the same thing about a layer's coverage. The
 * requested window is not part of the comparison — it changes on every
 * time step — but which rule decided the verdict (`periodic`) is. Span
 * bounds are compared at minute granularity, so a `dataEndTime: 'now'`
 * layer does not read as changed on every tick. A
 * listed entry's timestamp and unit come straight from config and are
 * compared exactly: two times in one hour share their bounds, so only the
 * timestamp shows one moving.
 */
export function isSameCoverage(a, b) {
    if (a == null || b == null) return false
    if (a.outOfDataRange !== b.outOfDataRange) return false
    if (a.kind !== b.kind) return false
    if (Boolean(a.periodic) !== Boolean(b.periodic)) return false
    if ((a.spans == null) !== (b.spans == null)) return false
    if (a.spans == null) return true
    if (a.spans.length !== b.spans.length) return false
    return a.spans.every((span, i) => {
        const other = b.spans[i]
        return (
            toMinute(span.start) === toMinute(other.start) &&
            toMinute(span.end) === toMinute(other.end) &&
            span.at === other.at &&
            span.unit === other.unit
        )
    })
}
