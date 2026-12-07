import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import {
    fetchWithRetry,
    isRetryableStatus,
    DEFAULT_RETRY_POLICY,
} from '../../src/essence/Basics/MapEngines/Adapters/fetchWithRetry.ts'

const res = (status) => ({ status, ok: status >= 200 && status < 300 })
const NO_JITTER = { delays: [100, 400, 1200], jitter: 0 }

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

describe('isRetryableStatus', () => {
    test.each([429, 502, 503, 504])('%i is retryable', (s) =>
        expect(isRetryableStatus(s)).toBe(true))
    test.each([200, 400, 403, 404, 500])('%i is not', (s) =>
        expect(isRetryableStatus(s)).toBe(false))
})

describe('fetchWithRetry', () => {
    test('retries a 503 and resolves with the later success', async () => {
        const fetch = vi.fn()
            .mockResolvedValueOnce(res(503))
            .mockResolvedValueOnce(res(200))
        vi.stubGlobal('fetch', fetch)
        const p = fetchWithRetry('u', undefined, NO_JITTER)
        await vi.advanceTimersByTimeAsync(99)
        expect(fetch).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect((await p).status).toBe(200)
        expect(fetch).toHaveBeenCalledTimes(2)
    })

    test('passes the url and init to every attempt', async () => {
        const fetch = vi.fn()
            .mockResolvedValueOnce(res(502))
            .mockResolvedValueOnce(res(200))
        vi.stubGlobal('fetch', fetch)
        const init = { headers: { A: '1' } }
        const p = fetchWithRetry('u', init, NO_JITTER)
        await vi.advanceTimersByTimeAsync(100)
        await p
        expect(fetch.mock.calls).toEqual([['u', init], ['u', init]])
    })

    test('does not retry a 404', async () => {
        const fetch = vi.fn().mockResolvedValue(res(404))
        vi.stubGlobal('fetch', fetch)
        expect((await fetchWithRetry('u', undefined, NO_JITTER)).status).toBe(404)
        expect(fetch).toHaveBeenCalledTimes(1)
    })

    test('retries a network error and rethrows it when retries run out', async () => {
        const err = new TypeError('Failed to fetch')
        const fetch = vi.fn().mockRejectedValue(err)
        vi.stubGlobal('fetch', fetch)
        const p = fetchWithRetry('u', undefined, NO_JITTER)
        const settled = expect(p).rejects.toBe(err)
        await vi.advanceTimersByTimeAsync(100 + 400 + 1200)
        await settled
        expect(fetch).toHaveBeenCalledTimes(4)
    })

    test('recovers from a network error once a response arrives', async () => {
        const fetch = vi.fn()
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))
            .mockResolvedValueOnce(res(200))
        vi.stubGlobal('fetch', fetch)
        const p = fetchWithRetry('u', undefined, NO_JITTER)
        await vi.advanceTimersByTimeAsync(100)
        expect((await p).status).toBe(200)
    })

    test('hands back the last retryable response when retries run out', async () => {
        const fetch = vi.fn().mockResolvedValue(res(429))
        vi.stubGlobal('fetch', fetch)
        const p = fetchWithRetry('u', undefined, NO_JITTER)
        await vi.advanceTimersByTimeAsync(1700)
        expect((await p).status).toBe(429)
        expect(fetch).toHaveBeenCalledTimes(4)
    })

    test('waits 1 s, 4 s, then 12 s by default, each stretched by jitter', async () => {
        vi.spyOn(Math, 'random').mockReturnValue(0.5)
        const fetch = vi.fn().mockResolvedValue(res(503))
        vi.stubGlobal('fetch', fetch)
        expect(DEFAULT_RETRY_POLICY).toEqual({ delays: [1000, 4000, 12000], jitter: 0.2 })
        const p = fetchWithRetry('u')
        // Half of the 20% jitter: 1100, 4400 and 13200 ms.
        for (const [ms, calls] of [[1100, 2], [4400, 3], [13200, 4]]) {
            await vi.advanceTimersByTimeAsync(ms - 1)
            expect(fetch).toHaveBeenCalledTimes(calls - 1)
            await vi.advanceTimersByTimeAsync(1)
            expect(fetch).toHaveBeenCalledTimes(calls)
        }
        expect((await p).status).toBe(503)
    })

    test('cancels the body of a response it drops, but not the one it returns', async () => {
        const dropped = { ...res(503), body: { cancel: vi.fn(async () => {}) } }
        const kept = { ...res(200), body: { cancel: vi.fn(async () => {}) } }
        vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce(dropped)
            .mockResolvedValueOnce(kept))
        const p = fetchWithRetry('u', undefined, NO_JITTER)
        await vi.advanceTimersByTimeAsync(0)
        expect(dropped.body.cancel).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(100)
        expect(await p).toBe(kept)
        expect(kept.body.cancel).not.toHaveBeenCalled()
    })

    test('an abort during a wait rejects at once and stops requesting', async () => {
        const fetch = vi.fn().mockResolvedValue(res(503))
        vi.stubGlobal('fetch', fetch)
        const ac = new AbortController()
        const p = fetchWithRetry('u', { signal: ac.signal }, NO_JITTER)
        const settled = expect(p).rejects.toMatchObject({ name: 'AbortError' })
        await vi.advanceTimersByTimeAsync(50)
        ac.abort()
        await settled
        await vi.advanceTimersByTimeAsync(5000)
        expect(fetch).toHaveBeenCalledTimes(1)
    })

    test('a signal aborted before the first request rejects without waiting', async () => {
        const fetch = vi.fn(async (url, init) => {
            if (init.signal.aborted) throw new DOMException('aborted', 'AbortError')
            return res(503)
        })
        vi.stubGlobal('fetch', fetch)
        const ac = new AbortController()
        ac.abort()
        await expect(
            fetchWithRetry('u', { signal: ac.signal }, NO_JITTER)
        ).rejects.toMatchObject({ name: 'AbortError' })
        expect(vi.getTimerCount()).toBe(0)
        await vi.advanceTimersByTimeAsync(5000)
        expect(fetch).toHaveBeenCalledTimes(1)
    })

    test('an abort landing as a retryable response arrives rejects before any wait', async () => {
        const ac = new AbortController()
        const fetch = vi.fn(async () => {
            ac.abort()
            return res(503)
        })
        vi.stubGlobal('fetch', fetch)
        await expect(
            fetchWithRetry('u', { signal: ac.signal }, NO_JITTER)
        ).rejects.toMatchObject({ name: 'AbortError' })
        expect(vi.getTimerCount()).toBe(0)
        await vi.advanceTimersByTimeAsync(5000)
        expect(fetch).toHaveBeenCalledTimes(1)
    })

    test('never retries an AbortError from fetch', async () => {
        const abort = new DOMException('aborted', 'AbortError')
        const fetch = vi.fn().mockRejectedValue(abort)
        vi.stubGlobal('fetch', fetch)
        await expect(fetchWithRetry('u', undefined, NO_JITTER)).rejects.toBe(abort)
        expect(fetch).toHaveBeenCalledTimes(1)
    })

    test('rethrows an error that is not a network failure without retrying', async () => {
        const err = new Error('bad init')
        const fetch = vi.fn().mockRejectedValue(err)
        vi.stubGlobal('fetch', fetch)
        await expect(fetchWithRetry('u', undefined, NO_JITTER)).rejects.toBe(err)
        expect(fetch).toHaveBeenCalledTimes(1)
    })
})
