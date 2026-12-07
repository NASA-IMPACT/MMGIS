import React, { act } from 'react'
import { describe, test, expect, afterEach } from 'vitest'
import { LayerManagerPanel } from '../lib/geo/LayerManagerPanel/LayerManagerPanel'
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

let mounted: Mounted | null = null

afterEach(async () => {
    await mounted?.unmount()
    mounted = null
})

describe('the spinner in a layer row', () => {
    test('shows at once on a switched-on layer that is loading, and only there', async () => {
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
        expect(spinner(container, 'Busy')).not.toBeNull()
        for (const id of ['Off', 'Idle', 'Unknown'])
            expect(spinner(container, id)).toBeNull()

        const checkbox = container.querySelector<HTMLInputElement>(
            '[data-legend-id="Busy"] .blocks-layer-legend__checkbox',
        )!
        await act(async () => checkbox.click())
        expect(spinner(container, 'Busy')).toBeNull()
    })

    test('shows at once when a layer is switched on and starts loading, and leaves when it ends', async () => {
        mounted = await mount(
            <LayerManagerPanel layers={[layer('Layer', { visible: false })]} />,
        )
        const { container } = mounted
        await mounted.rerender(
            <LayerManagerPanel layers={[layer('Layer', { loading: true })]} />,
        )
        expect(spinner(container, 'Layer')).not.toBeNull()

        await mounted.rerender(<LayerManagerPanel layers={[layer('Layer')]} />)
        expect(spinner(container, 'Layer')).toBeNull()
    })

    test('holds its place in every row, between the drag handle and the switch', async () => {
        mounted = await mount(
            <LayerManagerPanel
                layers={[layer('Busy', { loading: true }), layer('Idle')]}
                onMove={() => {}}
            />,
        )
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

    // A live region announces text put into it, so it is there, empty,
    // before the layer loads, and the ring, which says nothing, is kept from
    // assistive tech. The spinner offers no action, so it takes no focus.
    test('announces the load as text, hides the ring and takes no focus', async () => {
        mounted = await mount(<LayerManagerPanel layers={[layer('Busy')]} />)
        const { container } = mounted
        const text = announcement(container, 'Busy')
        expect(text.getAttribute('role')).toBe('status')
        expect(text.textContent).toBe('')

        await mounted.rerender(
            <LayerManagerPanel layers={[layer('Busy', { loading: true })]} />,
        )
        const ring = spinner(container, 'Busy')!
        expect(announcement(container, 'Busy')).toBe(text)
        expect(text.textContent).toBe('Busy is loading')
        expect(ring.getAttribute('aria-hidden')).toBe('true')
        expect(ring.textContent).toBe('')
        expect(ring.tagName).toBe('SPAN')
        expect(ring.hasAttribute('tabindex')).toBe(false)

        await mounted.rerender(<LayerManagerPanel layers={[layer('Busy')]} />)
        expect(text.textContent).toBe('')
    })
})
