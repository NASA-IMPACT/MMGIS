import type { LayerLoadSummary } from '../../types'

export const NO_DATA_IN_VIEW_MESSAGE =
    'No data in this view. Pan or zoom to where this layer has data.'

/**
 * What to say of a layer whose tiles all came back empty. A service that
 * answers every tile with something other than an image has nothing for the
 * selected time, wherever the map looks.
 */
export const describeNoData = (summary?: LayerLoadSummary | null): string => {
    const reasons = Object.keys(summary?.empty ?? {})
    return reasons.length > 0 && reasons.every((reason) => reason === 'non-image')
        ? 'No data at this time for this layer.'
        : NO_DATA_IN_VIEW_MESSAGE
}

const sum = (counts: Record<string, number>): number =>
    Object.values(counts).reduce((total, count) => total + count, 0)

const tiles = (count: number): string => `${count} ${count === 1 ? 'tile' : 'tiles'}`

/**
 * What a layer's requests have come to, in a sentence or two for the person
 * reading the layer list. Null without a summary, or with one that
 * counts nothing, for the caller to fall back on a general message.
 */
export const describeLoadSummary = (
    summary?: LayerLoadSummary | null,
): string | null => {
    if (!summary) return null
    const { loaded } = summary
    const empty = sum(summary.empty)
    const failed = sum(summary.failed)
    const total = loaded + empty + failed
    if (total === 0) return null

    if (failed === 0 && loaded === 0) return describeNoData(summary)

    // Status codes, with a request that got no response named in words. An
    // engine that cannot tell why a tile failed gives nothing to name.
    const reasons = Object.keys(summary.failed)
    const named = reasons
        .filter((reason) => reason !== 'unknown')
        .map((reason) => (reason === 'network' ? 'network error' : reason))
    const inBrackets = named.length > 0 ? ` (${named.join(', ')})` : ''
    if (loaded > 0)
        return [
            `Loaded ${tiles(loaded)}.`,
            empty > 0 ? `${empty} had no data.` : '',
            failed > 0 ? `${failed} failed${inBrackets}.` : '',
        ]
            .filter(Boolean)
            .join(' ')
    if (failed < total) return `${failed} of ${tiles(total)} failed${inBrackets}.`
    if (reasons.length > 1) return `All ${tiles(failed)} failed${inBrackets}.`

    const [reason] = reasons
    if (reason === 'unknown') return 'Tiles failed to load.'
    if (reason === 'network')
        return "The service couldn't be reached — a network error or a blocked request."
    if (reason === '429')
        return 'The service is limiting requests (429), even after retrying.'
    if (['502', '503', '504'].includes(reason))
        return `The service's gateway couldn't reach it (${reason}), even after retrying.`
    if (reason === '401' || reason === '403')
        return `The service refused access (${reason}).`
    return failed === 1
        ? `The data service returned an error (${reason}).`
        : `The data service returned an error (${reason}) for all ${failed} tiles.`
}
