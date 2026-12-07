import { describe, test, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { WebMercatorViewport } from '@deck.gl/core'
import { _Tileset2D as Tileset2D } from '@deck.gl/geo-layers'
// The Leaflet build the app ships, whose tile handling is what the tracker
// has to follow.
import L from '../../src/external/Leaflet/leaflet1.5.1.js'
import { buildDeckLayer } from '../../src/essence/Basics/MapEngines/Adapters/DeckGLHelpers.ts'
import { trackLeafletLoading } from '../../src/essence/Basics/Map_/leafletLoadingTracker.js'

// Layers_ reaches Map_ transitively, and Map_ pulls in JSX viewers Vite will
// not parse from a .js file. Nothing under test touches Map_.
vi.mock('../../src/essence/Basics/Map_/Map_', () => ({ default: {} }))

const { default: L_ } = await import(
    '../../src/essence/Basics/Layers_/Layers_.js'
)

const ALPHA = 'Alpha_0123456789abcdef'
const BRAVO = 'Bravo_fedcba9876543210'
// How long L_ waits, with no request left, before calling a layer idle.
const GRACE = 100
// How long deck.gl waits after a view change before requesting its tiles,
// and so how long an aborted request is held in flight.
const DEBOUNCE = 300

let providers
let emitted
// Every request a test starts, settled afterwards: the counts are private to
// Layers_, so one left outstanding would carry into the next test.
let outstanding

const track = (name) => {
    const done = L_.trackLayerRequest(name)
    outstanding.push(done)
    return done
}
const changes = () =>
    emitted
        .filter(([event]) => event === 'layers:loadingChanged')
        .map(([, payload]) => payload)
const LOADING = { layerName: ALPHA, loading: true }
const IDLE = { layerName: ALPHA, loading: false }

beforeEach(() => {
    vi.useFakeTimers()
    providers = {}
    emitted = []
    outstanding = []
    window.mmgisAPI = {
        provide: (name, fn) => {
            providers[name] = fn
            return () => {}
        },
        emit: (event, payload) => emitted.push([event, payload]),
    }
    L_.fina(null, null, null, null, null, null)
    // Only a layer that is on reads as loading.
    L_.layers.on = { [ALPHA]: true, [BRAVO]: true }
})

afterEach(() => {
    outstanding.forEach((done) => done())
    vi.advanceTimersByTime(DEBOUNCE + GRACE)
    expect(L_.layers.loading).toEqual({})
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

afterAll(() => {
    delete window.mmgisAPI
    L_.layers.data = {}
    L_.layers.on = {}
    L_._layersOrdered = []
    L_._layersLoaded = []
})

describe('L_.trackLayerRequest', () => {
    test('announces the first request to start and, a moment after the last settles, idle', () => {
        const first = track(ALPHA)
        const second = track(ALPHA)
        expect(changes()).toEqual([LOADING])

        first()
        vi.advanceTimersByTime(GRACE)
        expect(changes()).toEqual([LOADING])

        second()
        vi.advanceTimersByTime(GRACE - 1)
        expect(changes()).toEqual([LOADING])
        expect(providers['layers:getLoading']()).toEqual({ [ALPHA]: true })

        vi.advanceTimersByTime(1)
        expect(changes()).toEqual([LOADING, IDLE])
        expect(providers['layers:getLoading']()).toEqual({})
    })

    test('a request that starts just after the last settled carries the loading on', () => {
        track(ALPHA)()
        vi.advanceTimersByTime(GRACE - 1)
        const next = track(ALPHA)
        vi.advanceTimersByTime(GRACE)
        expect(changes()).toEqual([LOADING])

        next()
        vi.advanceTimersByTime(GRACE)
        expect(changes()).toEqual([LOADING, IDLE])
    })

    test('a settle called twice counts once', () => {
        const first = track(ALPHA)
        track(ALPHA)

        first()
        first()
        vi.advanceTimersByTime(GRACE)

        expect(L_.layers.loading).toEqual({ [ALPHA]: true })
        expect(changes()).toEqual([LOADING])
    })

    test('each layer is counted on its own', () => {
        track(ALPHA)()
        track(BRAVO)
        vi.advanceTimersByTime(GRACE)
        expect(L_.layers.loading).toEqual({ [BRAVO]: true })
    })
})

describe('a layer removed while loading', () => {
    beforeEach(() => {
        L_.layers.data = {
            [ALPHA]: { name: ALPHA, display_name: 'Alpha', type: 'tile' },
        }
        L_._layersOrdered = [ALPHA]
        L_._layersLoaded = [true]
    })

    test('goes idle at once, and says so once', async () => {
        track(ALPHA)
        track(ALPHA)

        await L_.removeLayerFromLayersData(ALPHA)
        expect(L_.layers.loading).toEqual({})
        expect(changes()).toEqual([LOADING, IDLE])

        outstanding.forEach((done) => done())
        vi.advanceTimersByTime(GRACE)
        expect(changes()).toEqual([LOADING, IDLE])
    })

    test('says idle once when removed just after its last request settled', async () => {
        track(ALPHA)()

        await L_.removeLayerFromLayersData(ALPHA)
        vi.advanceTimersByTime(GRACE)

        expect(changes()).toEqual([LOADING, IDLE])
    })

    test('a late settle leaves a layer added back under the same name alone', async () => {
        const late = track(ALPHA)
        await L_.removeLayerFromLayersData(ALPHA)
        L_.layers.on[ALPHA] = true
        const fresh = track(ALPHA)
        emitted.length = 0

        late()
        vi.advanceTimersByTime(GRACE)
        expect(L_.layers.loading).toEqual({ [ALPHA]: true })

        fresh()
        vi.advanceTimersByTime(GRACE)
        expect(changes()).toEqual([IDLE])
    })

    test('an idle layer is removed without an announcement', async () => {
        await L_.removeLayerFromLayersData(ALPHA)
        expect(changes()).toEqual([])
    })
})

describe('reloading the mission configuration', () => {
    let parseConfig

    beforeEach(() => {
        parseConfig = L_.parseConfig
        L_.parseConfig = vi.fn(async () => {})
        L_._layersOrdered = []
    })
    afterEach(() => {
        L_.parseConfig = parseConfig
    })

    test('keeps a loading layer loading until its requests settle', async () => {
        const done = track(ALPHA)

        await L_.resetConfig({})
        expect(L_.layers.loading).toEqual({ [ALPHA]: true })

        done()
        vi.advanceTimersByTime(GRACE)
        expect(changes()).toEqual([LOADING, IDLE])
    })

    // Which layers are on is rebuilt while the configuration is read, which
    // takes requests of its own.
    test('says nothing while it reads, and then where each layer stands', async () => {
        let finish
        L_.parseConfig = vi.fn(
            () => new Promise((resolve) => (finish = resolve))
        )
        const first = track(ALPHA)
        const reset = L_.resetConfig({})

        const second = track(ALPHA)
        track(BRAVO)
        first()
        vi.advanceTimersByTime(GRACE)
        expect(changes()).toEqual([LOADING])

        finish()
        await reset
        expect(L_.layers.on).toEqual({ [ALPHA]: true, [BRAVO]: true })
        expect(L_.layers.loading).toEqual({ [ALPHA]: true, [BRAVO]: true })
        expect(changes()).toEqual([
            LOADING,
            { layerName: BRAVO, loading: true },
        ])

        second()
        vi.advanceTimersByTime(GRACE)
        expect(changes().at(-1)).toEqual(IDLE)
    })
})

// deck.gl's own tile bookkeeping around a raster layer built the way Map_
// builds one, with the network held until the test lets a tile land.
describe('a deck.gl tile layer zoomed while its tiles load', () => {
    const viewport = (zoom) =>
        new WebMercatorViewport({
            width: 1024,
            height: 1024,
            longitude: 0,
            latitude: 0,
            zoom,
        })

    test('is loading once, through the tiles it drops and the ones it then asks for', async () => {
        const landing = []
        const fetch = vi.fn(
            (url, { signal }) =>
                new Promise((resolve, reject) => {
                    landing.push(() =>
                        resolve({
                            ok: true,
                            status: 200,
                            headers: { get: () => 'image/png' },
                            blob: async () => new Blob(['x']),
                        })
                    )
                    signal.addEventListener('abort', () =>
                        reject(new DOMException('aborted', 'AbortError'))
                    )
                })
        )
        vi.stubGlobal('fetch', fetch)
        vi.stubGlobal('createImageBitmap', vi.fn(async () => 'bitmap'))
        const layer = buildDeckLayer(ALPHA, {
            type: 'tile',
            url: 'https://example.com/{z}/{x}/{y}.png',
            trackRequest: () => track(ALPHA),
        })
        // As buildDeckLayer configures the layer's tileset.
        const tileset = new Tileset2D({
            tileSize: 256,
            maxRequests: 6,
            debounceTime: DEBOUNCE,
            getTileData: (tile) =>
                layer.props.getTileData({
                    ...tile,
                    url: `https://example.com/${tile.id}.png`,
                }),
        })

        // More tiles than deck.gl requests at once: the rest wait their turn.
        tileset.update(viewport(4))
        await vi.advanceTimersByTimeAsync(DEBOUNCE + 10)
        expect(tileset.selectedTiles.length).toBeGreaterThan(6)
        expect(fetch).toHaveBeenCalledTimes(6)

        // The zoom drops every request in flight before the next are issued.
        tileset.update(viewport(6))
        await vi.advanceTimersByTimeAsync(DEBOUNCE + 10)
        expect(fetch.mock.calls.every(([, { signal }], i) => i >= 6 || signal.aborted)).toBe(true)
        expect(fetch.mock.calls.length).toBeGreaterThan(6)

        while (landing.length) {
            landing.splice(0).forEach((land) => land())
            await vi.advanceTimersByTimeAsync(10)
        }
        expect(tileset.isLoaded).toBe(true)
        await vi.advanceTimersByTimeAsync(DEBOUNCE + GRACE)

        expect(changes()).toEqual([LOADING, IDLE])
    })
})

// A real map and tile layer. jsdom fetches no images, so a tile lands when
// the test fires its load event.
describe('trackLeafletLoading', () => {
    let container
    let map
    let layer
    let tiles

    const landTiles = () => {
        tiles
            .splice(0)
            .filter((tile) => tile.isConnected)
            .forEach((tile) => tile.dispatchEvent(new Event('load')))
        vi.advanceTimersByTime(GRACE)
    }

    // Where an animated zoom leaves the map. jsdom has no CSS transforms to
    // run one, and a zoom without animation takes another path, on which
    // Leaflet unloads every tile with an event.
    const animatedZoomTo = (zoom) => {
        map._move(map.getCenter(), zoom)
        map._moveEnd(true)
    }

    beforeEach(() => {
        tiles = []
        container = document.createElement('div')
        Object.defineProperty(container, 'clientWidth', { value: 512 })
        Object.defineProperty(container, 'clientHeight', { value: 512 })
        document.body.appendChild(container)
        map = L.map(container, {
            center: [0, 0],
            zoom: 2,
            minZoom: 0,
            maxZoom: 10,
            zoomAnimation: false,
            fadeAnimation: false,
        })
        layer = L.tileLayer('https://example.com/{z}/{x}/{y}.png', {
            minZoom: 1,
            maxZoom: 4,
        })
        layer.on('tileloadstart', ({ tile }) => tiles.push(tile))
        trackLeafletLoading(layer, map, () => track(ALPHA))
    })
    afterEach(() => {
        map.remove()
        container.remove()
    })

    test('a batch of tiles is one loading spell', () => {
        layer.addTo(map)
        expect(tiles.length).toBeGreaterThan(1)
        expect(changes()).toEqual([LOADING])

        landTiles()
        expect(changes()).toEqual([LOADING, IDLE])
    })

    test('a pan that needs more tiles loads again', () => {
        layer.addTo(map)
        landTiles()
        emitted.length = 0

        map.panBy([2048, 0], { animate: false })
        expect(changes()).toEqual([LOADING])

        landTiles()
        expect(changes()).toEqual([LOADING, IDLE])
    })

    test('a zoom mid-load carries the loading over to the tiles it asks for', () => {
        layer.addTo(map)

        animatedZoomTo(3)
        vi.advanceTimersByTime(GRACE)
        expect(changes()).toEqual([LOADING])

        landTiles()
        expect(changes()).toEqual([LOADING, IDLE])
    })

    test('a layer switched off part-way through goes idle', () => {
        layer.addTo(map)

        map.removeLayer(layer)
        vi.advanceTimersByTime(GRACE)

        expect(changes()).toEqual([LOADING, IDLE])
    })

    test('a layer switched back on mid-load is loading until its tiles land', () => {
        layer.addTo(map)
        map.removeLayer(layer)
        layer.addTo(map)
        vi.advanceTimersByTime(GRACE)
        expect(changes()).toEqual([LOADING])

        landTiles()
        expect(changes()).toEqual([LOADING, IDLE])
    })

    test('a zoom out of the layer\'s range mid-load goes idle', () => {
        layer.addTo(map)
        const dropped = [...tiles]

        animatedZoomTo(6)
        vi.advanceTimersByTime(GRACE)

        // Leaflet dropped the tiles unannounced and still holds the
        // abandoned batch as loading.
        expect(dropped.some((tile) => tile.isConnected)).toBe(false)
        expect(layer.isLoading()).toBe(true)
        expect(changes()).toEqual([LOADING, IDLE])
    })

    test('a layer switched off mid-load and back on out of its range stays idle', () => {
        layer.addTo(map)
        map.removeLayer(layer)
        map.setZoom(6)
        vi.advanceTimersByTime(GRACE)
        emitted.length = 0

        layer.addTo(map)
        vi.advanceTimersByTime(GRACE)

        expect(layer.isLoading()).toBe(true)
        expect(changes()).toEqual([])
    })

    test('a time step that swaps the tiles in place is a loading spell', async () => {
        await import(
            '../../src/essence/Basics/Layers_/leaflet-tilelayer-middleware.js'
        )
        // The swap loads each tile through a background image first.
        const swaps = []
        vi.stubGlobal(
            'Image',
            class {
                set src(_url) {
                    swaps.push(this)
                }
            }
        )
        layer = L.tileLayer.colorFilter(
            'https://example.com/{time}/{z}/{x}/{y}.png',
            { time: 'a' }
        )
        layer.on('tileloadstart', ({ tile }) => tiles.push(tile))
        const errors = []
        layer.on('tileerror', (e) => errors.push(e))
        trackLeafletLoading(layer, map, () => track(ALPHA))
        layer.addTo(map)
        landTiles()
        emitted.length = 0

        layer.refresh(null, false, { time: 'b' })
        expect(swaps.length).toBeGreaterThan(1)
        expect(changes()).toEqual([LOADING])

        const [failed, ...loaded] = swaps
        failed.onerror()
        // The tile still shows the time it is leaving.
        expect(errors[0].url).toMatch('/b/')
        loaded.forEach((image) => image.onload())
        // The swap itself waits for the next animation frame.
        vi.advanceTimersByTime(50)
        vi.advanceTimersByTime(GRACE)
        expect(changes()).toEqual([LOADING, IDLE])

        // Two steps before the first lands: loading until the second does.
        // In a browser, the image put in place fires the tile's own load
        // event too, which jsdom leaves to the test.
        const shown = [...new Set(tiles.splice(0))]
        emitted.length = 0
        swaps.length = 0
        layer.refresh(null, false, { time: 'c' })
        const firstStep = swaps.splice(0)
        layer.refresh(null, false, { time: 'd' })
        firstStep.forEach((image) => image.onload())
        vi.advanceTimersByTime(50)
        shown.forEach((tile) => tile.dispatchEvent(new Event('load')))
        vi.advanceTimersByTime(GRACE)
        expect(changes()).toEqual([LOADING])

        swaps.forEach((image) => image.onload())
        vi.advanceTimersByTime(50 + GRACE)
        expect(changes()).toEqual([LOADING, IDLE])
    })

    test('stops listening to the map once the layer is off it', () => {
        layer.addTo(map)
        map.removeLayer(layer)
        expect(map.listens('moveend')).toBe(false)
    })
})
