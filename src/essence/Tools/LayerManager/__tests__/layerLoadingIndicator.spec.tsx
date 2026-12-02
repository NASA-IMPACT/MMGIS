import React, { act } from 'react'
import { describe, test, expect, afterEach } from 'vitest'
import { LayerManagerPanel } from '../lib/geo/LayerManagerPanel/LayerManagerPanel'
import type { Layer } from '../lib/types'
import { mount, type Mounted } from '../../_shared/__tests__/reactHarness'

const layer = (id: string, visible: boolean, loading?: boolean): Layer => ({
    id,
    title: id,
    description: null,
    opacity: 1,
    visible,
    type: 'none',
    cog: null,
    loading,
})

const indicators = (container: HTMLElement) =>
    Array.from(
        container.querySelectorAll<HTMLElement>('.blocks-layer-legend__loading'),
    )

let mounted: Mounted | null = null

afterEach(async () => {
    await mounted?.unmount()
    mounted = null
})

describe('the loading indicator on a layer row', () => {
    test('shows only on a switched-on layer that is loading', async () => {
        mounted = await mount(
            <LayerManagerPanel
                layers={[
                    layer('Busy', true, true),
                    layer('Off', false, true),
                    layer('Idle', true, false),
                    layer('Unknown', true),
                ]}
            />,
        )
        const { container } = mounted
        expect(indicators(container)).toHaveLength(1)
        expect(indicators(container)[0].getAttribute('role')).toBe('status')
        expect(indicators(container)[0].textContent).toBe('Busy is loading')

        const checkbox = container.querySelector<HTMLInputElement>(
            '[data-legend-id="Busy"] .blocks-layer-legend__checkbox',
        )!
        await act(async () => checkbox.click())
        expect(indicators(container)).toHaveLength(0)
    })

    // Right after the name and inside its slot, so it stays clear of the
    // action strip at the far end of the header.
    test('sits right after the name, inside the title group', async () => {
        mounted = await mount(
            <LayerManagerPanel layers={[layer('Busy', true, true)]} />,
        )
        const [indicator] = indicators(mounted.container)
        const group = indicator.parentElement!

        expect(group.className).toBe('blocks-layer-legend__title-group')
        expect(group.parentElement!.className).toBe('blocks-layer-legend__header')
        expect(indicator.previousElementSibling!.className).toBe(
            'blocks-layer-legend__title',
        )
        expect(indicator.previousElementSibling!.textContent).toBe('Busy')
    })

    // A live region announces its text, so the words are in the status element
    // and the ring, which says nothing, is kept from assistive tech.
    test('carries its announcement as text and hides the ring', async () => {
        mounted = await mount(
            <LayerManagerPanel layers={[layer('Busy', true, true)]} />,
        )
        const [indicator] = indicators(mounted.container)
        const ring = indicator.querySelector('.blocks-layer-legend__loading-ring')!
        const text = indicator.querySelector('.blocks-layer-legend__loading-text')!

        expect(indicator.hasAttribute('aria-label')).toBe(false)
        expect(ring.getAttribute('aria-hidden')).toBe('true')
        expect(ring.textContent).toBe('')
        expect(text.textContent).toBe('Busy is loading')
        expect(text.hasAttribute('aria-hidden')).toBe(false)
    })

    // It offers no action, so it stays out of the tab order, with no focus to
    // strand when the layer finishes loading.
    test('takes no focus', async () => {
        mounted = await mount(
            <LayerManagerPanel layers={[layer('Busy', true, true)]} />,
        )
        const [indicator] = indicators(mounted.container)

        expect(indicator.tagName).toBe('SPAN')
        expect(indicator.hasAttribute('tabindex')).toBe(false)

        await mounted.rerender(
            <LayerManagerPanel layers={[layer('Busy', true, false)]} />,
        )
        expect(indicators(mounted.container)).toHaveLength(0)
    })
})
