import React, { act } from 'react'
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { LayerManagerPanel } from '../lib/geo/LayerManagerPanel/LayerManagerPanel'
import {
    LOAD_FAILED_MESSAGE,
    LOADED_MESSAGE,
    LOADING_MESSAGE,
    LOADING_REVEAL_MS,
    RELOAD_REFUSED_MESSAGE,
} from '../lib/geo/LayerStatusIndicator/LayerStatusIndicator'
import type { Layer } from '../lib/types'
import { mount, type Mounted } from '../../_shared/__tests__/reactHarness'

const layer = (id: string, flags: Partial<Layer> = {}): Layer => ({
    id,
    title: id,
    description: null,
    opacity: 1,
    visible: true,
    type: 'none',
    cog: null,
    ...flags,
})

const STATES = ['loading', 'error', 'no-data', 'ok']

const row = (container: HTMLElement, id: string) =>
    container.querySelector<HTMLElement>(`[data-legend-id="${id}"]`)!

const slot = (container: HTMLElement, id: string) =>
    row(container, id).querySelector<HTMLElement>('.blocks-layer-legend__status-slot')!

const icon = (container: HTMLElement, id: string) =>
    slot(container, id).querySelector<HTMLButtonElement>(
        '.blocks-layer-legend__status-btn',
    )

/** The state the row's slot shows, or null for an empty slot. */
const shown = (container: HTMLElement, id: string) =>
    STATES.find((state) =>
        icon(container, id)?.classList.contains(
            `blocks-layer-legend__status-btn--${state}`,
        ),
    ) ?? null

const outline = (container: HTMLElement, id: string) =>
    STATES.filter((state) =>
        row(container, id).classList.contains(`blocks-layer-legend--${state}`),
    )

// The popover is portaled to the body, outside the mounted container.
const popover = () =>
    document.body.querySelector<HTMLElement>('.blocks-layer-legend__status-popover')

const reloadButton = () =>
    popover()!.querySelector<HTMLButtonElement>('.blocks-layer-legend__status-reload')!

const offEye = (container: HTMLElement, id: string) =>
    slot(container, id).querySelector<HTMLElement>('.blocks-layer-legend__icon--off')

const open = (container: HTMLElement, id: string) =>
    act(async () => icon(container, id)!.click())

/** Lets a layer that is loading have loaded for `ms`. */
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms))

/** Mounts the panel and waits out the moment before loading shows. */
const mountSettled = async (ui: React.ReactElement) => {
    mounted = await mount(ui)
    await wait(LOADING_REVEAL_MS)
    return mounted
}

let mounted: Mounted | null = null

beforeEach(() => {
    vi.useFakeTimers()
})

afterEach(async () => {
    await mounted?.unmount()
    mounted = null
    vi.useRealTimers()
})

describe('the status slot of a layer row', () => {
    test('shows each state with its own shape', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={[
                    layer('Busy', { loading: true }),
                    layer('Down', { loadStatus: 'error' }),
                    layer('Sparse', { outOfDataRange: true }),
                    layer('Fine', { loadStatus: 'ok', outOfDataRange: false }),
                    layer('Unknown'),
                ]}
            />,
        )
        const { container } = mounted

        expect(shown(container, 'Busy')).toBe('loading')
        expect(shown(container, 'Down')).toBe('error')
        expect(shown(container, 'Sparse')).toBe('no-data')
        expect(shown(container, 'Fine')).toBe('ok')
        // Nothing is known about it, so nothing is claimed.
        expect(shown(container, 'Unknown')).toBeNull()

        expect(
            icon(container, 'Busy')!.querySelector('.blocks-layer-legend__loading-ring'),
        ).not.toBeNull()
        for (const [id, state] of [
            ['Down', 'error'],
            ['Sparse', 'no-data'],
            ['Fine', 'ok'],
        ]) {
            const shapes = Array.from(
                icon(container, id)!.querySelectorAll('.blocks-layer-legend__icon'),
            ).map((el) => el.className)
            expect(shapes).toEqual([
                `blocks-layer-legend__icon blocks-layer-legend__icon--${state}`,
            ])
        }
        expect(container.textContent).not.toContain('No data')
    })

    // A failure held from another time says nothing of a time with no data.
    test('ranks loading, then missing data, then a failure, then loaded', async () => {
        const cases: [Partial<Layer>, string][] = [
            [{ loading: true, loadStatus: 'error', outOfDataRange: true }, 'loading'],
            [{ loading: true, loadStatus: 'ok' }, 'loading'],
            [{ loadStatus: 'error', outOfDataRange: true }, 'no-data'],
            [{ loadStatus: 'error' }, 'error'],
            [{ loadStatus: 'ok', outOfDataRange: true }, 'no-data'],
            [{ loadStatus: 'ok' }, 'ok'],
        ]
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={cases.map(([flags], index) => layer(`L${index}`, flags))}
            />,
        )
        cases.forEach(([, expected], index) => {
            expect(shown(mounted!.container, `L${index}`)).toBe(expected)
        })
    })

    test('outlines only a row whose layer failed or has no data', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={[
                    layer('Busy', { loading: true, loadStatus: 'error' }),
                    layer('Down', { loadStatus: 'error' }),
                    layer('Sparse', { outOfDataRange: true }),
                    layer('Fine', { loadStatus: 'ok' }),
                ]}
            />,
        )
        const { container } = mounted
        expect(outline(container, 'Busy')).toEqual([])
        expect(outline(container, 'Down')).toEqual(['error'])
        expect(outline(container, 'Sparse')).toEqual(['no-data'])
        expect(outline(container, 'Fine')).toEqual([])
    })

    test('marks a switched-off layer as hidden, and shows the current state once on', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={[
                    layer('Busy', { visible: false, loading: true }),
                    layer('Down', { visible: false, loadStatus: 'error' }),
                    layer('Sparse', { visible: false, outOfDataRange: true }),
                    layer('Fine', { visible: false, loadStatus: 'ok' }),
                ]}
            />,
        )
        const { container } = mounted
        for (const id of ['Busy', 'Down', 'Sparse', 'Fine']) {
            expect(shown(container, id)).toBeNull()
            expect(outline(container, id)).toEqual([])
            // The switch already says so, so the eye is decoration.
            expect(offEye(container, id)!.getAttribute('aria-hidden')).toBe('true')
            expect(offEye(container, id)!.closest('button')).toBeNull()
        }

        const checkbox = row(container, 'Down').querySelector<HTMLInputElement>(
            '.blocks-layer-legend__checkbox',
        )!
        await act(async () => checkbox.click())
        expect(shown(container, 'Down')).toBe('error')
        expect(outline(container, 'Down')).toEqual(['error'])
        expect(offEye(container, 'Down')).toBeNull()

        await act(async () => checkbox.click())
        expect(shown(container, 'Down')).toBeNull()
        expect(outline(container, 'Down')).toEqual([])
    })

    // The slot is a fixed-width column in every row, so the switch and the
    // name sit in the same place whether or not there is a status to show.
    test('holds its place in every row, between the drag handle and the switch', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={[
                    layer('Off', { visible: false }),
                    layer('Unknown'),
                    layer('Down', { loadStatus: 'error' }),
                ]}
                onMove={() => {}}
            />,
        )
        const { container } = mounted
        for (const id of ['Off', 'Unknown', 'Down']) {
            const header = row(container, id).querySelector(
                '.blocks-layer-legend__header',
            )!
            expect(
                Array.from(header.children)
                    .slice(0, 4)
                    .map((el) => el.className.split(' ').pop()),
            ).toEqual([
                'blocks-layer-legend__drag-handle',
                'blocks-layer-legend__status-slot',
                'blocks-layer-legend__checkbox-wrapper',
                'blocks-layer-legend__title',
            ])
        }
        expect(icon(container, 'Off')).toBeNull()
        expect(icon(container, 'Unknown')).toBeNull()
        expect(offEye(container, 'Off')).not.toBeNull()
        expect(offEye(container, 'Unknown')).toBeNull()
    })
})

describe('a layer that starts loading', () => {
    const settled: [string, Partial<Layer>, string[]][] = [
        ['ok', { loadStatus: 'ok' }, []],
        ['error', { loadStatus: 'error' }, ['error']],
        ['no-data', { loadStatus: 'ok', outOfDataRange: true }, ['no-data']],
    ]
    const announcement = (container: HTMLElement) =>
        slot(container, 'Layer').querySelector('.blocks-layer-legend__loading-text')!
            .textContent

    test.each(settled)(
        'changes nothing in a row showing %s when the load is quick',
        async (state, flags, outlined) => {
            mounted = await mountSettled(
                <LayerManagerPanel layers={[layer('Layer', flags)]} />,
            )
            const { container } = mounted
            const before = icon(container, 'Layer')

            await mounted.rerender(
                <LayerManagerPanel layers={[layer('Layer', { ...flags, loading: true })]} />,
            )
            await wait(LOADING_REVEAL_MS - 1)
            expect(shown(container, 'Layer')).toBe(state)
            expect(outline(container, 'Layer')).toEqual(outlined)
            expect(announcement(container)).toBe('')

            await mounted.rerender(
                <LayerManagerPanel layers={[layer('Layer', flags)]} />,
            )
            await wait(LOADING_REVEAL_MS)
            expect(shown(container, 'Layer')).toBe(state)
            expect(icon(container, 'Layer')).toBe(before)
            expect(vi.getTimerCount()).toBe(0)
        },
    )

    test.each(settled)(
        'gives a row showing %s over to the spinner once the load has lasted',
        async (state, flags) => {
            mounted = await mountSettled(
                <LayerManagerPanel layers={[layer('Layer', flags)]} />,
            )
            const { container } = mounted
            await mounted.rerender(
                <LayerManagerPanel layers={[layer('Layer', { ...flags, loading: true })]} />,
            )
            await wait(LOADING_REVEAL_MS - 1)
            expect(shown(container, 'Layer')).toBe(state)

            await wait(1)
            expect(shown(container, 'Layer')).toBe('loading')
            expect(outline(container, 'Layer')).toEqual([])
            expect(announcement(container)).toBe('Layer is loading')

            // The layer settles at once, with no wait on the way back.
            await mounted.rerender(
                <LayerManagerPanel layers={[layer('Layer', flags)]} />,
            )
            expect(shown(container, 'Layer')).toBe(state)
            expect(announcement(container)).toBe('')
        },
    )

    test('leaves an empty slot empty until the load has lasted', async () => {
        mounted = await mount(
            <LayerManagerPanel layers={[layer('Layer', { loading: true })]} />,
        )
        const { container } = mounted
        await wait(LOADING_REVEAL_MS - 1)
        expect(shown(container, 'Layer')).toBeNull()

        await wait(1)
        expect(shown(container, 'Layer')).toBe('loading')
    })

    test('counts the moment afresh for each load', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel layers={[layer('Layer', { loadStatus: 'ok' })]} />,
        )
        const { container } = mounted
        const loading = (
            <LayerManagerPanel
                layers={[layer('Layer', { loadStatus: 'ok', loading: true })]}
            />
        )
        const idle = <LayerManagerPanel layers={[layer('Layer', { loadStatus: 'ok' })]} />

        await mounted.rerender(loading)
        await wait(LOADING_REVEAL_MS - 1)
        await mounted.rerender(idle)
        await mounted.rerender(loading)
        await wait(LOADING_REVEAL_MS - 1)
        expect(shown(container, 'Layer')).toBe('ok')

        await wait(1)
        expect(shown(container, 'Layer')).toBe('loading')
    })

    test('a layer switched off mid-wait shows nothing, then or later', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel layers={[layer('Layer', { loadStatus: 'error' })]} />,
        )
        const { container } = mounted
        await mounted.rerender(
            <LayerManagerPanel
                layers={[layer('Layer', { loadStatus: 'error', loading: true })]}
            />,
        )
        await mounted.rerender(
            <LayerManagerPanel
                layers={[
                    layer('Layer', { loadStatus: 'error', loading: true, visible: false }),
                ]}
            />,
        )
        expect(shown(container, 'Layer')).toBeNull()
        expect(vi.getTimerCount()).toBe(0)

        await wait(LOADING_REVEAL_MS)
        expect(shown(container, 'Layer')).toBeNull()
    })

    // The row is on for a moment before its layer starts loading, and the
    // slot would otherwise be blank from the switch to the spinner.
    test('a layer switched on keeps the off icon until the spinner shows', async () => {
        mounted = await mount(
            <LayerManagerPanel layers={[layer('Layer', { visible: false })]} />,
        )
        const { container } = mounted
        await mounted.rerender(<LayerManagerPanel layers={[layer('Layer')]} />)
        await wait(LOADING_REVEAL_MS - 1)
        expect(offEye(container, 'Layer')).not.toBeNull()

        await mounted.rerender(
            <LayerManagerPanel layers={[layer('Layer', { loading: true })]} />,
        )
        await wait(LOADING_REVEAL_MS - 1)
        expect(offEye(container, 'Layer')).not.toBeNull()
        expect(shown(container, 'Layer')).toBeNull()

        await wait(1)
        expect(offEye(container, 'Layer')).toBeNull()
        expect(shown(container, 'Layer')).toBe('loading')
    })

    test('a layer switched on shows the status it reports at once', async () => {
        mounted = await mount(
            <LayerManagerPanel layers={[layer('Layer', { visible: false })]} />,
        )
        const { container } = mounted
        await mounted.rerender(<LayerManagerPanel layers={[layer('Layer')]} />)
        expect(offEye(container, 'Layer')).not.toBeNull()

        await mounted.rerender(
            <LayerManagerPanel layers={[layer('Layer', { loadStatus: 'ok' })]} />,
        )
        expect(offEye(container, 'Layer')).toBeNull()
        expect(shown(container, 'Layer')).toBe('ok')
    })

    // A layer whose host reports nothing has nothing to wait for.
    test('a layer switched on that reports nothing drops the off icon after a moment', async () => {
        mounted = await mount(
            <LayerManagerPanel layers={[layer('Layer', { visible: false })]} />,
        )
        const { container } = mounted
        await mounted.rerender(<LayerManagerPanel layers={[layer('Layer')]} />)
        await wait(LOADING_REVEAL_MS)
        expect(offEye(container, 'Layer')).toBeNull()
        expect(shown(container, 'Layer')).toBeNull()
        expect(vi.getTimerCount()).toBe(0)
    })

    test('drops its wait when the row unmounts', async () => {
        mounted = await mount(
            <LayerManagerPanel layers={[layer('Layer', { loading: true })]} />,
        )
        expect(vi.getTimerCount()).toBeGreaterThan(0)

        await mounted.unmount()
        mounted = null
        expect(vi.getTimerCount()).toBe(0)
    })
})

describe('the loading state', () => {
    // A live region announces text put into it, so it is there, empty,
    // before the layer loads. The words sit beside the button rather than in
    // its name, and the ring, which says nothing, is kept from assistive tech.
    test('carries its announcement as text and hides the ring', async () => {
        mounted = await mount(
            <LayerManagerPanel layers={[layer('Busy', { loading: true })]} />,
        )
        const { container } = mounted
        const text = slot(container, 'Busy').querySelector(
            '.blocks-layer-legend__loading-text',
        )!
        expect(text.getAttribute('role')).toBe('status')
        expect(text.textContent).toBe('')
        await wait(LOADING_REVEAL_MS)
        const spinner = icon(container, 'Busy')!.querySelector(
            '.blocks-layer-legend__loading-ring',
        )!

        expect(text.getAttribute('role')).toBe('status')
        expect(text.textContent).toBe('Busy is loading')
        expect(icon(container, 'Busy')!.contains(text)).toBe(false)
        expect(spinner.getAttribute('aria-hidden')).toBe('true')
        expect(spinner.textContent).toBe('')

        await mounted.rerender(
            <LayerManagerPanel layers={[layer('Busy', { loadStatus: 'ok' })]} />,
        )
        expect(
            slot(container, 'Busy').querySelector('.blocks-layer-legend__loading-text'),
        ).toBe(text)
        expect(text.textContent).toBe('')
    })
})

describe('the status icon', () => {
    test('is a button named by the layer and its state', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={[
                    layer('Busy', { loading: true }),
                    layer('Down', { loadStatus: 'error' }),
                    layer('Sparse', { outOfDataRange: true }),
                    layer('Fine', { loadStatus: 'ok' }),
                ]}
                selectedTime="2026-01-29T00:00:00Z"
            />,
        )
        const { container } = mounted
        const names = ['Busy', 'Down', 'Sparse', 'Fine'].map((id) =>
            icon(container, id)!.getAttribute('aria-label'),
        )
        expect(names).toEqual([
            'Busy: loading',
            'Down: failed to load',
            'Sparse: Data not available for Jan 29, 2026 00:00 UTC',
            'Fine: loaded',
        ])

        // A native button takes focus in tab order and fires its click on
        // Enter and Space.
        const down = icon(container, 'Down')!
        expect(down.tagName).toBe('BUTTON')
        expect(down.getAttribute('type')).toBe('button')
        expect(down.hasAttribute('tabindex')).toBe(false)
        expect(down.getAttribute('aria-expanded')).toBe('false')
    })

    test('opens a popover suited to each state', async () => {
        const cases: [Partial<Layer>, string][] = [
            [{ loading: true }, LOADING_MESSAGE],
            [{ loadStatus: 'error' }, LOAD_FAILED_MESSAGE],
            [{ outOfDataRange: true }, 'Data not available for Jan 29, 2026 00:00 UTC'],
            [{ loadStatus: 'ok' }, LOADED_MESSAGE],
        ]
        for (const [flags, message] of cases) {
            mounted = await mountSettled(
                <LayerManagerPanel
                    layers={[layer('Layer', flags)]}
                    selectedTime="2026-01-29T00:00:00Z"
                />,
            )
            expect(popover()).toBeNull()
            await open(mounted.container, 'Layer')
            expect(
                popover()!.querySelector('.blocks-layer-legend__status-message')!
                    .textContent,
            ).toBe(message)
            await mounted.unmount()
        }
        mounted = null
        expect(LOAD_FAILED_MESSAGE).not.toMatch(/https?:|\d{3}/)
    })

    test('falls back to a general message before the time is known', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel layers={[layer('Sparse', { outOfDataRange: true })]} />,
        )
        await open(mounted.container, 'Sparse')
        expect(popover()!.textContent).toContain(
            'Data not available for the selected time',
        )
    })

    test('ties the button to its popover, and Escape closes it', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={[layer('Down', { loadStatus: 'error' })]}
                onReloadLayer={() => {}}
            />,
        )
        const button = icon(mounted.container, 'Down')!
        button.focus()
        await open(mounted.container, 'Down')

        expect(button.getAttribute('aria-expanded')).toBe('true')
        expect(button.getAttribute('aria-controls')).toBe(popover()!.id)
        expect(popover()!.getAttribute('aria-label')).toBe('Down: failed to load')
        // The popover is portaled out of the tab order, so focus is taken to
        // the control inside it.
        expect(document.activeElement).toBe(reloadButton())

        await act(async () => {
            document.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
            )
        })
        expect(popover()).toBeNull()
        expect(button.getAttribute('aria-expanded')).toBe('false')
        expect(document.activeElement).toBe(button)
    })

    test('keeps its popover open as the state changes, and drops it with the icon', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel layers={[layer('Down', { loadStatus: 'error' })]} />,
        )
        await open(mounted.container, 'Down')

        await mounted.rerender(
            <LayerManagerPanel
                layers={[layer('Down', { loadStatus: 'error', loading: true })]}
            />,
        )
        await wait(LOADING_REVEAL_MS)
        expect(popover()!.textContent).toContain(LOADING_MESSAGE)

        await mounted.rerender(
            <LayerManagerPanel layers={[layer('Down', { loadStatus: 'ok' })]} />,
        )
        expect(popover()!.textContent).toContain(LOADED_MESSAGE)

        await mounted.rerender(
            <LayerManagerPanel
                layers={[layer('Down', { loadStatus: 'ok', visible: false })]}
            />,
        )
        expect(popover()).toBeNull()
    })
})

describe('the reload button', () => {
    test('reloads the layer from every state but missing data', async () => {
        const cases: [Partial<Layer>, boolean][] = [
            [{ loading: true }, true],
            [{ loadStatus: 'error' }, true],
            [{ loadStatus: 'ok' }, true],
            [{ outOfDataRange: true }, false],
            [{ loadStatus: 'ok', outOfDataRange: true }, false],
        ]
        for (const [flags, enabled] of cases) {
            const onReloadLayer = vi.fn()
            mounted = await mountSettled(
                <LayerManagerPanel
                    layers={[layer('Layer', flags)]}
                    onReloadLayer={onReloadLayer}
                />,
            )
            await open(mounted.container, 'Layer')

            expect(reloadButton().getAttribute('aria-label')).toBe('Reload layer')
            expect(reloadButton().title).toBe('Reload layer')
            expect(reloadButton().textContent).toBe('')
            expect(reloadButton().getAttribute('aria-disabled')).toBe(
                enabled ? null : 'true',
            )
            await act(async () => reloadButton().click())
            expect(onReloadLayer.mock.calls).toEqual(enabled ? [['Layer']] : [])
            await mounted.unmount()
        }
        mounted = null
    })

    test('is inert where the host offers no reload', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel layers={[layer('Down', { loadStatus: 'error' })]} />,
        )
        await open(mounted.container, 'Down')
        expect(reloadButton().getAttribute('aria-disabled')).toBe('true')
        expect(reloadButton().hasAttribute('aria-describedby')).toBe(false)
    })

    // A natively disabled button cannot take focus, which would leave a
    // keyboard user outside the popover.
    test('takes focus and says why it is inert where the layer has no data', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={[layer('Sparse', { outOfDataRange: true })]}
                onReloadLayer={() => {}}
            />,
        )
        icon(mounted.container, 'Sparse')!.focus()
        await open(mounted.container, 'Sparse')

        expect(document.activeElement).toBe(reloadButton())
        expect(reloadButton().disabled).toBe(false)
        const reason = document.getElementById(
            reloadButton().getAttribute('aria-describedby')!,
        )!
        expect(popover()!.contains(reason)).toBe(true)
        expect(reason.textContent).toBe(
            "Reload isn't available because there's no data for the selected time.",
        )
    })

    test('keeps focus when its layer runs out of data under it', async () => {
        const onReloadLayer = vi.fn()
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={[layer('Layer', { loadStatus: 'ok' })]}
                onReloadLayer={onReloadLayer}
            />,
        )
        await open(mounted.container, 'Layer')
        const button = reloadButton()

        await mounted.rerender(
            <LayerManagerPanel
                layers={[layer('Layer', { loadStatus: 'ok', outOfDataRange: true })]}
                onReloadLayer={onReloadLayer}
            />,
        )
        expect(reloadButton()).toBe(button)
        expect(document.activeElement).toBe(button)
        await act(async () => button.click())
        expect(onReloadLayer).not.toHaveBeenCalled()
    })
})

describe('the popover of a layer whose host counts its requests', () => {
    const message = async (flags: Partial<Layer>) => {
        mounted = await mountSettled(<LayerManagerPanel layers={[layer('Layer', flags)]} />)
        await open(mounted.container, 'Layer')
        return popover()!.querySelector('.blocks-layer-legend__status-message')!
            .textContent
    }

    test('says what a failure came to', async () => {
        expect(
            await message({
                loadStatus: 'error',
                loadSummary: { loaded: 0, empty: {}, failed: { 500: 12 } },
            }),
        ).toBe('The data service returned an error (500) for all 12 tiles.')
    })

    test('says what a load came to', async () => {
        expect(
            await message({
                loadStatus: 'ok',
                loadSummary: { loaded: 18, empty: { 404: 2 }, failed: {} },
            }),
        ).toBe('Loaded 18 tiles. 2 had no data.')
    })

    test('keeps to the time where the layer has no data for it', async () => {
        expect(
            await message({
                loadStatus: 'ok',
                outOfDataRange: true,
                loadSummary: { loaded: 18, empty: {}, failed: {} },
            }),
        ).toBe('Data not available for the selected time')
    })
})

describe('a layer that loaded with no data where the map is looking', () => {
    const empty = { loadStatus: 'ok', noDataInView: true } as const

    test('reads as missing data, named for the view, with reload on offer', async () => {
        const onReloadLayer = vi.fn()
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={[layer('Sparse', empty)]}
                onReloadLayer={onReloadLayer}
                selectedTime="2026-01-29T00:00:00Z"
            />,
        )
        const { container } = mounted
        expect(shown(container, 'Sparse')).toBe('no-data')
        expect(outline(container, 'Sparse')).toEqual(['no-data'])
        expect(
            icon(container, 'Sparse')!.querySelector('.blocks-layer-legend__icon--no-data'),
        ).not.toBeNull()
        expect(icon(container, 'Sparse')!.getAttribute('aria-label')).toBe(
            'Sparse: no data in this view',
        )

        await open(container, 'Sparse')
        expect(
            popover()!.querySelector('.blocks-layer-legend__status-message')!.textContent,
        ).toBe('No data in this view. Pan or zoom to where this layer has data.')
        // The service may have answered wrongly, so asking again is allowed.
        expect(reloadButton().hasAttribute('aria-disabled')).toBe(false)
        await act(async () => reloadButton().click())
        expect(onReloadLayer).toHaveBeenCalledWith('Sparse')
    })

    test('ranks under loading, a failure and no data for the time, and over loaded', async () => {
        const names = async (flags: Partial<Layer>) => {
            mounted = await mountSettled(
                <LayerManagerPanel layers={[layer('Layer', flags)]} />,
            )
            const name = icon(mounted.container, 'Layer')!.getAttribute('aria-label')
            await mounted.unmount()
            mounted = null
            return name
        }
        expect(await names({ ...empty, loading: true })).toBe('Layer: loading')
        expect(await names({ loadStatus: 'error', noDataInView: true })).toBe(
            'Layer: failed to load',
        )
        expect(await names({ loadStatus: 'error', outOfDataRange: true })).toBe(
            'Layer: Data not available for the selected time',
        )
        expect(await names({ ...empty, outOfDataRange: true })).toBe(
            'Layer: Data not available for the selected time',
        )
        expect(await names(empty)).toBe('Layer: no data in this view')
        expect(await names({ loadStatus: 'ok', noDataInView: false })).toBe(
            'Layer: loaded',
        )
    })
})

describe('a reload the host turns down', () => {
    const said = () => popover()!.querySelector('[role="status"]')!

    // A live region announces text put into it, so it is there from the start.
    test('says so in the popover, until the next one is asked for', async () => {
        const answers = [false, true]
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={[layer('Held', { loadStatus: 'error' })]}
                onReloadLayer={async () => answers.shift()}
            />,
        )
        await open(mounted.container, 'Held')
        const region = said()
        expect(region.textContent).toBe('')

        await act(async () => reloadButton().click())
        expect(said()).toBe(region)
        expect(region.textContent).toBe(RELOAD_REFUSED_MESSAGE)

        await act(async () => reloadButton().click())
        expect(region.textContent).toBe('')
    })

    test('passes over an answer to a reload asked for before the popover was reopened', async () => {
        let answer!: (started: boolean) => void
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={[layer('Held', { loadStatus: 'error' })]}
                onReloadLayer={() => new Promise<boolean>((resolve) => (answer = resolve))}
            />,
        )
        await open(mounted.container, 'Held')
        await act(async () => reloadButton().click())
        await open(mounted.container, 'Held')
        await open(mounted.container, 'Held')

        await act(async () => answer(false))
        expect(said().textContent).toBe('')
    })
})

describe('a layer whose service answers every tile with something other than an image', () => {
    test('is said to have no data at this time, not in this view', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel
                layers={[
                    layer('Layer', {
                        loadStatus: 'ok',
                        noDataInView: true,
                        loadSummary: { loaded: 0, empty: { 'non-image': 4 }, failed: {} },
                    }),
                ]}
            />,
        )
        await open(mounted.container, 'Layer')
        expect(
            popover()!.querySelector('.blocks-layer-legend__status-message')!.textContent,
        ).toBe('No data at this time for this layer.')
    })
})

describe('a row with its status popover open', () => {
    const surfaced = (id: string) =>
        row(mounted!.container, id).classList.contains('blocks-layer-legend--menu-open')

    test('keeps the surface of a row in use, until the popover closes', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel layers={[layer('Down', { loadStatus: 'error' })]} />,
        )
        expect(surfaced('Down')).toBe(false)
        await open(mounted.container, 'Down')
        expect(surfaced('Down')).toBe(true)
        await open(mounted.container, 'Down')
        expect(surfaced('Down')).toBe(false)
    })

    test('lets go of it when the status leaves with the popover open', async () => {
        mounted = await mountSettled(
            <LayerManagerPanel layers={[layer('Down', { loadStatus: 'error' })]} />,
        )
        await open(mounted.container, 'Down')

        await mounted.rerender(
            <LayerManagerPanel
                layers={[layer('Down', { loadStatus: 'error', visible: false })]}
            />,
        )
        await mounted.rerender(
            <LayerManagerPanel layers={[layer('Down', { loadStatus: 'error' })]} />,
        )
        expect(popover()).toBeNull()
        expect(surfaced('Down')).toBe(false)
    })
})
