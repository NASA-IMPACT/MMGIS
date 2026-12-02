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
    // The counts are kept per layer for as long as the layer is.
    L_.restartLayerVerdict(ALPHA)
    L_.restartLayerVerdict(BRAVO)
})

afterEach(() => {
    outstanding.forEach((done) => done())
    vi.advanceTimersByTime(GRACE)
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

describe("a layer's load health from its requests", () => {
    const reports = () =>
        emitted
            .filter(([event]) => event === 'layers:loadStatusChanged')
            .map(([, { layerName, message, ...rest }]) => rest)
    const statuses = () => reports().map(({ status }) => status)
    const last = () => reports().at(-1)
    // One spell of loading: every request started, then settled as given,
    // each an outcome or an outcome with its reason.
    const spell = (...outcomes) => {
        outcomes
            .map(() => track(ALPHA))
            .forEach((done, i) => done(...[outcomes[i]].flat()))
        vi.advanceTimersByTime(GRACE)
    }

    beforeEach(() => {
        L_.layers.loadStatus = {}
    })
    afterEach(() => {
        L_.layers.loadStatus = {}
    })

    test('is ok as soon as one request succeeds, and summed up when the spell ends', () => {
        const first = track(ALPHA)
        const second = track(ALPHA)
        first('error', 500)
        expect(reports()).toEqual([])

        second('ok')
        expect(reports()).toEqual([{ status: 'ok' }])
        vi.advanceTimersByTime(GRACE)
        expect(reports()).toEqual([
            { status: 'ok' },
            { status: 'ok', summary: { loaded: 1, empty: {}, failed: { 500: 1 } } },
        ])
    })

    test('counts each outcome by its reason', () => {
        spell(
            'ok',
            'ok',
            ['empty', 404],
            ['empty', 404],
            ['empty', 204],
            ['empty', 'non-image'],
            ['error', 500],
            ['error', 'network'],
            'error',
            undefined
        )
        expect(last()).toEqual({
            status: 'ok',
            summary: {
                loaded: 2,
                empty: { 404: 2, 204: 1, 'non-image': 1 },
                failed: { 500: 1, network: 1, unknown: 1 },
            },
        })
        expect(providers['layers:getLoadStatus']()[ALPHA].summary.loaded).toBe(2)
    })

    test('is an error once a spell ends with failures and nothing loaded', () => {
        const first = track(ALPHA)
        const second = track(ALPHA)
        first('error', 503)
        second('empty', 404)
        expect(reports()).toEqual([])

        vi.advanceTimersByTime(GRACE)
        expect(L_.layers.loadStatus[ALPHA]).toEqual({
            status: 'error',
            message: 'Tile request turned away (503)',
            summary: { loaded: 0, empty: { 404: 1 }, failed: { 503: 1 } },
        })
    })

    test('names no status code where the request got no response', () => {
        spell(['error', 'network'])
        expect(L_.layers.loadStatus[ALPHA].message).toBe('Tile request failed')
    })

    // No issue, but nothing to show here.
    test('is ok where the service held nothing for any tile of a spell', () => {
        spell(['error', 500])
        spell(['empty', 404], ['empty', 204])
        expect(statuses()).toEqual(['error', 'ok'])
        expect(last().summary).toEqual({
            loaded: 0,
            empty: { 404: 1, 204: 1 },
            failed: { 500: 1 },
        })
    })

    test('a spell with no outcomes leaves the health as it was', () => {
        spell(['error', 500])
        spell(undefined, undefined)
        expect(statuses()).toEqual(['error'])
    })

    // A small pan whose edge tiles fail, over a map that is mostly drawn.
    test('stays ok through later failures once a tile has loaded', () => {
        spell('ok', 'ok')
        spell(['error', 500], ['error', 500])
        expect(statuses()).toEqual(['ok', 'ok', 'ok'])
        expect(last().summary).toEqual({
            loaded: 2,
            empty: {},
            failed: { 500: 2 },
        })
    })

    test('counts across spells until the verdict starts over', () => {
        spell(['error', 500])
        spell(['error', 503], ['empty', 404])
        expect(last()).toEqual({
            status: 'error',
            summary: { loaded: 0, empty: { 404: 1 }, failed: { 500: 1, 503: 1 } },
        })
    })

    // A time step: what loaded at the time before says nothing about this one.
    test('is an error where nothing loads after the verdict starts over', () => {
        spell('ok', 'ok')
        L_.restartLayerVerdict(ALPHA)
        spell(['error', 500], ['error', 500])
        expect(last()).toEqual({
            status: 'error',
            summary: { loaded: 0, empty: {}, failed: { 500: 2 } },
        })

        spell(['error', 500], 'ok')
        expect(last().status).toBe('ok')
        expect(last().summary).toEqual({ loaded: 1, empty: {}, failed: { 500: 3 } })
    })

    describe('with what the engine says of the tiles in view', () => {
        afterEach(() => L_.setLayerViewData(ALPHA, null))

        // The view settles before the spell is called over.
        test('carries a view with no data on the health that follows', () => {
            const done = track(ALPHA)
            done('empty', 404)
            L_.setLayerViewData(ALPHA, false)
            expect(reports()).toEqual([])

            vi.advanceTimersByTime(GRACE)
            expect(last()).toEqual({
                status: 'ok',
                summary: { loaded: 0, empty: { 404: 1 }, failed: {} },
                inView: 'empty',
            })
            expect(providers['layers:getLoadStatus']()[ALPHA].inView).toBe('empty')
        })

        test('announces the view changing under a health that stands', () => {
            spell('ok')
            L_.setLayerViewData(ALPHA, false)
            L_.setLayerViewData(ALPHA, false)
            L_.setLayerViewData(ALPHA, true)
            L_.setLayerViewData(ALPHA, null)
            expect(reports().slice(2).map(({ inView }) => inView)).toEqual([
                'empty',
                'data',
                undefined,
            ])
            expect(statuses().slice(2)).toEqual(['ok', 'ok', 'ok'])
        })

        // Red follows what has loaded, whatever the view holds.
        test('leaves a failure a failure', () => {
            L_.setLayerViewData(ALPHA, false)
            spell(['error', 500])
            expect(last()).toMatchObject({ status: 'error', inView: 'empty' })
        })
    })

    test('a health forgotten mid-spell is given again by the requests that follow', () => {
        const first = track(ALPHA)
        first('ok')
        const second = track(ALPHA)
        L_.setLayerLoadStatus(ALPHA, null)
        second('ok')
        expect(statuses()).toEqual(['ok', null, 'ok'])
    })

    // A time step inside the grace keeps the spell going, though what the
    // layer asks for has changed.
    test('a verdict started over mid-spell counts only what was asked for since', () => {
        const loaded = track(ALPHA)
        const overtaken = track(ALPHA)
        loaded('ok')

        L_.restartLayerVerdict(ALPHA)
        overtaken('ok')
        spell(['error', 500], ['error', 500])
        expect(last()).toEqual({
            status: 'error',
            summary: { loaded: 0, empty: {}, failed: { 500: 2 } },
        })
    })

})

describe('a layer removed while loading', () => {
    beforeEach(() => {
        L_.layers.data = {
            [ALPHA]: { name: ALPHA, display_name: 'Alpha', type: 'tile' },
        }
        L_.layers.on = {}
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

    test('has its load health forgotten, and announced as such', async () => {
        L_.setLayerLoadStatus(ALPHA, 'ok')

        await L_.removeLayerFromLayersData(ALPHA)
        expect(L_.layers.loadStatus[ALPHA]).toBeUndefined()
        expect(emitted.at(-1)).toEqual([
            'layers:loadStatusChanged',
            { layerName: ALPHA, status: null, message: null },
        ])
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

    // Adding a layer resets the config around the layers already there.
    test('keeps the load health of the layers it holds', async () => {
        L_.setLayerLoadStatus(ALPHA, 'error', 'down')
        const done = track(BRAVO)

        await L_.resetConfig({})
        expect(providers['layers:getLoadStatus']()).toEqual({
            [ALPHA]: { status: 'error', message: 'down' },
        })

        done('ok')
        vi.advanceTimersByTime(GRACE)
        expect(Object.keys(providers['layers:getLoadStatus']())).toEqual([
            ALPHA,
            BRAVO,
        ])
        L_.layers.loadStatus = {}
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
        const tileset = new Tileset2D({
            tileSize: 256,
            maxRequests: 6,
            getTileData: (tile) =>
                layer.props.getTileData({
                    ...tile,
                    url: `https://example.com/${tile.id}.png`,
                }),
        })

        // More tiles than deck.gl requests at once: the rest wait their turn.
        tileset.update(viewport(4))
        await vi.advanceTimersByTimeAsync(10)
        expect(tileset.selectedTiles.length).toBeGreaterThan(6)
        expect(fetch).toHaveBeenCalledTimes(6)

        // The zoom drops every request in flight before the next are issued.
        tileset.update(viewport(6))
        await vi.advanceTimersByTimeAsync(10)
        expect(fetch.mock.calls.every(([, { signal }], i) => i >= 6 || signal.aborted)).toBe(true)
        expect(fetch.mock.calls.length).toBeGreaterThan(6)

        while (landing.length) {
            landing.splice(0).forEach((land) => land())
            await vi.advanceTimersByTimeAsync(10)
        }
        expect(tileset.isLoaded).toBe(true)
        await vi.advanceTimersByTimeAsync(GRACE)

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
        trackLeafletLoading(layer, map, () => track(ALPHA))
        layer.addTo(map)
        landTiles()
        emitted.length = 0

        layer.refresh(null, false, { time: 'b' })
        expect(swaps.length).toBeGreaterThan(1)
        expect(changes()).toEqual([LOADING])

        const [failed, ...loaded] = swaps
        failed.onerror()
        loaded.forEach((image) => image.onload())
        // The swap itself waits for the next animation frame.
        vi.advanceTimersByTime(50)
        vi.advanceTimersByTime(GRACE)
        expect(changes()).toEqual([LOADING, IDLE])
    })

    describe('reports how each tile fared', () => {
        let ends
        const tracked = (reportsOutcome) => {
            ends = []
            layer = L.tileLayer('https://example.com/{z}/{x}/{y}.png', {})
            layer.on('tileloadstart', ({ tile }) => tiles.push(tile))
            trackLeafletLoading(
                layer,
                map,
                () =>
                    (...outcome) =>
                        ends.push(outcome),
                reportsOutcome
            )
            layer.addTo(map)
        }
        const end = (events) =>
            tiles.splice(0).forEach((tile, i) =>
                tile.dispatchEvent(new Event(events[i] ?? events[events.length - 1]))
            )

        test('a request for each tile, ended as the tile ends', () => {
            tracked()
            const count = tiles.length
            expect(ends).toEqual([])
            end(['error', 'load'])
            expect(ends).toEqual([['error'], ...Array(count - 1).fill(['ok'])])
        })

        test('no outcome for a layer whose tile events cannot say', () => {
            tracked(false)
            const count = tiles.length
            end(['error', 'load'])
            expect(ends).toEqual(Array(count).fill([]))
        })

        test('no outcome for a tile unloaded before it settles', () => {
            tracked()
            const count = tiles.length
            map.removeLayer(layer)
            expect(ends).toEqual(Array(count).fill([]))
        })

        // A time step restarts the verdict while images asked for at the
        // time before are still on their way.
        test('a tile asked for before the verdict started over counts for nothing', () => {
            L_.layers.loadStatus = {}
            layer = L.tileLayer('https://example.com/{z}/{x}/{y}.png', {})
            layer.on('tileloadstart', ({ tile }) => tiles.push(tile))
            trackLeafletLoading(layer, map, () => track(ALPHA))
            layer.addTo(map)

            L_.restartLayerVerdict(ALPHA)
            end(['load'])
            vi.advanceTimersByTime(GRACE)
            expect(L_.layers.loadStatus[ALPHA]).toBeUndefined()
        })

        // Through the core: a layer whose every tile fails goes red.
        test('a layer whose tiles all fail is an error at idle', () => {
            L_.layers.loadStatus = {}
            layer = L.tileLayer('https://example.com/{z}/{x}/{y}.png', {})
            layer.on('tileloadstart', ({ tile }) => tiles.push(tile))
            trackLeafletLoading(layer, map, () => track(ALPHA))
            layer.addTo(map)
            const count = tiles.length
            end(['error'])
            vi.advanceTimersByTime(GRACE)
            expect(L_.layers.loadStatus[ALPHA]).toEqual({
                status: 'error',
                message: 'Tile request failed',
                summary: { loaded: 0, empty: {}, failed: { unknown: count } },
            })
            L_.layers.loadStatus = {}
        })
    })

    test('stops listening to the map once the layer is off it', () => {
        layer.addTo(map)
        map.removeLayer(layer)
        expect(map.listens('moveend')).toBe(false)
    })
})
