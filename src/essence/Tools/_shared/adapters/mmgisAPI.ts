import type { LayerLegend } from '../../../Basics/Layers_/legend/types'

type EventCleanup = () => void

type MMGISAPI = {
    request: (name: string, params?: unknown) => Promise<unknown>
    on: (event: string, handler: (payload?: unknown) => void) => EventCleanup
    emit: (event: string, payload?: unknown) => void
    provide?: (name: string, handler: (...args: unknown[]) => unknown) => EventCleanup
    hasHandler?: (name: string) => boolean
}

/**
 * A plugin's own handle on the bus: what it emits and provides is published
 * under `plugin:<pluginId>:`, so a plugin names its events without repeating
 * its address.
 */
export type ScopedMMGISAPI = {
    emit: (event: string, payload?: unknown) => void
    provide: (name: string, handler: (...args: unknown[]) => unknown) => EventCleanup
}

export type MapScreenshotResult = {
    blob: Blob
    mimeType: 'image/png'
    extension: 'png'
    width: number
    height: number
}

/** The subset of a mission layer config that plugins read off the bus. */
export type LayerConfig = {
    name?: string
    display_name?: string
    description?: string
    /** The layer's kind: 'tile', 'vector', 'header', and so on. */
    type?: string
    /** A header's group starts open when true. */
    expanded?: boolean
    time?: {
        enabled?: boolean
        /**
         * 'global' and 'requery' are re-requested as the time cursor moves;
         * 'local' is fetched once and filtered on the client.
         */
        type?: string
        /**
         * The window core stamped on the layer at the last time step: one
         * whole period for a periodic raster layer, otherwise the Time
         * Control window start to the cursor. Runtime state, not config.
         */
        start?: string | null
        end?: string | null
        /** As authored: a concrete ISO datetime or a policy string ("now",
         *  "now - P1D"). A periodic layer may also carry an `interval`
         *  cadence, already folded into the resolved extent. Ask
         *  mmgisGetTemporalExtents for the dates. */
        dataStartTime?: string
        dataEndTime?: string
        // The times a sparse layer holds data at, when it holds data at a
        // scattered few rather than continuously across its extent. Each
        // entry covers the year, month, day or hour it names.
        dataDates?: string[] | string
        [key: string]: unknown
    }
    [key: string]: unknown
}

export type ViewState = {
    missionName: string | null
    time: string | null
    center: { lat: number; lng: number } | null
    zoom: number | null
}

declare global {
    interface Window {
        mmgisAPI?: MMGISAPI
    }
}

export const mmgisRequest = async <T = unknown>(name: string, params?: unknown): Promise<T | null> => {
    if (window.mmgisAPI?.request) {
        return (await window.mmgisAPI.request(name, params)) as T
    }
    return null
}

export const mmgisOn = (event: string, handler: (payload?: unknown) => void): EventCleanup => {
    if (!window.mmgisAPI?.on) return () => {}
    return window.mmgisAPI.on(event, handler)
}

/**
 * The plugin-scoped handle, or a handle that does nothing when there is no bus
 * — a plugin emitting into a missing core should go quiet, not throw.
 *
 * Read through a local widening rather than declared on MMGISAPI: another tool
 * declares `window.mmgisAPI` too, and TypeScript requires every declaration of
 * one global to agree, so a property added here alone stops the build.
 */
export const mmgisForPlugin = (pluginId: string): ScopedMMGISAPI => {
    const api = window.mmgisAPI as
        | (MMGISAPI & { forPlugin?: (id: string) => ScopedMMGISAPI })
        | undefined
    return (
        api?.forPlugin?.(pluginId) ?? {
            emit: () => {},
            provide: () => () => {},
        }
    )
}

export const mmgisEmit = (event: string, payload?: unknown): void => {
    window.mmgisAPI?.emit?.(event, payload)
}

export const mmgisProvide = (name: string, handler: (...args: unknown[]) => unknown): EventCleanup => {
    if (!window.mmgisAPI?.provide) return () => {}
    return window.mmgisAPI.provide(name, handler)
}

/**
 * Whether this core build registers a handler under `name` — not whether it
 * currently has anything to serve. The panel and plugin providers register at
 * module scope, so their names read true with no layout mounted; a command's
 * own `layout-inactive` refusal is what reports that.
 */
export const mmgisHasHandler = (name: string): boolean => {
    return window.mmgisAPI?.hasHandler?.(name) === true
}

// Typed wrappers for the core capabilities this plugin consumes, so plugins
// reach core only through this shared client — and only via the
// request/provide bus (string-named messages survive a sandbox boundary;
// direct method calls don't). The bus name strings live here and nowhere
// else. Each wrapper resolves null when core is absent or too old to
// register the handler; errors thrown by a registered handler still
// propagate (they are real failures, not version skew).

export const mmgisRequestIfProvided = async <T = unknown>(
    name: string,
    params?: unknown,
): Promise<T | null> => {
    if (!mmgisHasHandler(name)) return null
    return mmgisRequest<T>(name, params)
}

/** The current view as a complete, self-contained share URL. */
export const mmgisWriteCoordinateURL = (): Promise<string | null> => {
    return mmgisRequestIfProvided<string>('map:writeCoordinateURL')
}

/** The current map as a PNG Blob plus image metadata. */
export const mmgisGetMapScreenshot = (): Promise<
    MapScreenshotResult | null
> => {
    return mmgisRequestIfProvided<MapScreenshotResult>('map:getScreenshot')
}

/** View metadata (mission, time, center, zoom); fields null until loaded. */
export const mmgisGetViewState = (): Promise<ViewState | null> => {
    return mmgisRequestIfProvided<ViewState>('map:getViewState')
}

/**
 * Every layer's config, keyed by layer UUID. Core registers this handler in
 * Layers_.fina(), after the mission's layers load and after tools mount, so
 * drive the call with useMMGISHandlerReady rather than requesting at mount.
 */
export const mmgisGetLayerConfigs = (): Promise<Record<
    string,
    LayerConfig
> | null> => {
    return mmgisRequestIfProvided<Record<string, LayerConfig>>(
        'layers:getAllConfigs',
    )
}

/** One layer's config by UUID. Registered as late as mmgisGetLayerConfigs;
 *  null while the handler is absent means "layer unknown yet", not an error. */
export const mmgisGetLayerConfig = (
    layerUUID: string,
): Promise<LayerConfig | null> => {
    return mmgisRequestIfProvided<LayerConfig>('layers:getConfig', layerUUID)
}

/** Per-layer visibility, keyed by layer UUID. Registered as late as
 *  mmgisGetLayerConfigs; the same readiness caveat applies. */
export const mmgisGetVisibleLayers = (): Promise<Record<
    string,
    boolean
> | null> => {
    return mmgisRequestIfProvided<Record<string, boolean>>('layers:getVisible')
}

/** Runtime "shown in layer lists" flags, keyed by layer UUID; absent =
 *  listed, false = hidden (e.g. filtered out by the LayerFilter plugin). */
export const mmgisGetListedLayers = (): Promise<Record<
    string,
    boolean
> | null> => {
    return mmgisRequestIfProvided<Record<string, boolean>>('layers:getListed')
}

/** Draw order as layer UUIDs, top first; headers excluded. */
export const mmgisGetLayerOrder = (): Promise<string[] | null> => {
    return mmgisRequestIfProvided<string[]>('layers:getOrder')
}

/** One node of the configured layer grouping; ids are layer UUIDs. A group
 *  is a header layer, so its title and description are in its config. */
export type LayerTreeNode =
    | { kind: 'group'; id: string; children: LayerTreeNode[] }
    | { kind: 'layer'; id: string }

/** The configured grouping, in config order. Null from a core that has none. */
export const mmgisGetLayerTree = (): Promise<LayerTreeNode[] | null> => {
    return mmgisRequestIfProvided<LayerTreeNode[]>('layers:getTree')
}

/** What switching a group did: its new state and the layers that changed. */
export type GroupToggleResult = { visible: boolean; changed: string[] }

/**
 * Switches a whole group: every layer off when any of them is on,
 * otherwise every layer on.
 * Null for an unknown group or a core without groups.
 */
export const mmgisToggleLayerGroup = (
    groupId: string,
): Promise<GroupToggleResult | null> => {
    return mmgisRequestIfProvided<GroupToggleResult>('layers:toggleGroup', groupId)
}

/** Sets one opacity on every layer in a group; answers the layers set. */
export const mmgisSetLayerGroupOpacity = (
    groupId: string,
    opacity: number,
): Promise<string[] | null> => {
    return mmgisRequestIfProvided<string[]>('layers:setGroupOpacity', { groupId, opacity })
}

/** Replaces the draw order. Must hold the same layers as
 *  mmgisGetLayerOrder, in any order; core refuses anything else with false.
 *  Core keeps each layer group in one block, so an order that splits a group
 *  is applied with that group gathered where its top-most layer was asked to
 *  go. When gathering the groups leaves the order as it already stands, core
 *  changes nothing and answers false. Core broadcasts 'layers:orderChanged'
 *  with the order applied. */
export const mmgisSetLayerOrder = (order: string[]): Promise<boolean | null> => {
    return mmgisRequestIfProvided<boolean>('layers:setOrder', { order })
}

/**
 * What a layer's COG colormap supports: `hasColormap` for whether there is a
 * ramp to draw a legend from, `canChangeColormap` for whether that ramp can be
 * changed (via `layers:updateConfig` + `layers:refresh`). An `image` layer
 * has the first without the second.
 */
export type CogCapabilities = {
    hasColormap: boolean
    canChangeColormap: boolean
}

/**
 * COG capabilities for every layer, keyed by layer UUID.
 *
 * Registered as late as mmgisGetLayerConfigs; the same readiness caveat
 * applies. Null against a core that does not register the handler, in which
 * case callers leave the colormap controls out.
 */
export const mmgisGetCogCapabilities = (): Promise<Record<
    string,
    CogCapabilities
> | null> => {
    return mmgisRequestIfProvided<Record<string, CogCapabilities>>(
        'layers:getCogCapabilities',
    )
}

/**
 * COG capabilities for one layer. Core resolves a display name to its UUID,
 * so callers holding either identifier get the same answer — unlike indexing
 * the bulk map, which is UUID-keyed.
 *
 * Null when the layer is unknown, or against a core without the handler.
 */
export const mmgisGetLayerCogCapabilities = (
    layerUUID: string,
): Promise<CogCapabilities | null> => {
    return mmgisRequestIfProvided<CogCapabilities>(
        'layers:getCogCapabilities',
        layerUUID,
    )
}

/**
 * A layer's legend as core resolves it. Core owns this answer because it is
 * layer truth, not presentation: which ramp the layer paints through, what
 * bounds it is scaled to, what its classes are. Plugins draw it.
 *
 * Re-exported from core rather than restated, so the wire contract is written
 * once and a change to it cannot pass unnoticed on this side.
 */
export type {
    LayerLegend,
    LegendSwatch,
    LegendType,
} from '../../../Basics/Layers_/legend/types'

/**
 * Every layer's legend, keyed by layer UUID.
 *
 * Resolved at the moment of asking, against the colormap and rescale the layer
 * currently paints through — so re-requesting after a change is what refreshes
 * a legend. Registered as late as mmgisGetLayerConfigs; the same readiness
 * caveat applies. Null against a core without the handler.
 */
export const mmgisGetLayerLegends = (): Promise<Record<
    string,
    LayerLegend
> | null> => {
    return mmgisRequestIfProvided<Record<string, LayerLegend>>(
        'layers:getLegend',
    )
}

/** The unit a listed Data Dates entry names; nothing finer than the hour. */
export type CoverageUnit = 'year' | 'month' | 'day' | 'hour'

/**
 * A span of time, epoch milliseconds. An open bound is -Infinity / Infinity.
 * A span from a listed entry also carries that entry's `unit` and its `at`
 * timestamp — the entry as written, any part left out filled with its start
 * — which is where navigation moves the timeline to. An extent's span
 * carries neither.
 */
export type CoverageSpan = {
    start: number
    end: number
    at?: number
    unit?: CoverageUnit
}

/**
 * Whether core is suppressing a layer's requests for lack of data at the
 * current time, and the declared coverage that decided it. Complete on
 * purpose: a consumer renders this without a second lookup.
 */
export type LayerDataCoverage = {
    outOfDataRange: boolean
    /** 'sparse' from listed times, 'continuous' from an extent, null when never gated. */
    kind: 'continuous' | 'sparse' | null
    /**
     * What the gate tests against. Sparse: one span per listed entry, each
     * covering the whole unit it names, ordered by start. Continuous: one
     * span across the extent.
     */
    spans: CoverageSpan[] | null
    /**
     * The window core stamped on the layer and requests with, epoch
     * milliseconds: one whole period, start to its last inclusive second,
     * when `periodic`; otherwise the Time Control window start to the cursor.
     * Null when the layer carries no readable window.
     */
    requestedWindow: { start: number; end: number } | null
    /**
     * Whether core requested one period for the layer rather than the Time
     * Control window. A periodic verdict tests the whole period against the
     * spans; any other tests the window's end, the current time, alone.
     */
    periodic: boolean
}

/** The wire shape of 'layers:dataCoverageChanged'. */
export type LayerDataCoverageChange = LayerDataCoverage & { layerName: string }

/**
 * Data coverage for every layer, keyed by layer UUID.
 *
 * Registered as late as mmgisGetLayerConfigs; the same readiness caveat
 * applies. Null against a core that does not register the handler, in which
 * case callers fall back to treating every layer as unconstrained.
 */
export const mmgisGetDataCoverage = (): Promise<Record<
    string,
    LayerDataCoverage
> | null> => {
    return mmgisRequestIfProvided<Record<string, LayerDataCoverage>>(
        'layers:getDataCoverage',
    )
}

/**
 * Data coverage for one layer. Core resolves a display name to its UUID, so
 * callers holding either identifier get the same answer — unlike indexing
 * the bulk map, which is UUID-keyed.
 *
 * Null when the layer is unknown, or against a core without the handler.
 */
export const mmgisGetLayerDataCoverage = (
    layerUUID: string,
): Promise<LayerDataCoverage | null> => {
    return mmgisRequestIfProvided<LayerDataCoverage>(
        'layers:getDataCoverage',
        layerUUID,
    )
}

/**
 * An ISO-8601 duration as core parses it: each unit's count, zero where the
 * duration leaves it out. Declared here rather than imported, since it is the
 * shape of a bus answer, not core code.
 */
export type Duration = {
    years: number
    months: number
    weeks: number
    days: number
    hours: number
    minutes: number
    seconds: number
}

/**
 * When a layer has data, as ISO datetimes; null where unset or unreadable.
 * `interval` is the layer's `time.interval` as core parsed it, or null when
 * the layer declares none or core cannot read it. `periodAnchor` is the ISO
 * instant the layer's requested periods step from, or null when core
 * requests no period for it.
 */
export type TemporalExtent = {
    start: string | null
    end: string | null
    interval: Duration | null
    periodAnchor: string | null
}

/**
 * Temporal extent for every layer, keyed by layer UUID, resolved by core at
 * the moment of asking. Null against a core without the handler.
 */
export const mmgisGetTemporalExtents = (): Promise<Record<
    string,
    TemporalExtent
> | null> => {
    return mmgisRequestIfProvided<Record<string, TemporalExtent>>(
        'layers:getTemporalExtent',
    )
}

/** Temporal extent for one layer, by UUID or display name. */
export const mmgisGetLayerTemporalExtent = (
    layerUUID: string,
): Promise<TemporalExtent | null> => {
    return mmgisRequestIfProvided<TemporalExtent>(
        'layers:getTemporalExtent',
        layerUUID,
    )
}

/** Follow a layer's coverage state as the time window moves. */
export const mmgisOnDataCoverageChanged = (
    handler: (change: LayerDataCoverageChange) => void,
): EventCleanup =>
    mmgisOn('layers:dataCoverageChanged', (payload) =>
        handler(payload as LayerDataCoverageChange),
    )

/** The wire shape of 'layers:loadingChanged'. */
export type LayerLoadingChange = { layerName: string; loading: boolean }

/**
 * Layers with requests in flight, keyed by layer UUID, true for each; an idle
 * layer is absent. Null against a core that does not register the handler.
 */
export const mmgisGetLayerLoading = (): Promise<Record<
    string,
    boolean
> | null> => {
    return mmgisRequestIfProvided<Record<string, boolean>>('layers:getLoading')
}

/** Follow layers as they start and finish loading. */
export const mmgisOnLayerLoadingChanged = (
    handler: (change: LayerLoadingChange) => void,
): EventCleanup =>
    mmgisOn('layers:loadingChanged', (payload) =>
        handler(payload as LayerLoadingChange),
    )

/**
 * A layer's load health as the map engine reports it. 'error' means requests
 * have failed and nothing has loaded since the layer was last told to fetch
 * something else. The message carries engine detail such as status codes, so
 * it is for logs rather than for display.
 */
export type LayerLoadStatus = {
    status: 'ok' | 'error'
    message: string | null
    summary?: LayerLoadSummary
    /**
     * Whether the tiles the layer has in view hold any data, where the
     * engine can tell: 'empty' is a layer that loaded without fault and has
     * nothing to show here.
     */
    inView?: 'data' | 'empty'
}

/**
 * Counts of a tiled layer's requests since it was last told to fetch
 * something else (another time, a refresh, a reload): those that loaded, then
 * those that came back empty and those that failed, by reason (a status code,
 * 'non-image', 'network' or 'unknown').
 */
export type LayerLoadSummary = {
    loaded: number
    empty: Record<string, number>
    failed: Record<string, number>
}

/**
 * The wire shape of 'layers:loadStatusChanged'. A null status means core has
 * forgotten the layer's health, as it does when a reload starts.
 */
export type LayerLoadStatusChange = {
    layerName: string
    status: LayerLoadStatus['status'] | null
    message: string | null
    summary?: LayerLoadSummary
    inView?: LayerLoadStatus['inView']
}

/**
 * Load health for every layer that has reported any, keyed by layer UUID.
 * Null against a core that does not register the handler.
 */
export const mmgisGetLayerLoadStatus = (): Promise<Record<
    string,
    LayerLoadStatus
> | null> => {
    return mmgisRequestIfProvided<Record<string, LayerLoadStatus>>(
        'layers:getLoadStatus',
    )
}

/**
 * Fetch a switched-on layer's data again, including tiles that failed, with
 * its load health reported afresh. False when nothing was fetched: the layer
 * is off or unknown, or is of a kind that cannot be fetched again. Null
 * against a core that does not register the handler.
 */
export const mmgisReloadLayer = (layerUUID: string): Promise<boolean | null> => {
    return mmgisRequestIfProvided<boolean>('layers:reload', layerUUID)
}

/** Follow each layer's load health as it changes or is forgotten. */
export const mmgisOnLayerLoadStatusChanged = (
    handler: (change: LayerLoadStatusChange) => void,
): EventCleanup =>
    mmgisOn('layers:loadStatusChanged', (payload) =>
        handler(payload as LayerLoadStatusChange),
    )

/** A geographic extent as `[[south, west], [north, east]]`. */
export type LayerBounds = [[number, number], [number, number]]

/**
 * Where a layer sits on the map.
 *
 * Null when the layer has no extent core can work out — a vector layer whose
 * features have not loaded, a raster layer with no configured footprint — and
 * null against a core that does not register the handler, in which case callers
 * leave the controls that depend on an extent inert.
 *
 * Registered as late as mmgisGetLayerConfigs; the same readiness caveat applies.
 */
export const mmgisGetLayerBounds = (
    layerUUID: string,
): Promise<LayerBounds | null> => {
    return mmgisRequestIfProvided<LayerBounds>('layers:getBounds', layerUUID)
}

/**
 * Moves the map so the given extent fills the view. True when core accepted it;
 * false against a core without the handler.
 *
 * `padding` is in screen pixels. `maxZoom` caps how far in the fit may go,
 * which matters for a zero-area extent — a single point otherwise resolves to
 * maximum zoom.
 */
export const mmgisFitBounds = async (
    bounds: LayerBounds,
    options?: { padding?: number; maxZoom?: number },
): Promise<boolean> => {
    const fitted = await mmgisRequestIfProvided<boolean>('map:fitBounds', {
        bounds,
        options,
    })
    return fitted === true
}

/**
 * Where each layer's tiling service lives, keyed by layer UUID, already
 * resolved through the per-layer and mission-wide overrides core applies. An
 * entry is null when no service is reachable for that layer.
 *
 * Registered as late as mmgisGetLayerConfigs; the same readiness caveat
 * applies. Null against a core without the handler, in which case callers
 * have no service to reach.
 */
export const mmgisGetTiTilerUrls = (): Promise<Record<
    string,
    string | null
> | null> => {
    return mmgisRequestIfProvided<Record<string, string | null>>(
        'layers:getTiTilerUrl',
    )
}

/**
 * The ramp names a layer can be offered, forward and `_r`. Null for an
 * unknown layer, or against a core without the handler.
 */
export const mmgisGetLayerColormaps = (layerId: string): Promise<string[] | null> =>
    mmgisRequestIfProvided<string[]>('layers:getColormaps', layerId)

/**
 * One ramp's colours as the layer's sources define them, `_r` for reversed.
 * Null for a ramp none holds, or against a core without the handler.
 */
export const mmgisGetLayerColormapColors = (
    layerId: string,
    colormap: string,
): Promise<string[] | null> =>
    mmgisRequestIfProvided<string[]>('layers:getColormapColors', {
        layerUUID: layerId,
        colormap,
    })

/**
 * Change a layer's ramp (`_r` for reversed), its bounds, or both; core
 * repaints it. False when the layer cannot take the change, or against a core
 * without the handler.
 */
export const mmgisSetLayerColormap = async (
    layerId: string,
    change: { colormap?: string; min?: number; max?: number },
): Promise<boolean> =>
    (await mmgisRequestIfProvided<boolean>('layers:setColormap', {
        layerUUID: layerId,
        ...change,
    })) === true

/**
 * Where the active mission's files are served from, e.g. `Missions/MSL/`.
 * Uploads configured through the Configure page are stored as paths relative
 * to this. Null before a mission loads, or against a core without the handler.
 */
export const mmgisGetMissionPath = (): Promise<string | null> => {
    return mmgisRequestIfProvided<string>('app:getMissionPath')
}

/** Whether the mission has time enabled at all. */
export const mmgisIsTimeEnabled = (): Promise<boolean | null> => {
    return mmgisRequestIfProvided<boolean>('time:isEnabled')
}

export type PanelState = 'collapsed' | 'expanded' | 'iconified' | 'focused'
export type PluginState = 'unloaded' | 'hidden' | 'visible'

/**
 * Every panel and plugin bus name this client speaks, and the only place they
 * are written. `tests/unit/providers/busReconciliation.spec.js` checks each
 * against the handlers core registers.
 */
export const PANEL_PLUGIN_BUS = {
    getPanels: 'panels:getAll',
    setPanelState: 'panels:setState',
    showPanel: 'panels:show',
    hidePanel: 'panels:hide',
    getPlugins: 'plugins:getAll',
    setPluginState: 'plugins:setState',
    showPlugin: 'plugins:show',
    hidePlugin: 'plugins:hide',
} as const

/**
 * Events core broadcasts when the layout moves. Each payload carries the same
 * listing its `getAll` request returns, so a subscriber has nothing to
 * re-request.
 */
export const PANEL_PLUGIN_EVENTS = {
    panelsChanged: 'panels:changed',
    pluginsChanged: 'plugins:changed',
} as const

/** One panel in the layout, as much of it as a plugin needs to target it. */
export type PanelInfo = {
    id: string
    position: string
    state: PanelState
    /** Tool ids the panel holds — how a plugin finds the panel it lives in. */
    toolIds: string[]
}

export type PluginInfo = {
    id: string
    state: PluginState
}

/**
 * Why a command was refused. `PanelManager_/types/layout.ts` carries core's
 * copy of this list and defines each reason.
 *
 * `layout-inactive` covers two causes a caller cannot tell apart: a core with
 * no layout currently mounted, reported by the providers, and a core too old
 * to register the handler, synthesized below by `command`.
 */
export const COMMAND_REFUSAL_REASONS = [
    'bad-request',
    'not-found',
    'state-not-allowed',
    'no-visible-state',
    'layout-inactive',
    'load-failed',
    'transition-failed',
] as const
export type CommandRefusalReason = (typeof COMMAND_REFUSAL_REASONS)[number]

export type CommandResult =
    | { ok: true; state: PanelState | PluginState; changed: boolean }
    | { ok: false; reason: CommandRefusalReason }

const UNREACHABLE: CommandResult = { ok: false, reason: 'layout-inactive' }

/** Against a core too old to register the handler, synthesizes the same
 *  layout-inactive result a current core reports for an inactive layout. */
const command = async (name: string, params: unknown): Promise<CommandResult> => {
    const result = await mmgisRequestIfProvided<CommandResult>(name, params)
    return result ?? UNREACHABLE
}

/**
 * Every panel in the layout, ordered by priority. Empty against a core with no
 * layout or no handler — follow state with the `panels:changed` event rather
 * than polling.
 */
export const mmgisGetPanels = async (): Promise<PanelInfo[]> => {
    return (await mmgisRequestIfProvided<PanelInfo[]>(PANEL_PLUGIN_BUS.getPanels)) ?? []
}

/** Move a panel to a state. Naming the state makes repeats and retries safe. */
export const mmgisSetPanelState = (panelId: string, state: PanelState): Promise<CommandResult> =>
    command(PANEL_PLUGIN_BUS.setPanelState, { panelId, state })

/** Restore a collapsed panel to the state it last held. */
export const mmgisShowPanel = (panelId: string): Promise<CommandResult> =>
    command(PANEL_PLUGIN_BUS.showPanel, { panelId })

/** Collapse a panel without destroying its contents. */
export const mmgisHidePanel = (panelId: string): Promise<CommandResult> =>
    command(PANEL_PLUGIN_BUS.hidePanel, { panelId })

/** Every plugin known to the layout and its lifecycle state. */
export const mmgisGetPlugins = async (): Promise<PluginInfo[]> => {
    return (await mmgisRequestIfProvided<PluginInfo[]>(PANEL_PLUGIN_BUS.getPlugins)) ?? []
}

/** Move a plugin to a lifecycle state, loading it first if that is required. */
export const mmgisSetPluginState = (pluginId: string, state: PluginState): Promise<CommandResult> =>
    command(PANEL_PLUGIN_BUS.setPluginState, { pluginId, state })

/** Reveal a plugin, loading it first if it is unloaded. */
export const mmgisShowPlugin = (pluginId: string): Promise<CommandResult> =>
    command(PANEL_PLUGIN_BUS.showPlugin, { pluginId })

/** Hide a plugin without destroying its instance or state. */
export const mmgisHidePlugin = (pluginId: string): Promise<CommandResult> =>
    command(PANEL_PLUGIN_BUS.hidePlugin, { pluginId })

/** Subscribe to layout changes; the payload carries the full panel listing. */
export const mmgisOnPanelsChanged = (
    handler: (panels: PanelInfo[]) => void,
): EventCleanup =>
    mmgisOn(PANEL_PLUGIN_EVENTS.panelsChanged, (payload) =>
        handler(((payload as { panels?: PanelInfo[] })?.panels) ?? []),
    )

/** Subscribe to plugin lifecycle changes; the payload carries every plugin. */
export const mmgisOnPluginsChanged = (
    handler: (plugins: PluginInfo[]) => void,
): EventCleanup =>
    mmgisOn(PANEL_PLUGIN_EVENTS.pluginsChanged, (payload) =>
        handler(((payload as { plugins?: PluginInfo[] })?.plugins) ?? []),
    )

/**
 * The time window's opening instant as an ISO string. Null both when core has
 * no such handler and when the mission's timeline is enabled but not yet
 * seeded, so callers that need to tell those apart ask mmgisIsTimeEnabled.
 *
 * TimeControl registers this during mission load, after tools can mount; drive
 * the first call with useMMGISHandlerReady rather than requesting at mount.
 */
export const mmgisGetTimeStart = (): Promise<string | null> => {
    return mmgisRequestIfProvided<string>('time:getStart')
}

/**
 * Which mode the Time UI bar is in: 'range', or 'point', where core pins the
 * window start to the epoch, so the window has no meaningful start. Null when
 * time is disabled or not yet seeded, when the bar is not mounted (mobile and
 * the modern layout drive time without it), and against a core that predates
 * the handler.
 */
export const mmgisGetTimeMode = (): Promise<'range' | 'point' | null> => {
    return mmgisRequestIfProvided<'range' | 'point'>('time:getMode')
}

/** The time window's closing instant; same null cases as mmgisGetTimeStart. */
export const mmgisGetTimeEnd = (): Promise<string | null> => {
    return mmgisRequestIfProvided<string>('time:getEnd')
}

/** Where the timeline currently sits; same null cases as mmgisGetTimeStart. */
export const mmgisGetTimeCurrent = (): Promise<string | null> => {
    return mmgisRequestIfProvided<string>('time:getCurrent')
}

/**
 * The current time already rendered through the mission's configured time
 * format (`L_.configData.time.format`), so a header displaying it prints the
 * mission's way rather than a raw ISO string. Null when time is disabled, not
 * yet seeded, or against a core that predates the handler — callers fall back
 * to their own raw time string in that case.
 */
export const mmgisGetTimeCurrentFormatted = (): Promise<string | null> => {
    return mmgisRequestIfProvided<string>('time:getCurrentFormatted')
}

/**
 * A caller-supplied time rendered through that same mission format, for
 * displaying a time the caller holds itself rather than the cursor's. Null
 * for a missing or unparseable time, and against a core that predates the
 * handler — callers show no time at all rather than one formatted their own
 * way, which would disagree with the mission's.
 */
export const mmgisFormatTime = (
    time: string | number | null | undefined,
): Promise<string | null> => {
    return mmgisRequestIfProvided<string>('time:formatTime', time)
}

/**
 * The name of the zone mmgisFormatTime and mmgisGetTimeCurrentFormatted write
 * in (e.g. 'UTC'), for labelling a time they formatted. Null against a core
 * that predates the handler.
 */
export const mmgisGetTimeZone = (): Promise<string | null> => {
    return mmgisRequestIfProvided<string>('time:getTimeZone')
}

/**
 * Copies text to the clipboard via core's app:copyText handler; true on
 * success. Against cores that predate the handler — including ones whose
 * direct copyText method carried a legacy execCommand path this plugin no
 * longer calls — falls back to the modern browser API only, so copy
 * silently degrades to false on old-core insecure origins.
 */
export const mmgisCopyText = async (text: string): Promise<boolean> => {
    const copied = await mmgisRequestIfProvided<boolean>('app:copyText', text)
    if (copied !== null) return copied === true
    if (!navigator.clipboard?.writeText) return false
    try {
        await navigator.clipboard.writeText(text)
        return true
    } catch {
        return false
    }
}
