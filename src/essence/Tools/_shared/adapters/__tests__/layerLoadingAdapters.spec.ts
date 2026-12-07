import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { mmgisGetLayerLoading, mmgisOnLayerLoadingChanged } from '../mmgisAPI'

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

describe('layer loading adapters', () => {
    test('asks for the layers that are loading', async () => {
        request.mockResolvedValue({ Flood_Days: true })
        expect(await mmgisGetLayerLoading()).toEqual({ Flood_Days: true })
        expect(request).toHaveBeenCalledWith('layers:getLoading', undefined)
    })

    test('resolves null against a core without the handler', async () => {
        ;(window as any).mmgisAPI.hasHandler = () => false
        expect(await mmgisGetLayerLoading()).toBeNull()
        expect(request).not.toHaveBeenCalled()
    })

    test('hands loading changes to the handler until cleaned up', () => {
        const cleanup = vi.fn()
        on.mockReturnValue(cleanup)
        const handler = vi.fn()
        const stop = mmgisOnLayerLoadingChanged(handler)
        expect(on).toHaveBeenCalledWith(
            'layers:loadingChanged',
            expect.any(Function),
        )

        const change = { layerName: 'Flood_Days', loading: true }
        on.mock.calls[0][1](change)
        expect(handler).toHaveBeenCalledWith(change)

        stop()
        expect(cleanup).toHaveBeenCalled()
    })
})
