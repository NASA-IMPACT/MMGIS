import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import moment from 'moment'
import type { LayerTimeData, TimeMode } from '../types'
import { drawnExtent } from '../utils/layerNavigation'
import {
    clampWindow,
    fitWindow,
    minViewDuration,
    revealWindow,
    sameWindow,
    sliderToWindow,
    windowToSlider,
    zoomAround,
    type ViewWindow,
} from '../utils/zoomWindow'
import { useWindowTransition } from './useWindowTransition'
import { prefersReducedMotion } from '../utils/reducedMotion'

/** How much of the union's span a fit leaves clear at each edge. */
const PAD_FRACTION = 0.04

/** The `±` buttons' scaling factors. */
const ZOOM_IN_FACTOR = 0.5
const ZOOM_OUT_FACTOR = 2

/** The quantisation unit a signature floors each bound to, by granularity. */
const SIGNATURE_UNIT: Record<TimeMode, moment.unitOfTime.StartOf> = {
    HOUR: 'hour',
    DAY: 'day',
    MONTH: 'month',
    YEAR: 'year',
}

export interface UseTimelineZoomOptions {
    /** The global window: mission time state, shared with core. */
    bounds: ViewWindow
    layers: LayerTimeData[]
    /** Where the scrubber sits — the anchor the buttons and slider zoom about. */
    currentTime: Date
    /**
     * The dashboard's display granularity, read once from config at load. Not
     * the runtime `timeMode` control: that is playback-and-navigation only, and
     * a floor that moved when a playback button was pressed would permit a
     * 24-hour view of a twenty-year mission without the axis having changed.
     */
    granularity: TimeMode
    /**
     * Asks for the global window to be set to the span given: the span the
     * visible layers' own bounds cover, whenever that set of bounds changes,
     * or a span opened out to reach a layer framed on demand. The hook knows
     * nothing about the message bus.
     */
    onBoundsChange: (start: Date, end: Date) => void
}

export interface TimelineZoom {
    /**
     * The visible window — the source of truth the d3 transform derives
     * from. While a zoom or fit is in transition it is the window on screen
     * on that frame, so the slider and the chart move together.
     */
    view: ViewWindow
    autoFit: boolean
    /** Where the view sits on the logarithmic slider, 0 (full) to 1 (floor). */
    sliderValue: number
    /** False when the global window has no more travel than the floor. */
    canZoom: boolean
    /** False when no visible layer carries bounds of its own to frame. */
    canFit: boolean
    /** Halves the span, in transition. Instant under reduced motion. */
    zoomIn(): void
    /** Doubles the span, in transition. Instant under reduced motion. */
    zoomOut(): void
    /** Direct manipulation: takes effect at once and drops any transition. */
    setSliderValue(v: number): void
    /** Direct manipulation: takes effect at once and drops any transition. */
    setView(win: ViewWindow): void
    toggleAutoFit(): void
    /** Frames the visible layers' own bounds, in transition. */
    fitToLayers(): void
    /** Frames one layer's span, in transition. */
    fitToLayer(layer: LayerTimeData): void
    /**
     * Pans the view, at the span it has, to bring `at` on screen: centred on
     * it, or stopped at the edge of the global window where centring would
     * pass it. Nothing moves when `at` is already in view. Auto-fit is left
     * as it stands: only its toggle disarms it. In transition; instant under
     * reduced motion.
     */
    revealTime(at: Date): void
}

/**
 * The span a layer contributes to an automatic fit: only the bounds it named
 * itself, with a borrowed side left out entirely.
 *
 * A sparse layer's bounds are the boxes its periods draw, not its outermost
 * stops: a stop opens its box, so a view ending at the last stop would leave
 * a month's or year's box off the right of the chart. Those boxes are a fixed
 * function of the layer's own list and never of the global window, so a
 * window set to them is a fixed point: the refetch that follows finds the
 * same span.
 *
 * A borrowed bound is the global window's own edge, so a union reading one
 * reaches that edge, and the fit opens the view out to the whole window and
 * hides the layer's real extent — the one thing a fit exists to show. Leaving
 * borrowed sides out is what makes a fit frame data.
 */
const ownExtent = (layer: LayerTimeData): ViewWindow | null => {
    const nav = layer.navigation
    if (!nav) return null
    if (!nav.hasOwnStart && !nav.hasOwnEnd) return null
    const { start, end } = drawnExtent(nav)
    return {
        start: nav.hasOwnStart ? start : end,
        end: nav.hasOwnEnd ? end : start,
    }
}

/**
 * The global window the visible layers call for: from the earliest bound a
 * layer names itself to the latest, or null when no layer names one, which
 * leaves the window as it stands.
 *
 * Borrowed bounds are left out, as for `ownExtent`: a borrowed bound is the
 * window's own edge, and counting it would hold the window open for good. A
 * layer's single named bound counts toward both sides, and a side any layer
 * leaves open keeps the edge the window holds where that lies further out. Where the bounds the layers
 * name leave no span between them, the window only opens to take them in.
 * A span shorter than the zoom floor is grown about its centre to the floor,
 * so the view can always open as far as the floor allows.
 *
 * The span is unpadded and read from each layer's drawn boxes, so it is a
 * fixed function of the layers' own bounds: the refetch a change to the
 * window causes finds the same span, and asks for nothing further.
 */
const layersWindow = (
    layers: LayerTimeData[],
    held: ViewWindow,
    minMs: number
): ViewWindow | null => {
    let ownStart = Infinity
    let ownEnd = -Infinity
    let openStart = false
    let openEnd = false
    for (const layer of layers) {
        const own = ownExtent(layer)
        if (!own) continue
        ownStart = Math.min(ownStart, own.start.getTime())
        ownEnd = Math.max(ownEnd, own.end.getTime())
        if (!layer.navigation?.hasOwnStart) openStart = true
        if (!layer.navigation?.hasOwnEnd) openEnd = true
    }
    if (ownStart === Infinity) return null

    const heldStart = held.start.getTime()
    const heldEnd = held.end.getTime()
    let start = openStart ? Math.min(heldStart, ownStart) : ownStart
    let end = openEnd ? Math.max(heldEnd, ownEnd) : ownEnd
    if (start >= end) {
        start = Math.min(heldStart, start)
        end = Math.max(heldEnd, end)
    }
    if (end - start < minMs) {
        start = Math.round((start + end) / 2 - minMs / 2)
        end = start + minMs
    }
    return { start: new Date(start), end: new Date(end) }
}

/**
 * What an automatic refit keys on: each visible layer's own bounds, quantised
 * to the displayed unit.
 *
 * Quantising bounds the rate at which an open-ended layer can reclaim the view
 * to once per displayed unit. `dataEndTime: 'now'` resolves to a different
 * instant on every fetch, so an unquantised key would refire on every refetch
 * and take the view back from a user who had zoomed by hand.
 *
 * Keying on a signature rather than on the `layers` array identity matters for
 * the same reason: the layer fetch re-runs on every change to the global
 * window, including the window changes the plugin asks for itself.
 */
const layersSignature = (
    layers: LayerTimeData[],
    granularity: TimeMode
): string => {
    const unit = SIGNATURE_UNIT[granularity]
    const floor = (date: Date) => String(moment.utc(date).startOf(unit).valueOf())

    return layers
        .map((layer) => {
            const nav = layer.navigation
            const start = nav?.hasOwnStart ? floor(nav.start) : '-'
            const end = nav?.hasOwnEnd ? floor(nav.end) : '-'
            return `${layer.name}:${start}:${end}`
        })
        .sort()
        .join('|')
}

/** The scrubber when it is on screen, or the view's centre when it is not. */
const anchorIn = (win: ViewWindow, at: Date): Date => {
    const ms = at.getTime()
    if (ms >= win.start.getTime() && ms <= win.end.getTime()) return at
    return new Date(Math.round((win.start.getTime() + win.end.getTime()) / 2))
}

/**
 * The visible window, and everything that moves it.
 *
 * The window is the source of truth and the d3 transform is derived from it,
 * rather than the other way round: the alternative spreads the same arithmetic
 * across every control and never produces the timestamp pair the rest of the
 * feature is expressed in.
 */
export function useTimelineZoom({
    bounds,
    layers,
    currentTime,
    granularity,
    onBoundsChange,
}: UseTimelineZoomOptions): TimelineZoom {
    const minMs = useMemo(() => minViewDuration(granularity), [granularity])

    const [view, setViewState] = useState<ViewWindow>(() => ({
        start: bounds.start,
        end: bounds.end,
    }))
    const [autoFit, setAutoFit] = useState(true)

    /**
     * A window this hook has asked for and core has not yet committed, with
     * the window held when it was asked for. Until the held window moves, the
     * span the view may occupy is the one asked for, so a fit made for it is
     * in range from the render it lands in, and the slider and buttons read
     * against the span the fit was made for rather than the one core still
     * holds. Any move of the held window supersedes it: that is core's
     * commit, of this request or of another, and is not masked.
     */
    const [pending, setPending] = useState<{
        window: ViewWindow
        fromStartMs: number
        fromEndMs: number
    } | null>(null)

    // The global window is tracked by value, not by the identity of the object
    // carrying it: the parent may rebuild an unchanged window as a fresh
    // object on any render, and that is not a change to the span.
    const boundsStartMs = bounds.start.getTime()
    const boundsEndMs = bounds.end.getTime()
    const pendingHeld =
        pending !== null &&
        pending.fromStartMs === boundsStartMs &&
        pending.fromEndMs === boundsEndMs
    const effectiveStartMs = pendingHeld
        ? pending.window.start.getTime()
        : boundsStartMs
    const effectiveEndMs = pendingHeld
        ? pending.window.end.getTime()
        : boundsEndMs
    const effectiveBounds = useMemo<ViewWindow>(
        () => ({ start: new Date(effectiveStartMs), end: new Date(effectiveEndMs) }),
        [effectiveStartMs, effectiveEndMs]
    )

    useEffect(() => {
        if (pending && !pendingHeld) setPending(null)
    }, [pending, pendingHeld])

    // The span can move under the view — core commits a window, or a fit opens
    // one out — so the view is brought back into range as part of the render
    // that sees the move, never painted out of range in between. Reconciling
    // here rather than in an effect also keeps a development-mode effect
    // replay from queueing a clamp against the span of the render before a
    // fit, which would land after the fit and undo it. This settles in one
    // pass because clamping an already-clamped window returns it unchanged.
    const inRange = clampWindow(view, effectiveBounds, minMs)
    if (!sameWindow(view, inRange)) setViewState(inRange)

    // Read by callbacks and updaters that must not be rebuilt on every
    // scrubber frame or every echo of the window from core.
    const boundsRef = useRef(effectiveBounds)
    // The window core holds, without any pending request laid over it: what
    // a request is recorded against.
    const committedRef = useRef(bounds)
    const currentTimeRef = useRef(currentTime)
    const boundsChangeRef = useRef(onBoundsChange)
    useEffect(() => {
        boundsRef.current = effectiveBounds
    }, [effectiveBounds])
    useEffect(() => {
        committedRef.current = bounds
    }, [bounds])
    useEffect(() => {
        currentTimeRef.current = currentTime
    }, [currentTime])
    useEffect(() => {
        boundsChangeRef.current = onBoundsChange
    }, [onBoundsChange])

    // The view as the actions see it. Written by every commit as well as
    // synced from state, so two presses landing in one batch each act on the
    // other's result instead of both on the view as it stood before either,
    // and `commit` compares against it to skip a frame that changes nothing.
    const viewRef = useRef(view)
    useEffect(() => {
        viewRef.current = view
    }, [view])

    // Every action that moves the view ends here; the reconciliation above
    // is the one other writer, and the ref catches up with it in the effect
    // above. Not clamped: a fit's window can lie in a span the render has
    // yet to see, since the window change it asked for lands in the same
    // render as the window, and the reconciliation brings any window into
    // range as part of the render that sees it.
    //
    // A commit made with no transition in flight is where the view has come
    // to rest, which is when a contraction held back for it is released.
    const commit = useCallback((next: ViewWindow) => {
        if (!sameWindow(viewRef.current, next)) {
            viewRef.current = next
            setViewState(next)
        }
        if (!transitionRef.current?.target()) releaseRef.current()
    }, [])

    const transition = useWindowTransition(commit)
    const transitionRef = useRef<typeof transition | null>(null)
    transitionRef.current = transition

    // A gesture is the user's own hand on the view: it takes effect at once,
    // and a transition still running would only fight it.
    const setView = useCallback(
        (next: ViewWindow) => {
            transition.cancel()
            commit(clampWindow(next, boundsRef.current, minMs))
        },
        [transition, commit, minMs]
    )

    // A press landing mid-flight steps from the flight's destination, not
    // from wherever that frame happens to be, so a run of quick presses is a
    // run of whole steps; the flight restarts from the view as it stands, so
    // nothing on screen jumps. The anchor the step was placed about is also
    // what the flight pivots on, so the scrubber holds its pixel from the
    // first frame to the last rather than only at the ends.
    const zoomBy = useCallback(
        (factor: number) => {
            const origin = transition.target() ?? viewRef.current
            const anchor = anchorIn(origin, currentTimeRef.current)
            const next = zoomAround(
                origin,
                factor,
                anchor,
                boundsRef.current,
                minMs
            )
            transition.animateTo(viewRef.current, next, anchor)
        },
        [transition, minMs]
    )

    const zoomIn = useCallback(() => zoomBy(ZOOM_IN_FACTOR), [zoomBy])
    const zoomOut = useCallback(() => zoomBy(ZOOM_OUT_FACTOR), [zoomBy])

    const setSliderValue = useCallback(
        (v: number) => {
            transition.cancel()
            const held = viewRef.current
            commit(
                sliderToWindow(
                    v,
                    held,
                    anchorIn(held, currentTimeRef.current),
                    boundsRef.current,
                    minMs
                )
            )
        },
        [transition, commit, minMs]
    )

    /**
     * Asks for the global window to be set to `target`, unless it is the
     * window already held. The request is held as pending against the window
     * it was made from, so the view can be placed in it before core commits.
     */
    const requestBounds = useCallback((target: ViewWindow) => {
        if (sameWindow(boundsRef.current, target)) return
        const committed = committedRef.current
        setPending({
            window: target,
            fromStartMs: committed.start.getTime(),
            fromEndMs: committed.end.getTime(),
        })
        boundsChangeRef.current(target.start, target.end)
    }, [])

    /**
     * A window the layers call for that is narrower than the one held, kept
     * back until the view has moved inside it. Committed at once, it would
     * clamp the view into it in a single frame; held back, the view flies
     * within the wider window, and the window closes in behind it. Released
     * by the commit that brings the view to rest, a gesture included.
     */
    const contractionRef = useRef<ViewWindow | null>(null)
    const releaseRef = useRef(() => {})
    releaseRef.current = () => {
        const target = contractionRef.current
        if (!target) return
        contractionRef.current = null
        requestBounds(target)
    }

    /** Frames the extents given within `within`, in transition. */
    const frame = useCallback(
        (extents: ViewWindow[], within: ViewWindow) => {
            const fitted = fitWindow(extents, within, minMs, PAD_FRACTION)
            if (!fitted) return
            transition.animateTo(viewRef.current, fitted)
        },
        [transition, minMs]
    )

    /**
     * Frames the extents given on demand, opening the global window first
     * when they reach outside it, to the unpadded union and only on the side
     * they pass it. It never shrinks the window: a press frames what it is
     * pointed at, and the window is the visible layers' to set.
     */
    const applyFit = useCallback(
        (extents: ViewWindow[]) => {
            if (extents.length === 0) return

            const held = boundsRef.current
            let unionStart = Infinity
            let unionEnd = -Infinity
            for (const extent of extents) {
                unionStart = Math.min(unionStart, extent.start.getTime())
                unionEnd = Math.max(unionEnd, extent.end.getTime())
            }
            const target: ViewWindow = {
                start: new Date(Math.min(unionStart, held.start.getTime())),
                end: new Date(Math.max(unionEnd, held.end.getTime())),
            }

            requestBounds(target)
            frame(extents, target)
        },
        [requestBounds, frame]
    )

    const ownExtents = useMemo(
        () =>
            layers
                .map(ownExtent)
                .filter((extent): extent is ViewWindow => extent !== null),
        [layers]
    )

    const signature = useMemo(
        () => layersSignature(layers, granularity),
        [layers, granularity]
    )

    // The signature the global window was last set from, and the one the
    // view was last fitted to. Null in the second arms an immediate refit.
    const windowSignatureRef = useRef<string | null>(null)
    const fittedSignatureRef = useRef<string | null>(null)

    // Re-runs whenever the layer array is rebuilt, which the fetch does on
    // every window change; the signature checks are what make those no-ops.
    //
    // The global window follows the visible layers whether auto-fit is armed
    // or not: it expands to a layer that reaches past it and contracts once
    // the layer holding an edge is gone. Auto-fit decides only whether the
    // view is reframed. A layer set naming no bounds of its own leaves the
    // window where the last one put it. Navigating a layer past the window
    // opens it until the layer set next changes.
    //
    // A window that grows is opened at once, so the view can fly out into
    // it. A side that shrinks is closed only once the view has come to rest
    // inside it: the fit, or with auto-fit disarmed the view slid inside it,
    // flies first, and `contractionRef` holds the rest of the change. Under
    // reduced motion nothing flies, and the window is set in one request.
    useEffect(() => {
        let within = boundsRef.current
        let contracting = false
        if (windowSignatureRef.current !== signature) {
            windowSignatureRef.current = signature
            contractionRef.current = null
            const held = boundsRef.current
            const target = layersWindow(layers, held, minMs)
            if (target) {
                const opened: ViewWindow = prefersReducedMotion()
                    ? target
                    : {
                          start: target.start < held.start ? target.start : held.start,
                          end: target.end > held.end ? target.end : held.end,
                      }
                requestBounds(opened)
                if (!sameWindow(opened, target)) {
                    contractionRef.current = target
                    contracting = true
                }
                within = target
            }
        }

        if (autoFit && fittedSignatureRef.current !== signature) {
            fittedSignatureRef.current = signature
            frame(ownExtents, within)
        } else if (contracting) {
            const origin = transition.target() ?? viewRef.current
            const inside = clampWindow(origin, within, minMs)
            if (!sameWindow(origin, inside)) {
                transition.animateTo(viewRef.current, inside)
            }
        }

        if (contractionRef.current && !transition.target()) {
            releaseRef.current()
        }
    }, [
        autoFit,
        signature,
        layers,
        minMs,
        requestBounds,
        frame,
        ownExtents,
        transition,
    ])

    const fitToLayers = useCallback(() => {
        fittedSignatureRef.current = signature
        applyFit(ownExtents)
    }, [applyFit, ownExtents, signature])

    /**
     * Frames one layer, on demand. Unlike the automatic union this reads the
     * navigation extent as drawn, borrowed side and all: it is a single press
     * with nothing to re-trigger it, so it frames what the row shows.
     */
    const fitToLayer = useCallback(
        (layer: LayerTimeData) => {
            const nav = layer.navigation
            if (!nav) return
            applyFit([drawnExtent(nav)])
        },
        [applyFit]
    )

    // An instant waiting to be revealed, and a count bumped with each request
    // so the render that carries it runs the effect below even when nothing
    // else in the hook changed.
    const pendingRevealRef = useRef<Date | null>(null)
    const [revealRequest, setRevealRequest] = useState(0)

    const revealTime = useCallback((at: Date) => {
        pendingRevealRef.current = at
        setRevealRequest((count) => count + 1)
    }, [])

    // Applied once the request's render commits rather than when it is made.
    // A layer control, or a commit from outside the plugin, moves the global
    // window in the same batch as it asks for the reveal, so at the call the
    // hook holds only the window from before; clamped against that, a
    // target past the old edge would be slid straight back out of view. The
    // render that carries the request also carries the moved window, and the
    // effect clamps against that render's span. The request is consumed from
    // the ref, so an effect re-run with nothing new to reveal does nothing.
    //
    // Measured from the destination of a transition in flight, as a zoom
    // press is, so a reveal landing mid-flight whose instant the flight is
    // already heading to show leaves the flight to finish. Declared after
    // the auto-fit effect, so a refit started in the same render is the
    // origin the reveal measures from and, when it has to pan, the flight
    // the reveal replaces.
    //
    // Auto-fit stays armed through a pan. The refit it arms keys on the
    // layers' own bounds, which a reveal does not touch, and the refetch a
    // window change causes leaves them as they were, so the view stays on the
    // revealed instant until the layer set itself changes.
    useEffect(() => {
        const at = pendingRevealRef.current
        if (!at) return
        pendingRevealRef.current = null

        const origin = transition.target() ?? viewRef.current
        const next = revealWindow(origin, at, effectiveBounds, minMs)
        if (next === origin || sameWindow(next, origin)) return

        transition.animateTo(viewRef.current, next)
    }, [revealRequest, effectiveBounds, transition, minMs])

    /**
     * Records standing intent, not the last action: a manual zoom holds the
     * view and leaves the toggle lit, and the next change to the signature
     * refits. Arming clears the fitted signature so the press itself refits,
     * even when nothing has changed since the last fit.
     */
    const toggleAutoFit = useCallback(() => {
        if (autoFit) {
            setAutoFit(false)
            return
        }
        fittedSignatureRef.current = null
        setAutoFit(true)
    }, [autoFit])

    const sliderValue = useMemo(
        () => windowToSlider(view, effectiveBounds, minMs),
        [view, effectiveBounds, minMs]
    )

    const canZoom = effectiveEndMs - effectiveStartMs > minMs

    return {
        view,
        autoFit,
        sliderValue,
        canZoom,
        canFit: ownExtents.length > 0,
        zoomIn,
        zoomOut,
        setSliderValue,
        setView,
        toggleAutoFit,
        fitToLayers,
        fitToLayer,
        revealTime,
    }
}
