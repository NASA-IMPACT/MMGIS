import { describe, test, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import {
    buildDeckLayer,
    refetchDeckTiles,
} from '../../src/essence/Basics/MapEngines/Adapters/DeckGLHelpers.ts'
// The Leaflet build the app ships.
import L from '../../src/external/Leaflet/leaflet1.5.1.js'

// Layers_ reaches Map_ transitively, and Map_ pulls in JSX viewers Vite will
// not parse from a .js file. The engine is handed to L_.fina instead.
vi.mock('../../src/essence/Basics/Map_/Map_', () => ({ default: {} }))

const { default: L_ } = await import(
    '../../src/essence/Basics/Layers_/Layers_.js'
)

const TILES = 'Tiles_0123456789abcdef'
const VECTOR = 'Vector_fedcba9876543210'
const VECTOR_TILES = 'VectorTiles_0011223344556677'
const STATUS = 'layers:loadStatusChanged'

let providers
let emitted
let map_

const statuses = () =>
    emitted.filter(([event]) => event === STATUS).map(([, payload]) => payload.status)

beforeEach(() => {
    providers = {}
    emitted = []
    window.mmgisAPI = {
        provide: (name, fn) => {
            providers[name] = fn
            return () => {}
        },
        emit: (event, payload) => emitted.push([event, payload]),
    }
    map_ = {
        engine: { engineType: 'leaflet', refreshLayer: vi.fn(() => true) },
        refreshLayer: vi.fn(async () => true),
    }
    L_.layers.data = {
        [TILES]: {
            name: TILES,
            type: 'tile',
            url: 'https://example.com/{z}/{x}/{y}.png',
        },
        [VECTOR]: { name: VECTOR, type: 'vector', url: 'https://example.com/a.json' },
        [VECTOR_TILES]: {
            name: VECTOR_TILES,
            type: 'vectortile',
            url: 'https://example.com/{z}/{x}/{y}.pbf',
        },
    }
    L_.layers.on = { [TILES]: true, [VECTOR]: true, [VECTOR_TILES]: true }
    L_.layers.loadStatus = {}
    L_.fina(null, map_, null, null, null, {
        performTimeUrlReplacements: async (url) => url,
    })
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

afterAll(() => {
    delete window.mmgisAPI
    L_.layers.data = {}
    L_.layers.on = {}
    L_.layers.loadStatus = {}
    L_.Map_ = null
    L_.TimeControl_ = null
})

describe("the 'layers:reload' provider", () => {
    test('forces a raster tile layer to fetch its tiles again', async () => {
        expect(await providers['layers:reload'](TILES)).toBe(true)

        expect(map_.engine.refreshLayer).toHaveBeenCalledWith(
            TILES,
            expect.objectContaining({
                url: 'https://example.com/{z}/{x}/{y}.png',
                force: true,
            })
        )
        expect(map_.refreshLayer).not.toHaveBeenCalled()
    })

    // Requests answered before the layer was told to fetch again say nothing
    // about what it fetches now.
    test.each([
        ['layers:reload', TILES, TILES],
        ['layers:reload', VECTOR_TILES, VECTOR_TILES],
        ['layers:reload', VECTOR, VECTOR],
        ['layers:refresh', { layerUUID: TILES }, TILES],
    ])("'%s' starts the layer's load verdict over before fetching", async (name, params, id) => {
        const restart = vi.spyOn(L_, 'restartLayerVerdict')
        await providers[name](params)

        expect(restart).toHaveBeenCalledWith(id)
        const fetched = [map_.engine.refreshLayer, map_.refreshLayer]
            .flatMap((fn) => fn.mock.invocationCallOrder)
            .sort((a, b) => a - b)[0]
        expect(restart.mock.invocationCallOrder[0]).toBeLessThan(fetched)
        restart.mockRestore()
    })

    test("leaves 'layers:refresh' unforced", async () => {
        await providers['layers:refresh']({ layerUUID: TILES })
        expect(map_.engine.refreshLayer).toHaveBeenCalledWith(
            TILES,
            expect.objectContaining({ force: false })
        )
    })

    test('forces a vector tile layer the engine can refresh to fetch its tiles again', async () => {
        expect(await providers['layers:reload'](VECTOR_TILES)).toBe(true)

        expect(map_.engine.refreshLayer).toHaveBeenCalledWith(VECTOR_TILES, {
            force: true,
        })
        expect(map_.refreshLayer).not.toHaveBeenCalled()
    })

    test('rebuilds a vector tile layer the engine cannot refresh', async () => {
        map_.engine.refreshLayer.mockReturnValue(false)
        expect(await providers['layers:reload'](VECTOR_TILES)).toBe(true)

        expect(map_.refreshLayer).toHaveBeenCalledWith(L_.layers.data[VECTOR_TILES])
    })

    test('rebuilds a layer of any other type', async () => {
        expect(await providers['layers:reload'](VECTOR)).toBe(true)

        expect(map_.refreshLayer).toHaveBeenCalledWith(L_.layers.data[VECTOR])
        expect(map_.engine.refreshLayer).not.toHaveBeenCalled()
    })

    test('leaves a switched-off or unknown layer alone', async () => {
        L_.layers.on[VECTOR] = false
        L_.setLayerLoadStatus(VECTOR, 'error', 'down')

        expect(await providers['layers:reload'](VECTOR)).toBe(false)
        expect(await providers['layers:reload']('Nothing')).toBe(false)
        expect(map_.refreshLayer).not.toHaveBeenCalled()
        expect(L_.layers.loadStatus[VECTOR].status).toBe('error')
    })

    // A layer refreshed in place may have no tile in view to ask for: under
    // its zoom range, say. It then reports nothing, so what it held stands.
    test.each([TILES, VECTOR_TILES])(
        'forgets the load health of %s only once it asks for something',
        async (id) => {
            L_.setLayerLoadStatus(id, 'error', 'down')

            expect(await providers['layers:reload'](id)).toBe(true)
            expect(providers['layers:getLoadStatus'](id)).toEqual({
                status: 'error',
                message: 'down',
            })
            expect(statuses()).toEqual(['error'])

            const done = L_.trackLayerRequest(id)
            expect(providers['layers:getLoadStatus'](id)).toBeNull()
            expect(emitted.find(([, payload]) => payload.status === null)).toEqual([
                STATUS,
                { layerName: id, status: null, message: null },
            ])

            vi.useFakeTimers()
            done()
            vi.advanceTimersByTime(100)
            // Only the first request after the reload forgets.
            L_.setLayerLoadStatus(id, 'ok')
            L_.trackLayerRequest(id)()
            vi.advanceTimersByTime(100)
            expect(statuses()).toEqual(['error', null, 'ok'])
        }
    )

    test('forgets the load health of a layer it rebuilds at once, and says so', async () => {
        L_.setLayerLoadStatus(VECTOR, 'error', 'down')

        expect(await providers['layers:reload'](VECTOR)).toBe(true)
        expect(providers['layers:getLoadStatus'](VECTOR)).toBeNull()
        expect(statuses()).toEqual(['error', null])
    })

    // Hidden for want of data at the selected time: there is nothing to fetch.
    test('refuses a layer held off the map by its data coverage', async () => {
        L_.layers.coverageHidden = { [TILES]: true }
        L_.setLayerLoadStatus(TILES, 'error', 'down')

        expect(await providers['layers:reload'](TILES)).toBe(false)
        expect(map_.engine.refreshLayer).not.toHaveBeenCalled()
        expect(L_.layers.loadStatus[TILES].status).toBe('error')
        L_.layers.coverageHidden = {}
    })

    test.each([TILES, VECTOR])(
        'keeps the load health of %s when the reload does not start',
        async (id) => {
            map_.engine.refreshLayer.mockReturnValue(false)
            map_.refreshLayer.mockResolvedValue(false)
            L_.setLayerLoadStatus(id, 'error', 'down')

            expect(await providers['layers:reload'](id)).toBe(false)
            expect(providers['layers:getLoadStatus'](id)).toEqual({
                status: 'error',
                message: 'down',
            })
        }
    )

    test('keeps what a rebuild reported before it returned', async () => {
        L_.setLayerLoadStatus(VECTOR, 'error', 'down')
        map_.refreshLayer.mockImplementation(async () => {
            L_.setLayerLoadStatus(VECTOR, 'ok')
            return true
        })

        await providers['layers:reload'](VECTOR)
        expect(statuses()).toEqual(['error', null, 'ok'])
    })

    // A client-side COG layer holds what it fetched and has no way to fetch
    // it again, so a reload is refused rather than claimed.
    test('refuses a client-side COG layer, and keeps its load health', async () => {
        map_.engine.engineType = 'deckgl'
        L_.layers.data[TILES] = {
            name: TILES,
            type: 'tile',
            url: 'https://example.com/a.tif',
            cogTransform: true,
            cogRendererMode: 'deckRaster',
        }
        L_.setLayerLoadStatus(TILES, 'error', 'down')

        expect(await providers['layers:reload'](TILES)).toBe(false)
        expect(map_.engine.refreshLayer).not.toHaveBeenCalled()
        expect(L_.layers.loadStatus[TILES].status).toBe('error')
    })
})

// deck.gl fetches a tile layer's tiles again when its getTileData trigger
// changes, and a WMS layer's image when its source is another object.
describe('a deck.gl layer handed a forced refresh', () => {
    test.each([
        ['tile', 'https://example.com/{z}/{x}/{y}.png'],
        ['vectortile', 'https://example.com/{z}/{x}/{y}.pbf'],
    ])('changes the getTileData trigger of a %s layer each time', (type, url) => {
        const held = buildDeckLayer('held', { type, url })
        const trigger = (layer) => layer.props.updateTriggers.getTileData
        const once = refetchDeckTiles(held)
        expect(trigger(once)).not.toEqual(trigger(held))
        expect(trigger(refetchDeckTiles(once))).not.toEqual(trigger(once))
    })

    test('gives a WMS layer another source for the same request', () => {
        const url = 'https://example.com/wms?LAYERS=a&FORMAT=image/png'
        const held = buildDeckLayer('held', { type: 'tile', tileformat: 'wms', url })
        const once = refetchDeckTiles(held, { data: url })
        expect(once.props.data).not.toBe(held.props.data)
        expect(once.props.data.url).toBe(held.props.data.url)
        expect(once.props.data.wmsParameters).toEqual(held.props.data.wmsParameters)
    })
})

// A real map and tile layer. jsdom fetches no images, so a tile fails when
// the test fires its error event.
describe('a Leaflet tile layer holding failed tiles', () => {
    let container
    let map

    beforeEach(() => {
        container = document.createElement('div')
        Object.defineProperty(container, 'clientWidth', { value: 512 })
        Object.defineProperty(container, 'clientHeight', { value: 512 })
        document.body.appendChild(container)
        map = L.map(container, {
            center: [0, 0],
            zoom: 2,
            zoomAnimation: false,
            fadeAnimation: false,
        })
    })
    afterEach(() => {
        map.remove()
        container.remove()
    })

    test('requests them again only on a forced refresh', async () => {
        await import(
            '../../src/essence/Basics/Layers_/leaflet-tilelayer-middleware.js'
        )
        const requests = []
        vi.stubGlobal(
            'Image',
            class {
                set src(url) {
                    requests.push(url)
                }
            }
        )
        const layer = L.tileLayer.colorFilter('https://example.com/{z}/{x}/{y}.png', {})
        const tiles = []
        const failures = vi.fn()
        layer.on('tileloadstart', ({ tile }) => tiles.push(tile))
        layer.on('tileerror', failures)
        layer.addTo(map)
        tiles.splice(0).forEach((tile) => tile.dispatchEvent(new Event('error')))
        const failed = failures.mock.calls.length
        expect(failed).toBeGreaterThan(0)

        layer.refresh(null, false)
        expect(requests).toEqual([])

        layer.refresh(null, true)
        expect(requests).toHaveLength(failed)
    })

    // A refreshed tile is fetched off the map and swapped in. The element
    // then loads what it was handed, the placeholder after a failure
    // included, and Leaflet would announce each as a tile loaded.
    test('announces a refreshed tile once, as loaded or as failed', async () => {
        await import(
            '../../src/essence/Basics/Layers_/leaflet-tilelayer-middleware.js'
        )
        const fetches = []
        vi.stubGlobal(
            'Image',
            class {
                constructor() {
                    fetches.push(this)
                }
            }
        )
        const layer = L.tileLayer.colorFilter('https://example.com/{z}/{x}/{y}.png', {})
        const tiles = []
        layer.on('tileloadstart', ({ tile }) => tiles.push(tile))
        layer.addTo(map)
        tiles.splice(0).forEach((tile) => tile.dispatchEvent(new Event('load')))
        const announced = []
        layer.on('tileload tileerror', ({ type, tile }) => announced.push([type, tile]))

        // Each tile refreshed starts loading again, in step with its fetch.
        layer.refresh(null, true)
        expect(fetches.length).toBeGreaterThan(1)
        expect(tiles.length).toBe(fetches.length)
        const [failing, loading] = tiles

        // The fetch fails: the element is handed the placeholder and loads it.
        fetches[0].onerror(new Event('error'))
        expect(failing.src).toMatch(/^data:image/)
        failing.dispatchEvent(new Event('load'))

        // The fetch succeeds: the element is handed the tile and loads it.
        fetches[1].onload()
        await new Promise((resolve) => setTimeout(resolve, 50))
        loading.dispatchEvent(new Event('load'))

        expect(announced).toEqual([
            ['tileerror', failing],
            ['tileload', loading],
        ])
    })
})
