/**
 * Reports a Leaflet grid layer's tiles as one request in flight, from the
 * first tile it starts until none is left unfinished.
 *
 * Tiles are followed one by one rather than through 'loading' and 'load'.
 * Leaflet drops the unfinished tiles of a zoom level it has left without
 * firing any event for them, so its 'load' can wait forever on tiles that
 * will never land. A dropped tile has left the document, which is checked
 * each time the map comes to rest and when the layer leaves it.
 *
 * An in-place refresh swaps a loaded tile's image, with its events marked
 * as a swap. A tile can have several swaps under way, as when a time step
 * follows another before it lands, so swaps are counted per tile and apart
 * from Leaflet's own events, which a swap's image landing fires as well.
 *
 * @param {L.GridLayer} layer - A tile or vector-grid layer.
 * @param {L.Map} map - The map the layer is shown on.
 * @param {() => () => void} trackRequest - Starts a request, returns its end.
 */
export function trackLeafletLoading(layer, map, trackRequest) {
    // Tiles Leaflet is loading.
    const loading = new Set()
    // Tile element -> swaps started and not yet ended.
    const swaps = new Map()
    let done = null
    const settle = () => {
        for (const tile of loading) if (!tile.isConnected) loading.delete(tile)
        for (const tile of swaps.keys())
            if (!tile.isConnected) swaps.delete(tile)
        if (loading.size > 0 || swaps.size > 0) return
        done?.()
        done = null
    }
    layer.on('tileloadstart', ({ tile, swap }) => {
        if (swap) swaps.set(tile, (swaps.get(tile) ?? 0) + 1)
        else loading.add(tile)
        done ??= trackRequest()
    })
    layer.on('tileload tileerror', ({ tile, swap }) => {
        if (!swap) loading.delete(tile)
        else if (swaps.get(tile) > 1) swaps.set(tile, swaps.get(tile) - 1)
        else swaps.delete(tile)
        settle()
    })
    layer.on('tileunload', ({ tile }) => {
        loading.delete(tile)
        swaps.delete(tile)
        settle()
    })
    layer.on('add', () => map.on('moveend', settle))
    layer.on('remove', () => {
        map.off('moveend', settle)
        settle()
    })
}
