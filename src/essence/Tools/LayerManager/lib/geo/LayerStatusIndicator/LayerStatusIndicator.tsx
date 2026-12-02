import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import moment from 'moment'
import { FloatingPopover } from '../../FloatingPopover'
import type { LayerLoadSummary } from '../../types'
import { describeLoadSummary, describeNoData } from './describeLoadSummary'

/**
 * Where a switched-on layer stands on the map. 'no-data' is a layer with
 * none for the selected time; 'no-data-in-view' one that loaded and has
 * none where the map is looking.
 */
export type LayerStatus = 'loading' | 'error' | 'no-data' | 'no-data-in-view' | 'ok'

/** The look a status takes: both kinds of missing data share one. */
export const statusLook = (status: LayerStatus): string =>
    status === 'no-data-in-view' ? 'no-data' : status

/** The message for a time given as ISO 8601, named in UTC like the timeline. */
export const noDataMessage = (selectedTime?: string | null): string => {
    const time = selectedTime ? moment.utc(selectedTime) : null
    return time?.isValid()
        ? `Data not available for ${time.format('MMM D, YYYY HH:mm [UTC]')}`
        : 'Data not available for the selected time'
}

/** Said of a failure the host gives no summary of. */
export const LOAD_FAILED_MESSAGE =
    "This layer couldn't be loaded. The data service may be unavailable — try again later."

export const LOADING_MESSAGE = 'This layer is still loading.'

export const LOADED_MESSAGE = 'This layer has loaded.'

export const NO_DATA_RELOAD_REASON =
    "Reload isn't available because there's no data for the selected time."

export const RELOAD_REFUSED_MESSAGE = "This layer can't be reloaded."

/** How long a layer loads before its row says so. */
export const LOADING_REVEAL_MS = 300

/** What a row's status slot can hold: a status, or the mark of a layer that is off. */
export type SlotStatus = LayerStatus | 'off'

/**
 * What a row's slot shows for what its layer has. Loading is held back for a
 * moment, with whatever was showing left in place, so requests that settle
 * quickly change nothing and a layer switched on keeps its off mark until
 * the spinner; everything else shows at once.
 */
export const useRevealedStatus = (status: SlotStatus | null): SlotStatus | null => {
    // What shows while the layer loads: what it last settled on, then
    // 'loading' once the moment has passed.
    const [whileLoading, setWhileLoading] = useState<SlotStatus | null>(
        status === 'loading' ? null : status,
    )
    useEffect(() => {
        if (status !== 'loading') {
            setWhileLoading(status)
            return
        }
        const timer = setTimeout(() => setWhileLoading('loading'), LOADING_REVEAL_MS)
        return () => clearTimeout(timer)
    }, [status])
    return status === 'loading' ? whileLoading : status
}

export type LayerStatusIndicatorProps = {
    layerTitle: string
    status: LayerStatus
    /** The timeline's current time as ISO 8601. */
    selectedTime?: string | null
    /** How the layer's requests fared, which the popover puts into words. */
    summary?: LayerLoadSummary | null
    /**
     * Fetch the layer's data again, answering false where that cannot be
     * done; without it the reload button is inert.
     */
    onReload?: () => void | Promise<boolean | void>
    /** Told as the popover opens and closes. */
    onOpenChange?: (isOpen: boolean) => void
}

/**
 * An icon in a layer row saying where the layer stands, with the explanation
 * and a reload button in a popover. Each state has its own shape as well as
 * its own color. Focus moves to the reload button on open, since the popover
 * is portaled out of the tab order; an inert reload button stays focusable
 * for that, and says why it is inert. The row announces loading itself.
 */
export function LayerStatusIndicator({
    layerTitle,
    status,
    selectedTime,
    summary,
    onReload,
    onOpenChange,
}: LayerStatusIndicatorProps) {
    const [isOpen, setIsOpen] = useState(false)
    // Whether the host answered the last reload asked for here with a no.
    const [wasRefused, setWasRefused] = useState(false)
    // Counts the popover's openings and closings, so an answer to a reload
    // asked for in an earlier one is passed over.
    const session = useRef(0)
    const setOpen = useCallback(
        (open: boolean) => {
            session.current += 1
            setIsOpen(open)
            setWasRefused(false)
            onOpenChange?.(open)
        },
        [onOpenChange],
    )
    const close = useCallback(() => setOpen(false), [setOpen])
    const btnRef = useRef<HTMLButtonElement | null>(null)
    const popoverId = useId()
    const reasonId = useId()
    // Reloading cannot produce data the layer does not have.
    const reloadReason = status === 'no-data' ? NO_DATA_RELOAD_REASON : null
    const canReload = !!onReload && !reloadReason
    const reload = () => {
        const asked = session.current
        const answer = (refused: boolean) => {
            if (asked === session.current) setWasRefused(refused)
        }
        answer(false)
        Promise.resolve(onReload?.()).then(
            (started) => answer(started === false),
            () => answer(true),
        )
    }

    const noData = noDataMessage(selectedTime)
    const { state, message, title } = {
        loading: { state: 'loading', message: LOADING_MESSAGE, title: 'Loading' },
        error: {
            state: 'failed to load',
            message: describeLoadSummary(summary) ?? LOAD_FAILED_MESSAGE,
            title: 'Failed to load',
        },
        'no-data': { state: noData, message: noData, title: 'No data' },
        // Reload stays on offer: the service may have answered wrongly.
        'no-data-in-view': {
            state: 'no data in this view',
            message: describeNoData(summary),
            title: 'No data in this view',
        },
        ok: {
            state: 'loaded',
            message: describeLoadSummary(summary) ?? LOADED_MESSAGE,
            title: 'Loaded',
        },
    }[status]
    const name = `${layerTitle}: ${state}`

    return (
        <>
            <button
                ref={btnRef}
                type="button"
                className={`blocks-layer-legend__status-btn blocks-layer-legend__status-btn--${statusLook(status)}`}
                onClick={() => setOpen(!isOpen)}
                aria-label={name}
                aria-haspopup="dialog"
                aria-expanded={isOpen}
                aria-controls={isOpen ? popoverId : undefined}
                title={title}
            >
                {status === 'loading' ? (
                    <span
                        className="blocks-layer-legend__loading-ring"
                        aria-hidden="true"
                    />
                ) : (
                    <span
                        className={`blocks-layer-legend__icon blocks-layer-legend__icon--${statusLook(status)}`}
                        aria-hidden="true"
                    />
                )}
            </button>
            <FloatingPopover
                id={popoverId}
                anchorRef={btnRef}
                isOpen={isOpen}
                onClose={close}
                placement="bottom"
                offset={6}
                className="blocks-layer-legend__status-popover"
                label={name}
                autoFocus
            >
                <div className="blocks-layer-legend__status-head">
                    <div className="blocks-layer-legend__status-message">
                        {message}
                    </div>
                    <button
                        type="button"
                        className={[
                            'blocks-layer-legend__action-btn',
                            'blocks-layer-legend__status-reload',
                            canReload
                                ? ''
                                : 'blocks-layer-legend__action-btn--disabled',
                        ]
                            .filter(Boolean)
                            .join(' ')}
                        onClick={canReload ? reload : undefined}
                        aria-label="Reload layer"
                        title="Reload layer"
                        aria-disabled={!canReload || undefined}
                        aria-describedby={reloadReason ? reasonId : undefined}
                    >
                        <span
                            className="blocks-layer-legend__icon blocks-layer-legend__icon--reload"
                            aria-hidden="true"
                        />
                    </button>
                </div>
                {reloadReason && (
                    <div
                        id={reasonId}
                        className="blocks-layer-legend__status-reason"
                    >
                        {reloadReason}
                    </div>
                )}
                {/* A live region that is there before it has anything to say. */}
                <div
                    className="blocks-layer-legend__status-reason blocks-layer-legend__status-refusal"
                    role="status"
                >
                    {wasRefused ? RELOAD_REFUSED_MESSAGE : ''}
                </div>
            </FloatingPopover>
        </>
    )
}
