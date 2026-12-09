import React from 'react'
import { createPortal } from 'react-dom'

/** The pointer's place over the chart, and the bar under it if any. */
export interface HoverPoint {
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
 * The time under the pointer, and the name and bounds of the bar it is over.
 * It sits above the pointer, flipping to its left near the window's right
 * edge, and takes no pointer events, so it never blocks a click, a drag or a
 * pan. Portalled to the body, so the chart's scrolling pane never clips it.
 * Screen readers get the bars' own labels and the scrubber's value instead.
 */
export const HoverReadout: React.FC<{ point: HoverPoint; time: string }> = ({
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
