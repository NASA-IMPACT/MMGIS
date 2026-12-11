import React, { act } from 'react'
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'

/**
 * MMGIS stores every instant in UTC, so the picker must read and write UTC no
 * matter where the viewer sits.
 *
 * The process timezone is pinned to America/Los_Angeles, which sits behind UTC
 * all year, and is set inside a hoisted block so it lands before the component
 * and moment are imported. Without that pin these cases inherit whatever zone
 * the machine runs in: on a UTC host — the default for most CI images and
 * containers — local and UTC formatting are identical, and a picker that
 * handled dates entirely in local time would pass anyway. Under this zone such
 * a regression surfaces as a wrong day or a shifted clock.
 */
vi.hoisted(() => {
    process.env.TZ = 'America/Los_Angeles'
})

import { DateSelector } from '../lib/geo/DateSelector/DateSelector'
import moment from 'moment'
import { DayCalendar } from '../lib/geo/DateSelector/DayCalendar'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true

const START = new Date('2024-01-01T00:00:00Z')
const END = new Date('2024-12-31T23:59:00Z')

describe('DateSelector timezone', () => {
    let container: HTMLElement
    let root: Root

    beforeEach(() => {
        container = document.createElement('div')
        document.body.appendChild(container)
        root = createRoot(container)
    })

    afterEach(() => {
        act(() => root.unmount())
        container.remove()
    })

    const render = (selected: Date, timeMode: 'DAY' | 'HOUR') => {
        act(() => {
            root.render(
                <DateSelector
                    selectedDate={selected}
                    startTime={START}
                    endTime={END}
                    timeMode={timeMode}
                    onDateChange={() => {}}
                />,
            )
        })
    }

    const dateText = () =>
        container.querySelector('.date-text')?.textContent

    test('HOUR mode shows the UTC clock, not the local one', () => {
        render(new Date('2024-10-31T14:30:00Z'), 'HOUR')
        expect(dateText()).toBe('Oct 31, 2024, 14:30')
    })

    test('DAY mode shows the UTC day, not the local one', () => {
        // 02:00Z on Jan 1 is still Dec 31 in America/Los_Angeles.
        render(new Date('2024-01-01T02:00:00Z'), 'DAY')
        expect(dateText()).toBe('Jan 1, 2024')
    })
})

describe('DateSelector compare affordance', () => {
    let container: HTMLElement
    let root: Root

    beforeEach(() => {
        container = document.createElement('div')
        document.body.appendChild(container)
        root = createRoot(container)
    })

    afterEach(() => {
        act(() => root.unmount())
        container.remove()
    })

    const render = (onCompareClick?: () => void) => {
        act(() => {
            root.render(
                <DateSelector
                    selectedDate={new Date('2024-10-31T14:30:00Z')}
                    startTime={START}
                    endTime={END}
                    timeMode="HOUR"
                    onDateChange={() => {}}
                    onCompareClick={onCompareClick}
                />,
            )
        })
    }

    const compareButton = () =>
        container.querySelector<HTMLButtonElement>('.compare-date-button')

    test('stays hidden when no handler is supplied', () => {
        render()
        expect(compareButton()).toBeNull()
        expect(container.querySelector('.date-selector-divider')).toBeNull()
    })

    test('appears and reports clicks when a handler is supplied', () => {
        let clicks = 0
        render(() => { clicks += 1 })
        const button = compareButton()
        expect(button).not.toBeNull()
        act(() => { button!.click() })
        expect(clicks).toBe(1)
    })
})

/**
 * The display cases above only prove the read path. These drive the popover and
 * assert on the instant handed back, closing parse -> range clamp -> emit, where
 * a local-zone slip would otherwise be invisible: nothing on screen changes, the
 * timeline just moves to the wrong instant.
 */
describe('DateSelector round trip', () => {
    let container: HTMLElement
    let root: Root
    let committed: Date[]

    beforeEach(() => {
        container = document.createElement('div')
        document.body.appendChild(container)
        root = createRoot(container)
        committed = []
    })

    afterEach(() => {
        act(() => root.unmount())
        container.remove()
    })

    const render = (selected: Date, start = START, end = END) => {
        act(() => {
            root.render(
                <DateSelector
                    selectedDate={selected}
                    startTime={start}
                    endTime={end}
                    timeMode="HOUR"
                    onDateChange={(date) => committed.push(date)}
                />,
            )
        })
    }

    // FloatingPopover portals to document.body, so the popover's controls are
    // outside the render container.
    const openPopover = () => {
        act(() => {
            container
                .querySelector<HTMLButtonElement>('.date-selector-main-button')!
                .click()
        })
    }

    const timeInput = () =>
        document.body.querySelector<HTMLInputElement>('input[type="time"]')!

    const dayCell = (label: string) =>
        Array.from(
            document.body.querySelectorAll<HTMLButtonElement>(
                '.day-calendar-grid .day-calendar-cell',
            ),
        ).find((cell) => cell.textContent === label)!

    // React tracks the last value it wrote to an input, so assigning through the
    // prototype setter is what makes it see the change as a real one.
    const typeInto = (input: HTMLInputElement, value: string) => {
        const setter = Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            'value',
        )!.set!
        act(() => {
            setter.call(input, value)
            input.dispatchEvent(new Event('input', { bubbles: true }))
        })
    }

    test('a typed time commits that clock reading in UTC', () => {
        render(new Date('2024-10-31T14:30:00Z'))
        openPopover()
        typeInto(timeInput(), '09:15')
        expect(committed).toHaveLength(1)
        expect(committed[0].toISOString()).toBe('2024-10-31T09:15:00.000Z')
    })

    test('a picked day keeps the UTC clock and moves only the date', () => {
        render(new Date('2024-10-31T14:30:00Z'))
        openPopover()
        act(() => dayCell('15').click())
        expect(committed).toHaveLength(1)
        expect(committed[0].toISOString()).toBe('2024-10-15T14:30:00.000Z')
    })

    test('the highlighted day is the UTC day, not the local one', () => {
        // 02:00Z on Oct 16 is still Oct 15 in America/Los_Angeles.
        render(new Date('2024-10-16T02:00:00Z'))
        openPopover()
        const selected = document.body.querySelector(
            '.day-calendar-cell--selected',
        )
        expect(selected?.textContent).toBe('16')
    })

    test('a time before the range start clamps to the start instant', () => {
        // A range opening mid-day leaves the first day partly covered, so an
        // earlier clock reading on it snaps forward instead of being refused.
        const start = new Date('2024-03-10T12:00:00Z')
        render(new Date('2024-03-10T18:00:00Z'), start)
        openPopover()
        typeInto(timeInput(), '08:00')
        expect(committed).toHaveLength(1)
        expect(committed[0].toISOString()).toBe(start.toISOString())
    })
})

/**
 * The embedder here is controlled the way a real one is: it owns
 * `selectedDate`, feeds every pick back, and goes on passing the same
 * placeholder — which is what makes the wording's disappearance the
 * component's own doing.
 */
describe('DateSelector placeholder', () => {
    let container: HTMLElement
    let root: Root

    beforeEach(() => {
        container = document.createElement('div')
        document.body.appendChild(container)
        root = createRoot(container)
    })

    afterEach(() => {
        act(() => root.unmount())
        container.remove()
    })

    const render = (placeholder?: string) => {
        let selected = new Date('2024-10-31T00:00:00Z')
        const draw = () => {
            root.render(
                <DateSelector
                    selectedDate={selected}
                    startTime={START}
                    endTime={END}
                    timeMode="DAY"
                    placeholder={placeholder}
                    onDateChange={(date) => {
                        selected = date
                        draw()
                    }}
                />,
            )
        }
        act(draw)
    }

    const dateText = () => container.querySelector('.date-text')?.textContent

    const pickDay = (label: string) => {
        act(() => {
            container
                .querySelector<HTMLButtonElement>('.date-selector-main-button')!
                .click()
        })
        // The popover portals to document.body.
        act(() => {
            Array.from(
                document.body.querySelectorAll<HTMLButtonElement>(
                    '.day-calendar-grid .day-calendar-cell',
                ),
            )
                .find((cell) => cell.textContent === label)!
                .click()
        })
    }

    test('stands in for the date the component was seeded with', () => {
        render('Select date')
        expect(dateText()).toBe('Select date')
    })

    test('gives way to the date once the user picks one', () => {
        render('Select date')
        pickDay('15')
        expect(dateText()).toBe('Oct 15, 2024')
    })

    test('an empty placeholder is no placeholder, not a blank button', () => {
        render('')
        expect(dateText()).toBe('Oct 31, 2024')
    })

    test('the date shows when no placeholder is given', () => {
        render()
        expect(dateText()).toBe('Oct 31, 2024')
    })
})

describe('DateSelector display format', () => {
    let container: HTMLElement
    let root: Root

    beforeEach(() => {
        container = document.createElement('div')
        document.body.appendChild(container)
        root = createRoot(container)
    })

    afterEach(() => {
        act(() => root.unmount())
        container.remove()
    })

    test('a given format overrides the one the time mode picks', () => {
        act(() => {
            root.render(
                <DateSelector
                    selectedDate={new Date('2024-10-31T14:30:00Z')}
                    startTime={START}
                    endTime={END}
                    timeMode="YEAR"
                    dateFormat="MMM D, YYYY · HH:mm [UTC]"
                    onDateChange={() => {}}
                />,
            )
        })

        expect(container.querySelector('.date-text')?.textContent).toBe(
            'Oct 31, 2024 · 14:30 UTC',
        )
    })
})

describe('DateSelector Today', () => {
    let container: HTMLElement
    let root: Root
    let picked: Date[]

    beforeEach(() => {
        picked = []
        container = document.createElement('div')
        document.body.appendChild(container)
        root = createRoot(container)
    })

    afterEach(() => {
        act(() => root.unmount())
        container.remove()
        vi.useRealTimers()
    })

    const render = (withToday: boolean, onCompareClick?: () => void) => {
        act(() => {
            root.render(
                <DateSelector
                    selectedDate={new Date('2024-03-01T00:00:00Z')}
                    startTime={START}
                    endTime={END}
                    timeMode="HOUR"
                    onTodayClick={
                        withToday ? (date) => picked.push(date) : undefined
                    }
                    onDateChange={() => {}}
                    onCompareClick={onCompareClick}
                />,
            )
        })
    }

    const todayButton = () =>
        container.querySelector<HTMLButtonElement>('.today-button')

    test('stays hidden unless asked for', () => {
        render(false)
        expect(todayButton()).toBeNull()
    })

    test('sits between the date and the compare action', () => {
        render(true, () => {})
        const actions = Array.from(
            container.querySelectorAll('.date-selector-action'),
        ).map((button) => button.textContent)
        expect(actions).toEqual(['Today', 'Compare date'])
    })

    test('moves to the current UTC minute', () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(new Date('2024-10-31T14:30:42.500Z'))
        render(true)

        act(() => {
            todayButton()!.click()
        })

        expect(picked.map((date) => date.toISOString())).toEqual([
            '2024-10-31T14:30:00.000Z',
        ])
    })

    test('is disabled while now is outside the range', () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(new Date('2026-09-22T00:00:30Z'))
        render(true)

        expect(todayButton()!.disabled).toBe(true)
    })

    test('does nothing when the clock has passed the range since it rendered', () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(new Date('2024-12-31T23:58:30Z'))
        render(true)
        expect(todayButton()!.disabled).toBe(false)

        vi.setSystemTime(new Date('2025-01-01T00:00:30Z'))
        act(() => {
            todayButton()!.click()
        })

        expect(picked).toEqual([])
    })
})

describe('DayCalendar month dropdown', () => {
    let container: HTMLElement
    let root: Root

    beforeEach(() => {
        container = document.createElement('div')
        document.body.appendChild(container)
        root = createRoot(container)
    })

    afterEach(() => {
        act(() => root.unmount())
        container.remove()
    })

    const render = () => {
        act(() => {
            root.render(
                <DayCalendar
                    value={new Date('2024-06-15T00:00:00Z')}
                    startTime={new Date('2024-03-15T00:00:00Z')}
                    endTime={new Date('2024-10-10T00:00:00Z')}
                    onSelect={() => {}}
                />,
            )
        })
    }

    const monthSelect = () =>
        container.querySelector<HTMLSelectElement>('select[aria-label="Month"]')!

    test('lists every month, with those outside the range disabled', () => {
        render()

        const options = Array.from(monthSelect().options)
        expect(options.map((option) => option.textContent)).toEqual(
            moment.monthsShort(),
        )
        expect(
            options.filter((option) => option.disabled).map((o) => o.textContent),
        ).toEqual(['Jan', 'Feb', 'Nov', 'Dec'])
        expect(monthSelect().value).toBe('5')
    })

    test('picking a month shows its days', () => {
        render()

        act(() => {
            monthSelect().value = '8'
            monthSelect().dispatchEvent(new Event('change', { bubbles: true }))
        })

        expect(monthSelect().value).toBe('8')
        expect(container.querySelectorAll('.day-calendar-cell')).toHaveLength(30)
    })
})

describe('DayCalendar month steppers', () => {
    let container: HTMLElement
    let root: Root

    beforeEach(() => {
        container = document.createElement('div')
        document.body.appendChild(container)
        root = createRoot(container)
    })

    afterEach(() => {
        act(() => root.unmount())
        container.remove()
    })

    const render = (value: string) => {
        act(() => {
            root.render(
                <DayCalendar
                    value={new Date(value)}
                    startTime={new Date('2023-06-01T00:00:00Z')}
                    endTime={new Date('2025-06-30T00:00:00Z')}
                    onSelect={() => {}}
                />,
            )
        })
    }

    const shown = () => ({
        month: container.querySelector<HTMLSelectElement>(
            'select[aria-label="Month"]',
        )!.value,
        year: container.querySelector<HTMLInputElement>(
            'input[aria-label="Year"]',
        )!.value,
    })

    const step = (label: string) => {
        act(() => {
            container
                .querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
                .click()
        })
    }

    test('stepping past December moves into January of the next year', () => {
        render('2024-12-10T00:00:00Z')
        step('Next month')
        expect(shown()).toEqual({ month: '0', year: '2025' })
    })

    test('stepping before January moves into December of the previous year', () => {
        render('2024-01-10T00:00:00Z')
        step('Previous month')
        expect(shown()).toEqual({ month: '11', year: '2023' })
    })

    test('stops at the edge of the range', () => {
        render('2025-06-10T00:00:00Z')
        const next = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Next month"]',
        )!
        expect(next.disabled).toBe(true)
    })
})
