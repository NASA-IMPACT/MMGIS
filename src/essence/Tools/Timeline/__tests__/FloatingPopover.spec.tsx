import React, { act, useRef } from 'react'
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { FloatingPopover } from '../lib/FloatingPopover'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true

const INNER_HEIGHT = 700

const Harness: React.FC<{
    placement: 'top' | 'bottom'
    anchorTop: number
}> = ({ placement, anchorTop }) => {
    const anchorRef = useRef<HTMLButtonElement>(null)
    return (
        <>
            <button
                ref={(el) => {
                    anchorRef.current = el
                    if (el) {
                        el.getBoundingClientRect = () =>
                            ({
                                top: anchorTop,
                                bottom: anchorTop + 24,
                                left: 600,
                                right: 624,
                                width: 24,
                                height: 24,
                            }) as DOMRect
                    }
                }}
            />
            <FloatingPopover
                anchorRef={anchorRef}
                isOpen
                placement={placement}
                offset={8}
            >
                <p>Help</p>
            </FloatingPopover>
        </>
    )
}

describe('FloatingPopover height cap', () => {
    let container: HTMLElement
    let root: Root

    beforeEach(() => {
        vi.stubGlobal('innerHeight', INNER_HEIGHT)
        container = document.createElement('div')
        document.body.appendChild(container)
        root = createRoot(container)
    })

    afterEach(() => {
        act(() => root.unmount())
        container.remove()
        vi.unstubAllGlobals()
    })

    const popover = () =>
        document.querySelector<HTMLElement>('.floating-popover-portal')!

    test.each([
        ['top', 400, '384px'], // more room above
        ['top', 60, '600px'], // more room below
        ['bottom', 400, ''], // other placements are uncapped
    ] as const)(
        '%s popover anchored at %i caps its height to "%s"',
        (placement, anchorTop, expected) => {
            act(() => {
                root.render(
                    <Harness placement={placement} anchorTop={anchorTop} />
                )
            })
            expect(popover().style.maxHeight).toBe(expected)
        }
    )
})
