import React, { act } from 'react'
import { describe, test, expect, afterEach } from 'vitest'
import { MapControlBar } from '../lib/geo/MapControlBar/MapControlBar'
import type { ActionIcon, BasemapGroup } from '../lib/types'
import { mount, click } from '../../_shared/__tests__/reactHarness'

/**
 * The action button driven from props alone — no host, no `window.mmgisAPI` —
 * asserting on the markup the stylesheet keys off: the button's presence, its
 * classes and its accessible name.
 */

/** The two icon forms the bar draws, already resolved as a host hands them in. */
const MDI_ICON: ActionIcon = { kind: 'mdi', className: 'mdi mdi-chart-box' }
const IMAGE_ICON: ActionIcon = { kind: 'image', src: 'Missions/M/icon.svg' }

const actionButton = (container: HTMLElement) =>
    container.querySelector('.blocks-map-control__btn--action')

const actionLabel = (container: HTMLElement) =>
    container.querySelector('.blocks-map-control__btn-label')

const actionIconMark = (container: HTMLElement) =>
    container.querySelector('.blocks-map-control__btn-icon')

const barChildren = (container: HTMLElement) =>
    Array.from(container.querySelector('.blocks-map-control__bar')!.children)

/** Position of the bar child that holds `el`, so wrappers don't matter. */
const slotOf = (children: Element[], el: Element) =>
    children.findIndex((child) => child.contains(el))

afterEach(() => {
    document.body.innerHTML = ''
})

describe('MapControlBar action button', () => {
    test('is left out entirely when the host supplies no handler', async () => {
        const { container, unmount } = await mount(
            <MapControlBar actionLabel="Analyze area" actionIcon={MDI_ICON} />,
        )

        expect(actionButton(container)).toBeNull()

        await unmount()
    })

    test('renders once a handler is supplied', async () => {
        const { container, unmount } = await mount(
            <MapControlBar onActionClick={() => {}} />,
        )

        expect(actionButton(container)).not.toBeNull()

        await unmount()
    })

    test('draws the glyph ahead of the label when configured with both', async () => {
        const { container, unmount } = await mount(
            <MapControlBar
                onActionClick={() => {}}
                actionLabel="Run statistics"
                actionIcon={MDI_ICON}
            />,
        )

        const button = actionButton(container)!
        expect(button.firstElementChild).toBe(actionIconMark(container))
        expect(actionLabel(container)?.textContent).toBe('Run statistics')
        expect(button.getAttribute('aria-label')).toBe('Run statistics')
        expect(button.getAttribute('title')).toBe('Run statistics')

        await unmount()
    })

    test('draws the glyph alone when configured without a label', async () => {
        const { container, unmount } = await mount(
            <MapControlBar onActionClick={() => {}} actionIcon={MDI_ICON} />,
        )

        const button = actionButton(container)!
        expect(actionIconMark(container)).not.toBeNull()
        // The bar supplies no wording of its own for a glyph-only button.
        expect(actionLabel(container)).toBeNull()
        expect(button.textContent).toBe('')
        expect(button.querySelector('i')?.className).toBe(
            'mdi mdi-chart-box blocks-map-control__btn-icon',
        )

        await unmount()
    })

    test('sizes a glyph-only button like the other icon buttons', async () => {
        const { container, unmount } = await mount(
            <MapControlBar onActionClick={() => {}} actionIcon={MDI_ICON} />,
        )

        const button = actionButton(container)!
        expect(button.className).toContain('blocks-map-control__btn--action-glyph')
        expect(button.parentElement?.className).not.toContain(
            'blocks-map-control__group--wide',
        )

        await unmount()
    })

    test('names a glyph-only button, since its glyph carries no text', async () => {
        const { container, unmount } = await mount(
            <MapControlBar onActionClick={() => {}} actionIcon={MDI_ICON} />,
        )

        const button = actionButton(container)!
        // The glyph is aria-hidden, so the fallback name is all a screen reader
        // has to announce the button by.
        const name = button.getAttribute('aria-label')
        expect(name).toBeTruthy()
        expect(button.getAttribute('title')).toBe(name)
        // It is a name, not content.
        expect(button.textContent).toBe('')

        await unmount()
    })

    test('draws the label alone when configured without a glyph', async () => {
        const { container, unmount } = await mount(
            <MapControlBar onActionClick={() => {}} actionLabel="Run statistics" />,
        )

        const button = actionButton(container)!
        expect(actionIconMark(container)).toBeNull()
        expect(actionLabel(container)?.textContent).toBe('Run statistics')
        expect(button.getAttribute('aria-label')).toBe('Run statistics')
        expect(button.getAttribute('title')).toBe('Run statistics')

        await unmount()
    })

    test('paints an image glyph as a mask so it takes the button color', async () => {
        const { container, unmount } = await mount(
            <MapControlBar onActionClick={() => {}} actionIcon={IMAGE_ICON} />,
        )

        const mark = actionIconMark(container) as HTMLElement
        expect(mark.tagName).toBe('SPAN')
        expect(
            mark.classList.contains('blocks-map-control__btn-icon--image'),
        ).toBe(true)
        expect(mark.style.maskImage).toBe('url("Missions/M/icon.svg")')
        expect(container.querySelector('.blocks-map-control__btn--action img')).toBeNull()

        await unmount()
    })

    test('keeps an image glyph out of any url() it is put inside', async () => {
        const { container, unmount } = await mount(
            <MapControlBar
                onActionClick={() => {}}
                actionIcon={{ kind: 'image', src: 'a") ; background: red; x("b.svg' }}
            />,
        )

        const mark = actionIconMark(container) as HTMLElement
        // The quote that would close the url() is encoded, so the value stays
        // one url and cannot go on to add declarations of its own.
        const declaration = mark.style.maskImage
        expect(declaration.startsWith('url("')).toBe(true)
        expect(declaration.endsWith('")')).toBe(true)
        expect(declaration.slice(5, -2)).not.toContain('"')

        await unmount()
    })

    test('places the end slot after the built-in controls and before itself', async () => {
        const { container, unmount } = await mount(
            <MapControlBar
                onZoomIn={() => {}}
                onZoomOut={() => {}}
                endSlot={<div className="spec-end-slot" />}
                onActionClick={() => {}}
            />,
        )

        const children = barChildren(container)
        const zoom = slotOf(children, container.querySelector('[title="Zoom in"]')!)
        const endSlot = slotOf(children, container.querySelector('.spec-end-slot')!)
        const action = slotOf(children, actionButton(container)!)

        expect(zoom).toBeGreaterThanOrEqual(0)
        expect(endSlot).toBeGreaterThan(zoom)
        expect(action).toBeGreaterThan(endSlot)

        await unmount()
    })
})

/** The basemap popover portals to <body>; open it through the bar's button. */
const STYLES = [{ name: 'Light' }, { name: 'Dark' }]
const openBasemapPopover = async (container: HTMLElement) => {
    const btn = Array.from(container.querySelectorAll('.blocks-map-control__btn')).find((b) =>
        b.getAttribute('title')?.startsWith('Basemap'),
    )!
    await click(btn)
}
const basemapPanel = () => document.body.querySelector('.blocks-basemap-panel')
/** A group's line, by the name on it. */
const groupRow = (name: string) =>
    Array.from(document.body.querySelectorAll('.blocks-basemap-panel__group-row')).find(
        (row) => row.querySelector('.blocks-basemap-panel__group-name')?.textContent === name,
    )!
const groupSwitch = (name: string) => groupRow(name).querySelector('[role="switch"]')!
const groupChevron = (name: string) => groupRow(name).querySelector('[aria-expanded]')
/** A child's checkbox, by the name beside it; null while its group is folded. */
const childCheckbox = (name: string) =>
    Array.from(document.body.querySelectorAll('.blocks-basemap-panel__child'))
        .find((l) => l.textContent === name)
        ?.querySelector('input') ?? null

type Toggle = [string, boolean]
const child = (name: string, state: 'on' | 'off' | 'mixed') => ({
    id: `Borders/${name}`,
    name,
    state,
})
/** Borders with Countries, States and Counties in the given states. */
const borders = (
    state: 'on' | 'off' | 'mixed',
    countries: 'on' | 'off',
    states: 'on' | 'off',
    counties: 'on' | 'off' = 'off',
) => ({
    id: 'Borders',
    name: 'Borders',
    state,
    children: [child('Countries', countries), child('States', states), child('Counties', counties)],
})
const LABELS = { id: 'Labels', name: 'Labels', state: 'on' as const }

const mountBar = (groups: BasemapGroup[], toggled: Toggle[] = []) => {
    const bar = (next: BasemapGroup[]) => (
        <MapControlBar
            basemapStyles={STYLES}
            basemapGroups={next}
            onToggleBasemapGroup={(id, v) => toggled.push([id, v])}
        />
    )
    return mount(bar(groups)).then((mounted) => ({
        ...mounted,
        /** The map reporting its groups afresh. */
        report: (next: BasemapGroup[]) => mounted.rerender(bar(next)),
    }))
}

describe('MapControlBar basemap groups', () => {
    test('gives each group a switch, on while any of its layers shows', async () => {
        const { container, unmount } = await mountBar([
            borders('mixed', 'on', 'off'),
            LABELS,
            { id: 'Roads', name: 'Roads', state: 'off' },
        ])
        await openBasemapPopover(container)

        expect(groupSwitch('Borders').getAttribute('aria-checked')).toBe('true')
        expect(groupSwitch('Labels').getAttribute('aria-checked')).toBe('true')
        expect(groupSwitch('Roads').getAttribute('aria-checked')).toBe('false')
        expect(groupSwitch('Roads').getAttribute('aria-label')).toBe('Show Roads')

        await unmount()
    })

    test('lists the groups after the styles', async () => {
        const { container, unmount } = await mountBar([LABELS])
        await openBasemapPopover(container)

        const rows = basemapPanel()!.querySelectorAll('.blocks-basemap-panel__row')
        const groups = basemapPanel()!.querySelector('.blocks-basemap-panel__groups')!
        expect(
            rows[rows.length - 1].compareDocumentPosition(groups) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy()

        await unmount()
    })

    test('are left out without groups, and the styles still list', async () => {
        const { container, unmount } = await mountBar([])
        await openBasemapPopover(container)
        expect(basemapPanel()!.querySelector('.blocks-basemap-panel__groups')).toBeNull()
        expect(basemapPanel()!.querySelectorAll('.blocks-basemap-panel__row')).toHaveLength(2)
        await unmount()
    })

    test('keeps children folded away until their chevron is used', async () => {
        const { container, unmount } = await mountBar([borders('mixed', 'on', 'off'), LABELS])
        await openBasemapPopover(container)

        const chevron = groupChevron('Borders')!
        expect(chevron.getAttribute('aria-expanded')).toBe('false')
        expect(childCheckbox('Countries')).toBeNull()
        // A group without children has nothing to unfold.
        expect(groupChevron('Labels')).toBeNull()

        await click(chevron)
        expect(chevron.getAttribute('aria-expanded')).toBe('true')
        expect(document.getElementById(chevron.getAttribute('aria-controls')!)).not.toBeNull()
        expect(childCheckbox('Countries')!.checked).toBe(true)
        expect(childCheckbox('States')!.checked).toBe(false)

        await click(chevron)
        expect(childCheckbox('Countries')).toBeNull()

        await unmount()
    })

    test('a group without children is switched as a whole, and the popover stays open', async () => {
        const toggled: Toggle[] = []
        const { container, unmount } = await mountBar(
            [LABELS, { id: 'Roads', name: 'Roads', state: 'off' }],
            toggled,
        )
        await openBasemapPopover(container)
        await click(groupSwitch('Labels'))
        await click(groupSwitch('Roads'))

        expect(toggled).toEqual([
            ['Labels', false],
            ['Roads', true],
        ])
        expect(basemapPanel()).not.toBeNull()

        await unmount()
    })

    test('switching a parent off hides the whole group in one call', async () => {
        const toggled: Toggle[] = []
        const { container, unmount } = await mountBar([borders('mixed', 'on', 'off')], toggled)
        await openBasemapPopover(container)
        await click(groupSwitch('Borders'))

        expect(toggled).toEqual([['Borders', false]])

        await unmount()
    })

    test('switching a parent on shows only the children that were showing', async () => {
        const toggled: Toggle[] = []
        const { container, report, unmount } = await mountBar(
            [borders('mixed', 'on', 'off', 'on')],
            toggled,
        )
        await report([borders('off', 'off', 'off', 'off')])
        await openBasemapPopover(container)
        await click(groupSwitch('Borders'))

        expect(toggled).toEqual([
            ['Borders/Countries', true],
            ['Borders/Counties', true],
        ])

        await unmount()
    })

    test('keeps the pick while the map reports after each call of a switch-on', async () => {
        // A fake map: applies each call, and reports its groups after each one
        // as the core emits after every request.
        const shown: Record<string, boolean> = {
            'Borders/Countries': true,
            'Borders/States': false,
            'Borders/Counties': true,
        }
        const toggled: Toggle[] = []
        const snapshots: BasemapGroup[][] = []
        const state = (on: boolean) => (on ? 'on' : 'off') as 'on' | 'off'
        const groupsNow = (): BasemapGroup[] => {
            const values = Object.values(shown)
            const parent = values.every(Boolean) ? 'on' : values.some(Boolean) ? 'mixed' : 'off'
            return [
                borders(
                    parent,
                    state(shown['Borders/Countries']),
                    state(shown['Borders/States']),
                    state(shown['Borders/Counties']),
                ),
            ]
        }
        const apply = ([id, visible]: Toggle) => {
            for (const key of Object.keys(shown)) {
                if (key === id || id === 'Borders') shown[key] = visible
            }
            snapshots.push(groupsNow())
        }
        const { container, report, unmount } = await mountBar(groupsNow(), toggled)
        const flush = async () => {
            toggled.splice(0).forEach(apply)
            for (const snapshot of snapshots.splice(0)) await report(snapshot)
        }
        await openBasemapPopover(container)

        await click(groupSwitch('Borders'))
        await flush()
        await click(groupSwitch('Borders'))
        const requested: Toggle[] = [...toggled]
        await flush()

        expect(requested).toEqual([
            ['Borders/Countries', true],
            ['Borders/Counties', true],
        ])
        expect(shown).toEqual({
            'Borders/Countries': true,
            'Borders/States': false,
            'Borders/Counties': true,
        })

        await unmount()
    })

    test('checking a child of an on parent shows or hides it on the map', async () => {
        const toggled: Toggle[] = []
        const { container, unmount } = await mountBar([borders('mixed', 'on', 'off')], toggled)
        await openBasemapPopover(container)
        await click(groupChevron('Borders')!)
        await click(childCheckbox('States')!)
        await click(childCheckbox('Countries')!)

        expect(toggled).toEqual([
            ['Borders/States', true],
            ['Borders/Countries', false],
        ])

        await unmount()
    })

    test('checking children of an off parent only edits what it will show', async () => {
        const toggled: Toggle[] = []
        const { container, report, unmount } = await mountBar(
            [borders('mixed', 'on', 'off')],
            toggled,
        )
        await report([borders('off', 'off', 'off')])
        await openBasemapPopover(container)
        await click(groupChevron('Borders')!)

        // The remembered pick shows, dimmed.
        expect(childCheckbox('Countries')!.checked).toBe(true)
        expect(childCheckbox('States')!.checked).toBe(false)
        expect(
            basemapPanel()!.querySelector('.blocks-basemap-panel__children--off'),
        ).not.toBeNull()

        await click(childCheckbox('Countries')!)
        await click(childCheckbox('States')!)
        expect(childCheckbox('Countries')!.checked).toBe(false)
        expect(childCheckbox('States')!.checked).toBe(true)
        expect(toggled).toEqual([])

        await click(groupSwitch('Borders'))
        expect(toggled).toEqual([['Borders/States', true]])

        await unmount()
    })

    test('remembers the pick while the popover is closed', async () => {
        const toggled: Toggle[] = []
        const { container, unmount } = await mountBar([borders('off', 'off', 'off')], toggled)
        await openBasemapPopover(container)
        await click(groupChevron('Borders')!)
        await click(childCheckbox('Countries')!)
        await click(childCheckbox('Counties')!)

        // Close, then reopen: the panel is built afresh.
        await openBasemapPopover(container)
        expect(basemapPanel()).toBeNull()
        await openBasemapPopover(container)
        await click(groupChevron('Borders')!)

        expect(childCheckbox('Countries')!.checked).toBe(false)
        expect(childCheckbox('States')!.checked).toBe(true)
        expect(childCheckbox('Counties')!.checked).toBe(false)

        await click(groupSwitch('Borders'))
        expect(toggled).toEqual([['Borders/States', true]])

        await unmount()
    })

    test('switching on a parent with nothing checked shows the whole group', async () => {
        const toggled: Toggle[] = []
        const { container, report, unmount } = await mountBar(
            [borders('mixed', 'on', 'off')],
            toggled,
        )
        await openBasemapPopover(container)
        await click(groupChevron('Borders')!)
        // Unchecking the last showing child leaves the group off on the map.
        await click(childCheckbox('Countries')!)
        await report([borders('off', 'off', 'off')])
        expect(groupSwitch('Borders').getAttribute('aria-checked')).toBe('false')
        expect(childCheckbox('Countries')!.checked).toBe(false)

        await click(groupSwitch('Borders'))
        expect(toggled).toEqual([
            ['Borders/Countries', false],
            ['Borders', true],
        ])

        await unmount()
    })

    test('follows changes made to an on parent from elsewhere', async () => {
        const toggled: Toggle[] = []
        const { container, report, unmount } = await mountBar(
            [borders('mixed', 'on', 'off')],
            toggled,
        )
        await report([borders('mixed', 'off', 'on')])
        await report([borders('off', 'off', 'off')])
        await openBasemapPopover(container)
        await click(groupSwitch('Borders'))

        expect(toggled).toEqual([['Borders/States', true]])

        await unmount()
    })
})

describe('MapControlBar basemap thumbnails', () => {
    const thumbs = () =>
        Array.from(document.body.querySelectorAll<HTMLImageElement>('.blocks-basemap-panel__thumb'))

    test('shows a style its thumbnail and draws nothing for a style without one', async () => {
        const { container, unmount } = await mount(
            <MapControlBar
                basemapStyles={[{ name: 'Light', thumbnail: 'Missions/M/Basemaps/light.png' }, { name: 'Dark' }]}
            />,
        )
        await openBasemapPopover(container)

        const rows = basemapPanel()!.querySelectorAll('.blocks-basemap-panel__row')
        expect(rows[0].querySelector('img')!.getAttribute('src')).toBe('Missions/M/Basemaps/light.png')
        expect(rows[1].querySelector('.blocks-basemap-panel__thumb')).toBeNull()

        await unmount()
    })

    test('drops a thumbnail that fails to load', async () => {
        const { container, unmount } = await mount(
            <MapControlBar basemapStyles={[{ name: 'Light', thumbnail: 'missing.png' }]} />,
        )
        await openBasemapPopover(container)
        await act(async () => {
            thumbs()[0].dispatchEvent(new Event('error'))
        })

        expect(thumbs()[0].hidden).toBe(true)

        await unmount()
    })
})
