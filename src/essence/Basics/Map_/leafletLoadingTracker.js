/**
 * Reports a Leaflet grid layer's tiles as one request in flight, from the
 * first tile it starts until none is left unfinished.
 *
 * Tiles are followed one by one rather than through 'loading' and 'load':
 * Leaflet drops the unfinished tiles of a zoom level it has left without an
 * event, and never fires 'load' when no other tile is outstanding. A dropped
 * tile has left the document, which is checked each time the map comes to
 * rest and when the layer leaves it.
 *
 * @param {L.GridLayer} layer - A tile or vector-grid layer.
 * @param {L.Map} map - The map the layer is shown on.
 * @param {() => () => void} trackRequest - Starts a request, returns its end.
 */
export function trackLeafletLoading(layer, map, trackRequest) {
    const unfinished = new Set()
    let done = null
    const settle = () => {
        for (const tile of unfinished)
            if (!tile.isConnected) unfinished.delete(tile)
        if (unfinished.size > 0) return
        done?.()
        done = null
    }
    layer.on('tileloadstart', ({ tile }) => {
        unfinished.add(tile)
        done ??= trackRequest()
    })
    layer.on('tileload tileerror tileunload', ({ tile }) => {
        unfinished.delete(tile)
        settle()
    })
    layer.on('add', () => map.on('moveend', settle))
    layer.on('remove', () => {
        map.off('moveend', settle)
        settle()
    })
}
