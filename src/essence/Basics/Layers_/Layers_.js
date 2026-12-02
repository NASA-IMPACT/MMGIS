// Holds all layer data
import { isStaticBuild } from '../../../pre/capabilities'
import { compileLegendStyle } from './LegendStyle'
import {
    compileColorBy,
    colorByColormapName,
    loadColormapRamp,
    readsColorBy,
} from './ColorBy'
import F_ from '../Formulae_/Formulae_'
import Description from '../../Ancillary/Description'
import Search from '../../Ancillary/Search'
import Attributions from '../../Ancillary/Attributions'
import CursorInfo from '../../Ancillary/CursorInfo'
import ToolController_ from '../../Basics/ToolController_/ToolController_'
import ServiceUrls from '../ServiceUrls/ServiceUrls'
import {
    fetchLayerRunSource,
    applyRunSelection,
    leadAt,
} from '../TimeControl_/layerRunSource'
import {
    resolveTemporalExtent,
    parseISODuration,
    periodAnchorOf,
    takesPeriodWindow,
} from '../TimeControl_/layerTimePolicy'
import { fetchLayerExtentSource } from '../TimeControl_/layerExtentSource'
import {
    isRasterTileLayerType,
    MAP_ENGINE,
    toCanonicalLayerType,
} from '../MapEngines/types/engine'
import {
    getActiveTileLevel,
    getTileLevelUrl,
    resolveTileLayerSource,
} from './tileLayerSource'
import {
    buildTileUrlOptions,
    cogSourceType,
    hasCogColormap,
    shouldUseDeckRaster,
    supportsCogTransform,
} from './tileUrlUtils'
import {
    evaluateLayerDataCoverage,
    isCoverageGated,
    isSameCoverage,
} from '../TimeControl_/layerDataCoverage'
import { buildLayerLegend } from './legend/buildLayerLegend'
import {
    listColormaps,
    lookupColormapColors,
} from '../Colormaps/resolveColormapColors'
import {
    getBaseColormapName,
    isReversedColormap,
} from '../Colormaps/colormapNaming'
import { NO_LEGEND } from './legend/types'
import { detached } from '../../mmgisAPI/providers/_shared'
import { bbox } from '@turf/turf'
import $ from 'jquery'

// Provider cleanup functions for re-initialization
let _providerCleanups = []

// Layer name -> its tile requests in flight and how its requests have fared
// since its load verdict last started over. A layer's removal drops its
// record, so requests from before it cannot count against a layer added back
// under the same name.
const layerRequests = {}

// Layer name -> whether the tiles it has in view hold any data ('data' or
// 'empty'), for a layer whose engine can tell. Absent where it cannot.
const layerViewData = {}

// Layers told to reload whose health is forgotten once they request something.
const forgetOnRequest = new Set()

const newRequestTally = () => ({ loaded: 0, empty: {}, failed: {} })

const sameCounts = (a, b) =>
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((key) => a[key] === b[key])

// Whether two load-health records say the same thing.
const sameLoadStatus = (a, b) =>
    a.status === b.status &&
    a.message === b.message &&
    a.inView === b.inView &&
    (a.summary == null) === (b.summary == null) &&
    (a.summary == null ||
        (a.summary.loaded === b.summary.loaded &&
            sameCounts(a.summary.empty, b.summary.empty) &&
            sameCounts(a.summary.failed, b.summary.failed)))

// Adds one request's outcome to a tally. A request without one is not counted.
function countRequest(tally, outcome, reason) {
    if (outcome === 'ok') tally.loaded += 1
    else if (outcome === 'empty' || outcome === 'error') {
        const counts = outcome === 'empty' ? tally.empty : tally.failed
        const key = reason ?? 'unknown'
        counts[key] = (counts[key] ?? 0) + 1
    }
}

// How long a layer with no requests left still reads as loading. An engine
// that aborts one set of tiles issues the next a moment later, and the gap
// between them is not the layer going idle.
const LOADING_IDLE_GRACE_MS = 100

// Resolved at call time so an open-ended "now" is fresh on every ask.
// `interval` is the layer's parsed `time.interval` (a Duration), or null
// when it declares none or an unparseable one — a plugin reads the cadence
// without parsing ISO-8601 durations itself. `periodAnchor` is where the
// layer's requested periods step from, or null when it requests none.
const temporalExtentFor = (uuid) => {
    const layer = L_.layers.data[uuid]
    const time = layer?.time
    const interval =
        time?.interval != null && time.interval !== ''
            ? parseISODuration(String(time.interval).trim())
            : null
    const periodAnchor = takesPeriodWindow(layer) ? periodAnchorOf(time) : null
    return { ...resolveTemporalExtent(time), interval, periodAnchor }
}

const runsFor = (uuid) => {
    const time = L_.layers.data[uuid]?.time
    const runs = time?.runs
    if (!runs || !Array.isArray(runs.list) || runs.list.length === 0) return null
    return {
        runs: [...runs.list],
        selected: runs.selected ?? null,
        step: runs.step || 'PT1H',
        leadRange: runs.leadRange ?? null,
        lead: leadAt(runs, time.end),
    }
}

/**
 * Canonical layer types whose deck.gl builders read the legend as a style
 * specification. Others carry a legend purely for display. Membership is
 * tested through toCanonicalLayerType, which folds each deck.gl class name
 * onto its MMGIS type.
 */
const LEGEND_STYLED = new Set(['vector', 'vectortile'])

/**
 * What a layer's COG colormap supports: whether it has one to draw a legend
 * ramp from, and whether that ramp can be changed at runtime.
 *
 * The two answers differ — an `image` layer colours its pixels from a COG
 * colormap but bakes it in at construction — so they are reported separately
 * rather than collapsed into one verdict.
 *
 * @param {string} uuid - A key of `L_.layers.data`.
 * @returns {{hasColormap: boolean, canChangeColormap: boolean}}
 */
function cogCapabilitiesFor(uuid) {
    const layerObj = L_.layers.data[uuid]
    // A vector layer coloured by a colormap is restyled on the client, so its
    // ramp and bounds can always change.
    if (colorByColormapLayer(layerObj))
        return { hasColormap: true, canChangeColormap: true }
    // The source before URL resolution, matching resolveTileLayerSource's
    // pick. Resolving in full would build TiTiler and STAC URLs this verdict
    // never reads.
    const sourceUrl =
        getTileLevelUrl(getActiveTileLevel(layerObj || {})) || layerObj?.url
    // A deckRaster layer changes its colormap by rebuilding the layer rather
    // than recompiling a tile URL, so it qualifies without a service-prefixed
    // source — which is what supportsCogTransform requires.
    const deckRaster = shouldUseDeckRaster(
        L_.Map_?.engine?.engineType,
        cogSourceType(sourceUrl),
        layerObj || {}
    )
    return {
        hasColormap: hasCogColormap(layerObj),
        canChangeColormap:
            supportsCogTransform(layerObj, sourceUrl) || deckRaster,
    }
}

/**
 * Whether a layer is coloured by a `colorBy` setting in `colormap` mode on
 * the running engine.
 * @param {object|undefined} layerObj - An entry of `L_.layers.data`.
 */
const colorByColormapLayer = (layerObj) =>
    readsColorBy(layerObj?.type, L_.Map_?.engine?.engineType) &&
    colorByColormapName(layerObj.style?.colorBy) != null

/**
 * Repaint a layer coloured by a colormap `colorBy` setting from its current
 * configuration, once its ramp's colours are at hand. Nothing is refetched.
 * Never rejects.
 *
 * @param {string} uuid - A key of `L_.layers.data`.
 * @returns {Promise<boolean>} Whether a built layer was repainted.
 */
async function restyleColorByLayer(uuid) {
    const layerObj = L_.layers.data[uuid]
    if (!colorByColormapLayer(layerObj)) return false
    await loadColormapRamp(
        colorByColormapName(layerObj.style.colorBy),
        titilerUrlFor(layerObj)
    )
    try {
        return L_.Map_?.restyleLayer?.(layerObj) === true
    } catch (err) {
        console.error(`Layers_: could not restyle '${uuid}'`, err)
        return false
    }
}

/**
 * Change a layer's colormap ramp, its bounds, or both, and repaint it. A vector
 * layer coloured by a colormap `colorBy` setting has the setting rewritten and
 * is restyled in place; a raster layer takes the runtime colormap fields its
 * tile URL is compiled from and is refreshed.
 *
 * @param {string} uuid - A key of `L_.layers.data`.
 * @param {{colormap?: string, min?: number, max?: number}} change - A ramp
 * name, `_r`-suffixed for the reversed ramp, and/or both bounds.
 * @returns {Promise<boolean>} Whether the layer took the change, repainted
 * or not: a layer that is off takes it and shows it when turned on. False,
 * changing nothing, for a ramp the layer is not offered or a range that is
 * not two ascending numbers.
 */
async function setLayerColormap(uuid, { colormap, min, max } = {}) {
    const layerObj = L_.layers.data[uuid]
    if (!layerObj || !cogCapabilitiesFor(uuid).canChangeColormap) return false
    const hasRamp = typeof colormap === 'string' && colormap !== ''
    // Either bound sent asks for a range change, which needs both, ascending.
    // An unusable range refuses the whole change, ramp included.
    const hasRange = min != null || max != null
    if (hasRange && !(Number.isFinite(min) && Number.isFinite(max) && min < max))
        return false
    if (!hasRamp && !hasRange) return false
    // Only a ramp the layer is offered (see layers:getColormaps): any other
    // name paints nothing. The whole change is refused, range included.
    if (hasRamp) {
        const wanted = colormap.toLowerCase()
        const offered = await listColormaps(titilerUrlFor(layerObj))
        if (!offered.some((name) => name.toLowerCase() === wanted)) return false
    }

    if (colorByColormapLayer(layerObj)) {
        const colorBy = { ...layerObj.style.colorBy }
        if (hasRamp) {
            colorBy.colormap = getBaseColormapName(colormap)
            colorBy.reversed = isReversedColormap(colormap)
        }
        if (hasRange) Object.assign(colorBy, { min, max })
        layerObj.style = { ...layerObj.style, colorBy }
        window.mmgisAPI?.emit?.('layers:configChanged', {
            layerName: uuid,
            keys: ['style'],
        })
        await restyleColorByLayer(uuid)
        return true
    }

    // refreshTileLayer reads these keys over the mission-configured
    // `cogColormap`/`cogMin`/`cogMax`, so the override has to use them too.
    const updates = {}
    if (hasRamp) updates.currentCogColormap = colormap
    if (hasRange) Object.assign(updates, { currentCogMin: min, currentCogMax: max })
    Object.assign(layerObj, updates)
    window.mmgisAPI?.emit?.('layers:configChanged', {
        layerName: uuid,
        keys: Object.keys(updates),
    })
    await refreshTileLayer(uuid, updates)
    return true
}

/**
 * Where a layer's TiTiler lives, or null when it is out of reach. A configured
 * service is someone else's to serve and always reachable; everything else
 * falls through to the same-origin `/titiler` proxy, which exists only under
 * WITH_TITILER. Without it that path reaches the SPA catch-all, which answers
 * 200 with HTML rather than failing outright.
 *
 * @param {object} layerConfig - An entry of `L_.layers.data`.
 * @returns {string|null} Base URL of the layer's TiTiler.
 */
function titilerUrlFor(layerConfig) {
    const url = ServiceUrls.getTiTilerUrl(layerConfig)
    if (url == null) return null
    if (ServiceUrls.hasExternalServiceUrl('titiler', layerConfig)) return url
    return window.mmgisglobal?.WITH_TITILER === 'true' ? url : null
}

/**
 * What a layer's legend is, resolved against the layer as it stands right now
 * — including the colormap and rescale a user has changed since load.
 *
 * Async because a colormap the bundled ramps do not hold has to be looked up
 * from the layer's tiling service.
 *
 * A layer nothing can be built from reports nothing to draw. Missions carry
 * hand-written legends, and one malformed entry must cost that layer its
 * legend and no more — the bulk answer would otherwise take the whole
 * mission's legends down with it.
 *
 * @param {string} uuid - A key of `L_.layers.data`.
 * @returns {Promise<import('./legend/types').LayerLegend|null>}
 */
async function legendFor(uuid) {
    const layerObj = L_.layers.data[uuid]
    if (layerObj == null) return null
    try {
        return await buildLayerLegend(
            layerObj,
            titilerUrlFor(layerObj),
            L_.Map_?.engine?.engineType
        )
    } catch (err) {
        console.warn(`Layers_: could not build a legend for '${uuid}'`, err)
        return NO_LEGEND
    }
}

/**
 * A layer's geographic extent as `[[south, west], [north, east]]` — the
 * `[LatLngLike, LatLngLike]` pair both map engines normalise — or null when no
 * extent can be worked out.
 *
 * A footprint declared in mission configuration wins when there is one.
 * Otherwise the extent is measured from what is drawn: a Leaflet layer
 * measures the geometry it has rendered, and a deck.gl layer is measured from
 * the GeoJSON it was handed.
 *
 * @param {string} uuid - A key of `L_.layers.data`.
 * @returns {[[number, number], [number, number]] | null}
 */
function layerBoundsFor(uuid) {
    // The configured footprint comes first: what is loaded is not what the
    // layer covers once a layer loads only the features in view or in the
    // current time window, and a vector tile layer has nothing loaded to
    // measure at all.
    const configured = configuredBoundsFor(uuid)
    if (configured) return configured

    const layer = L_.layers.layer[uuid]

    // Leaflet measures its own rendered geometry. A vector layer whose features
    // have not arrived yet reports empty bounds, and getBounds() throws outright
    // on layer types that only look like they have one, so neither case counts
    // as an extent — both fall through to the sources below.
    if (layer && typeof layer.getBounds === 'function') {
        try {
            const bounds = layer.getBounds()
            if (bounds && bounds.isValid && bounds.isValid()) {
                const sw = bounds.getSouthWest()
                const ne = bounds.getNorthEast()
                return [
                    [sw.lat, sw.lng],
                    [ne.lat, ne.lng],
                ]
            }
        } catch (err) {
            // Not measurable through Leaflet; try the remaining sources.
        }
    }

    // A deck.gl layer keeps its features on props.data and exposes no
    // measurement method.
    const deckData = layer?.props?.data ?? layer?._deckLayer?.props?.data
    if (deckData != null && typeof deckData === 'object') {
        // deck accepts a bare array of features as readily as a GeoJSON
        // object; turf measures only the latter. Only inline GeoJSON can be
        // measured here — when data is a URL the features live inside deck's
        // loaders, out of reach.
        const geojson = Array.isArray(deckData)
            ? { type: 'FeatureCollection', features: deckData }
            : deckData
        try {
            const [west, south, east, north] = bbox(geojson)
            // An empty FeatureCollection measures to infinities.
            if ([west, south, east, north].every(Number.isFinite)) {
                return [
                    [south, west],
                    [north, east],
                ]
            }
        } catch (err) {
            // Unmeasurable GeoJSON.
        }
    }

    return null
}

/**
 * The footprint mission configuration declares for a layer, as
 * [west, south, east, north]. Configure's text field stores it as an array of
 * strings and its raster populate button as one comma-separated string, so
 * both are read.
 *
 * @param {string} uuid - A key of `L_.layers.data`.
 * @returns {[[number, number], [number, number]] | null}
 */
function configuredBoundsFor(uuid) {
    let boundingBox = L_.layers.data[uuid]?.boundingBox
    if (typeof boundingBox === 'string') boundingBox = boundingBox.split(',')
    if (!Array.isArray(boundingBox) || boundingBox.length !== 4) return null

    const [west, south, east, north] = boundingBox.map((n) => parseFloat(n))
    if (![west, south, east, north].every(Number.isFinite)) return null
    if (Math.abs(west) > 180 || Math.abs(east) > 180) return null
    if (Math.abs(south) > 90 || Math.abs(north) > 90) return null
    if (south >= north) return null

    return [
        [south, west],
        [north, east],
    ]
}

/**
 * Refreshes a raster tile layer through the map engine's per-layer refresher,
 * or repaints a vector layer coloured by a colormap `colorBy` setting (see
 * restyleColorByLayer).
 *
 * Resolution order — source, then time replacements, then tile-URL options —
 * is the one layer creation and time-driven reloads use, so all three agree on
 * the URL a layer ends up serving.
 *
 * Failures are reported as `false` rather than thrown: the caller is a UI
 * control on the request bus, and a rejection there escapes as an unhandled
 * promise with nothing to show for it.
 *
 * @param {string} uuid - Layer UUID, already resolved.
 * @param {object} [updateOptions] - Tile-URL option overrides, the keys
 * buildTileUrlOptions produces. These win over the layer config.
 * @param {boolean} [force] - Fetch every tile again even where its URL is
 * unchanged, including tiles the engine holds as failed.
 * @returns {Promise<boolean>} Whether the engine had a layer to refresh.
 */
async function refreshTileLayer(uuid, updateOptions, force = false) {
    const layerObj = L_.layers.data[uuid]
    // Its colours come from its style configuration, not from a tile URL.
    if (colorByColormapLayer(layerObj)) return restyleColorByLayer(uuid)
    // Only raster tiles carry a compiled tile URL. The other facade-managed
    // types (vector, vectortile, pointcloud) reload through their own paths.
    if (!isRasterTileLayerType(layerObj)) return false

    try {
        const tileSource = resolveTileLayerSource(layerObj)
        const sourceUrl = await L_.TimeControl_.performTimeUrlReplacements(
            tileSource.url,
            layerObj,
            false
        )
        const tileOptions = {
            ...buildTileUrlOptions(
                layerObj,
                tileSource.splitColonType,
                tileSource.tileFormat
            ),
            ...(updateOptions || {}),
        }

        L_.restartLayerVerdict(uuid)
        // Leaflet recompiles per tile from tileOptions; deck.gl bakes them in.
        // Neither is this caller's business.
        return L_.Map_.engine.refreshLayer(uuid, {
            url: sourceUrl,
            tileOptions,
            force,
        })
    } catch (err) {
        console.error(`layers:refresh failed for "${uuid}"`, err)
        return false
    }
}

/**
 * Fetches a switched-on layer's data again, with its load health forgotten
 * once it does. Refused for a layer that cannot fetch again what it holds (a
 * client-side COG) or that is held off the map for lack of data.
 *
 * @param {string} uuid - Layer UUID, already resolved.
 * @returns {Promise<boolean>} Whether a reload was started.
 */
async function reloadLayer(uuid) {
    const layerObj = L_.layers.data[uuid]
    // Rebuilding a layer switches it on, so one that is off is left alone.
    if (layerObj == null || L_.layers.on[uuid] !== true) return false
    if (L_.layers.coverageHidden[uuid] === true) return false
    const engine = L_.Map_.engine
    // A layer refreshed in place may have nothing to ask for (no tile in
    // view), so its health is forgotten only once it asks.
    if (isRasterTileLayerType(layerObj)) {
        const { splitColonType } = resolveTileLayerSource(layerObj)
        if (shouldUseDeckRaster(engine?.engineType, splitColonType, layerObj))
            return false
        const started = await refreshTileLayer(uuid, undefined, true)
        if (started) forgetOnRequest.add(uuid)
        return started
    }
    // A deck.gl vector tile layer rebuilt under its id keeps the tiles it
    // holds, failed ones included, so it is refreshed in place.
    L_.restartLayerVerdict(uuid)
    if (
        toCanonicalLayerType(layerObj.type) === 'vectortile' &&
        engine?.refreshLayer(uuid, { force: true }) === true
    ) {
        forgetOnRequest.add(uuid)
        return true
    }
    // A rebuild may report before it returns, so the health is forgotten
    // ahead of it and put back if the rebuild never started.
    const held = L_.layers.loadStatus[uuid]
    L_.setLayerLoadStatus(uuid, null)
    const rebuilt = (await L_.Map_.refreshLayer(layerObj)) === true
    if (!rebuilt && held && L_.layers.loadStatus[uuid] == null)
        L_.setLayerLoadStatus(uuid, held.status, held.message, held.summary)
    return rebuilt
}

/**
 * Brings a layer just switched on up to the current time.
 *
 * TimeControl reloads only layers that are switched on, so time steps taken
 * while a layer is off pass it by and it would otherwise draw with the range
 * it was last shown with.
 *
 * Through `reloadLayer` rather than the raster tile pipeline, because that is
 * the only path resolving time for a vector or vectortile layer. Guarded on
 * the layer actually being behind, which also keeps this to once per toggle:
 * some layer types pass two show paths, and `reloadLayer` stamps
 * `time.current` so the second finds the layer current.
 *
 * A layer this toggle just built already holds the current window, so it is
 * only stamped.
 *
 * @param {object} s - Layer config.
 * @param {boolean} [justBuilt] - The toggle built the layer just now.
 */
async function catchUpLayerTime(s, justBuilt = false) {
    if (s.time?.enabled !== true) return
    if (s.time.current === L_.TimeControl_.currentTime) return
    if (justBuilt) {
        s.time.current = L_.TimeControl_.currentTime
        return
    }

    // evenIfOff: the layer is still recorded as off while the toggle runs.
    await L_.TimeControl_.reloadLayer(s, true)
}

/**
 * Redraws a layer whose run pin has just moved.
 *
 * The pin changes what the layer draws without moving the clock, so the
 * `time.current` stamp — the time the layer was last reloaded at — no longer
 * describes what it holds. It is cleared first: `reloadLayer` stamps it again
 * for a layer it refreshes, and one that is off keeps it cleared, which is
 * what makes catchUpLayerTime reload it when it is next switched on rather
 * than show the previous run's tiles.
 *
 * @param {object} layer - Layer config, already pinned.
 */
async function reloadRepinnedLayer(layer) {
    layer.time.current = null
    await L_.TimeControl_.reloadLayer(layer)
}

const L_ = {
    url: window.location.href,
    mission: null,
    missionPath: null,
    missionsList: [],
    recentMissions: [],
    site: null,
    view: null,
    radius: null,
    masterdb: false,
    Viewer_: null,
    Map_: null,
    Globe_: null,
    UserInterface_: null,
    TimeControl_: null,
    tools: null,
    _toolCopyables: {},
    //The full, unchanged data
    configData: null,
    layers: {
        data: {}, // layersNamed but by uuid
        dataFlat: [], //layersData
        layer: {}, // layersGroup
        attachments: {}, // layersGroupSubLayers
        on: {}, // toggledArray
        opacity: {}, // opacityArray
        listed: {}, // uuid -> bool; false hides from layer lists (runtime-only; absent = listed)
        filters: {}, // layerFilters
        nameToUUID: {},
        refreshIntervals: {}, // In order to reloadLayer
        refreshFailed: {}, // Track layers with failed refreshes
        // Name -> { status: 'ok' | 'error', message } as reported by the map
        // engine's request hooks. Written only via L_.setLayerLoadStatus.
        loadStatus: {},
        // Name -> true while the main map has tile requests in flight for
        // the layer; absent otherwise. Written only via L_.trackLayerRequest.
        loading: {},
        // Name -> LayerDataCoverage: whether the layer's requests are being
        // suppressed for lack of data at the current time, and the declared
        // coverage that decided it. Written only via
        // L_.setLayerDataCoverage.
        dataCoverage: {},
        // Name -> true while the gate holds a layer off the map. Says what
        // the engine was told, which the record above does not: a
        // controlled layer is reported out of range without being moved.
        // A time step marks a layer that is off as well, so readers pair
        // this with `on`. Written only via L_.assessLayerDataCoverage.
        coverageHidden: {},
    },
    // ===== Private ======
    //Index -> layer name
    _layersOrdered: [], // 78 uses
    //Index -> had loaded (T/F) (same index as orderedLayers)
    _layersLoaded: [], // 27 uses
    //Name -> parent
    _layersParent: {}, // 5 uses
    //
    _localTimeFilterCache: {},
    //FUTURES
    FUTURES: {
        site: null,
        viewerImg: null,
        mapView: null,
        globeView: null,
        globeCamera: null,
        panelPercents: null,
    },
    //URL search strings
    searchStrings: null,
    GEOJSON_PRECISION: 10,
    //URL search file
    searchFile: null,
    toolsLoaded: false,
    addedfiles: {}, //filename -> null (not null if added)
    activeFeature: null,
    lastActiveFeature: {
        layerName: null,
        type: null, // point, line, polygon
        lat: null,
        lon: null,
        key: null, // if not a point, a property field to a unique value
        value: null,
    },
    // features manually turned off
    toggledOffFeatures: [],
    mapAndGlobeLinked: false,
    addLayerQueue: [],
    _layersBeingMade: {},
    _onLoadCallbacks: [],
    _loaded: false,
    init: async function (configData, missionsList, urlOnLayers) {
        await parseConfig(configData, urlOnLayers)
        L_.missionsList = missionsList
    },
    onceLoaded(cb) {
        if (L_._loaded === true) cb()
        else L_._onLoadCallbacks.push(cb)
    },
    loaded: function () {
        L_._loaded = true
        L_._onLoadCallbacks.forEach((cb) => {
            cb()
        })
        L_._onLoadCallbacks = []
    },
    clear: function () {
        L_.mission = null
        L_.missionPath = null
        L_.missionsList = []
        L_.site = null
        L_.view = null
        L_.radius = null
        L_.masterdb = false
        L_.Viewer_ = null
        L_.Map_ = null
        L_.Globe_ = null
        L_.UserInterface_ = null
        L_.tools = null
        L_.configData = null
        L_.layers = {
            data: {},
            dataFlat: [],
            leafletLayer: {},
            attachments: {},
            toggled: {},
            opacity: {},
            filters: {},
        }
        L_._layersOrdered = []
        L_._layersLoaded = []
        L_._layersParent = {}
        L_._localTimeFilterCache = {}
        L_.FUTURES = {
            site: null,
            mapView: null,
            globeView: null,
            globeCamera: null,
            panelPercents: null,
            activePoint: null,
            centerPin: null,
        }
        L_.searchStrings = null
        L_.searchFile = null
        L_.toolsLoaded = false
        L_.activeFeature = null
        L_.lastActiveFeature = {
            layerName: null,
            lat: null,
            lon: null,
            key: null,
            value: null,
        }
    },
    fina: function (
        viewer_,
        map_,
        globe_,
        userinterface_,
        coordinates,
        timecontrol_
    ) {
        this.Viewer_ = viewer_
        this.Map_ = map_
        this.Globe_ = globe_
        this.UserInterface_ = userinterface_
        this.Coordinates = coordinates
        this.TimeControl_ = timecontrol_

        // Resolves the mission's colormap ramps ahead of their layers, so a
        // layer built later compiles its ramp's colours straight away.
        Object.keys(L_.layers.data).forEach((uuid) => L_.ensureColorByRamp(uuid))

        // Register layers providers for mmgisAPI Event Bus
        if (window.mmgisAPI) {
            // Clean up previous providers if re-initializing
            _providerCleanups.forEach((cleanup) => cleanup())
            _providerCleanups = [
                window.mmgisAPI.provide('layers:getAll', () => Object.keys(L_.layers.data)),
                // Reads of layer state answer with a copy; a plugin changes
                // a layer through the set and update requests below.
                window.mmgisAPI.provide('layers:getVisible', () => detached(L_.layers.on)),
                window.mmgisAPI.provide('layers:getConfig', (layerUUID) => {
                    const uuid = L_.asLayerUUID(layerUUID)
                    return detached(L_.layers.data[uuid] || null)
                }),
                window.mmgisAPI.provide('layers:toggle', async (layerUUID) => {
                    const uuid = L_.asLayerUUID(layerUUID)
                    if (L_.layers.data[uuid]) {
                        await L_.toggleLayer(L_.layers.data[uuid])
                        return L_.layers.on[uuid]
                    }
                    return null
                }),
                window.mmgisAPI.provide('layers:getOpacity', (layerUUID) => {
                    const uuid = L_.asLayerUUID(layerUUID)
                    return L_.layers.opacity[uuid] ?? 1
                }),
                window.mmgisAPI.provide('layers:setOpacity', ({ layerUUID, opacity }) => {
                    const uuid = L_.asLayerUUID(layerUUID)
                    if (L_.layers.data[uuid]) {
                        L_.layers.opacity[uuid] = opacity
                        L_.setLayerOpacity(uuid, opacity)
                        return true
                    }
                    return false
                }),
                window.mmgisAPI.provide('layers:refresh', async ({ layerUUID, options }) => {
                    const uuid = L_.asLayerUUID(layerUUID)
                    return refreshTileLayer(uuid, options)
                }),
                // Fetches the layer's data again, failed tiles included, and
                // reports its load health afresh. False for a layer that is
                // off or unknown.
                window.mmgisAPI.provide('layers:reload', async (layerUUID) =>
                    reloadLayer(L_.asLayerUUID(layerUUID))
                ),
                window.mmgisAPI.provide('layers:updateConfig', ({ layerUUID, updates }) => {
                    const uuid = L_.asLayerUUID(layerUUID)
                    const layerConfig = L_.layers.data[uuid]
                    if (layerConfig && updates && typeof updates === 'object') {
                        Object.assign(layerConfig, updates)
                        window.mmgisAPI.emit('layers:configChanged', {
                            layerName: uuid,
                            keys: Object.keys(updates),
                        })
                        return true
                    }
                    return false
                }),
                window.mmgisAPI.provide('layers:getAllConfigs', () => detached(L_.layers.data)),
                window.mmgisAPI.provide('layers:getAllOpacities', () => detached(L_.layers.opacity)),
                // What each layer's COG colormap supports. Called with a layer
                // identifier it answers for that one layer, resolving a name
                // the way every other layer-keyed provider does; called with
                // none it returns the whole map, keyed by UUID.
                window.mmgisAPI.provide('layers:getCogCapabilities', (layerUUID) => {
                    if (layerUUID != null) {
                        const uuid = L_.asLayerUUID(layerUUID)
                        return uuid == null ? null : cogCapabilitiesFor(uuid)
                    }
                    const capabilities = {}
                    Object.keys(L_.layers.data).forEach((uuid) => {
                        capabilities[uuid] = cogCapabilitiesFor(uuid)
                    })
                    return capabilities
                }),
                // What each layer's legend is: a gradient's resolved colors
                // and bounds, a categorical legend's swatches, or nothing to
                // draw. Answered from the layer's live state, so a colormap or
                // rescale changed in the running dashboard is reflected here
                // before anything redraws. Same call shapes as above.
                window.mmgisAPI.provide('layers:getLegend', async (layerUUID) => {
                    if (layerUUID != null) {
                        const uuid = L_.asLayerUUID(layerUUID)
                        return uuid == null ? null : legendFor(uuid)
                    }
                    const uuids = Object.keys(L_.layers.data)
                    const resolved = await Promise.all(uuids.map(legendFor))
                    const legends = {}
                    uuids.forEach((uuid, i) => {
                        legends[uuid] = resolved[i]
                    })
                    return legends
                }),
                // When each layer has data, as ISO datetimes or null, and its
                // parsed cadence (`interval`, or null). The config's
                // dataStartTime/dataEndTime may be a policy ("now",
                // "now - P1D", "now/d"); this is where it is resolved, so a
                // plugin never sees the policy string. Same call shapes as
                // above.
                window.mmgisAPI.provide('layers:getTemporalExtent', (layerUUID) => {
                    if (layerUUID != null) {
                        const uuid = L_.asLayerUUID(layerUUID)
                        return uuid == null ? null : temporalExtentFor(uuid)
                    }
                    const extents = {}
                    Object.keys(L_.layers.data).forEach((uuid) => {
                        extents[uuid] = temporalExtentFor(uuid)
                    })
                    return extents
                }),
                // A layer's model runs, for a picker: the runs offered, the
                // one it is pinned to, the lead step, the lead range, and the
                // lead its tiles are requested at, counted to the layer's end
                // time as the tile URL is. Null for a layer with no run
                // source. Same call shapes as the extent above.
                window.mmgisAPI.provide('layers:getRuns', (layerUUID) => {
                    if (layerUUID != null) {
                        const uuid = L_.asLayerUUID(layerUUID)
                        return uuid == null ? null : runsFor(uuid)
                    }
                    const all = {}
                    Object.keys(L_.layers.data).forEach((uuid) => {
                        const runs = runsFor(uuid)
                        if (runs) all[uuid] = runs
                    })
                    return all
                }),
                // Pins a layer to one of its listed runs: the data window
                // follows and the layer redraws if it is on. The clock and the
                // global time window are left where they are, so the new
                // window alone decides whether the layer has data at the
                // current time; reloadLayer asks the coverage gate before it
                // requests anything, hiding or restoring the layer to match.
                window.mmgisAPI.provide('layers:setRun', async (payload) => {
                    const uuid = L_.asLayerUUID(payload?.layerUUID)
                    const layer = uuid == null ? null : L_.layers.data[uuid]
                    if (!layer?.time?.runs || typeof payload?.run !== 'string')
                        return false
                    if (!applyRunSelection(layer.time, payload.run)) return false
                    await reloadRepinnedLayer(layer)
                    window.mmgisAPI.emit('layers:configChanged', {
                        layerName: uuid,
                        keys: ['time'],
                    })
                    window.mmgisAPI.emit('layer:runChange', {
                        layerName: uuid,
                        run: payload.run,
                        start: layer.time.dataStartTime,
                        end: layer.time.dataEndTime,
                    })
                    return true
                }),
                // Where each layer sits, for moving the map to it. Called with
                // a layer identifier it answers for that one layer, resolving a
                // name the way every other layer-keyed provider does; called
                // with none it returns the whole map, keyed by UUID.
                //
                // An extent is measured on demand, not looked up: every deck.gl
                // layer answered for is walked feature by feature. That is
                // nothing for one layer and a blocking sweep of the mission's
                // whole geometry for all of them, so ask by identifier wherever
                // a single layer will do.
                window.mmgisAPI.provide('layers:getBounds', (layerUUID) => {
                    if (layerUUID != null) {
                        const uuid = L_.asLayerUUID(layerUUID)
                        return uuid == null ? null : layerBoundsFor(uuid)
                    }
                    const bounds = {}
                    Object.keys(L_.layers.data).forEach((uuid) => {
                        bounds[uuid] = layerBoundsFor(uuid)
                    })
                    return bounds
                }),
                // Where a layer's tiles and colormaps are served from, and
                // null when nowhere is. Called with a layer identifier it
                // answers for that one layer; called with none it returns the
                // whole map, keyed by UUID.
                window.mmgisAPI.provide('layers:getTiTilerUrl', (layerUUID) => {
                    if (layerUUID != null) {
                        const uuid = L_.asLayerUUID(layerUUID)
                        return uuid == null
                            ? null
                            : titilerUrlFor(L_.layers.data[uuid])
                    }
                    const urls = {}
                    Object.keys(L_.layers.data).forEach((uuid) => {
                        urls[uuid] = titilerUrlFor(L_.layers.data[uuid])
                    })
                    return urls
                }),
                // The ramp names a layer can be offered, forward and `_r`:
                // its tiling service's list, or the bundled ramps when it has
                // none. Null for an unknown layer.
                window.mmgisAPI.provide('layers:getColormaps', (layerUUID) => {
                    const uuid = L_.asLayerUUID(layerUUID)
                    const layerObj = uuid == null ? null : L_.layers.data[uuid]
                    return layerObj ? listColormaps(titilerUrlFor(layerObj)) : null
                }),
                // One ramp's colours as the layer's sources define them, for
                // a swatch. Null for a ramp no source holds, rather than the
                // fallback ramp a layer would paint with.
                window.mmgisAPI.provide(
                    'layers:getColormapColors',
                    ({ layerUUID, colormap } = {}) => {
                        const uuid = L_.asLayerUUID(layerUUID)
                        const layerObj =
                            uuid == null ? null : L_.layers.data[uuid]
                        return layerObj
                            ? lookupColormapColors(colormap, titilerUrlFor(layerObj))
                            : null
                    }
                ),
                // Changes a layer's ramp and/or bounds and repaints it. See
                // setLayerColormap.
                window.mmgisAPI.provide(
                    'layers:setColormap',
                    ({ layerUUID, colormap, min, max } = {}) => {
                        const uuid = L_.asLayerUUID(layerUUID)
                        return uuid == null
                            ? false
                            : setLayerColormap(uuid, { colormap, min, max })
                    }
                ),
                window.mmgisAPI.provide('layers:isVisible', (layerUUID) => {
                    const uuid = L_.asLayerUUID(layerUUID)
                    return L_.layers.on?.[uuid] === true
                }),
                // Runtime "shown in layer lists" flags. Only unlisted layers
                // get an entry (uuid -> false); absent = listed, so the map
                // stays empty until something filters. Orthogonal to map
                // visibility (layers.on). Session-only sibling of layers.on;
                // lives outside configData so resetConfig re-parses don't
                // wipe it. `source` is accepted but unused — reserved for
                // arbitrating between multiple writers later.
                window.mmgisAPI.provide('layers:getListed', () => detached(L_.layers.listed)),
                window.mmgisAPI.provide('layers:setListed', (payload) => {
                    const updates = payload?.updates
                    if (updates == null || typeof updates !== 'object')
                        return false
                    Object.entries(updates).forEach(([name, isListed]) => {
                        const uuid = L_.asLayerUUID(name)
                        if (uuid == null) return
                        if (isListed !== false) delete L_.layers.listed[uuid]
                        else L_.layers.listed[uuid] = false
                    })
                    window.mmgisAPI.emit('layer:listedChange', {
                        listed: detached(L_.layers.listed),
                    })
                    return true
                }),
                // Draw order, top first, headers excluded. setOrder takes the
                // whole list back and broadcasts 'layers:orderChanged'.
                window.mmgisAPI.provide('layers:getOrder', () => [
                    ...L_._layersOrdered,
                ]),
                // The configured grouping: headers as groups with their
                // children, in config order, keyed by UUID.
                window.mmgisAPI.provide('layers:getTree', () =>
                    L_.getLayerTree()
                ),
                // Switches a whole group: every layer off when any of them is
                // on, otherwise every layer on.
                window.mmgisAPI.provide('layers:toggleGroup', (groupId) =>
                    L_.toggleGroup(groupId)
                ),
                // Sets one opacity on every layer in a group.
                window.mmgisAPI.provide('layers:setGroupOpacity', (payload) =>
                    L_.setGroupOpacity(payload?.groupId, payload?.opacity)
                ),
                window.mmgisAPI.provide('layers:setOrder', (payload) => {
                    const order = payload?.order
                    if (!Array.isArray(order)) return false
                    return L_.reorderLayers(
                        order.map((name) => L_.asLayerUUID(name))
                    )
                }),
                // In-memory layer add/remove (not persisted; lost on reload).
                // layerObj requires { name, type, ... }. See mmgisAPI.addLayer.
                window.mmgisAPI.provide('layers:addLayer', (layerObj) =>
                    window.mmgisAPI.addLayer(layerObj)
                ),
                window.mmgisAPI.provide('layers:removeLayer', (layerUUID) =>
                    window.mmgisAPI.removeLayer(layerUUID)
                ),
                // Engine-reported load health. With a layerUUID returns that
                // layer's { status, message } (null if none is held), with
                // a `summary` of its requests where they are counted and
                // `inView` where the engine can tell (see setLayerViewData);
                // without, the whole name-keyed map. Live updates broadcast
                // as 'layers:loadStatusChanged', with a null status when a
                // layer's health is forgotten.
                window.mmgisAPI.provide('layers:getLoadStatus', (layerUUID) =>
                    detached(
                        layerUUID != null
                            ? L_.layers.loadStatus[L_.asLayerUUID(layerUUID)] ??
                                  null
                            : L_.layers.loadStatus
                    )
                ),
                // Layers with tile requests in flight, name -> true; an idle
                // layer is absent. Live updates broadcast as
                // 'layers:loadingChanged'.
                window.mmgisAPI.provide('layers:getLoading', () =>
                    detached(L_.layers.loading)
                ),
                // Whether each layer's requests are being suppressed for
                // lack of data at the current time, with the coverage that
                // decided it. Called with a layer identifier
                // it answers for that one layer, resolving a name the way
                // every other layer-keyed provider does; called with none it
                // returns the whole map, keyed by UUID. Live updates
                // broadcast as 'layers:dataCoverageChanged'.
                window.mmgisAPI.provide('layers:getDataCoverage', (layerUUID) => {
                    if (layerUUID != null) {
                        const uuid = L_.asLayerUUID(layerUUID)
                        return uuid == null
                            ? null
                            : detached(L_.layers.dataCoverage[uuid] ?? null)
                    }
                    return detached(L_.layers.dataCoverage)
                }),
                window.mmgisAPI.provide('tool:getVars', (toolName) => L_.getToolVars(toolName)),
                window.mmgisAPI.provide('app:isMobile', () => L_.UserInterface_?.isMobile === true),
                window.mmgisAPI.provide('app:getMissionPath', () => L_.missionPath),
                // Raw mission branding fields (title/logo). Resolution policy
                // (e.g. fallback order) is left to consumers, not baked in here.
                window.mmgisAPI.provide('app:getBranding', () => ({
                    pagename: L_.configData?.look?.pagename || null,
                    mission: L_.configData?.msv?.mission || null,
                    name: window.mmgisglobal?.name || null,
                    logoUrl: L_.configData?.look?.logourl || null,
                })),
            ]
        }
    },
    fullyLoaded: function () {
        this.selectPoint(this.FUTURES.activePoint)

        Search.init('.Search', L_, this.Viewer_, this.Map_, this.Globe_)
        Description.updateInfo()

        $('#main-container').animate(
            {
                filter: 'blur(0px)',
            },
            800,
            function () {
                $('#main-container').css('filter', 'blur(0px)')
            }
        )
        $('.LoadingPage').animate(
            {
                opacity: 0,
            },
            1400,
            function () {
                $('.LoadingPage').remove()
            }
        )
    },
    setSite: function (newSite, newView, dontSetGlobe) {
        if (newSite != undefined && newSite != null) {
            this.site = newSite
            if (newView != null) {
                this.view = newView

                if (this.FUTURES.activePoint == null) {
                    L_.Map_.resetView(newView)
                    if (!dontSetGlobe && L_.hasGlobe) {
                        L_.Globe_.litho.setCenter(newView)
                    }
                }
            }
        } else console.log('Failure updating to new site')
    },
    _timeChangeSubscriptions: {},
    subscribeTimeChange: function (fid, func) {
        if (typeof func === 'function') L_._timeChangeSubscriptions[fid] = func
    },
    unsubscribeTimeChange: function (fid) {
        if (L_._timeChangeSubscriptions[fid] != null)
            delete L_._timeChangeSubscriptions[fid]
    },
    _timeLayerReloadFinishSubscriptions: {},
    subscribeTimeLayerReloadFinish: function (fid, func) {
        if (typeof func === 'function')
            L_._timeLayerReloadFinishSubscriptions[fid] = func
    },
    unsubscribeTimeLayerReloadFinish: function (fid) {
        if (L_._timeLayerReloadFinishSubscriptions[fid] != null)
            delete L_._timeLayerReloadFinishSubscriptions[fid]
    },
    _onTimeUIToggleSubscriptions: {},
    subscribeOnTimeUIToggle: function (fid, func) {
        if (typeof func === 'function')
            L_._onTimeUIToggleSubscriptions[fid] = func
    },
    unsubscribeOnTimeUIToggle: function (fid) {
        if (L_._onTimeUIToggleSubscriptions[fid] != null)
            delete L_._onTimeUIToggleSubscriptions[fid]
    },
    _onLayerToggleSubscriptions: {},
    subscribeOnLayerToggle: function (fid, func) {
        if (typeof func === 'function')
            L_._onLayerToggleSubscriptions[fid] = func
    },
    unsubscribeOnLayerToggle: function (fid) {
        if (L_._onLayerToggleSubscriptions[fid] != null)
            delete L_._onLayerToggleSubscriptions[fid]
    },
    _onSpecificLayerToggleSubscriptions: {},
    subscribeOnSpecificLayerToggle: function (fid, layerId, func) {
        if (typeof func === 'function')
            L_._onSpecificLayerToggleSubscriptions[fid] = {
                layer: layerId,
                func: func,
            }
    },
    unsubscribeOnSpecificLayerToggle: function (fid) {
        if (L_._onSpecificLayerToggleSubscriptions[fid] != null)
            delete L_._onSpecificLayerToggleSubscriptions[fid]
    },
    /**
     * Transforms a STAC collection URL (stac-collection:name?params) into a proper HTTP URL
     * for TiTiler PgSTAC endpoints.
     *
     * @param {string} url - The URL to transform (may or may not be a stac-collection: URL)
     * @param {object} layerData - The layer configuration object
     * @param {string} type - The type of endpoint to generate ('tile' or 'image')
     * @returns {string} - The transformed URL or the original URL if not a STAC URL
     */
    transformStacUrl(url, layerData, type = 'tile') {
        if (!url || typeof url !== 'string') return url

        // Check if this is a STAC collection URL
        const lowerUrl = url.toLowerCase()
        if (!lowerUrl.startsWith('stac-collection:')) return url

        // Parse the STAC URL: stac-collection:collection_name?params
        const splitColonUrl = url.split(':')
        if (splitColonUrl.length < 2) return url

        const splitParams = splitColonUrl[1].split('?')
        const collectionName = splitParams[0]

        // Build bands parameter (only if no expression exists)
        let bandsParam = ''
        if (
            layerData &&
            (!layerData.cogExpression || layerData.cogExpression.trim() === '')
        ) {
            const bands = layerData.cogBands
            if (bands != null) {
                bands.forEach((band) => {
                    if (band != null) bandsParam += `&bidx=${band}`
                })
            }
        }

        // Build resampling parameter
        let resamplingParam = ''
        if (layerData && layerData.cogResampling) {
            resamplingParam = `&resampling=${layerData.cogResampling}`
        }

        // Build the base URL using ServiceUrls (supports external endpoints)
        const baseUrl = ServiceUrls.getTiTilerPgStacUrl(layerData)

        // Generate different endpoints based on type
        if (type === 'tile') {
            // Tile endpoint for raster tiles
            return `${baseUrl}/collections/${collectionName}/tiles/${
                (layerData && layerData.tileMatrixSet) || 'WebMercatorQuad'
            }/{z}/{x}/{y}?assets=asset${bandsParam}${resamplingParam}`
        } else {
            // For images, we use preview endpoint
            // Note: STAC collections are typically designed for tile serving
            if (layerData && layerData.name) {
                console.warn(
                    `STAC layer "${layerData.name}" is configured as an image layer. ` +
                        `STAC collections work best with tile layer type. ` +
                        `Attempting to use preview endpoint.`
                )
            }
            return `${baseUrl}/collections/${collectionName}/preview?assets=asset${bandsParam}${resamplingParam}`
        }
    },
    /**
     * Load the ramp of a layer coloured by a colormap `colorBy` setting, when
     * it is not loaded yet, and repaint the layer once it is. A layer built
     * before then paints its fixed colour. Called for every layer built, so a
     * layer added while the dashboard runs gets its ramp too.
     *
     * @param {string} uuid - A key of `L_.layers.data`.
     */
    ensureColorByRamp: function (uuid) {
        const layerObj = L_.layers.data[uuid]
        if (!colorByColormapLayer(layerObj)) return
        if (compileColorBy(layerObj.style.colorBy)?.colors) return
        restyleColorByLayer(uuid)
    },
    /**
     * Rebuild a layer that was built before its legend arrived.
     *
     * A legend given as a `legend:` CSV path is fetched asynchronously, so it
     * routinely lands after the layer has been made. Leaflet does not care —
     * it re-reads the legend for every feature it styles — but deck.gl
     * compiles the legend into the layer's style accessors when the layer is
     * built, so a layer built without one stays flat forever. Without this the
     * same configuration would draw a ramp on Leaflet and flat colour on
     * deck.gl, which issue #345 explicitly rules out.
     *
     * Only rebuilds when there is something to gain: the deck.gl engine, a
     * layer type that reads the legend, a legend that actually specifies
     * styling rather than just legend rows to display, and a layer that is
     * already built and on. A layer that is not yet built reads the legend
     * itself when it is.
     *
     * @param {string} name - A key of `L_.layers.data`.
     */
    applyLateLegendStyling: function (name) {
        if (L_.Map_?.engine?.engineType !== MAP_ENGINE.DECKGL) return

        const layerObj = L_.layers.data[name]
        if (layerObj == null) return
        if (!LEGEND_STYLED.has(toCanonicalLayerType(layerObj.type))) return

        // A plain display legend compiles to nothing, and most legends are
        // exactly that. Rebuilding every layer that has one would be a lot of
        // needless work on every mission load.
        if (compileLegendStyle(layerObj._legend) == null) return

        // `false` means the layer was never built; refreshLayer would turn it
        // on as a side effect, so leave anything not currently rendered alone.
        const built = L_.layers.layer[name]
        if (!built || typeof built !== 'object') return
        if (L_.layers.on[name] !== true) return

        L_.Map_.refreshLayer(layerObj)
    },
    getUrl: function (type, url, layerData) {
        let wasCOG = false

        let nextUrl = url

        // Handle STAC collection URLs using shared transformation function
        if (
            nextUrl != null &&
            nextUrl.toLowerCase().startsWith('stac-collection:')
        ) {
            nextUrl = L_.transformStacUrl(nextUrl, layerData, type)
            // After transformation, nextUrl is now an absolute HTTP URL
        }

        if (nextUrl != null && nextUrl.startsWith('COG:')) {
            nextUrl = nextUrl.slice(4)
            wasCOG = true
        }
        if (nextUrl != null && nextUrl.startsWith('titiler-url:')) {
            nextUrl = nextUrl.slice(12)
        }
        if (!F_.isUrlAbsolute(nextUrl)) {
            nextUrl = L_.missionPath + nextUrl
        }
        if (
            type === 'tile' &&
            !isStaticBuild() &&
            ((layerData && layerData.throughTileServer === true) ||
                wasCOG === true)
        ) {
            if (
                !F_.isUrlAbsolute(nextUrl) &&
                window.mmgisglobal.IS_DOCKER !== 'true'
            ) {
                nextUrl = `../../${nextUrl}`
            } else if (
                !F_.isUrlAbsolute(nextUrl) &&
                window.mmgisglobal.IS_DOCKER === 'true'
            ) {
                nextUrl = `/${nextUrl}`
            }
        }
        return nextUrl
    },
    /**
     * A layer's rank in the engine's draw order: first in `_layersOrdered`
     * draws on top. One derivation, shared by creation and re-ordering.
     *
     * @param {string} name - Layer UUID.
     * @returns {number}
     */
    layerZIndex: function (name) {
        return L_._layersOrdered.length + 1 - L_._layersOrdered.indexOf(name)
    },
    //Takes in config layer obj
    //Toggles a layer on and off and accounts for sublayers
    //Takes in a config layer object
    toggleLayer: async function (
        s,
        skipLayerOrderSync,
        ignoreToggleStateChange
    ) {
        if (s == null) return

        const wasNeverOn = L_.layers.layer[s.name] === false

        let on //if on -> turn off //if off -> turn on
        if (L_.layers.on[s.name] === true) on = true
        else on = false

        // toggleLayerHelper already logs the specific failure; if it
        // rejects, don't tell subscribers the toggle succeeded when the
        // layer never built, but still resync the UI below like normal
        let toggled = true
        try {
            await L_.toggleLayerHelper(
                s,
                on,
                ignoreToggleStateChange,
                null,
                skipLayerOrderSync
            )
        } catch (e) {
            toggled = false
        }

        if (toggled) {
            Object.keys(L_._onLayerToggleSubscriptions).forEach((k) => {
                L_._onLayerToggleSubscriptions[k](s.name, !on)
            })

            Object.keys(L_._onSpecificLayerToggleSubscriptions).forEach(
                (k) => {
                    const subs = L_._onSpecificLayerToggleSubscriptions[k]
                    if (subs.layer === s.name) subs.func(s.name, !on)
                }
            )
        }

        // Always reupdate layer infos at the end to keep them in sync
        Description.updateInfo()

        // Update attributions display
        if (typeof Attributions !== 'undefined' && Attributions.update) {
            Attributions.update()
        }

        if (!toggled) return

        // Deselect active feature if its layer is being turned off
        if (L_.activeFeature && L_.activeFeature.layerName === s.name && on) {
            L_.setActiveFeature(null)
        }

        // Make new vector layer match time constraints
        if (
            wasNeverOn &&
            s.type === 'vector' &&
            s.time.type === 'local' &&
            s.time.endProp != null &&
            s.controlled !== true
        ) {
            L_.timeFilterVectorLayer(
                s.name,
                new Date(s.time.start).getTime(),
                new Date(s.time.end).getTime()
            )
        }
    },
    toggleLayerHelper: async function (
        s,
        on,
        ignoreToggleStateChange,
        globeOnly,
        skipLayerOrderSync
    ) {
        if (s.type !== 'header') {
            if (on) {
                // A layer the gate hid is off the map, but its attachments
                // are not.
                if (
                    (L_.Map_.map.hasLayer(L_.layers.layer[s.name]) ||
                        L_.layers.coverageHidden[s.name] === true) &&
                    globeOnly != true
                ) {
                    // Only close DrawTool Edit Panel if this is a user-initiated toggle, not a refresh
                    if (!ignoreToggleStateChange) {
                        try {
                            $('.drawToolContextMenuHeaderClose').click()
                        } catch (err) {}
                    }
                    CursorInfo.hide(true)
                    L_.Map_.engine.setLayerVisibility(s.name, false)
                    if (L_.layers.attachments[s.name]) {
                        for (let sub in L_.layers.attachments[s.name]) {
                            switch (L_.layers.attachments[s.name][sub].type) {
                                case 'model':
                                    L_.Globe_.litho.removeLayer(
                                        L_.layers.attachments[s.name][sub]
                                            .layerId
                                    )
                                    break
                                case 'uncertainty_ellipses':
                                    L_.Globe_.litho.removeLayer(
                                        L_.layers.attachments[s.name][sub]
                                            .curtainLayerId
                                    )
                                    L_.Globe_.litho.removeLayer(
                                        L_.layers.attachments[s.name][sub]
                                            .clampedLayerId
                                    )
                                    L_.Map_.rmNotNull(
                                        L_.layers.attachments[s.name][sub].layer
                                    )
                                    break
                                case 'labels':
                                case 'pairings':
                                    L_.layers.attachments[s.name][
                                        sub
                                    ].layer.off()
                                    break
                                default:
                                    L_.Map_.rmNotNull(
                                        L_.layers.attachments[s.name][sub].layer
                                    )
                                    break
                            }
                        }
                    }
                }
                if (s.type === 'model') {
                    L_.Globe_.litho.toggleLayer(s.name, false)
                } else L_.Globe_.litho.removeLayer(s.name)
            } else {
                if (
                    L_.layers.layer[s.name] &&
                    globeOnly != true &&
                    s.type !== 'velocity'
                ) {
                    if (L_.layers.attachments[s.name]) {
                        for (let sub in L_.layers.attachments[s.name]) {
                            if (L_.layers.attachments[s.name][sub].on) {
                                switch (
                                    L_.layers.attachments[s.name][sub].type
                                ) {
                                    case 'model':
                                        L_.Globe_.litho.addLayer(
                                            'model',
                                            L_.layers.attachments[s.name][sub]
                                                .modelOptions
                                        )
                                        break
                                    case 'uncertainty_ellipses':
                                        L_.Globe_.litho.addLayer(
                                            'curtain',
                                            L_.layers.attachments[s.name][sub]
                                                .curtainOptions
                                        )
                                        L_.Globe_.litho.addLayer(
                                            'clamped',
                                            L_.layers.attachments[s.name][sub]
                                                .clampedOptions
                                        )
                                        L_.Map_.engine.addLayer(
                                            L_.Map_.nativeLayer(
                                                L_.layers.attachments[s.name][
                                                    sub
                                                ].layer
                                            )
                                        )
                                        L_.Map_.engine.setLayerZIndex(
                                            L_.Map_.nativeLayer(
                                                L_.layers.attachments[s.name][
                                                    sub
                                                ].layer
                                            ),
                                            L_.layerZIndex(s.name)
                                        )
                                        break
                                    case 'labels':
                                    case 'pairings':
                                        if (
                                            L_.layers.attachments[s.name][sub]
                                                .layer
                                        )
                                            L_.layers.attachments[s.name][
                                                sub
                                            ].layer.on(
                                                false,
                                                L_.layers.attachments[s.name][
                                                    sub
                                                ].layer
                                            )
                                        break
                                    default:
                                        L_.Map_.engine.addLayer(
                                            L_.Map_.nativeLayer(
                                                L_.layers.attachments[s.name][
                                                    sub
                                                ].layer
                                            )
                                        )
                                        L_.Map_.engine.setLayerZIndex(
                                            L_.Map_.nativeLayer(
                                                L_.layers.attachments[s.name][
                                                    sub
                                                ].layer
                                            ),
                                            L_.layerZIndex(s.name)
                                        )
                                        break
                                }
                            }
                        }
                    }

                    // Before showing, not after: a layer that is behind still
                    // holds the URL it was built with, placeholders and all.
                    await catchUpLayerTime(s)
                    L_.Map_.engine.setLayerVisibility(
                        s.name,
                        L_.assessLayerDataCoverage(s)
                    )
                }

                if (s.type === 'tile') {
                    let layerUrl = L_.getUrl(s.type, s.url, s)
                    let demUrl = L_.getUrl(s.type, s.demtileurl, s)
                    if (s.demtileurl == undefined || s.demtileurl.length == 0)
                        demUrl = undefined
                    L_.Globe_.litho.addLayer('tile', {
                        name: s.name,
                        order: L_._layersOrdered,
                        on: L_.layers.opacity[s.name],
                        format: s.tileformat || 'tms',
                        formatOptions: {},
                        demFormat: s.tileformat || 'tms',
                        demFormatOptions: {
                            correctSeams: s.tileformat === 'wms',
                            wmsParams: {},
                        },
                        parser: s.demparser || null,
                        path: layerUrl,
                        demPath: demUrl,
                        opacity: L_.layers.opacity[s.name],
                        minZoom: s.minZoom,
                        maxZoom: s.maxNativeZoom,
                        //boundingBox: s.boundingBox,
                        time: s.time,
                    })
                } else if (s.type === 'data') {
                } else if (s.type === 'model') {
                    if (L_.Globe_.litho.hasLayer(s.name)) {
                        L_.Globe_.litho.toggleLayer(s.name, true)
                    } else {
                        let modelUrl = s.url
                        if (!F_.isUrlAbsolute(modelUrl))
                            modelUrl = L_.missionPath + modelUrl
                        L_.Globe_.litho.addLayer('model', {
                            name: s.name,
                            order: 1,
                            on: true,
                            path: modelUrl,
                            opacity: s.initialOpacity,
                            position: {
                                longitude: s.position?.longitude || 0,
                                latitude: s.position?.latitude || 0,
                                elevation: s.position?.elevation || 0,
                            },
                            scale: s.scale || 1,
                            rotation: {
                                // y-up is away from planet center. x is pitch, y is yaw, z is roll
                                x: s.rotation?.x || 0,
                                y: s.rotation?.y || 0,
                                z: s.rotation?.z || 0,
                            },
                        })
                    }
                } else if (s.type === 'velocity') {
                    if (['streamlines', 'particles'].includes(s.kind)) {
                        L_.Map_.rmNotNull(L_.layers.layer[s.name])
                    }
                    try {
                        await L_.Map_.makeLayer(s, true, null, null, true)
                    } catch (e) {
                        // makeLayer already logged this; rethrow so
                        // toggleLayer doesn't report the toggle as
                        // successful to its subscribers when the layer
                        // never built
                        throw e
                    }
                    Description.updateInfo()
                    L_.Map_.engine.addLayer(
                        L_.Map_.nativeLayer(L_.layers.layer[s.name])
                    )
                    L_.Map_.engine.setLayerZIndex(
                        L_.Map_.nativeLayer(L_.layers.layer[s.name]),
                        L_.layerZIndex(s.name)
                    )
                    L_.Map_.engine.setLayerVisibility(
                        s.name,
                        L_.assessLayerDataCoverage(s)
                    )
                } else {
                    let hadToMake = false
                    if (
                        L_.layers.layer[s.name] === false &&
                        globeOnly != true
                    ) {
                        try {
                            await L_.Map_.makeLayer(s, true, null, null, true)
                        } catch (e) {
                            // makeLayer already logged this; rethrow so
                            // toggleLayer doesn't report the toggle as
                            // successful to its subscribers when the layer
                            // never built
                            throw e
                        }
                        Description.updateInfo()
                        hadToMake = true
                    }
                    if (L_.layers.layer[s.name]) {
                        if (globeOnly != true) {
                            if (!hadToMake) {
                                // Refresh annotation popups
                                if (L_.layers.layer[s.name]._layers)
                                    Object.keys(
                                        L_.layers.layer[s.name]._layers
                                    ).forEach((key) => {
                                        const l =
                                            L_.layers.layer[s.name]._layers[key]
                                        if (l._isAnnotation) {
                                            L_.layers.layer[s.name]._layers[
                                                key
                                            ] = L_.createAnnotation(
                                                l._annotationParams.feature,
                                                l._annotationParams.className,
                                                l._annotationParams.layerId,
                                                l._annotationParams.id1
                                            )
                                        }
                                    })
                            }
                            // Before showing, not after: a layer that is behind still
                            // holds the URL it was built with, placeholders and all.
                            await catchUpLayerTime(s, hadToMake)
                            L_.Map_.engine.setLayerVisibility(
                                s.name,
                                L_.assessLayerDataCoverage(s)
                            )
                        }

                        if (s.type === 'image') {
                            if (
                                L_.layers.layer[s.name].options
                                    .pixelValuesToColorFn &&
                                L_.layers.layer[s.name].options
                                    .pixelValuesToColorFn !== null
                            ) {
                                L_.layers.layer[s.name].clearCache()
                                L_.layers.layer[s.name].updateColors(
                                    L_.layers.layer[s.name].options
                                        .pixelValuesToColorFn
                                )
                                // Redraw the layer or the image will not refresh again unless zooming in/out
                                L_.layers.layer[s.name].redraw()
                            }
                        }

                        if (s.type === 'vector') {
                            L_.Globe_.litho.addLayer(
                                s.layer3dType || 'clamped',
                                {
                                    name: s.name,
                                    order: L_._layersOrdered, // Since higher order in litho is on top
                                    on: L_.layers.opacity[s.name]
                                        ? true
                                        : false,
                                    geojson: L_.layers.layer[s.name].toGeoJSON(
                                        L_.GEOJSON_PRECISION
                                    ),
                                    onClick: (feature, lnglat, layer) => {
                                        this.selectFeature(layer.name, feature)
                                    },
                                    useKeyAsHoverName: s.useKeyAsName,
                                    style: {
                                        // Prefer feature[f].properties.style values
                                        letPropertiesStyleOverride: true, // default false
                                        default: {
                                            fillColor: s.style.fillColor, //Use only rgb and hex. No css color names
                                            fillOpacity: parseFloat(
                                                s.style.fillOpacity
                                            ),
                                            color: s.style.color,
                                            weight: s.style.weight,
                                            radius: s.radius,
                                        },
                                        bearing:
                                            (s.variables?.markerAttachments
                                                ?.bearing &&
                                                s.variables?.markerAttachments
                                                    ?.bearing.enabled ==
                                                    null) ||
                                            s.variables?.markerAttachments
                                                ?.bearing?.enabled === true
                                                ? s.variables.markerAttachments
                                                      .bearing
                                                : null,
                                    },
                                    opacity: L_.layers.opacity[s.name],
                                    minZoom:
                                        s.visibilitycutoff > 0
                                            ? s.visibilitycutoff
                                            : 0,
                                    maxZoom:
                                        s.visibilitycutoff < 0
                                            ? s.visibilitycutoff
                                            : 100,
                                }
                            )
                        }
                    }
                }
            }
        }

        if (globeOnly != true) {
            if (!ignoreToggleStateChange) {
                if (on) {
                    L_.layers.on[s.name] = false
                    // A layer that tracks its requests asks for everything
                    // again when switched back on, so its health starts over.
                    if (layerRequests[s.name]) {
                        L_.restartLayerVerdict(s.name)
                        L_.setLayerLoadStatus(s.name, null)
                    }
                }
                if (!on) L_.layers.on[s.name] = true
            }

            if (s.type === 'vector') L_._updatePairings(s.name, !on)

            if (
                !on &&
                s.type === 'vector' &&
                skipLayerOrderSync !== true
            ) {
                L_.syncLayerOrder()
            }
            L_._refreshAnnotationEvents()

            // Toggling rereveals hidden features, so make sure they stay hidden
            if (L_.toggledOffFeatures && L_.toggledOffFeatures.length > 0) {
                L_.toggledOffFeatures.forEach((f) => {
                    L_.toggleFeature(f, false)
                })
            }
        }
        // Refresh opacity
        if (s.type === 'vector') {
            L_.setLayerOpacity(s.name, L_.layers.opacity[s.name])
        }
    },
    _refreshAnnotationEvents() {
        // Add annotation click events since onEachFeatureDefault doesn't apply to popups
        $('.mmgisAnnotation').off('click')
        $('.mmgisAnnotation').on('click', function () {
            const layerName = $(this).attr('layerId')
            const layerCode = $(this).attr('layer')
            const layer = L_.layers.layer[layerName]._layers[layerCode]
            L_.Map_.featureDefaultClick(layer.feature, layer, {
                latlng: layer._latlng,
            })
        })
    },
    // If opacity is null, reinforces opacities
    setSublayerOpacity(layerName, sublayerName, opacity) {
        layerName = L_.asLayerUUID(layerName)

        const sublayers = L_.layers.attachments[layerName] || {}
        const sublayer = sublayers[sublayerName]

        if (opacity == null) opacity = sublayer?.opacity

        if (sublayer && sublayer.opacity != null) {
            sublayer.opacity = opacity
            switch (sublayer.type) {
                case 'image_overlays':
                    $(`.${sublayer.type}_${layerName}`).css({
                        opacity: opacity,
                    })
                    break
                default:
                    break
            }
        }
    },
    toggleSublayer: function (layerName, sublayerName) {
        layerName = L_.asLayerUUID(layerName)

        const sublayers = L_.layers.attachments[layerName] || {}
        const sublayer = sublayers[sublayerName]
        if (sublayer) {
            if (sublayer.on === true) {
                switch (sublayer.type) {
                    case 'model':
                        L_.Globe_.litho.removeLayer(sublayer.layerId)
                        break
                    case 'uncertainty_ellipses':
                        L_.Globe_.litho.removeLayer(sublayer.curtainLayerId)
                        L_.Globe_.litho.removeLayer(sublayer.clampedLayerId)
                        L_.Map_.rmNotNull(sublayer.layer)
                        break
                    case 'labels':
                    case 'pairings':
                        sublayer.layer.off()
                        break
                    default:
                        L_.Map_.rmNotNull(sublayer.layer)
                        break
                }
                sublayer.on = false
            } else {
                switch (sublayer.type) {
                    case 'model':
                        L_.Globe_.litho.addLayer('model', sublayer.modelOptions)
                        break
                    case 'uncertainty_ellipses':
                        L_.Globe_.litho.addLayer(
                            'curtain',
                            sublayer.curtainOptions
                        )
                        L_.Globe_.litho.addLayer(
                            'clamped',
                            sublayer.clampedOptions
                        )
                        L_.Map_.engine.addLayer(
                            L_.Map_.nativeLayer(sublayer.layer)
                        )
                        L_.Map_.engine.setLayerZIndex(
                            L_.Map_.nativeLayer(sublayer.layer),
                            L_.layerZIndex(layerName)
                        )
                        break
                    case 'labels':
                    case 'pairings':
                        sublayer.layer.on(false, sublayer.layer)
                        break
                    default:
                        L_.Map_.engine.addLayer(
                            L_.Map_.nativeLayer(sublayer.layer)
                        )
                        L_.Map_.engine.setLayerZIndex(
                            L_.Map_.nativeLayer(sublayer.layer),
                            L_.layerZIndex(layerName)
                        )
                        L_.setSublayerOpacity(layerName, sublayerName)
                        break
                }
                sublayer.on = true
            }
        }
    },
    disableAllBut: function (siteName, skipDisabling) {
        if (L_.layers.data.hasOwnProperty(siteName)) {
            let l
            if (skipDisabling !== true) {
                for (let i = 0; i < L_.layers.dataFlat.length; i++) {
                    l = L_.layers.dataFlat[i]
                    if (L_.layers.on[l.name] == true) {
                        if (l.name != 'Mars Overview') L_.toggleLayer(l)
                    }
                    if (L_.layers.on['Mars Overview'] === false) {
                        if (l.name === 'Mars Overview') L_.toggleLayer(l)
                    }
                }
            }

            for (let n in L_._layersParent) {
                if (L_._layersParent[n] === siteName && L_.layers.data[n]) {
                    l = L_.layers.data[n]
                    if (
                        l.visibility === true && // initial visibility
                        L_.layers.on[l.name] === false
                    ) {
                        L_.toggleLayer(l)
                    }
                }
            }
        }
    },
    // Simply if visibility was set as true in the json,
    // add the layer
    // onlyTheseLayers: ['array', 'of', 'layer', 'names']
    addVisible: function (map_, onlyTheseLayers) {
        var engine = null
        if (map_ == null) {
            if (L_.Map_ == null) {
                console.warn(
                    "Can't addVisible layers before Map_ is initialized."
                )
                return
            }
            engine = L_.Map_.engine
        } else {
            engine = map_.engine
        }
        if (engine == null) {
            console.warn(
                "Can't addVisible layers before map engine is initialized."
            )
            return
        }
        for (var i = L_.layers.dataFlat.length - 1; i >= 0; i--) {
            if (
                (onlyTheseLayers == null ||
                    onlyTheseLayers.includes(L_.layers.dataFlat[i].name)) &&
                L_.layers.on[L_.layers.dataFlat[i].name] === true &&
                (L_.layers.dataFlat[i].type === 'model' ||
                    L_.layers.layer[L_.layers.dataFlat[i].name] != null)
            ) {
                // Add Map layers
                if (L_.layers.layer[L_.layers.dataFlat[i].name]) {
                    try {
                        if (L_.layers.attachments[L_.layers.dataFlat[i].name]) {
                            for (let s in L_.layers.attachments[
                                L_.layers.dataFlat[i].name
                            ]) {
                                const sublayer =
                                    L_.layers.attachments[
                                        L_.layers.dataFlat[i].name
                                    ][s]
                                if (sublayer.on) {
                                    switch (sublayer.type) {
                                        case 'model':
                                            L_.Globe_.litho.addLayer(
                                                'model',
                                                sublayer.modelOptions
                                            )
                                            break
                                        case 'uncertainty_ellipses':
                                            L_.Globe_.litho.addLayer(
                                                'curtain',
                                                sublayer.curtainOptions
                                            )
                                            L_.Globe_.litho.addLayer(
                                                'clamped',
                                                sublayer.clampedOptions
                                            )
                                            engine.addLayer(
                                                L_.Map_.nativeLayer(
                                                    sublayer.layer
                                                )
                                            )
                                            break
                                        case 'labels':
                                        case 'pairings':
                                            if (sublayer.layer)
                                                sublayer.layer.on(
                                                    false,
                                                    sublayer.layer
                                                )
                                            break
                                        default:
                                            engine.addLayer(
                                                L_.Map_.nativeLayer(
                                                    sublayer.layer
                                                )
                                            )
                                            break
                                    }
                                }
                            }
                        }
                        // By uuid, so the engine acts on the instance it
                        // holds rather than the object built at creation,
                        // which may since have been refreshed.
                        engine.setLayerVisibility(
                            L_.layers.dataFlat[i].name,
                            L_.assessLayerDataCoverage(L_.layers.dataFlat[i])
                        )
                        engine.setLayerZIndex(
                            L_.layers.dataFlat[i].name,
                            L_.layerZIndex(L_.layers.dataFlat[i].name)
                        )

                        // Ensure video layers start muted when added to map
                        if (L_.layers.dataFlat[i].type === 'video') {
                            const videoLayer =
                                L_.layers.layer[L_.layers.dataFlat[i].name]
                            if (videoLayer && videoLayer.getElement) {
                                const videoElement = videoLayer.getElement()
                                if (videoElement) {
                                    videoElement.muted = true
                                    videoElement.setAttribute('muted', 'true')
                                }
                            }
                        }
                        // Refresh opacity
                        if (L_.layers.dataFlat[i].type === 'vector') {
                            const lname = L_.layers.dataFlat[i].name
                            setTimeout(() => {
                                L_.setLayerOpacity(
                                    lname,
                                    L_.layers.opacity[lname]
                                )
                            }, 300)
                        }
                    } catch (e) {
                        console.log(e)
                        console.warn(
                            'Warning: Failed to add layer to map: ' +
                                L_.layers.dataFlat[i].name
                        )
                    }
                }

                // Add Globe layers
                const s = L_.layers.dataFlat[i]
                let layerUrl = s.url
                if (!F_.isUrlAbsolute(layerUrl))
                    layerUrl = L_.missionPath + layerUrl
                if (
                    s.type === 'tile' ||
                    s.type === 'data' ||
                    s.type === 'vectortile'
                ) {
                    let demUrl = s.demtileurl
                    if (!F_.isUrlAbsolute(demUrl))
                        demUrl = L_.missionPath + demUrl
                    if (s.demtileurl == undefined) demUrl = undefined
                    if (s.type === 'tile')
                        L_.Globe_.litho.addLayer('tile', {
                            name: s.name,
                            order: L_._layersOrdered,
                            on: L_.layers.opacity[s.name],
                            format: s.tileformat || 'tms',
                            formatOptions: {},
                            demFormat: s.tileformat || 'tms',
                            demFormatOptions: {
                                correctSeams: s.tileformat === 'wms',
                                wmsParams: {},
                            },
                            parser: s.demparser || null,
                            path: layerUrl,
                            demPath: demUrl,
                            opacity: L_.layers.opacity[s.name],
                            minZoom: s.minZoom,
                            maxZoom: s.maxNativeZoom,
                            //boundingBox: s.boundingBox,
                            time: s.time,
                        })
                } else if (s.type === 'model') {
                    L_.Globe_.litho.addLayer('model', {
                        name: s.name,
                        order: L_._layersOrdered,
                        on: true,
                        path: layerUrl,
                        opacity: L_.layers.opacity[s.name],
                        position: {
                            longitude: s.position?.longitude || 0,
                            latitude: s.position?.latitude || 0,
                            elevation: s.position?.elevation || 0,
                        },
                        scale: s.scale || 1,
                        rotation: {
                            // y-up is away from planet center. x is pitch, y is yaw, z is roll
                            x: s.rotation?.x || 0,
                            y: s.rotation?.y || 0,
                            z: s.rotation?.z || 0,
                        },
                    })
                } else if (s.type != 'header') {
                    if (typeof L_.layers.layer[s.name].toGeoJSON === 'function')
                        L_.Globe_.litho.addLayer(
                            s.type == 'vector'
                                ? s.layer3dType || 'clamped'
                                : s.type,
                            {
                                name: s.name,
                                order: L_._layersOrdered, // Since higher order in litho is on top
                                on: L_.layers.opacity[s.name] ? true : false,
                                geojson: L_.layers.layer[s.name].toGeoJSON(
                                    L_.GEOJSON_PRECISION
                                ),
                                onClick: (feature, lnglat, layer) => {
                                    this.selectFeature(layer.name, feature)
                                },
                                useKeyAsHoverName: s.useKeyAsName,
                                style: {
                                    // Prefer feature[f].properties.style values
                                    letPropertiesStyleOverride: true, // default false
                                    default: {
                                        fillColor: s.style?.fillColor, //Use only rgb and hex. No css color names
                                        fillOpacity: parseFloat(
                                            s.style?.fillOpacity
                                        ),
                                        color: s.style?.color,
                                        weight: s.style?.weight,
                                        radius: s.radius,
                                    },
                                    bearing:
                                        (s.variables?.markerAttachments
                                            ?.bearing &&
                                            s.variables?.markerAttachments
                                                ?.bearing.enabled == null) ||
                                        s.variables?.markerAttachments?.bearing
                                            ?.enabled === true
                                            ? s.variables.markerAttachments
                                                  .bearing
                                            : null,
                                },
                                opacity: L_.layers.opacity[s.name],
                                minZoom:
                                    s.visibilitycutoff > 0
                                        ? s.visibilitycutoff
                                        : null,
                                maxZoom:
                                    s.visibilitycutoff < 0
                                        ? s.visibilitycutoff
                                        : null,
                            }
                        )
                }
            }
        }

        L_._refreshAnnotationEvents()
    },
    addGeoJSONData: function (layer, geojson, keepLastN, stopLoops) {
        if (layer._sourceGeoJSON) {
            if (layer._sourceGeoJSON.features)
                if (geojson.features)
                    layer._sourceGeoJSON.features =
                        layer._sourceGeoJSON.features.concat(geojson.features)
                else layer._sourceGeoJSON.features.push(geojson)
            else
                layer._sourceGeoJSON = F_.getBaseGeoJSON(
                    geojson.features
                        ? geojson.features
                        : geojson.length > 0 && geojson[0].type === 'Feature'
                          ? geojson
                          : null
                )
            if (keepLastN && keepLastN > 0) {
                layer._sourceGeoJSON.features =
                    layer._sourceGeoJSON.features.slice(-1 * keepLastN)
            }
        }

        // Don't add data if hidden
        if (
            L_.layers.data[layer._layerName] &&
            F_.getIn(
                L_.layers.data[layer._layerName],
                'variables.hideMainFeature'
            ) === true
        )
            return
        const initialOn = L_.layers.on[layer._layerName]
        // Remove layer
        L_.Map_.rmNotNull(L_.layers.layer[layer._layerName])
        // Remove sublayers
        L_.syncSublayerData(layer._layerName, true)
        // Remake Layer
        L_.Map_.makeLayer(
            L_.layers.data[layer._layerName],
            true,
            layer._sourceGeoJSON,
            null,
            null,
            stopLoops
        ).catch((e) => {
            console.error(
                `ERROR - addGeoJSONData: Failed to make layer ${layer._layerName}`,
                e
            )
        })

        if (initialOn) {
            L_.toggleLayerHelper(
                L_.layers.data[layer._layerName],
                false
            ).catch((e) => {
                console.error(
                    `ERROR - addGeoJSONData: Failed to make layer ${layer._layerName}`,
                    e
                )
            })
            L_.layers.on[layer._layerName] = true
        }
        //L_.syncSublayerData(layer._layerName)
        if (initialOn) {
            // Reselect activeFeature
            if (L_.activeFeature) {
                L_.selectFeature(
                    L_.activeFeature.layerName,
                    L_.activeFeature.feature
                )
            }
        }
    },
    clearGeoJSONData: function (layer) {
        if (layer._sourceGeoJSON) layer._sourceGeoJSON = F_.getBaseGeoJSON()
        layer.clearLayers()

        // If for some reason we still have layers, explicitly clear them
        if (Object.keys(layer._layers).length > 0) {
            layer.eachLayer((innerLayer) => {
                if (innerLayer._layers) innerLayer.clearLayers()
                if (layer.hasLayer(innerLayer)) layer.removeLayer(innerLayer)
                else {
                    L_.Map_.rmNotNull(innerLayer)
                }
            })
            layer._layers = {}
        }
    },
    setStyle(layer, newStyle) {
        try {
            layer.setStyle(newStyle)
        } catch (err) {}
    },
    setActiveFeature(layer) {
        if (layer && layer.feature && layer.options?.layerName)
            L_.activeFeature = {
                feature: layer.feature,
                layerName: layer.options.layerName,
                layer: layer,
            }
        else L_.activeFeature = null

        L_.setLastActiveFeature(layer)
        L_.resetLayerFills()
        L_.highlight(layer)
        L_.Map_.activeLayer = layer

        if (L_.Map_.activeLayer) L_.Map_._justSetActiveLayer = true

        Description.updatePoint(L_.Map_.activeLayer)

        if (layer) {
            const props = layer.feature?.properties || layer.properties || {}

            // Highlight the feature in Globe
            if (
                L_.Globe_ &&
                L_.Globe_.highlight &&
                layer.feature &&
                layer.options?.layerName
            ) {
                L_.Globe_.highlight(layer.options.layerName, layer.feature)
            }

            L_.Viewer_.highlight(layer)
        }

        ToolController_.notifyActiveTool('setActiveFeature', L_.activeFeature)

        if (!L_.activeFeature) {
            L_.clearVectorLayerInfo()
        }
    },
    highlight(layer, forceColor) {
        if (layer == null) return
        const color =
            forceColor ||
            (L_.configData.look && L_.configData.look.highlightcolor) ||
            'red'
        try {
            if (
                layer.feature?.properties?.annotation === true &&
                layer._container
            ) {
                // Annotation
                $(layer._container)
                    .find('.mmgisAnnotation')
                    .css('color', 'lime')
            } else if (layer.feature?.properties?.arrow === true) {
                // Arrow
                $(`.LayerArrow_${layer._idx}.mmgisArrowOutline`).css(
                    'stroke',
                    color
                )
            } else {
                const savedOptions = JSON.parse(JSON.stringify(layer.options))
                layer.setStyle({
                    color: color,
                    stroke: color,
                    weight: 4,
                })
                layer.options = savedOptions

                // For some odd reason sometimes the first style does not work
                // This makes sure it does
                setTimeout(() => {
                    const savedOptions2 = JSON.parse(
                        JSON.stringify(layer.options)
                    )
                    if (
                        layer.options.color != color &&
                        layer.options.stroke != color
                    ) {
                        layer.setStyle({
                            color: color,
                            stroke: color,
                            weight: 4,
                        })
                        layer.options = savedOptions2
                    }
                }, 100)
            }
        } catch (err) {
            if (layer._icon)
                layer._icon.style.filter = `drop-shadow(${color}  2px 0px 0px) drop-shadow(${color}  -2px 0px 0px) drop-shadow(${color}  0px 2px 0px) drop-shadow(${color} 0px -2px 0px)`
        }
        try {
            //layer.bringToFront()
        } catch (err) {}
    },
    toggleFeature(layer, on) {
        const display = on ? 'inherit' : 'none'
        layer._hidden = !on
        let layers = [layer]

        if (layer.hasOwnProperty('_layers')) {
            // Arrow
            const innerLayers = layer._layers
            Object.keys(innerLayers).forEach((k) => {
                layers.push(innerLayers[k])
            })
        }

        if (layer._isArrow) {
            $(`.LayerArrow_${layer._idx}`).css('display', display)
        }

        layers.forEach((l) => {
            if (l._path) {
                l._path.style.display = display
            }
            if (l._container) {
                l._container.style.display = display
            }
            if (l._icon) {
                l._icon.style.display = display
            }
        })
        L_.toggledOffFeatures = L_.toggledOffFeatures || []
        const tofIdx = L_.toggledOffFeatures.indexOf(layer)

        if (layer._hidden && tofIdx === -1) L_.toggledOffFeatures.push(layer)
        else if (!layer._hidden && tofIdx >= 0) {
            L_.toggledOffFeatures.splice(tofIdx, 1)
        }
    },
    unhideAllFeatures() {
        if (L_.toggledOffFeatures) {
            for (let i = L_.toggledOffFeatures.length - 1; i >= 0; i--)
                L_.toggleFeature(L_.toggledOffFeatures[i], true)
        }
        L_.syncLayerOrder()
        L_.setActiveFeature(L_.activeFeature?.layer)
        L_._refreshAnnotationEvents()
    },
    /**
     *
     * @param {string[]} forceLayerNames - Enforce visibilities per layer
     */
    enforceVisibilityCutoffs: function (forceLayerNames) {
        const layerNames = forceLayerNames || Object.keys(L_.layers.layer)

        layerNames.forEach((layerName) => {
            const layerDisplayName = layerName
            layerName = L_.asLayerUUID(layerName)
            let layerObj = L_.layers.data[layerName]
            let layer = L_.layers.layer[layerName]

            if (layerObj == null && layerDisplayName.includes('DrawTool'))
                layerObj = {
                    type: 'vector',
                }

            if (layer && layer.length == null) layer = [layer]

            // vector, loaded and on
            if (
                layerObj != null &&
                layerObj.type === 'vector' &&
                layer &&
                (L_.layers.data[layerName]
                    ? L_.Map_.map.hasLayer(L_.layers.layer[layerName])
                    : true)
            ) {
                let minZoom = null
                let maxZoom = null
                if (
                    layerObj.hasOwnProperty('minZoom') ||
                    layerObj.hasOwnProperty('maxZoom')
                ) {
                    minZoom = layerObj.minZoom != null ? layerObj.minZoom : null
                    maxZoom = layerObj.maxZoom != null ? layerObj.maxZoom : null
                } else if (layerObj.hasOwnProperty('visibilitycutoff')) {
                    // Backwards compatibility
                    minZoom =
                        layerObj.visibilitycutoff > 0
                            ? layerObj.visibilitycutoff
                            : null
                    maxZoom =
                        layerObj.visibilitycutoff < 0
                            ? layerObj.visibilitycutoff
                            : null
                }

                minZoom = minZoom != null ? minZoom : 0
                maxZoom = maxZoom != null ? maxZoom : 100

                for (let i = 0; i < layer.length; i++) {
                    if (layer[i]) {
                        if (layer[i].feature) {
                            L_._setVisibilityCutoffInternal(
                                layer[i],
                                minZoom,
                                maxZoom
                            )
                        }
                        if (layer[i]._layers)
                            for (let layerId in layer[i]._layers) {
                                L_._setVisibilityCutoffInternal(
                                    layer[i]._layers[layerId],
                                    minZoom,
                                    maxZoom
                                )
                            }
                    }
                }
            }
        })
    },
    _setVisibilityCutoffInternal: function (l, minZoom, maxZoom) {
        if (l._hidden === true) return

        let featureMinZoom = null
        let featureMaxZoom = null
        if (l.feature?.properties?.style?.minZoom != null)
            featureMinZoom = l.feature.properties.style.minZoom
        if (l.feature?.properties?.style?.maxZoom != null)
            featureMaxZoom = l.feature.properties.style.maxZoom

        if (
            F_.isInZoomRange(
                featureMinZoom != null ? featureMinZoom : minZoom,
                featureMaxZoom != null ? featureMaxZoom : maxZoom,
                L_.Map_.map.getZoom()
            )
        ) {
            if (l._path) l._path.style.display = 'inherit'
            if (l._container) l._container.style.display = 'inherit'
            if (l._icon) l._icon.style.display = 'inherit'
        } else {
            if (l._path) l._path.style.display = 'none'
            if (l._container) l._container.style.display = 'none'
            if (l._icon) l._icon.style.display = 'none'
        }
    },
    addArrowToMap: function (
        layerId,
        start,
        end,
        style,
        feature,
        index,
        indexedCallback,
        withClass
    ) {
        const className = withClass ? `mmgisArrow LayerArrow_${index}` : ''
        const classNameOutline = withClass ? ' mmgisArrowOutline' : ''
        let line

        let length
        if (isNaN(style.length)) length = false
        else length = parseInt(style.length)

        line = new L.Polyline([end, start], {
            color: style.color,
            weight: style.width + style.weight,
        })
        let arrowBodyOutline
        if (length === false) {
            arrowBodyOutline = new L.Polyline([start, end], {
                color: style.color,
                weight: style.width + style.weight,
                dashArray: style.dashArray,
                lineCap: style.lineCap,
                lineJoin: style.lineJoin,
                className: className + classNameOutline,
            })
        } else {
            arrowBodyOutline = L.polylineDecorator(line, {
                patterns: [
                    {
                        offset: length / 2 + 'px',
                        repeat: 0,
                        symbol: L.Symbol.dash({
                            pixelSize: style.length,
                            polygon: false,
                            pathOptions: {
                                stroke: true,
                                color: style.color,
                                weight: style.width + style.weight,
                                dashArray: style.dashArray,
                                lineCap: style.lineCap,
                                lineJoin: style.lineJoin,
                                className: className + classNameOutline,
                            },
                        }),
                    },
                ],
            })
        }
        line = new L.Polyline([start, end], {
            color: style.color,
            weight: style.width + style.weight,
            className: className,
        })
        var arrowHeadOutline = L.polylineDecorator(line, {
            patterns: [
                {
                    offset: '100%',
                    repeat: 0,
                    symbol: L.Symbol.arrowHead({
                        pixelSize: style.radius,
                        polygon: false,
                        pathOptions: {
                            stroke: true,
                            color: style.color,
                            weight: style.width + style.weight,
                            lineCap: style.lineCap,
                            lineJoin: style.lineJoin,
                            className: className + classNameOutline,
                        },
                    }),
                },
            ],
        })
        line = new L.Polyline([end, start], {
            color: style.fillColor,
            weight: style.width,
            className: className,
        })
        var arrowBody
        if (length === false) {
            arrowBody = new L.Polyline([start, end], {
                color: style.fillColor,
                weight: style.width,
                dashArray: style.dashArray,
                lineCap: style.lineCap,
                lineJoin: style.lineJoin,
                className: className,
            })
        } else {
            arrowBody = L.polylineDecorator(line, {
                patterns: [
                    {
                        offset: length / 2 + 'px',
                        repeat: 0,
                        symbol: L.Symbol.dash({
                            pixelSize: style.length,
                            polygon: false,
                            pathOptions: {
                                stroke: true,
                                color: style.fillColor,
                                weight: style.width,
                                dashArray: style.dashArray,
                                lineCap: style.lineCap,
                                lineJoin: style.lineJoin,
                                className: className,
                            },
                        }),
                    },
                ],
            })
        }
        line = new L.Polyline([start, end], {
            color: style.fillColor,
            weight: style.width,
            className: className,
        })
        var arrowHead = L.polylineDecorator(line, {
            patterns: [
                {
                    offset: '100%',
                    repeat: 0,
                    symbol: L.Symbol.arrowHead({
                        pixelSize: style.radius,
                        polygon: false,
                        pathOptions: {
                            stroke: true,
                            color: style.fillColor,
                            weight: style.width,
                            lineCap: style.lineCap,
                            lineJoin: style.lineJoin,
                            className: className,
                        },
                    }),
                },
            ],
        })

        if (layerId == null) {
            const arrowLayer = L.layerGroup([
                arrowBodyOutline,
                arrowHeadOutline,
                arrowBody,
                arrowHead,
            ])
            arrowLayer.start = start
            arrowLayer.end = end
            arrowLayer.feature = feature

            arrowLayer._isArrow = true
            arrowLayer._idx = index
            arrowLayer.toGeoJSON = function () {
                return feature
            }
            return arrowLayer
        } else {
            if (index == null) index = L_.layers.layer[layerId].length
            L_.Map_.rmNotNull(L_.layers.layer[layerId][index])
            L_.layers.layer[layerId][index] = L.layerGroup([
                arrowBodyOutline,
                arrowHeadOutline,
                arrowBody,
                arrowHead,
            ]).addTo(L_.Map_.map)
            L_.layers.layer[layerId][index]._isArrow = true
            L_.layers.layer[layerId][index]._idx = index
            L_.layers.layer[layerId][index].start = start
            L_.layers.layer[layerId][index].end = end
            L_.layers.layer[layerId][index].feature = feature
            if (typeof indexedCallback === 'function') indexedCallback()
        }
    },
    createAnnotation: function (
        feature,
        className,
        layerId,
        id1,
        id2,
        andAddToMap
    ) {
        if (id2 == null) id2 = 0

        className = className.replace(/ /g, '_')
        //Remove previous annotation if any
        $(`#${className}_${id1}_${id2}`)
            .parent()
            .parent()
            .parent()
            .parent()
            .remove()

        const s = feature.properties.style
        const styleString =
            (s.color != null
                ? 'text-shadow: ' +
                  F_.getTextShadowString(s.color, s.strokeOpacity, s.weight) +
                  '; '
                : '') +
            (s.fillColor != null ? 'color: ' + s.fillColor + '; ' : '') +
            (s.fontSize != null ? 'font-size: ' + s.fontSize + '; ' : '') +
            (s.rotation != null
                ? 'transform: rotateZ(' +
                  parseInt(!isNaN(s.rotation) ? s.rotation : 0) * -1 +
                  'deg); '
                : '')

        const id = className + '_' + id1 + '_' + id2
        // prettier-ignore
        const popup = L.popup({
            className: `leaflet-popup-annotation`,
            closeButton: false,
            autoClose: false,
            closeOnEscapeKey: false,
            closeOnClick: false,
            autoPan: false,
            offset: new L.point(0, 3),
            interactive: true,
            bubblingMouseEvents: true
        })
            .setLatLng(
                new L.LatLng(
                    feature.geometry.coordinates[1],
                    feature.geometry.coordinates[0]
                )
            )
            .setContent(
                "<div>" +
                    `<div id='${id}'` +
                    ` class='${className === 'DrawToolAnnotation' ? 'drawToolAnnotation' : 'mmgisAnnotation'} ${className}_${id1} blackTextBorder'` +
                    " layer='" + id1 +
                    "' layerId='" + layerId + 
                    (L_.layers.layer[layerId] != null ? "' index='" + L_.layers.layer[layerId].length : '') +
                    "' style='" + styleString + "'>" +
                    `${feature.properties.name.replace(/[<>;{}]/g, '')}`,
                    '</div>' +
                '</div>'
            )

        if (popup?._contentNode?._leaflet_events)
            Object.keys(popup._contentNode._leaflet_events).forEach((ev) => {
                delete popup._contentNode._leaflet_events[ev]
            })

        popup._isAnnotation = true
        popup._annotationParams = {
            feature,
            className,
            layerId,
            id1,
            id2,
            andAddToMap,
        }
        popup.feature = feature
        popup.options = popup.options || {}
        popup.options.layerName = layerId
        popup.toGeoJSON = function () {
            return feature
        }

        if (andAddToMap) {
            popup.addTo(L_.Map_.map)
            L_.removePopupStopPropogationFunctions(popup)
            L_.layers.layer[layerId].push(popup)
        } else {
            setTimeout(() => {
                L_.removePopupStopPropogationFunctions(popup)
            }, 2000)
        }

        return popup
    },
    removePopupStopPropogationFunctions(popup) {
        if (popup?._contentNode?._leaflet_events)
            Object.keys(popup._contentNode._leaflet_events).forEach((ev) => {
                document
                    .querySelectorAll('.leaflet-popup-content')
                    .forEach(function (elm) {
                        // Now do something with my button
                        elm.removeEventListener(
                            'wheel',
                            popup._contentNode._leaflet_events[ev]
                        )
                    })
            })

        if (popup?._container?.children?.[0]?._leaflet_events)
            Object.keys(popup._container.children[0]._leaflet_events).forEach(
                (ev) => {
                    document
                        .querySelectorAll('.leaflet-popup-content-wrapper')
                        .forEach(function (elm) {
                            // Now do something with my button
                            elm.removeEventListener(
                                ev.replace(/\d+$/, ''),
                                popup._container.children[0]._leaflet_events[ev]
                            )
                        })
                }
            )
    },
    // Records a layer's load health, the latest verdict on the layer as a
    // whole, and broadcasts each change. A null status forgets what was held.
    setLayerLoadStatus: function (name, status, message, summary) {
        message = message ?? null
        const prev = L_.layers.loadStatus[name]
        if (status == null) {
            if (!prev) return
            delete L_.layers.loadStatus[name]
        } else {
            const inView = layerViewData[name]
            const next = {
                status,
                message,
                ...(summary && { summary }),
                ...(inView && { inView }),
            }
            if (prev && sameLoadStatus(prev, next)) return
            L_.layers.loadStatus[name] = next
        }
        if (window.mmgisAPI)
            window.mmgisAPI.emit('layers:loadStatusChanged', {
                layerName: name,
                status: null,
                message: null,
                ...L_.layers.loadStatus[name],
            })
    },
    // Records whether the tiles a layer has in view hold any data (null
    // where that cannot be said). It rides on the load health as `inView`,
    // apart from the status: a layer with nothing to show here has not failed.
    setLayerViewData: function (name, hasData) {
        if (hasData == null) delete layerViewData[name]
        else layerViewData[name] = hasData ? 'data' : 'empty'
        const held = L_.layers.loadStatus[name]
        if (held)
            L_.setLayerLoadStatus(name, held.status, held.message, held.summary)
    },
    // Starts a layer's load verdict over, for a layer about to request
    // something else (another time, a refresh, a reload). Requests already
    // out no longer count.
    restartLayerVerdict: function (name) {
        const requests = layerRequests[name]
        if (!requests) return
        requests.epoch += 1
        requests.tally = newRequestTally()
        requests.spellEmpty = requests.spellOther = false
    },
    // Marks one tile request for a layer as started and returns the function
    // that settles it, with its outcome and reason. The layer reads as
    // loading until LOADING_IDLE_GRACE_MS after its last request settles.
    //
    // Outcomes are counted since the verdict last started over and give the
    // load health with those counts as its summary: 'ok' once anything has
    // loaded, 'error' when a spell ends with failures and nothing loaded.
    // A spell of only empty tiles is 'ok'; one with no outcomes changes nothing.
    trackLayerRequest: function (name) {
        if (forgetOnRequest.delete(name)) L_.setLayerLoadStatus(name, null)
        const requests = (layerRequests[name] ??= {
            count: 0,
            idleTimer: null,
            epoch: 0,
            tally: newRequestTally(),
            // Whether the spell under way has seen an empty tile, and any
            // other outcome.
            spellEmpty: false,
            spellOther: false,
        })
        requests.count += 1
        if (requests.idleTimer != null) {
            clearTimeout(requests.idleTimer)
            requests.idleTimer = null
        } else if (requests.count === 1) L_._setLayerLoading(name, true)
        const { epoch } = requests
        let settled = false
        return function (outcome, reason) {
            // A layer removed since, even one added back, is not this one.
            if (settled || layerRequests[name] !== requests) return
            settled = true
            // One asked for before the verdict started over counts for nothing.
            if (epoch === requests.epoch && outcome != null) {
                countRequest(requests.tally, outcome, reason)
                if (outcome === 'empty') requests.spellEmpty = true
                else requests.spellOther = true
                if (
                    outcome === 'ok' &&
                    L_.layers.loadStatus[name]?.status !== 'ok'
                )
                    L_.setLayerLoadStatus(name, 'ok')
            }
            requests.count -= 1
            if (requests.count > 0) return
            requests.idleTimer = setTimeout(() => {
                requests.idleTimer = null
                const { tally, spellEmpty, spellOther } = requests
                requests.spellEmpty = requests.spellOther = false
                const [failure] = Object.keys(tally.failed)
                if (spellOther && tally.loaded === 0 && failure != null)
                    L_.setLayerLoadStatus(
                        name,
                        'error',
                        isNaN(failure)
                            ? 'Tile request failed'
                            : `Tile request turned away (${failure})`,
                        structuredClone(tally)
                    )
                else if (spellEmpty || spellOther)
                    L_.setLayerLoadStatus(name, 'ok', null, structuredClone(tally))
                L_._setLayerLoading(name, false)
            }, LOADING_IDLE_GRACE_MS)
        }
    },
    _setLayerLoading: function (name, loading) {
        if (loading) L_.layers.loading[name] = true
        else delete L_.layers.loading[name]
        if (window.mmgisAPI)
            window.mmgisAPI.emit('layers:loadingChanged', {
                layerName: name,
                loading,
            })
    },
    // A layer's data-coverage record. Always stored — the request handler
    // serves the freshest window — but announced only when the verdict or
    // the coverage itself changes: every time step re-evaluates every
    // time-enabled layer, and a scrubbed timeline would otherwise emit
    // thousands of identical events.
    setLayerDataCoverage: function (name, record) {
        const prev = L_.layers.dataCoverage[name]
        L_.layers.dataCoverage[name] = record
        if (isSameCoverage(prev, record)) return
        if (window.mmgisAPI)
            window.mmgisAPI.emit('layers:dataCoverageChanged', {
                layerName: name,
                ...record,
            })
    },
    // Evaluates a layer at the current time, records the result, and answers
    // whether the layer may show. Asked only where the engine is then told
    // the answer, so coverageHidden tracks the engine.
    assessLayerDataCoverage: function (layer, evenIfControlled) {
        const record = evaluateLayerDataCoverage(layer)
        L_.setLayerDataCoverage(layer.name, record)
        const hidden =
            record.outOfDataRange && isCoverageGated(layer, evenIfControlled)
        if (hidden) L_.layers.coverageHidden[layer.name] = true
        else delete L_.layers.coverageHidden[layer.name]
        return !hidden
    },
    setLayerOpacity: function (name, newOpacity) {
        newOpacity = parseFloat(newOpacity)
        // LithoSphere is not a map engine; the globe keeps its own path.
        if (L_.Globe_) L_.Globe_.litho.setLayerOpacity(name, newOpacity)

        const l = L_.layers.layer[name]
        const engine = L_.Map_?.engine

        // The configured fill opacity is what the slider scales. Read from
        // config so there is one source of truth.
        const configuredFill =
            L_.layers.data[name]?.style?.fillOpacity != null
                ? parseFloat(L_.layers.data[name].style.fillOpacity)
                : 1

        // Recorded first: the registry is the sole source of truth for a
        // layer's opacity (getLayerOpacity reads it, and layer creation seeds
        // itself from it). If an attachment below throws, a write down here
        // would be skipped along with the marker pass and the layer would come
        // back at the wrong opacity.
        L_.layers.opacity[name] = newOpacity

        // An MMGIS layer is a compound — main layer plus attachment
        // decorations. The caller iterates the parts and asks the engine once
        // per part; the adapter never learns what an attachment is. Skipped
        // here: the load-failure sentinel (false) and aggregate arrays,
        // neither of which is a layer the engine holds.
        if (engine && l && l !== false && !Array.isArray(l)) {
            // nativeLayer unwraps the main layer, whose registry entry may be
            // a wrapper carrying `._deckLayer` rather than the engine's own
            // layer. Attachments below are passed raw because they are always
            // plain Leaflet objects, never wrapped.
            engine.setLayerOpacity(L_.Map_.nativeLayer(l), newOpacity, {
                fillOpacity: newOpacity * configuredFill,
            })

            const sublayers = L_.layers.attachments[name]
            for (const sub in sublayers || {}) {
                const attachment = sublayers[sub]
                // 'models' render on the globe only — no 2D layer to dim.
                if (
                    attachment === false ||
                    attachment.layer == null ||
                    ['models'].includes(sub)
                )
                    continue

                // Decoration dimming factors are product behaviour, not
                // engine mechanics, so they are applied here and passed in
                // as absolute values.
                const isEllipses = sub === 'uncertainty_ellipses'
                engine.setLayerOpacity(
                    attachment.layer,
                    newOpacity * (isEllipses ? 0.8 : 1),
                    {
                        fillOpacity:
                            newOpacity *
                            configuredFill *
                            (isEllipses ? 0.25 : 1),
                    }
                )
            }
        }

        // Marker elements carry a class keyed by layer name, assigned when
        // the marker is built. No engine holds a handle on them, so their
        // opacity is set on the DOM here rather than through an engine call.
        $(`.leafletMarkerShape_${F_.getSafeName(name)}`).css({
            opacity: newOpacity,
        })

        if (L_.activeFeature?.layer && L_.activeFeature.layerName === name) {
            L_.highlight(L_.activeFeature.layer)
        }
    },
    getLayerOpacity: function (name) {
        // A layer that was never built has no opacity to report. Everything
        // else reads the registry, which is authoritative for both engines —
        // layer options are not a source of opacity.
        if (L_.layers.layer[name] == null) return 0
        return L_.layers.opacity[name] ?? 1
    },
    setLayerFilter: function (name, filter, value) {
        // Clear
        if (filter === 'clear') {
            L_.layers.filters[name] = {}
            if (L_.Globe_) {
                L_.Globe_.litho.setLayerFilterEffect(name, 'brightness', 1)
                L_.Globe_.litho.setLayerFilterEffect(name, 'contrast', 1)
                L_.Globe_.litho.setLayerFilterEffect(name, 'saturation', 1)
                L_.Globe_.litho.setLayerFilterEffect(name, 'blendCode', 0)
            }
        }
        // Create a filters object for the layer if one doesn't exist
        L_.layers.filters[name] = L_.layers.filters[name] || {}

        // Set the new filter (if it's not 'clear')
        if (filter !== 'clear') L_.layers.filters[name][filter] = value

        // Mappings because litho names things differently
        const lithoBlendMappings = ['none', 'overlay', 'color']
        const lithoFilterMappings = {
            brightness: 'brightness',
            contrast: 'contrast',
            saturate: 'saturation',
            saturation: 'saturation',
        }

        if (typeof L_.layers.layer[name].updateFilter === 'function') {
            let filterArray = []
            // Apply filter effects
            for (let f in L_.layers.filters[name]) {
                filterArray.push(f + ':' + L_.layers.filters[name][f])
                // For Globe/litho
                if (L_.Globe_) {
                    if (f === 'mix-blend-mode') {
                        L_.Globe_.litho.setLayerFilterEffect(
                            name,
                            'blendCode',
                            lithoBlendMappings.indexOf(
                                L_.layers.filters[name][f]
                            )
                        )
                    } else {
                        L_.Globe_.litho.setLayerFilterEffect(
                            name,
                            lithoFilterMappings[f],
                            parseFloat(L_.layers.filters[name][f])
                        )
                    }
                }
            }
            // For Map
            L_.layers.layer[name].updateFilter(filterArray)
        }
    },
    resetLayerFills: function (onlyThisLayerName) {
        // Regular Layers
        for (let key in L_.layers.layer) {
            const s = key.split('_')
            const onId = s[1] != 'master' ? parseInt(s[1]) : s[1]

            if (onlyThisLayerName != null && onlyThisLayerName !== key) continue

            if (
                (L_.layers.layer[key] &&
                    L_.layers.data[key] &&
                    (L_.layers.data[key].type === 'point' ||
                        (key.toLowerCase().indexOf('draw') === -1 &&
                            (L_.layers.data[key].type === 'vector' ||
                                L_.layers.data[key].type === 'query')))) ||
                (s[0] === 'DrawTool' && !Number.isNaN(onId))
            ) {
                if (
                    L_.layers.layer.hasOwnProperty(key) &&
                    L_.layers.layer[key] != undefined &&
                    L_.layers.data.hasOwnProperty(key) &&
                    L_.layers.data[key].style != undefined
                ) {
                    L_.layers.layer[key].eachLayer((layer) => {
                        const savedOptions = layer.options
                        const savedUseKeyAsName = layer.useKeyAsName

                        let fillColor = L_.layers.data[key].style.fillColor
                        let color = L_.layers.data[key].style.color
                        let opacity = layer.options.opacity
                        let fillOpacity = layer.options.fillOpacity
                        let weight = layer.options.weight

                        if (layer._isAnnotation) {
                            // Annotation
                            if (layer._container)
                                $(layer._container)
                                    .find('.mmgisAnnotation')
                                    .css(
                                        'color',
                                        layer.feature?.properties?.style
                                            ?.fillColor ||
                                            layer.options?.fillColor ||
                                            fillColor ||
                                            'white'
                                    )
                        } else if (layer._isArrow) {
                            // Arrow
                            $(
                                `.LayerArrow_${layer._idx}.mmgisArrowOutline`
                            ).css('stroke', '')
                        } else {
                            L_.layers.layer[key].resetStyle(layer)
                        }

                        try {
                            layer.setStyle({
                                opacity: opacity,
                                fillOpacity: fillOpacity,
                                fillColor: layer.options.fillColor || fillColor,
                                weight: parseInt(weight),
                                color: layer.options.color || color,
                                stroke: layer.options.color || color,
                            })
                        } catch (err) {
                            if (layer._icon) layer._icon.style.filter = ''
                        }
                        layer.options = savedOptions
                        layer.useKeyAsName = savedUseKeyAsName
                    })
                } else if (s[0] === 'DrawTool') {
                    for (let k in L_.layers.layer[key]) {
                        if (!L_.layers.layer[key][k]) continue
                        if ('getLayers' in L_.layers.layer[key][k]) {
                            let layer = L_.layers.layer[key][k]
                            if (!layer?.feature?.properties?.arrow) {
                                // Polygons and lines
                                layer.eachLayer(function (l) {
                                    setLayerStyle(l)
                                })
                            } else {
                                // Arrow
                                let layers = L_.layers.layer[key][k]._layers
                                const style =
                                    L_.layers.layer[key][k].feature.properties
                                        .style
                                const color = style.color
                                layers[Object.keys(layers)[0]].setStyle({
                                    color,
                                })
                                layers[Object.keys(layers)[1]].setStyle({
                                    color,
                                })
                            }
                        } else if (
                            L_.layers.layer[key][k].feature?.properties
                                ?.annotation
                        ) {
                            // Annotation
                            let layer = L_.layers.layer[key][k]
                            let id =
                                '#DrawToolAnnotation_' +
                                layer.feature.properties._.file_id +
                                '_' +
                                layer.feature.properties._.id
                            $(id).css(
                                'color',
                                layer.feature.properties.style.fillColor
                            )
                        } else if ('feature' in L_.layers.layer[key][k]) {
                            // Points (that are not annotations)
                            let layer = L_.layers.layer[key][k]
                            setLayerStyle(layer)
                        }
                    }

                    function setLayerStyle(layer) {
                        const style = layer.feature.properties.style

                        const geoColor = F_.getIn(style, 'geologic.color', null)
                        const color =
                            geoColor != null
                                ? F_.colorCodeToColor(geoColor)
                                : style.color

                        if (typeof layer.setStyle === 'function')
                            layer.setStyle({
                                color: color,
                                stroke: color,
                            })
                        else if (layer._icon?.style) {
                            layer._icon.style.filter = 'unset'
                        }
                    }
                }
            }
        }

        // Sublayers
        // Currently only coordinate_markers
        // Expects feature._style to be set
        const highlightableSublayers = ['coordinate_markers']
        for (let layerName in L_.layers.attachments) {
            if (L_.layers.attachments[layerName]) {
                for (let sublayerName in L_.layers.attachments[layerName]) {
                    if (
                        L_.layers.attachments[layerName][sublayerName] &&
                        highlightableSublayers.includes(sublayerName)
                    ) {
                        for (let sll in L_.layers.attachments[layerName][
                            sublayerName
                        ].layer._layers) {
                            try {
                                L_.layers.attachments[layerName][
                                    sublayerName
                                ].layer._layers[sll].setStyle(
                                    L_.layers.attachments[layerName][
                                        sublayerName
                                    ].layer._layers[sll].feature._style
                                )
                            } catch (err) {}
                        }
                    }
                }
            }
        }
    },
    home() {
        L_.Map_.resetView(L_.configData.msv.view)
        L_.Globe_.litho.setCenter(L_.configData.msv.view)
    },
    hasTool: function (toolName) {
        for (var i = 0; i < L_.tools.length; i++) {
            if (
                L_.tools[i].hasOwnProperty('name') &&
                L_.tools[i].name.toLowerCase() == toolName
            )
                return true
        }
        return false
    },
    getToolVars: function (toolName, withVarsFromLayers, showWarnings) {
        let vars = {}
        for (var i = 0; i < L_.tools.length; i++) {
            if (
                L_.tools[i].hasOwnProperty('name') &&
                L_.tools[i].name.toLowerCase() == toolName &&
                L_.tools[i].hasOwnProperty('variables')
            ) {
                vars = L_.tools[i].variables
            }
        }
        if (withVarsFromLayers) {
            vars.__layers = {}
            L_.layers.dataFlat.forEach((d) => {
                if (d.name != null && d?.variables?.tools?.[toolName] != null) {
                    vars.__layers[d.name] = d.variables.tools[toolName]
                }
            })
        }
        if (Object.keys(vars).length > 0) return vars
        if (showWarnings)
            console.warn(
                `WARNING: Tried to get ${toolName} Tool's config variables and failed.`
            )
        return { __noVars: true }
    },
    /**
     * @param {object} layer - leaflet layer object
     */
    setLastActiveFeature: function (layer) {
        let layerName, lat, lon, key, value
        if (layer) {
            layerName = layer.hasOwnProperty('options')
                ? layer.options.layerName
                : null
            lat = layer.hasOwnProperty('_latlng') ? layer._latlng.lat : null
            lon = layer.hasOwnProperty('_latlng') ? layer._latlng.lng : null

            if (L_.layers.data[layerName]?.variables?.useKeyAsId) {
                key = L_.layers.data[layerName].variables.useKeyAsId

                value = F_.getIn(layer.feature.properties, key)
            }
        }

        if (layerName != null && key != null && value != null) {
            L_.lastActiveFeature = {
                layerName: layerName,
                lat: null,
                lon: null,
                key: key,
                value: value,
            }
        } else if (layerName != null && lat != null && lon != null) {
            L_.lastActiveFeature = {
                layerName: layerName,
                lat: lat,
                lon: lon,
                key: null,
                value: null,
            }
        }
    },
    // relation and field are optional
    // relation is null, -1, or 1
    // if relation is 1 it'll select the next feature, -1 the previous
    // if field is null, relation is relative to initial geojson order
    // otherwise sort by field first
    selectFeature(layerName, feature, relation, field) {
        // Helper function to round coordinates to match GEOJSON_PRECISION
        const roundCoordinates = (coords, precision) => {
            if (typeof coords[0] === 'number') {
                // Single coordinate pair [lng, lat]
                return coords.map((c) => parseFloat(c.toFixed(precision)))
            } else {
                // Nested array of coordinates
                return coords.map((c) => roundCoordinates(c, precision))
            }
        }

        const roundGeometry = (geometry) => {
            if (!geometry || !geometry.coordinates) return geometry
            const rounded = JSON.parse(JSON.stringify(geometry))
            rounded.coordinates = roundCoordinates(
                rounded.coordinates,
                L_.GEOJSON_PRECISION
            )
            return rounded
        }

        let f = JSON.parse(JSON.stringify(feature))
        layerName = L_.asLayerUUID(layerName)
        const layer = L_.layers.layer[layerName]

        // If relation is a feature, override feature
        if (typeof relation === 'object' && relation.type != null) {
            f = relation
            relation = 0
        }

        if (layer) {
            const layers = layer._layers
            const layerKeys = Object.keys(layers)

            const featureWithout_ = JSON.parse(JSON.stringify(f))
            if (featureWithout_.properties?._ != null)
                delete featureWithout_.properties._
            if (featureWithout_.properties?._dataset != null)
                delete featureWithout_.properties._dataset
            if (featureWithout_.properties?._geodataset != null)
                delete featureWithout_.properties._geodataset
            if (featureWithout_.properties?.feature_id != null)
                delete featureWithout_.properties.feature_id

            for (let i = 0; i < layerKeys.length; i++) {
                const l = layerKeys[i]
                const lfeatureWithout_ = JSON.parse(
                    JSON.stringify(layers[l].feature)
                )
                if (lfeatureWithout_.properties?._ != null)
                    delete lfeatureWithout_.properties._
                if (lfeatureWithout_.properties?._dataset != null)
                    delete lfeatureWithout_.properties._dataset
                if (lfeatureWithout_.properties?._geodataset != null)
                    delete lfeatureWithout_.properties._geodataset
                if (lfeatureWithout_.properties?.feature_id != null)
                    delete lfeatureWithout_.properties.feature_id

                // Round both geometries to GEOJSON_PRECISION before comparing
                // This accounts for precision differences between Cesium (which receives
                // precision-reduced GeoJSON) and Leaflet (which has full precision)
                const roundedClickedGeometry = roundGeometry(f.geometry)
                const roundedLayerGeometry = roundGeometry(
                    layers[l].feature.geometry
                )

                const geometryMatch = F_.isEqual(
                    roundedLayerGeometry,
                    roundedClickedGeometry,
                    true
                )
                const propertiesMatch = F_.isEqual(
                    lfeatureWithout_.properties,
                    featureWithout_.properties,
                    true
                )

                if (geometryMatch && propertiesMatch) {
                    if (layers[layerKeys[i + (relation || 0)]] != null) {
                        // Set flag to prevent Globe click handler from firing
                        if (
                            L_.Globe_ &&
                            L_.Globe_.litho &&
                            L_.Globe_.litho._justSelectedFromMap !== undefined
                        ) {
                            L_.Globe_.litho._justSelectedFromMap = true
                            // Clear flag after short delay
                            if (L_.Globe_.litho._justSelectedTimeout) {
                                clearTimeout(
                                    L_.Globe_.litho._justSelectedTimeout
                                )
                            }
                            L_.Globe_.litho._justSelectedTimeout = setTimeout(
                                () => {
                                    L_.Globe_.litho._justSelectedFromMap = false
                                },
                                500
                            )
                        }

                        // Highlight the feature in Globe
                        if (L_.Globe_ && L_.Globe_.highlight) {
                            L_.Globe_.highlight(layerName, f)
                        }
                        layers[layerKeys[i + (relation || 0)]].fireEvent(
                            'click'
                        )
                    }
                    return
                }
            }
        }
    },
    // Returns any array of all the "fromProp"-like configuration fields for a layer
    getDynamicProps(layerData) {
        let dynamicProps = []
        if (layerData?.style) {
            Object.keys(layerData.style).forEach((key) => {
                if (key.endsWith('Prop'))
                    dynamicProps.push(layerData.style[key])
            })
        }
        if (layerData?.variables?.useKeyAsName) {
            dynamicProps = dynamicProps.concat(
                typeof layerData.variables.useKeyAsName === 'string'
                    ? [layerData.variables.useKeyAsName]
                    : layerData.variables.useKeyAsName
            )
        }
        return dynamicProps
    },
    /**
     * Converts lnglat geojsons into the primary coordinate type.
     * @param {object} geojson - geojson object or geojson feature
     */
    convertGeoJSONLngLatsToPrimaryCoordinates(geojson, forceType) {
        if (geojson.features) {
            const nextGeoJSON = JSON.parse(JSON.stringify(geojson))
            const convertedFeatures = []
            nextGeoJSON.features.forEach((feature) => {
                const f = JSON.parse(JSON.stringify(feature))
                F_.coordinateDepthTraversal(
                    f.geometry.coordinates,
                    (coords) => {
                        let converted = []
                        const elev = coords[2]
                        converted = L_.Coordinates.convertLngLat(
                            coords[0],
                            coords[1],
                            forceType
                        )
                        if (elev != null) converted[2] = elev
                        return converted
                    }
                )
                convertedFeatures.push(f)
            })
            nextGeoJSON.features = convertedFeatures
            nextGeoJSON._coordinates =
                L_.Coordinates.states[L_.Coordinates.mainType]
            nextGeoJSON._coordinates.type = L_.Coordinates.mainType

            return nextGeoJSON
        } else {
            // Just a single feature
            const feature = JSON.parse(JSON.stringify(geojson))
            F_.coordinateDepthTraversal(
                feature.geometry.coordinates,
                (coords) => {
                    let converted = []
                    const elev = coords[2]
                    converted = L_.Coordinates.convertLngLat(
                        coords[0],
                        coords[1],
                        forceType
                    )
                    if (elev != null) converted[2] = elev
                    return converted
                }
            )
            return feature
        }
    },
    asLayerUUID(uuid) {
        if (L_.layers.data[uuid] != null) return uuid
        if (L_.layers.nameToUUID[uuid]?.[0] != null)
            return L_.layers.nameToUUID[uuid][0]
        return null
    },
    /**
     * @param {object} - activePoint { layerUUID: , lat: lon: }
     * @returns {bool} - true only if successful
     */
    selectPoint(activePoint) {
        if (activePoint == null) return false
        // Backward pre-uuid compatibility
        activePoint.layerUUID = L_.asLayerUUID(
            activePoint.layerUUID || activePoint.layerName
        )

        if (
            activePoint.layerUUID != null &&
            activePoint.lat != null &&
            activePoint.lon != null
        ) {
            if (L_.layers.layer.hasOwnProperty(activePoint.layerUUID)) {
                let g = L_.layers.layer[activePoint.layerUUID]._layers
                for (let l in g) {
                    if (
                        g[l]?.feature?.geometry?.type &&
                        g[l].feature.geometry.type.toLowerCase() === 'point' &&
                        g[l]._latlng.lat == activePoint.lat &&
                        g[l]._latlng.lng == activePoint.lon
                    ) {
                        g[l].fireEvent('click')
                        L_._selectPointViewHelper(activePoint, g[l])
                        return true
                    }
                }
            }
        } else if (
            activePoint.layerUUID != null &&
            activePoint.key != null &&
            activePoint.value != null
        ) {
            if (L_.layers.layer.hasOwnProperty(activePoint.layerUUID)) {
                let g = L_.layers.layer[activePoint.layerUUID]._layers
                for (let l in g) {
                    if (g[l] && g[l].feature && g[l].feature.properties) {
                        if (
                            F_.getIn(
                                g[l].feature.properties,
                                activePoint.key.split('.')
                            ) == activePoint.value
                        ) {
                            g[l].fireEvent('click')
                            L_._selectPointViewHelper(activePoint, g[l])
                            return true
                        }
                    }
                }
            }
        } else if (
            activePoint.layerUUID != null &&
            activePoint.layerId != null
        ) {
            if (L_.layers.layer.hasOwnProperty(activePoint.layerUUID)) {
                let g = L_.layers.layer[activePoint.layerUUID]._layers
                const l = activePoint.layerId
                if (g[l] != null) {
                    g[l].fireEvent('click')
                    L_._selectPointViewHelper(activePoint, g[l])
                    return true
                }
            }
        }
        return false
    },
    _selectPointViewHelper: function (activePoint, layer) {
        if (activePoint.view === 'go') {
            let newView = []
            if (layer._latlng) {
                newView = [
                    layer._latlng.lat,
                    layer._latlng.lng,
                    activePoint.zoom ||
                        L_.Map_.mapScaleZoom ||
                        L_.Map_.map.getZoom(),
                ]
            } else if (layer._latlngs) {
                let lat = 0,
                    lng = 0
                let llflat = layer._latlngs.flat(Infinity)
                for (let ll of llflat) {
                    lat += ll.lat
                    lng += ll.lng
                }
                newView = [
                    lat / llflat.length,
                    lng / llflat.length,
                    parseInt(
                        activePoint.zoom ||
                            L_.Map_.mapScaleZoom ||
                            L_.Map_.map.getZoom()
                    ),
                ]
            }
            setTimeout(() => {
                L_.Map_.resetView(newView)
            }, 50)
            if (L_.hasGlobe) {
                L_.Globe_.litho.setCenter(newView)
            }
        }
        setTimeout(() => {
            L_.setActiveFeature(layer)
        }, 300)
    },
    reorderLayers: function (newLayersOrdered) {
        // Check that newLayersOrdered is valid
        let isValid = true
        if (newLayersOrdered.length === L_._layersOrdered.length) {
            L_._layersOrdered.forEach((l) => {
                if (!newLayersOrdered.includes(l)) isValid = false
            })
        } else isValid = false

        if (!isValid) {
            console.warn(
                "reorderLayers: newLayersOrdered is not consistent, won't run."
            )
            return false
        }

        const isCurrent = (order) =>
            order.every((name, i) => name === L_._layersOrdered[i])

        const grouped = L_.groupLayerOrder(newLayersOrdered)
        if (grouped.some((name, i) => name !== newLayersOrdered[i])) {
            // Gathering the split groups can undo the whole move. The caller
            // asked for a change and got none, so it hears false and knows
            // to re-read the order rather than wait for a broadcast.
            if (!isCurrent(newLayersOrdered) && isCurrent(grouped)) {
                console.warn(
                    'reorderLayers: the order only split a layer group, so nothing moved.'
                )
                return false
            }
            console.warn(
                'reorderLayers: the order split a layer group, so each group was drawn as one block.'
            )
        }
        L_.applyLayerOrder(grouped)
        return true
    },
    /**
     * `order` with each group's layers drawn as one block. A group sits where
     * its top-most layer was asked to go, and every level keeps the requested
     * order otherwise, so an order that splits no group comes back unchanged.
     * Layers outside the grouping keep their requested place among the
     * top-level entries.
     * @param {string[]} order - layer UUIDs, top first
     * @returns {string[]}
     */
    groupLayerOrder: function (order) {
        const rank = new Map(order.map((name, i) => [name, i]))
        const seen = new Set()
        const byRank = (a, b) => a.rank - b.rank

        const build = (nodes) =>
            nodes
                .flatMap((node) => {
                    if (node.kind === 'group') {
                        const children = build(node.children)
                        return children.length
                            ? [{ rank: children[0].rank, children }]
                            : []
                    }
                    if (!rank.has(node.id) || seen.has(node.id)) return []
                    seen.add(node.id)
                    return [{ rank: rank.get(node.id), id: node.id }]
                })
                .sort(byRank)

        const root = build(L_.getLayerTree())
        order.forEach((name) => {
            if (!seen.has(name)) root.push({ rank: rank.get(name), id: name })
        })
        root.sort(byRank)

        const out = []
        const flatten = (list) =>
            list.forEach((n) => (n.children ? flatten(n.children) : out.push(n.id)))
        flatten(root)
        return out
    },
    // Trusts `order` to be a permutation of `_layersOrdered`.
    applyLayerOrder: function (order) {
        if (
            order.length === L_._layersOrdered.length &&
            order.every((name, i) => name === L_._layersOrdered[i])
        )
            return

        // `_layersLoaded` is indexed like `_layersOrdered`, so it moves too.
        const loaded = {}
        L_._layersOrdered.forEach((name, i) => {
            loaded[name] = L_._layersLoaded[i]
        })
        L_._layersOrdered = [...order]
        L_._layersLoaded = L_._layersOrdered.map((name) => loaded[name])

        L_.syncLayerOrder()

        if (L_.Globe_) L_.Globe_.litho.orderLayers(L_._layersOrdered)

        if (window.mmgisAPI)
            window.mmgisAPI.emit('layers:orderChanged', {
                order: [...L_._layersOrdered],
            })
    },
    // Push `_layersOrdered` to the engine, then re-apply the two rules that
    // sit above any engine's stack: zoom cutoffs, and drawings on top.
    syncLayerOrder: function () {
        const engine = L_.Map_?.engine
        if (!engine) return

        const layers = {}
        L_._layersOrdered.forEach((name) => {
            const attachments = Object.values(
                L_.layers.attachments[name] || {}
            ).map((a) => ({
                layer: L_.Map_.nativeLayer(a.layer),
                on: Boolean(a.on) && a.type !== 'model',
            }))
            layers[name] = { type: L_.layers.data[name]?.type, attachments }
        })

        CursorInfo.hide(true)
        engine.setLayerOrder([...L_._layersOrdered], { layers })

        L_.enforceVisibilityCutoffs()

        Object.keys(L_.layers.layer).forEach((key) => {
            if (
                key.startsWith('DrawTool_') &&
                Array.isArray(L_.layers.layer[key])
            ) {
                L_.layers.layer[key].forEach((l) => {
                    try {
                        engine.bringToFront(L_.Map_.nativeLayer(l))
                    } catch (err) {}
                })
            }
        })
    },
    clearVectorLayer: function (layerName) {
        layerName = L_.asLayerUUID(layerName)
        try {
            L_.clearGeoJSONData(L_.layers.layer[layerName])
            L_.clearVectorLayerInfo()
            L_.syncSublayerData(layerName)
        } catch (e) {
            console.log(e)
            console.warn('Warning: Unable to clear vector layer: ' + layerName)
        }
    },
    removeLayerHelper: function (updateLayer, removedLayers, layersGeoJSON) {
        // If we remove a layer but its properties are displayed in the InfoTool
        // and description (i.e. it was clicked), clear the InfoTool and description
        const infoTool = ToolController_.getTool('InfoTool')
        removedLayers.forEach((removedLayer) => {
            if (infoTool.currentLayer === removedLayer) {
                L_.clearVectorLayerInfo()
            }

            // Remove the layer
            updateLayer.removeLayer(removedLayer)
        })

        L_.clearGeoJSONData(updateLayer)
        L_.syncSublayerData(updateLayer._layerName)
        L_.addGeoJSONData(updateLayer, layersGeoJSON)
    },
    trimVectorLayerKeepBeforeTime: function (
        layerName,
        keepBeforeTime,
        timePropPath
    ) {
        L_.trimVectorLayerHelper(
            layerName,
            keepBeforeTime,
            timePropPath,
            'before'
        )
    },
    trimVectorLayerKeepAfterTime: function (
        layerName,
        keepAfterTime,
        timePropPath
    ) {
        L_.trimVectorLayerHelper(
            layerName,
            keepAfterTime,
            timePropPath,
            'after'
        )
    },
    trimVectorLayerHelper: function (
        layerName,
        keepTime,
        timePropPath,
        trimType
    ) {
        layerName = L_.asLayerUUID(layerName)
        // Validate input parameters
        if (!keepTime) {
            console.warn(
                'Warning: The input for keep' +
                    trimType.capitalizeFirstLetter() +
                    'Time is invalid: ' +
                    keepTime
            )
            return
        }

        if (!timePropPath) {
            console.warn(
                'Warning: The input for timePropPath is invalid: ' +
                    timePropPath
            )
            return
        }

        if (keepTime) {
            const keepAfterAsDate = new Date(keepTime)
            if (isNaN(keepAfterAsDate.getTime())) {
                console.warn(
                    'Warning: The input for keep' +
                        trimType.capitalizeFirstLetter() +
                        'Time is invalid: ' +
                        keepTime
                )
                return
            }
        }

        if (layerName in L_.layers.layer) {
            const updateLayer = L_.layers.layer[layerName]

            if (keepTime) {
                const layersGeoJSON = updateLayer.toGeoJSON(
                    L_.GEOJSON_PRECISION
                )
                const removedLayers = []

                const keepTimeAsDate = new Date(keepTime)

                var layers = updateLayer.getLayers()
                for (let i = layers.length - 1; i >= 0; i--) {
                    let layer = layers[i]
                    if (layer.feature.properties[timePropPath]) {
                        const layerDate = new Date(
                            layer.feature.properties[timePropPath]
                        )
                        if (isNaN(layerDate.getTime())) {
                            console.warn(
                                'Warning: The time for the layer is invalid: ' +
                                    layer.feature.properties[timePropPath]
                            )
                            continue
                        }
                        if (trimType === 'after') {
                            if (layerDate < keepTimeAsDate) {
                                removedLayers.push(layer)
                                layersGeoJSON.features.splice(i, 1)
                            }
                        } else if (trimType === 'before') {
                            if (layerDate > keepTimeAsDate) {
                                removedLayers.push(layer)
                                layersGeoJSON.features.splice(i, 1)
                            }
                        }
                    }
                }

                L_.removeLayerHelper(updateLayer, removedLayers, layersGeoJSON)
                L_.syncSublayerData(layerName)
            }
        } else {
            console.warn(
                'Warning: Unable to trim vector layer as it does not exist: ' +
                    layerName
            )
        }
    },
    keepFirstN: function (layerName, keepFirstN) {
        L_.keepNHelper(layerName, keepFirstN, 'first')
    },
    keepLastN: function (layerName, keepLastN) {
        L_.keepNHelper(layerName, keepLastN, 'last')
    },
    keepNHelper: function (layerName, keepN, keepType) {
        layerName = L_.asLayerUUID(layerName)
        // Validate input parameter
        const keepNum = parseInt(keepN)
        if (Number.isNaN(Number(keepNum))) {
            console.warn(
                'Warning: Unable to trim vector layer `' +
                    layerName +
                    '` as keep' +
                    keepType.capitalizeFirstLetter() +
                    'N == ' +
                    keepN +
                    ' and is not a valid integer'
            )
            return
        }

        if (layerName in L_.layers.layer) {
            // Keep N elements if greater than 0 else keep all elements
            if (keepN && keepN > 0) {
                const updateLayer = L_.layers.layer[layerName]
                var layers = updateLayer.getLayers()

                const layersGeoJSON = updateLayer.toGeoJSON(
                    L_.GEOJSON_PRECISION
                )

                const removedLayers = []
                if (keepType === 'last') {
                    keepN = Math.min(keepN, layersGeoJSON.features.length)

                    for (
                        let i = 0;
                        i < layersGeoJSON.features.length - keepN;
                        i++
                    )
                        removedLayers.push(layers[i])

                    layersGeoJSON.features.splice(
                        0,
                        layersGeoJSON.features.length - keepN
                    )
                    L_.removeLayerHelper(
                        updateLayer,
                        removedLayers,
                        layersGeoJSON
                    )
                } else if (keepType === 'first') {
                    keepN = Math.min(keepN, layersGeoJSON.features.length)

                    for (
                        let i = layersGeoJSON.features.length - 1;
                        i >= keepN;
                        i--
                    )
                        removedLayers.push(layers[i])

                    layersGeoJSON.features = layersGeoJSON.features.slice(
                        0,
                        keepN
                    )
                    L_.removeLayerHelper(
                        updateLayer,
                        removedLayers,
                        layersGeoJSON
                    )
                }
            }
        } else {
            console.warn(
                'Warning: Unable to trim vector layer as it does not exist: ' +
                    layerName
            )
        }
    },
    trimLineString: function (layerName, time, timeProp, trimN, startOrEnd) {
        layerName = L_.asLayerUUID(layerName)

        // Validate input parameters
        if (!time) {
            console.warn(
                'Warning: Unable to trim the LineString in vector layer `' +
                    layerName +
                    '` as time === ' +
                    time +
                    ' and is invalid'
            )
            return
        }

        const timeAsDate = new Date(time)
        if (isNaN(timeAsDate.getTime())) {
            console.warn('Warning: The input for time is not a valid date')
            return
        }

        if (!timeProp) {
            console.warn(
                'Warning: Unable to trim the LineString in vector layer `' +
                    layerName +
                    '` as timeProp === ' +
                    timeProp +
                    ' and is invalid'
            )
            return
        }

        const trimNum = parseInt(trimN)
        if (Number.isNaN(Number(trimNum))) {
            console.warn(
                'Warning: Unable to trim the LineString in vector layer `' +
                    layerName +
                    '` as trimN == ' +
                    trimN +
                    ' and is not a valid integer'
            )
            return
        }

        const TRIM_DIRECTION = ['start', 'end']
        if (!TRIM_DIRECTION.includes(startOrEnd)) {
            console.warn(
                'Warning: Unable to trim the LineString in vector layer `' +
                    layerName +
                    '` as startOrEnd == ' +
                    startOrEnd +
                    ' and is not a valid input value'
            )
            return
        }

        if (!time) {
            console.warn(
                'Warning: Unable to trim the LineString in vector layer `' +
                    layerName +
                    '` as startOrEnd == ' +
                    startOrEnd +
                    ' and is not a valid input value'
            )
            return
        }

        if (layerName in L_.layers.layer) {
            const updateLayer = L_.layers.layer[layerName]

            var layersGeoJSON = updateLayer.toGeoJSON(L_.GEOJSON_PRECISION)
            var features = layersGeoJSON.features

            // All of the features have to be a LineString
            const findNonLineString = features.filter((feature) => {
                return feature.geometry.type !== 'LineString'
            })

            if (findNonLineString.length > 0) {
                console.warn(
                    'Warning: Unable to trim the vector layer `' +
                        layerName +
                        '` as the features contain geometry that is not LineString'
                )
                return
            }

            if (features.length > 0) {
                // Original layer time
                var layerTime
                if (startOrEnd === 'start') {
                    layerTime = features[0].properties[timeProp]
                } else {
                    layerTime =
                        features[features.length - 1].properties[timeProp]
                }
                const layerTimeAsDate = new Date(layerTime)

                // Trim only if the new start time is after the layer start time
                if (
                    startOrEnd === 'start' &&
                    layerTimeAsDate < timeAsDate &&
                    trimNum > 0
                ) {
                    let leftToTrim = trimNum
                    let updatedFeatures = []
                    // Walk forwards to find the new time
                    while (features.length > 0) {
                        const feature = features[0]
                        // If the feature is missing the key for the time
                        if (!feature.properties.hasOwnProperty(timeProp)) {
                            console.warn(
                                'Warning: Unable to trim the vector layer `' +
                                    layerName +
                                    "` as the the feature's properties object is missing the `" +
                                    timeProp +
                                    '` key'
                            )
                            return
                        }

                        // If the number to trim is greater than the number of vertices in the current feature,
                        // trim the entire feature and move on to the next feature
                        if (leftToTrim >= feature.geometry.coordinates.length) {
                            leftToTrim -= feature.geometry.coordinates.length
                            features.shift()
                            continue
                        }

                        // Trim
                        if (leftToTrim > 0) {
                            feature.geometry.coordinates =
                                feature.geometry.coordinates.slice(leftToTrim)
                            leftToTrim -= trimNum
                        }

                        if (leftToTrim <= 0) {
                            feature.properties[timeProp] = time
                        }

                        updatedFeatures.push(feature)
                        features.shift()
                    }
                    layersGeoJSON.features = updatedFeatures
                }

                // Trim only if the new end time is before the layer end time
                if (
                    startOrEnd === 'end' &&
                    layerTimeAsDate > timeAsDate &&
                    trimNum > 0
                ) {
                    let leftToTrim = trimNum
                    let updatedFeatures = []
                    // Walk backwards to find the new time
                    while (features.length > 0) {
                        const feature = features[features.length - 1]
                        // If the feature is missing the key for the end time
                        if (!feature.properties.hasOwnProperty(timeProp)) {
                            console.warn(
                                'Warning: Unable to trim the vector layer `' +
                                    layerName +
                                    "` as the the feature's properties object is missing the key `" +
                                    timeProp +
                                    '` for the end time'
                            )
                            return
                        }

                        // If the number to trim is greater than the number of vertices in the current feature,
                        // trim the entire feature and move on to the next feature
                        if (leftToTrim >= feature.geometry.coordinates.length) {
                            leftToTrim -= feature.geometry.coordinates.length
                            features.pop()
                            continue
                        }

                        // Trim
                        if (leftToTrim > 0) {
                            const length = feature.geometry.coordinates.length
                            feature.geometry.coordinates =
                                feature.geometry.coordinates.slice(
                                    0,
                                    length - leftToTrim
                                )
                            leftToTrim -= trimNum
                        }

                        if (leftToTrim <= 0) {
                            feature.properties[timeProp] = time
                        }

                        updatedFeatures.unshift(feature)
                        features.pop()
                    }
                    layersGeoJSON.features = updatedFeatures
                }

                L_.clearVectorLayerInfo()
                L_.clearGeoJSONData(updateLayer)
                L_.addGeoJSONData(updateLayer, layersGeoJSON)
            } else {
                console.warn(
                    'Warning: Unable to trim the vector layer `' +
                        layerName +
                        '` as the layer contains no features'
                )
                return
            }
        } else {
            console.warn(
                'Warning: Unable to trim vector layer as it does not exist: ' +
                    layerName
            )
        }
    },
    appendLineString: function (layerName, inputData, timeProp) {
        layerName = L_.asLayerUUID(layerName)

        // Validate input parameter
        if (!inputData) {
            console.warn(
                'Warning: Unable to append to vector layer `' +
                    layerName +
                    '` as inputData is invalid: ' +
                    JSON.stringify(inputData, null, 4)
            )
            return false
        }

        // Make sure the timeProp exists as a property in the updated data
        if (!inputData.properties.hasOwnProperty(timeProp)) {
            console.warn(
                'Warning: Unable to append to the vector layer `' +
                    layerName +
                    '` as timeProp === ' +
                    timeProp +
                    ' and does not exist as a property in inputData: ' +
                    JSON.stringify(lastFeature, null, 4)
            )
            return false
        }

        if (layerName in L_.layers.layer) {
            const updateLayer = L_.layers.layer[layerName]
            if (L_._layersBeingMade[layerName] === true) {
                console.error(
                    `ERROR - appendLineString: Cannot make layer ${layerObj.display_name}/${layerObj.name} as it's already being made!`
                )
                return false
            }

            var layers = updateLayer.getLayers()
            var layersGeoJSON = updateLayer.toGeoJSON(L_.GEOJSON_PRECISION)
            var features = layersGeoJSON.features

            if (features.length > 0) {
                var lastFeature = features[features.length - 1]
                // Make sure the last feature is a LineString
                if (lastFeature.geometry.type !== 'LineString') {
                    console.warn(
                        'Warning: Unable to append to the vector layer `' +
                            layerName +
                            '` as the feature is not a LineStringfeature: ' +
                            JSON.stringify(lastFeature, null, 4)
                    )
                    return false
                }

                // Make sure the timeProp exists as a property in the feature
                if (!lastFeature.properties.hasOwnProperty(timeProp)) {
                    console.warn(
                        'Warning: Unable to append to the vector layer `' +
                            layerName +
                            '` as timeProp === ' +
                            timeProp +
                            ' and does not exist as a property in the feature: ' +
                            JSON.stringify(lastFeature, null, 4)
                    )
                    return
                }

                if (inputData.type === 'Feature') {
                    if (inputData.geometry.type !== 'LineString') {
                        console.warn(
                            'Warning: Unable to append to vector layer `' +
                                layerName +
                                "` as inputData has the wrong geometry type (must be of type 'LineString'): " +
                                JSON.stringify(inputData, null, 4)
                        )
                        return false
                    }

                    // Append new data to the end of the last feature
                    lastFeature.geometry.coordinates =
                        lastFeature.geometry.coordinates.concat(
                            inputData.geometry.coordinates
                        )

                    // Update the time
                    lastFeature.properties[timeProp] =
                        inputData.properties[timeProp]
                } else {
                    console.warn(
                        'Warning: Unable to append to vector layer `' +
                            layerName +
                            "` as inputData has the wrong type (must be of type 'Feature'): " +
                            JSON.stringify(inputData, null, 4)
                    )
                    return false
                }

                const initialOn = L_.layers.on[layerName]
                if (initialOn) {
                    L_.toggleLayerHelper(
                        L_.layers.data[layerName],
                        false
                    ).catch((e) => {
                        console.error(
                            `ERROR - appendLineString: Failed to make layer ${layerName}`,
                            e
                        )
                    })
                    L_.layers.on[layerName] = true
                }

                L_.clearGeoJSONData(updateLayer)
                try {
                    L_.addGeoJSONData(updateLayer, layersGeoJSON)
                } catch (e) {
                    console.log(e)
                    console.warn(
                        'Warning: Unable to append LineString to layer as the layer or input data is invalid: ' +
                            layerName
                    )
                    return false
                }

                if (initialOn) {
                    // Reselect activeFeature
                    if (L_.activeFeature) {
                        L_.selectFeature(
                            L_.activeFeature.layerName,
                            L_.activeFeature.feature
                        )
                    }
                }
            } else {
                console.warn(
                    'Warning: Unable to append to the vector layer `' +
                        layerName +
                        '` as the layer contains no features'
                )
                return false
            }
        } else {
            console.warn(
                'Warning: Unable to append to vector layer as it does not exist: ' +
                    layerName
            )
            return false
        }
        return true
    },
    updateVectorLayer: function (layerName, inputData, keepLastN, stopLoops) {
        layerName = L_.asLayerUUID(layerName)

        if (layerName in L_.layers.layer) {
            const layerObj = L_.layers.data[layerName]
            if (L_._layersBeingMade[layerName] === true) {
                console.warn(
                    `WARNING - updateVectorLayer: Cannot make layer ${layerObj.display_name}/${layerObj.name} as it's already being made!`
                )
                return false
            }

            const updateLayer = L_.layers.layer[layerName]

            try {
                L_.addGeoJSONData(updateLayer, inputData, keepLastN, stopLoops)
            } catch (e) {
                console.log(e)
                console.warn(
                    'Warning: Unable to update vector layer as the layer or input data is invalid: ' +
                        layerName
                )
                return false
            }
            L_.syncSublayerData(layerName)
            L_.globeLithoLayerHelper(L_.layers.layer[layerName])
            L_.setLayerOpacity(layerName, L_.layers.opacity[layerName])
        } else {
            console.warn(
                'Warning: Unable to update vector layer as it does not exist: ' +
                    layerName
            )
            return false
        }
        return true
    },
    // Make a layer's sublayer match the layers data again
    syncSublayerData: async function (layerName, onlyClear) {
        layerName = L_.asLayerUUID(layerName)

        if (
            L_.layers.layer[layerName] == null ||
            L_.layers.layer[layerName] == false
        )
            return

        try {
            let geojson = L_.layers.layer[layerName].toGeoJSON(
                L_.GEOJSON_PRECISION
            )
            if (L_.layers.layer[layerName]._sourceGeoJSON)
                geojson = L_.layers.layer[layerName]._sourceGeoJSON

            // Now try the sublayers (if any)
            const subUpdateLayers = L_.layers.attachments[layerName]

            if (subUpdateLayers) {
                for (let sub in subUpdateLayers) {
                    if (
                        subUpdateLayers[sub] !== false &&
                        subUpdateLayers[sub].layer != null
                    ) {
                        subUpdateLayers[sub].layer.clearLayers()
                        if (
                            typeof subUpdateLayers[sub].layer
                                .customClearLayers === 'function'
                        ) {
                            subUpdateLayers[sub].layer.customClearLayers(
                                layerName,
                                sub
                            )
                        }

                        if (!onlyClear) {
                            if (
                                typeof subUpdateLayers[sub].layer
                                    .addDataEnhanced === 'function'
                            ) {
                                subUpdateLayers[sub].layer.addDataEnhanced(
                                    geojson,
                                    layerName,
                                    sub,
                                    L_.Map_
                                )
                            } else if (
                                typeof subUpdateLayers[sub].layer.addData ===
                                'function'
                            ) {
                                subUpdateLayers[sub].layer.addData(geojson)
                            }

                            if (sub === 'image_overlays') {
                                subUpdateLayers[sub].layer.setZIndex(
                                    L_.layerZIndex(layerName)
                                )
                            }
                        }
                    }
                }
            }
        } catch (e) {
            console.log(e)
            console.warn(
                'Warning: Failed to update sublayers of layer: ' + layerName
            )
        }

        await L_.globeLithoLayerHelper(L_.layers.data[layerName], onlyClear)
    },
    clearVectorLayerInfo: function () {
        // Clear the InfoTools data
        const infoTool = ToolController_.getTool('InfoTool')
        if (infoTool && infoTool.hasOwnProperty('clearInfo')) {
            infoTool.clearInfo()
        }

        // Clear the description
        Description.clearDescription()
    },
    //Takes in a config layer object
    // Not just for globe
    globeLithoLayerHelper: async function (s, onlyClear) {
        if (L_.Globe_) {
            // Only toggle the layer to reset if the layer is toggled on,
            // because if the layer is toggled off, it is not on the globe
            if (L_.layers.on[s.name]) {
                // turn off
                await L_.toggleLayerHelper(s, true, true, true)
                // Toggle the layer so its drawn in the globe
                // turn on
                if (!onlyClear) {
                    try {
                        await L_.toggleLayerHelper(s, false, true, true)
                    } catch (e) {
                        console.error(
                            `ERROR - globeLithoLayerHelper: Failed to make layer ${s.display_name}/${s.name}`,
                            e
                        )
                    }
                }
            }
        }
    },
    parseConfig: parseConfig,

    resetConfig: async function (data) {
        // Save so we can make sure we reproduce the same layer settings after parsing the config
        const toggledArray = { ...L_.layers.on }
        const previousOrder = L_._layersOrdered

        // Reset for now
        L_.layers.on = {}

        // Reset as these are appended to by parseConfig
        L_._layersOrdered = []
        L_.layers.dataFlat = []
        L_._layersLoaded = []
        // L_.layers.loading and loadStatus are kept: the layers the engine
        // holds survive a reset, so their requests are still in flight and
        // still settle, and what they have loaded still stands.
        // The verdicts are re-derived on the next assessment. coverageHidden
        // is kept: it records what the engine was told, and the layers the
        // engine holds survive a reset untouched.
        L_.layers.dataCoverage = {}

        await L_.parseConfig(data)

        // Set back
        L_.layers.on = { ...L_.layers.on, ...toggledArray }

        // parseConfig rebuilt the order from the config. Layers that survived
        // keep their relative order from before; new ones take their config slot.
        const kept = previousOrder.filter((name) =>
            L_._layersOrdered.includes(name)
        )
        let k = 0
        const merged = L_._layersOrdered.map((name) =>
            previousOrder.includes(name) ? kept[k++] : name
        )
        if (merged.some((name, i) => name !== L_._layersOrdered[i]))
            L_.applyLayerOrder(merged)
    },
    // Dynamically add a new layer or update a layer (used by WebSocket)
    modifyLayer: async function (data, layerName, type) {
        layerName = L_.asLayerUUID(layerName)

        if (type === 'updateLayer' && layerName in L_.layers.data) {
            // Update layer
            await L_.TimeControl_.reloadLayer(layerName, true, true)
        } else if (type === 'addLayer') {
            await L_.addLayerToLayersData(layerName)
        } else if (type === 'removeLayer') {
            await L_.removeLayerFromLayersData(layerName)
        }

        // Notify subscribers (e.g. the modern-layout Layers panel) that the
        // layer list changed, so they rebuild. The order is a different list
        // after an add or remove too, so it is announced as well.
        if (window.mmgisAPI) {
            window.mmgisAPI.emit('layers:listChanged')
            window.mmgisAPI.emit('layers:orderChanged', {
                order: [...L_._layersOrdered],
            })
        }

        // The classic-layout LayersTool doesn't subscribe to the bus, so
        // rebuild it directly when it's the active tool.
        if (ToolController_.activeToolName === 'LayersTool') {
            const layersTool = ToolController_.getTool('LayersTool')
            if (layersTool.destroy && layersTool.make) {
                layersTool.destroy()
                layersTool.make()
            }
        }
    },
    addLayerToLayersData: async function (layerName) {
        if (L_.layers.data[layerName]) {
            // Recursively going through the new layer to get all of its sub layers
            const layersOrdered = L_.expandLayersToArray([
                L_.layers.data[layerName],
            ])

            if (!layersOrdered.includes(layerName)) {
                // If the new layer is a header, we need to add it to the list of layers
                layersOrdered.push(layerName)
            }
            layersOrdered.reverse()

            for (let i = 0; i < layersOrdered.length; i++) {
                // Add layer
                try {
                    await L_.Map_.makeLayer(L_.layers.data[layersOrdered[i]])
                } catch (e) {
                    console.error(
                        `ERROR - addLayerToLayersData: Failed to make layer ${layersOrdered[i]}`,
                        e
                    )
                    continue
                }
                L_.addVisible(L_.Map_, [layersOrdered[i]])
            }
        }
    },
    removeLayerFromLayersData: async function (layerName) {
        if (L_.layers.data[layerName]) {
            // Recursively going through the removed layer to get all of its sub layers
            const layersOrdered = L_.expandLayersToArray([
                L_.layers.data[layerName],
            ])

            if (!layersOrdered.includes(layerName)) {
                // If the new layer is a header, we need to add it to the list of layers
                layersOrdered.push(layerName)
            }

            for (let i = 0; i < layersOrdered.length; i++) {
                const layerUUID = layersOrdered[i]

                // If the layer is visible, we need to remove it,
                // otherwise do nothing since its already removed from the map
                if (layerUUID in L_.layers.on && L_.layers.on[layerUUID]) {
                    // Toggle it to remove it
                    await L_.toggleLayer(L_.layers.data[layerUUID])
                }

                const display_name = L_.layers.data[layerUUID].display_name
                if (L_.layers.nameToUUID[display_name]) {
                    const index =
                        L_.layers.nameToUUID[display_name].indexOf(layerUUID)
                    if (index > -1) {
                        L_.layers.nameToUUID[display_name].splice(index, 1)
                    }
                    if (L_.layers.nameToUUID[display_name].length < 1) {
                        delete L_.layers.nameToUUID[display_name]
                    }
                }

                delete L_.layers.layer[layerUUID]
                delete L_.layers.data[layerUUID]
                delete L_.layers.on[layerUUID]
                delete L_.layers.listed[layerUUID]
                delete L_.layers.attachments[layerUUID]
                delete L_.layers.opacity[layerUUID]

                const at = L_._layersOrdered.indexOf(layerUUID)
                if (at > -1) {
                    L_._layersOrdered.splice(at, 1)
                    L_._layersLoaded.splice(at, 1)
                }
                L_.setLayerLoadStatus(layerUUID, null)
                delete layerViewData[layerUUID]
                forgetOnRequest.delete(layerUUID)
                delete L_.layers.dataCoverage[layerUUID]
                delete L_.layers.coverageHidden[layerUUID]
                // Requests still out are forgotten, so their settles count
                // for nothing; subscribers hear the layer go idle.
                clearTimeout(layerRequests[layerUUID]?.idleTimer)
                delete layerRequests[layerUUID]
                if (L_.layers.loading[layerUUID])
                    L_._setLayerLoading(layerUUID, false)
            }
        }
    },
    /**
     * The config's layer hierarchy as ids only: a header becomes
     * `{ kind: 'group', id, children }`, any other layer
     * `{ kind: 'layer', id }`. Details for either come from the layer
     * configs. Nodes core does not know are left out.
     * @returns {Array<object>}
     */
    getLayerTree: function () {
        const walk = (nodes) =>
            (Array.isArray(nodes) ? nodes : []).flatMap((node) => {
                if (node == null || L_.layers.data[node.name] == null)
                    return []
                if (node.type === 'header') {
                    const children = walk(node.sublayers)
                    return [{ kind: 'group', id: node.name, children }]
                }
                // Only headers group; anything nested under a plain layer
                // is listed beside it.
                return [{ kind: 'layer', id: node.name }, ...walk(node.sublayers)]
            })
        return walk(L_.configData?.layers)
    },
    /**
     * The UUIDs of every layer inside a group, nested groups included, or
     * null when no group has that id.
     * @param {string} groupId - Group (header) UUID or display name.
     * @returns {string[] | null}
     */
    getGroupLayerIds: function (groupId) {
        const uuid = L_.asLayerUUID(groupId)
        const find = (nodes) => {
            for (const node of nodes) {
                if (node.kind !== 'group') continue
                if (node.id === uuid) return node
                const found = find(node.children)
                if (found) return found
            }
            return null
        }
        const group = find(L_.getLayerTree())
        if (!group) return null
        const ids = []
        const collect = (nodes) =>
            nodes.forEach((n) =>
                n.kind === 'group' ? collect(n.children) : ids.push(n.id)
            )
        collect(group.children)
        return ids
    },
    /**
     * Switches every layer in a group off when any of them is on, otherwise
     * switches every layer on.
     * @param {string} groupId - Group (header) UUID or display name.
     * @returns {Promise<{ visible: boolean, changed: string[] } | null>}
     *   The group's new state and the layers whose visibility changed; null
     *   for an unknown group.
     */
    toggleGroup: async function (groupId) {
        const ids = L_.getGroupLayerIds(groupId)
        if (ids == null) return null
        const turnOff = ids.some((id) => L_.layers.on[id] === true)
        const changed = []
        for (const id of ids) {
            if ((L_.layers.on[id] === true) !== turnOff) continue
            await L_.toggleLayer(L_.layers.data[id])
            if ((L_.layers.on[id] === true) !== turnOff) changed.push(id)
        }
        return { visible: turnOff ? false : changed.length > 0, changed }
    },
    /**
     * Sets one opacity on every layer in a group.
     * @param {string} groupId - Group (header) UUID or display name.
     * @param {number} opacity - In [0, 1].
     * @returns {string[] | null} The layers set; null for an unknown group or
     *   an opacity outside [0, 1].
     */
    setGroupOpacity: function (groupId, opacity) {
        if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) return null
        const ids = L_.getGroupLayerIds(groupId)
        if (ids == null) return null
        ids.forEach((id) => {
            L_.layers.opacity[id] = opacity
            L_.setLayerOpacity(id, opacity)
        })
        return ids
    },
    expandLayersToArray: function (layer) {
        // Recursively going through the removed layer to get all of its sub layers
        const layersOrdered = []
        expandLayers(layer, 0, null)

        function expandLayers(d, level, prevName) {
            //Iterate over each layer
            for (let i = 0; i < d.length; i++) {
                //Check if it's not a header and thus an actual layer with data
                if (d[i].type != 'header') {
                    //Create parsed layers ordered
                    layersOrdered.push(d[i].name)
                }

                //Get the current layers sublayers (returns 0 if none)
                var dNext = getSublayers(d[i])
                //If they are sublayers, call this function again and move up a level
                if (dNext != 0) {
                    expandLayers(dNext, level + 1, d[i].name)
                }
            }
        }
        //Get the current layers sublayers (returns 0 if none)
        function getSublayers(d) {
            //If object d has a sublayers property, return it
            if (d.hasOwnProperty('sublayers')) {
                return d.sublayers
            }
            //Otherwise return 0
            return 0
        }

        return layersOrdered
    },
    updateLayersHelper: async function (layerQueueList) {
        if (layerQueueList.length > 0) {
            // If we have a few changes waiting in the queue, we only need to parse the config once
            // as the last item in the queue should have the latest data
            const lastLayer = layerQueueList[layerQueueList.length - 1]
            await L_.resetConfig(lastLayer.data)

            while (layerQueueList.length > 0) {
                const firstLayer = layerQueueList.shift()
                const { data, newLayerName, type } = firstLayer

                await L_.modifyLayer(data, newLayerName, type)
            }

            L_.syncLayerOrder()

            // If the user rearranged the layers with the LayersTool, reset the ordering history
            if (
                ToolController_.toolModules['LayersTool'] &&
                ToolController_.toolModules['LayersTool'].orderingHistory
                    .length > 0
            ) {
                ToolController_.toolModules['LayersTool'].orderingHistory = []
            }

            // Update the LayersTool in the ToolController if it is active
            if (ToolController_.activeToolName === 'LayersTool') {
                ToolController_.activeTool.destroy()
                ToolController_.activeTool.make()
            }
        }
    },
    // Automatically update a single layer (i.e. add/update/remove) from WebSocket update
    autoUpdateLayer: async function (data, newLayerName, type) {
        await L_.updateLayersHelper([{ data, newLayerName, type }])
    },
    // Updates everything waiting in the queue from WebSocket updates
    updateQueueLayers: async function () {
        await L_.updateLayersHelper(L_.addLayerQueue)
    },
    // Limits a Local, Time-Enabled, Prop-set, vector layer to a range of time
    // start and end are unix timestamps
    timeFilterVectorLayer: function (layerName, start, end) {
        layerName = L_.asLayerUUID(layerName)

        let reset = false
        if (start === false) reset = true

        start = start || 0

        const layerConfig = L_.layers.data[layerName]
        const layer = L_.layers.layer[layerName]

        if (
            layerConfig.type === 'vector' &&
            layerConfig.time.type === 'local' &&
            layerConfig.time.endProp != null &&
            layer != false &&
            layer != null &&
            layer._sourceGeoJSON != null
        ) {
            const filteredGeoJSON = JSON.parse(
                JSON.stringify(
                    L_._localTimeFilterCache[layerName] || layer._sourceGeoJSON
                )
            )
            if (L_._localTimeFilterCache[layerName] == null)
                L_._localTimeFilterCache[layerName] = JSON.parse(
                    JSON.stringify(filteredGeoJSON)
                )

            if (reset === false) {
                filteredGeoJSON.features = filteredGeoJSON.features.filter(
                    (f) => {
                        let startTimeValue = false
                        if (layerConfig.time.startProp)
                            startTimeValue = F_.getIn(
                                f.properties,
                                layerConfig.time.startProp,
                                0
                            )
                        let endTimeValue = false
                        if (layerConfig.time.endProp)
                            endTimeValue = F_.getIn(
                                f.properties,
                                layerConfig.time.endProp,
                                false
                            )

                        // No prop, won't show
                        if (endTimeValue === false) return false

                        if (startTimeValue === false) {
                            //Single Point in time, just compare end times
                            let endDate = new Date(endTimeValue)
                            if (endDate == 'Invalid Date') return false

                            endDate = endDate.getTime()
                            if (endDate <= end && endDate >= start) return true
                            return false
                        } else {
                            // Then we have a range
                            let startDate = new Date(startTimeValue)
                            let endDate = new Date(endTimeValue)

                            // Bad prop value, won't show
                            if (
                                startDate == 'Invalid Date' ||
                                endDate == 'Invalid Date'
                            )
                                return false

                            startDate = startDate.getTime()
                            endDate = endDate.getTime()

                            if (end < startDate) return false
                            if (start > endDate) return false

                            return true
                        }
                    }
                )
            }
            // Update layer
            L_.clearVectorLayer(layerName)
            L_.updateVectorLayer(layerName, filteredGeoJSON)
        }
    },
    _updatePairings: function (layerName, on) {
        Object.keys(L_.layers.layer).forEach((name) => {
            if (
                L_.layers.on[name] &&
                L_.layers.attachments[name] &&
                L_.layers.attachments[name].pairings &&
                L_.layers.attachments[name].pairings.on &&
                L_.layers.attachments[name].pairings.pairedLayers.includes(
                    layerName
                )
            ) {
                L_.layers.attachments[name].pairings.layer.on(
                    false,
                    L_.layers.attachments[name].pairings.layer
                )
            }
        })
    },
    //Specific internal functions likely only to be used once
    getLayersChosenNamePropVal(feature, layer) {
        //These are what you'd think they'd be (Name could be thought of as key)
        let propertyNames, propertyValues
        let foundThroughVariables = false

        let layerName =
            typeof layer === 'string' ? layer : layer?.options?.layerName
        if (layerName != null) {
            const l = L_.layers.data[layerName]
            if (
                l &&
                l.hasOwnProperty('variables') &&
                l.variables.hasOwnProperty('useKeyAsName')
            ) {
                propertyNames = l.variables['useKeyAsName']
                if (typeof propertyNames === 'string')
                    propertyNames = [propertyNames]
                propertyValues = Array(propertyNames.length).fill(null)
                propertyNames.forEach((propertyName, idx) => {
                    if (
                        feature.properties.hasOwnProperty(propertyName) ||
                        l.getFeaturePropertiesOnClick === true
                    ) {
                        propertyValues[idx] = F_.getIn(
                            feature.properties,
                            propertyName
                        )
                        if (propertyValues[idx] != null)
                            foundThroughVariables = true
                    }
                })
            }
        }

        // Use first key that is not an object
        if (!foundThroughVariables) {
            for (let key in feature.properties) {
                //Default to show geometry type
                propertyNames = ['Type']
                propertyValues = [feature.geometry.type]

                //Be certain we have that key in the feature
                if (
                    feature.properties.hasOwnProperty(key) &&
                    (typeof feature.properties[key] === 'string' ||
                        typeof feature.properties[key] === 'number')
                ) {
                    //Store the current feature's key
                    propertyNames = [key]
                    //Store the current feature's value
                    propertyValues = [feature.properties[key]]
                    //Break out of for loop since we're done
                    break
                }
            }
        }
        return F_.stitchArrays(propertyNames, propertyValues)
    },
    // Returns all feature at a leaflet map click
    // e = {latlng: {lat, lng}, containerPoint?: {x, y}}
    getFeaturesAtPoint(e, fullLayers) {
        let features = []
        let correspondingLayerNames = []
        if (e.latlng && e.latlng.lng != null && e.latlng.lat != null) {
            // To better intersect points on click we're going to buffer out a small bounding box
            const mapRect = document
                .getElementById('map')
                .getBoundingClientRect()

            const wOffset = e.containerPoint?.x || mapRect.width / 2
            const hOffset = e.containerPoint?.y || mapRect.height / 2

            let nwLatLong = L_.Map_.map.containerPointToLatLng([
                wOffset - 15,
                hOffset - 15,
            ])
            let seLatLong = L_.Map_.map.containerPointToLatLng([
                wOffset + 15,
                hOffset + 15,
            ])
            // If we didn't have a container click point, buffer out e.latlng
            if (e.containerPoint == null) {
                const lngDif = Math.abs(nwLatLong.lng - seLatLong.lng) / 2
                const latDif = Math.abs(nwLatLong.lat - seLatLong.lat) / 2
                nwLatLong = {
                    lng: e.latlng.lng - lngDif,
                    lat: e.latlng.lat - latDif,
                }
                seLatLong = {
                    lng: e.latlng.lng + lngDif,
                    lat: e.latlng.lat + latDif,
                }
            }

            // Find all the intersected points and polygons of the click
            Object.keys(L_.layers.layer).forEach((lName) => {
                if (
                    (L_.layers.on[lName] &&
                        (L_.layers.data[lName].type === 'vector' ||
                            L_.layers.data[lName].type === 'query') &&
                        L_.layers.layer[lName]) ||
                    (lName.indexOf('DrawTool_') === 0 &&
                        L_.layers.layer[lName]?.[0]?._map != null)
                ) {
                    const nextFeatures = L.leafletPip
                        .pointInLayer(
                            [e.latlng.lng, e.latlng.lat],
                            L_.layers.layer[lName]
                        )
                        .concat(
                            F_.pointsInPoint(
                                [e.latlng.lng, e.latlng.lat],
                                L_.layers.layer[lName],
                                [
                                    nwLatLong.lng,
                                    seLatLong.lng,
                                    nwLatLong.lat,
                                    seLatLong.lat,
                                ]
                            )
                        )
                        .reverse()
                    features = features.concat(nextFeatures)
                    correspondingLayerNames = correspondingLayerNames.concat(
                        new Array(nextFeatures.length).fill().map(() => lName)
                    )
                }
            })

            if (features[0] == null) features = []
            else {
                const swapFeatures = []
                features.forEach((f) => {
                    if (
                        typeof f.type === 'string' &&
                        f.type.toLowerCase() === 'feature'
                    )
                        swapFeatures.push(f)
                    else if (
                        f.feature &&
                        typeof f.feature.type === 'string' &&
                        f.feature.type.toLowerCase() === 'feature'
                    )
                        swapFeatures.push(fullLayers ? f : f.feature)
                })
                features = swapFeatures
            }
        }
        return features
    },
    propertiesToImages(props, baseUrl) {
        baseUrl = baseUrl || ''
        var images = []
        //Use "images" key first
        if (props.hasOwnProperty('images')) {
            for (var i = 0; i < props.images.length; i++) {
                if (props.images[i].url) {
                    var url = baseUrl + props.images[i].url
                    if (!F_.isUrlAbsolute(url)) url = L_.missionPath + url
                    if (props.images[i].isModel) {
                        images.push({
                            url: url,
                            texture: props.images[i].texture,
                            name:
                                (props.images[i].name ||
                                    props.images[i].url.match(
                                        /([^\/]*)\/*$/
                                    )[1]) + ' [Model]',
                            type: 'model',
                            isPanoramic: false,
                            isModel: true,
                            values: props.images[i].values || {},
                            master: props.images[i].master,
                        })
                    } else {
                        // Check if it's a video or gif file
                        const urlLower = url.toLowerCase()
                        const isVideo = urlLower.match(/\.(webm|mp4)$/) != null
                        const isGif = urlLower.match(/\.gif$/) != null

                        if (props.images[i].isPanoramic) {
                            images.push({
                                ...props.images[i],
                                url: url,
                                name:
                                    (props.images[i].name ||
                                        props.images[i].url.match(
                                            /([^\/]*)\/*$/
                                        )[1]) + ' [Panoramic]',
                                type: 'photosphere',
                                isPanoramic: true,
                                isModel: false,
                                values: props.images[i].values || {},
                                master: props.images[i].master,
                            })
                        }
                        images.push({
                            url: url,
                            name:
                                (props.images[i].name ||
                                    props.images[i].url.match(
                                        /([^\/]*)\/*$/
                                    )[1]) +
                                (isVideo ? ' [Video]' : '') +
                                (isGif ? ' [GIF]' : ''),
                            type:
                                props.images[i].type ||
                                (isVideo ? 'video' : 'image'),
                            isPanoramic: false,
                            isModel: false,
                            isVideo: isVideo,
                            isGif: isGif,
                            values: props.images[i].values || {},
                            master: props.images[i].master,
                        })
                    }
                }
            }
        }
        //Now search all string valued props for image urls

        for (let p in props) {
            if (
                typeof props[p] === 'string' &&
                props[p].toLowerCase().match(/\.(jpeg|jpg|gif|png|xml)$/) !=
                    null
            ) {
                let url = props[p]
                const isGif = url.toLowerCase().match(/\.gif$/) != null
                if (!F_.isUrlAbsolute(url)) url = L_.missionPath + url
                images.push({
                    url: url,
                    name: p + (isGif ? ' [GIF]' : ''),
                    isPanoramic: false,
                    isModel: false,
                    isGif: isGif,
                })
            } else if (
                typeof props[p] === 'string' &&
                props[p].toLowerCase().match(/\.(pdf)$/) != null
            ) {
                let url = props[p]
                if (!F_.isUrlAbsolute(url)) url = L_.missionPath + url
                images.push({
                    url: url,
                    name: p,
                    type: 'document',
                    isPanoramic: false,
                    isModel: false,
                })
            } else if (
                typeof props[p] === 'string' &&
                props[p].toLowerCase().match(/\.(webm|mp4)$/) != null
            ) {
                let url = props[p]
                if (!F_.isUrlAbsolute(url)) url = L_.missionPath + url
                images.push({
                    url: url,
                    name: p + ' [Video]',
                    type: 'video',
                    isPanoramic: false,
                    isModel: false,
                    isVideo: true,
                })
            } else if (
                typeof props[p] === 'string' &&
                (props[p].toLowerCase().match(/\.(obj)$/) != null ||
                    props[p].toLowerCase().match(/\.(dae)$/) != null)
            ) {
                let url = props[p]
                if (!F_.isUrlAbsolute(url)) url = L_.missionPath + url
                images.push({
                    url: url,
                    name: p,
                    isPanoramic: false,
                    isModel: true,
                })
            }
        }

        return images
    },
    _globalLoadings: [],
    _globalLoadingsTimeout: null,
    setGlobalLoading(uuid) {
        L_._globalLoadings.push(uuid)
        L_._globalLoadings = [...new Set(L_._globalLoadings)]
        clearTimeout(L_._globalLoadingsTimeout)
        L_._globalLoadingsTimeout = setTimeout(() => {
            $('#dataLoadingSpinner').css({ opacity: 1 })
        }, 500)
    },
    setGlobalLoaded(uuid) {
        L_._globalLoadings = L_._globalLoadings.filter(function (id) {
            return id !== uuid
        })
        if (L_._globalLoadings.length === 0) {
            clearTimeout(L_._globalLoadingsTimeout)
            $('#dataLoadingSpinner').css({ opacity: 0 })
        }
    },
    getListOfUsedGeoDatasets() {
        const list = []
        Object.keys(L_.layers.data).forEach((key) => {
            const d = L_.layers.data[key]
            if (d.url && d.url.startsWith('geodatasets:'))
                list.push({
                    display_name: d.display_name,
                    geodataset: d.url.replace('geodatasets:', ''),
                })
        })
        return list
    },
}

//Takes in a configData object and does a depth-first search through its
// layers and sets L_ variables
async function parseConfig(configData, urlOnLayers) {
    //Create parsed configData
    L_.configData = configData
    ServiceUrls.setMissionServices(configData?.msv?.services)

    //find zero resolution
    if (
        L_.configData.projection &&
        L_.configData.projection.resunitsperpixel &&
        L_.configData.projection.reszoomlevel != null
    ) {
        var baseRes =
            L_.configData.projection.resunitsperpixel *
            Math.pow(2, L_.configData.projection.reszoomlevel)
        var res = []
        for (var i = 0; i < 32; i++) {
            res.push(baseRes / Math.pow(2, i))
        }
        L_.configData.projection.res = res
    }
    //Make bounds and origin floats
    if (L_.configData.projection && L_.configData.projection.bounds) {
        for (var i in L_.configData.projection.bounds)
            L_.configData.projection.bounds[i] = parseFloat(
                L_.configData.projection.bounds[i]
            )
    }
    if (L_.configData.projection && L_.configData.projection.origin) {
        for (var i in L_.configData.projection.origin)
            L_.configData.projection.origin[i] = parseFloat(
                L_.configData.projection.origin[i]
            )
    }

    // Use DB mission name for L_.mission (for deeplinks)
    // This will be set from the API response's mission field
    // For now, keep backward compatibility
    L_.mission = L_.configData._dbMissionName || L_.configData.msv.mission
    L_.recentMissions.unshift(L_.mission)
    // Use missionFolderName if available, otherwise fallback to msv.mission
    L_.missionFolderName =
        L_.configData.msv.missionFolderName || L_.configData.msv.mission
    L_.missionPath = 'Missions/' + L_.missionFolderName + '/'
    L_.site = L_.configData.msv.site

    L_.view = [
        parseFloat(L_.configData.msv.view[0]),
        parseFloat(L_.configData.msv.view[1]),
        parseInt(L_.configData.msv.view[2]),
    ]
    if (isNaN(L_.view[0])) L_.view[0] = 0
    if (isNaN(L_.view[1])) L_.view[1] = 0
    if (isNaN(L_.view[2])) L_.view[2] = 0

    L_.radius = L_.configData.msv.radius
    L_.masterdb = L_.configData.msv.masterdb || false

    // Remove tools that start have on: false (on null still allowed)
    L_.tools = []
    L_.configData.tools.forEach((t) => {
        if (t.on !== false) L_.tools.push(t)
    })

    if (L_.configData?.panels?.length != null) {
        L_.hasMap = L_.configData.panels.indexOf('map') > -1
        L_.hasMap = true //Should always have map;
        L_.hasViewer = L_.configData.panels.indexOf('viewer') > -1
        L_.hasGlobe = L_.configData.panels.indexOf('globe') > -1
    } else {
        L_.hasViewer = L_.configData.panels.viewer === true
        L_.hasGlobe = L_.configData.panels.globe === true
    }

    const _basemapProvider = L_.configData.msv?.basemap?.provider
    if (_basemapProvider && _basemapProvider !== 'none') {
        L_.hasGlobe = false
    }
    //We only care about the layers now
    const layers = L_.configData.layers

    // A layer whose time extent comes from a URL is fetched while the walk
    // below continues, and every fetch is awaited before this returns: the
    // readers of a layer's data times — the coverage gate, the temporal
    // extent provider, the timeline — first run after parseConfig resolves,
    // so awaiting here is what lets them read the fetched values with no
    // knowledge of the source. Started here rather than awaited per layer so
    // a mission with many sources waits for the slowest, not their sum.
    // fetchLayerExtentSource never rejects; allSettled is the backstop that
    // keeps a slip there from failing the mission load.
    const extentSourceFetches = []

    //Begin recursively going through those layers
    await expandLayers(layers, 0, null)
    await Promise.allSettled(extentSourceFetches)

    async function expandLayers(d, level, prevName) {
        const stacRegex = /^stac(-((item)|(catalog)|(collection)))?:/i

        //Iterate over each layer
        for (let i = 0; i < d.length; i++) {
            // If sourceType, prefix onto url
            if (
                d[i].sourceType != null &&
                d[i].sourceType !== 'url' &&
                d[i].url.indexOf(`${d[i].sourceType}:`) !== 0
            ) {
                d[i].url = `${d[i].sourceType}:${d[i].url}`
            }

            // check if this is a vector STAC catalog or collection
            // if so, prefetch the data and replace this entry
            if (d[i].type === 'vector' && stacRegex.test(d[i].url)) {
                d[i] = await getSTACLayers(d[i])
            }

            // Quick hack to use uuid instead of name as main id
            d[i].uuid = d[i].uuid || d[i].name
            if (L_.layers.nameToUUID[d[i].name] == null)
                L_.layers.nameToUUID[d[i].name] = []

            if (!L_.layers.nameToUUID[d[i].name].includes(d[i].uuid)) {
                L_.layers.nameToUUID[d[i].name].push(d[i].uuid)
            }
            d[i] = { display_name: d[i].name, ...d[i] }
            d[i].name = d[i].uuid || d[i].name

            // Create parsed layers named
            L_.layers.data[d[i].name] = d[i]

            // The fetch writes into this same object, so the registered
            // layer carries the fetched data times once it resolves.
            // fetchLayerExtentSource resolves null, never rejects, for a
            // layer with no source or a failed fetch.
            //
            // A layer's model runs are read after its extent source, and pin
            // the newest before any reader sees the layer. Both write
            // `dataStartTime` and `dataEndTime`, so the run source goes second
            // and the pinned run's window is the one a layer with both keeps.
            const layerForSources = d[i]
            extentSourceFetches.push(
                fetchLayerExtentSource(layerForSources, {
                    missionPath: L_.missionPath,
                }).then(() =>
                    fetchLayerRunSource(layerForSources, {
                        missionPath: L_.missionPath,
                    })
                )
            )

            if (d[i].display_name === 'TimeCogs') {
                d[i].time.current = '2025-02-12T01:20:55Z'
                d[i].time.start = ''
                d[i].time.end = ''
                d[i].time.startProp = ''
                d[i].time.endProp = ''
                d[i].time.refresh = '1 hours'
                d[i].time.increment = '5 minutes'
            }

            if (
                d[i].time &&
                d[i].time.enabled === true &&
                d[i].time.refreshIntervalEnabled === true
            ) {
                if (L_.layers.refreshIntervals[d[i].name])
                    clearInterval(L_.layers.refreshIntervals[d[i].name])
                L_.layers.refreshIntervals[d[i].name] = setInterval(
                    async () => {
                        if (L_.layers.on[d[i].name] === true) {
                            let savedActiveFeature
                            if (
                                L_.activeFeature &&
                                L_.activeFeature.layerName === d[i].name
                            ) {
                                savedActiveFeature = {
                                    layerName: L_.activeFeature.layerName,
                                    feature: JSON.parse(
                                        JSON.stringify(L_.activeFeature.feature)
                                    ),
                                }
                            }
                            await L_.TimeControl_.reloadLayer(
                                d[i].name,
                                false,
                                false,
                                true,
                                true
                            )
                            // Reselect activeFeature
                            if (
                                savedActiveFeature &&
                                savedActiveFeature.layerName === d[i].name
                            ) {
                                L_.selectFeature(
                                    savedActiveFeature.layerName,
                                    savedActiveFeature.feature
                                )
                            }
                        }
                    },
                    (d[i].time.refreshIntervalAmount || 60) * 1000
                )
            }
            //Save the prevName for easy tracing back
            L_._layersParent[d[i].name] = prevName

            // Set default kind to 'none'
            if (
                d[i].type === 'vector' ||
                d[i].type === 'vectortile' ||
                d[i].type === 'query'
            ) {
                L_.layers.data[d[i].name].kind = d[i].kind || 'none'
            }
            if (d[i].type === 'vector') {
                d[i].radius = d[i].style?.radius || d[i].radius || 8
            }

            //Check if it's not a header and thus an actual layer with data
            if (d[i].type != 'header') {
                //Create parsed layers ordered
                L_._layersOrdered.push(d[i].name)
                //Create parsed layers loaded
                if (d[i].type != 'data' && d[i].type != 'model')
                    //No load checking for model since it's globe only
                    L_._layersLoaded.push(false)
                else L_._layersLoaded.push(true)

                //relative or full path?
                let legendPath = d[i].legend
                if (d[i]?.variables?.legend) {
                    L_.layers.data[d[i].name]._legend = d[i].variables.legend
                } else if (legendPath != undefined) {
                    if (!F_.isUrlAbsolute(legendPath))
                        legendPath = L_.missionPath + legendPath
                    $.get(
                        legendPath,
                        (function (name) {
                            return function (data) {
                                data = F_.csvToJSON(data)
                                L_.layers.data[name]._legend = data
                                L_.applyLateLegendStyling(name)
                            }
                        })(d[i].name)
                    )
                }

                // Set disabled time object if missing
                if (d[i].time == null) {
                    d[i].time = { enabled: false }
                }

                // Every engine's spelling of a raster tile layer, since the
                // tile server serves wmts regardless of which engine renders it.
                if (
                    isRasterTileLayerType(d[i]) &&
                    d[i].throughTileServer === true
                ) {
                    d[i].tileformat = 'wmts'
                }
            }

            //Create parsed layers data
            L_.layers.dataFlat.push(d[i])

            //Create parsed toggled array based on config layer visibility
            L_.layers.on[d[i].name] =
                d[i].visibility == undefined ? true : d[i].visibility

            // Headers always start as true
            // Toggling header visibility toggles between all-off and previous-on states
            if (d[i].type === 'header') L_.layers.on[d[i].name] = true

            //Create parsed opacity array
            // A configured initialOpacity must be a usable number in [0, 1];
            // anything else (unset, a cleared configure field, out of range)
            // renders fully opaque.
            const initialOpacity = parseFloat(d[i].initialOpacity)
            L_.layers.opacity[d[i].name] =
                Number.isFinite(initialOpacity) &&
                initialOpacity >= 0 &&
                initialOpacity <= 1
                    ? initialOpacity
                    : 1

            //Set visibility if we have all the on layers listed in the url
            if (urlOnLayers) {
                //this is null if we've no url layers
                let standardId = null
                if (urlOnLayers.onLayers.hasOwnProperty(d[i].name))
                    standardId = d[i].name
                else if (urlOnLayers.onLayers.hasOwnProperty(d[i].display_name))
                    standardId = d[i].display_name
                if (standardId != null) {
                    L_.layers.on[d[i].name] = true
                    // `on=<layer>` with no `$opacity` suffix parses to NaN, and
                    // out-of-range values are meaningless; both fall back to 1.
                    // A url-given 0 is a real request for a hidden layer.
                    const urlOpacity =
                        urlOnLayers.onLayers[standardId].opacity
                    L_.layers.opacity[d[i].name] =
                        Number.isFinite(urlOpacity) &&
                        urlOpacity >= 0 &&
                        urlOpacity <= 1
                            ? urlOpacity
                            : 1
                } else if (urlOnLayers.method == 'replace') {
                    L_.layers.on[d[i].name] = false
                }
            }
            //Get the current layers sublayers (returns 0 if none)
            var dNext = getSublayers(d[i])
            //If they are sublayers, call this function again and move up a level
            if (dNext != 0) {
                await expandLayers(dNext, level + 1, d[i].name)
            }
        }
    }
    //Get the current layers sublayers (returns 0 if none)
    function getSublayers(d) {
        //If object d has a sublayers property, return it
        if (d.hasOwnProperty('sublayers')) {
            return d.sublayers
        }
        //Otherwise return 0
        return 0
    }

    // recurse through a STAC layer building sublayers
    function getSTACLayers(d) {
        return new Promise(async (resolve, reject) => {
            let stac_data
            const stacRegex =
                /^(?<prefix>stac(-((item)|(catalog)|(collection)))?:)?(?<url>.*)/i
            const urlMatch = d.url.match(stacRegex)
            if (!urlMatch) {
                console.warn('Could not process STAC URL')
                resolve(d)
            }
            const { prefix, url } = urlMatch.groups
            d.url = url // replace the current URL so we no longer need to worry about the special prefix
            if (prefix !== 'stac-item:') {
                $.ajax({
                    url: L_.getUrl('stac', d.url, d),
                    success: async (resp) => {
                        stac_data = resp
                        const path = d.url.split('/').slice(0, -1).join('/')
                        const basename = F_.fileNameFromPath(d.url)
                        const stac_type = stac_data.type.toLowerCase()
                        if (stac_type === 'catalog') {
                            let sublayers = []
                            const children = stac_data.links.filter((l) =>
                                /^child/i.test(l.rel)
                            )
                            const promArr = []
                            for (let i = 0; i < children.length; i++) {
                                const uuid = `${d.uuid}-${i}`
                                promArr.push(
                                    getSTACLayers(
                                        Object.assign({}, d, {
                                            url: children[i].href.replace(
                                                './',
                                                `${path}/`
                                            ),
                                            display_name:
                                                children[i].title ||
                                                F_.fileNameFromPath(
                                                    children[i].href
                                                ),
                                            uuid: uuid,
                                            name: uuid,
                                        })
                                    )
                                )
                            }

                            try {
                                const subls = await Promise.all(promArr)
                                sublayers = sublayers.concat(subls)
                            } catch (err) {
                                console.warn(err)
                                resolve(d)
                            }

                            resolve(
                                Object.assign(
                                    {
                                        type: 'header',
                                        sublayers,
                                        description: '',
                                        display_name: '',
                                        name: '',
                                        uuid: '',
                                    },
                                    {
                                        description: d.description,
                                        display_name:
                                            d.display_name || basename,
                                        name: d.name,
                                        uuid: d.uuid,
                                    }
                                )
                            )
                        } else if (stac_type === 'collection') {
                            const sublayers = []
                            const items = stac_data.links.filter((l) =>
                                /^item/i.test(l.rel)
                            )
                            for (let i = 0; i < items.length; i++) {
                                const uuid = `${d.uuid}-${i}`
                                sublayers.push(
                                    // we shouldn't need to pre-fetch item data
                                    Object.assign({}, d, {
                                        url: items[i].href.replace(
                                            './',
                                            `${path}/`
                                        ),
                                        display_name:
                                            items[i].title ||
                                            F_.fileNameFromPath(items[i].href),
                                        uuid: uuid,
                                        name: uuid,
                                    })
                                )
                            }
                            resolve(
                                Object.assign(
                                    {
                                        type: 'header',
                                        sublayers,
                                        description: '',
                                        display_name: '',
                                        name: '',
                                        uuid: '',
                                    },
                                    {
                                        description: d.description,
                                        display_name:
                                            d.display_name || basename,
                                        name: d.name,
                                        uuid: d.uuid,
                                    }
                                )
                            )
                        } else if (/^feature(collection)?$/i.test(stac_type)) {
                            resolve(
                                Object.assign({}, d, {
                                    display_name: d.display_name || basename,
                                })
                            )
                        } else {
                            console.warn('Could not process STAC layer')
                            resolve(d)
                        }
                    },
                    error: (resp) => {
                        console.warn(resp)
                        resolve(d)
                    },
                })
            } else {
                resolve(d)
            }
        })
    }
}

window.L_ = L_
export default L_
