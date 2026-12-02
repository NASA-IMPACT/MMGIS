/**
 * Pure utility functions and the shared DeckViewState type used by
 * DeckGLAdapter. Nothing here depends on class state.
 */

import {
    Layer,
    WebMercatorViewport,
    type PickingInfo,
    type TransitionInterpolator,
} from '@deck.gl/core'
import { GeoJsonLayer, BitmapLayer, PointCloudLayer, ScatterplotLayer } from '@deck.gl/layers'
// _WMSLayer is experimental (underscore prefix): deck.gl gives no semver
// guarantee, so re-verify WMS rendering on every deck.gl upgrade. It also
// behaves unlike the tile layers — one whole-viewport GetMap request per view
// change instead of per-tile fetches.
import { TileLayer, Tile3DLayer, MVTLayer, _WMSLayer as WMSLayer } from '@deck.gl/geo-layers'
import { Tiles3DLoader } from '@loaders.gl/3d-tiles'
// Transitive dep of @deck.gl/geo-layers (same experimental WMS family as
// _WMSLayer) — import the same (hoisted) copy the WMSLayer uses so its
// `data instanceof ImageSource` check holds.
import { WMSImageSource } from '@loaders.gl/wms'
import { color as parseColor } from 'd3'

import { compileLegendStyle } from '../../Layers_/LegendStyle'
import { compileColorBy, resolveFeatureColors } from '../../Layers_/ColorBy'
import { unpackFeatureProperties } from '../../Layers_/packedProperties'
import { FLAT_LAYER_PARAMETERS } from './flatLayerParameters'
import { fetchWithRetry, isRetryableStatus } from './fetchWithRetry'

import type { LatLng, LatLngLike, BoundsLike, PointLike, PaddingLike } from '../types/geometry'
import type { LayerOptions, TileLayerOptions, GeoJSONLayerOptions, VectorTileLayerOptions, PointCloudLayerOptions, TrackRequest, RequestOutcome, RequestReason, ReportViewport } from '../types/layers'
import type { FeaturePickResult } from '../types/events'
import { toCanonicalLayerType } from '../types/engine'

/**
 * View state shape for deck.gl's WebMercatorView.
 */
export interface DeckViewState {
    longitude: number
    latitude: number
    zoom: number
    bearing: number
    pitch: number
    minZoom?: number
    maxZoom?: number
    transitionDuration?: number | 'auto'
    transitionInterpolator?: TransitionInterpolator
}

/** Normalises LatLngLike to {lat, lng}. Tuples are treated as Leaflet order [lat, lng]. */
export function resolveLatLng(latLng: LatLngLike): LatLng {
    if (Array.isArray(latLng)) {
        return { lat: latLng[0], lng: latLng[1] }
    }
    return latLng as LatLng
}

/** Converts BoundsLike to [[west, south], [east, north]] for WebMercatorViewport.fitBounds. */
export function resolveBounds(bounds: BoundsLike): [[number, number], [number, number]] {
    if (Array.isArray(bounds)) {
        const sw = resolveLatLng(bounds[0])
        const ne = resolveLatLng(bounds[1])
        return [[sw.lng, sw.lat], [ne.lng, ne.lat]]
    }
    const sw = resolveLatLng(bounds.southWest)
    const ne = resolveLatLng(bounds.northEast)
    return [[sw.lng, sw.lat], [ne.lng, ne.lat]]
}

/** Normalises PointLike to {x, y}. */
export function resolvePoint(point: PointLike): { x: number; y: number } {
    if (Array.isArray(point)) return { x: point[0], y: point[1] }
    return point as { x: number; y: number }
}

/** Normalises PaddingLike to a value accepted by WebMercatorViewport.fitBounds. */
export function resolvePadding(
    padding?: PaddingLike
): number | { top: number; right: number; bottom: number; left: number } {
    if (!padding) return 0
    if (typeof padding === 'number') return padding
    if (Array.isArray(padding)) {
        const [top, right, bottom, left] = padding
        return { top, right, bottom, left }
    }
    return padding
}

/**
 * Builds a WebMercatorViewport from the given state and container size.
 * Pass `zoom` to override `state.zoom`.
 */
export function makeViewport(
    state: DeckViewState,
    container: HTMLElement,
    zoom?: number
): WebMercatorViewport {
    return new WebMercatorViewport({
        width: container.offsetWidth,
        height: container.offsetHeight,
        longitude: state.longitude,
        latitude: state.latitude,
        zoom: zoom ?? state.zoom,
        bearing: state.bearing,
        pitch: state.pitch,
    })
}

/**
 * Parse any CSS color string (hex `#RGB`, `#RRGGBB`, `#RRGGBBAA`, named colors,
 * `rgb(...)`, etc.) and an optional opacity (0-1) into a deck.gl RGBA tuple [r, g, b, a].
 * `opacity` overrides any alpha embedded in the color string.
 * Falls back to `defaultColor` on any parse failure.
 * Uses d3-color for parsing so all CSS Color Level 4 formats are supported.
 */
export function hexToRgba(
    hex: string | undefined | null,
    opacity?: number,
    defaultColor: [number, number, number, number] = [255, 255, 255, 255]
): [number, number, number, number] {
    if (!hex || typeof hex !== 'string') return applyOpacity(defaultColor, opacity)
    const parsed = parseColor(hex)
    if (!parsed) return applyOpacity(defaultColor, opacity)
    const { r, g, b, opacity: a } = parsed.rgb()
    if (isNaN(r) || isNaN(g) || isNaN(b)) return applyOpacity(defaultColor, opacity)
    const alpha = Math.round((a ?? 1) * 255)
    return applyOpacity([Math.round(r), Math.round(g), Math.round(b), alpha], opacity)
}

function applyOpacity(
    color: [number, number, number, number],
    opacity?: number
): [number, number, number, number] {
    if (opacity === undefined || opacity === null) return color
    return [color[0], color[1], color[2], Math.round(Math.max(0, Math.min(1, opacity)) * 255)]
}

/**
 * Resolve a layer reference (layer object or string id) to its string id.
 */
export function resolveLayerId(layer: Layer | string): string {
    return typeof layer === 'string' ? layer : layer.id
}

/**
 * Convert a deck.gl PickingInfo object to the engine-agnostic
 * {@link FeaturePickResult} shape.
 */
export function pickInfoToResult(info: PickingInfo): FeaturePickResult {
    if (!info.picked) {
        return { feature: null }
    }
    const [lng, lat] = (info.coordinate as [number, number]) ?? [0, 0]
    return {
        feature: (info.object as Record<string, unknown>) ?? null,
        layerId: info.layer?.id,
        latlng: { lat, lng },
        pixel: { x: info.x, y: info.y },
    }
}

/**
 * The bag a feature's property names are looked up against: a GeoJSON
 * feature's `.properties`, or a plain data record read directly. Properties a
 * geodataset vector tile packs into one JSON string are unpacked, as the
 * Leaflet engine unpacks them.
 * @param object - GeoJSON feature or plain data record.
 * @returns Null when there is nothing to read properties from.
 */
function featureProperties(object: unknown): Record<string, unknown> | null {
    if (object == null || typeof object !== 'object') return null
    return unpackFeatureProperties(
        (object as { properties?: Record<string, unknown> }).properties ??
            (object as Record<string, unknown>)
    )
}

/**
 * Reads a nested value from a GeoJSON feature or plain object by dot-notation path.
 * Checks `.properties` first, then the object itself.
 * @param object - GeoJSON feature or plain data record.
 * @param path - Dot-notation key path, e.g. `"meta.score"`.
 */
function getPropValue(object: unknown, path: string | undefined): unknown {
    if (!path) return undefined
    const source = featureProperties(object)
    if (source == null) return undefined
    return path
        .split('.')
        .reduce(
            (obj: unknown, key) =>
                obj != null && typeof obj === 'object'
                    ? (obj as Record<string, unknown>)[key]
                    : undefined,
            source
        )
}

/** The part of a fetch Response that {@link isImageTileResponse} reads. */
interface TileResponseLike {
    ok: boolean
    headers: { get(name: string): string | null }
}

/**
 * True when a tile response carries image bytes.
 *
 * Tile servers signal an absent tile inconsistently. Some answer 404, but a
 * STAC-backed raster service fronted by a CDN answers 200 with its HTML
 * browser page when asked for a timestamp it holds no item for. The content
 * type is therefore the reliable test; the status code alone is not.
 */
export function isImageTileResponse(response: TileResponseLike): boolean {
    if (!response.ok) return false
    const contentType = response.headers.get('content-type') ?? ''
    return contentType.toLowerCase().startsWith('image/')
}

/** Tells {@link tracked} how the request it is running ended. */
type ReportOutcome = (outcome: RequestOutcome, reason?: RequestReason) => void

const isAbort = (err: unknown, signal?: AbortSignal): boolean =>
    signal?.aborted === true ||
    (err as { name?: string } | null)?.name === 'AbortError'

/**
 * A tile request's final response, reported as it resolves. A status the
 * service uses for "no tile here" (404, 204) is an answer, not a failure;
 * any other refusal is one. A response that is fine so far reports nothing:
 * the caller decides whether what it carries counts as content. A request
 * that never got a response is an error unless it was aborted.
 */
async function reportingRefusal(
    request: Promise<Response>,
    signal: AbortSignal | undefined,
    report: ReportOutcome
): Promise<Response> {
    let response: Response
    try {
        response = await request
    } catch (err) {
        if (!isAbort(err, signal)) report('error', 'network')
        throw err
    }
    if (response.status === 404 || response.status === 204)
        report('empty', response.status)
    else if (!response.ok) report('error', response.status)
    return response
}

/**
 * Fetches one raster tile, resolving to null for anything that is not an
 * image so an absent tile is drawn as absent rather than handed to the
 * decoder as a texture. Rejects when the request is still turned away after
 * its retries, so the layer's tile error handler fires.
 *
 * `premultiplyAlpha: 'none'` mirrors the ImageLoader options deck.gl registers
 * for its own tile pipeline, so alpha is composited identically either way.
 */
async function fetchImageTile(
    url: string | null | undefined,
    signal: AbortSignal | undefined,
    report: ReportOutcome
): Promise<ImageBitmap | null> {
    if (!url) return null
    const response = await reportingRefusal(
        fetchWithRetry(url, signal ? { signal } : undefined),
        signal,
        report
    )
    if (isRetryableStatus(response.status)) {
        throw new Error(`Tile request turned away (${response.status})`)
    }
    if (!isImageTileResponse(response)) {
        // A page served with a 200 where a tile was asked for.
        if (response.ok && response.status !== 204)
            report('empty', 'non-image')
        return null
    }
    try {
        const image = await createImageBitmap(await response.blob(), {
            premultiplyAlpha: 'none',
        })
        report('ok')
        return image
    } catch (err) {
        // An image the browser cannot decode.
        if (!isAbort(err, signal)) report('error')
        throw err
    }
}

/**
 * Runs one layer request inside the caller's `trackRequest` bracket: the
 * request counts as in flight from here until it settles, however it settles,
 * which spans any retry waits inside it. The request says how it ended
 * through the function it is handed, and the bracket closes with that.
 */
function tracked<T>(
    trackRequest: TrackRequest | undefined,
    request: (report: ReportOutcome) => T | Promise<T>
): T | Promise<T> {
    if (!trackRequest) return request(() => {})
    const done = trackRequest()
    let ended: [RequestOutcome?, RequestReason?] = []
    // Async so a request that throws before returning still reaches `done`.
    return (async () => request((...outcome) => (ended = outcome)))().finally(
        () => done(...ended)
    )
}

/**
 * WMSLayer callbacks that report how the layer's image fared: null for an
 * image that loaded, the error for one that failed. deck.gl announces a load
 * only for the newest request but an error for any, so an error from a
 * request older than one that has loaded is passed over.
 */
export function wmsLoadReporter(report: (error: unknown | null) => void): {
    onImageLoad: (requestId: number) => void
    onImageLoadError: (requestId: number, error: unknown) => void
} {
    let newestLoaded = -Infinity
    return {
        onImageLoad: (requestId) => {
            newestLoaded = Math.max(newestLoaded, requestId)
            report(null)
        },
        onImageLoadError: (requestId, error) => {
            if (requestId > newestLoaded) report(error ?? new Error('failed'))
        },
    }
}

type TileIndex = { x: number; y: number; z: number }
type ViewTile = { index: TileIndex }

/**
 * Follows how each of a tile layer's tiles came back, to report whether the
 * tiles in view hold any data: a spell of loading asks only for the tiles
 * newly needed. `note` records a tile's outcome; `props` is the layer prop
 * that reports, calling the caller's own handler first.
 */
function viewportFollower(
    reportViewport: ReportViewport,
    native: Record<string, unknown> = {}
): {
    note: (index: TileIndex | undefined, outcome: RequestOutcome) => void
    props: Record<string, unknown>
} {
    let outcomes = new Map<string, RequestOutcome>()
    const key = ({ x, y, z }: TileIndex) => `${x}-${y}-${z}`
    return {
        note: (index, outcome) => {
            if (index) outcomes.set(key(index), outcome)
        },
        props: {
            onViewportLoad: (tiles: ViewTile[]) => {
                ;(native.onViewportLoad as ((tiles: ViewTile[]) => void) | undefined)?.(tiles)
                // Only the tiles in view are kept, so the record stays small.
                const inView = new Map<string, RequestOutcome>()
                for (const tile of tiles) {
                    const outcome = outcomes.get(key(tile.index))
                    if (outcome) inView.set(key(tile.index), outcome)
                }
                outcomes = inView
                const seen = [...inView.values()]
                if (seen.includes('ok')) reportViewport(true)
                else if (
                    tiles.length > 0 &&
                    seen.length === tiles.length &&
                    seen.every((outcome) => outcome === 'empty')
                )
                    reportViewport(false)
                else reportViewport(null)
            },
        },
    }
}

type DeckFetch = (url: string, context: Record<string, unknown>) => unknown

type MvtLoadOptions = {
    mvt?: object
    fetch?: unknown
    core?: { fetch?: unknown }
}

/**
 * The MVTLayer `fetch` prop: tile requests reach deck.gl's default fetch with
 * a retrying fetch function that takes a caller's fetch options as its init,
 * and report how they ended. The TileJSON and a caller's own fetch function
 * pass through untouched. A TileJSON that fails to load is reported; one that
 * loads says nothing, leaving the verdict to the tiles.
 */
const mvtFetch = (
    url: string,
    context: Record<string, unknown>,
    report: ReportOutcome
): unknown => {
    // Read on each call so a test spy on `defaultProps.fetch.value` is seen.
    const defaultFetch = (
        Layer.defaultProps as unknown as { fetch: { value: DeckFetch } }
    ).fetch.value
    const loadOptions = context.loadOptions as MvtLoadOptions | undefined
    if (!loadOptions?.mvt)
        // Async so a default fetch that throws outright is reported too.
        return (async () => defaultFetch(url, context))().catch((err) => {
            // The default fetch gives no status, so no reason is known.
            if (!isAbort(err, context.signal as AbortSignal | undefined))
                report('error')
            throw err
        })
    // loaders.gl reads the top-level `fetch` ahead of `core.fetch`.
    const { fetch: topLevelFetch, ...otherLoadOptions } = loadOptions
    const configured = topLevelFetch ?? loadOptions.core?.fetch
    if (typeof configured === 'function') return defaultFetch(url, context)
    // The signal goes to the retrying function rather than to the default,
    // which replaces `core.fetch` with an options object when handed one.
    const { signal, ...otherContext } = context
    return defaultFetch(url, {
        ...otherContext,
        loadOptions: {
            ...otherLoadOptions,
            core: {
                ...loadOptions.core,
                fetch: async (tileUrl: string) => {
                    const response = await reportingRefusal(
                        fetchWithRetry(tileUrl, {
                            ...(configured as RequestInit | undefined),
                            signal: signal as AbortSignal | undefined,
                        }),
                        signal as AbortSignal | undefined,
                        report
                    )
                    if (response.ok && response.status !== 204) report('ok')
                    return response
                },
            },
        },
    })
}

// Set by webpack to the bundle's public path; absent outside a webpack build.
declare const __webpack_public_path__: string | undefined
// Where the build copies loaders.gl's vector tile worker, relative to the
// public path, versioned (`static/loaders/mvt@<version>/mvt-worker.js`).
// Defined by the webpack config, which does the copy; absent outside a
// webpack build.
declare const MVT_WORKER_PATH: string | undefined

/**
 * Absolute URL of the vector tile worker the build serves, or undefined when
 * the build serves none or there is no page to resolve it against.
 *
 * loaders.gl otherwise fetches the worker from unpkg.com, which the server's
 * Content-Security-Policy refuses. The URL must be absolute: loaders.gl
 * starts the worker from a blob that imports this URL, and a relative URL
 * would resolve against the blob rather than the page. Resolving against
 * `document.baseURI` keeps a dashboard served under a path prefix working.
 */
export function resolveMvtWorkerUrl(
    publicPath: string | undefined,
    workerPath: string | undefined,
    baseURI: string | undefined
): string | undefined {
    if (typeof publicPath !== 'string' || !workerPath || !baseURI) return undefined
    return new URL(publicPath + workerPath, baseURI).href
}

function mvtWorkerUrl(): string | undefined {
    return resolveMvtWorkerUrl(
        typeof __webpack_public_path__ !== 'undefined'
            ? __webpack_public_path__
            : undefined,
        typeof MVT_WORKER_PATH !== 'undefined' ? MVT_WORKER_PATH : undefined,
        typeof document !== 'undefined' ? document.baseURI : undefined
    )
}
/**
 * Split a full WMS url into its service endpoint and LAYERS list. Mirrors the
 * param parsing Leaflet's WMSColorFilter does, so a single layer url renders
 * the same way in both engines.
 */
// Per-request params the engine computes per viewport (or props we set
// explicitly) — forwarding stale pasted values would corrupt every request.
// TILED is a GeoServer cache directive expecting grid-aligned tile requests;
// WMSLayer issues one whole-viewport GetMap, which a cache grid rejects.
const WMS_MANAGED_KEYS = new Set([
    'service',
    'request',
    'layers',
    'bbox',
    'width',
    'height',
    'srs',
    'crs',
    'tiled',
])
// Standard GetMap params loaders.gl accepts as typed wmsParameters (it handles
// version-specific encoding itself, e.g. SRS= for 1.1.1 vs CRS= for 1.3.0).
const WMS_STANDARD_KEYS = new Set([
    'version',
    'format',
    'transparent',
    'styles',
    'time',
    'elevation',
])

// The base URL must be split from its query string: loaders.gl appends
// '?SERVICE=WMS&...' to it blindly, so a leftover '?' would malform every
// request. LAYERS becomes the layers prop; recognized GetMap params become
// wmsParameters; everything else (API keys, vendor params) is preserved as
// vendorParameters.
function parseWmsUrl(url: string): {
    base: string
    layers: string[]
    wmsParameters: Record<string, unknown>
    vendorParameters: Record<string, unknown>
} {
    const qIdx = url.indexOf('?')
    const base = qIdx === -1 ? url : url.slice(0, qIdx)
    const search = qIdx === -1 ? '' : url.slice(qIdx + 1)
    let layersVal = ''
    const wmsParameters: Record<string, unknown> = {}
    const vendorParameters: Record<string, unknown> = {}
    for (const [key, val] of new URLSearchParams(search)) {
        const lower = key.toLowerCase()
        if (lower === 'layers') {
            layersVal = val
        } else if (WMS_STANDARD_KEYS.has(lower)) {
            wmsParameters[lower] = lower === 'transparent' ? val.toLowerCase() === 'true' : val
        } else if (!WMS_MANAGED_KEYS.has(lower)) {
            vendorParameters[key] = val
        }
    }
    const layers = layersVal ? layersVal.split(',').filter(Boolean) : []
    return { base, layers, wmsParameters, vendorParameters }
}

/**
 * Resolve the per-feature style accessors shared by the `vector` and
 * `vectortile` layers.
 *
 * Each `*Prop` field in a layer's style names the feature property to read a
 * value from, and the matching flat field is the fallback for features that do
 * not carry that property. When no `*Prop` is configured the accessor is
 * returned as a plain constant, so deck.gl skips per-feature evaluation.
 *
 * Value-driven colours come first: the style's `colorBy` setting (see
 * ColorBy) when it has one, otherwise `legendData`, the layer's legend, which
 * doubles as a style specification (see LegendStyle). Either outranks both
 * the `*Prop` and the flat fields, matching the precedence the Leaflet vector
 * path applies. Both are compiled here, once per layer build, because deck.gl re-runs an accessor
 * over every feature whenever it regenerates that attribute — on a data
 * change, on an updateTrigger change, and for each newly loaded tile — so
 * anything hoistable belongs outside the accessor. A legend that specifies no
 * styling leaves the constants intact.
 */
function resolveStyleAccessors(
    style: Record<string, unknown>,
    legendData?: unknown,
    legendConfigured?: boolean
) {
    const colorBy = compileColorBy(style.colorBy)
    const legend = compileLegendStyle(legendData)
    const valueStyled = Boolean(colorBy || legend)
    const valueColors = (feature: Record<string, unknown>) =>
        valueStyled
            ? resolveFeatureColors(colorBy, legend, featureProperties(feature))
            : null

    // A digest of the compiled colorBy setting and legend, for the
    // `vectortile` case's updateTriggers. deck.gl compares accessor props as
    // always equal, so an accessor closing over a different setting needs a
    // trigger value that differs before it is re-run.
    const legendFingerprint = valueStyled ? JSON.stringify([colorBy, legend]) : ''

    const staticFillColor = hexToRgba(
        style.fillColor as string | undefined,
        style.fillOpacity !== undefined ? Number(style.fillOpacity) : 0.8,
        [0, 120, 255, 200]
    )
    const staticLineColor = hexToRgba(
        style.color as string | undefined,
        style.opacity !== undefined ? Number(style.opacity) : 1,
        [255, 255, 255, 220]
    )
    const staticLineWidth = style.weight !== undefined ? Number(style.weight) : 1
    const staticPointRadius = style.radius !== undefined ? Number(style.radius) : 6

    const fillColorProp = style.fillColorProp as string | undefined
    const fillOpacityProp = style.fillOpacityProp as string | undefined
    const colorProp = style.colorProp as string | undefined
    const opacityProp = style.opacityProp as string | undefined
    const weightProp = style.weightProp as string | undefined
    const radiusProp = style.radiusProp as string | undefined

    const getFillColor =
        fillColorProp || fillOpacityProp || valueStyled
            ? (feature: Record<string, unknown>) => {
                  // A feature value styling does not cover — no such
                  // property, or a non-numeric value — resolves to undefined
                  // here and drops through to the *Prop and flat colours
                  // below, so it keeps the layer's fixed colour rather than
                  // drawing black.
                  const legendVal = valueColors(feature)?.fillColor
                  const hexVal = fillColorProp
                      ? (getPropValue(feature, fillColorProp) as string | undefined)
                      : undefined
                  const alphaVal = fillOpacityProp
                      ? getPropValue(feature, fillOpacityProp)
                      : undefined
                  if (legendVal === undefined && hexVal === undefined && alphaVal === undefined)
                      return staticFillColor
                  return hexToRgba(
                      legendVal ?? hexVal ?? (style.fillColor as string | undefined),
                      alphaVal !== undefined
                          ? Number(alphaVal)
                          : style.fillOpacity !== undefined
                            ? Number(style.fillOpacity)
                            : 0.8,
                      staticFillColor
                  )
              }
            : staticFillColor

    const getLineColor =
        colorProp || opacityProp || valueStyled
            ? (feature: Record<string, unknown>) => {
                  const legendVal = valueColors(feature)?.color
                  const hexVal = colorProp
                      ? (getPropValue(feature, colorProp) as string | undefined)
                      : undefined
                  const alphaVal = opacityProp
                      ? getPropValue(feature, opacityProp)
                      : undefined
                  if (legendVal === undefined && hexVal === undefined && alphaVal === undefined)
                      return staticLineColor
                  return hexToRgba(
                      legendVal ?? hexVal ?? (style.color as string | undefined),
                      alphaVal !== undefined
                          ? Number(alphaVal)
                          : style.opacity !== undefined
                            ? Number(style.opacity)
                            : 1,
                      staticLineColor
                  )
              }
            : staticLineColor

    const getLineWidth = weightProp
        ? (feature: Record<string, unknown>) => {
              const v = getPropValue(feature, weightProp)
              return v !== undefined ? Number(v) : staticLineWidth
          }
        : staticLineWidth

    const getPointRadius = radiusProp
        ? (feature: Record<string, unknown>) => {
              const v = getPropValue(feature, radiusProp)
              return v !== undefined ? Number(v) : staticPointRadius
          }
        : staticPointRadius

    // Whether the layer ever reads a feature property. Vector tile layers
    // need this to pick a tile decoding format: see the `vectortile` case in
    // buildDeckLayer. A configured legend counts even before it has arrived,
    // because the layer built without it is the one deck.gl settles the
    // format on.
    const readsFeatureProperties = Boolean(
        valueStyled ||
            legendConfigured ||
            fillColorProp ||
            fillOpacityProp ||
            colorProp ||
            opacityProp ||
            weightProp ||
            radiusProp
    )

    return {
        getFillColor,
        getLineColor,
        getLineWidth,
        getPointRadius,
        readsFeatureProperties,
        legendFingerprint,
    }
}

/**
 * A copy of a vector or vector tile layer from {@link buildDeckLayer} with its
 * colours re-read from `style` and `legend`. Everything else, its data and
 * loaded tiles included, is kept, so a restyle never refetches.
 */
export function restyleDeckLayer(
    layer: Layer,
    style: Record<string, unknown>,
    legend?: unknown
): Layer {
    const { getFillColor, getLineColor, legendFingerprint } =
        resolveStyleAccessors(style || {}, legend)
    return layer.clone({
        getFillColor,
        getLineColor,
        updateTriggers: {
            ...(layer.props as { updateTriggers?: object }).updateTriggers,
            getFillColor: legendFingerprint,
            getLineColor: legendFingerprint,
        },
    } as Record<string, unknown>) as Layer
}

/**
 * A copy of a tile, WMS or vector tile layer from {@link buildDeckLayer} that
 * fetches what it shows again, with `props` applied. deck.gl keeps a tile
 * whose request failed as loaded and fetches nothing while the layer's URL is
 * unchanged; a changed `getTileData` trigger makes it reload them all.
 */
export function refetchDeckTiles(
    layer: Layer,
    props: Record<string, unknown> = {}
): Layer {
    // A WMS layer holds one image rather than tiles and reads no trigger. It
    // asks for its image again when handed a source it has not seen.
    if (layer instanceof WMSLayer && typeof props.data === 'string') {
        const { base, wmsParameters, vendorParameters } = parseWmsUrl(props.data)
        return layer.clone({
            ...props,
            data: new WMSImageSource(base, {
                wms: { wmsParameters, vendorParameters },
            } as ConstructorParameters<typeof WMSImageSource>[1]),
        } as Record<string, unknown>) as Layer
    }
    const triggers = (
        layer.props as { updateTriggers?: { getTileData?: number } }
    ).updateTriggers
    return layer.clone({
        ...props,
        updateTriggers: {
            ...triggers,
            getTileData: (triggers?.getTileData ?? 0) + 1,
        },
    } as Record<string, unknown>) as Layer
}

/**
 * Construct a deck.gl layer from a {@link LayerOptions} spec.
 * Supports `'tile'` (TileLayer + BitmapLayer, or WMSLayer when tileformat is
 * 'wms'), `'vector'` (GeoJsonLayer), and `'pointcloud'` (PointCloudLayer).
 * DeckGL class names (e.g. `'GeoJsonLayer'`) are automatically normalised
 * via {@link toCanonicalLayerType}. Use `nativeOptions` for deck.gl-specific props.
 *
 * @throws {Error} If `options.type` is not a supported layer type.
 */
export function buildDeckLayer(id: string, options: LayerOptions): Layer {
    const resolvedType = toCanonicalLayerType(options.type)
    switch (resolvedType) {
        case 'tile': {
            const o = options as TileLayerOptions
            const tileElevation = Number(o.tileElevation)

            // WMS can't be a {z}/{x}/{y} template — the GetMap BBOX is computed
            // per view. Route to deck.gl's WMSLayer, parsing the service URL and
            // LAYERS out of the full WMS url (same params Leaflet reads).
            if (o.tileformat === 'wms') {
                const { base, layers, wmsParameters, vendorParameters } =
                    parseWmsUrl(o.url)
                return new WMSLayer({
                    id,
                    // A pre-built source (instead of the base-URL string) is the
                    // only channel WMSLayer offers for forwarding the pasted
                    // URL's GetMap/vendor params on every request.
                    data: new WMSImageSource(base, {
                        wms: { wmsParameters, vendorParameters },
                    } as ConstructorParameters<typeof WMSImageSource>[1]),
                    serviceType: 'wms',
                    layers,
                    srs: 'EPSG:3857',
                    opacity: o.opacity ?? 1,
                    parameters: FLAT_LAYER_PARAMETERS,
                    ...(o.nativeOptions ?? {}),
                }) as unknown as Layer
            }

            const view = o.reportViewport
                ? viewportFollower(o.reportViewport, o.nativeOptions)
                : null
            return new TileLayer({
                id,
                data: o.url,
                tileSize: o.tileSize ?? 256,
                minZoom: o.minZoom,
                maxZoom: o.maxNativeZoom ?? o.maxZoom,
                opacity: o.opacity ?? 1,
                // A tile raised to an elevation has height of its own.
                ...(Number.isFinite(tileElevation) ? {} : { parameters: FLAT_LAYER_PARAMETERS }),
                getTileData: (tile: {
                    url?: string | null
                    signal?: AbortSignal
                    index?: TileIndex
                }) =>
                    tracked(o.trackRequest, (report) =>
                        fetchImageTile(tile.url, tile.signal, (...ended) => {
                            view?.note(tile.index, ended[0])
                            report(...ended)
                        })
                    ),
                onTileError: (error: Error) => {
                    console.warn(
                        `DeckGL tile request failed for layer '${id}':`,
                        error?.message ?? error
                    )
                },
                renderSubLayers: (props: Record<string, unknown>) => {
                    // deck.gl still renders sublayers for a tile that failed or
                    // resolved empty, so a tile carrying no image draws nothing.
                    if (props.data == null) return null
                    const bbox = (props.tile as { bbox: { west: number; south: number; east: number; north: number } }).bbox
                    const bounds = Number.isFinite(tileElevation)
                        ? [
                              [bbox.west, bbox.south, tileElevation],
                              [bbox.west, bbox.north, tileElevation],
                              [bbox.east, bbox.north, tileElevation],
                              [bbox.east, bbox.south, tileElevation],
                          ]
                        : [bbox.west, bbox.south, bbox.east, bbox.north]
                    return new BitmapLayer({
                        ...(props as object),
                        data: undefined,
                        image: props.data as string,
                        bounds,
                    } as ConstructorParameters<typeof BitmapLayer>[0])
                },
                ...(o.nativeOptions ?? {}),
                ...view?.props,
            }) as unknown as Layer
        }

        case 'vector': {
            const o = options as GeoJSONLayerOptions
            const style =
                o.style && typeof o.style === 'object' && !Array.isArray(o.style)
                    ? (o.style as Record<string, unknown>)
                    : {}

            const { getFillColor, getLineColor, getLineWidth, getPointRadius } =
                resolveStyleAccessors(style, o.legend)

            const markerIcon = o.variables?.markerIcon
            const iconUrl = markerIcon?.iconUrl
            const iconW = markerIcon?.iconSize?.[0] ?? 32
            const iconH = markerIcon?.iconSize?.[1] ?? 32
            const anchorX = markerIcon?.iconAnchor?.[0] ?? iconW / 2
            const anchorY = markerIcon?.iconAnchor?.[1] ?? iconH / 2

            return new GeoJsonLayer({
                id,
                data: o.geojson as unknown as ConstructorParameters<typeof GeoJsonLayer>[0]['data'],
                opacity: o.opacity ?? 1,
                filled: o.filled ?? true,
                stroked: o.stroked ?? true,
                extruded: o.extruded ?? false,
                ...(o.extruded ? {} : { parameters: FLAT_LAYER_PARAMETERS }),
                getFillColor,
                getLineColor,
                getLineWidth,
                getPointRadius,
                pointType: iconUrl ? 'icon' : (o.pointType ?? 'circle'),
                lineWidthUnits: o.lineWidthUnits ?? 'pixels',
                pointRadiusUnits: 'pixels',
                pickable: o.interactive ?? true,
                ...(iconUrl
                    ? {
                          getIcon: () => ({
                              url: iconUrl,
                              width: iconW,
                              height: iconH,
                              anchorX,
                              anchorY,
                          }),
                          getIconSize: iconH,
                          iconSizeUnits: 'pixels' as const,
                      }
                    : {}),
                ...(o.nativeOptions ?? {}),
            } as ConstructorParameters<typeof GeoJsonLayer>[0]) as unknown as Layer
        }

        case 'vectortile': {
            const o = options as VectorTileLayerOptions
            const style =
                o.style && typeof o.style === 'object' && !Array.isArray(o.style)
                    ? (o.style as Record<string, unknown>)
                    : {}
            // The layer configuration UI offers vector tile layers the same
            // per-feature style fields as vector layers, so resolve them the
            // same way.
            const {
                getFillColor,
                getLineColor,
                getLineWidth,
                getPointRadius,
                readsFeatureProperties,
                legendFingerprint,
            } = resolveStyleAccessors(style, o.legend, o.legendConfigured)
            const workerUrl = mvtWorkerUrl()
            const nativeOptions = o.nativeOptions ?? {}
            const view = o.reportViewport
                ? viewportFollower(o.reportViewport, nativeOptions)
                : null
            const nativeLoadOptions = nativeOptions.loadOptions as
                | { mvt?: object }
                | undefined

            return new MVTLayer({
                id,
                data: o.url,
                minZoom: o.minZoom,
                maxZoom: o.maxNativeZoom ?? o.maxZoom,
                opacity: o.opacity ?? 1,
                pickable: o.interactive ?? true,
                parameters: FLAT_LAYER_PARAMETERS,
                // deck.gl decodes vector tiles into a binary form by default,
                // which hoists every numeric property into one tile-wide typed
                // array covering every feature in the tile. A feature that
                // never carried the property gets the array's zero fill, and
                // the whole set is merged into the object accessors are handed
                // - so `{class: 'grass'}` arrives as `{class: 'grass', ele: 0}`
                // and a missing measurement is indistinguishable from a real
                // zero. Nothing in the binary payload records presence: the
                // string properties it keeps alongside simply omit the key,
                // and there is no mask. So whenever an accessor reads a
                // feature property, decode to GeoJSON instead, where an absent
                // key is genuinely absent. Everything else keeps the binary
                // fast path. Picking, autoHighlight and uniqueIdProperty all
                // work in either mode - MVTLayer carries a branch for each,
                // and GlobeView already forces this same setting.
                //
                // Read from what the mission configures rather than from the
                // legend in hand, because deck.gl reads this prop once, in
                // initializeState, and a layer rebuilt under the same id when
                // its legend lands late is an update rather than a fresh
                // initialisation. The cost is that a legend configured for
                // display alone also gives up the binary fast path.
                binary: !readsFeatureProperties,
                getFillColor,
                getLineColor,
                getLineWidth,
                lineWidthUnits: 'pixels',
                getPointRadius,
                // deck.gl defaults point radius to 1 *metre*, which is
                // sub-pixel at every practical zoom and leaves a point tileset
                // invisible. Line width above already pins its unit; points
                // were missed.
                pointRadiusUnits: 'pixels',
                // A legend arriving late rebuilds the layer under the same id,
                // which reaches deck.gl as a prop update. Accessor props
                // compare as always equal there, so without a trigger value
                // that changed, the colours already generated for every loaded
                // tile would stand. Keyed per accessor rather than `all`:
                // TileLayer reads `all` and `getTileData` as a data change and
                // would refetch every tile instead of restyling the ones it
                // holds.
                updateTriggers: {
                    getFillColor: legendFingerprint,
                    getLineColor: legendFingerprint,
                },
                // Asks again for a tile the service turned away for a passing
                // reason, which deck.gl would otherwise keep as failed for as
                // long as the tile stays cached.
                fetch: (url: string, context: Record<string, unknown>) =>
                    tracked(o.trackRequest, (report) =>
                        mvtFetch(url, context, (...ended) => {
                            // Absent for the TileJSON, which is no tile.
                            view?.note(
                                (context.loadOptions as { mvt?: { tileIndex?: TileIndex } })
                                    ?.mvt?.tileIndex,
                                ended[0]
                            )
                            report(...ended)
                        })
                    ),
                ...nativeOptions,
                ...view?.props,
                // After the native options and merged into their loader
                // options, so a caller's own loadOptions keep the worker
                // (replacing it would fall back to unpkg.com, which the CSP
                // blocks). A workerUrl of their own still wins.
                ...(workerUrl
                    ? {
                          loadOptions: {
                              ...nativeLoadOptions,
                              mvt: { workerUrl, ...nativeLoadOptions?.mvt },
                          },
                      }
                    : {}),
            } as ConstructorParameters<typeof MVTLayer>[0]) as unknown as Layer
        }

        case 'scatterplot': {
            const o = options as LayerOptions & {
                data?: unknown
                nativeOptions?: Record<string, unknown>
            }
            const style =
                o.style && typeof o.style === 'object' && !Array.isArray(o.style)
                    ? (o.style as Record<string, unknown>)
                    : {}
            const data =
                o.data &&
                typeof o.data === 'object' &&
                !Array.isArray(o.data) &&
                (o.data as { type?: unknown }).type === 'FeatureCollection'
                    ? (o.data as { features?: unknown[] }).features
                    : o.data
            const getPosition = (object: unknown): [number, number] | [number, number, number] => {
                if (object == null || typeof object !== 'object') return [0, 0]
                const record = object as {
                    coordinates?: unknown
                    position?: unknown
                    geometry?: { coordinates?: unknown }
                }
                const coords = record.coordinates ?? record.position ?? record.geometry?.coordinates
                if (Array.isArray(coords) && coords.length >= 3)
                    return [Number(coords[0]), Number(coords[1]), Number(coords[2])]
                if (Array.isArray(coords) && coords.length >= 2)
                    return [Number(coords[0]), Number(coords[1])]
                return [0, 0]
            }
            const radiusProp = style.radiusProp as string | undefined
            const staticRadius = style.radius !== undefined ? Number(style.radius) : 6

            return new ScatterplotLayer({
                id,
                data: data as ConstructorParameters<typeof ScatterplotLayer>[0]['data'],
                opacity: o.opacity ?? 1,
                pickable: o.interactive ?? true,
                filled: true,
                stroked: style.weight !== undefined ? Number(style.weight) > 0 : true,
                getPosition,
                getRadius: radiusProp
                    ? (object: unknown) => {
                          const value = getPropValue(object, radiusProp)
                          return value !== undefined ? Number(value) : staticRadius
                      }
                    : staticRadius,
                getFillColor: hexToRgba(
                    style.fillColor as string | undefined,
                    style.fillOpacity !== undefined ? Number(style.fillOpacity) : 0.8,
                    [0, 120, 255, 200]
                ),
                getLineColor: hexToRgba(
                    style.color as string | undefined,
                    style.opacity !== undefined ? Number(style.opacity) : 1,
                    [255, 255, 255, 220]
                ),
                getLineWidth: style.weight !== undefined ? Number(style.weight) : 1,
                radiusUnits: 'pixels',
                lineWidthUnits: 'pixels',
                parameters: FLAT_LAYER_PARAMETERS,
                ...(o.nativeOptions ?? {}),
            } as ConstructorParameters<typeof ScatterplotLayer>[0]) as unknown as Layer
        }

        case 'tile3d': {
            const o = options as PointCloudLayerOptions
            return new Tile3DLayer({
                id,
                data: o.data ?? o.url,
                loader: Tiles3DLoader,
                opacity: o.opacity ?? 1,
                pickable: o.interactive ?? true,
                pointSize: o.pointSize ?? 2,
                ...(o.nativeOptions ?? {}),
            } as ConstructorParameters<typeof Tile3DLayer>[0]) as unknown as Layer
        }

        case 'pointcloud': {
            const o = options as PointCloudLayerOptions
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return new PointCloudLayer({
                id,
                data: o.data ?? o.url,
                pointSize: o.pointSize ?? 2,
                sizeUnits: o.sizeUnits ?? 'pixels',
                opacity: o.opacity ?? 1,
                pickable: o.interactive ?? true,
                loaders: o.loaders,
                ...(o.coordinateOrigin !== undefined ? { coordinateOrigin: o.coordinateOrigin } : {}),
                ...(o.material !== undefined ? { material: o.material } : {}),
                ...(o.nativeOptions ?? {}),
            } as any) as unknown as Layer
        }

        default:
            throw new Error(
                `buildDeckLayer: unsupported layer type "${options.type}"` +
                    (resolvedType !== options.type ? ` (resolved to "${resolvedType}")` : '') +
                    `. Supported types: 'tile', 'vector', 'vectortile', 'scatterplot', 'tile3d', 'pointcloud'.`
            )
    }
}

export { buildDeckCOGLayer } from './DeckCOGLayer'
