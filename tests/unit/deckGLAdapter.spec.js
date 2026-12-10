import { test, expect, vi, beforeEach, afterEach } from 'vitest'
import { DeckGLAdapter } from '../../src/essence/Basics/MapEngines/Adapters/DeckGLAdapter.ts'
// Import MAP_ENGINE from the lightweight types module rather than MapEngines/index.ts.
// index.ts transitively imports LeafletAdapter -> leaflet, which references a global
// `window` at module-eval time and fails in this Node test context.
import { MAP_ENGINE } from '../../src/essence/Basics/MapEngines/types/engine.ts'
import { drawModeKeyEvents } from '../../src/essence/Basics/MapEngines/Adapters/DrawingHelpers.ts'
import {
    basemapGroupStates,
    parseBasemapGroups,
} from '../../src/essence/Basics/Map_/basemapGroups.js'

// Both init() branches build their engine through a real constructor, so the
// props they wire the adapter's handlers into can only be read back off that
// constructor. jsdom has no WebGL, so the constructors are replaced — and only
// they are: everything else the adapter imports alongside them stays real.
const constructed = vi.hoisted(() => ({ deck: [], overlay: [], popup: [] }))

vi.mock('@deck.gl/core', async (importOriginal) => {
    const actual = await importOriginal()
    class MockDeck {
        constructor(props) {
            constructed.deck.push(props)
        }
        setProps() {}
        redraw() {}
        finalize() {}
    }
    return { ...actual, Deck: MockDeck }
})

vi.mock('@deck.gl/mapbox', async (importOriginal) => {
    const actual = await importOriginal()
    class MockMapboxOverlay {
        constructor(props) {
            constructed.overlay.push(props)
        }
        setProps() {}
        finalize() {}
    }
    return { ...actual, MapboxOverlay: MockMapboxOverlay }
})

vi.mock('maplibre-gl', async (importOriginal) => {
    const actual = await importOriginal()
    class MockMap {
        constructor() {
            this._canvas = document.createElement('canvas')
            this._popup = null
        }
        addControl() {}
        removeControl() {}
        on(type, handler) {
            ;(this._on ||= []).push([type, handler])
        }
        setLayoutProperty(id, name, value) {
            ;(this._layout ||= []).push([id, name, value])
        }
        // The last value set wins over what the style ships with.
        getLayoutProperty(id, name) {
            const set = (this._layout ?? []).findLast(([i, n]) => i === id && n === name)
            if (set) return set[2]
            return this.getStyle?.()?.layers.find((l) => l.id === id)?.layout?.[name]
        }
        off() {}
        once() {}
        setMaxBounds() {}
        // Tearing the map down takes its popup with it, as a real one does.
        remove() {
            this._popup?.remove()
        }
        getCanvas() {
            return this._canvas
        }
    }
    // Records what it was built with, and fires the `close` a real popup fires
    // whenever it leaves the map, however it left.
    class MockPopup {
        constructor(options) {
            this.options = options
            this.lngLat = null
            this.content = null
            this.map = null
            this.adds = 0
            this.removes = 0
            this._closeHandlers = []
            constructed.popup.push(this)
        }
        setLngLat(lngLat) {
            this.lngLat = lngLat
            return this
        }
        setDOMContent(content) {
            this.content = content
            return this
        }
        addTo(map) {
            this.adds++
            this.map = map
            map._popup = this
            return this
        }
        remove() {
            this.removes++
            if (this.map) {
                this.map._popup = null
                this.map = null
            }
            this._closeHandlers.forEach((handler) => handler())
            return this
        }
        on(type, handler) {
            if (type === 'close') this._closeHandlers.push(handler)
            return this
        }
    }
    return { ...actual, Map: MockMap, Popup: MockPopup }
})

// A mapbox-gl exporting no Popup, which the adapter must still build a map on.
vi.mock('mapbox-gl', () => {
    class MapboxMapWithoutPopup {
        constructor(options) {
            this.options = options
        }
        addControl() {}
        setStyle() {}
        on(type, handler) {
            ;(this._on ||= []).push([type, handler])
        }
    }
    return { default: { Map: MapboxMapWithoutPopup } }
})

function makeAdapter({ longitude = -120, latitude = 40, zoom = 5 } = {}) {
    const adapter = new DeckGLAdapter()
    adapter._viewState = { longitude, latitude, zoom, bearing: 0, pitch: 0 }
    return adapter
}

function makeLayer(id, props = {}) {
    return { id, ...props, clone: (overrides = {}) => makeLayer(id, { ...props, ...overrides }) }
}

// Just enough of the maplibre Map API for TerraDrawMapLibreGLAdapter to
// construct, register its layers, place a pointer on the globe, and tear itself
// down. Registered ids are tracked so getLayer() answers the way a real style
// would. The map is given a size and put in the document because terra-draw
// drops a pointer that falls outside the map's own bounds, and because an
// event only reaches a window listener from a node that is in the page.
function makeDrawingBasemap() {
    const canvas = document.createElement('canvas')
    const container = document.createElement('div')
    container.appendChild(canvas)
    document.body.appendChild(container)
    const bounds = {
        x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600,
    }
    container.getBoundingClientRect = () => bounds
    canvas.getBoundingClientRect = () => bounds
    const styleLayers = []
    const indexOf = (id) => styleLayers.findIndex((layer) => layer.id === id)
    return {
        getContainer: () => container,
        getCanvas: () => canvas,
        project: ({ lng, lat }) => ({ x: lng, y: lat }),
        unproject: ({ x, y }) => ({ lng: x, lat: y }),
        dragRotate: { isEnabled: () => true, enable: () => {}, disable: () => {} },
        dragPan: { isEnabled: () => true, enable: () => {}, disable: () => {} },
        doubleClickZoom: { enable: () => {}, disable: () => {} },
        addSource: vi.fn(),
        addLayer: vi.fn((layer) => styleLayers.push(layer)),
        removeLayer: vi.fn((id) => {
            if (indexOf(id) !== -1) styleLayers.splice(indexOf(id), 1)
        }),
        removeSource: vi.fn(),
        getLayer: (id) => styleLayers[indexOf(id)],
        getStyle: () => ({ layers: [...styleLayers] }),
        // To the top without a beforeId, as mapbox-gl and maplibre-gl do.
        moveLayer: vi.fn((id, beforeId) => {
            const [layer] = styleLayers.splice(indexOf(id), 1)
            const at = beforeId === undefined ? styleLayers.length : indexOf(beforeId)
            styleLayers.splice(at, 0, layer)
        }),
        getSource: () => ({ setData: () => {} }),
        setStyle: vi.fn(() => styleLayers.splice(0)),
        off: vi.fn(),
        removeControl: vi.fn(),
        remove: vi.fn(),
        version: '5.8.0',
    }
}

/** An overlay-mode adapter a real terra-draw session can be started on. */
function makeOverlayDrawingAdapter() {
    const adapter = makeAdapter()
    adapter._isOverlayMode = true
    adapter._basemap = makeDrawingBasemap()
    adapter._overlay = { setProps: vi.fn(), finalize: vi.fn() }
    return adapter
}

/** A DOM event stamped as the browser would stamp one made at `timeStamp`. */
function stamped(type, timeStamp) {
    const event = new Event(type)
    Object.defineProperty(event, 'timeStamp', { value: timeStamp })
    return event
}

/**
 * End a drawing session the way a click on the map does, and return the
 * pointerup it ended on. terra-draw commits from inside the pointerup, so the
 * adapter's pointer watch is looking at that very event as the session ends —
 * which is what tells the guard a click of the drawing's is still to come, and
 * which event it will be made from.
 */
function stopOnPointer(adapter, at) {
    const element = adapter._drawEventElement()
    const stop = () => adapter._stopDrawing()
    const up = stamped('pointerup', at)
    element.addEventListener('pointerup', stop)
    element.dispatchEvent(up)
    element.removeEventListener('pointerup', stop)
    return up
}

/** The basemap's double-click zoom handler, reporting the state it is left in. */
function makeDoubleClickZoom(initial = true) {
    let enabled = initial
    return {
        isEnabled: () => enabled,
        enable: () => { enabled = true },
        disable: () => { enabled = false },
    }
}

/** The shapes the adapter registers a terra-draw mode for. */
const DRAW_SHAPES = ['point', 'linestring', 'polygon', 'rectangle', 'circle']

/**
 * Stands in for terra-draw, which disables double-click zoom as it starts a
 * mode, leaves it disabled when the mode stops, and throws when asked for a
 * mode it has none of.
 */
function makeTerraDraw(doubleClickZoom) {
    let started = false
    return {
        get enabled() { return started },
        start: () => { started = true },
        clear: () => {},
        setMode: (mode) => {
            if (!DRAW_SHAPES.includes(mode)) {
                throw new Error('No mode with this name present')
            }
            doubleClickZoom?.disable()
        },
        stop: () => { started = false },
    }
}

test.describe('DeckGLAdapter', () => {
    test.describe('engineType', () => {
        test('is deckgl', () => {
            expect(new DeckGLAdapter().engineType).toBe(MAP_ENGINE.DECKGL)
        })
    })

    test.describe('view state getters', () => {
        test('getZoom returns the current zoom', () => {
            expect(makeAdapter({ zoom: 7 }).getZoom()).toBe(7)
        })

        test('getCenter returns lat and lng from view state', () => {
            expect(makeAdapter().getCenter()).toEqual({ lat: 40, lng: -120 })
        })

        test('getMinZoom and getMaxZoom return defaults before init', () => {
            const adapter = new DeckGLAdapter()
            expect(adapter.getMinZoom()).toBe(0)
            expect(adapter.getMaxZoom()).toBe(20)
        })

        test('getViewState maps internal state to the engine-agnostic shape', () => {
            const state = makeAdapter({ longitude: 10, latitude: 20, zoom: 4 }).getViewState()
            expect(state.center).toEqual({ lat: 20, lng: 10 })
            expect(state.zoom).toBe(4)
            expect(state.bearing).toBe(0)
            expect(state.pitch).toBe(0)
        })
    })

    test.describe('getBounds', () => {
        // Standalone deck derives bounds from the container, so it needs a
        // sized element; the view is deliberately wider than it is tall.
        const boundsFor = (bearing = 0) => {
            const adapter = makeAdapter({ longitude: -95, latitude: 35, zoom: 5 })
            adapter._isOverlayMode = false
            adapter._viewState.bearing = bearing
            adapter._container = { offsetWidth: 800, offsetHeight: 400 }
            return adapter.getBounds()
        }

        test('standalone mode brackets the centre south-west to north-east', () => {
            const b = boundsFor()
            expect(b.southWest.lat).toBeLessThan(35)
            expect(b.northEast.lat).toBeGreaterThan(35)
            expect(b.southWest.lng).toBeLessThan(-95)
            expect(b.northEast.lng).toBeGreaterThan(-95)
        })

        test('standalone mode returns the same envelope rotated half a turn', () => {
            // At bearing 180 the bottom-left pixel unprojects north-east of
            // the top-right one. Reading only those two corners inverts both
            // axes, and every containment test against these bounds then gives
            // the opposite answer.
            const upright = boundsFor()
            const rotated = boundsFor(180)
            expect(rotated.southWest.lat).toBeLessThan(rotated.northEast.lat)
            expect(rotated.southWest.lng).toBeLessThan(rotated.northEast.lng)
            expect(rotated.southWest.lat).toBeCloseTo(upright.southWest.lat, 6)
            expect(rotated.northEast.lat).toBeCloseTo(upright.northEast.lat, 6)
            expect(rotated.southWest.lng).toBeCloseTo(upright.southWest.lng, 6)
            expect(rotated.northEast.lng).toBeCloseTo(upright.northEast.lng, 6)
        })
    })

    test.describe('view state setters', () => {
        test('setZoom updates the zoom', () => {
            const adapter = makeAdapter()
            adapter.setZoom(12)
            expect(adapter.getZoom()).toBe(12)
        })

        test('setCenter updates longitude and latitude', () => {
            const adapter = makeAdapter()
            adapter.setCenter({ lat: 51.5, lng: -0.12 })
            expect(adapter.getCenter()).toEqual({ lat: 51.5, lng: -0.12 })
        })

        test('setCenter accepts a [lat, lng] tuple', () => {
            const adapter = makeAdapter()
            adapter.setCenter([34, -118])
            expect(adapter.getCenter()).toEqual({ lat: 34, lng: -118 })
        })

        test('setView updates both center and zoom', () => {
            const adapter = makeAdapter()
            adapter.setView({ lat: 48.8, lng: 2.35 }, 9)
            expect(adapter.getCenter()).toEqual({ lat: 48.8, lng: 2.35 })
            expect(adapter.getZoom()).toBe(9)
        })

        test('setViewState updates center, zoom, bearing, and pitch', () => {
            const adapter = makeAdapter()
            adapter.setViewState({ center: { lat: 35, lng: 139 }, zoom: 6, bearing: 45, pitch: 30 })
            const state = adapter.getViewState()
            expect(state.center).toEqual({ lat: 35, lng: 139 })
            expect(state.zoom).toBe(6)
            expect(state.bearing).toBe(45)
            expect(state.pitch).toBe(30)
        })
    })

    test.describe('layer management', () => {
        test('hasLayer returns false before any layer is added', () => {
            expect(makeAdapter().hasLayer('anything')).toBe(false)
        })

        test('addLayer makes hasLayer return true by id', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('layer-a'))
            expect(adapter.hasLayer('layer-a')).toBe(true)
        })

        test('hasLayer accepts a layer object', () => {
            const adapter = makeAdapter()
            const layer = makeLayer('layer-b')
            adapter.addLayer(layer)
            expect(adapter.hasLayer(layer)).toBe(true)
        })

        test('getLayers returns all added layers', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('x'))
            adapter.addLayer(makeLayer('y'))
            const ids = adapter.getLayers().map((l) => l.id)
            expect(ids).toContain('x')
            expect(ids).toContain('y')
            expect(ids).toHaveLength(2)
        })

        test('removeLayer by id removes the layer', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('layer-1'))
            adapter.removeLayer('layer-1')
            expect(adapter.hasLayer('layer-1')).toBe(false)
        })

        test('removeLayer by layer object removes the layer', () => {
            const adapter = makeAdapter()
            const layer = makeLayer('layer-2')
            adapter.addLayer(layer)
            adapter.removeLayer(layer)
            expect(adapter.hasLayer('layer-2')).toBe(false)
        })

        test('bringToFront moves the layer to the end of getLayers', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('a'))
            adapter.addLayer(makeLayer('b'))
            adapter.addLayer(makeLayer('c'))
            adapter.bringToFront('a')
            const ids = adapter.getLayers().map((l) => l.id)
            expect(ids[ids.length - 1]).toBe('a')
        })

        test('bringToBack moves the layer to the start of getLayers', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('a'))
            adapter.addLayer(makeLayer('b'))
            adapter.addLayer(makeLayer('c'))
            adapter.bringToBack('c')
            const ids = adapter.getLayers().map((l) => l.id)
            expect(ids[0]).toBe('c')
        })

        test('updateLayer with visible:false keeps layer in registry', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('toggle-layer'))
            adapter.updateLayer('toggle-layer', { visible: false })
            expect(adapter.hasLayer('toggle-layer')).toBe(true)
        })

        test('updateLayer with visible:false sets visible prop on the stored layer', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('toggle-layer'))
            adapter.updateLayer('toggle-layer', { visible: false })
            const stored = adapter.getLayers().find((l) => l.id === 'toggle-layer')
            expect(stored.visible).toBe(false)
        })

        test('addLayer after updateLayer visible:false restores original layer', () => {
            const adapter = makeAdapter()
            const original = makeLayer('toggle-layer')
            adapter.addLayer(original)
            adapter.updateLayer('toggle-layer', { visible: false })
            adapter.addLayer(original)
            const stored = adapter.getLayers().find((l) => l.id === 'toggle-layer')
            expect(stored.visible).toBeUndefined()
        })

        test('updateLayer on unknown id returns undefined without throwing', () => {
            const adapter = makeAdapter()
            expect(adapter.updateLayer('nonexistent', { visible: false })).toBeUndefined()
        })

        test('setLayerOpacity sets opacity on the stored layer', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('opacity-layer'))
            adapter.setLayerOpacity('opacity-layer', 0.4)
            const stored = adapter.getLayers().find((l) => l.id === 'opacity-layer')
            expect(stored.opacity).toBe(0.4)
        })

        test('setLayerOpacity replaces the stored layer and returns nothing', () => {
            const adapter = makeAdapter()
            const original = makeLayer('opacity-layer')
            adapter.addLayer(original)
            expect(adapter.setLayerOpacity(original, 0.25)).toBeUndefined()
            const stored = adapter.getLayers().find((l) => l.id === 'opacity-layer')
            expect(stored.opacity).toBe(0.25)
            expect(stored).not.toBe(original)
            expect(original.opacity).toBeUndefined()
        })

        test('setLayerOpacity accepts 0 rather than treating it as unset', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('opacity-layer'))
            adapter.setLayerOpacity('opacity-layer', 0)
            const stored = adapter.getLayers().find((l) => l.id === 'opacity-layer')
            expect(stored.opacity).toBe(0)
        })

        test('setLayerOpacity is a no-op for a layer the engine does not hold', () => {
            const adapter = makeAdapter()
            const offMap = makeLayer('hidden-layer')
            expect(adapter.setLayerOpacity(offMap, 0.6)).toBeUndefined()
            expect(adapter.hasLayer('hidden-layer')).toBe(false)
        })

        test('setLayerOpacity on an unknown id returns undefined without throwing', () => {
            const adapter = makeAdapter()
            expect(adapter.setLayerOpacity('nonexistent', 0.5)).toBeUndefined()
        })

        test('setLayerOpacity on a non-layer value returns undefined without throwing', () => {
            const adapter = makeAdapter()
            expect(() => adapter.setLayerOpacity(false, 0.5)).not.toThrow()
            expect(adapter.setLayerOpacity(false, 0.5)).toBeUndefined()
        })

        test('setLayerZIndex keeps a layer with no z-index above the ordered stack', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('data-layer'))
            adapter.setLayerZIndex('data-layer', 2)
            adapter.addLayer(makeLayer('aoi:selection'))
            // Unhiding a data layer re-applies its z-index, re-sorting the registry.
            adapter.updateLayer('data-layer', { visible: true })
            adapter.setLayerZIndex('data-layer', 2)
            const ids = adapter.getLayers().map((l) => l.id)
            expect(ids[ids.length - 1]).toBe('aoi:selection')
        })

        test('setLayerZIndex orders layers that have one by ascending z-index', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('top'))
            adapter.addLayer(makeLayer('bottom'))
            adapter.setLayerZIndex('top', 5)
            adapter.setLayerZIndex('bottom', 1)
            expect(adapter.getLayers().map((l) => l.id)).toEqual(['bottom', 'top'])
        })

        test('a re-sort of a startup-ranked stack keeps the ranks ascending and the overlay on top', () => {
            const adapter = makeAdapter()
            // Startup ranks every mission layer as it is added.
            adapter.addLayer(makeLayer('above'))
            adapter.setLayerZIndex('above', 2)
            adapter.addLayer(makeLayer('below'))
            adapter.setLayerZIndex('below', 1)
            adapter.addLayer(makeLayer('aoi:selection'))
            // Unhiding a mission layer re-applies its z-index, re-sorting the registry.
            adapter.setLayerZIndex('above', 2)
            expect(adapter.getLayers().map((l) => l.id)).toEqual([
                'below',
                'above',
                'aoi:selection',
            ])
        })

        // Map_ registers every layer it builds with the active engine, and
        // under this engine it still builds data, image, video and velocity
        // layers with Leaflet. Every sync clones what the engine holds, so
        // one such entry in the registry took the whole map down rather than
        // just the layer that could not be built.
        test('registerLayer declines a layer this engine cannot draw', () => {
            const adapter = makeAdapter()
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

            adapter.registerLayer('velocity', { setOpacity() {} })

            expect(adapter.getLayers()).toHaveLength(0)
            expect(warn).toHaveBeenCalledTimes(1)
            expect(warn.mock.calls[0][0]).toContain('velocity')

            warn.mockRestore()
        })

        test('a re-sort keeps two layers with no z-index in the order they were added', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('mission'))
            adapter.setLayerZIndex('mission', 1)
            adapter.addLayer(makeLayer('aoi:selection'))
            adapter.addLayer(makeLayer('draw:preview'))
            adapter.setLayerZIndex('mission', 1)
            expect(adapter.getLayers().map((l) => l.id)).toEqual([
                'mission',
                'aoi:selection',
                'draw:preview',
            ])
        })

        test('setLayerOrder ranks held layers top first and syncs once', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('a'))
            adapter.addLayer(makeLayer('b'))
            adapter.addLayer(makeLayer('c'))
            const sync = vi.spyOn(adapter, '_syncLayers')
            adapter.setLayerOrder(['c', 'a', 'b'])
            expect(adapter.getLayers().map((l) => l.id)).toEqual(['b', 'a', 'c'])
            expect(sync).toHaveBeenCalledTimes(1)
        })

        test('setLayerOrder skips ids the engine does not hold', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('a'))
            adapter.addLayer(makeLayer('b'))
            adapter.setLayerOrder(['b', 'not-held', 'a'])
            expect(adapter.getLayers().map((l) => l.id)).toEqual(['a', 'b'])
        })

        test('setLayerOrder keeps unranked overlays above the ordered stack', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('aoi:selection'))
            adapter.addLayer(makeLayer('a'))
            adapter.addLayer(makeLayer('b'))
            adapter.setLayerOrder(['b', 'a'])
            expect(adapter.getLayers().map((l) => l.id)).toEqual([
                'a',
                'b',
                'aoi:selection',
            ])
        })

        // A layer handed off after a re-order is ranked by Layers_.layerZIndex,
        // which gives the middle of three the rank 3. It must land in the
        // slot the order gave it, not tie with a neighbour.
        test('setLayerOrder ranks agree with a later per-layer rank', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('a'))
            adapter.addLayer(makeLayer('c'))
            adapter.setLayerOrder(['a', 'b', 'c'])
            adapter.addLayer(makeLayer('b'))
            adapter.setLayerZIndex('b', 3)
            expect(adapter.getLayers().map((l) => l.id)).toEqual(['c', 'b', 'a'])
        })
    })

    test.describe('event system', () => {
        test('emit calls registered handlers with data', () => {
            const adapter = makeAdapter()
            const received = []
            adapter.on('moveend', (data) => received.push(data))
            adapter.emit('moveend', { zoom: 5 })
            expect(received).toHaveLength(1)
            expect(received[0]).toEqual({ zoom: 5 })
        })

        test('off with a handler removes only that handler', () => {
            const adapter = makeAdapter()
            const calls = []
            const h1 = () => calls.push('h1')
            const h2 = () => calls.push('h2')
            adapter.on('test', h1)
            adapter.on('test', h2)
            adapter.off('test', h1)
            adapter.emit('test')
            expect(calls).toEqual(['h2'])
        })

        test('off without a handler removes all handlers for the event', () => {
            const adapter = makeAdapter()
            let fired = false
            adapter.on('test', () => { fired = true })
            adapter.off('test')
            adapter.emit('test')
            expect(fired).toBe(false)
        })

        test('once option fires the handler only once', () => {
            const adapter = makeAdapter()
            let count = 0
            adapter.on('ping', () => count++, { once: true })
            adapter.emit('ping')
            adapter.emit('ping')
            expect(count).toBe(1)
        })
    })

    test.describe('label stacking', () => {
        const LABELS_ID = 'place-labels'
        // The five layers terra-draw's MapLibre adapter registers, in order,
        // at the top of the style; the marker is a symbol layer with no text.
        const TD_LAYERS = [
            { id: 'td-polygon', type: 'fill' },
            { id: 'td-polygon-outline', type: 'line' },
            { id: 'td-linestring', type: 'line' },
            { id: 'td-point', type: 'circle' },
            { id: 'td-point-marker', type: 'symbol', layout: { 'icon-image': 'td-marker' } },
        ]

        function lastSyncedLayers(adapter) {
            const calls = adapter._overlay.setProps.mock.calls
            return calls[calls.length - 1][0].layers
        }

        const TEXT = { 'text-field': '{name}' }

        // A style with the place names on top of its fills, registered so
        // the mock answers getLayer and getStyle for them.
        function withLabelledStyle(adapter, layers = [
            { id: 'water', type: 'fill' },
            { id: LABELS_ID, type: 'symbol', layout: TEXT },
            { id: 'road-labels', type: 'symbol', layout: TEXT },
        ]) {
            layers.forEach((layer) => adapter._basemap.addLayer(layer))
        }
        const styleOrder = (adapter) => adapter._basemap.getStyle().layers.map((l) => l.id)

        test("every deck layer is inserted beneath the style's lowest label; labels already on top stay put", () => {
            const adapter = makeOverlayDrawingAdapter()
            withLabelledStyle(adapter)
            adapter.addLayer(makeLayer('raster'))
            adapter.addLayer(makeLayer('vector'))
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual([LABELS_ID, LABELS_ID])
            expect(adapter._basemap.moveLayer).not.toHaveBeenCalled()
        })

        test('labels drawn below the roads are lifted above them, in order, and the data goes beneath the first', () => {
            const adapter = makeOverlayDrawingAdapter()
            // Carto Voyager's shape: water names, then the roads, then the
            // place names. Liberty's: an icon layer, then buildings, then text.
            withLabelledStyle(adapter, [
                { id: 'waterway_label', type: 'symbol', layout: TEXT },
                { id: 'road_motorway', type: 'line' },
                { id: 'road_one_way_arrow', type: 'symbol', layout: { 'icon-image': 'arrow' } },
                { id: 'building', type: 'fill' },
                { id: 'place_city', type: 'symbol', layout: TEXT },
            ])
            adapter.addLayer(makeLayer('raster'))
            expect(adapter._basemap.moveLayer.mock.calls).toEqual([
                ['waterway_label', undefined],
                ['place_city', undefined],
            ])
            expect(styleOrder(adapter)).toEqual([
                'road_motorway',
                'road_one_way_arrow',
                'building',
                'waterway_label',
                'place_city',
            ])
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual(['waterway_label'])
        })

        test('a border line the style draws above its labels is sunk beneath them, and the data beneath it', () => {
            const adapter = makeOverlayDrawingAdapter()
            // A Mapbox Studio style with a border line placed last, over the names.
            withLabelledStyle(adapter, [
                { id: 'land', type: 'background' },
                { id: 'water', type: 'fill' },
                { id: 'settlement-label', type: 'symbol', layout: TEXT },
                { id: 'state-label', type: 'symbol', layout: TEXT },
                { id: 'country-label', type: 'symbol', layout: TEXT },
                { id: 'Country Border', type: 'line' },
            ])
            adapter.addLayer(makeLayer('raster'))
            expect(styleOrder(adapter)).toEqual([
                'land',
                'water',
                'Country Border',
                'settlement-label',
                'state-label',
                'country-label',
            ])
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual(['Country Border'])

            // The next sync finds the border and labels on top and moves nothing.
            const moves = adapter._basemap.moveLayer.mock.calls.length
            adapter.addLayer(makeLayer('vector'))
            expect(adapter._basemap.moveLayer.mock.calls.length).toBe(moves)
            expect(styleOrder(adapter).slice(-3)).toEqual(['settlement-label', 'state-label', 'country-label'])
        })

        test('border lines are lifted above the ground, beneath the labels, and the data goes beneath them', () => {
            const adapter = makeOverlayDrawingAdapter()
            // Carto's shape: borders low in the style, under the roads.
            withLabelledStyle(adapter, [
                { id: 'water', type: 'fill' },
                { id: 'boundary_3', type: 'line', 'source-layer': 'boundary' },
                { id: 'road_motorway', type: 'line', 'source-layer': 'transportation' },
                { id: 'admin-0-boundary', type: 'line', 'source-layer': 'admin' },
                { id: 'place_city', type: 'symbol', layout: TEXT },
            ])
            adapter.addLayer(makeLayer('raster'))
            expect(styleOrder(adapter)).toEqual([
                'water',
                'road_motorway',
                'boundary_3',
                'admin-0-boundary',
                'place_city',
            ])
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual(['boundary_3'])
        })

        test('a style with borders but no labels anchors the data beneath its borders', () => {
            const adapter = makeOverlayDrawingAdapter()
            withLabelledStyle(adapter, [
                { id: 'boundary_country', type: 'line', 'source-layer': 'boundary' },
                { id: 'water', type: 'fill' },
            ])
            adapter.addLayer(makeLayer('raster'))
            expect(styleOrder(adapter)).toEqual(['water', 'boundary_country'])
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual(['boundary_country'])
        })

        test("Carto's boundaries source layer holds borders, whatever their ids", () => {
            const adapter = makeOverlayDrawingAdapter()
            withLabelledStyle(adapter, [
                { id: 'admin_country', type: 'line', 'source-layer': 'boundaries' },
                { id: 'water', type: 'fill' },
            ])
            adapter.addLayer(makeLayer('raster'))
            expect(styleOrder(adapter)).toEqual(['water', 'admin_country'])
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual(['admin_country'])
        })

        test("borders are lifted beneath terra-draw's layers while a shape is drawn", () => {
            const adapter = makeOverlayDrawingAdapter()
            withLabelledStyle(adapter, [
                { id: 'boundary_3', type: 'line', 'source-layer': 'boundary' },
                { id: 'road', type: 'line' },
            ])
            adapter.enableDrawing('polygon')
            expect(adapter._basemap.moveLayer.mock.calls).toEqual([['boundary_3', 'td-polygon']])
            adapter.addLayer(makeLayer('raster'))
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual(['boundary_3'])
        })

        test('a fill whose id names a border is ground, not a border', () => {
            const adapter = makeOverlayDrawingAdapter()
            withLabelledStyle(adapter, [
                { id: 'water', type: 'fill' },
                { id: 'border_fill', type: 'fill' },
            ])
            adapter.addLayer(makeLayer('raster'))
            expect(adapter._basemap.moveLayer).not.toHaveBeenCalled()
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual([undefined])
        })

        test('a fill on the boundary source layer is ground, not a border', () => {
            const adapter = makeOverlayDrawingAdapter()
            withLabelledStyle(adapter, [
                { id: 'water', type: 'fill' },
                { id: 'admin_areas', type: 'fill', 'source-layer': 'boundary' },
            ])
            adapter.addLayer(makeLayer('raster'))
            expect(adapter._basemap.moveLayer).not.toHaveBeenCalled()
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual([undefined])
        })

        test('an icon-only symbol layer is ground, not a label', () => {
            const adapter = makeOverlayDrawingAdapter()
            withLabelledStyle(adapter, [
                { id: 'water', type: 'fill' },
                { id: 'poi_icons', type: 'symbol', layout: { 'icon-image': 'pin' } },
            ])
            adapter.addLayer(makeLayer('raster'))
            expect(adapter._basemap.moveLayer).not.toHaveBeenCalled()
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual([undefined])
        })

        test('a style built on imports takes the middle slot instead of an anchor', () => {
            const adapter = makeOverlayDrawingAdapter()
            // Mapbox Standard keeps its labels inside the import, unlisted.
            adapter._basemap.getStyle = () => ({ imports: [{ id: 'basemap' }], layers: [] })
            adapter.addLayer(makeLayer('raster'))
            const [layer] = lastSyncedLayers(adapter)
            expect(layer.slot).toBe('middle')
            expect(layer.beforeId).toBeUndefined()
            expect(adapter._basemap.moveLayer).not.toHaveBeenCalled()
        })

        test("labels are lifted beneath terra-draw's layers while a shape is drawn", () => {
            const adapter = makeOverlayDrawingAdapter()
            withLabelledStyle(adapter, [
                { id: 'waterway_label', type: 'symbol', layout: TEXT },
                { id: 'road', type: 'line' },
            ])
            // The first sync runs inside enableDrawing, once terra-draw sits on top.
            adapter.enableDrawing('polygon')
            expect(adapter._basemap.moveLayer.mock.calls).toEqual([['waterway_label', 'td-polygon']])
            adapter.addLayer(makeLayer('raster'))
            expect(styleOrder(adapter).slice(0, 3)).toEqual(['road', 'waterway_label', 'td-polygon'])
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual(['waterway_label'])
        })

        test('a style with no symbol layers leaves the deck layers on top, as before', () => {
            const adapter = makeOverlayDrawingAdapter()
            withLabelledStyle(adapter, [{ id: 'water', type: 'fill' }, { id: 'imagery', type: 'raster' }])
            adapter.addLayer(makeLayer('raster'))
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual([undefined])
        })

        test('the labels anchor still holds while a shape is drawn', () => {
            const adapter = makeOverlayDrawingAdapter()
            withLabelledStyle(adapter)
            adapter.addLayer(makeLayer('raster'))
            adapter.enableDrawing('polygon')
            // terra-draw has now registered its layers above the labels.
            const drawing = adapter._basemap.getStyle().layers.concat(TD_LAYERS)
            adapter._basemap.getStyle = () => ({ layers: drawing })
            adapter.addLayer(makeLayer('mid-draw'))
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual([LABELS_ID, LABELS_ID])
        })

        test("with no labels in the style, terra-draw's layers are not taken for them", () => {
            const adapter = makeOverlayDrawingAdapter()
            withLabelledStyle(adapter, [{ id: 'water', type: 'fill' }])
            adapter.enableDrawing('polygon')
            adapter._basemap.getStyle = () => ({ layers: [{ id: 'water', type: 'fill' }, ...TD_LAYERS] })
            adapter.addLayer(makeLayer('raster'))
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual(['td-polygon'])
        })

        test('a style swap drops the anchor until the new style loads, then anchors on its labels', () => {
            const adapter = makeOverlayDrawingAdapter()
            withLabelledStyle(adapter)
            adapter.addLayer(makeLayer('raster'))
            adapter.setBasemapStyle('https://example.com/other.json')
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual([undefined])
            expect(adapter._overlay.setProps.mock.invocationCallOrder.at(-1)).toBeLessThan(
                adapter._basemap.setStyle.mock.invocationCallOrder[0]
            )
            withLabelledStyle(adapter, [{ id: 'land', type: 'fill' }, { id: 'city-names', type: 'symbol', layout: TEXT }])
            adapter._onBasemapLoad()
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual(['city-names'])
        })
    })

    test.describe('drawing overlay stacking', () => {
        const ANCHOR_ID = 'td-polygon'

        function lastSyncedLayers(adapter) {
            const calls = adapter._overlay.setProps.mock.calls
            return calls[calls.length - 1][0].layers
        }

        test('enableDrawing anchors every deck layer below the terra-draw stack', () => {
            const adapter = makeOverlayDrawingAdapter()
            adapter.addLayer(makeLayer('raster'))
            adapter.addLayer(makeLayer('vector'))
            adapter.enableDrawing('polygon')
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual([
                ANCHOR_ID,
                ANCHOR_ID,
            ])
        })

        test('the anchor id matches the bottom-most layer terra-draw registers', () => {
            const adapter = makeOverlayDrawingAdapter()
            adapter.enableDrawing('polygon')
            expect(adapter._basemap.addLayer.mock.calls[0][0].id).toBe('td-polygon')
        })

        test('layers added mid-draw are anchored too', () => {
            const adapter = makeOverlayDrawingAdapter()
            adapter.enableDrawing('rectangle')
            adapter.addLayer(makeLayer('added-mid-draw'))
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual([ANCHOR_ID])
        })

        test('no anchor is stamped while the terra-draw layers are out of the style', () => {
            const adapter = makeOverlayDrawingAdapter()
            adapter.addLayer(makeLayer('raster'))
            adapter.enableDrawing('polygon')
            adapter._basemap.getLayer = () => undefined
            adapter.addLayer(makeLayer('added-after-wipe'))
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual([
                undefined,
                undefined,
            ])
        })

        test('setBasemapStyle drops the anchor before the swap wipes the terra-draw layers', () => {
            const adapter = makeOverlayDrawingAdapter()
            adapter.addLayer(makeLayer('raster'))
            adapter.enableDrawing('polygon')
            adapter.setBasemapStyle('https://example.com/style.json')
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual([undefined])
            expect(adapter._overlay.setProps.mock.invocationCallOrder.at(-1)).toBeLessThan(
                adapter._basemap.setStyle.mock.invocationCallOrder[0]
            )
        })

        test('setBasemapStyle cancels the live drawing session', () => {
            const adapter = makeOverlayDrawingAdapter()
            const cancels = []
            adapter.on('drawcancel', (e) => cancels.push(e))
            adapter.enableDrawing('polygon')
            adapter.setBasemapStyle('https://example.com/style.json')
            expect(adapter.isDrawing()).toBe(false)
            expect(cancels).toEqual([{ shape: 'polygon' }])
        })

        test('destroy cancels the live drawing session', () => {
            const adapter = makeOverlayDrawingAdapter()
            const cancels = []
            adapter.on('drawcancel', (e) => cancels.push(e))
            adapter.enableDrawing('polygon')
            adapter.destroy()
            expect(cancels).toEqual([{ shape: 'polygon' }])
        })

        test('disableDrawing drops the anchor', () => {
            const adapter = makeOverlayDrawingAdapter()
            adapter.addLayer(makeLayer('raster'))
            adapter.enableDrawing('polygon')
            adapter.disableDrawing()
            expect(lastSyncedLayers(adapter).map((l) => l.beforeId)).toEqual([undefined])
        })

        test('the layer registry keeps the original un-anchored instances', () => {
            const adapter = makeOverlayDrawingAdapter()
            const original = makeLayer('raster')
            adapter.addLayer(original)
            adapter.enableDrawing('polygon')
            expect(adapter.getLayers()[0]).toBe(original)
        })
    })

    test.describe('captureScreenshot', () => {
        test('overlay mode reads the canvas inside the render event after triggerRepaint', async () => {
            const adapter = makeAdapter()
            let inRenderFrame = false
            let renderHandler = null
            const blob = new Blob(['deckgl'], { type: 'image/png' })
            const canvas = {
                width: 256,
                height: 128,
                toBlob: (callback, type) => {
                    expect(type).toBe('image/png')
                    // Only valid during the render event, before the browser
                    // presents (and clears) the drawing buffer.
                    callback(inRenderFrame ? blob : null)
                },
            }
            adapter._isOverlayMode = true
            adapter._basemap = {
                once: (type, handler) => {
                    expect(type).toBe('render')
                    renderHandler = handler
                },
                triggerRepaint: () => {
                    // Simulate the frame the repaint schedules: the map draws,
                    // fires 'render' while the buffer still holds pixels, then
                    // the buffer is cleared on present.
                    inRenderFrame = true
                    renderHandler()
                    inRenderFrame = false
                },
                getCanvas: () => canvas,
            }

            const result = await adapter.captureScreenshot()
            expect(result).toEqual({
                blob,
                mimeType: 'image/png',
                extension: 'png',
                width: 256,
                height: 128,
            })
        })

        test('overlay mode rejects when toBlob returns null during the render event', async () => {
            const adapter = makeAdapter()
            let renderHandler = null
            adapter._isOverlayMode = true
            adapter._basemap = {
                once: (_type, handler) => { renderHandler = handler },
                triggerRepaint: () => renderHandler(),
                getCanvas: () => ({
                    width: 256,
                    height: 128,
                    toBlob: (callback) => callback(null),
                }),
            }

            await expect(adapter.captureScreenshot()).rejects.toThrow(/toBlob returned null/)
        })

        test('overlay mode rejects after the timeout if the render event never fires', async () => {
            vi.useFakeTimers()
            try {
                const adapter = makeAdapter()
                let repainted = false
                let armedHandler = null
                const removed = []
                adapter._isOverlayMode = true
                adapter._basemap = {
                    once: (type, handler) => { armedHandler = handler },
                    off: (type, handler) => { removed.push({ type, handler }) },
                    triggerRepaint: () => { repainted = true },
                    getCanvas: () => ({
                        width: 256,
                        height: 128,
                        toBlob: () => {},
                    }),
                }

                const capture = adapter.captureScreenshot()
                const assertion = expect(capture).rejects.toThrow(/timed out/)
                vi.advanceTimersByTime(3000)
                await assertion
                expect(repainted).toBe(true)
                // The timeout must unhook the pending render listener, or a
                // timed-out capture leaves it armed to fire on a later render.
                expect(removed).toEqual([
                    { type: 'render', handler: armedHandler },
                ])
            } finally {
                vi.useRealTimers()
            }
        })

        test('standalone mode redraws deck and reads its canvas', async () => {
            const adapter = makeAdapter()
            let redrawArg = null
            const blob = new Blob(['standalone'], { type: 'image/png' })
            adapter._isOverlayMode = false
            adapter._deck = {
                redraw: (reason) => { redrawArg = reason },
                getCanvas: () => ({
                    width: 300,
                    height: 200,
                    toBlob: (callback, type) => {
                        expect(type).toBe('image/png')
                        callback(blob)
                    },
                }),
            }

            const result = await adapter.captureScreenshot()
            expect(redrawArg).toBe('screenshot')
            expect(result).toEqual({
                blob,
                mimeType: 'image/png',
                extension: 'png',
                width: 300,
                height: 200,
            })
        })

        test('rejects when there is no active map to capture', async () => {
            const adapter = makeAdapter()
            adapter._isOverlayMode = false
            adapter._deck = null
            await expect(adapter.captureScreenshot()).rejects.toThrow(/no active map/)
        })
    })

    // Under the deck.gl engine MMGIS still builds `data`, `image`, `video` and
    // `velocity` layers as native Leaflet objects, and callers hand every
    // registry entry to the active engine. Such an object has no deck `id`, so
    // addLayer files it under `undefined`, and no `clone`, which the layer sync
    // calls on every entry it mounts.
    test.describe('queryRenderedFeatures', () => {
        const hit = {
            picked: true,
            object: { type: 'Feature', properties: { name: 'a' } },
            layer: { id: 'l1' },
            coordinate: [2, 1],
            x: 10,
            y: 20,
        }

        test('picks through the overlay on a basemap', () => {
            const adapter = makeAdapter()
            adapter._isOverlayMode = true
            adapter._overlay = { pickObject: vi.fn(() => hit), pickMultipleObjects: vi.fn() }

            const results = adapter.queryRenderedFeatures({ x: 10, y: 20 })

            expect(adapter._overlay.pickObject).toHaveBeenCalledWith({
                x: 10, y: 20, radius: 1, layerIds: undefined,
            })
            expect(results).toHaveLength(1)
            expect(results[0].layerId).toBe('l1')
        })

        test('a point query with a radius returns every feature within it', () => {
            const adapter = makeAdapter()
            adapter._isOverlayMode = false
            adapter._deck = { pickObject: vi.fn(), pickMultipleObjects: vi.fn(() => [hit, hit]) }

            const results = adapter.queryRenderedFeatures({ x: 10, y: 20 }, { radius: 30, layers: ['l1'] })

            expect(adapter._deck.pickMultipleObjects).toHaveBeenCalledWith({
                x: 10, y: 20, radius: 30, layerIds: ['l1'],
            })
            expect(adapter._deck.pickObject).not.toHaveBeenCalled()
            expect(results).toHaveLength(2)
        })
    })

    test.describe('movePopup', () => {
        test('re-anchors the open popup without reopening it', () => {
            const adapter = makeAdapter()
            const popup = { setLngLat: vi.fn(), remove: vi.fn() }
            adapter._popup = popup

            adapter.movePopup({ lat: 1, lng: 2 })

            expect(popup.setLngLat).toHaveBeenCalledWith([2, 1])
            expect(popup.remove).not.toHaveBeenCalled()
        })

        test('is a no-op with no popup open', () => {
            const adapter = makeAdapter()
            adapter._popup = null
            expect(() => adapter.movePopup({ lat: 1, lng: 2 })).not.toThrow()
        })
    })

    test.describe('a registry entry that is not a deck layer', () => {
        function makeStandaloneAdapter() {
            const adapter = makeAdapter()
            adapter._isOverlayMode = false
            adapter._deck = { setProps: vi.fn() }
            return adapter
        }

        // A Leaflet tile layer's opacity surface — enough shape to be mistaken
        // for a registry entry, with none of a deck layer's.
        const makeLeafletish = () => ({
            opacity: null,
            setOpacity(o) { this.opacity = o },
        })

        test('is accepted by addLayer without throwing', () => {
            const adapter = makeStandaloneAdapter()
            expect(() => adapter.addLayer(makeLeafletish())).not.toThrow()
        })

        test('is left out of the layers handed to deck', () => {
            const adapter = makeStandaloneAdapter()
            adapter.addLayer(makeLayer('l1'))
            adapter.addLayer(makeLeafletish())

            const sent = adapter._deck.setProps.mock.calls.at(-1)[0].layers
            expect(sent.map((l) => l.id)).toEqual(['l1'])
        })

        test('is left out of the layers handed to an interleaved overlay', () => {
            const adapter = makeAdapter()
            adapter._isOverlayMode = true
            adapter._overlay = { setProps: vi.fn(), finalize: vi.fn() }
            adapter.addLayer(makeLayer('l1'))
            adapter.addLayer(makeLeafletish())

            const sent = adapter._overlay.setProps.mock.calls.at(-1)[0].layers
            expect(sent.map((l) => l.id)).toEqual(['l1'])
        })
    })

    test.describe('drawing', () => {
        // A session started the way a plugin starts one, on a stand-in for
        // terra-draw: enableDrawing is what wires the pointer watch and the
        // guard to the canvas terra-draw would listen on. The canvas is in the
        // page because an event only reaches a window listener from a node
        // that is in it.
        function makeSessionAdapter(shape, { doubleClickZoom } = {}) {
            const adapter = makeAdapter()
            const canvas = document.createElement('canvas')
            document.body.appendChild(canvas)
            adapter._isOverlayMode = true
            adapter._basemap = { getCanvas: () => canvas, doubleClickZoom }
            adapter._terraDraw = makeTerraDraw(doubleClickZoom)
            adapter.enableDrawing(shape)
            return { adapter, canvas }
        }

        function makeDrawingAdapter({ finishes }) {
            const { adapter, canvas } = makeSessionAdapter('polygon')
            const keys = []
            canvas.addEventListener('keyup', (e) => {
                keys.push(e.key)
                // terra-draw ends the session synchronously when it commits.
                if (finishes) adapter._drawingShape = null
            })
            return { adapter, keys }
        }

        // A terra-draw mode acts on a keyup only when the key matches its
        // configured keyEvents, so let the real bindings decide the commit.
        function makeKeyBoundAdapter(shape) {
            const { adapter, canvas } = makeSessionAdapter(shape)
            const keyEvents = drawModeKeyEvents(shape)
            canvas.addEventListener('keyup', (e) => {
                if (e.key === keyEvents.finish) adapter._drawingShape = null
            })
            return adapter
        }

        test('finishDrawing commits through the element terra-draw listens on', () => {
            const { adapter, keys } = makeDrawingAdapter({ finishes: true })
            expect(adapter.finishDrawing()).toBe(true)
            expect(keys).toEqual(['Enter'])
        })

        test('finishDrawing leaves an unfinishable drawing in progress', () => {
            const { adapter } = makeDrawingAdapter({ finishes: false })
            let cancelled = false
            adapter.on('drawcancel', () => { cancelled = true })
            expect(adapter.finishDrawing()).toBe(false)
            expect(cancelled).toBe(false)
            expect(adapter.isDrawing()).toBe(true)
        })

        test('finishDrawing is a no-op with no session', () => {
            expect(makeAdapter().finishDrawing()).toBe(false)
        })

        // With one click placed, a rectangle spans no area and a circle has
        // the mode's minimum radius, and neither shape has a finish key to
        // commit that with.
        test('Enter cannot finish a one-click rectangle or circle', () => {
            for (const shape of ['rectangle', 'circle']) {
                const adapter = makeKeyBoundAdapter(shape)
                expect(adapter.finishDrawing()).toBe(false)
                expect(adapter.isDrawing()).toBe(true)
            }
        })

        test('Enter still finishes the click-per-vertex shapes', () => {
            for (const shape of ['polygon', 'linestring']) {
                expect(makeKeyBoundAdapter(shape).finishDrawing()).toBe(true)
            }
        })

        // With the map focused, the user's real Enter reaches terra-draw on top
        // of the plugin that already asked to finish. The session is over by
        // then, so the adapter sends nothing a second time — and terra-draw's
        // own close() bails on a mode it has already finished.
        test('finishing again after the session ended dispatches nothing', () => {
            const { adapter, keys } = makeDrawingAdapter({ finishes: true })
            expect(adapter.finishDrawing()).toBe(true)
            expect(adapter.finishDrawing()).toBe(false)
            expect(keys).toEqual(['Enter'])
        })

        // A deck pick, whose `coordinate` is in [lng, lat] order.
        const pickAt = (lng, lat) => ({ coordinate: [lng, lat], x: 12, y: 34 })

        // The input event deck hands `onClick` alongside the pick. Its
        // `srcEvent` is the DOM event the click was recognised from: for
        // deck's own recognizers, the pointerup object itself.
        const clickFrom = (srcEvent) => ({ srcEvent })

        // deck reports a click through its `click` recognizer, which waits for
        // a double-click to fail before it fires, so the click terra-draw
        // committed the shape on arrives long after the session it ended — with
        // `_drawingShape` already null, so that guard is no longer looking.
        // Reporting it hands every consumer a map click the user never made,
        // one that would dismiss the popup a plugin opened from the
        // `drawcomplete` that came first.
        test('the click a drawing ended on is not reported as a map click', () => {
            const { adapter } = makeSessionAdapter('rectangle')
            const clicks = []
            const picks = []
            adapter.on('click', (e) => clicks.push(e.latlng))
            adapter.onFeatureClick((result) => picks.push(result))

            // terra-draw commits on pointerup, and the adapter ends the session
            // there and then — this is what deck calls afterwards, made from
            // that very pointerup.
            const up = stopOnPointer(adapter, 1000)
            adapter._onPointerClick(pickAt(-120, 40), clickFrom(up))

            expect(clicks).toEqual([])
            expect(picks).toEqual([])
        })

        // How late deck delivers that click is not the guard's to know: the
        // recognizer's timer runs as late as the main thread lets it, and a
        // `drawcomplete` handler that renders something heavy holds it up well
        // past any window measured on the clock. The click is still made from
        // the pointerup the session ended on, whenever it lands.
        test('the click a drawing ended on is not reported however late deck delivers it', () => {
            vi.useFakeTimers()
            try {
                const { adapter } = makeSessionAdapter('rectangle')
                const clicks = []
                adapter.on('click', (e) => clicks.push(e.latlng))

                const up = stopOnPointer(adapter, 1000)
                vi.advanceTimersByTime(5000)
                adapter._onPointerClick(pickAt(-120, 40), clickFrom(up))

                expect(clicks).toEqual([])
            } finally {
                vi.useRealTimers()
            }
        })

        // A click need not be the pointerup object itself to be the drawing's.
        // One the browser stamped with that pointerup — the native click the
        // overlaid overlay forwards inside a MapLibre event — was released
        // before the drawing's gesture was over, however late it is delivered.
        test('a click stamped with the finishing pointerup is not reported however late it lands', () => {
            vi.useFakeTimers()
            try {
                const { adapter } = makeSessionAdapter('rectangle')
                const clicks = []
                adapter.on('click', (e) => clicks.push(e.latlng))

                stopOnPointer(adapter, 1000)
                vi.advanceTimersByTime(5000)
                adapter._onPointerClick(
                    pickAt(-120, 40),
                    clickFrom({ originalEvent: stamped('click', 1000) })
                )

                expect(clicks).toEqual([])
            } finally {
                vi.useRealTimers()
            }
        })

        // A pointer that goes down more than a tap interval after the finish is
        // too late to be the second tap of a double-click that ended the
        // drawing, so it is the user's own next gesture, and the click made
        // from its pointerup is theirs.
        test('the click that starts the next gesture is still reported', () => {
            const { adapter, canvas } = makeSessionAdapter('rectangle')
            const clicks = []
            adapter.on('click', (e) => clicks.push(e.latlng))

            stopOnPointer(adapter, 1000)
            canvas.dispatchEvent(stamped('pointerdown', 1400))
            const up = stamped('pointerup', 1450)
            canvas.dispatchEvent(up)
            adapter._onPointerClick(pickAt(-120, 40), clickFrom(up))

            expect(clicks).toEqual([{ lat: 40, lng: -120 }])
        })

        // The user's next gesture can begin while deck is still holding the
        // drawing's click. Both land after it, each made from its own pointerup.
        test('the drawing\'s click and the user\'s are told apart by source, not order', () => {
            const { adapter, canvas } = makeSessionAdapter('rectangle')
            const clicks = []
            adapter.on('click', (e) => clicks.push(e.latlng))

            const finish = stopOnPointer(adapter, 1000)
            canvas.dispatchEvent(stamped('pointerdown', 1400))
            const next = stamped('pointerup', 1450)
            canvas.dispatchEvent(next)
            adapter._onPointerClick(pickAt(-120, 40), clickFrom(finish))
            adapter._onPointerClick(pickAt(-121, 41), clickFrom(next))

            expect(clicks).toEqual([{ lat: 41, lng: -121 }])
        })

        // Finishing on a double-click is trained behaviour, and one of the two
        // taps is not the one the session ends on: `point` commits on the
        // first, the click-per-vertex modes on the last. deck maps `dblclick`
        // onto `onClick` alongside `click` (@deck.gl/core EVENT_HANDLERS), from
        // the second tap's pointerup — after a pointerdown that a horizon read
        // alone would take as proof of a new gesture.
        test('the double-click a drawing ended on is not reported as a map click', () => {
            const { adapter, canvas } = makeSessionAdapter('rectangle')
            const clicks = []
            const picks = []
            adapter.on('click', (e) => clicks.push(e.latlng))
            adapter.onFeatureClick((result) => picks.push(result))

            // Tap 1's pointerup is where terra-draw commits; the guard's own
            // listeners only go on from here, so that pointerup is not one of
            // the events it sees.
            stopOnPointer(adapter, 1000)

            // Tap 2, inside the tap interval that makes the pair a double-click.
            canvas.dispatchEvent(stamped('pointerdown', 1150))
            const up = stamped('pointerup', 1200)
            canvas.dispatchEvent(up)

            // The recognizer's click, made from the second tap.
            adapter._onPointerClick(pickAt(-120, 40), clickFrom(up))

            expect(clicks).toEqual([])
            expect(picks).toEqual([])
        })

        // A third tap is the user's, even one pressed within an interval of the
        // second: the drawing's clicks run to where their gesture began.
        test('a third tap after a double-click finish is reported', () => {
            const { adapter, canvas } = makeSessionAdapter('rectangle')
            const clicks = []
            adapter.on('click', (e) => clicks.push(e.latlng))

            stopOnPointer(adapter, 1000)
            canvas.dispatchEvent(stamped('pointerdown', 1150))
            const second = stamped('pointerup', 1200)
            canvas.dispatchEvent(second)
            canvas.dispatchEvent(stamped('pointerdown', 1400))
            const third = stamped('pointerup', 1440)
            canvas.dispatchEvent(third)
            adapter._onPointerClick(pickAt(-120, 40), clickFrom(second))
            adapter._onPointerClick(pickAt(-121, 41), clickFrom(third))

            expect(clicks).toEqual([{ lat: 41, lng: -121 }])
        })

        // The click a finishing gesture was covered for does not always come:
        // a pointerup deck reads as the end of a drag produces none. Nothing is
        // left absorbing — the user's next click is stamped past the horizon.
        test('a finish that produced no click leaves the user\'s next one reported', () => {
            const { adapter } = makeSessionAdapter('rectangle')
            const clicks = []
            adapter.on('click', (e) => clicks.push(e.latlng))

            stopOnPointer(adapter, 1000)
            adapter._onPointerClick(pickAt(-120, 40), clickFrom(stamped('pointerup', 1300)))

            expect(clicks).toEqual([{ lat: 40, lng: -120 }])
        })

        // A click that came from no DOM event was no gesture of the drawing's.
        test('a click with no source event is reported', () => {
            const { adapter } = makeSessionAdapter('rectangle')
            const clicks = []
            adapter.on('click', (e) => clicks.push(e.latlng))

            stopOnPointer(adapter, 1000)
            adapter._onPointerClick(pickAt(-120, 40))

            expect(clicks).toEqual([{ lat: 40, lng: -120 }])
        })

        // terra-draw leaves double-click zoom disabled when the mode stops, so
        // the guard is what gives it back — and giving it back the moment the
        // session ends would let the second click of a double-click finish
        // zoom the map. It waits out as long as the browser may still make a
        // double-click of the gesture.
        test('double-click zoom comes back once the finish hold passes', () => {
            vi.useFakeTimers()
            try {
                const zoom = makeDoubleClickZoom()
                const { adapter } = makeSessionAdapter('rectangle', { doubleClickZoom: zoom })
                expect(zoom.isEnabled()).toBe(false)

                stopOnPointer(adapter, 1000)
                expect(zoom.isEnabled()).toBe(false)

                vi.advanceTimersByTime(600)
                expect(zoom.isEnabled()).toBe(true)
            } finally {
                vi.useRealTimers()
            }
        })

        // `map:enableDrawing` takes its shape straight off the bus, so a plugin
        // can ask for one no mode was registered for. terra-draw throws on the
        // lookup, with double-click zoom already taken for a session that will
        // never end to give it back — and with its listeners already back on
        // the canvas, routed to whichever mode the failed one was replacing.
        // Left running, that mode draws under the cursor of a map whose
        // adapter reports no drawing at all.
        test('leaves nothing running when the mode fails to start', () => {
            const zoom = makeDoubleClickZoom()
            const { adapter } = makeSessionAdapter('rectangle', { doubleClickZoom: zoom })

            expect(() => adapter.enableDrawing('freehand')).toThrow()

            expect(zoom.isEnabled()).toBe(true)
            expect(adapter._terraDraw.enabled).toBe(false)
            expect(adapter.isDrawing()).toBe(false)
        })

        // Stopping a live session is a cancel whoever asked for the stop, so a
        // plugin switching shape mid-drawing hears the drawing it replaced end
        // before the one it asked for begins.
        test('switching shape cancels the old session before starting the new', () => {
            const { adapter } = makeSessionAdapter('polygon')
            const events = []
            adapter.on('drawstart', (e) => events.push(['drawstart', e.shape]))
            adapter.on('drawcancel', (e) => events.push(['drawcancel', e.shape]))

            adapter.enableDrawing('rectangle')

            expect(events).toEqual([
                ['drawcancel', 'polygon'],
                ['drawstart', 'rectangle'],
            ])
            expect(adapter.isDrawing()).toBe(true)
        })

        // The switch cancels the running session before it asks for the new
        // mode, so a shape the engine has no mode for leaves the cancel
        // standing with no `drawstart` behind it.
        test('a failed shape switch cancels and starts nothing', () => {
            const { adapter } = makeSessionAdapter('polygon')
            const events = []
            adapter.on('drawstart', (e) => events.push(['drawstart', e.shape]))
            adapter.on('drawcancel', (e) => events.push(['drawcancel', e.shape]))

            expect(() => adapter.enableDrawing('freehand')).toThrow()

            expect(events).toEqual([['drawcancel', 'polygon']])
            expect(adapter.isDrawing()).toBe(false)
        })

        // A plugin ending the drawing from its own panel — a Finish button, a
        // tab, a shape picker — ends it on a pointer that never touched the
        // map, and no click of the drawing's is on its way. The click the user
        // makes next is theirs from the first one.
        test('a session a plugin ended from its panel does not swallow the next click', () => {
            const { adapter } = makeSessionAdapter('polygon')
            const clicks = []
            adapter.on('click', (e) => clicks.push(e.latlng))
            const button = document.createElement('button')
            document.body.appendChild(button)

            button.dispatchEvent(stamped('pointerdown', 1000))
            button.dispatchEvent(stamped('pointerup', 1000))
            adapter.disableDrawing()
            adapter._onPointerClick(pickAt(-120, 40), clickFrom(stamped('click', 1100)))

            expect(clicks).toEqual([{ lat: 40, lng: -120 }])
        })

        test('disableDrawing emits drawcancel once', () => {
            const { adapter } = makeDrawingAdapter({ finishes: false })
            const shapes = []
            adapter.on('drawcancel', (e) => shapes.push(e.shape))
            adapter.disableDrawing()
            adapter.disableDrawing()
            expect(shapes).toEqual(['polygon'])
        })
    })

    // Which clicks a finish leaves behind is not something terra-draw says: it
    // emits `finish` from inside whatever event it is reacting to, and the
    // pointer that placed the last vertex may be a separate event again. These
    // drive real terra-draw sessions, so the answer comes from the events the
    // way it does on a real map.
    test.describe('drawing - the clicks a finish leaves behind', () => {
        const pointer = (canvas, type, x, y) => {
            const event = new PointerEvent(type, {
                clientX: x,
                clientY: y,
                bubbles: true,
                isPrimary: true,
            })
            canvas.dispatchEvent(event)
            return event
        }

        /** A two-vertex linestring, one click short of a finish. */
        const drawLine = (adapter, canvas) => {
            adapter.enableDrawing('linestring')
            pointer(canvas, 'pointerdown', 10, 10)
            pointer(canvas, 'pointerup', 10, 10)
            pointer(canvas, 'pointermove', 50, 50)
            pointer(canvas, 'pointerdown', 50, 50)
            return pointer(canvas, 'pointerup', 50, 50)
        }

        // A deck pick, whose `coordinate` is in [lng, lat] order.
        const pickAt = (lng, lat) => ({ coordinate: [lng, lat], x: 12, y: 34 })

        // The input event deck hands `onClick`, made from `pointerup`.
        const clickFrom = (pointerup) => ({ srcEvent: pointerup })

        // Point mode commits on the pointerup of the click that places it, and
        // deck reports that click a tap interval later — with the session over.
        test('the click a shape was finished on is not reported', () => {
            const adapter = makeOverlayDrawingAdapter()
            const canvas = adapter._basemap.getCanvas()
            const finished = []
            const clicks = []
            adapter.on('drawcomplete', (e) => finished.push(e))
            adapter.on('click', (e) => clicks.push(e.latlng))

            adapter.enableDrawing('point')
            pointer(canvas, 'pointerdown', 10, 10)
            const up = pointer(canvas, 'pointerup', 10, 10)
            adapter._onPointerClick(pickAt(-120, 40), clickFrom(up))

            expect(finished).toHaveLength(1)
            expect(clicks).toEqual([])
        })

        // Enter finishes from a keyup, but deck is still holding the click that
        // placed the last vertex: it holds every one a tap interval to see
        // whether a double-click is coming. That click lands with the session
        // over, and reporting it would dismiss whatever a plugin opened from
        // the `drawcomplete` the key produced a moment earlier.
        test('the last vertex click deck still holds when Enter finishes is covered', () => {
            vi.useFakeTimers()
            try {
                const adapter = makeOverlayDrawingAdapter()
                const canvas = adapter._basemap.getCanvas()
                const finished = []
                const clicks = []
                adapter.on('drawcomplete', (e) => finished.push(e))
                adapter.on('click', (e) => clicks.push(e.latlng))

                const lastVertex = drawLine(adapter, canvas)
                vi.advanceTimersByTime(100)
                canvas.dispatchEvent(
                    new KeyboardEvent('keyup', { key: 'Enter', bubbles: true })
                )

                // deck's recognizer, a tap interval after that last pointerup,
                // hands over the click it made from it.
                vi.advanceTimersByTime(200)
                adapter._onPointerClick(pickAt(-120, 40), clickFrom(lastVertex))

                expect(finished).toHaveLength(1)
                expect(clicks).toEqual([])
            } finally {
                vi.useRealTimers()
            }
        })

        // Enter used the way it usually is — the shape read back, then the key
        // — comes with the last vertex click long delivered, so there is
        // nothing left to cover and the user's next click is theirs.
        test('a shape finished on Enter with the pointer idle leaves the guard out of the way', () => {
            vi.useFakeTimers()
            try {
                const adapter = makeOverlayDrawingAdapter()
                const canvas = adapter._basemap.getCanvas()
                const finished = []
                const clicks = []
                adapter.on('drawcomplete', (e) => finished.push(e))
                adapter.on('click', (e) => clicks.push(e.latlng))

                drawLine(adapter, canvas)
                vi.advanceTimersByTime(400)
                canvas.dispatchEvent(
                    new KeyboardEvent('keyup', { key: 'Enter', bubbles: true })
                )

                expect(finished).toHaveLength(1)

                // The user's own next click, deck reporting it an interval
                // after the gesture as always.
                pointer(canvas, 'pointerdown', 80, 80)
                const up = pointer(canvas, 'pointerup', 80, 80)
                vi.advanceTimersByTime(300)
                adapter._onPointerClick(pickAt(-120, 40), clickFrom(up))

                expect(clicks).toEqual([{ lat: 40, lng: -120 }])
            } finally {
                vi.useRealTimers()
            }
        })
    })

    // The props the engine is constructed with are where the adapter's handlers
    // are connected to deck's input. Calling those handlers directly, as the
    // tests above do, says nothing about which function deck ends up calling,
    // and each mode wires its own copy.
    test.describe('constructed engine props', () => {
        const CONTAINER_ID = 'deckgl-init'
        const MAPLIBRE_BASEMAP = {
            provider: 'maplibre',
            style: 'https://example.com/style.json',
        }

        // A deck pick, whose `coordinate` is in [lng, lat] order.
        const pickAt = (lng, lat) => ({ coordinate: [lng, lat], x: 12, y: 34 })

        // Run the real init() path and hand back the props of whichever engine
        // it built: deck's own in standalone mode, the MapboxOverlay's in
        // overlay mode.
        function initAdapter(basemap) {
            constructed.deck.length = 0
            constructed.overlay.length = 0
            let container = document.getElementById(CONTAINER_ID)
            if (!container) {
                container = document.createElement('div')
                container.id = CONTAINER_ID
                document.body.appendChild(container)
            }
            const adapter = new DeckGLAdapter()
            adapter.init({
                containerId: CONTAINER_ID,
                center: { lat: 40, lng: -120 },
                zoom: 5,
                ...(basemap ? { basemap } : {}),
            })
            return {
                adapter,
                props: basemap ? constructed.overlay[0] : constructed.deck[0],
            }
        }

        test("overlay mode re-anchors on the new style's labels when style.load fires after a swap", () => {
            const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
            const map = adapter._basemap
            map.getLayer = (id) => ({ id })
            map.setStyle = vi.fn()
            map.getStyle = () => ({
                layers: [{ id: 'water', type: 'fill' }, { id: 'place-labels', type: 'symbol', layout: { 'text-field': '{name}' } }],
            })
            adapter._overlay.setProps = vi.fn()
            const anchors = () =>
                adapter._overlay.setProps.mock.calls.at(-1)[0].layers.map((l) => l.beforeId)

            adapter.addLayer(makeLayer('raster'))
            expect(anchors()).toEqual(['place-labels'])

            adapter.setBasemapStyle('https://example.com/other.json')
            expect(anchors()).toEqual([undefined])

            // The new style has its own label layer; the map announces it
            // with style.load, not load, which fired once at start.
            map.getStyle = () => ({
                layers: [{ id: 'land', type: 'fill' }, { id: 'city-names', type: 'symbol', layout: { 'text-field': '{name}' } }],
            })
            map._on.filter(([type]) => type === 'style.load').forEach(([, handler]) => handler())
            expect(anchors()).toEqual(['city-names'])
        })

        test.describe('basemap layer visibility', () => {
            const STYLE = {
                layers: [
                    { id: 'water', type: 'fill' },
                    { id: 'admin-0-boundary', type: 'line' },
                    { id: 'admin-0-label', type: 'symbol', layout: { 'text-field': '{name}' } },
                ],
            }
            const visibility = (map) => (map._layout ?? []).map(([id, , value]) => [id, value])
            const fireStyleLoad = (map) =>
                map._on.filter(([type]) => type === 'style.load').forEach(([, handler]) => handler())

            test('hides and shows only the named layers', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const map = adapter._basemap
                map.getLayer = (id) => ({ id })
                map.getStyle = () => STYLE
                expect(adapter.getBasemapLayerVisible('admin-0-boundary')).toBe(true)

                expect(adapter.setBasemapLayersVisible(['admin-0-boundary'], false)).toBe(true)
                expect(visibility(map)).toEqual([['admin-0-boundary', 'none']])
                expect(adapter.getBasemapLayerVisible('admin-0-boundary')).toBe(false)
                expect(adapter.getBasemapLayerVisible('admin-0-label')).toBe(true)

                adapter.setBasemapLayersVisible(['admin-0-boundary'], true)
                expect(visibility(map).at(-1)).toEqual(['admin-0-boundary', 'visible'])
                expect(adapter.getBasemapLayerVisible('admin-0-boundary')).toBe(true)
            })

            test('skips ids the style lacks, warning once per style', () => {
                const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const map = adapter._basemap
                map.setStyle = vi.fn()
                map.getLayer = (id) => (id === 'admin-0-label' ? { id } : undefined)
                adapter.setBasemapLayersVisible(['admin-0-label', 'not-in-style'], false)
                adapter.setBasemapLayersVisible(['admin-0-label', 'not-in-style'], true)
                expect(visibility(map)).toEqual([
                    ['admin-0-label', 'none'],
                    ['admin-0-label', 'visible'],
                ])
                const missing = () => warn.mock.calls.filter(([m]) => m.includes('"not-in-style"'))
                expect(missing()).toHaveLength(1)

                // A new style is checked afresh.
                adapter.setBasemapStyle('https://example.com/other.json')
                map._on.filter(([type]) => type === 'style.load').forEach(([, handler]) => handler())
                expect(missing()).toHaveLength(2)
                warn.mockRestore()
            })

            test('a new style gets the choice again on style.load', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const map = adapter._basemap
                map.getLayer = (id) => ({ id })
                map.setStyle = vi.fn()
                map.getStyle = () => STYLE
                adapter.setBasemapLayersVisible(['admin-0-label'], false)
                map._layout.length = 0

                adapter.setBasemapStyle('https://example.com/other.json')
                expect(visibility(map)).toEqual([])

                fireStyleLoad(map)
                expect(visibility(map)).toEqual([['admin-0-label', 'none']])
            })

            test('a layer the style hides itself stays hidden when its group comes back, and reads as off', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const map = adapter._basemap
                map.getLayer = (id) => ({ id })
                map.getStyle = () => ({
                    layers: [
                        { id: 'place-labels', type: 'symbol' },
                        { id: 'place-labels-alt', type: 'symbol', layout: { visibility: 'none' } },
                    ],
                })
                const ids = ['place-labels', 'place-labels-alt']
                adapter.setBasemapLayersVisible(ids, false)
                adapter.setBasemapLayersVisible(ids, true)
                expect(visibility(map)).toEqual([
                    ['place-labels', 'none'],
                    ['place-labels', 'visible'],
                ])
                expect(adapter.getBasemapLayerVisible('place-labels')).toBe(true)
                expect(adapter.getBasemapLayerVisible('place-labels-alt')).toBe(false)
            })

            test('hiding twice and showing once brings the layer back', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const map = adapter._basemap
                map.getLayer = (id) => ({ id })
                map.getStyle = () => STYLE
                adapter.setBasemapLayersVisible(['admin-0-label'], false)
                adapter.setBasemapLayersVisible(['admin-0-label'], false)
                adapter.setBasemapLayersVisible(['admin-0-label'], true)
                expect(visibility(map)).toEqual([
                    ['admin-0-label', 'none'],
                    ['admin-0-label', 'visible'],
                ])
            })

            test('showing again after a swap touches only layers the new style has', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const map = adapter._basemap
                map.setStyle = vi.fn()
                map.getStyle = () => STYLE
                map.getLayer = (id) => ({ id })
                vi.spyOn(console, 'warn').mockImplementation(() => {})
                adapter.setBasemapLayersVisible(['admin-0-label', 'city-names'], false)
                adapter.setBasemapStyle('https://example.com/other.json')
                map._layout.length = 0
                map.getStyle = () => ({ layers: [{ id: 'city-names', type: 'symbol' }] })
                map.getLayer = (id) => (id === 'city-names' ? { id } : undefined)
                fireStyleLoad(map)
                expect(visibility(map)).toEqual([['city-names', 'none']])
                map._layout.length = 0

                adapter.setBasemapLayersVisible(['admin-0-label', 'city-names'], true)
                expect(visibility(map)).toEqual([['city-names', 'visible']])
                console.warn.mockRestore()
            })

            // The old Labels toggle hid every symbol layer, terra-draw's
            // marker included, so it skipped `td-*` ids. Groups name their
            // layers, so a drawing's layers are touched only if a config
            // names them, and no guard is needed.
            test("a group toggled during a drawing leaves terra-draw's marker alone", () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const map = adapter._basemap
                map.getLayer = (id) => ({ id })
                map.getStyle = () => ({
                    layers: STYLE.layers.concat([
                        { id: 'td-point-marker', type: 'symbol', layout: { 'icon-image': 'td-marker' } },
                    ]),
                })
                adapter.setBasemapLayersVisible(['admin-0-label'], false)
                adapter.setBasemapLayersVisible(['admin-0-label'], true)
                expect(visibility(map).map(([id]) => id)).not.toContain('td-point-marker')
            })

            test('tells listeners when a toggle or a new style may change what shows', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const map = adapter._basemap
                map.getLayer = (id) => ({ id })
                map.setStyle = vi.fn()
                const heard = vi.fn()
                adapter.on('basemaplayers', heard)

                adapter.setBasemapLayersVisible(['admin-0-label'], false)
                expect(heard).toHaveBeenCalledTimes(1)
                adapter.setBasemapStyle('https://example.com/other.json')
                expect(heard).toHaveBeenCalledTimes(1)
                fireStyleLoad(map)
                expect(heard).toHaveBeenCalledTimes(2)
            })

            test('nothing toggled asks nothing of a new style', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const map = adapter._basemap
                map.getLayer = (id) => ({ id })
                map.getStyle = () => STYLE
                fireStyleLoad(map)
                expect(visibility(map)).toEqual([])
            })

            test('side-by-side panes follow the main map', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                adapter._basemap.getLayer = (id) => ({ id })
                const pane = {
                    _layout: [],
                    getLayer: (id) => ({ id }),
                    setLayoutProperty(id, name, value) {
                        pane._layout.push([id, name, value])
                    },
                }
                adapter._sbsPanes = [{ map: pane }, { map: null }]

                adapter.setBasemapLayersVisible(['admin-0-label'], false)
                expect(visibility(pane)).toEqual([['admin-0-label', 'none']])
            })

            // A pane loads on its own clock: its style.load can land while the
            // main map is still swapping, and the main map's load does not
            // revisit the pane.
            test('a pane whose style loads before the main map still gets the choice', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const map = adapter._basemap
                map.getLayer = (id) => ({ id })
                map.setStyle = vi.fn()
                const pane = { div: document.createElement('div'), mapDiv: null, map: null }
                adapter._buildPaneBasemap(pane)
                adapter._sbsPanes = [pane, { map: null }]
                pane.map.getLayer = (id) => ({ id })
                pane.map.setStyle = vi.fn()
                fireStyleLoad(pane.map)
                adapter.setBasemapLayersVisible(['admin-0-label'], false)
                expect(visibility(pane.map)).toEqual([['admin-0-label', 'none']])

                adapter.setBasemapStyle('https://example.com/other.json')
                pane.map._layout.length = 0
                fireStyleLoad(pane.map)
                expect(adapter._styleSwapping).toBe(true)
                expect(visibility(pane.map)).toEqual([['admin-0-label', 'none']])
            })

            test('a pane still loading is left alone until its style arrives', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                adapter._basemap.getLayer = (id) => ({ id })
                const pane = { div: document.createElement('div'), mapDiv: null, map: null }
                adapter._buildPaneBasemap(pane)
                adapter._sbsPanes = [pane, { map: null }]
                pane.map.getLayer = (id) => ({ id })

                adapter.setBasemapLayersVisible(['admin-0-label'], false)
                expect(visibility(pane.map)).toEqual([])
                fireStyleLoad(pane.map)
                expect(visibility(pane.map)).toEqual([['admin-0-label', 'none']])
            })

            // A style that fails to download fires only `error`, never
            // style.load; the pane must not wait for it forever.
            test('a pane whose style fails to load still takes later toggles', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                adapter._basemap.getLayer = (id) => ({ id })
                const pane = { div: document.createElement('div'), mapDiv: null, map: null }
                adapter._buildPaneBasemap(pane)
                adapter._sbsPanes = [pane, { map: null }]
                pane.map.getLayer = (id) => ({ id })

                pane.map._on.filter(([type]) => type === 'error').forEach(([, handler]) => handler())
                adapter.setBasemapLayersVisible(['admin-0-label'], false)
                expect(visibility(pane.map)).toEqual([['admin-0-label', 'none']])
            })

            test('standalone mode has no basemap to toggle and says so', () => {
                const { adapter } = initAdapter(null)
                expect(adapter.setBasemapLayersVisible(['admin-0-label'], false)).toBe(false)
                expect(adapter.getBasemapLayerVisible('admin-0-label')).toBe(true)
            })

            test('says whether the current style has a layer', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                adapter._basemap.getLayer = (id) => (id === 'admin-0-label' ? { id } : undefined)
                expect(adapter.hasBasemapLayer('admin-0-label')).toBe(true)
                expect(adapter.hasBasemapLayer('not-in-style')).toBe(false)
                expect(initAdapter(null).adapter.hasBasemapLayer('admin-0-label')).toBe(false)
            })

            // Mid-swap the answer is unknown; it reads as present so groups
            // do not vanish and come back, and style.load settles it.
            test('reads every layer as present while a style swap is in flight', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const map = adapter._basemap
                map.setStyle = vi.fn()
                map.getLayer = () => undefined
                adapter.setBasemapStyle('https://example.com/other.json')
                expect(adapter.hasBasemapLayer('admin-0-label')).toBe(true)

                fireStyleLoad(map)
                expect(adapter.hasBasemapLayer('admin-0-label')).toBe(false)
            })

            // Core's view of the groups, as Map_ builds it from the adapter.
            // A toggle covers every id in the group, so a group whose ids
            // span styles reads the same on each.
            test('groups hide on a style without their layers and hold their choice across styles', () => {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const map = adapter._basemap
                map.setStyle = vi.fn()
                const styleA = new Set(['admin-0-boundary', 'admin-0-label'])
                const styleB = new Set(['water', 'place-label'])
                const styleC = new Set(['land'])
                const useStyle = (layers) => (map.getLayer = (id) => (layers.has(id) ? { id } : undefined))
                const swapTo = (url, layers) => {
                    map._layout.length = 0
                    adapter.setBasemapStyle(url)
                    useStyle(layers)
                    fireStyleLoad(map)
                }
                const tree = parseBasemapGroups([
                    { name: 'Borders', layers: ['admin-0-boundary'] },
                    { name: 'Labels', layers: ['admin-0-label', 'place-label'] },
                ])
                const groups = () =>
                    basemapGroupStates(
                        tree,
                        (id) => adapter.getBasemapLayerVisible(id),
                        (id) => adapter.hasBasemapLayer(id)
                    ).map((g) => [g.id, g.state])
                vi.spyOn(console, 'warn').mockImplementation(() => {})

                useStyle(styleA)
                adapter.setBasemapLayersVisible(tree[1].layers, false)
                expect(groups()).toEqual([
                    ['Borders', 'on'],
                    ['Labels', 'off'],
                ])

                // Style B's label layer was never shown with Labels off.
                swapTo('https://example.com/b.json', styleB)
                expect(groups()).toEqual([['Labels', 'off']])
                expect(visibility(map)).toEqual([['place-label', 'none']])

                swapTo('https://example.com/c.json', styleC)
                expect(groups()).toEqual([])

                swapTo('https://example.com/a.json', styleA)
                expect(groups()).toEqual([
                    ['Borders', 'on'],
                    ['Labels', 'off'],
                ])
                expect(visibility(map)).toEqual([['admin-0-label', 'none']])
                console.warn.mockRestore()
            })

            test.describe('force-hidden basemap layers', () => {
                const RICH_STYLE = {
                    layers: [
                        { id: 'water', type: 'fill' },
                        { id: 'road-primary', type: 'line' },
                        { id: 'admin-1-boundary', type: 'line' },
                        { id: 'city-label', type: 'symbol' },
                        { id: 'unlisted-label', type: 'symbol' },
                        { id: 'td-point-marker', type: 'symbol' },
                    ],
                }
                const withStyle = (map, style = RICH_STYLE) => {
                    map.getLayer = (id) => style.layers.find((l) => l.id === id)
                    map.getStyle = () => style
                }

                test('hides the ids on the main map, skipping ids the style lacks', () => {
                    const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                    const map = adapter._basemap
                    withStyle(map)

                    adapter.setBasemapForceHidden(['admin-1-boundary', 'unlisted-label', 'nope'])

                    expect(visibility(map)).toEqual([
                        ['admin-1-boundary', 'none'],
                        ['unlisted-label', 'none'],
                    ])
                    expect(adapter.getBasemapLayerVisible('unlisted-label')).toBe(false)
                    expect(adapter.getBasemapLayerVisible('city-label')).toBe(true)
                })

                test('does not emit basemaplayers', () => {
                    const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                    withStyle(adapter._basemap)
                    const heard = vi.fn()
                    adapter.on('basemaplayers', heard)

                    adapter.setBasemapForceHidden(['unlisted-label'])

                    expect(heard).not.toHaveBeenCalled()
                })

                test('a checkbox cannot reveal a force-hidden layer', () => {
                    const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                    const map = adapter._basemap
                    withStyle(map)
                    adapter.setBasemapForceHidden(['unlisted-label'])
                    const before = visibility(map).length

                    adapter.setBasemapLayersVisible(['unlisted-label'], true)

                    expect(visibility(map)).toHaveLength(before)
                    expect(adapter.getBasemapLayerVisible('unlisted-label')).toBe(false)
                })

                test('a checkbox still toggles a layer that is not force-hidden', () => {
                    const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                    const map = adapter._basemap
                    withStyle(map)
                    adapter.setBasemapForceHidden(['unlisted-label'])
                    const before = visibility(map).length

                    adapter.setBasemapLayersVisible(['city-label'], false)
                    adapter.setBasemapLayersVisible(['city-label'], true)

                    expect(visibility(map).slice(before)).toEqual([
                        ['city-label', 'none'],
                        ['city-label', 'visible'],
                    ])
                })

                test('clearing the set brings the layers back, but not one the style hid itself', () => {
                    const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                    const map = adapter._basemap
                    withStyle(map, {
                        layers: [
                            ...RICH_STYLE.layers,
                            { id: 'alt-label', type: 'symbol', layout: { visibility: 'none' } },
                        ],
                    })
                    map.getLayoutProperty = (id) => (id === 'alt-label' ? 'none' : undefined)

                    adapter.setBasemapForceHidden([])
                    expect(visibility(map)).toEqual([])

                    adapter.setBasemapForceHidden(['unlisted-label', 'alt-label'])
                    expect(visibility(map)).toEqual([['unlisted-label', 'none']])
                    map._layout.length = 0

                    adapter.setBasemapForceHidden([])
                    expect(visibility(map)).toEqual([['unlisted-label', 'visible']])
                })

                test('a pane gets the same treatment on load and on update', () => {
                    const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                    withStyle(adapter._basemap)
                    const pane = { div: document.createElement('div'), mapDiv: null, map: null }
                    adapter._buildPaneBasemap(pane)
                    adapter._sbsPanes = [pane, { map: null }]
                    withStyle(pane.map)

                    adapter.setBasemapForceHidden(['unlisted-label'])
                    expect(visibility(pane.map)).toEqual([])

                    fireStyleLoad(pane.map)
                    expect(visibility(pane.map)).toEqual([['unlisted-label', 'none']])

                    pane.map._layout.length = 0
                    adapter.setBasemapForceHidden([])
                    expect(visibility(pane.map)).toEqual([['unlisted-label', 'visible']])
                })

                test('the ids carry over a style switch and apply on load', () => {
                    const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                    const map = adapter._basemap
                    map.setStyle = vi.fn()
                    withStyle(map)

                    adapter.setBasemapForceHidden(['unlisted-label', 'new-label'])
                    adapter.setBasemapStyle('https://example.com/other.json')
                    map._layout.length = 0

                    withStyle(map, {
                        layers: [
                            { id: 'road', type: 'line' },
                            { id: 'new-label', type: 'symbol' },
                        ],
                    })
                    fireStyleLoad(map)

                    expect(visibility(map)).toEqual([['new-label', 'none']])
                })
            })

            test.describe('getBasemapStyleLayers', () => {
                const STYLE = {
                    layers: [
                        { id: 'water', type: 'fill', paint: {} },
                        { id: 'city-label', type: 'symbol' },
                        { id: 'td-point-marker', type: 'symbol' },
                    ],
                }

                test('returns id and type, leaving out TerraDraw layers', () => {
                    const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                    adapter._basemap.getStyle = () => STYLE

                    expect(adapter.getBasemapStyleLayers()).toEqual([
                        { id: 'water', type: 'fill' },
                        { id: 'city-label', type: 'symbol' },
                    ])
                })

                test('is null while a style swap is in flight', () => {
                    const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                    adapter._basemap.setStyle = vi.fn()
                    adapter._basemap.getStyle = () => STYLE

                    adapter.setBasemapStyle('https://example.com/other.json')

                    expect(adapter.getBasemapStyleLayers()).toBeNull()
                })

                test('is null when the style cannot be read', () => {
                    const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                    adapter._basemap.getStyle = () => {
                        throw new Error('Style is not done loading')
                    }

                    expect(adapter.getBasemapStyleLayers()).toBeNull()
                })
            })
        })

        // maplibre diffs a new style against the current one and announces
        // nothing when nothing changed, and only an error when the style
        // could not be fetched; neither fires style.load.
        test('re-picking the active style swaps nothing and keeps the anchor', () => {
            const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
            const map = adapter._basemap
            map.getLayer = (id) => ({ id })
            map.setStyle = vi.fn()
            map.getStyle = () => ({
                layers: [{ id: 'water', type: 'fill' }, { id: 'place-labels', type: 'symbol', layout: { 'text-field': '{name}' } }],
            })
            adapter._overlay.setProps = vi.fn()
            const anchors = () =>
                adapter._overlay.setProps.mock.calls.at(-1)[0].layers.map((l) => l.beforeId)

            adapter.addLayer(makeLayer('raster'))
            expect(adapter.setBasemapStyle(MAPLIBRE_BASEMAP.style)).toBe(true)
            expect(map.setStyle).not.toHaveBeenCalled()
            expect(anchors()).toEqual(['place-labels'])
        })

        test('a style that fails to download ends the swap', () => {
            const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
            const map = adapter._basemap
            map.getLayer = (id) => ({ id })
            map.setStyle = vi.fn()
            map.getStyle = () => ({
                layers: [{ id: 'water', type: 'fill' }, { id: 'place-labels', type: 'symbol', layout: { 'text-field': '{name}' } }],
            })
            adapter._overlay.setProps = vi.fn()
            const anchors = () =>
                adapter._overlay.setProps.mock.calls.at(-1)[0].layers.map((l) => l.beforeId)

            adapter.addLayer(makeLayer('raster'))
            adapter.setBasemapStyle('https://example.com/missing.json')
            expect(anchors()).toEqual([undefined])

            map._on.filter(([type]) => type === 'error').forEach(([, handler]) => handler())
            expect(anchors()).toEqual(['place-labels'])
        })

        test('re-picking a style that failed to download tries it again', () => {
            const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
            const map = adapter._basemap
            map.setStyle = vi.fn()

            adapter.setBasemapStyle('https://example.com/missing.json')
            map._on.filter(([type]) => type === 'error').forEach(([, handler]) => handler())
            adapter.setBasemapStyle('https://example.com/missing.json')
            expect(map.setStyle).toHaveBeenCalledTimes(2)
        })

        test('an error outside a swap changes nothing', () => {
            const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
            const map = adapter._basemap
            adapter._overlay.setProps = vi.fn()
            adapter.addLayer(makeLayer('raster'))
            const calls = adapter._overlay.setProps.mock.calls.length

            map._on.filter(([type]) => type === 'error').forEach(([, handler]) => handler())
            expect(adapter._overlay.setProps.mock.calls.length).toBe(calls)
        })

        for (const [mode, basemap] of [
            ['standalone', null],
            ['overlay', MAPLIBRE_BASEMAP],
        ]) {
            test(`${mode} mode shows a pointer over a pickable feature, a grab elsewhere`, () => {
                const { props } = initAdapter(basemap)
                expect(props.getCursor({ isDragging: false, isHovering: true })).toBe('pointer')
                expect(props.getCursor({ isDragging: false, isHovering: false })).toBe('grab')
                expect(props.getCursor({ isDragging: true, isHovering: true })).toBe('grabbing')
            })

            test(`${mode} mode reports the clicks deck picks`, () => {
                const { adapter, props } = initAdapter(basemap)
                const clicks = []
                const picks = []
                adapter.on('click', (e) => clicks.push(e.latlng))
                adapter.onFeatureClick((result) => picks.push(result))

                props.onClick(pickAt(-120, 40))

                expect(clicks).toEqual([{ lat: 40, lng: -120 }])
                expect(picks).toHaveLength(1)
            })

            test(`${mode} mode holds back the clicks a drawing takes as vertices`, () => {
                const { adapter, props } = initAdapter(basemap)
                const clicks = []
                const picks = []
                adapter.on('click', (e) => clicks.push(e.latlng))
                adapter.onFeatureClick((result) => picks.push(result))
                adapter._drawingShape = 'polygon'

                props.onClick(pickAt(-120, 40))

                expect(clicks).toEqual([])
                expect(picks).toEqual([])
            })
        }
    })

    test.describe('popups', () => {
        const CONTAINER_ID = 'deckgl-popup'
        const MAPLIBRE_BASEMAP = {
            provider: 'maplibre',
            style: 'https://example.com/style.json',
        }

        // The real init() path, so the popup class under test is the one the
        // adapter resolved from the basemap's own module.
        function initAdapter(basemap) {
            constructed.popup.length = 0
            if (!document.getElementById(CONTAINER_ID)) {
                const container = document.createElement('div')
                container.id = CONTAINER_ID
                document.body.appendChild(container)
            }
            const adapter = new DeckGLAdapter()
            // Returned for the mapbox branch, whose dynamic import makes it a
            // promise; the other branches return nothing.
            const ready = adapter.init({
                containerId: CONTAINER_ID,
                center: { lat: 40, lng: -120 },
                zoom: 5,
                ...(basemap ? { basemap } : {}),
            })
            return { adapter, ready }
        }

        const makeCard = () => document.createElement('div')

        /**
         * Put the draw-end click guard into the hold it takes after a
         * drawing's last gesture, when the click that ended the drawing is
         * still to come.
         */
        function holdDrawEndClick(adapter) {
            const element = document.createElement('div')
            document.body.appendChild(element)
            adapter._drawEndClick.arm(stamped('pointerup', 1000), element)
        }

        test('an open asked for while the draw-end click is still coming waits for it', () => {
            vi.useFakeTimers()
            try {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                holdDrawEndClick(adapter)

                adapter.showPopup({ lat: 40, lng: -120 }, makeCard())
                expect(constructed.popup[0].adds).toBe(0)

                vi.runAllTimers()

                expect(constructed.popup[0].adds).toBe(1)
                expect(constructed.popup[0].map).toBe(adapter.getBasemap())
            } finally {
                vi.useRealTimers()
            }
        })

        test('hiding while an open is waiting cancels it', () => {
            vi.useFakeTimers()
            try {
                const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
                const onClose = vi.fn()
                holdDrawEndClick(adapter)

                adapter.showPopup({ lat: 40, lng: -120 }, makeCard(), onClose)
                adapter.hidePopup()
                vi.runAllTimers()

                expect(constructed.popup[0].adds).toBe(0)
                expect(onClose).not.toHaveBeenCalled()
            } finally {
                vi.useRealTimers()
            }
        })

        test('opens a popup on the basemap holding the element, className and maxWidth its only options', () => {
            const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
            const card = makeCard()

            adapter.showPopup({ lat: 40, lng: -120 }, card)

            const popup = constructed.popup[0]
            expect(popup.options).toEqual({
                className: 'mmgis-map-popup',
                maxWidth: 'none',
            })
            expect(popup.lngLat).toEqual([-120, 40])
            expect(popup.content).toBe(card)
            expect(popup.map).toBe(adapter.getBasemap())
        })

        test('anchors a [lat, lng] tuple at [lat, lng]', () => {
            const { adapter } = initAdapter(MAPLIBRE_BASEMAP)

            adapter.showPopup([40, -120], makeCard())

            expect(constructed.popup[0].lngLat).toEqual([-120, 40])
        })

        test('hiding removes the popup and is not reported as a close', () => {
            const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
            const onClose = vi.fn()

            adapter.showPopup({ lat: 40, lng: -120 }, makeCard(), onClose)
            adapter.hidePopup()

            expect(constructed.popup[0].removes).toBe(1)
            expect(onClose).not.toHaveBeenCalled()
        })

        test('a second card replaces the first, whose close is not reported', () => {
            const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
            const onFirstClose = vi.fn()

            adapter.showPopup({ lat: 40, lng: -120 }, makeCard(), onFirstClose)
            adapter.showPopup({ lat: 41, lng: -121 }, makeCard(), vi.fn())

            expect(constructed.popup[0].removes).toBe(1)
            expect(constructed.popup[1].map).toBe(adapter.getBasemap())
            expect(onFirstClose).not.toHaveBeenCalled()
        })

        test('a close the basemap made is reported once', () => {
            const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
            const onClose = vi.fn()

            adapter.showPopup({ lat: 40, lng: -120 }, makeCard(), onClose)
            constructed.popup[0].remove()

            expect(onClose).toHaveBeenCalledTimes(1)
        })

        test('a close arriving from a popup already let go is not reported', () => {
            const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
            const onFirstClose = vi.fn()

            adapter.showPopup({ lat: 40, lng: -120 }, makeCard(), onFirstClose)
            adapter.showPopup({ lat: 41, lng: -121 }, makeCard(), vi.fn())
            constructed.popup[0].remove()

            expect(onFirstClose).not.toHaveBeenCalled()
        })

        test('destroying the engine is not reported as a close', () => {
            const { adapter } = initAdapter(MAPLIBRE_BASEMAP)
            const onClose = vi.fn()

            adapter.showPopup({ lat: 40, lng: -120 }, makeCard(), onClose)
            adapter.destroy()

            expect(constructed.popup[0].removes).toBe(1)
            expect(onClose).not.toHaveBeenCalled()
        })

        test('a map with no basemap refuses, saying a popup needs one', () => {
            const { adapter } = initAdapter(null)

            expect(() => adapter.showPopup({ lat: 40, lng: -120 }, makeCard()))
                .toThrow(/requires a basemap/)
        })

        test('a basemap module with no Popup still opens the map, and only showPopup refuses', async () => {
            const { adapter, ready } = initAdapter({
                provider: 'mapbox',
                style: 'https://example.com/style.json',
            })
            await ready

            expect(adapter.getBasemap()).not.toBeNull()
            expect(() => adapter.showPopup({ lat: 40, lng: -120 }, makeCard()))
                .toThrow(/requires a basemap with a Popup class/)
        })

        test('a mapbox basemap reads its token from the module, which each switch sets', async () => {
            const mapboxgl = (await import('mapbox-gl')).default
            const { adapter, ready } = initAdapter({
                provider: 'mapbox',
                style: 'mapbox://styles/u/a',
                accessToken: 'pk.boot',
            })
            await ready

            expect(adapter.getBasemap().options.accessToken).toBeUndefined()
            expect(mapboxgl.accessToken).toBe('pk.boot')

            adapter.setBasemapStyle('mapbox://styles/u/b', 'pk.other')
            expect(mapboxgl.accessToken).toBe('pk.other')
        })
    })

    test.describe('destroy', () => {
        test('clears all layers', () => {
            const adapter = makeAdapter()
            adapter.addLayer(makeLayer('x'))
            adapter.destroy()
            expect(adapter.getLayers()).toHaveLength(0)
        })

        test('clears event listeners so handlers no longer fire', () => {
            const adapter = makeAdapter()
            let fired = false
            adapter.on('test', () => { fired = true })
            adapter.destroy()
            adapter.emit('test')
            expect(fired).toBe(false)
        })
    })

    // deck.gl asks for a shown layer's tiles only after its request wait.
    test.describe('showing a layer that tracks its requests', () => {
        beforeEach(() => vi.useFakeTimers())
        afterEach(() => vi.useRealTimers())

        test('counts it as loading through the wait, and only on the way to shown', () => {
            const adapter = makeAdapter()
            const done = vi.fn()
            const trackRequest = vi.fn(() => done)
            adapter._layers.set(
                'tiles',
                makeLayer('tiles', { props: { visible: false, trackRequest } })
            )

            adapter.setLayerVisibility('tiles', true)
            expect(trackRequest).toHaveBeenCalledTimes(1)
            vi.advanceTimersByTime(299)
            expect(done).not.toHaveBeenCalled()
            vi.advanceTimersByTime(1)
            expect(done).toHaveBeenCalledTimes(1)

            adapter._layers.set(
                'tiles',
                makeLayer('tiles', { props: { visible: true, trackRequest } })
            )
            adapter.setLayerVisibility('tiles', true)
            adapter.setLayerVisibility('tiles', false)
            expect(trackRequest).toHaveBeenCalledTimes(1)
        })
    })
})
