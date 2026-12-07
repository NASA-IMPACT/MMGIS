import React, { useEffect, useState } from 'react'

/** How long a layer loads before its row says so. */
export const LOADING_REVEAL_MS = 300

/**
 * Whether a row shows its layer as loading: only once the load has lasted
 * LOADING_REVEAL_MS, so requests that settle quickly change nothing. It
 * stops showing the moment the load ends.
 */
export const useRevealedLoading = (loading: boolean): boolean => {
    const [revealed, setRevealed] = useState(false)
    useEffect(() => {
        if (!loading) {
            setRevealed(false)
            return
        }
        const timer = setTimeout(() => setRevealed(true), LOADING_REVEAL_MS)
        return () => clearTimeout(timer)
    }, [loading])
    return loading && revealed
}

/**
 * The spinner in a layer row's status slot while the map is still fetching
 * the layer. It reports progress rather than offering an action, so it takes
 * no focus, and the row announces the load in words.
 */
export function LayerLoadingIndicator() {
    return (
        <span
            className="blocks-layer-legend__loading-ring"
            aria-hidden="true"
            title="Loading"
        />
    )
}
