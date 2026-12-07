import React, { act } from 'react'
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { LayerManagerPanel } from '../lib/geo/LayerManagerPanel/LayerManagerPanel'
import { LOADING_REVEAL_MS } from '../lib/geo/LayerLoadingIndicator/LayerLoadingIndicator'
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

const slot = (container: HTMLElement, id: string) =>
    container.querySelector<HTMLElement>(
        `[data-legend-id="${id}"] .blocks-layer-legend__status-slot`,
    )!

const spinner = (container: HTMLElement, id: string) =>
    slot(container, id).querySelector<HTMLElement>(
        '.blocks-layer-legend__loading-ring',
    )

const announcement = (container: HTMLElement, id: string) =>
    slot(container, id).querySelector<HTMLElement>(
        '.blocks-layer-legend__loading-text',
    )!

/** Lets a layer that is loading have loaded for `ms`. */
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms))

let mounted: Mounted | null = null

beforeEach(() => {
    vi.useFakeTimers()
})

afterEach(async () => {
    await mounted?.unmount()
    mounted = null
    vi.useRealTimers()
})

describe('the spinner in a layer row', () => {
    test('shows on a switched-on layer once its load has lasted', async () => {
        mounted = await mount(
            <LayerManagerPanel
                layers={[
                    layer('Busy', { loading: true }),
                    layer('Off', { visible: false, loading: true }),
                    layer('Idle', { loading: false }),
                    layer('Unknown'),
                ]}
            />,
        )
        const { container } = mounted
        await wait(LOADING_REVEAL_MS - 1)
        expect(spinner(container, 'Busy')).toBeNull()

        await wait(1)
        expect(spinner(container, 'Busy')).not.toBeNull()
        for (const id of ['Off', 'Idle', 'Unknown'])
            expect(spinner(container, id)).toBeNull()

        const checkbox = container.querySelector<HTMLInputElement>(
            '[data-legend-id="Busy"] .blocks-layer-legend__checkbox',
        )!
        await act(async () => checkbox.click())
        expect(spinner(container, 'Busy')).toBeNull()
    })

    test('holds its place in every row, between the drag handle and the switch', async () => {
        mounted = await mount(
            <LayerManagerPanel
                layers={[layer('Busy', { loading: true }), layer('Idle')]}
                onMove={() => {}}
            />,
        )
        await wait(LOADING_REVEAL_MS)
        const { container } = mounted
        for (const id of ['Busy', 'Idle']) {
            const header = container.querySelector(
                `[data-legend-id="${id}"] .blocks-layer-legend__header`,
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
    })

    test('changes nothing when the load is quick, and counts the moment afresh for each load', async () => {
        mounted = await mount(<LayerManagerPanel layers={[layer('Layer')]} />)
        const { container } = mounted
        const loading = <LayerManagerPanel layers={[layer('Layer', { loading: true })]} />
        const idle = <LayerManagerPanel layers={[layer('Layer')]} />

        await mounted.rerender(loading)
        await wait(LOADING_REVEAL_MS - 1)
        await mounted.rerender(idle)
        expect(vi.getTimerCount()).toBe(0)
        await mounted.rerender(loading)
        await wait(LOADING_REVEAL_MS - 1)
        expect(spinner(container, 'Layer')).toBeNull()
        expect(announcement(container, 'Layer').textContent).toBe('')

        await wait(1)
        expect(spinner(container, 'Layer')).not.toBeNull()

        // The spinner leaves the moment the load ends.
        await mounted.rerender(idle)
        expect(spinner(container, 'Layer')).toBeNull()
    })

    test('a layer switched off mid-wait shows nothing, then or later', async () => {
        mounted = await mount(
            <LayerManagerPanel layers={[layer('Layer', { loading: true })]} />,
        )
        await mounted.rerender(
            <LayerManagerPanel
                layers={[layer('Layer', { loading: true, visible: false })]}
            />,
        )
        expect(vi.getTimerCount()).toBe(0)

        await wait(LOADING_REVEAL_MS)
        expect(spinner(mounted.container, 'Layer')).toBeNull()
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

    // A live region announces text put into it, so it is there, empty,
    // before the layer loads, and the ring, which says nothing, is kept from
    // assistive tech. The spinner offers no action, so it takes no focus.
    test('announces the load as text, hides the ring and takes no focus', async () => {
        mounted = await mount(
            <LayerManagerPanel layers={[layer('Busy', { loading: true })]} />,
        )
        const { container } = mounted
        const text = announcement(container, 'Busy')
        expect(text.getAttribute('role')).toBe('status')
        expect(text.textContent).toBe('')

        await wait(LOADING_REVEAL_MS)
        const ring = spinner(container, 'Busy')!
        expect(text.textContent).toBe('Busy is loading')
        expect(ring.getAttribute('aria-hidden')).toBe('true')
        expect(ring.textContent).toBe('')
        expect(ring.tagName).toBe('SPAN')
        expect(ring.hasAttribute('tabindex')).toBe(false)

        await mounted.rerender(<LayerManagerPanel layers={[layer('Busy')]} />)
        expect(announcement(container, 'Busy')).toBe(text)
        expect(text.textContent).toBe('')
    })
})
