import React, { useRef, useEffect, useState, useCallback, useMemo } from 'react'
import { scaleTime } from 'd3-scale'
import { axisBottom } from 'd3-axis'
import { select } from 'd3-selection'
import { zoom, ZoomBehavior } from 'd3-zoom'
import type { TimeMode, LayerTimeData } from '../../types'
import {
    generateTimeTicks,
    formatDateByMode,
    clampDate,
    stepTime,
    tickModeForSpan,
    contextTicks,
    formatContext,
    formatInstant,
} from '../../utils/timeUtils'
import {
    minViewDuration,
    sameWindow,
    transformToWindow,
    windowToTransform,
    type ViewWindow,
} from '../../utils/zoomWindow'
import { LayerTimeline } from '../LayerTimeline/LayerTimeline'
import { HoverReadout, type HoverPoint } from '../HoverReadout/HoverReadout'
import { LayerSidebarItem } from '../LayerSidebarItem/LayerSidebarItem'
import { LayerGroupSidebarItem } from '../LayerGroupSidebarItem/LayerGroupSidebarItem'
import type { LayerNavigation } from '../../utils/layerNavigation'
import { buildTimelineRows, type LayerGroupNode } from '../../utils/layerGroups'

/** Room a top-axis label takes, in pixels, the widest being "Mar 30, 2020". */
const CONTEXT_LABEL_WIDTH = 96

/** Rendered size of the scrubber's diamond head, in pixels. */
const MARKER_SIZE = 18

/**
 * The margin the chart keeps at each side, in pixels, past the track the
 * visible window spans. A view held at the global window's edge puts the
 * scrubber there, and the margin gives its head and shadow room to draw in
 * full. It shows time beyond the view without widening what the scrubber can
 * reach: every time set from the chart is still clamped to the global window.
 */
export const EDGE_MARGIN = MARKER_SIZE

// Defaults for a view without fold state, held at module level so the row
// list is not rebuilt on every render.
const NO_FOLDS: ReadonlySet<string> = new Set()
const ignoreToggle = () => {}

export interface TimelineViewProps {
    startTime: Date
    endTime: Date
    currentTime: Date
    timeMode: TimeMode
    layers: LayerTimeData[]
    /**
     * How the layers are grouped. Each group gets a row that folds its layers
     * away; a layer it does not mention sits at the top level. Absent, the
     * layers are listed flat, in the order given.
     */
    groups?: LayerGroupNode[] | null
    /** Ids of the groups folded away. None when absent. */
    collapsedGroups?: ReadonlySet<string>
    /**
     * Folds a group away, or brings a folded one back. Absent, the group
     * rows do nothing when pressed.
     */
    onToggleGroup?: (id: string) => void
    /** Committed time change — fires once the scrubber is released. */
    onCurrentTimeChange: (time: Date) => void
    /** Live time while the scrubber is being dragged, for display only. */
    onCurrentTimePreview?: (time: Date) => void
    /**
     * Committed time change from the keyboard on the focused scrubber head,
     * which can step the head off screen, unlike a drag or a click. Falls
     * back to `onCurrentTimeChange` when not given.
     */
    onCurrentTimeStep?: (time: Date) => void
    /**
     * The instant a layer row's navigation controls lead to, with the model it
     * came from. Separate from `onCurrentTimeChange`, which clamps to the
     * timeline's window: a layer's data may sit outside the window shown.
     */
    onLayerNavigate: (target: Date, navigation: LayerNavigation) => void
    /** The visible window. The d3 transform is derived from it, never held. */
    view: ViewWindow
    /** A window a wheel or drag gesture arrived at. */
    onViewChange: (win: ViewWindow) => void
    /** The dashboard's display granularity, which sets how far in zoom may go. */
    configuredGranularity: TimeMode
    /** Frames one layer's own span, from the row's magnifier. */
    onFitLayer: (layer: LayerTimeData) => void
}

export const TimelineView: React.FC<TimelineViewProps> = ({
    startTime,
    endTime,
    currentTime,
    timeMode,
    layers,
    groups,
    collapsedGroups = NO_FOLDS,
    onToggleGroup = ignoreToggle,
    onCurrentTimeChange,
    onCurrentTimePreview,
    onCurrentTimeStep,
    onLayerNavigate,
    view,
    onViewChange,
    configuredGranularity,
    onFitLayer,
}) => {
    const containerRef = useRef<HTMLDivElement>(null)
    const sidebarScrollRef = useRef<HTMLDivElement>(null)
    const svgRef = useRef<SVGSVGElement>(null)
    const axisRef = useRef<SVGGElement>(null)
    const topAxisRef = useRef<SVGGElement>(null)
    const [isDragging, setIsDragging] = useState(false)
    // Where the scrubber sits mid-drag. The committed time only changes on mouse up.
    const [dragTime, setDragTime] = useState<Date | null>(null)
    // True once a drag has actually moved, so the trailing click doesn't re-seek.
    const didDragRef = useRef(false)
    // Where the pointer rests over the chart, for the hover readout.
    const [hover, setHover] = useState<HoverPoint | null>(null)
    const [dimensions, setDimensions] = useState({ width: 800, height: 200 })

    const layerBarHeight = 22 // Row pitch, shared by the sidebar item and the SVG row
    const barHeight = 24 // Height of the top and bottom date bars
    const footerPad = 6 // Space below the bottom date bar's labels
    const markerSize = MARKER_SIZE
    // A strip between the date bar and the first layer row that the
    // scrubber's head sits in, so the head never covers a row's bars at the
    // current time. The sidebar opens with a spacer of the same height to
    // keep each name level with its row.
    const headGutter = markerSize

    const rows = useMemo(
        () => buildTimelineRows(groups, layers, collapsedGroups),
        [groups, layers, collapsedGroups]
    )

    // Calculate total height needed for layers
    const totalLayersHeight = rows.length * layerBarHeight
    // Where the layer rows end, and with them the chart
    const layersBottom = headGutter + totalLayersHeight

    // Calculate required SVG height. The bottom axis sits in its own bar
    // below the scrolling panes, so the chart holds only the gutter and rows.
    const requiredHeight = layersBottom

    // Update dimensions on resize
    useEffect(() => {
        if (!containerRef.current) return

        const resizeObserver = new ResizeObserver((entries) => {
            for (const entry of entries) {
                const { width } = entry.contentRect
                setDimensions({ width, height: requiredHeight })
            }
        })

        resizeObserver.observe(containerRef.current)
        return () => resizeObserver.disconnect()
    }, [requiredHeight])

    /** The global window, as the transform conversions take it. */
    const bounds = useMemo(
        () => ({ start: startTime, end: endTime }),
        [startTime, endTime]
    )

    // Held under a quarter of the chart, so a narrow chart keeps a track.
    const inset = Math.min(EDGE_MARGIN, dimensions.width / 4)

    // The visible window is the domain of the track between the margins, so
    // the axes and the layer bars read it directly. Memoized so the axis
    // effects below only fire when the window or the width actually change;
    // rebuilt every render they would tear down and redraw both axes on every
    // pointermove of a scrubber drag.
    const transformedXScale = useMemo(
        () =>
            scaleTime()
                .domain([view.start, view.end])
                .range([inset, dimensions.width - inset]),
        [view, dimensions.width, inset]
    )

    // What the whole chart shows, margins included, cut to the global window:
    // the axes mark time the scrubber can reach and none past it.
    const shownSpan = useMemo(() => {
        const left = transformedXScale.invert(0)
        const right = transformedXScale.invert(dimensions.width)
        return {
            start: left < startTime ? startTime : left,
            end: right > endTime ? endTime : right,
        }
    }, [transformedXScale, dimensions.width, startTime, endTime])

    // The bottom axis's unit follows the visible span, not the step mode, so
    // the axes relabel as the view zooms and hold still when the step
    // changes. Shared with the top axis, which names the periods it falls in.
    const maxTicks = Math.max(2, Math.floor(dimensions.width / 80))
    const tickMode = useMemo(
        () => tickModeForSpan(view.start, view.end, maxTicks),
        [view, maxTicks]
    )

    // Shared by the bottom axis and the grid lines the chart draws at the
    // same instants, across everything the chart shows.
    const bottomTicks = useMemo(
        () => generateTimeTicks(shownSpan.start, shownSpan.end, tickMode, maxTicks),
        [shownSpan, tickMode, maxTicks]
    )

    // Render bottom axis
    useEffect(() => {
        if (!axisRef.current) return

        const axis = axisBottom(transformedXScale)
            .tickValues(bottomTicks)
            .tickFormat((d) => formatDateByMode(d as Date, tickMode))
            .tickSize(0)
            .tickPadding(6)

        const axisGroup = select(axisRef.current)
        axisGroup.selectAll('*').remove() // Clear existing axis
        axisGroup.call(axis as any)

        // Labels only: the chart draws the grid lines through the rows.
        axisGroup.selectAll('.tick line').remove()

        // Sizing only — fill and family come from .timeline-axis .tick text
        axisGroup.selectAll('.tick text')
            .style('font-size', '11px')
    }, [transformedXScale, shownSpan, tickMode, maxTicks, totalLayersHeight])

    // Render top axis: the day, month or year each stretch of the bottom
    // axis falls in, so the two read together as a whole date. Each label
    // starts at its period's boundary, and one at the left edge names the
    // period the view opens in.
    useEffect(() => {
        if (!topAxisRef.current) return

        const { start: visibleStart, end: visibleEnd } = shownSpan
        const msPerPx =
            (view.end.getTime() - view.start.getTime()) /
            Math.max(1, dimensions.width - 2 * inset)
        const { mode, ticks } = contextTicks(
            visibleStart,
            visibleEnd,
            tickMode,
            CONTEXT_LABEL_WIDTH * msPerPx
        )
        const topAxis = axisBottom(transformedXScale)
            .tickValues(ticks)
            .tickFormat((d) => (mode ? formatContext(d as Date, mode) : ''))
            .tickSize(0)
            .tickPadding(6)

        const topAxisGroup = select(topAxisRef.current)
        topAxisGroup.selectAll('*').remove() // Clear existing axis
        topAxisGroup.call(topAxis as any)

        // Sizing only — fill and family come from .timeline-top-axis .tick text
        topAxisGroup.selectAll('.tick text')
            .attr('text-anchor', 'start')
            .attr('x', 4)
            .style('font-size', '11px')
            .style('font-weight', '600')
    }, [transformedXScale, shownSpan, view, tickMode, dimensions.width, inset])

    // The zoom behaviour is held so the push effect below can hand it a
    // transform, keeping d3's own internal state in step with the window.
    const zoomBehaviorRef = useRef<ZoomBehavior<SVGSVGElement, unknown> | null>(null)
    // The zoom handler is built once per behaviour but must always read the
    // window and the callback of the latest render, so both go through refs
    // rather than into the behaviour's dependencies: rebuilding the behaviour
    // on every parent render would tear its listeners down mid-gesture.
    const viewRef = useRef(view)
    const onViewChangeRef = useRef(onViewChange)
    useEffect(() => {
        viewRef.current = view
        onViewChangeRef.current = onViewChange
    }, [view, onViewChange])

    // Setup zoom behavior
    useEffect(() => {
        const node = svgRef.current
        // A chart measured at zero width — collapsed, or behind any layout
        // that reports no box — has no scale to convert a transform through.
        // Both conversions fall back to the global window at that width, and
        // a fallback reaching the handler below is committed as a real view
        // change, discarding the window the user had. The behaviour stays
        // detached until a width arrives.
        if (!node || dimensions.width <= 0) return

        // The cap is the ratio of the global window to the tightest span the
        // displayed granularity allows, so the tightest reachable view carries
        // the same tick density whatever the mission is configured for.
        const boundsSpan = bounds.end.getTime() - bounds.start.getTime()
        const maxScale = Math.max(
            1,
            boundsSpan / minViewDuration(configuredGranularity)
        )

        const zoomBehavior: ZoomBehavior<SVGSVGElement, unknown> = zoom<SVGSVGElement, unknown>()
            // The lower bound stays 1: zooming out past the global window
            // shows empty space either side and is not useful.
            .scaleExtent([1, maxScale])
            // The viewport is the track between the margins, which the
            // visible window spans. Given explicitly rather than left to d3
            // to read off the element: the SVG is sized from these same
            // numbers, and reading them back needs the SVG geometry API,
            // which jsdom does not implement.
            .extent([
                [inset, 0],
                [dimensions.width - inset, dimensions.height],
            ])
            .translateExtent([
                [inset, 0],
                [dimensions.width - inset, dimensions.height],
            ])
            // Grabbing the scrubber drags it instead of panning the view.
            .filter((event: any) => {
                if (event.target?.closest?.('.timeline-scrubber-handle')) return false
                return !event.ctrlKey && !event.button
            })
            .on('zoom', (event) => {
                const next = transformToWindow(
                    event.transform,
                    bounds,
                    dimensions.width,
                    inset
                )
                // Pushing a transform in re-fires this handler with the window
                // it was just given. Compared by value rather than flagged:
                // a flag has to be cleared, and a transition interrupted
                // partway — by a wheel event arriving mid-animation, which is
                // ordinary use — leaves it set. The comparison is exact to the
                // millisecond because the two conversions round-trip exactly.
                if (sameWindow(next, viewRef.current)) return
                onViewChangeRef.current(next)
            })

        zoomBehaviorRef.current = zoomBehavior
        const svg = select(node)
        svg.call(zoomBehavior as any)
        // A fresh behaviour starts from the window held, not from d3's
        // identity: the first gesture would otherwise jump from the global
        // window to wherever it lands.
        svg.call(
            zoomBehavior.transform as any,
            windowToTransform(viewRef.current, bounds, dimensions.width, inset)
        )

        return () => {
            // A gesture open across this teardown keeps dispatching through
            // this behaviour. Detaching stops it reading the window through
            // these bounds and this width.
            zoomBehavior.on('zoom', null)
            svg.on('.zoom', null)

            // d3 writes the node's transform before it notifies, so a
            // silenced gesture still walks it away from the window. Only an
            // open gesture needs releasing.
            //
            // Both names are d3-zoom internals, from 3.0.0's src/zoom.js: the
            // open gesture lives on the node as `__zooming` (lines 178, 197,
            // 212) and the drag's move listener on the window as
            // `mousemove.zoom` (line 274). The drag-across-a-rebuild specs
            // in TimelineView.spec.tsx exercise both.
            const gestured = node as unknown as { __zooming?: unknown }
            if (gestured.__zooming) {
                // The move listener does the walking. Its mouseup stays: that
                // re-enables text selection and ends the gesture.
                const nodeWindow = node.ownerDocument?.defaultView
                if (nodeWindow) select(nodeWindow).on('mousemove.zoom', null)

                // A gesture is claimed by name from the node, so the
                // replacement finds this one and dispatches through the
                // listeners just detached, leaving the chart inert.
                delete gestured.__zooming
            }

            zoomBehaviorRef.current = null
        }
    }, [bounds, dimensions, inset, configuredGranularity])

    // Push the window into d3 so wheel and drag gestures start from where the
    // view actually is, rather than from wherever the last gesture left it.
    useEffect(() => {
        const zoomBehavior = zoomBehaviorRef.current
        if (!svgRef.current || !zoomBehavior || dimensions.width <= 0) return

        select(svgRef.current).call(
            zoomBehavior.transform as any,
            windowToTransform(view, bounds, dimensions.width, inset)
        )
    }, [view, bounds, dimensions, inset])

    // Update scrubber position — it follows the pointer while dragging
    const scrubberTime = dragTime ?? currentTime
    const scrubberX = transformedXScale(scrubberTime)

    /**
     * The time at `x` pixels across the chart, held to the global window.
     * Clicking, dragging and the hover readout all read time through this, so
     * a click selects the time the readout showed.
     */
    const timeAtX = useCallback(
        (x: number) =>
            clampDate(transformedXScale.invert(x), startTime, endTime),
        [transformedXScale, startTime, endTime]
    )

    // Scrubber drag. Pointer capture covers mouse, touch and pen in one path
    // and keeps move/up on the handle even when the pointer leaves the SVG.
    const handleScrubberPointerDown = useCallback(
        (event: React.PointerEvent) => {
            event.preventDefault()
            event.stopPropagation()
            event.currentTarget.setPointerCapture?.(event.pointerId)
            didDragRef.current = false
            setDragTime(currentTime)
            setIsDragging(true)
        },
        [currentTime]
    )

    const handleScrubberPointerMove = useCallback(
        (event: React.PointerEvent) => {
            if (!isDragging || !svgRef.current) return

            const svgRect = svgRef.current.getBoundingClientRect()
            const time = timeAtX(event.clientX - svgRect.left)

            didDragRef.current = true
            setDragTime(time)
            onCurrentTimePreview?.(time)
        },
        [isDragging, timeAtX, onCurrentTimePreview]
    )

    // Commit the date the scrubber landed on, once the drag ends
    const handleScrubberPointerUp = useCallback(
        (event: React.PointerEvent) => {
            event.currentTarget.releasePointerCapture?.(event.pointerId)
            if (didDragRef.current && dragTime) onCurrentTimeChange(dragTime)
            didDragRef.current = false
            setDragTime(null)
            setIsDragging(false)
        },
        [dragTime, onCurrentTimeChange]
    )

    const scrubberPointerHandlers = {
        onPointerDown: handleScrubberPointerDown,
        onPointerMove: handleScrubberPointerMove,
        onPointerUp: handleScrubberPointerUp,
        onPointerCancel: handleScrubberPointerUp,
    }

    /** Arrow keys step by the current granularity; Home/End jump to the ends. */
    const handleScrubberKeyDown = useCallback(
        (event: React.KeyboardEvent) => {
            let next: Date | null = null

            switch (event.key) {
                case 'ArrowLeft':
                case 'ArrowDown':
                    next = stepTime(currentTime, timeMode, -1)
                    break
                case 'ArrowRight':
                case 'ArrowUp':
                    next = stepTime(currentTime, timeMode, 1)
                    break
                case 'Home':
                    next = startTime
                    break
                case 'End':
                    next = endTime
                    break
                default:
                    return
            }

            event.preventDefault()
            event.stopPropagation()
            const commit = onCurrentTimeStep ?? onCurrentTimeChange
            commit(clampDate(next, startTime, endTime))
        },
        [
            currentTime,
            timeMode,
            startTime,
            endTime,
            onCurrentTimeStep,
            onCurrentTimeChange,
        ]
    )

    // Handle click on timeline to jump to that time
    const handleTimelineClick = useCallback(
        (event: React.MouseEvent<SVGSVGElement>) => {
            if (isDragging) return
            // Clicks on the handle grab the scrubber; they never re-seek, and a
            // drag's trailing click retargets here through pointer capture.
            if ((event.target as Element)?.closest?.('.timeline-scrubber-handle')) {
                didDragRef.current = false
                return
            }
            if (didDragRef.current) {
                didDragRef.current = false
                return
            }

            const svgRect = event.currentTarget.getBoundingClientRect()
            onCurrentTimeChange(timeAtX(event.clientX - svgRect.left))
        },
        [isDragging, timeAtX, onCurrentTimeChange]
    )

    // The readout follows a mouse or pen. A touch has no hover, and over the
    // scrubber the header already gives its time.
    const handleChartPointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
        const target = event.target as Element
        if (
            event.pointerType === 'touch' ||
            target.closest?.('.timeline-scrubber-handle')
        ) {
            setHover(null)
            return
        }
        const bar = target.closest?.('.layer-time-range')
        setHover({
            x: event.clientX - event.currentTarget.getBoundingClientRect().left,
            clientX: event.clientX,
            clientY: event.clientY,
            layer: bar?.getAttribute('data-layer') ?? undefined,
            bounds: bar?.getAttribute('data-bounds') ?? undefined,
        })
    }
    const handleChartPointerLeave = () => setHover(null)

    // Read at render, so the readout and its line follow the view as it zooms
    // under a still pointer. Hidden while the scrubber is dragged.
    const hoverTime = hover && !isDragging ? timeAtX(hover.x) : null

    // The sidebar list and the chart scroll as two panes kept level with
    // each other. Setting a pane to the offset it already has fires no scroll
    // event, so each sync stops after one hop; the tolerance absorbs the
    // sub-pixel rounding a fractional offset gets on assignment.
    const syncScroll = (from: HTMLElement, to: HTMLElement | null) => {
        if (to && Math.abs(to.scrollTop - from.scrollTop) >= 1) {
            to.scrollTop = from.scrollTop
        }
    }
    const handleSidebarScroll = (event: React.UIEvent<HTMLDivElement>) =>
        syncScroll(event.currentTarget, containerRef.current)
    const handleChartScroll = (event: React.UIEvent<HTMLDivElement>) =>
        syncScroll(event.currentTarget, sidebarScrollRef.current)

    return (
        <>
            <div className="timeline-view-container">
                {/* Header row, outside the scrolling body so it stays put */}
                <div className="timeline-view-header" style={{ height: barHeight }}>
                    <div className="timeline-sidebar-header" style={{ height: barHeight }}></div>
                    <div className="timeline-top-bar" style={{ height: barHeight }}>
                        <svg width={dimensions.width} height={barHeight} style={{ display: 'block' }}>
                            <g ref={topAxisRef} transform={`translate(0, 4)`} className="timeline-top-axis" />
                        </svg>
                    </div>
                </div>

                <div className="timeline-view-body">
                    {/* Layers Sidebar. Its list carries the visible scrollbar,
                        beside the names; the chart scrolls with it, bar hidden. */}
                    <div className="timeline-sidebar">
                        <div
                            ref={sidebarScrollRef}
                            className="timeline-sidebar-layers"
                            onScroll={handleSidebarScroll}
                        >
                            <div
                                className="timeline-sidebar-gutter"
                                style={{ height: headGutter, flexShrink: 0 }}
                                aria-hidden="true"
                            />
                            {rows.map((row) =>
                                row.kind === 'group' ? (
                                    <LayerGroupSidebarItem
                                        key={`group:${row.id}`}
                                        id={row.id}
                                        displayName={row.displayName}
                                        depth={row.depth}
                                        collapsed={row.collapsed}
                                        height={layerBarHeight}
                                        onToggle={onToggleGroup}
                                    />
                                ) : (
                                    <LayerSidebarItem
                                        key={row.layer.name}
                                        layer={row.layer}
                                        height={layerBarHeight}
                                        depth={row.depth}
                                        currentTime={currentTime}
                                        timeMode={timeMode}
                                        onNavigate={onLayerNavigate}
                                        onFit={onFitLayer}
                                    />
                                )
                            )}
                        </div>
                    </div>

                    {/* Timeline SVG Area */}
                    <div
                        ref={containerRef}
                        className="timeline-svg-container"
                        onScroll={handleChartScroll}
                    >
                        <svg
                            ref={svgRef}
                            width={dimensions.width}
                            height={dimensions.height}
                            onClick={handleTimelineClick}
                            onPointerMove={handleChartPointerMove}
                            onPointerLeave={handleChartPointerLeave}
                            style={{ cursor: isDragging ? 'grabbing' : undefined, display: 'block', flexShrink: 0, minHeight: dimensions.height }}
                        >
                            <defs>
                                {/* Region widened past the default 120% so the blur
                                    isn't clipped at the marker's edges. */}
                                <filter
                                    id="timeline-scrubber-shadow"
                                    x="-100%"
                                    y="-100%"
                                    width="300%"
                                    height="300%"
                                >
                                    <feDropShadow
                                        dx="0"
                                        dy="0"
                                        stdDeviation="5"
                                        floodOpacity="0.2"
                                    />
                                </filter>
                            </defs>

                            {/* Layer timelines (rendered first so grid/scrubber goes on
                                top). An open group's row is left empty: its layers
                                draw their own bars beneath it. */}
                            <g className="layer-timelines">
                                {rows.map((row, index) => {
                                    const drawn =
                                        row.kind === 'layer'
                                            ? [row.layer]
                                            : row.collapsed
                                              ? row.coverage
                                              : []
                                    const y = headGutter + index * layerBarHeight
                                    return (
                                        <g
                                            key={
                                                row.kind === 'group'
                                                    ? `group:${row.id}`
                                                    : row.layer.name
                                            }
                                        >
                                            <rect
                                                x={0}
                                                y={y}
                                                width={dimensions.width}
                                                height={layerBarHeight}
                                                fill="transparent"
                                                className="layer-row-bg"
                                            />
                                            {drawn.map((layer, layerIndex) => (
                                                <LayerTimeline
                                                    key={layerIndex}
                                                    layer={layer}
                                                    xScale={transformedXScale}
                                                    bounds={bounds}
                                                    y={y}
                                                    height={layerBarHeight}
                                                />
                                            ))}
                                        </g>
                                    )
                                })}
                            </g>

                            {/* Grid lines at the bottom axis's ticks, through
                                the rows and stopping at the gutter */}
                            <g className="timeline-grid" aria-hidden="true">
                                {bottomTicks.map((tick) => {
                                    const x = transformedXScale(tick)
                                    return (
                                        <line
                                            key={tick.getTime()}
                                            x1={x}
                                            y1={headGutter}
                                            x2={x}
                                            y2={layersBottom}
                                        />
                                    )
                                })}
                            </g>

                            {/* Where a click would land, under the hover
                                readout. Drawn at the time the readout names, so
                                it holds at an end past the global window. */}
                            {hoverTime && (
                                <line
                                    x1={transformedXScale(hoverTime)}
                                    y1={headGutter}
                                    x2={transformedXScale(hoverTime)}
                                    y2={layersBottom}
                                    className="timeline-hover-line"
                                    aria-hidden="true"
                                />
                            )}

                            {/* Current time scrubber */}
                            <g className="timeline-scrubber">
                                {/* Scrubber line from the head down through all layers */}
                                <line
                                    x1={scrubberX}
                                    y1={headGutter / 2}
                                    x2={scrubberX}
                                    y2={layersBottom}
                                    strokeWidth="2"
                                    className="timeline-scrubber-line"
                                    style={{ pointerEvents: 'none' }}
                                />

                                {/* Scrubber diamond head, centred in the gutter above
                                    the layers. Drawn in the marker artwork's own 43x42
                                    space, then scaled to markerSize and centred on the
                                    scrubber. */}
                                <g
                                    transform={`translate(${scrubberX}, ${headGutter / 2}) scale(${markerSize / 22}) translate(-21.3609, -21)`}
                                    filter="url(#timeline-scrubber-shadow)"
                                    className="timeline-scrubber-handle"
                                    style={{ cursor: isDragging ? 'grabbing' : 'grab' }}
                                    tabIndex={0}
                                    role="slider"
                                    aria-label="Current time"
                                    aria-valuemin={startTime.getTime()}
                                    aria-valuemax={endTime.getTime()}
                                    aria-valuenow={scrubberTime.getTime()}
                                    aria-valuetext={formatInstant(scrubberTime)}
                                    onKeyDown={handleScrubberKeyDown}
                                    {...scrubberPointerHandlers}
                                >
                                    <path
                                        d="M21.3609 10L32.7219 21L21.3609 32L10 21L21.3609 10Z"
                                        className="timeline-scrubber-marker"
                                    />
                                    <path
                                        d="M31.2832 21L21.3604 30.6074L11.4375 21L21.3604 11.3916L31.2832 21Z"
                                        strokeWidth="2"
                                        fill="none"
                                        className="timeline-scrubber-marker-inline"
                                    />
                                </g>

                                {/* Invisible band widening the grab area along the
                                    line, from the head's centre down, so the stretch
                                    of line in the gutter below the head grabs too */}
                                <rect
                                    x={scrubberX - 5}
                                    y={headGutter / 2}
                                    width={10}
                                    height={Math.max(totalLayersHeight, 16) + headGutter / 2}
                                    fill="transparent"
                                    className="timeline-scrubber-handle"
                                    style={{ cursor: isDragging ? 'grabbing' : 'grab' }}
                                    aria-hidden="true"
                                    {...scrubberPointerHandlers}
                                />
                            </g>
                        </svg>
                    </div>
                </div>

                {/* Bottom date bar, outside the scrolling body like the header */}
                <div
                    className="timeline-view-footer"
                    style={{ height: barHeight + footerPad, paddingBottom: footerPad }}
                >
                    <div className="timeline-sidebar-footer" />
                    <div className="timeline-bottom-bar">
                        <svg width={dimensions.width} height={barHeight} style={{ display: 'block' }}>
                            {/* Offset and padding match the top axis, so both
                                bars set their labels at the same height */}
                            <g ref={axisRef} transform={`translate(0, 4)`} className="timeline-axis" />
                        </svg>
                    </div>
                </div>
            </div>

            {hover && hoverTime && (
                <HoverReadout point={hover} time={formatInstant(hoverTime)} />
            )}
        </>
    )
}
