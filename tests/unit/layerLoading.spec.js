import { describe, test, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import L from 'leaflet'
import { trackLeafletLoading } from '../../src/essence/Basics/Map_/leafletLoadingTracker.js'

// Layers_ reaches Map_ transitively, and Map_ pulls in JSX viewers Vite will
// not parse from a .js file. Nothing under test touches Map_.
vi.mock('../../src/essence/Basics/Map_/Map_', () => ({ default: {} }))

const { default: L_ } = await import(
    '../../src/essence/Basics/Layers_/Layers_.js'
)

const ALPHA = 'Alpha_0123456789abcdef'
const BRAVO = 'Bravo_fedcba9876543210'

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

beforeEach(() => {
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
})

afterEach(() => {
    outstanding.forEach((done) => done())
    expect(L_.layers.loading).toEqual({})
})

afterAll(() => {
    delete window.mmgisAPI
    L_.layers.data = {}
    L_.layers.on = {}
    L_._layersOrdered = []
    L_._layersLoaded = []
})

describe('L_.trackLayerRequest', () => {
    test('announces the first request to start and the last to settle, and none between', () => {
        const first = track(ALPHA)
        const second = track(ALPHA)
        expect(changes()).toEqual([{ layerName: ALPHA, loading: true }])

        first()
        expect(changes()).toHaveLength(1)
        expect(L_.layers.loading).toEqual({ [ALPHA]: true })

        second()
        expect(changes()).toEqual([
            { layerName: ALPHA, loading: true },
            { layerName: ALPHA, loading: false },
        ])
        expect(L_.layers.loading).toEqual({})
    })

    test('a settle called twice counts once', () => {
        const first = track(ALPHA)
        const second = track(ALPHA)

        first()
        first()
        expect(L_.layers.loading).toEqual({ [ALPHA]: true })
        expect(changes()).toHaveLength(1)

        second()
        second()
        expect(changes()).toHaveLength(2)
    })

    test('a layer that loads again is announced again', () => {
        track(ALPHA)()
        track(ALPHA)()
        expect(changes().map((c) => c.loading)).toEqual([true, false, true, false])
    })

    test('each layer is counted on its own', () => {
        const alpha = track(ALPHA)
        track(BRAVO)
        alpha()
        expect(L_.layers.loading).toEqual({ [BRAVO]: true })
        expect(changes()).toEqual([
            { layerName: ALPHA, loading: true },
            { layerName: BRAVO, loading: true },
            { layerName: ALPHA, loading: false },
        ])
    })

    test('layers:getLoading lists the busy layers, as a copy', () => {
        expect(providers['layers:getLoading']()).toEqual({})

        track(ALPHA)
        const answer = providers['layers:getLoading']()
        expect(answer).toEqual({ [ALPHA]: true })
        expect(answer).not.toBe(L_.layers.loading)

        delete answer[ALPHA]
        answer[BRAVO] = true
        expect(L_.layers.loading).toEqual({ [ALPHA]: true })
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

    test('goes idle, and says so once', async () => {
        track(ALPHA)
        track(ALPHA)

        await L_.removeLayerFromLayersData(ALPHA)

        expect(L_.layers.loading).toEqual({})
        expect(changes()).toEqual([
            { layerName: ALPHA, loading: true },
            { layerName: ALPHA, loading: false },
        ])
    })

    test('a settle that arrives afterwards changes nothing', async () => {
        const late = track(ALPHA)
        await L_.removeLayerFromLayersData(ALPHA)
        emitted.length = 0

        late()

        expect(changes()).toEqual([])
        expect(L_.layers.loading).toEqual({})
    })

    test('a late settle leaves a layer added back under the same name alone', async () => {
        const late = track(ALPHA)
        await L_.removeLayerFromLayersData(ALPHA)
        const fresh = track(ALPHA)
        emitted.length = 0

        late()
        expect(L_.layers.loading).toEqual({ [ALPHA]: true })

        fresh()
        expect(changes()).toEqual([{ layerName: ALPHA, loading: false }])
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
        expect(providers['layers:getLoading']()).toEqual({ [ALPHA]: true })

        done()
        expect(changes()).toEqual([
            { layerName: ALPHA, loading: true },
            { layerName: ALPHA, loading: false },
        ])
    })
})

// A real Leaflet map and grid layer, whose tiles finish when the test says.
describe('trackLeafletLoading', () => {
    let container
    let map
    let layer
    let finishTile

    const HeldGrid = L.GridLayer.extend({
        createTile(coords, done) {
            const tile = document.createElement('div')
            finishTile.push(() => done(null, tile))
            return tile
        },
    })
    const finishTiles = () => finishTile.splice(0).forEach((finish) => finish())

    beforeEach(() => {
        finishTile = []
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
        layer = new HeldGrid()
        trackLeafletLoading(layer, () => track(ALPHA))
    })
    afterEach(() => {
        map.remove()
        container.remove()
    })

    test('a batch of tiles is one loading spell', () => {
        layer.addTo(map)
        expect(finishTile.length).toBeGreaterThan(1)
        expect(changes()).toEqual([{ layerName: ALPHA, loading: true }])

        finishTiles()
        expect(changes()).toEqual([
            { layerName: ALPHA, loading: true },
            { layerName: ALPHA, loading: false },
        ])
    })

    test('a pan that needs more tiles loads again', () => {
        layer.addTo(map)
        finishTiles()
        emitted.length = 0

        map.panBy([2048, 0], { animate: false })
        expect(changes()).toEqual([{ layerName: ALPHA, loading: true }])

        finishTiles()
        expect(changes()).toEqual([
            { layerName: ALPHA, loading: true },
            { layerName: ALPHA, loading: false },
        ])
    })

    test('a layer switched off part-way through goes idle', () => {
        layer.addTo(map)

        map.removeLayer(layer)

        expect(L_.layers.loading).toEqual({})
        expect(changes()).toEqual([
            { layerName: ALPHA, loading: true },
            { layerName: ALPHA, loading: false },
        ])
    })

    test('a layer switched back on mid-batch is loading again until it lands', () => {
        layer.addTo(map)
        map.removeLayer(layer)
        finishTile.length = 0
        emitted.length = 0

        // Leaflet still holds the interrupted batch as loading.
        expect(layer.isLoading()).toBe(true)
        layer.addTo(map)
        expect(changes()).toEqual([{ layerName: ALPHA, loading: true }])

        finishTiles()
        expect(changes()).toEqual([
            { layerName: ALPHA, loading: true },
            { layerName: ALPHA, loading: false },
        ])
    })

    test('a layer switched back on after it finished loads its tiles once more', () => {
        layer.addTo(map)
        finishTiles()
        map.removeLayer(layer)
        emitted.length = 0

        layer.addTo(map)
        expect(changes()).toEqual([{ layerName: ALPHA, loading: true }])

        finishTiles()
        expect(changes()).toEqual([
            { layerName: ALPHA, loading: true },
            { layerName: ALPHA, loading: false },
        ])
    })
})
