/**
 * Reports a Leaflet grid layer's tile batches as requests in flight: one
 * `trackRequest` bracket from 'loading' until 'load', closed early when the
 * layer leaves the map.
 *
 * Leaflet keeps a removed layer's unfinished batch flagged as loading, so it
 * fires no 'loading' when the layer returns; 'add' opens the bracket then.
 *
 * @param {L.GridLayer} layer - A tile or vector-grid layer.
 * @param {() => () => void} trackRequest - Starts a bracket, returns its end.
 */
export function trackLeafletLoading(layer, trackRequest) {
    let done = null
    const start = () => {
        done ??= trackRequest()
    }
    const finish = () => {
        done?.()
        done = null
    }
    layer.on('loading', start)
    layer.on('load', finish)
    layer.on('remove', finish)
    layer.on('add', () => {
        if (layer.isLoading()) start()
    })
}
