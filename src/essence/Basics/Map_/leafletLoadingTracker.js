/**
 * Reports each of a Leaflet grid layer's tiles as a request, from the tile
 * starting to its loading ('ok'), failing ('error') or being dropped (no
 * outcome).
 *
 * Leaflet drops the unfinished tiles of a zoom level it has left without an
 * event. A dropped tile has left the document, which is checked each time the
 * map comes to rest and when the layer leaves it.
 *
 * Leaflet gives a failed image no status, so a tile the service holds nothing
 * for counts as failed. A layer whose tile events do not tell loaded from
 * failed passes `reportsOutcome` false and reports none.
 *
 * @param {L.GridLayer} layer - A tile or vector-grid layer.
 * @param {L.Map} map - The map the layer is shown on.
 * @param {() => (outcome?: string) => void} trackRequest - Starts a request,
 *   returns its end.
 * @param {boolean} [reportsOutcome]
 */
export function trackLeafletLoading(
    layer,
    map,
    trackRequest,
    reportsOutcome = true
) {
    // Tile element -> the end of its request.
    const open = new Map()
    const end = (tile, outcome) => {
        const done = open.get(tile)
        if (!done) return
        open.delete(tile)
        if (reportsOutcome && outcome) done(outcome)
        else done()
    }
    const endDropped = () => {
        for (const tile of open.keys()) if (!tile.isConnected) end(tile)
    }
    layer.on('tileloadstart', ({ tile }) => {
        end(tile)
        open.set(tile, trackRequest())
    })
    layer.on('tileload', ({ tile }) => end(tile, 'ok'))
    layer.on('tileerror', ({ tile }) => end(tile, 'error'))
    layer.on('tileunload', ({ tile }) => end(tile))
    layer.on('tileload tileerror tileunload', endDropped)
    layer.on('add', () => map.on('moveend', endDropped))
    layer.on('remove', () => {
        map.off('moveend', endDropped)
        endDropped()
    })
}
