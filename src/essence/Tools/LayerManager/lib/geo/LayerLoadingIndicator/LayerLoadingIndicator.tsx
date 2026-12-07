import React from 'react'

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
