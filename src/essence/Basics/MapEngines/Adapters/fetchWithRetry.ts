// fetch() that asks again, after growing waits, when a request was turned
// away for a reason that tends to pass: 429, 502, 503, 504, or a network
// failure with no response at all.

export interface RetryPolicy {
    /** Wait before each retry, in ms; its length is the retry count. */
    delays: number[]
    /** Fraction of each wait added at random, so requests don't retry in step. */
    jitter: number
}

// The last wait outlasts a CDN that caches an error response for ten seconds.
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
    delays: [1000, 4000, 12000],
    jitter: 0.2,
}

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504])

export function isRetryableStatus(status: number): boolean {
    return RETRYABLE_STATUSES.has(status)
}

const abortError = (): DOMException =>
    new DOMException('The request was aborted.', 'AbortError')

/** Resolves after `ms`, or rejects with an AbortError as soon as `signal` fires. */
function wait(ms: number, signal?: AbortSignal | null): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(abortError())
        const onAbort = () => {
            clearTimeout(timer)
            reject(abortError())
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        signal?.addEventListener('abort', onAbort, { once: true })
    })
}

/**
 * Resolves with the first response that is not retryable, or the last one once
 * the retries are spent. Rejects with the last network error if no response
 * came, and with an AbortError as soon as the request's signal fires.
 */
export async function fetchWithRetry(
    url: string,
    init?: RequestInit,
    policy: RetryPolicy = DEFAULT_RETRY_POLICY
): Promise<Response> {
    const signal = init?.signal
    for (let attempt = 0; ; attempt++) {
        const isLast = attempt >= policy.delays.length
        let response: Response | undefined
        try {
            response = await fetch(url, init)
        } catch (err) {
            // Only a network failure is worth another try; an abort is not one.
            if (isLast || !(err instanceof TypeError)) throw err
        }
        if (response) {
            if (isLast || !isRetryableStatus(response.status)) return response
            // Released unread, so the connection is free during the wait.
            response.body?.cancel().catch(() => {})
        }
        const base = policy.delays[attempt]
        await wait(base + base * policy.jitter * Math.random(), signal)
    }
}
