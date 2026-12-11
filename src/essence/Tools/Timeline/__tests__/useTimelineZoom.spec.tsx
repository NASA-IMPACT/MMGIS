import React, { act, useState } from 'react'
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'

/**
 * The visible window, and the two loops it has to be kept out of.
 *
 * The process timezone is pinned behind UTC, so a signature quantising days
 * locally surfaces as a spurious refit here rather than passing on a UTC host
 * and failing for a viewer in the Americas.
 */
vi.hoisted(() => {
    process.env.TZ = 'America/New_York'
})

import {
    useTimelineZoom,
    type TimelineZoom,
    type UseTimelineZoomOptions,
} from '../lib/hooks/useTimelineZoom'
import type { LayerTimeData, TimeMode } from '../lib/types'
import {
    resolveLayerNavigation,
    type LayerNavigation,
} from '../lib/utils/layerNavigation'
import { windowToSlider, type ViewWindow } from '../lib/utils/zoomWindow'
import { fakeFrameClock, frames, settle, stubReducedMotion } from './support/motion'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true

const DAY = 86400000

const win = (start: string, end: string): ViewWindow => ({
    start: new Date(start),
    end: new Date(end),
})

const BOUNDS = win('2019-01-01T00:00:00Z', '2019-12-31T00:00:00Z')
const CURRENT = new Date('2019-07-01T00:00:00Z')

const nav = (over: Partial<LayerNavigation>): LayerNavigation => ({
    kind: 'periodic',
    start: BOUNDS.start,
    end: BOUNDS.end,
    hasOwnStart: false,
    hasOwnEnd: false,
    ...over,
})

const layer = (
    name: string,
    navigation?: LayerNavigation | null
): LayerTimeData => ({
    name,
    displayName: name,
    timeRanges: [{ start: BOUNDS.start, end: BOUNDS.end }],
    color: '#00b3c8',
    navigation,
})

const iso = (w: ViewWindow) => [w.start.toISOString(), w.end.toISOString()]

const span = (w: ViewWindow) => w.end.getTime() - w.start.getTime()

describe('useTimelineZoom', () => {
    let container: HTMLElement
    let root: Root
    let api: TimelineZoom
    let requested: ViewWindow[]

    // Holds the global window as the adapter does: a request takes effect in
    // the batch it is made in, and a `bounds` passed in stands for core's
    // commit.
    const Harness: React.FC<{ options: UseTimelineZoomOptions }> = ({
        options,
    }) => {
        const [given, setGiven] = useState(options.bounds)
        const [held, setHeld] = useState(options.bounds)
        if (given !== options.bounds) {
            setGiven(options.bounds)
            setHeld(options.bounds)
        }
        api = useTimelineZoom({
            ...options,
            bounds: held,
            onBoundsChange: (start, end) => {
                options.onBoundsChange(start, end)
                setHeld({ start, end })
            },
        })
        return null
    }

    const defaults = (
        over: Partial<UseTimelineZoomOptions> = {}
    ): UseTimelineZoomOptions => ({
        bounds: BOUNDS,
        layers: [],
        currentTime: CURRENT,
        granularity: 'DAY' as TimeMode,
        onBoundsChange: (start, end) => requested.push({ start, end }),
        ...over,
    })

    const render = (options: UseTimelineZoomOptions) => {
        act(() => {
            root.render(<Harness options={options} />)
        })
    }

    /** A layer whose own start predates the global window by seven months. */
    const reaching = () =>
        layer(
            'Sea Ice',
            nav({
                start: new Date('2018-06-01T00:00:00Z'),
                end: BOUNDS.end,
                hasOwnStart: true,
                hasOwnEnd: false,
            })
        )

    beforeEach(() => {
        // Reduced motion means a zoom or fit applies at once. Every
        // assertion outside 'in transition' reads the view straight after
        // an action, and relies on that.
        stubReducedMotion(true)
        container = document.createElement('div')
        document.body.appendChild(container)
        root = createRoot(container)
        requested = []
        api = undefined as unknown as TimelineZoom
    })

    afterEach(() => {
        act(() => root.unmount())
        container.remove()
        vi.unstubAllGlobals()
    })

    test('starts on the full global window', () => {
        render(defaults())

        expect(iso(api.view)).toEqual(iso(BOUNDS))
        expect(api.autoFit).toBe(true)
        expect(api.sliderValue).toBe(0)
    })

    test('halves the span on a zoom in, holding the current time in place', () => {
        render(defaults())

        act(() => api.zoomIn())

        expect(span(api.view)).toBe(span(BOUNDS) / 2)
        // The scrubber sat inside the view, so it keeps its fractional place.
        const before =
            (CURRENT.getTime() - BOUNDS.start.getTime()) / span(BOUNDS)
        const after =
            (CURRENT.getTime() - api.view.start.getTime()) / span(api.view)
        expect(after).toBeCloseTo(before, 6)
    })

    test('doubles the span on a zoom out, and stops at the global window', () => {
        render(defaults())

        act(() => api.zoomIn())
        act(() => api.zoomIn())
        expect(span(api.view)).toBe(span(BOUNDS) / 4)

        act(() => api.zoomOut())
        act(() => api.zoomOut())
        act(() => api.zoomOut())
        expect(iso(api.view)).toEqual(iso(BOUNDS))
    })

    test('applies two presses landing in one batch one after the other', () => {
        // A double-click on the button, or a caller zooming twice in one
        // handler, are one React batch. Each press has to act on the other's
        // result, not both on the view as it stood before either.
        render(defaults())

        act(() => {
            api.zoomIn()
            api.zoomIn()
        })

        expect(span(api.view)).toBe(span(BOUNDS) / 4)
    })

    test('anchors on the view centre when the scrubber sits outside it', () => {
        render(defaults({ currentTime: new Date('2019-01-02T00:00:00Z') }))

        act(() => api.setView(win('2019-06-01T00:00:00Z', '2019-08-01T00:00:00Z')))
        const centre =
            (api.view.start.getTime() + api.view.end.getTime()) / 2
        act(() => api.zoomIn())

        expect(
            (api.view.start.getTime() + api.view.end.getTime()) / 2
        ).toBeCloseTo(centre, 0)
    })

    test('never zooms in past the floor for the configured granularity', () => {
        render(defaults({ granularity: 'DAY' }))

        for (let i = 0; i < 20; i++) act(() => api.zoomIn())

        expect(span(api.view)).toBe(3 * DAY)
        expect(api.sliderValue).toBe(1)
    })

    test('unions only the bounds a layer named itself', () => {
        // The borrowed end is the global window's own edge. Read into the
        // union it would open the view out to the whole window and hide the
        // layer's real extent.
        render(
            defaults({
                layers: [
                    layer(
                        'Sea Ice',
                        nav({
                            start: new Date('2019-03-01T00:00:00Z'),
                            end: BOUNDS.end,
                            hasOwnStart: true,
                            hasOwnEnd: false,
                        })
                    ),
                ],
            })
        )

        // The window contracts onto the named start and keeps the end it
        // holds, and the fit to that single instant is the floor at the
        // window's start.
        expect(requested).toHaveLength(1)
        expect(iso(requested[0])).toEqual([
            '2019-03-01T00:00:00.000Z',
            BOUNDS.end.toISOString(),
        ])
        expect(span(api.view)).toBe(3 * DAY)
        expect(api.view.start.toISOString()).toBe('2019-03-01T00:00:00.000Z')
    })

    describe('widening to reach a layer', () => {
        test('widens once for a layer reaching outside the window, and settles on the refetch', () => {
            // Auto-fit widens to reach the layer's own start. The refetch that
            // follows completes the borrowed end to the new window edge, which
            // never entered the union, so there is nothing to widen to again.
            render(defaults({ layers: [reaching()] }))
            expect(requested).toHaveLength(1)

            const widerBounds = requested[0]
            expect(widerBounds.start.toISOString()).toBe(
                '2018-06-01T00:00:00.000Z'
            )

            const refetched = layer(
                'Sea Ice',
                nav({
                    start: new Date('2018-06-01T00:00:00Z'),
                    end: widerBounds.end,
                    hasOwnStart: true,
                    hasOwnEnd: false,
                })
            )
            render(defaults({ bounds: widerBounds, layers: [refetched] }))

            expect(requested).toHaveLength(1)
        })

        test('holds a widened fit through a development-mode effect replay', () => {
            // StrictMode runs every effect twice on mount. The replay must
            // neither emit a second widen nor queue a clamp against the window
            // as it stood before the fit, which would land after the fit and
            // pull the view back inside the unwidened span.
            act(() => {
                root.render(
                    <React.StrictMode>
                        <Harness options={defaults({ layers: [reaching()] })} />
                    </React.StrictMode>
                )
            })

            expect(requested).toHaveLength(1)
            // The floor-span window about the layer's start, clamped inside
            // the widened span, which begins exactly at that start.
            expect(iso(api.view)).toEqual([
                '2018-06-01T00:00:00.000Z',
                '2018-06-04T00:00:00.000Z',
            ])
        })

        test('lets a later narrowing by core stand once it has committed the widen', () => {
            // A narrower window committed by core is core's decision: the
            // view is brought inside it.
            render(defaults({ layers: [reaching()] }))
            const committed = requested[0]
            render(defaults({ bounds: committed, layers: [reaching()] }))
            expect(api.view.start.getTime()).toBeLessThan(
                BOUNDS.start.getTime()
            )

            render(defaults({ bounds: BOUNDS, layers: [reaching()] }))

            expect(api.view.start.getTime()).toBeGreaterThanOrEqual(
                BOUNDS.start.getTime()
            )
            expect(api.view.end.getTime()).toBeLessThanOrEqual(
                BOUNDS.end.getTime()
            )
        })
    })

    describe('framing a sparse layer', () => {
        // Built the way the adapter builds it, so the stops land where
        // `resolveListedEntries` puts them: at each listed period's first
        // instant.
        const sparse = (name: string, dates: string[]) =>
            layer(
                name,
                resolveLayerNavigation(
                    { enabled: true, dataDates: dates },
                    BOUNDS.start,
                    BOUNDS.end,
                    name
                )
            )

        test('frames the whole of the boxes the listed periods draw', () => {
            // The chart draws each listed period as a box from its first
            // instant to its last, while the stop is its first. A view closing
            // at the last stop would leave the last month's box off the right
            // of the chart.
            const listed = sparse('MODIS', ['2019-03-05', '2019-03'])
            expect(listed.navigation?.end.toISOString()).toBe(
                '2019-03-05T00:00:00.000Z'
            )

            render(defaults({ layers: [layer('Basemap')] }))
            act(() => api.fitToLayer(listed))

            expect(api.view.start.getTime()).toBeLessThanOrEqual(
                new Date('2019-03-05T00:00:00Z').getTime()
            )
            expect(api.view.end.getTime()).toBeGreaterThanOrEqual(
                new Date('2019-03-31T23:59:59.999Z').getTime()
            )
        })

        test('widens to the first listed hour\'s box, not to its timestamp, and settles', () => {
            // Reaching a sparse layer outside the window widens the window.
            // Widened only to the stop, the window edge would sit partway
            // into the first hour's box and cut it at every zoom level, since
            // the view can never open past the window.
            const listed = sparse('MODIS', ['2018-11-05T00:30:00Z', '2018-11-20'])

            render(defaults({ layers: [listed] }))

            expect(requested).toHaveLength(1)
            expect(requested[0].start.toISOString()).toBe(
                '2018-11-05T00:00:00.000Z'
            )
            expect(api.view.start.getTime()).toBeLessThanOrEqual(
                new Date('2018-11-05T00:00:00Z').getTime()
            )

            // The revealed start is a fixed function of the layer's own list,
            // so the refetch the widen causes finds the same union and has
            // nothing further to widen to.
            const fitted = iso(api.view)
            render(defaults({ bounds: requested[0], layers: [listed] }))
            expect(requested).toHaveLength(1)
            expect(iso(api.view)).toEqual(fitted)
        })
    })

    describe("loop 2 — 'now' drift", () => {
        const openEnded = (end: string) =>
            layer(
                'GOES',
                nav({
                    start: new Date('2019-05-01T00:00:00Z'),
                    end: new Date(end),
                    hasOwnStart: true,
                    hasOwnEnd: true,
                })
            )

        test('does not refit when an open-ended layer re-resolves inside one displayed unit', () => {
            render(defaults({ layers: [openEnded('2019-07-01T09:00:00Z')] }))
            const fitted = iso(api.view)

            // The user zooms in by hand. Auto-fit stays armed.
            act(() => api.zoomIn())
            const held = iso(api.view)
            expect(held).not.toEqual(fitted)
            expect(api.autoFit).toBe(true)

            // Three refetches, each resolving 'now' to a later instant on the
            // same day. The signature quantises to the day, so none of them is
            // a change, and none takes the view back.
            for (const at of [
                '2019-07-01T09:00:07Z',
                '2019-07-01T14:22:00Z',
                '2019-07-01T23:59:59Z',
            ]) {
                render(defaults({ layers: [openEnded(at)] }))
                expect(iso(api.view)).toEqual(held)
            }
        })

        test('refits once the open end crosses into the next displayed unit', () => {
            render(defaults({ layers: [openEnded('2019-07-01T09:00:00Z')] }))
            act(() => api.zoomIn())
            const held = iso(api.view)

            render(defaults({ layers: [openEnded('2019-07-02T00:30:00Z')] }))

            expect(iso(api.view)).not.toEqual(held)
        })
    })

    test('refits when a layer appears, and leaves autoFit armed through a manual zoom', () => {
        const first = layer(
            'Sea Ice',
            nav({
                start: new Date('2019-03-01T00:00:00Z'),
                end: new Date('2019-04-01T00:00:00Z'),
                hasOwnStart: true,
                hasOwnEnd: true,
            })
        )
        const second = layer(
            'Sea Surface Temperature',
            nav({
                start: new Date('2019-08-01T00:00:00Z'),
                end: new Date('2019-09-01T00:00:00Z'),
                hasOwnStart: true,
                hasOwnEnd: true,
            })
        )

        render(defaults({ layers: [first] }))
        act(() => api.zoomIn())
        expect(api.autoFit).toBe(true)

        render(defaults({ layers: [first, second] }))

        // The window is set to the union of both layers, and the view is
        // refitted to all of it.
        expect(iso(api.view)).toEqual([
            '2019-03-01T00:00:00.000Z',
            '2019-09-01T00:00:00.000Z',
        ])
    })

    describe('the auto-fit toggle', () => {
        const only = () =>
            layer(
                'Sea Ice',
                nav({
                    start: new Date('2019-03-01T00:00:00Z'),
                    end: new Date('2019-04-01T00:00:00Z'),
                    hasOwnStart: true,
                    hasOwnEnd: true,
                })
            )

        test('disarmed, leaves the view alone through a layer-set change', () => {
            render(defaults({ layers: [only()] }))
            const fitted = iso(api.view)

            act(() => api.toggleAutoFit())
            expect(api.autoFit).toBe(false)
            act(() => api.zoomIn())
            const manual = iso(api.view)
            expect(manual).not.toEqual(fitted)

            render(defaults({ layers: [only(), layer('Basemap')] }))

            expect(iso(api.view)).toEqual(manual)
        })

        test('refits on arming even when nothing has changed since the last fit', () => {
            // The layer set is the same one the view was last fitted to, so
            // the signature alone gives the refit no reason to run. Arming
            // itself has to be the reason.
            render(defaults({ layers: [only()] }))
            const fitted = iso(api.view)

            act(() => api.toggleAutoFit())
            act(() => api.zoomIn())
            expect(iso(api.view)).not.toEqual(fitted)

            act(() => api.toggleAutoFit())

            expect(api.autoFit).toBe(true)
            expect(iso(api.view)).toEqual(fitted)
        })
    })

    describe('the global window following the layers', () => {
        const owned = (name: string, start: string, end: string) =>
            layer(
                name,
                nav({
                    start: new Date(start),
                    end: new Date(end),
                    hasOwnStart: true,
                    hasOwnEnd: true,
                })
            )
        const late = () =>
            owned('Late', '2019-06-01T00:00:00Z', '2019-09-01T00:00:00Z')
        const early = () =>
            owned('Early', '2018-01-01T00:00:00Z', '2018-06-01T00:00:00Z')

        test('expands to a layer reaching past it, and contracts once that layer is gone', () => {
            render(defaults({ layers: [late()] }))
            expect(iso(requested[0])).toEqual([
                '2019-06-01T00:00:00.000Z',
                '2019-09-01T00:00:00.000Z',
            ])

            render(defaults({ bounds: requested[0], layers: [late(), early()] }))
            expect(iso(requested[1])).toEqual([
                '2018-01-01T00:00:00.000Z',
                '2019-09-01T00:00:00.000Z',
            ])

            render(defaults({ bounds: requested[1], layers: [late()] }))
            expect(requested).toHaveLength(3)
            expect(iso(requested[2])).toEqual([
                '2019-06-01T00:00:00.000Z',
                '2019-09-01T00:00:00.000Z',
            ])
        })

        test('asks nothing further once the window matches the layers', () => {
            // The refetch a window change causes rebuilds the layers with
            // the same bounds of their own, so the window is already theirs.
            render(defaults({ layers: [late()] }))
            render(defaults({ bounds: requested[0], layers: [late()] }))
            render(defaults({ bounds: requested[0], layers: [late()] }))

            expect(requested).toHaveLength(1)
        })

        test('keeps its bounds when no layer names any of its own', () => {
            render(defaults({ layers: [late()] }))
            render(defaults({ bounds: requested[0], layers: [layer('Basemap')] }))

            expect(requested).toHaveLength(1)
            expect(iso(api.view)).toEqual(iso(requested[0]))
        })

        test('follows the layers with auto-fit disarmed, leaving the view where the user put it', () => {
            render(defaults({ layers: [late(), early()] }))
            const wide = requested[0]
            render(defaults({ bounds: wide, layers: [late(), early()] }))

            act(() => api.toggleAutoFit())
            act(() =>
                api.setView(win('2019-07-01T00:00:00Z', '2019-08-01T00:00:00Z'))
            )
            const manual = iso(api.view)

            render(defaults({ bounds: wide, layers: [late()] }))

            expect(requested).toHaveLength(2)
            expect(iso(requested[1])).toEqual([
                '2019-06-01T00:00:00.000Z',
                '2019-09-01T00:00:00.000Z',
            ])
            expect(iso(api.view)).toEqual(manual)
        })

        test('grows a window shorter than the floor about its centre', () => {
            render(
                defaults({
                    layers: [owned('Brief', '2019-05-01T00:00:00Z', '2019-05-02T00:00:00Z')],
                })
            )

            expect(iso(requested[0])).toEqual([
                '2019-04-30T00:00:00.000Z',
                '2019-05-03T00:00:00.000Z',
            ])
        })

        test('grows a single instant to the floor about it', () => {
            render(
                defaults({
                    layers: [owned('Instant', '2019-05-01T00:00:00Z', '2019-05-01T00:00:00Z')],
                })
            )

            expect(iso(requested[0])).toEqual([
                '2019-04-29T12:00:00.000Z',
                '2019-05-02T12:00:00.000Z',
            ])
        })

        test('keeps a layer naming only its start inside the window', () => {
            const openEnded = layer(
                'Open',
                nav({ start: new Date('2019-10-01T00:00:00Z'), hasOwnStart: true })
            )
            render(
                defaults({
                    layers: [openEnded, owned('Closed', '2019-02-01T00:00:00Z', '2019-04-01T00:00:00Z')],
                })
            )

            expect(iso(requested[0])).toEqual([
                '2019-02-01T00:00:00.000Z',
                '2019-12-31T00:00:00.000Z',
            ])
        })

        test('grows a short open-ended span away from its named start', () => {
            const openEnded = layer(
                'Open',
                nav({ start: new Date('2019-12-30T00:00:00Z'), hasOwnStart: true })
            )
            render(defaults({ layers: [openEnded] }))

            expect(iso(requested[0])).toEqual([
                '2019-12-30T00:00:00.000Z',
                '2020-01-02T00:00:00.000Z',
            ])
        })
    })

    test('reports no fit available when no visible layer carries its own bounds', () => {
        render(defaults({ layers: [layer('Basemap'), layer('Hillshade', null)] }))

        expect(api.canFit).toBe(false)
        const held = iso(api.view)
        act(() => api.fitToLayers())
        expect(iso(api.view)).toEqual(held)
        expect(requested).toEqual([])
    })

    test('frames one layer on demand, widening the window to reach it', () => {
        const outside = layer(
            'Sea Ice',
            nav({
                start: new Date('2018-01-01T00:00:00Z'),
                end: new Date('2018-03-01T00:00:00Z'),
                hasOwnStart: true,
                hasOwnEnd: true,
            })
        )

        render(defaults({ layers: [layer('Basemap')] }))
        act(() => api.fitToLayer(outside))

        expect(requested).toHaveLength(1)
        expect(requested[0].start.toISOString()).toBe('2018-01-01T00:00:00.000Z')
    })

    test('ignores the runtime time mode entirely', () => {
        // The floor and the signature follow the configured granularity. The
        // runtime control is not an input to this hook at all, so there is
        // nothing for a mode press to change.
        render(defaults({ granularity: 'MONTH' }))
        for (let i = 0; i < 20; i++) act(() => api.zoomIn())
        const floored = iso(api.view)

        expect(span(api.view)).toBe(62 * DAY)

        // Re-render with every other input identical. A hook reading the mode
        // would have to take it as an option; this one has no such option, and
        // the view is unmoved.
        render(defaults({ granularity: 'MONTH' }))
        expect(iso(api.view)).toEqual(floored)
    })

    describe('revealing the scrubber', () => {
        const JUNE = win('2019-06-01T00:00:00Z', '2019-07-01T00:00:00Z')

        const centre = (w: ViewWindow) => w.start.getTime() + span(w) / 2

        /** Mounted on the full window, then zoomed by hand onto June. */
        const onJune = (over: Partial<UseTimelineZoomOptions> = {}) => {
            render(defaults(over))
            act(() => api.setView(JUNE))
            expect(iso(api.view)).toEqual(iso(JUNE))
        }

        test('pans an instant off screen to the centre, and leaves auto-fit armed', () => {
            onJune()
            const at = new Date('2019-09-15T00:00:00Z')

            act(() => api.revealTime(at))

            expect(span(api.view)).toBe(span(JUNE))
            expect(centre(api.view)).toBe(at.getTime())
            expect(api.autoFit).toBe(true)
        })

        test('clamps against a window widened in the same batch, not the one held before it', () => {
            // A layer control opens the global window and asks for the
            // reveal together. Against the window held at the press, the
            // target past its end would be slid back out of view.
            onJune()
            const wider = win('2019-01-01T00:00:00Z', '2020-12-31T00:00:00Z')
            const at = new Date('2020-05-01T00:00:00Z')

            act(() => {
                root.render(<Harness options={defaults({ bounds: wider })} />)
                api.revealTime(at)
            })

            expect(span(api.view)).toBe(span(JUNE))
            expect(centre(api.view)).toBe(at.getTime())
        })
    })

    describe('in transition', () => {
        const within = (w: ViewWindow, of: ViewWindow) =>
            w.start.getTime() >= of.start.getTime() &&
            w.end.getTime() <= of.end.getTime()

        beforeEach(() => {
            stubReducedMotion(false)
            fakeFrameClock()
        })

        afterEach(() => {
            vi.useRealTimers()
        })

        test('a zoom moves the view over frames and lands where an instant one would', () => {
            render(defaults())

            act(() => api.zoomIn())
            // Nothing has moved until a frame is drawn.
            expect(iso(api.view)).toEqual(iso(BOUNDS))

            const spans: number[] = []
            for (let i = 0; i < 8; i++) {
                frames(1)
                spans.push(span(api.view))
            }
            expect(spans.every((s, k) => k === 0 || s <= spans[k - 1])).toBe(true)
            expect(spans[spans.length - 1]).toBeLessThan(span(BOUNDS))
            expect(spans[spans.length - 1]).toBeGreaterThan(span(BOUNDS) / 2)

            settle()

            expect(span(api.view)).toBe(span(BOUNDS) / 2)
            const before =
                (CURRENT.getTime() - BOUNDS.start.getTime()) / span(BOUNDS)
            const after =
                (CURRENT.getTime() - api.view.start.getTime()) / span(api.view)
            expect(after).toBeCloseTo(before, 6)
        })

        test('the slider follows the view frame by frame', () => {
            render(defaults())
            act(() => api.zoomIn())
            frames(6)

            expect(api.sliderValue).toBeGreaterThan(0)
            expect(api.sliderValue).toBeLessThan(
                windowToSlider(
                    { start: BOUNDS.start, end: new Date(BOUNDS.start.getTime() + span(BOUNDS) / 2) },
                    BOUNDS,
                    3 * DAY
                )
            )
        })

        test('a wheel or drag landing mid-flight drops the transition and wins', () => {
            render(defaults())
            act(() => api.zoomIn())
            frames(6)

            const dragged = win('2019-03-01T00:00:00Z', '2019-05-01T00:00:00Z')
            act(() => api.setView(dragged))
            expect(iso(api.view)).toEqual(iso(dragged))

            settle()
            expect(iso(api.view)).toEqual(iso(dragged))
        })

        test('the slider landing mid-flight drops the transition and wins', () => {
            render(defaults())
            act(() => api.zoomIn())
            frames(6)

            act(() => api.setSliderValue(0.75))
            const slid = iso(api.view)
            expect(api.sliderValue).toBeCloseTo(0.75, 6)

            settle()
            expect(iso(api.view)).toEqual(slid)
        })

        test('a second press mid-flight restarts from the view as it stands and steps from the destination', () => {
            render(defaults())
            act(() => api.zoomIn())
            frames(6)
            const midway = iso(api.view)
            expect(midway).not.toEqual(iso(BOUNDS))

            act(() => api.zoomIn())
            // The first frame of the replacement is the view as it stood, so
            // nothing jumps back to where the first flight began.
            frames(1)
            expect(iso(api.view)).toEqual(midway)

            settle()
            expect(span(api.view)).toBe(span(BOUNDS) / 4)
        })

        test('two presses landing in one batch are two whole steps in one flight', () => {
            render(defaults())

            act(() => {
                api.zoomIn()
                api.zoomIn()
            })
            expect(iso(api.view)).toEqual(iso(BOUNDS))

            settle()
            expect(span(api.view)).toBe(span(BOUNDS) / 4)
        })

        test('a window narrowed by core mid-flight holds every later frame inside it', () => {
            render(defaults())
            act(() => api.zoomIn())
            frames(6)

            const narrower = win('2019-05-01T00:00:00Z', '2019-09-01T00:00:00Z')
            render(defaults({ bounds: narrower }))
            expect(within(api.view, narrower)).toBe(true)

            for (let i = 0; i < 8; i++) {
                frames(1)
                expect(within(api.view, narrower)).toBe(true)
            }

            settle()
            expect(within(api.view, narrower)).toBe(true)
            expect(span(api.view)).toBeLessThanOrEqual(span(narrower))
        })

        test('an auto-fit that widens flies to its fit while core commits the widen', () => {
            // The widen goes out with the fit, and the pending span is held
            // until core echoes it. Core's commit lands mid-flight: the render
            // that clears the pending widen must leave the view where the
            // flight has it, and the flight must reach the fit.
            render(defaults({ layers: [reaching()] }))
            expect(requested).toHaveLength(1)
            expect(iso(api.view)).toEqual(iso(BOUNDS))

            frames(6)
            const midway = iso(api.view)
            expect(midway).not.toEqual(iso(BOUNDS))

            render(defaults({ bounds: requested[0], layers: [reaching()] }))
            expect(iso(api.view)).toEqual(midway)
            expect(requested).toHaveLength(1)

            settle()
            expect(iso(api.view)).toEqual([
                '2018-06-01T00:00:00.000Z',
                '2018-06-04T00:00:00.000Z',
            ])
            expect(requested).toHaveLength(1)
        })

        test('a window that contracts closes only once the view has flown inside it', () => {
            // Closed at once, the window would clamp the view into it in one
            // frame. The view flies within the window held, and the window
            // follows it in when the flight lands.
            const owned = (name: string, start: string, end: string) =>
                layer(
                    name,
                    nav({
                        start: new Date(start),
                        end: new Date(end),
                        hasOwnStart: true,
                        hasOwnEnd: true,
                    })
                )
            const late = owned('Late', '2019-06-01T00:00:00Z', '2019-09-01T00:00:00Z')
            const early = owned('Early', '2018-01-01T00:00:00Z', '2018-06-01T00:00:00Z')
            const both = win('2018-01-01T00:00:00Z', '2019-09-01T00:00:00Z')

            render(defaults({ bounds: both, layers: [late, early] }))
            settle()
            expect(iso(api.view)).toEqual(iso(both))
            expect(requested).toEqual([])

            render(defaults({ bounds: both, layers: [late] }))
            frames(6)
            expect(requested).toEqual([])
            expect(api.view.start.getTime()).toBeGreaterThan(both.start.getTime())
            expect(api.view.start.getTime()).toBeLessThan(late.navigation!.start.getTime())

            settle()
            expect(requested.map(iso)).toEqual([
                ['2019-06-01T00:00:00.000Z', '2019-09-01T00:00:00.000Z'],
            ])
            expect(iso(api.view)).toEqual(iso(requested[0]))
        })

        test('a window that grows and shrinks with nothing to fly is set in one request', () => {
            const held = win('2018-01-01T00:00:00Z', '2019-06-01T00:00:00Z')
            render(defaults({ bounds: held }))
            act(() => api.toggleAutoFit())
            act(() => api.setView(win('2019-04-01T00:00:00Z', '2019-05-01T00:00:00Z')))

            const mid = layer(
                'Mid',
                nav({
                    start: new Date('2019-03-01T00:00:00Z'),
                    end: new Date('2019-09-01T00:00:00Z'),
                    hasOwnStart: true,
                    hasOwnEnd: true,
                })
            )
            render(defaults({ bounds: held, layers: [mid] }))

            expect(requested.map(iso)).toEqual([
                ['2019-03-01T00:00:00.000Z', '2019-09-01T00:00:00.000Z'],
            ])
        })

        test('a contraction still in flight on unmount is handed to core', () => {
            const owned = (name: string, start: string, end: string) =>
                layer(
                    name,
                    nav({
                        start: new Date(start),
                        end: new Date(end),
                        hasOwnStart: true,
                        hasOwnEnd: true,
                    })
                )
            const late = owned('Late', '2019-06-01T00:00:00Z', '2019-09-01T00:00:00Z')
            const early = owned('Early', '2018-01-01T00:00:00Z', '2018-06-01T00:00:00Z')
            const both = win('2018-01-01T00:00:00Z', '2019-09-01T00:00:00Z')

            render(defaults({ bounds: both, layers: [late, early] }))
            settle()
            render(defaults({ bounds: both, layers: [late] }))
            frames(2)
            expect(requested).toEqual([])

            act(() => root.render(<></>))

            expect(requested.map(iso)).toEqual([
                ['2019-06-01T00:00:00.000Z', '2019-09-01T00:00:00.000Z'],
            ])
        })

        test('a fit made on mount survives a development-mode effect replay', () => {
            act(() => {
                root.render(
                    <React.StrictMode>
                        <Harness options={defaults({ layers: [reaching()] })} />
                    </React.StrictMode>
                )
            })
            expect(requested).toHaveLength(1)

            settle()

            expect(iso(api.view)).toEqual([
                '2018-06-01T00:00:00.000Z',
                '2018-06-04T00:00:00.000Z',
            ])
        })

        test('a fit on demand animates too', () => {
            const outside = layer(
                'Sea Ice',
                nav({
                    start: new Date('2019-03-01T00:00:00Z'),
                    end: new Date('2019-04-01T00:00:00Z'),
                    hasOwnStart: true,
                    hasOwnEnd: true,
                })
            )
            render(defaults({ layers: [layer('Basemap')] }))

            act(() => api.fitToLayer(outside))
            expect(iso(api.view)).toEqual(iso(BOUNDS))

            settle()
            expect(api.view.start.getTime()).toBeLessThan(
                new Date('2019-03-01T00:00:00Z').getTime()
            )
            expect(api.view.end.getTime()).toBeGreaterThan(
                new Date('2019-04-01T00:00:00Z').getTime()
            )
            expect(span(api.view)).toBeLessThan(span(BOUNDS) / 4)
        })
    })
})
