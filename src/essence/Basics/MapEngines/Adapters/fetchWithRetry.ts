/**
 * fetch() that asks again when a request was turned away for a reason that
 * tends to pass: rate limiting (429), a gateway that could not reach or wait
 * for its backend (502, 503, 504), or a failure with no response at all. The
 * last case covers a gateway rejection that carries no CORS headers, which
 * the browser reports as a bare network error.
 *
 * Waits grow between attempts. The default schedule's final wait outlasts a
 * CDN that holds an error response for ten seconds per URL, so the last
 * attempt reaches the origin rather than the cached failure.
 */

export interface RetryPolicy {
    /** Wait before each retry, in ms; its length is the retry count. */
    delays: number[]
    /** Fraction of each wait added at random, so requests don't retry in step. */
    jitter: number
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
    delays: [1000, 4000, 12000],
    jitter: 0.2,
}

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504])

export function isRetryableStatus(status: number): boolean {
    return RETRYABLE_STATUSES.has(status)
}

const isAbortError = (err: unknown): boolean =>
    (err as { name?: string } | null)?.name === 'AbortError'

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
 * Resolves with the first response that is not retryable, or with the last
 * response once the retries are spent: callers decide what a failed response
 * means for them. Rejects with the last network error if the final attempt
 * got no response, and with an AbortError the moment the request's signal
 * fires.
 */
export async function fetchWithRetry(
    url: string,
    init?: RequestInit,
    policy: RetryPolicy = DEFAULT_RETRY_POLICY
): Promise<Response> {
    const signal = init?.signal
    for (let attempt = 0; ; attempt++) {
        const isLast = attempt >= policy.delays.length
        try {
            const response = await fetch(url, init)
            if (isLast || !isRetryableStatus(response.status)) return response
            // Released unread, so the connection is free during the wait.
            response.body?.cancel().catch(() => {})
        } catch (err) {
            if (isLast || isAbortError(err) || !(err instanceof TypeError)) throw err
        }
        const base = policy.delays[attempt]
        await wait(base + base * policy.jitter * Math.random(), signal)
    }
}
