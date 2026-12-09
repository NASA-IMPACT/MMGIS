import React, { act, useRef } from 'react'
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { FloatingPopover } from '../lib/FloatingPopover'

/**
 * A top popover is capped to whichever side of its anchor has more room, so
 * tall content scrolls inside it rather than being pushed over the anchor.
 * Other placements are left uncapped.
 */

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true

const INNER_HEIGHT = 700
const OFFSET = 8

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
                offset={OFFSET}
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

    test('a top popover low on the screen is capped to the room above', () => {
        act(() => {
            root.render(<Harness placement="top" anchorTop={400} />)
        })

        expect(popover().style.maxHeight).toBe(`${400 - OFFSET - 8}px`)
    })

    test('a top popover high on the screen is capped to the room below', () => {
        act(() => {
            root.render(<Harness placement="top" anchorTop={60} />)
        })

        expect(popover().style.maxHeight).toBe(
            `${INNER_HEIGHT - 84 - OFFSET - 8}px`
        )
    })

    test('a bottom popover is not capped', () => {
        act(() => {
            root.render(<Harness placement="bottom" anchorTop={400} />)
        })

        expect(popover().style.maxHeight).toBe('')
    })
})
