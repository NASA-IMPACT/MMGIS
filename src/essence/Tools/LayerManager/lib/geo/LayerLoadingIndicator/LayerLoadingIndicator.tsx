import React from 'react'

export type LayerLoadingIndicatorProps = {
    layerTitle: string
}

/**
 * A spinner beside a layer's name while the map is still fetching the layer.
 * It reports progress rather than offering an action, so it takes no focus.
 */
export function LayerLoadingIndicator({ layerTitle }: LayerLoadingIndicatorProps) {
    return (
        <span className="blocks-layer-legend__loading" role="status" title="Loading">
            <span className="blocks-layer-legend__loading-ring" aria-hidden="true" />
            <span className="blocks-layer-legend__loading-text">
                {layerTitle} is loading
            </span>
        </span>
    )
}
