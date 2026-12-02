import { describe, test, expect } from 'vitest'
import { describeLoadSummary } from '../lib/geo/LayerStatusIndicator/describeLoadSummary'

const said = (loaded: number, empty = {}, failed = {}) =>
    describeLoadSummary({ loaded, empty, failed })

describe('describeLoadSummary', () => {
    test('has nothing to say without a summary, or with one that counts nothing', () => {
        expect(describeLoadSummary()).toBeNull()
        expect(describeLoadSummary(null)).toBeNull()
        expect(said(0)).toBeNull()
    })

    test('counts what loaded, and what had no data beside it', () => {
        expect(said(18)).toBe('Loaded 18 tiles.')
        expect(said(1)).toBe('Loaded 1 tile.')
        expect(said(18, { 404: 1, 204: 1 })).toBe('Loaded 18 tiles. 2 had no data.')
    })

    test('says where to look when the service held nothing for any tile', () => {
        expect(said(0, { 404: 3, 'non-image': 1 })).toBe(
            'No data in this view. Pan or zoom to where this layer has data.',
        )
    })

    // Something other than an image for every tile is the service having
    // nothing for the time, wherever the map looks.
    test('says the time has no data when every tile came back as no image', () => {
        expect(said(0, { 'non-image': 4 })).toBe('No data at this time for this layer.')
    })

    test.each([
        [{ 500: 12 }, 'The data service returned an error (500) for all 12 tiles.'],
        [{ 500: 1 }, 'The data service returned an error (500).'],
        [{ 429: 4 }, 'The service is limiting requests (429), even after retrying.'],
        [{ 502: 4 }, "The service's gateway couldn't reach it (502), even after retrying."],
        [{ 503: 4 }, "The service's gateway couldn't reach it (503), even after retrying."],
        [{ 504: 4 }, "The service's gateway couldn't reach it (504), even after retrying."],
        [{ 401: 4 }, 'The service refused access (401).'],
        [{ 403: 4 }, 'The service refused access (403).'],
        [
            { network: 4 },
            "The service couldn't be reached — a network error or a blocked request.",
        ],
        // An engine that cannot tell why its tiles failed.
        [{ unknown: 4 }, 'Tiles failed to load.'],
        [{ 500: 2, 503: 1 }, 'All 3 tiles failed (500, 503).'],
        [{ 500: 2, network: 1, unknown: 1 }, 'All 4 tiles failed (500, network error).'],
    ])('says why every tile failed: %j', (failed, sentence) => {
        expect(said(0, {}, failed)).toBe(sentence)
    })

    test('counts the failures beside what loaded', () => {
        expect(said(18, {}, { 500: 2 })).toBe('Loaded 18 tiles. 2 failed (500).')
        expect(said(18, { 404: 3 }, { 500: 1, network: 1 })).toBe(
            'Loaded 18 tiles. 3 had no data. 2 failed (500, network error).',
        )
        expect(said(2, {}, { unknown: 2 })).toBe('Loaded 2 tiles. 2 failed.')
    })

    test('counts the failures among tiles that otherwise had no data', () => {
        expect(said(0, { 404: 1 }, { 500: 1 })).toBe('1 of 2 tiles failed (500).')
        expect(said(0, { 404: 2 }, { unknown: 1 })).toBe('1 of 3 tiles failed.')
    })
})
