import React from 'react'

export type LayerLoadingIndicatorProps = {
    layerTitle: string
}

/**
 * A spinner beside a layer's name while the map is still fetching the layer.
 * It reports progress rather than offering an action, so it takes no focus.
 * Its styles hold it invisible for a moment after it mounts, so a request
 * that settles quickly never shows it.
 */
export function LayerLoadingIndicator({ layerTitle }: LayerLoadingIndicatorProps) {
    return (
        <span
            className="blocks-layer-legend__loading"
            role="status"
            aria-label={`${layerTitle} is loading`}
            title="Loading"
        />
    )
}
