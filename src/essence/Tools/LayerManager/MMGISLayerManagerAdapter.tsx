import React from 'react'
import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { LayerManagerPanel } from './lib'
import type { GroupInfo, Layer, LayerListNode } from './lib/types'
import { buildLayerList, type LayerStates, type Placement } from './lib/utils/layerTree'
import { useMMGISEvent } from '../_shared/adapters/useMMGISEvent'
import { useMMGISToolVars } from '../_shared/adapters/useMMGISToolVars'
import { useMMGISHandlerReady } from '../_shared/adapters/useMMGISHandlerReady'
import { getVisibleLayersWithLegends } from './adapters/getVisibleLayersWithLegends'
import { renderDescription } from './adapters/renderDescription'
import {
    toggleVisibility,
    setOpacity,
    setColormap,
    setRescale,
    zoomToLayer,
    compareLayer,
    showAddLayer,
    dropLayer,
    toggleGroupVisibility,
    setGroupOpacity,
    getFilteredOutLayers,
    hideFilteredOutLayers,
    selectRun,
} from './adapters/handlers'
import {
    mmgisGetLayerBounds,
    mmgisGetTimeCurrent,
    mmgisRequest,
    mmgisRequestIfProvided,
    mmgisOnDataCoverageChanged,
    mmgisGetLayerLoading,
    mmgisOnLayerLoadingChanged,
    mmgisGetLayerTree,
    mmgisGetLayerConfigs,
    type LayerDataCoverageChange,
    type LayerLoadingChange,
    type LayerTreeNode,
    mmgisGetLayerColormaps,
    mmgisGetLayerColormapColors,
    type LayerConfig,
} from '../_shared/adapters/mmgisAPI'
import { getGroupInfo } from '../_shared/adapters/groupInfo'
import { setColormapSource } from './lib/utils/colormapSource'

// The ramp picker offers and previews the ramps core paints layers with.
setColormapSource({
    list: mmgisGetLayerColormaps,
    colors: mmgisGetLayerColormapColors,
})

type ToolVars = { showOnlyVisible?: boolean; width?: number }

type RunsAnswer = Record<
    string,
    { runs: string[]; selected: string | null; step: string; lead: number | null }
>

// Rows core reports model runs for carry them for the card. Core owns the
// list, the pin and the lead; this only asks.
const withRuns = (rows: Layer[], answer: RunsAnswer | null): Layer[] =>
    rows.map((row) => {
        const found = answer?.[row.id]
        if (!found) return row
        return {
            ...row,
            forecast: {
                runs: found.runs.map((datetime) => ({ datetime })),
                selectedRun: found.selected,
                step: found.step,
                lead: found.lead,
            },
        }
    })

// Panel controls are event callbacks and cannot await the requests they fire,
// so a rejected one would surface only as an unhandled rejection. Log it
// against the action that produced it instead.
const report = (action: string, result: Promise<void>): void => {
    result.catch((err) => {
        console.error(`LayerManager: ${action} failed`, err)
    })
}

/**
 * The rows with the given layers' no-data flags swapped in, keyed by layer
 * UUID, which both row ids and core's announcements use. The same array when
 * no row is named, so an announcement for another layer re-renders nothing.
 */
const withOutOfRange = (rows: Layer[], flags: Map<string, boolean>): Layer[] => {
    if (!rows.some((row) => flags.has(row.id))) return rows
    return rows.map((row) =>
        flags.has(row.id) ? { ...row, outOfDataRange: flags.get(row.id) } : row,
    )
}

const hasGroups = (tree: LayerTreeNode[] | null): boolean =>
    tree?.some((node) => node.kind === 'group') === true

type Grouping = {
    tree: LayerTreeNode[] | null
    groups: Record<string, GroupInfo>
    states?: LayerStates
}

/**
 * The grouping core reports, with each group's header details read from its
 * header layer's config and, when there are groups, every layer's visibility
 * and opacity, which a group's controls read across all of its layers. A core
 * too old to answer, or a failed read, leaves the list flat.
 */
const readGrouping = async (
    configs: Record<string, LayerConfig> | null,
): Promise<Grouping | null> => {
    try {
        const tree = await mmgisGetLayerTree()
        let states: LayerStates | undefined
        if (hasGroups(tree)) {
            const [visible, opacities] = await Promise.all([
                mmgisRequest<Record<string, boolean>>('layers:getVisible'),
                mmgisRequest<Record<string, number>>('layers:getAllOpacities'),
            ])
            states = { visible, opacities }
        }
        return { tree, groups: getGroupInfo(configs), states }
    } catch (err) {
        console.warn('LayerManager: layer groups unavailable', err)
        return null
    }
}

export function MMGISLayerManagerAdapter() {
    const [layers, setLayers] = useState<Layer[]>([])
    const [grouping, setGrouping] = useState<Grouping | null>(null)
    const [filteredOut, setFilteredOut] = useState<string[]>([])
    const [loading, setLoading] = useState(true)
    const toolVars = useMMGISToolVars<ToolVars>('layermanager')

    // Coverage changes announced while a refresh is reading, one collection
    // per refresh in flight. A refresh reads every layer's coverage before its
    // rows land, and a change announced in between would otherwise be
    // overwritten by that older read until the layer next changes.
    const inFlight = useRef(new Set<Map<string, boolean>>())

    // Core answers the lead for the clock as it stands when asked, so an
    // older answer must never land over a newer one. One request covers
    // every layer, so a failure is logged and the last answer kept: the
    // layers still list, without run info, rather than the panel emptying.
    const latestRuns = useRef<RunsAnswer | null>(null)
    const runsAsked = useRef(0)
    const runsHeld = useRef(0)
    const readRuns = useCallback(async () => {
        const seq = ++runsAsked.current
        try {
            const runs = await mmgisRequestIfProvided<RunsAnswer>('layers:getRuns')
            if (seq > runsHeld.current) {
                runsHeld.current = seq
                latestRuns.current = runs
            }
        } catch (err) {
            console.warn('LayerManager: runs unavailable', err)
        }
        return latestRuns.current
    }, [])

    // Ticks on every refresh, so a call can tell whether it is still the most
    // recent one once its await returns. Without this, an older refresh (a
    // slow custom colormap fetch, say) that resolves after a newer one has
    // already landed would overwrite the newer rows with stale ones.
    const refreshSeq = useRef(0)

    const refresh = useCallback(async () => {
        const seq = ++refreshSeq.current
        const announced = new Map<string, boolean>()
        inFlight.current.add(announced)
        try {
            // Read once and handed to every reader below: the rows, the
            // filtered-out names and the group headers all come from it.
            const configs = await mmgisGetLayerConfigs()
            const [data, leftOut, , structure] = await Promise.all([
                getVisibleLayersWithLegends({
                    showOnlyVisible: toolVars.showOnlyVisible === true,
                    layerConfigs: configs,
                }),
                getFilteredOutLayers(configs),
                readRuns(),
                readGrouping(configs),
            ])
            // A newer refresh already landed while this one was reading —
            // its answer is stale, so drop it.
            if (seq !== refreshSeq.current) return
            // Read again once the rows are in: the runs answered at the
            // start may have been overtaken while the layers loaded.
            setLayers(
                withOutOfRange(withRuns(data, latestRuns.current), announced),
            )
            setFilteredOut(leftOut.map((layer) => layer.title))
            setGrouping(structure)
        } catch (err) {
            console.error('LayerManager: refresh failed', err)
            if (seq === refreshSeq.current) {
                setLayers([])
                setFilteredOut([])
            }
        } finally {
            inFlight.current.delete(announced)
            if (seq === refreshSeq.current) setLoading(false)
        }
    }, [toolVars.showOnlyVisible, readRuns])

    // A refusal resolves false and core announces nothing; a throw can land
    // after core has already pinned. Either way the rows re-read core's
    // truth, and the legend hears false so its dropdown snaps back.
    const onRunChange = useCallback(
        async (layerId: string, run: string): Promise<boolean> => {
            let pinned = false
            try {
                pinned = await selectRun(layerId, run)
                if (!pinned) console.warn(`LayerManager: core refused run ${run} for ${layerId}`)
            } catch (err) {
                console.error('LayerManager: selectRun failed', err)
            }
            if (!pinned) void refresh()
            return pinned
        },
        [refresh],
    )

    // The lead readout follows the scrubber. Core answers the lead for the
    // current time, so a time change re-reads the runs and patches the rows
    // rather than rebuilding every legend.
    const refreshLeads = useCallback(() => {
        readRuns().then(
            (runs) => {
                if (runs) setLayers((rows) => withRuns(rows, runs))
            },
            () => {},
        )
    }, [readRuns])

    // Core announces a layer's record whenever its verdict or coverage
    // changes, so this keeps each row's warning current between refreshes.
    const applyCoverageChange = useCallback(
        ({ layerName, outOfDataRange }: LayerDataCoverageChange) => {
            if (!layerName) return
            for (const announced of inFlight.current) {
                announced.set(layerName, outOfDataRange)
            }
            setLayers((rows) =>
                withOutOfRange(rows, new Map([[layerName, outOfDataRange]])),
            )
        },
        [],
    )
    useEffect(
        () => mmgisOnDataCoverageChanged(applyCoverageChange),
        [applyCoverageChange],
    )

    // Layers core reports as having requests in flight, by layer UUID. Held
    // apart from the rows so a refresh, which rebuilds the rows from an
    // earlier read, cannot overwrite a change announced while it ran.
    const [loadingIds, setLoadingIds] = useState<ReadonlySet<string>>(
        () => new Set(),
    )
    // Ids an announcement has already spoken for; the seed defers to them.
    const announcedLoading = useRef(new Set<string>())
    const applyLoadingChange = useCallback(
        ({ layerName, loading: isLoading }: LayerLoadingChange) => {
            if (!layerName) return
            announcedLoading.current.add(layerName)
            setLoadingIds((ids) => {
                if (ids.has(layerName) === isLoading) return ids
                const next = new Set(ids)
                if (isLoading) next.add(layerName)
                else next.delete(layerName)
                return next
            })
        },
        [],
    )
    useEffect(
        () => mmgisOnLayerLoadingChanged(applyLoadingChange),
        [applyLoadingChange],
    )
    // A layer already loading when the panel mounts announces nothing more
    // until it finishes, so read where things stand once core can answer.
    const seedLoading = useCallback(() => {
        mmgisGetLayerLoading().then(
            (answer) => {
                const ids = Object.keys(answer ?? {}).filter(
                    (id) => !announcedLoading.current.has(id),
                )
                if (ids.length > 0)
                    setLoadingIds((held) => new Set([...held, ...ids]))
            },
            () => {},
        )
    }, [])
    useMMGISHandlerReady('layers:getLoading', seedLoading)

    // Whether the layer has somewhere to zoom to. Core answers null both for a
    // layer with no extent and for a core too old to know the question, and
    // either way the action leads nowhere.
    const canZoomToLayer = useCallback(async (layerId: string) => {
        return (await mmgisGetLayerBounds(layerId)) !== null
    }, [])

    // A group action announces each of its layers in one go; those
    // announcements share a single refresh.
    const refreshQueued = useRef(false)
    const refreshOnce = useCallback(() => {
        if (refreshQueued.current) return
        refreshQueued.current = true
        queueMicrotask(() => {
            refreshQueued.current = false
            void refresh()
        })
    }, [refresh])

    useMMGISEvent('layer:visibilityChange', refreshOnce)
    useMMGISEvent('layer:refreshStatusChange', refresh)
    useMMGISEvent('layer:opacityChange', refreshOnce)
    useMMGISEvent('layer:listedChange', refresh)
    useMMGISEvent('layers:configChanged', refresh)
    useMMGISEvent('layer:runChange', refresh)
    useMMGISEvent('time:changed', refreshLeads)
    useMMGISEvent('layers:listChanged', refresh)
    useMMGISEvent('layers:orderChanged', refresh)

    const onMove = useCallback(
        (id: string, overId: string, placement: Placement) => {
            report('dropLayer', dropLayer(id, overId, placement, refresh))
        },
        [refresh],
    )

    const nodes = useMemo<LayerListNode[]>(
        () =>
            buildLayerList(
                layers.map((row) =>
                    loadingIds.has(row.id) ? { ...row, loading: true } : row,
                ),
                grouping?.tree,
                grouping?.groups,
                grouping?.states,
            ),
        [layers, loadingIds, grouping],
    )

    // 'layers:getAll' is registered by Layers_.fina() during mission load.
    // Wait for it before doing the initial refresh, otherwise the adapter
    // mounts to an empty list and never recovers (no event fires when the
    // mission's layers first become available).
    useMMGISHandlerReady('layers:getAll', refresh)

    // The timeline's current time, named by the no-data warning.
    const [selectedTime, setSelectedTime] = useState<string | null>(null)
    const readSelectedTime = useCallback(() => {
        mmgisGetTimeCurrent().then(setSelectedTime, () => {})
    }, [])
    useMMGISHandlerReady('time:getCurrent', readSelectedTime)
    const followSelectedTime = useCallback((payload?: unknown) => {
        const { currentTime } = (payload ?? {}) as { currentTime?: string }
        if (currentTime) setSelectedTime(currentTime)
    }, [])
    useMMGISEvent('time:changed', followSelectedTime)

    return (
        <LayerManagerPanel
            layers={layers}
            nodes={nodes}
            onMove={onMove}
            onGroupVisibilityChange={(id) => { report('toggleGroupVisibility', toggleGroupVisibility(id, refresh)) }}
            onGroupOpacityChange={(id, op) => { report('setGroupOpacity', setGroupOpacity(id, op)) }}
            loading={loading}
            renderDescription={renderDescription}
            onVisibilityChange={(id) => { report('toggleVisibility', toggleVisibility(id)) }}
            onOpacityChange={(id, op) => { report('setOpacity', setOpacity(id, op)) }}
            onColormapChange={(id, cm) => { report('setColormap', setColormap(id, cm, refresh)) }}
            onRescaleChange={(id, mn, mx) => { report('setRescale', setRescale(id, mn, mx, refresh)) }}
            onZoomToLayer={(id) => { report('zoomToLayer', zoomToLayer(id)) }}
            canZoomToLayer={canZoomToLayer}
            selectedTime={selectedTime}
            onCompareLayer={compareLayer}
            onAddLayer={showAddLayer}
            onHideFilteredLayers={() => { report('hideFilteredOutLayers', hideFilteredOutLayers()) }}
            filteredOutLayers={filteredOut}
            onRunChange={onRunChange}
        />
    )
}
