import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import {
    mmgisGetLayerLoadStatus,
    mmgisOnLayerLoadStatusChanged,
    mmgisReloadLayer,
} from '../mmgisAPI'

const request = vi.fn()
const on = vi.fn()

beforeEach(() => {
    request.mockReset().mockResolvedValue(null)
    on.mockReset().mockReturnValue(() => {})
    ;(window as any).mmgisAPI = { request, on, hasHandler: () => true }
})

afterEach(() => {
    delete (window as any).mmgisAPI
})

describe('layer load status adapters', () => {
    test('asks for the load health of every layer', async () => {
        const answer = { Flood_Days: { status: 'error', message: 'Tile request failed' } }
        request.mockResolvedValue(answer)
        expect(await mmgisGetLayerLoadStatus()).toEqual(answer)
        expect(request).toHaveBeenCalledWith('layers:getLoadStatus', undefined)
    })

    test('resolves null against a core without the handler', async () => {
        ;(window as any).mmgisAPI.hasHandler = () => false
        expect(await mmgisGetLayerLoadStatus()).toBeNull()
        expect(request).not.toHaveBeenCalled()
    })

    test('asks core to reload a layer', async () => {
        request.mockResolvedValue(true)
        expect(await mmgisReloadLayer('Flood_Days')).toBe(true)
        expect(request).toHaveBeenCalledWith('layers:reload', 'Flood_Days')
    })

    test('resolves null for a reload against a core without the handler', async () => {
        ;(window as any).mmgisAPI.hasHandler = () => false
        expect(await mmgisReloadLayer('Flood_Days')).toBeNull()
        expect(request).not.toHaveBeenCalled()
    })

    test('hands load status changes to the handler until cleaned up', () => {
        const cleanup = vi.fn()
        on.mockReturnValue(cleanup)
        const handler = vi.fn()
        const stop = mmgisOnLayerLoadStatusChanged(handler)
        expect(on).toHaveBeenCalledWith(
            'layers:loadStatusChanged',
            expect.any(Function),
        )

        const change = { layerName: 'Flood_Days', status: 'ok', message: null }
        on.mock.calls[0][1](change)
        expect(handler).toHaveBeenCalledWith(change)

        stop()
        expect(cleanup).toHaveBeenCalled()
    })
})
