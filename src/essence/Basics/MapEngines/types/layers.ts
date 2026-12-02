import { LatLngLike, BoundsLike } from './geometry'
import { LayerType } from './engine'

/**
 * How one request for a layer's data ended, once any retries were spent:
 * 'ok' with content, 'empty' where the service holds nothing (a tile outside
 * a regional dataset's coverage), 'error' when it could not be reached or
 * turned the request away. A request that was aborted has no outcome.
 */
export type RequestOutcome = 'ok' | 'empty' | 'error'

/**
 * What lay behind an 'empty' or 'error' outcome: the response's status code,
 * 'non-image' for a page served where a tile was asked for, or 'network' for
 * a request that got no response. Absent where the engine cannot tell.
 */
export type RequestReason = number | 'non-image' | 'network'

/**
 * Called as each request for a layer's tiles starts; the function it returns
 * is called once when that request settles, however it settles, with its
 * outcome and the reason behind it. Tells the caller whether the layer has
 * requests in flight and how they fared. Honoured by engines that issue tile
 * requests themselves.
 */
export type TrackRequest = () => (
    outcome?: RequestOutcome,
    reason?: RequestReason
) => void

/**
 * Called each time the tiles a layer has in view have all settled, with
 * whether any of them holds data: false where the service held nothing for
 * every one, null where that cannot be said (a tile failed, or its outcome is
 * not known). Honoured by engines that can tell an empty tile from a failed
 * one.
 */
export type ReportViewport = (hasData: boolean | null) => void

/**
 * Base layer options shared across all layer types.
 */
export interface LayerOptions {
    id?: string
    type?: LayerType
    url?: string
    bounds?: BoundsLike
    opacity?: number
    zIndex?: number
    minZoom?: number
    maxZoom?: number
    interactive?: boolean
    visible?: boolean
    style?: Record<string, unknown>
    /**
     * The layer's legend rows (`L_.layers.data[<layer>]._legend`). Rows flagged
     * `styleMatching` double as a style specification, colouring each feature
     * from one of its property values; see LegendStyle. With no legend, or none
     * carrying such rows, the engine styles from `style` alone.
     */
    legend?: unknown
    /**
     * Whether the mission configures a legend at all, including one still
     * being fetched. Distinct from `legend` above, which is the legend once it
     * has arrived: a `legend:` CSV path routinely lands after the layer is
     * built, and a vector tile layer has to know at build time — see the
     * `vectortile` case in buildDeckLayer.
     */
    legendConfigured?: boolean
    metadata?: Record<string, unknown>
}

/**
 * Options for tile layers (raster XYZ or TMS).
 *
 * Leaflet: creates L.TileLayer with url template and tms flag.
 * deck.gl: creates a TileLayer with renderSubLayers returning
 *   BitmapLayer for raster tiles. The url template uses {x},{y},{z}
 *   placeholders just like Leaflet.
 *
 * deck.gl specific props (tileSize, maxCacheSize, refinementStrategy,
 * maxRequests, debounceTime, onTileLoad, onTileError) are passed
 * through via the nativeOptions escape hatch so that the adapter
 * can forward them directly to deck.gl's TileLayer constructor.
 */
export interface TileLayerOptions extends LayerOptions {
    tms?: boolean
    subdomains?: string | string[]
    attribution?: string
    time?: string
    maxNativeZoom?: number
    tileSize?: number
    tileElevation?: number
    /** 'wms' => deck.gl WMSLayer; else a {z}/{x}/{y} url template. */
    tileformat?: string
    nativeOptions?: Record<string, unknown>
    trackRequest?: TrackRequest
    reportViewport?: ReportViewport
}

/**
 * Options for GeoJSON vector layers.
 *
 * Leaflet: creates L.GeoJSON using the callback props directly.
 * deck.gl: creates a GeoJsonLayer. The adapter maps vectorConfig style fields:
 *   style.fillColor (hex) + style.fillOpacity → getFillColor [r,g,b,a]
 *   style.color (hex) + style.opacity → getLineColor [r,g,b,a]
 *   style.weight → getLineWidth (pixels)
 *   style.radius → getPointRadius (pixels)
 *   style.colorBy → getFillColor, and getLineColor with applyToStroke, per
 *     feature (see ColorBy); it outranks `legend` and the colour fields
 *
 * deck.gl GeoJsonLayer specific props like pointType, lineWidthUnits,
 * lineJointRounded, elevationScale, extruded, material etc. are passed
 * through via the nativeOptions escape hatch.
 */
export interface GeoJSONLayerOptions<TLayer = unknown> extends Omit<LayerOptions, 'style'> {
    geojson: Record<string, unknown>
    style?: Record<string, unknown> | ((feature: Record<string, unknown>) => Record<string, unknown>)
    onEachFeature?: (feature: Record<string, unknown>, layer: TLayer) => void
    pointToLayer?: (feature: Record<string, unknown>, latlng: LatLngLike) => TLayer
    filter?: (feature: Record<string, unknown>) => boolean
    filled?: boolean
    stroked?: boolean
    extruded?: boolean
    pointType?: string
    lineWidthUnits?: 'pixels' | 'meters' | 'common'
    variables?: {
        markerIcon?: {
            iconUrl?: string
            iconSize?: [number, number]
            iconAnchor?: [number, number]
        }
        [key: string]: unknown
    }
    nativeOptions?: Record<string, unknown>
}

/**
 * Options for image overlay layers (GeoTIFF, raster overlays).
 */
export interface ImageOverlayOptions extends LayerOptions {
    bounds: BoundsLike
    colorScale?: string
    clampLow?: boolean
    clampHigh?: boolean
}

/**
 * Options for vector tile (MVT/protobuf) layers.
 */
export interface VectorTileLayerOptions extends LayerOptions {
    vectorTileLayerStyles?: Record<string, unknown>
    maxNativeZoom?: number
    attribution?: string
    nativeOptions?: Record<string, unknown>
    trackRequest?: TrackRequest
    reportViewport?: ReportViewport
}

/**
 * Options for point cloud layers.
 * deck.gl renders these via PointCloudLayer for high density datasets.
 * Currently only supported by the deck.gl engine.
 *
 * The adapter forwards pointSize, sizeUnits, and material directly
 * to deck.gl's PointCloudLayer. Data accessors (getPosition, getNormal,
 * getColor) are wired by the
 * adapter based on the data shape or can be overridden via nativeOptions.
 *
 * For LAS/LAZ files pass the url as data and provide the LASLoader
 * in the loaders array. The adapter will forward loaders to deck.gl.
 */
export interface PointCloudLayerOptions extends LayerOptions {
    data?: string | Record<string, unknown>
    pointSize?: number
    sizeUnits?: 'pixels' | 'meters' | 'common'
    material?: Record<string, unknown>
    coordinateSystem?: string
    coordinateOrigin?: [number, number] | [number, number, number]
    loaders?: unknown[]
    nativeOptions?: Record<string, unknown>
}

/**
 * Marker options for creating or updating markers.
 */
export interface MarkerOptions {
    id?: string
    position: LatLngLike
    icon?: IconOptions
    draggable?: boolean
    interactive?: boolean
    zIndexOffset?: number
    rotation?: number
    metadata?: Record<string, unknown>
}

/**
 * Icon configuration for markers.
 */
export interface IconOptions {
    url?: string
    size?: [number, number]
    anchor?: [number, number]
    className?: string
    color?: string
    scale?: number
    element?: HTMLElement
}

/**
 * Anchored HTML overlay attached to a geographic point.
 *
 * The engine creates a DOM node, anchors it to `latlng`, and keeps it
 * positioned across map view changes. The caller passes `mount` to render
 * content into the node and (optionally) returns a cleanup function the
 * engine runs on `removeOverlay` / engine destroy.
 */
export interface OverlayOptions {
    id: string
    latlng: LatLngLike
    mount: (node: HTMLElement) => (() => void) | void
}

/**
 * What a caller knows about a refresh, independent of engine. `url` is the
 * *uncompiled* tile source URL — Leaflet recompiles per tile from
 * `tileOptions`, deck.gl bakes them in with `compileTileUrl`. A refresher that
 * derives its own URL (client-side COG) ignores both.
 *
 * `url` is nullable, not merely optional: a source that resolves to nothing —
 * a `COG:` layer with no TiTiler service behind it — yields null, and callers
 * pass it through so the refresher, not the call site, decides what to do
 * with it. The domain-side refresher registered in `Map_.makeTileLayer` tests `ctx.url == null`.
 */
export type RefreshContext = {
    url?: string | null
    tileOptions?: Record<string, unknown>
    force?: boolean
}

/**
 * What the core hands the engine with a new draw order. Keyed by layer id:
 * the mission layer type, and the sublayer attachments that ride with it,
 * each one flagged on or off. Leaflet re-adds vectors with their attachments;
 * deck.gl needs none of it.
 */
export type LayerOrderContext = {
    layers: Record<
        string,
        { type?: LayerType; attachments?: Array<{ layer: unknown; on: boolean }> }
    >
}
