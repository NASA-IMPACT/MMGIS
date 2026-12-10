import React, { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ScaleTime } from 'd3-scale'
import { formatInstant } from '../../utils/timeUtils'

export interface HoverReadoutProps {
    /** The chart, whose pointer moves the readout follows. */
    svgRef: React.RefObject<SVGSVGElement>
    /** The time at `x` pixels across the chart, as a click would select it. */
    timeAtX: (x: number) => Date
    xScale: ScaleTime<number, number>
    /** Where the guide line starts and ends down the chart. */
    top: number
    bottom: number
    /** Hides the readout and line, as while the scrubber is dragged. */
    hidden: boolean
}

/** The pointer's place over the chart, and the bar under it if any. */
interface HoverPoint {
    /** Pixels across the chart, for the time under the pointer. */
    x: number
    clientX: number
    clientY: number
    layer?: string
    bounds?: string
}

/** Gap between the pointer and the readout, in pixels. */
const READOUT_OFFSET = 12
/** The readout's widest, in pixels, matching its max-width in the stylesheet. */
const READOUT_MAX_WIDTH = 240

/**
 * The time under the pointer, with a line through the rows where a click
 * would land, and the name and bounds of the bar it is over. It holds the
 * pointer's place itself, so a move re-renders only this and not the chart.
 *
 * The time is read at render, so the readout and line follow the view as it
 * zooms under a still pointer. A touch has no hover, and over the scrubber
 * the header already gives its time, so neither shows one.
 */
export const HoverReadout: React.FC<HoverReadoutProps> = ({
    svgRef,
    timeAtX,
    xScale,
    top,
    bottom,
    hidden,
}) => {
    const [point, setPoint] = useState<HoverPoint | null>(null)

    useEffect(() => {
        const svg = svgRef.current
        if (!svg) return

        const handleMove = (event: PointerEvent) => {
            const target = event.target as Element
            if (
                event.pointerType === 'touch' ||
                target.closest?.('.timeline-scrubber-handle')
            ) {
                setPoint(null)
                return
            }
            const bar = target.closest?.('.layer-time-range')
            setPoint({
                x: event.clientX - svg.getBoundingClientRect().left,
                clientX: event.clientX,
                clientY: event.clientY,
                layer: bar?.getAttribute('data-layer') ?? undefined,
                bounds: bar?.getAttribute('data-bounds') ?? undefined,
            })
        }
        const handleLeave = () => setPoint(null)

        svg.addEventListener('pointermove', handleMove)
        svg.addEventListener('pointerleave', handleLeave)
        return () => {
            svg.removeEventListener('pointermove', handleMove)
            svg.removeEventListener('pointerleave', handleLeave)
        }
    }, [svgRef])

    if (!point || hidden) return null

    const time = timeAtX(point.x)
    const lineX = xScale(time)

    return (
        <>
            <line
                x1={lineX}
                y1={top}
                x2={lineX}
                y2={bottom}
                className="timeline-hover-line"
                aria-hidden="true"
            />
            <ReadoutPanel point={point} time={formatInstant(time)} />
        </>
    )
}

/**
 * The readout itself. It sits above the pointer, flipping to its left near
 * the window's right edge, and takes no pointer events, so it never blocks a
 * click, a drag or a pan. Portalled to the body, so the chart's scrolling
 * pane never clips it. Screen readers get the bars' own labels and the
 * scrubber's value instead.
 */
const ReadoutPanel: React.FC<{ point: HoverPoint; time: string }> = ({
    point,
    time,
}) => {
    const flip =
        point.clientX + READOUT_OFFSET + READOUT_MAX_WIDTH > window.innerWidth
    return createPortal(
        <div
            className="timeline-hover-readout"
            aria-hidden="true"
            style={{
                left: point.clientX + (flip ? -READOUT_OFFSET : READOUT_OFFSET),
                top: point.clientY - READOUT_OFFSET,
                transform: `translate(${flip ? '-100%' : '0'}, -100%)`,
            }}
        >
            {point.layer && (
                <div className="timeline-hover-readout-layer">{point.layer}</div>
            )}
            {point.bounds && (
                <div className="timeline-hover-readout-bounds">{point.bounds}</div>
            )}
            <div className="timeline-hover-readout-time">{time}</div>
        </div>,
        document.body
    )
}
