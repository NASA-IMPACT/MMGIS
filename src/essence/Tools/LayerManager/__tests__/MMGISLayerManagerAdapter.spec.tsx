import React, { act } from 'react'
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { MMGISLayerManagerAdapter } from '../MMGISLayerManagerAdapter'
import { mount, type Mounted } from '../../_shared/__tests__/reactHarness'

/**
 * The adapter against a fake bus: request handlers plus a real subscriber
 * list. Layer UUIDs differ from display names, since coverage is UUID-keyed.
 */

const SPARSE = 'Sparse_0123456789abcdef'
const CONTINUOUS = 'Continuous_fedcba9876543210'
const EVENT = 'layers:dataCoverageChanged'

let outOfRange: Record<string, boolean>
let listed: Record<string, boolean>
let configs: Record<string, Record<string, unknown>>
let configWrites: unknown[]
let visible: Record<string, boolean>
let runsAnswer: Record<string, { runs: string[]; selected: string | null; step: string; lead: number | null }>
let runRequests: unknown[]
let configReads: number
let listeners: Map<string, Set<(payload?: unknown) => void>>
let gate: Promise<void> | null
let loadingAnswer: Record<string, boolean>
let loadingGate: Promise<void> | null
let loadStatusAnswer: Record<string, { status: string; message: string | null }>
let loadStatusGate: Promise<void> | null
let reloads: unknown[]
let reloadAnswer: boolean
let mounted: Mounted | null
let sparseTitle: string
let setRunAnswer: unknown
let runsFailure: Error | null
let tree: unknown
let groupToggle: unknown

beforeEach(() => {
    outOfRange = {}
    listed = {}
    configs = {
        [SPARSE]: { display_name: 'Sparse' },
        [CONTINUOUS]: { display_name: 'Continuous' },
    }
    configWrites = []
    visible = { [SPARSE]: true, [CONTINUOUS]: true }
    runsAnswer = {}
    runRequests = []
    setRunAnswer = true
    runsFailure = null
    tree = null
    groupToggle = null
    configReads = 0
    listeners = new Map()
    gate = null
    loadingAnswer = {}
    loadingGate = null
    loadStatusAnswer = {}
    loadStatusGate = null
    reloads = []
    reloadAnswer = true
    mounted = null
    sparseTitle = 'Sparse'
    const handlers: Record<string, () => unknown> = {
        'layers:getAll': () => ({}),
        'tool:getVars': () => ({}),
        'layers:getAllConfigs': () => {
            configReads++
            // Reads sparseTitle synchronously at call time (not after any await),
            // so a test can tell two overlapping refreshes' rows apart.
            return { ...configs, [SPARSE]: { ...configs[SPARSE], display_name: sparseTitle } }
        },
        'layers:updateConfig': () => true,
        'layers:refresh': () => true,
        'layers:getRuns': () => {
            if (runsFailure) throw runsFailure
            return runsAnswer
        },
        'layers:setRun': () => {
            if (setRunAnswer instanceof Error) throw setRunAnswer
            return setRunAnswer
        },
        // Read after coverage, so a held gate stands for a refresh that has
        // already read coverage but not yet landed.
        'layers:getVisible': async () => {
            if (gate) await gate
            return visible
        },
        'layers:getAllOpacities': () => ({}),
        'layers:getListed': () => listed,
        // Answers with the layers loading when asked, as core does; a held
        // gate only delays the answer reaching the adapter.
        'layers:getLoading': async () => {
            const answer = { ...loadingAnswer }
            if (loadingGate) await loadingGate
            return answer
        },
        // Answers with the load health held when asked, as core does; a held
        // gate only delays the answer reaching the adapter.
        'layers:getLoadStatus': async () => {
            const answer = { ...loadStatusAnswer }
            if (loadStatusGate) await loadStatusGate
            return answer
        },
        'layers:reload': () => reloadAnswer,
        'layers:getTree': () => tree,
        'layers:toggleGroup': () => groupToggle,
        'layers:getDataCoverage': () =>
            Object.fromEntries(
                Object.entries(outOfRange).map(([id, flag]) => [
                    id,
                    { outOfDataRange: flag },
                ]),
            ),
    }
    ;(window as any).mmgisAPI = {
        request: async (name: string, params?: unknown) => {
            if (!handlers[name]) throw new Error(`No handler for ${name}`)
            if (name === 'layers:updateConfig') configWrites.push(params)
            if (name === 'layers:setRun') runRequests.push(params)
            if (name === 'layers:reload') reloads.push(params)
            return handlers[name]()
        },
        hasHandler: (name: string) => name in handlers,
        on: (event: string, handler: (payload?: unknown) => void) => {
            if (!listeners.has(event)) listeners.set(event, new Set())
            listeners.get(event)!.add(handler)
            return () => listeners.get(event)?.delete(handler)
        },
        emit: (event: string, payload?: unknown) => {
            for (const handler of [...(listeners.get(event) ?? [])]) handler(payload)
        },
    }
})

afterEach(async () => {
    await mounted?.unmount()
    delete (window as any).mmgisAPI
})

const settle = () =>
    act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
    })

// Long enough for a row to say that its layer is loading.
const reveal = () =>
    act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 320))
    })

const emit = (event: string, payload?: unknown) =>
    act(async () => {
        ;(window as any).mmgisAPI.emit(event, payload)
    })

const announce = (layerName: string, flag: boolean) => {
    outOfRange[layerName] = flag
    return emit(EVENT, { layerName, outOfDataRange: flag })
}

const flagged = () =>
    Array.from(
        mounted!.container.querySelectorAll('.blocks-layer-legend__status-btn--no-data'),
    ).map((el) => el.closest('[data-legend-id]')!.getAttribute('data-legend-id'))

const mountAdapter = async () => {
    mounted = await mount(<MMGISLayerManagerAdapter />)
    await settle()
}

const titlesIn = () =>
    Array.from(
        mounted!.container.querySelectorAll('.blocks-layer-legend__title'),
    ).map((el) => el.textContent)

describe('MMGISLayerManagerAdapter data coverage', () => {
    test('flags layers on first render and follows announced changes', async () => {
        outOfRange = { [SPARSE]: true, [CONTINUOUS]: false }
        await mountAdapter()
        expect(flagged()).toEqual([SPARSE])

        await announce(CONTINUOUS, true)
        await announce(SPARSE, false)
        expect(flagged()).toEqual([CONTINUOUS])
    })

    test('keeps a change announced while a refresh was reading', async () => {
        outOfRange = { [SPARSE]: false }
        await mountAdapter()

        let release!: () => void
        gate = new Promise((resolve) => (release = resolve))
        await emit('layers:listChanged')
        await announce(SPARSE, true)

        gate = null
        release()
        await settle()
        expect(flagged()).toEqual([SPARSE])
    })

    test('drops its subscription on unmount', async () => {
        await mountAdapter()
        expect(listeners.get(EVENT)?.size).toBe(1)

        await mounted!.unmount()
        mounted = null
        expect(listeners.get(EVENT)?.size ?? 0).toBe(0)
    })
})

const LOADING = 'layers:loadingChanged'

describe('MMGISLayerManagerAdapter layer loading', () => {
    const spinning = () =>
        Array.from(
            mounted!.container.querySelectorAll('.blocks-layer-legend__status-btn--loading'),
        ).map((el) => el.closest('[data-legend-id]')!.getAttribute('data-legend-id'))
    const announceLoading = (layerName: string, loading: boolean) =>
        emit(LOADING, { layerName, loading })

    test('marks the layer core announces as loading, and clears it when idle', async () => {
        await mountAdapter()
        expect(spinning()).toEqual([])

        await announceLoading(SPARSE, true)
        await reveal()
        expect(spinning()).toEqual([SPARSE])

        await announceLoading(SPARSE, false)
        expect(spinning()).toEqual([])
    })

    test('marks the layers already loading when it mounts', async () => {
        loadingAnswer = { [CONTINUOUS]: true }
        await mountAdapter()
        await reveal()
        expect(spinning()).toEqual([CONTINUOUS])

        await announceLoading(CONTINUOUS, false)
        expect(spinning()).toEqual([])
    })

    test('an announcement outranks the answer read at mount before it', async () => {
        loadingAnswer = { [SPARSE]: true, [CONTINUOUS]: true }
        let release!: () => void
        loadingGate = new Promise((resolve) => (release = resolve))
        await mountAdapter()
        await announceLoading(SPARSE, false)

        release()
        await settle()
        await reveal()
        expect(spinning()).toEqual([CONTINUOUS])
    })

    test('keeps a change announced while a refresh was reading', async () => {
        await mountAdapter()

        let release!: () => void
        gate = new Promise((resolve) => (release = resolve))
        await emit('layers:listChanged')
        await announceLoading(SPARSE, true)
        await announceLoading(CONTINUOUS, true)
        await announceLoading(CONTINUOUS, false)

        gate = null
        release()
        await settle()
        await reveal()
        expect(spinning()).toEqual([SPARSE])
    })

    test('a switched-off layer shows nothing until it is switched on', async () => {
        visible = { [SPARSE]: false, [CONTINUOUS]: true }
        await mountAdapter()
        await announceLoading(SPARSE, true)
        expect(titlesIn()).toEqual(['Sparse', 'Continuous'])
        expect(spinning()).toEqual([])

        visible = { [SPARSE]: true, [CONTINUOUS]: true }
        await emit('layer:visibilityChange', { layerName: SPARSE, visible: true })
        await settle()
        await reveal()
        expect(spinning()).toEqual([SPARSE])
    })

    test('drops its subscription on unmount', async () => {
        await mountAdapter()
        expect(listeners.get(LOADING)?.size).toBe(1)

        await mounted!.unmount()
        mounted = null
        expect(listeners.get(LOADING)?.size ?? 0).toBe(0)
    })
})

const LOAD_STATUS = 'layers:loadStatusChanged'
const ENGINE_DETAIL = 'Tile request failed: https://tiles.test/1/2/3 turned away (503)'

describe('MMGISLayerManagerAdapter layer load status', () => {
    const showing = (status: string) =>
        Array.from(
            mounted!.container.querySelectorAll(
                `.blocks-layer-legend__status-btn--${status}`,
            ),
        ).map((el) => el.closest('[data-legend-id]')!.getAttribute('data-legend-id'))
    const failed = () => showing('error')
    const loaded = () => showing('ok')
    const announceStatus = (layerName: string, status: 'ok' | 'error') =>
        emit(LOAD_STATUS, {
            layerName,
            status,
            message: status === 'error' ? ENGINE_DETAIL : null,
        })
    const openStatus = async (id: string) => {
        const button = mounted!.container.querySelector<HTMLButtonElement>(
            `[data-legend-id="${id}"] .blocks-layer-legend__status-btn`,
        )!
        await act(async () => button.click())
        return document.body.querySelector<HTMLElement>(
            '.blocks-layer-legend__status-popover',
        )!
    }

    test('marks the layer core announces as failed, then as loaded once it loads', async () => {
        await mountAdapter()
        expect(failed()).toEqual([])
        expect(loaded()).toEqual([])

        await announceStatus(SPARSE, 'error')
        expect(failed()).toEqual([SPARSE])

        await announceStatus(SPARSE, 'ok')
        expect(failed()).toEqual([])
        expect(loaded()).toEqual([SPARSE])
    })

    test('marks the layers that had already settled when it mounts', async () => {
        loadStatusAnswer = {
            [SPARSE]: { status: 'ok', message: null },
            [CONTINUOUS]: { status: 'error', message: ENGINE_DETAIL },
        }
        await mountAdapter()
        expect(loaded()).toEqual([SPARSE])
        expect(failed()).toEqual([CONTINUOUS])
    })

    test('an announcement outranks the answer read at mount before it', async () => {
        loadStatusAnswer = {
            [SPARSE]: { status: 'error', message: ENGINE_DETAIL },
            [CONTINUOUS]: { status: 'error', message: ENGINE_DETAIL },
        }
        let release!: () => void
        loadStatusGate = new Promise((resolve) => (release = resolve))
        await mountAdapter()
        await announceStatus(SPARSE, 'ok')

        release()
        await settle()
        expect(failed()).toEqual([CONTINUOUS])
        expect(loaded()).toEqual([SPARSE])
    })

    test('keeps a change announced while a refresh was reading', async () => {
        await mountAdapter()

        let release!: () => void
        gate = new Promise((resolve) => (release = resolve))
        await emit('layers:listChanged')
        await announceStatus(SPARSE, 'error')

        gate = null
        release()
        await settle()
        expect(failed()).toEqual([SPARSE])
    })

    test('never shows the detail core reports', async () => {
        await mountAdapter()
        await announceStatus(SPARSE, 'error')
        const popover = await openStatus(SPARSE)

        expect(popover.textContent).toContain("couldn't be loaded")
        expect(document.body.innerHTML).not.toContain('tiles.test')
        expect(document.body.innerHTML).not.toContain('503')
    })

    test('missing data outranks a failure, which outranks loaded', async () => {
        outOfRange = { [SPARSE]: true }
        await mountAdapter()
        await announceStatus(SPARSE, 'error')
        expect(flagged()).toEqual([SPARSE])
        expect(failed()).toEqual([])

        await announce(SPARSE, false)
        expect(failed()).toEqual([SPARSE])
        expect(flagged()).toEqual([])

        await announceStatus(SPARSE, 'ok')
        expect(loaded()).toEqual([SPARSE])
    })

    test('shows the spinner while a failed layer is still loading', async () => {
        await mountAdapter()
        await emit('layers:loadingChanged', { layerName: SPARSE, loading: true })
        await announceStatus(SPARSE, 'error')
        expect(failed()).toEqual([])
        await reveal()
        expect(showing('loading')).toEqual([SPARSE])

        await emit('layers:loadingChanged', { layerName: SPARSE, loading: false })
        expect(failed()).toEqual([SPARSE])
    })

    test('a switched-off layer shows nothing until it is switched on', async () => {
        visible = { [SPARSE]: false, [CONTINUOUS]: true }
        await mountAdapter()
        await announceStatus(SPARSE, 'error')
        expect(titlesIn()).toEqual(['Sparse', 'Continuous'])
        expect(failed()).toEqual([])

        visible = { [SPARSE]: true, [CONTINUOUS]: true }
        await emit('layer:visibilityChange', { layerName: SPARSE, visible: true })
        await settle()
        expect(failed()).toEqual([SPARSE])
    })

    test('asks core to reload the layer, and follows what it then reports', async () => {
        await mountAdapter()
        await announceStatus(SPARSE, 'error')
        const popover = await openStatus(SPARSE)
        const reload = popover.querySelector<HTMLButtonElement>(
            '.blocks-layer-legend__status-reload',
        )!
        await act(async () => reload.click())
        expect(reloads).toEqual([SPARSE])

        await emit('layers:loadingChanged', { layerName: SPARSE, loading: true })
        await reveal()
        expect(showing('loading')).toEqual([SPARSE])
        await announceStatus(SPARSE, 'ok')
        await emit('layers:loadingChanged', { layerName: SPARSE, loading: false })
        expect(loaded()).toEqual([SPARSE])
    })

    test('clears the mark when core forgets the layer\'s health', async () => {
        loadStatusAnswer = { [CONTINUOUS]: { status: 'ok', message: null } }
        await mountAdapter()
        await announceStatus(SPARSE, 'error')

        await emit(LOAD_STATUS, { layerName: SPARSE, status: null, message: null })
        await emit(LOAD_STATUS, { layerName: CONTINUOUS, status: null, message: null })
        expect(failed()).toEqual([])
        expect(loaded()).toEqual([])
        expect(
            mounted!.container.querySelectorAll('.blocks-layer-legend--error').length,
        ).toBe(0)
    })

    test('puts into words the summary core gives of a layer\'s requests', async () => {
        await mountAdapter()
        await emit(LOAD_STATUS, {
            layerName: SPARSE,
            status: 'error',
            message: ENGINE_DETAIL,
            summary: { loaded: 0, empty: {}, failed: { 503: 4 } },
        })
        const popover = await openStatus(SPARSE)
        expect(
            popover.querySelector('.blocks-layer-legend__status-message')!.textContent,
        ).toBe("The service's gateway couldn't reach it (503), even after retrying.")
        expect(document.body.innerHTML).not.toContain('tiles.test')
    })

    test('marks a layer core says has no data in view, until it has', async () => {
        await mountAdapter()
        const say = (inView: string) =>
            emit(LOAD_STATUS, { layerName: SPARSE, status: 'ok', message: null, inView })
        const name = () =>
            mounted!.container
                .querySelector(`[data-legend-id="${SPARSE}"] .blocks-layer-legend__status-btn`)!
                .getAttribute('aria-label')

        await say('empty')
        expect(flagged()).toEqual([SPARSE])
        expect(name()).toBe('Sparse: no data in this view')

        await say('data')
        expect(flagged()).toEqual([])
        expect(loaded()).toEqual([SPARSE])
    })

    // A layer with no tracked requests is neither loading nor of any health
    // between its reload starting and the outcome.
    test('keeps the popover, and focus in it, through a reload that announces no loading', async () => {
        await mountAdapter()
        await announceStatus(SPARSE, 'error')
        const popover = await openStatus(SPARSE)
        const reload = popover.querySelector<HTMLButtonElement>(
            '.blocks-layer-legend__status-reload',
        )!
        expect(document.activeElement).toBe(reload)

        await act(async () => reload.click())
        await emit(LOAD_STATUS, { layerName: SPARSE, status: null, message: null })
        expect(document.body.contains(reload)).toBe(true)
        expect(document.activeElement).toBe(reload)
        await reveal()
        expect(showing('loading')).toEqual([SPARSE])
        expect(document.activeElement).toBe(reload)

        await announceStatus(SPARSE, 'ok')
        expect(loaded()).toEqual([SPARSE])
        expect(document.activeElement).toBe(reload)
    })

    // A layer with no tile in view asks for nothing, so core, which forgets
    // a layer's health only once it asks, announces nothing at all.
    test('gives up waiting on a reload core never answers for', async () => {
        vi.useFakeTimers()
        try {
            mounted = await mount(<MMGISLayerManagerAdapter />)
            await act(async () => vi.advanceTimersByTimeAsync(0))
            await announceStatus(SPARSE, 'error')
            const popover = await openStatus(SPARSE)
            await act(async () =>
                popover
                    .querySelector<HTMLButtonElement>('.blocks-layer-legend__status-reload')!
                    .click(),
            )
            await act(async () => vi.advanceTimersByTimeAsync(4000))
            expect(showing('loading')).toEqual([SPARSE])

            await act(async () => vi.advanceTimersByTimeAsync(1000))
            expect(showing('loading')).toEqual([])
            expect(failed()).toEqual([SPARSE])
        } finally {
            vi.useRealTimers()
        }
    })

    test('says so when core turns a reload down, and leaves the row as it was', async () => {
        reloadAnswer = false
        await mountAdapter()
        await announceStatus(SPARSE, 'error')
        const popover = await openStatus(SPARSE)
        await act(async () =>
            popover
                .querySelector<HTMLButtonElement>('.blocks-layer-legend__status-reload')!
                .click(),
        )
        await reveal()

        expect(popover.textContent).toContain("This layer can't be reloaded.")
        expect(failed()).toEqual([SPARSE])
        expect(showing('loading')).toEqual([])
    })

    test('drops its subscription on unmount', async () => {
        await mountAdapter()
        expect(listeners.get(LOAD_STATUS)?.size).toBe(1)

        await mounted!.unmount()
        mounted = null
        expect(listeners.get(LOAD_STATUS)?.size ?? 0).toBe(0)
    })
})

const hideButton = () =>
    mounted!.container.querySelector('.blocks-layer-manager__hide-filtered')

describe('MMGISLayerManagerAdapter filtered-out layers', () => {
    test('offers to hide the layers on the map that the list leaves out, naming them on hover', async () => {
        listed = { [SPARSE]: false }
        await mountAdapter()
        expect(hideButton()?.textContent).toBe('Hide 1 filtered-out layer')
        expect(hideButton()?.getAttribute('title')).toBe('Switch off: Sparse')
    })

    test('withdraws the offer when the list changes to leave nothing out', async () => {
        listed = { [SPARSE]: false, [CONTINUOUS]: false }
        await mountAdapter()
        expect(hideButton()?.textContent).toBe('Hide 2 filtered-out layers')
        expect(hideButton()?.getAttribute('title')).toBe('Switch off: Sparse, Continuous')

        listed = {}
        await emit('layer:listedChange')
        await settle()
        expect(hideButton()).toBeNull()
    })
})

const FORECAST = 'Forecast_0011223344556677'
const NEWEST = '2026-09-21T12:00:00'
const OLDER = '2026-09-21T06:00:00'

describe('MMGISLayerManagerAdapter model runs', () => {
    const runSelect = () =>
        mounted!.container.querySelector<HTMLButtonElement>('.blocks-layer-legend__run-select')
    const openRuns = async () => {
        await act(async () => {
            runSelect()!.click()
        })
        return Array.from(
            document.body.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
        )
    }
    const checkedRun = () =>
        document.body.querySelector('[role="menuitemradio"][aria-checked="true"]')
    // The pinned run, read off the picker; the picker is left closed.
    const pinnedRun = async () => {
        const options = await openRuns()
        const pinned = [NEWEST, OLDER][options.indexOf(checkedRun() as HTMLButtonElement)]
        await act(async () => {
            runSelect()!.click()
        })
        return pinned
    }
    const pickOlder = async () => {
        const [, older] = await openRuns()
        await act(async () => {
            older.click()
        })
    }
    const leadReadout = () =>
        mounted!.container.querySelector('.blocks-layer-legend__run-lead')

    beforeEach(() => {
        configs[FORECAST] = { display_name: 'NAQFC O3', time: { enabled: true } }
        visible[FORECAST] = true
        runsAnswer = {
            [FORECAST]: { runs: [NEWEST, OLDER], selected: NEWEST, step: 'PT1H', lead: 12 },
        }
    })

    test('offers the runs core reports, pinned where core pinned them, with the lead', async () => {
        await mountAdapter()
        expect(leadReadout()!.textContent).toBe('+12 h')
        const options = await openRuns()
        expect(options).toHaveLength(2)
        expect(checkedRun()).toBe(options[0])
        expect(configWrites).toEqual([])
    })

    test('a pick is one request to core', async () => {
        await mountAdapter()
        const [, older] = await openRuns()
        await act(async () => {
            older.click()
        })
        expect(runRequests).toEqual([{ layerUUID: FORECAST, run: OLDER }])
        expect(configWrites).toEqual([])
    })

    test('a refused pick is warned about and the dropdown returns to the pinned run', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        setRunAnswer = false
        await mountAdapter()
        await pickOlder()
        await settle()
        expect(runRequests).toEqual([{ layerUUID: FORECAST, run: OLDER }])
        expect(await pinnedRun()).toBe(NEWEST)
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('refused run'))
        expect(configWrites).toEqual([])
        warn.mockRestore()
    })

    test('a pick core fails after pinning resyncs the rows to what core holds', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {})
        setRunAnswer = new Error('engine refresh rejected')
        await mountAdapter()
        // Core pinned the run and moved the lead before it threw, and
        // announced nothing; only a re-read can bring the rows along.
        runsAnswer[FORECAST] = { ...runsAnswer[FORECAST], selected: OLDER, lead: 30 }
        await pickOlder()
        await settle()
        expect(error).toHaveBeenCalledWith('LayerManager: selectRun failed', expect.any(Error))
        expect(await pinnedRun()).toBe(OLDER)
        expect(leadReadout()!.textContent).toBe('+30 h')
        error.mockRestore()
    })

    test('follows a run change core announces', async () => {
        await mountAdapter()
        runsAnswer[FORECAST] = { ...runsAnswer[FORECAST], selected: OLDER }
        await emit('layer:runChange', { layerName: FORECAST, run: OLDER })
        await settle()
        const [, older] = await openRuns()
        expect(checkedRun()).toBe(older)
    })

    test('re-reads the lead when the clock moves, without rebuilding the rows', async () => {
        await mountAdapter()
        const before = configReads
        runsAnswer[FORECAST] = { ...runsAnswer[FORECAST], lead: 30 }
        await emit('time:changed', { currentTime: '2026-09-22T18:00:00Z' })
        await settle()
        expect(leadReadout()!.textContent).toBe('+30 h')
        expect(configReads).toBe(before)
    })

    test('a refresh that read the lead before the clock moved lands with the lead read since', async () => {
        await mountAdapter()

        // A run change starts a full refresh, which reads the lead at once
        // and then waits on the layers; the clock moves meanwhile.
        let release!: () => void
        gate = new Promise((resolve) => (release = resolve))
        await emit('layer:runChange', { layerName: FORECAST, run: OLDER })
        runsAnswer = { [FORECAST]: { ...runsAnswer[FORECAST], lead: 30 } }
        await emit('time:changed', { currentTime: '2026-09-22T18:00:00Z' })
        await settle()
        expect(leadReadout()!.textContent).toBe('+30 h')

        gate = null
        release()
        await settle()
        expect(leadReadout()!.textContent).toBe('+30 h')
    })

    test('a layer core reports no runs for has no run control', async () => {
        runsAnswer = {}
        await mountAdapter()
        expect(runSelect()).toBeNull()
    })

    test('a failing runs read keeps every layer listed, just without run info', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        runsFailure = new Error('one bad forecast layer')
        await mountAdapter()
        expect(titlesIn()).toEqual(['Sparse', 'Continuous', 'NAQFC O3'])
        expect(runSelect()).toBeNull()
        expect(warn).toHaveBeenCalledWith('LayerManager: runs unavailable', expect.any(Error))
        warn.mockRestore()
    })

    test('a runs read that fails later keeps the runs last known', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        await mountAdapter()
        expect(await pinnedRun()).toBe(NEWEST)
        runsFailure = new Error('transient')
        await emit('layers:listChanged')
        await settle()
        expect(titlesIn()).toEqual(['Sparse', 'Continuous', 'NAQFC O3'])
        expect(await pinnedRun()).toBe(NEWEST)
        warn.mockRestore()
    })
})

describe('MMGISLayerManagerAdapter refresh sequencing', () => {
    test('drops an older refresh that resolves after a newer one', async () => {
        await mountAdapter()
        expect(titlesIn()).toEqual(['Sparse', 'Continuous'])

        // Start a refresh and stall it on 'layers:getVisible', as a slow
        // custom colormap fetch would. Its configs answer is tagged 'First'
        // so it is distinguishable from the refresh that follows it.
        sparseTitle = 'First'
        let releaseFirst!: () => void
        gate = new Promise((resolve) => (releaseFirst = resolve))
        await emit('layers:listChanged')

        // A second, newer refresh runs to completion while the first is
        // still stalled.
        sparseTitle = 'Second'
        gate = null
        await emit('layers:listChanged')
        await settle()
        expect(titlesIn()).toEqual(['Second', 'Continuous'])

        // The first refresh now lands, after the second already has. Its
        // stale rows must not overwrite the newer ones.
        releaseFirst()
        await settle()
        expect(titlesIn()).toEqual(['Second', 'Continuous'])
    })
})

const groupTitles = () =>
    Array.from(
        mounted!.container.querySelectorAll('.blocks-layer-tree__group-title'),
    ).map((el) => el.textContent)

describe('MMGISLayerManagerAdapter groups', () => {
    // A group's title and starting state come from its header layer's config.
    const grouped = () => {
        configs['aq-uuid'] = { type: 'header', display_name: 'Air Quality', expanded: true }
        return [
            { kind: 'group', id: 'aq-uuid', children: [{ kind: 'layer', id: SPARSE }] },
            { kind: 'layer', id: CONTINUOUS },
        ]
    }

    test('lists layers under the groups core reports', async () => {
        tree = grouped()
        await mountAdapter()
        expect(groupTitles()).toEqual(['Air Quality'])
        const group = mounted!.container.querySelector('[data-group-id="aq-uuid"]')!
        expect(
            Array.from(group.querySelectorAll('[data-legend-id]')).map((el) =>
                el.getAttribute('data-legend-id'),
            ),
        ).toEqual([SPARSE])
        expect(titlesIn()).toEqual(['Sparse', 'Continuous'])
    })

    test('hides a group once a filter leaves it nothing to show', async () => {
        tree = grouped()
        await mountAdapter()
        expect(groupTitles()).toEqual(['Air Quality'])

        listed = { [SPARSE]: false }
        await emit('layer:listedChange')
        await settle()
        expect(groupTitles()).toEqual([])
        expect(titlesIn()).toEqual(['Continuous'])
    })

    test('the group switch reads on while one of its layers is on, filtered out or not', async () => {
        visible = { [SPARSE]: true, [CONTINUOUS]: false }
        listed = { [SPARSE]: false }
        // A filtered-out layer leaves its group nothing to show, so the
        // group needs a second, shown layer to stay listed.
        tree = [
            {
                kind: 'group',
                id: 'aq-uuid',
                title: 'Air Quality',
                children: [
                    { kind: 'layer', id: SPARSE },
                    { kind: 'layer', id: CONTINUOUS },
                ],
            },
        ]
        await mountAdapter()
        const box = mounted!.container.querySelector<HTMLInputElement>(
            '[data-group-id="aq-uuid"] .blocks-layer-tree__group-header input[type="checkbox"]',
        )!
        expect(box.checked).toBe(true)
    })

    test('the group switch snaps back when core switches no layer', async () => {
        visible = { [SPARSE]: false, [CONTINUOUS]: false }
        tree = grouped()
        groupToggle = { visible: false, changed: [] }
        await mountAdapter()
        const box = () =>
            mounted!.container.querySelector<HTMLInputElement>(
                '[data-group-id="aq-uuid"] .blocks-layer-tree__group-header input[type="checkbox"]',
            )!
        expect(box().checked).toBe(false)
        await act(async () => {
            box().click()
        })
        await settle()
        expect(box().checked).toBe(false)
    })

    test('announcements from one group action share a single refresh', async () => {
        tree = grouped()
        await mountAdapter()
        // What one refresh reads, measured rather than assumed.
        let before = configReads
        await emit('layers:listChanged')
        await settle()
        const perRefresh = configReads - before

        before = configReads
        await act(async () => {
            const api = (window as any).mmgisAPI
            api.emit('layer:visibilityChange', { layerName: SPARSE, visible: false })
            api.emit('layer:visibilityChange', { layerName: CONTINUOUS, visible: false })
            api.emit('layer:opacityChange', { layerName: SPARSE, opacity: 0.5 })
        })
        await settle()
        expect(configReads - before).toBe(perRefresh)
    })

    test('a refresh reads the layer configs once', async () => {
        tree = grouped()
        await mountAdapter()
        const before = configReads
        await emit('layers:orderChanged')
        await settle()
        expect(configReads).toBe(before + 1)
    })

    test('a tree with no groups leaves the list flat', async () => {
        tree = [
            { kind: 'layer', id: SPARSE },
            { kind: 'layer', id: CONTINUOUS },
        ]
        await mountAdapter()
        expect(mounted!.container.querySelector('.blocks-layer-tree__group')).toBeNull()
        expect(titlesIn()).toEqual(['Sparse', 'Continuous'])
    })
})
