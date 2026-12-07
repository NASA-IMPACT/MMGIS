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
 * A tile can start loading again before it lands, as when an in-place
 * refresh swaps it twice, so each tile counts its own starts.
 *
 * @param {L.GridLayer} layer - A tile or vector-grid layer.
 * @param {L.Map} map - The map the layer is shown on.
 * @param {() => () => void} trackRequest - Starts a request, returns its end.
 */
export function trackLeafletLoading(layer, map, trackRequest) {
    // Tile element -> loads started and not yet ended.
    const unfinished = new Map()
    let done = null
    const settle = () => {
        for (const tile of unfinished.keys())
            if (!tile.isConnected) unfinished.delete(tile)
        if (unfinished.size > 0) return
        done?.()
        done = null
    }
    layer.on('tileloadstart', ({ tile }) => {
        unfinished.set(tile, (unfinished.get(tile) ?? 0) + 1)
        done ??= trackRequest()
    })
    layer.on('tileload tileerror', ({ tile }) => {
        const left = (unfinished.get(tile) ?? 1) - 1
        if (left > 0) unfinished.set(tile, left)
        else unfinished.delete(tile)
        settle()
    })
    layer.on('tileunload', ({ tile }) => {
        unfinished.delete(tile)
        settle()
    })
    layer.on('add', () => map.on('moveend', settle))
    layer.on('remove', () => {
        map.off('moveend', settle)
        settle()
    })
}
