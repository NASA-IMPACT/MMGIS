import fs from 'fs'
import path from 'path'
import { test, expect, beforeEach, afterEach, vi } from 'vitest'
import { Layer as DeckLayer } from '@deck.gl/core'
import { _Tile2DHeader as Tile2DHeader } from '@deck.gl/geo-layers'
import { cacheControlForKey } from '../../scripts/lib/aws-provision.js'
import {
    resolveLatLng,
    resolveBounds,
    resolvePoint,
    resolvePadding,
    resolveLayerId,
    pickInfoToResult,
    buildDeckLayer,
    hexToRgba,
    isImageTileResponse,
    wmsLoadReporter,
    resolveMvtWorkerUrl,
} from '../../src/essence/Basics/MapEngines/Adapters/DeckGLHelpers.ts'

const tileResponse = (ok, status, contentType) => ({
    ok,
    status,
    headers: { get: () => contentType },
})

test.describe('DeckGLHelpers', () => {
    // deck.gl announces a WMS load only for the newest request, but an error
    // for any.
    test.describe('wmsLoadReporter', () => {
        test('passes over an error from a request older than one that loaded', () => {
            const report = vi.fn()
            const { onImageLoad, onImageLoadError } = wmsLoadReporter(report)
            const down = new Error('down')

            onImageLoadError(1, down)
            onImageLoad(3)
            onImageLoadError(2, down)
            expect(report.mock.calls).toEqual([[down], [null]])

            onImageLoadError(4, down)
            expect(report.mock.calls).toEqual([[down], [null], [down]])
        })
    })

    test.describe('resolveLatLng', () => {
        test('accepts [lat, lng] tuple', () => {
            expect(resolveLatLng([40, -120])).toEqual({ lat: 40, lng: -120 })
        })

        test('accepts {lat, lng} object', () => {
            expect(resolveLatLng({ lat: 40, lng: -120 })).toEqual({ lat: 40, lng: -120 })
        })
    })

    test.describe('resolveBounds', () => {
        test('accepts [[sw], [ne]] tuple and converts to [[lng, lat], [lng, lat]]', () => {
            const result = resolveBounds([[10, -20], [30, -10]])
            expect(result).toEqual([[-20, 10], [-10, 30]])
        })

        test('accepts {southWest, northEast} object', () => {
            const result = resolveBounds({
                southWest: { lat: 10, lng: -20 },
                northEast: { lat: 30, lng: -10 },
            })
            expect(result).toEqual([[-20, 10], [-10, 30]])
        })
    })

    test.describe('resolvePoint', () => {
        test('accepts [x, y] tuple', () => {
            expect(resolvePoint([100, 200])).toEqual({ x: 100, y: 200 })
        })

        test('accepts {x, y} object', () => {
            expect(resolvePoint({ x: 100, y: 200 })).toEqual({ x: 100, y: 200 })
        })
    })

    test.describe('resolvePadding', () => {
        test('returns 0 when undefined', () => {
            expect(resolvePadding(undefined)).toBe(0)
        })

        test('passes through a number', () => {
            expect(resolvePadding(20)).toBe(20)
        })

        test('converts [top, right, bottom, left] array to object', () => {
            expect(resolvePadding([10, 20, 30, 40])).toEqual({ top: 10, right: 20, bottom: 30, left: 40 })
        })

        test('passes through an object unchanged', () => {
            const pad = { top: 5, right: 10, bottom: 15, left: 20 }
            expect(resolvePadding(pad)).toEqual(pad)
        })
    })

    test.describe('resolveLayerId', () => {
        test('returns a string id as-is', () => {
            expect(resolveLayerId('my-layer')).toBe('my-layer')
        })

        test('extracts id from a layer object', () => {
            expect(resolveLayerId({ id: 'tile-layer-1' })).toBe('tile-layer-1')
        })
    })

    test.describe('pickInfoToResult', () => {
        test('returns {feature: null} when not picked', () => {
            expect(pickInfoToResult({ picked: false })).toEqual({ feature: null })
        })

        test('maps a picked PickingInfo to FeaturePickResult', () => {
            const info = {
                picked: true,
                coordinate: [-120, 40],
                object: { type: 'Feature', properties: { name: 'test' } },
                layer: { id: 'my-layer' },
                x: 100,
                y: 200,
            }
            const result = pickInfoToResult(info)
            expect(result.latlng).toEqual({ lat: 40, lng: -120 })
            expect(result.layerId).toBe('my-layer')
            expect(result.pixel).toEqual({ x: 100, y: 200 })
            expect(result.feature).toEqual(info.object)
        })

        test('handles missing layer id', () => {
            const info = {
                picked: true,
                coordinate: [0, 0],
                object: {},
                x: 0,
                y: 0,
            }
            const result = pickInfoToResult(info)
            expect(result.layerId).toBeUndefined()
        })
    })

    test.describe('isImageTileResponse', () => {
        test('accepts a response carrying image bytes', () => {
            expect(isImageTileResponse(tileResponse(true, 200, 'image/png'))).toBe(true)
            expect(isImageTileResponse(tileResponse(true, 200, 'image/jpeg;charset=binary'))).toBe(true)
            expect(isImageTileResponse(tileResponse(true, 200, 'IMAGE/PNG'))).toBe(true)
        })

        test('rejects an error body served with a 200, as tile servers do for a missing timestamp', () => {
            expect(isImageTileResponse(tileResponse(true, 200, 'text/html'))).toBe(false)
            expect(isImageTileResponse(tileResponse(true, 200, 'application/json'))).toBe(false)
        })

        test('rejects a failed request', () => {
            expect(isImageTileResponse(tileResponse(false, 404, 'image/png'))).toBe(false)
            expect(isImageTileResponse(tileResponse(false, 500, 'text/html'))).toBe(false)
        })

        test('rejects a response with no content type', () => {
            expect(isImageTileResponse(tileResponse(true, 200, null))).toBe(false)
        })
    })

    test.describe('resolveMvtWorkerUrl', () => {
        const workerPath = 'static/loaders/mvt@4.4.4/mvt-worker.js'

        test('resolves a relative public path against the page', () => {
            expect(
                resolveMvtWorkerUrl('./build/', workerPath, 'https://example.com/?mission=Air4US')
            ).toBe('https://example.com/build/static/loaders/mvt@4.4.4/mvt-worker.js')
        })

        test('keeps a path prefix the page is served under', () => {
            expect(
                resolveMvtWorkerUrl('./build/', workerPath, 'https://example.com/customer/dash/')
            ).toBe('https://example.com/customer/dash/build/static/loaders/mvt@4.4.4/mvt-worker.js')
        })

        test('resolves a rooted public path against the origin', () => {
            expect(
                resolveMvtWorkerUrl('/', workerPath, 'http://localhost:8889/?mission=Air4US')
            ).toBe('http://localhost:8889/static/loaders/mvt@4.4.4/mvt-worker.js')
        })

        test('is undefined without a public path, a worker path or a page', () => {
            expect(resolveMvtWorkerUrl(undefined, workerPath, 'https://example.com/')).toBeUndefined()
            expect(resolveMvtWorkerUrl('./build/', undefined, 'https://example.com/')).toBeUndefined()
            expect(resolveMvtWorkerUrl('./build/', workerPath, undefined)).toBeUndefined()
        })

        test('a published worker gets the short cache tier, not the immutable one', () => {
            // Its file name carries no content hash, so a fronting cache must
            // not hold it as immutable; the version in its path is what moves
            // an upgrade to a new URL.
            expect(cacheControlForKey(`build/${workerPath}`)).toBe('public, max-age=300')
        })

        test('the worker the build copies exists in the installed loader', () => {
            // The webpack config copies this file; a loaders.gl upgrade that
            // moves or renames it would otherwise drop the worker silently.
            const worker = path.join(
                __dirname,
                '../../node_modules/@loaders.gl/mvt/dist/mvt-worker.js'
            )
            expect(fs.existsSync(worker)).toBe(true)
        })
    })

    test.describe('buildDeckLayer', () => {
        test('throws for unsupported layer type', () => {
            expect(() => buildDeckLayer('id', { type: 'unsupported' })).toThrow(
                'buildDeckLayer: unsupported layer type "unsupported"'
            )
        })

        test('error message lists all supported canonical types', () => {
            let msg = ''
            try { buildDeckLayer('id', { type: 'bad' }) } catch (e) { msg = e.message }
            expect(msg).toContain('tile')
            expect(msg).toContain('vector')
            expect(msg).toContain('vectortile')
            expect(msg).toContain('scatterplot')
            expect(msg).toContain('tile3d')
            expect(msg).toContain('pointcloud')
        })

        test('creates a PointCloudLayer for pointcloud type', () => {
            const layer = buildDeckLayer('pc-1', { type: 'pointcloud', url: '/data/cloud.las' })
            expect(layer.id).toBe('pc-1')
        })

        test('creates a PointCloudLayer via PointCloudLayer alias', () => {
            const layer = buildDeckLayer('pc-2', { type: 'PointCloudLayer', url: '/data/cloud.las' })
            expect(layer.id).toBe('pc-2')
        })

        test('creates a TileLayer for tile type', () => {
            const layer = buildDeckLayer('tile-1', {
                type: 'tile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.png',
            })
            expect(layer.id).toBe('tile-1')
        })

        test('creates a TileLayer via TileLayer alias', () => {
            const layer = buildDeckLayer('tile-2', {
                type: 'TileLayer',
                url: 'https://example.com/tiles/{z}/{x}/{y}.png',
            })
            expect(layer.id).toBe('tile-2')
        })

        test.describe('missing tiles', () => {
            const tileLayer = () =>
                buildDeckLayer('tile-missing', {
                    type: 'tile',
                    url: 'https://example.com/tiles/{z}/{x}/{y}.png',
                })

            const tileProps = (data) => ({
                data,
                tile: {
                    index: { z: 1, x: 0, y: 0 },
                    bbox: { west: 0, south: 0, east: 10, north: 10 },
                },
            })

            test('renders nothing for a tile that carried no image', () => {
                const renderSubLayers = tileLayer().props.renderSubLayers
                expect(renderSubLayers(tileProps(null))).toBeNull()
                expect(renderSubLayers(tileProps(undefined))).toBeNull()
            })

            test('renders a BitmapLayer for a tile that decoded', () => {
                const image = { width: 256, height: 256 }
                const sublayer = tileLayer().props.renderSubLayers(tileProps(image))
                expect(sublayer).not.toBeNull()
                expect(sublayer.props.image).toBe(image)
            })

            test('reports tile failures through onTileError', () => {
                expect(typeof tileLayer().props.onTileError).toBe('function')
            })
        })

        test.describe('raster tile requests', () => {
            const TILE = 'https://example.com/tiles/1/0/0.png'
            const turnedAway = () => tileResponse(false, 503, 'text/plain')
            const png = () => ({
                ...tileResponse(true, 200, 'image/png'),
                blob: async () => new Blob(['x']),
            })
            const getTileData = (signal) =>
                buildDeckLayer('tile-retry', {
                    type: 'tile',
                    url: 'https://example.com/tiles/{z}/{x}/{y}.png',
                }).props.getTileData({ url: TILE, signal })

            beforeEach(() => {
                vi.useFakeTimers()
                vi.stubGlobal('createImageBitmap', vi.fn(async () => 'bitmap'))
            })
            afterEach(() => {
                vi.useRealTimers()
                vi.unstubAllGlobals()
            })

            test('a tile turned away once is asked for again and drawn', async () => {
                const fetch = vi.fn()
                    .mockResolvedValueOnce(turnedAway())
                    .mockResolvedValueOnce(png())
                vi.stubGlobal('fetch', fetch)
                const p = getTileData()
                await vi.advanceTimersByTimeAsync(1300)
                expect(await p).toBe('bitmap')
                expect(fetch).toHaveBeenCalledTimes(2)
            })

            test('a tile turned away every time rejects once the retries are spent', async () => {
                const fetch = vi.fn().mockImplementation(async () => turnedAway())
                vi.stubGlobal('fetch', fetch)
                let outcome = 'pending'
                const p = getTileData().then(
                    () => (outcome = 'resolved'),
                    (err) => (outcome = err.message)
                )
                // The shortest the three waits can be, with no jitter.
                await vi.advanceTimersByTimeAsync(16999)
                expect(outcome).toBe('pending')
                // The longest they can be, with full jitter.
                await vi.advanceTimersByTimeAsync(3500)
                await p
                expect(outcome).toBe('Tile request turned away (503)')
                expect(fetch).toHaveBeenCalledTimes(4)
                expect(createImageBitmap).not.toHaveBeenCalled()
            })

            test('a network failure that persists rejects with that failure', async () => {
                const err = new TypeError('Failed to fetch')
                vi.stubGlobal('fetch', vi.fn().mockRejectedValue(err))
                const settled = expect(getTileData()).rejects.toBe(err)
                await vi.advanceTimersByTimeAsync(21000)
                await settled
            })

            test('a missing tile draws as absent, with no retry and no error', async () => {
                const fetch = vi.fn().mockResolvedValue(tileResponse(false, 404, 'text/plain'))
                vi.stubGlobal('fetch', fetch)
                expect(await getTileData()).toBeNull()
                await vi.advanceTimersByTimeAsync(21000)
                expect(fetch).toHaveBeenCalledTimes(1)
            })

            test('a response that is not an image draws as absent, with no retry', async () => {
                const fetch = vi.fn().mockResolvedValue(tileResponse(true, 200, 'text/html'))
                vi.stubGlobal('fetch', fetch)
                expect(await getTileData()).toBeNull()
                await vi.advanceTimersByTimeAsync(21000)
                expect(fetch).toHaveBeenCalledTimes(1)
            })

            test('a tile aborted while waiting to retry is not requested again', async () => {
                const fetch = vi.fn().mockImplementation(async () => turnedAway())
                vi.stubGlobal('fetch', fetch)
                const ac = new AbortController()
                const settled = expect(getTileData(ac.signal)).rejects.toMatchObject({
                    name: 'AbortError',
                })
                await vi.advanceTimersByTimeAsync(500)
                ac.abort()
                await settled
                await vi.advanceTimersByTimeAsync(21000)
                expect(fetch).toHaveBeenCalledTimes(1)
                expect(fetch).toHaveBeenCalledWith(TILE, { signal: ac.signal })
            })

            test.describe('tracked by the caller', () => {
                let done
                let trackRequest
                const trackedLayer = () =>
                    buildDeckLayer('tile-tracked', {
                        type: 'tile',
                        url: 'https://example.com/tiles/{z}/{x}/{y}.png',
                        trackRequest,
                    })
                const trackedTile = (signal) =>
                    trackedLayer().props.getTileData({ url: TILE, signal })

                beforeEach(() => {
                    done = vi.fn()
                    trackRequest = vi.fn(() => done)
                })

                test('a request waiting to retry is still in flight', async () => {
                    vi.stubGlobal('fetch', vi.fn()
                        .mockResolvedValueOnce(turnedAway())
                        .mockResolvedValueOnce(png()))
                    const p = trackedTile()
                    await vi.advanceTimersByTimeAsync(500)
                    expect(done).not.toHaveBeenCalled()
                    await vi.advanceTimersByTimeAsync(800)
                    expect(await p).toBe('bitmap')
                    expect(trackRequest).toHaveBeenCalledTimes(1)
                    expect(done).toHaveBeenCalledTimes(1)
                })

                test.describe('settles with how the request ended', () => {
                    const settledWith = async (fetch, signal) => {
                        vi.stubGlobal('fetch', fetch)
                        const tile = Promise.resolve(trackedTile(signal)).catch(() => {})
                        await vi.advanceTimersByTimeAsync(30000)
                        await tile
                        return done.mock.calls
                    }
                    const answers = (response) => vi.fn().mockImplementation(async () => response())

                    test.each([
                        ['an image', png, ['ok']],
                        // Regional data has no tiles outside its coverage.
                        ['no tile there (404)', () => tileResponse(false, 404, 'text/plain'), ['empty', 404]],
                        ['no tile there (204)', () => tileResponse(true, 204, null), ['empty', 204]],
                        ['a page where a tile was asked for', () => tileResponse(true, 200, 'text/html'), ['empty', 'non-image']],
                        // Not retried and not an image, so it draws as absent.
                        ['a server error (500)', () => tileResponse(false, 500, 'text/html'), ['error', 500]],
                        ['a refusal (403)', () => tileResponse(false, 403, 'text/plain'), ['error', 403]],
                        ['a refusal that outlasts the retries (503)', turnedAway, ['error', 503]],
                    ])('%s', async (_name, response, outcome) => {
                        expect(await settledWith(answers(response))).toEqual([outcome])
                    })

                    test('a tile turned away once and then loaded is ok', async () => {
                        const fetch = vi.fn()
                            .mockResolvedValueOnce(turnedAway())
                            .mockResolvedValueOnce(png())
                        expect(await settledWith(fetch)).toEqual([['ok']])
                    })

                    test('a service that cannot be reached is an error', async () => {
                        const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
                        expect(await settledWith(fetch)).toEqual([
                            ['error', 'network'],
                        ])
                    })

                    test('an image the browser cannot decode is an error', async () => {
                        createImageBitmap.mockRejectedValue(new Error('bad image'))
                        expect(await settledWith(answers(png))).toEqual([['error']])
                    })

                    test.each([
                        ['an abort error', () => new DOMException('aborted', 'AbortError')],
                        ['whatever the fetch threw', () => new TypeError('Failed to fetch')],
                    ])('an aborted request has no outcome, given %s', async (_name, thrown) => {
                        const ac = new AbortController()
                        const fetch = vi.fn().mockImplementation(async () => {
                            ac.abort()
                            throw thrown()
                        })
                        expect(await settledWith(fetch, ac.signal)).toEqual([[]])
                    })
                })

                // deck.gl calls onViewportLoad with the tiles in view once
                // each has settled. A spell asks only for the tiles newly
                // needed, so the view is judged from all of them.
                test.describe('says whether the tiles in view hold data', () => {
                    const at = (x) => ({ x, y: 0, z: 1 })
                    let reportViewport
                    let props
                    const build = (nativeOptions) => {
                        reportViewport = vi.fn()
                        props = buildDeckLayer('tile-view', {
                            type: 'tile',
                            url: 'https://example.com/tiles/{z}/{x}/{y}.png',
                            reportViewport,
                            nativeOptions,
                        }).props
                    }
                    // Loads the tile at each x with the response given for it.
                    const load = async (responses) => {
                        for (const [x, response] of Object.entries(responses)) {
                            vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => response()))
                            const tile = Promise.resolve(
                                props.getTileData({ url: TILE, index: at(Number(x)) })
                            ).catch(() => {})
                            await vi.advanceTimersByTimeAsync(30000)
                            await tile
                        }
                    }
                    const view = (...xs) => props.onViewportLoad(xs.map((x) => ({ index: at(x) })))
                    const missing = () => tileResponse(false, 404, 'text/plain')
                    const broken = () => tileResponse(false, 500, 'text/plain')

                    test('none, where the service held nothing for any of them', async () => {
                        build()
                        await load({ 0: missing, 1: () => tileResponse(true, 204, null) })
                        view(0, 1)
                        expect(reportViewport.mock.calls).toEqual([[false]])
                    })

                    test('some, after a pan whose new tiles are empty beside ones with data', async () => {
                        build()
                        await load({ 0: png })
                        view(0)
                        await load({ 1: missing })
                        view(0, 1)
                        expect(reportViewport.mock.calls).toEqual([[true], [true]])
                    })

                    test('nothing either way where a tile failed and none loaded', async () => {
                        build()
                        await load({ 0: missing, 1: broken })
                        view(0, 1)
                        expect(reportViewport.mock.calls).toEqual([[null]])
                    })

                    test('nothing either way for tiles it has no outcome for', async () => {
                        build()
                        view(0)
                        view()
                        expect(reportViewport.mock.calls).toEqual([[null], [null]])
                    })

                    // deck.gl drops tiles on a reload without a word, so
                    // only the tiles last in view are remembered.
                    test('forgets a tile that has left the view', async () => {
                        build()
                        await load({ 0: png, 1: missing })
                        view(1)
                        view(0, 1)
                        expect(reportViewport.mock.calls).toEqual([[false], [null]])
                    })

                    test('calls the handler a caller passed of its own', async () => {
                        const native = { onViewportLoad: vi.fn() }
                        build(native)
                        const tiles = [{ index: at(0) }]
                        props.onViewportLoad(tiles)
                        expect(native.onViewportLoad).toHaveBeenCalledWith(tiles)
                        expect(reportViewport).toHaveBeenCalledTimes(1)
                    })

                    test('leaves a caller\'s handlers alone with nothing to report to', () => {
                        const onViewportLoad = vi.fn()
                        const layer = buildDeckLayer('tile-view', {
                            type: 'tile',
                            url: 'https://example.com/tiles/{z}/{x}/{y}.png',
                            nativeOptions: { onViewportLoad },
                        })
                        expect(layer.props.onViewportLoad).toBe(onViewportLoad)
                    })
                })

                // deck.gl aborts each loading tile of a layer that leaves its
                // layer list, which is how the engine switches a layer off.
                test('a request deck.gl aborts mid-retry is settled', async () => {
                    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => turnedAway()))
                    const tile = new Tile2DHeader({ x: 0, y: 0, z: 1 })
                    const onLoad = vi.fn()
                    const onError = vi.fn()
                    const loading = tile.loadData({
                        getData: ({ signal }) => trackedTile(signal),
                        requestScheduler: {
                            scheduleRequest: async () => ({ done() {} }),
                        },
                        onLoad,
                        onError,
                    })
                    await vi.advanceTimersByTimeAsync(500)
                    expect(trackRequest).toHaveBeenCalledTimes(1)
                    expect(done).not.toHaveBeenCalled()

                    tile.abort()
                    await loading

                    expect(done).toHaveBeenCalledTimes(1)
                    expect(onLoad).not.toHaveBeenCalled()
                    expect(onError).not.toHaveBeenCalled()
                })
            })
        })

        test('creates a GeoJsonLayer for vector type', () => {
            const layer = buildDeckLayer('vec-1', {
                type: 'vector',
                geojson: { type: 'FeatureCollection', features: [] },
            })
            expect(layer.id).toBe('vec-1')
        })

        test('creates a GeoJsonLayer via GeoJsonLayer alias', () => {
            const layer = buildDeckLayer('vec-2', {
                type: 'GeoJsonLayer',
                geojson: { type: 'FeatureCollection', features: [] },
            })
            expect(layer.id).toBe('vec-2')
        })

        test('creates an MVTLayer for vectortile type', () => {
            const layer = buildDeckLayer('mvt-1', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
            })
            expect(layer.id).toBe('mvt-1')
        })

        test.describe('vector tile requests', () => {
            const TILE = 'https://example.com/tiles/1/0/0.mvt'
            const turnedAway = () => tileResponse(false, 503, 'text/plain')
            const pbf = () => tileResponse(true, 200, 'application/x-protobuf')
            const mvtLayer = (nativeOptions) =>
                buildDeckLayer('mvt-retry', {
                    type: 'vectortile',
                    url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                    nativeOptions,
                })
            // What MVTLayer.getTileData hands the fetch prop for one tile.
            const tileContext = (signal, loadOptions = {}) => ({
                propName: 'data',
                layer: {},
                loadOptions: {
                    ...loadOptions,
                    core: { ...loadOptions.core, mimeType: 'application/x-protobuf' },
                    mvt: { shape: 'binary' },
                },
                signal,
            })
            // Stands in for deck.gl's default fetch, requesting the tile the
            // way loaders.gl picks its fetch: the top-level option first.
            const spyOnDefaultFetch = () =>
                vi
                    .spyOn(DeckLayer.defaultProps.fetch, 'value')
                    .mockImplementation((url, { loadOptions }) => {
                        const option = loadOptions.fetch ?? loadOptions.core?.fetch
                        return typeof option === 'function'
                            ? option(url)
                            : fetch(url, option)
                    })

            beforeEach(() => {
                vi.useFakeTimers()
            })
            afterEach(() => {
                vi.useRealTimers()
                vi.unstubAllGlobals()
                vi.restoreAllMocks()
            })

            test('a tile turned away once is asked for again and loaded', async () => {
                const defaultFetch = spyOnDefaultFetch()
                const ok = pbf()
                const fetch = vi.fn()
                    .mockResolvedValueOnce(turnedAway())
                    .mockResolvedValueOnce(ok)
                vi.stubGlobal('fetch', fetch)
                const signal = new AbortController().signal
                const p = mvtLayer().props.fetch(TILE, tileContext(signal))
                await vi.advanceTimersByTimeAsync(1300)
                expect(await p).toBe(ok)
                expect(fetch).toHaveBeenCalledTimes(2)
                expect(fetch).toHaveBeenLastCalledWith(TILE, { signal })
                // deck.gl's default would swap the function out for the signal.
                const [, context] = defaultFetch.mock.calls[0]
                expect('signal' in context).toBe(false)
                expect(context.loadOptions.mvt).toEqual({ shape: 'binary' })
                expect(context.loadOptions.core.mimeType).toBe('application/x-protobuf')
            })

            // A loader that parses on the calling thread, standing in for
            // the worker-backed MVTLoader.
            const byteCountLoader = {
                id: 'byte-count',
                name: 'Byte count',
                module: 'test',
                version: '1',
                extensions: ['mvt'],
                mimeTypes: ['application/x-protobuf'],
                binary: true,
                options: {},
                parse: async (arrayBuffer) => ({ bytes: arrayBuffer.byteLength }),
            }
            // A tile request through deck.gl's own default fetch and
            // loaders.gl, with nothing between them stubbed.
            const fetchThroughDeck = (signal) =>
                mvtLayer().props.fetch(TILE, {
                    ...tileContext(signal),
                    layer: {
                        context: { resourceManager: { contains: () => false } },
                        props: { loaders: [byteCountLoader] },
                    },
                })

            test('loaders.gl parses a tile that was turned away once', async () => {
                const fetch = vi.fn()
                    .mockResolvedValueOnce(new Response('busy', { status: 503 }))
                    .mockResolvedValueOnce(new Response('tile', { status: 200 }))
                vi.stubGlobal('fetch', fetch)
                const signal = new AbortController().signal
                const p = fetchThroughDeck(signal)
                await vi.advanceTimersByTimeAsync(1300)
                expect(await p).toEqual({ bytes: 4 })
                expect(fetch).toHaveBeenCalledTimes(2)
                expect(fetch).toHaveBeenLastCalledWith(TILE, { signal })
            })

            test('a tile turned away every time rejects once the retries are spent', async () => {
                const fetch = vi.fn().mockImplementation(
                    async () => new Response('busy', { status: 503 })
                )
                vi.stubGlobal('fetch', fetch)
                const settled = expect(
                    fetchThroughDeck(new AbortController().signal)
                ).rejects.toThrow('503')
                await vi.advanceTimersByTimeAsync(21000)
                await settled
                expect(fetch).toHaveBeenCalledTimes(4)
            })

            test('a tile aborted while waiting to retry is not requested again', async () => {
                spyOnDefaultFetch()
                const fetch = vi.fn().mockImplementation(async () => turnedAway())
                vi.stubGlobal('fetch', fetch)
                const ac = new AbortController()
                const settled = expect(
                    mvtLayer().props.fetch(TILE, tileContext(ac.signal))
                ).rejects.toMatchObject({ name: 'AbortError' })
                await vi.advanceTimersByTimeAsync(500)
                ac.abort()
                await settled
                await vi.advanceTimersByTimeAsync(21000)
                expect(fetch).toHaveBeenCalledTimes(1)
            })

            test.each([
                ['loadOptions.fetch', { fetch: { headers: { A: '1' } } }],
                ['loadOptions.core.fetch', { core: { fetch: { headers: { A: '1' } } } }],
            ])('headers set in %s go out on every attempt', async (_name, loadOptions) => {
                const defaultFetch = spyOnDefaultFetch()
                const fetch = vi.fn()
                    .mockResolvedValueOnce(turnedAway())
                    .mockResolvedValueOnce(pbf())
                vi.stubGlobal('fetch', fetch)
                const signal = new AbortController().signal
                const p = mvtLayer().props.fetch(TILE, tileContext(signal, loadOptions))
                await vi.advanceTimersByTimeAsync(1300)
                await p
                expect(fetch.mock.calls).toEqual([
                    [TILE, { headers: { A: '1' }, signal }],
                    [TILE, { headers: { A: '1' }, signal }],
                ])
                expect('fetch' in defaultFetch.mock.calls[0][1].loadOptions).toBe(false)
            })

            test("a fetch function in the loader options is left to deck.gl", async () => {
                const defaultFetch = vi
                    .spyOn(DeckLayer.defaultProps.fetch, 'value')
                    .mockResolvedValue('tile')
                const context = tileContext(new AbortController().signal, {
                    fetch: () => {},
                })
                await mvtLayer().props.fetch(TILE, context)
                expect(defaultFetch).toHaveBeenCalledTimes(1)
                expect(defaultFetch.mock.calls[0][1]).toBe(context)
            })

            test('the TileJSON request passes through unchanged', async () => {
                const defaultFetch = vi
                    .spyOn(DeckLayer.defaultProps.fetch, 'value')
                    .mockResolvedValue({ tiles: [] })
                const context = { propName: 'data', layer: {}, loaders: [] }
                const url = 'https://example.com/tiles.json'
                expect(await mvtLayer().props.fetch(url, context)).toEqual({ tiles: [] })
                expect(defaultFetch).toHaveBeenCalledTimes(1)
                expect(defaultFetch.mock.calls[0][0]).toBe(url)
                expect(defaultFetch.mock.calls[0][1]).toBe(context)
                expect(context).toEqual({ propName: 'data', layer: {}, loaders: [] })
            })

            test("a fetch prop in the native options replaces the retrying one", () => {
                const own = () => {}
                expect(mvtLayer({ fetch: own }).props.fetch).toBe(own)
            })

            // MVTLayer names the tile in the loader options it hands the fetch.
            test('says whether the tiles in view hold data, and calls a caller\'s own handler', async () => {
                spyOnDefaultFetch()
                const reportViewport = vi.fn()
                const onViewportLoad = vi.fn()
                const { props } = buildDeckLayer('mvt-view', {
                    type: 'vectortile',
                    url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                    reportViewport,
                    nativeOptions: { onViewportLoad },
                })
                const at = (x) => ({ x, y: 0, z: 1 })
                const load = async (x, response) => {
                    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => response()))
                    const context = tileContext()
                    context.loadOptions.mvt.tileIndex = at(x)
                    const tile = Promise.resolve(props.fetch(TILE, context)).catch(() => {})
                    await vi.advanceTimersByTimeAsync(30000)
                    await tile
                }
                const view = (...xs) => xs.map((x) => ({ index: at(x) }))

                await load(0, () => tileResponse(false, 404, 'text/plain'))
                await load(1, () => tileResponse(true, 204, null))
                props.onViewportLoad(view(0, 1))
                await load(2, pbf)
                props.onViewportLoad(view(1, 2))

                expect(reportViewport.mock.calls).toEqual([[false], [true]])
                expect(onViewportLoad).toHaveBeenCalledTimes(2)
            })

            test.describe('tracked by the caller', () => {
                let done
                let trackRequest
                const trackedFetch = (url, context) =>
                    buildDeckLayer('mvt-tracked', {
                        type: 'vectortile',
                        url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                        trackRequest,
                    }).props.fetch(url, context)

                beforeEach(() => {
                    done = vi.fn()
                    trackRequest = vi.fn(() => done)
                })

                test('a request waiting to retry is still in flight', async () => {
                    spyOnDefaultFetch()
                    const ok = pbf()
                    vi.stubGlobal('fetch', vi.fn()
                        .mockResolvedValueOnce(turnedAway())
                        .mockResolvedValueOnce(ok))
                    const p = trackedFetch(TILE, tileContext(new AbortController().signal))
                    expect(trackRequest).toHaveBeenCalledTimes(1)
                    await vi.advanceTimersByTimeAsync(500)
                    expect(done).not.toHaveBeenCalled()
                    await vi.advanceTimersByTimeAsync(800)
                    expect(await p).toBe(ok)
                    expect(trackRequest).toHaveBeenCalledTimes(1)
                    expect(done).toHaveBeenCalledTimes(1)
                })

                test.describe('settles with how the request ended', () => {
                    const settledWith = async (fetch, context) => {
                        spyOnDefaultFetch()
                        vi.stubGlobal('fetch', fetch)
                        const request = Promise.resolve(
                            trackedFetch(TILE, context ?? tileContext())
                        ).catch(() => {})
                        await vi.advanceTimersByTimeAsync(30000)
                        await request
                        return done.mock.calls
                    }
                    const answers = (response) => vi.fn().mockImplementation(async () => response())

                    test.each([
                        ['a tile', pbf, ['ok']],
                        // Regional data has no tiles outside its coverage.
                        ['no tile there (404)', () => tileResponse(false, 404, 'text/plain'), ['empty', 404]],
                        ['no tile there (204)', () => tileResponse(true, 204, null), ['empty', 204]],
                        ['a server error (500)', () => tileResponse(false, 500, 'text/plain'), ['error', 500]],
                        ['a refusal that outlasts the retries (503)', turnedAway, ['error', 503]],
                    ])('%s', async (_name, response, outcome) => {
                        expect(await settledWith(answers(response))).toEqual([outcome])
                    })

                    test('a tile turned away once and then loaded is ok', async () => {
                        const fetch = vi.fn()
                            .mockResolvedValueOnce(turnedAway())
                            .mockResolvedValueOnce(pbf())
                        expect(await settledWith(fetch)).toEqual([['ok']])
                    })

                    test('a service that cannot be reached is an error', async () => {
                        const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
                        expect(await settledWith(fetch)).toEqual([
                            ['error', 'network'],
                        ])
                    })

                    test('an aborted request has no outcome', async () => {
                        const ac = new AbortController()
                        const fetch = vi.fn().mockImplementation(async () => {
                            ac.abort()
                            throw new DOMException('aborted', 'AbortError')
                        })
                        expect(await settledWith(fetch, tileContext(ac.signal))).toEqual([[]])
                    })

                    // What MVTLayer hands the fetch prop for a TileJSON document.
                    const tileJson = { propName: 'data', layer: {}, loadOptions: {} }

                    test('a TileJSON that fails to load is an error', async () => {
                        const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
                        expect(await settledWith(fetch, tileJson)).toEqual([
                            ['error'],
                        ])
                    })

                    test('a TileJSON that loads leaves the verdict to the tiles', async () => {
                        expect(await settledWith(answers(pbf), tileJson)).toEqual([[]])
                    })
                })
            })
        })

        test('leaves the MVT worker to loaders.gl when there is no public path', () => {
            // Outside a webpack build there is nowhere the worker is served.
            const layer = buildDeckLayer('mvt-worker', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
            })
            expect(layer.props.loadOptions?.mvt?.workerUrl).toBeUndefined()
        })

        test.describe('in a build that serves the MVT worker', () => {
            // The two globals webpack defines; Vitest has neither.
            beforeEach(() => {
                globalThis.__webpack_public_path__ = './build/'
                globalThis.MVT_WORKER_PATH = 'static/loaders/mvt@4.4.4/mvt-worker.js'
            })
            afterEach(() => {
                delete globalThis.__webpack_public_path__
                delete globalThis.MVT_WORKER_PATH
            })

            const workerUrl = () =>
                new URL('./build/static/loaders/mvt@4.4.4/mvt-worker.js', document.baseURI).href
            const url = 'https://example.com/tiles/{z}/{x}/{y}.mvt'

            test('points the MVT layer at it', () => {
                const layer = buildDeckLayer('mvt-served', { type: 'vectortile', url })
                expect(layer.props.loadOptions.mvt.workerUrl).toBe(workerUrl())
            })

            test("keeps the worker when native options bring their own loader options", () => {
                const layer = buildDeckLayer('mvt-native', {
                    type: 'vectortile',
                    url,
                    nativeOptions: {
                        loadOptions: {
                            fetch: { headers: { Authorization: 'Bearer x' } },
                            mvt: { layers: ['smoke'] },
                        },
                    },
                })
                expect(layer.props.loadOptions).toEqual({
                    fetch: { headers: { Authorization: 'Bearer x' } },
                    mvt: { layers: ['smoke'], workerUrl: workerUrl() },
                })
            })

            test("lets native options choose their own worker", () => {
                const layer = buildDeckLayer('mvt-own-worker', {
                    type: 'vectortile',
                    url,
                    nativeOptions: {
                        loadOptions: { mvt: { workerUrl: 'https://example.com/mvt-worker.js' } },
                    },
                })
                expect(layer.props.loadOptions.mvt.workerUrl).toBe(
                    'https://example.com/mvt-worker.js'
                )
            })
        })

        test('creates an MVTLayer via MVTLayer alias', () => {
            const layer = buildDeckLayer('mvt-2', {
                type: 'MVTLayer',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
            })
            expect(layer.id).toBe('mvt-2')
        })

        test('hands the unique id key on to the MVT layer, which highlights by it', () => {
            const layer = buildDeckLayer('mvt-3', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                nativeOptions: { autoHighlight: true, uniqueIdProperty: 'fid' },
            })
            expect(layer.props.uniqueIdProperty).toBe('fid')
            expect(layer.props.autoHighlight).toBe(true)
        })

        test('gives vectortile points a pixel radius from style.radius', () => {
            const layer = buildDeckLayer('mvt-3', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { radius: 5 },
            })
            // Without these, MVT points inherit deck.gl's 1-metre default and
            // render sub-pixel at every practical zoom.
            expect(layer.props.getPointRadius).toBe(5)
            expect(layer.props.pointRadiusUnits).toBe('pixels')
        })

        test('reads vectortile point radius from style.radiusProp', () => {
            const layer = buildDeckLayer('mvt-4', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { radius: 5, radiusProp: 'size' },
            })
            expect(layer.props.getPointRadius({ properties: { size: 12 } })).toBe(12)
            // Falls back to style.radius when the feature lacks the property.
            expect(layer.props.getPointRadius({ properties: {} })).toBe(5)
        })

        test('reads vectortile line width from style.weightProp', () => {
            const layer = buildDeckLayer('mvt-5', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { weight: 2, weightProp: 'w' },
            })
            expect(layer.props.getLineWidth({ properties: { w: 7 } })).toBe(7)
            expect(layer.props.getLineWidth({ properties: {} })).toBe(2)
        })

        test('reads vectortile fill colour from style.fillColorProp', () => {
            const layer = buildDeckLayer('mvt-6', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { fillColor: '#000000', fillOpacity: 1, fillColorProp: 'c' },
            })
            expect(
                layer.props.getFillColor({ properties: { c: '#ff0000' } })
            ).toEqual([255, 0, 0, 255])
            expect(layer.props.getFillColor({ properties: {} })).toEqual([0, 0, 0, 255])
        })

        test('reads vectortile line colour from style.colorProp', () => {
            const layer = buildDeckLayer('mvt-7', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { color: '#000000', opacity: 1, colorProp: 'c' },
            })
            expect(
                layer.props.getLineColor({ properties: { c: '#00ff00' } })
            ).toEqual([0, 255, 0, 255])
        })

        test('reads vectortile opacities from their *Prop fields', () => {
            const layer = buildDeckLayer('mvt-8', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: {
                    fillColor: '#ff0000',
                    fillOpacityProp: 'fo',
                    color: '#0000ff',
                    opacityProp: 'o',
                },
            })
            expect(layer.props.getFillColor({ properties: { fo: 0.5 } })[3]).toBe(128)
            expect(layer.props.getLineColor({ properties: { o: 0.5 } })[3]).toBe(128)
        })

        test('keeps vectortile style accessors static when no *Prop is set', () => {
            const layer = buildDeckLayer('mvt-9', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { radius: 5, weight: 2 },
            })
            // Constants, not functions — deck.gl skips per-feature evaluation.
            expect(typeof layer.props.getPointRadius).toBe('number')
            expect(typeof layer.props.getLineWidth).toBe('number')
            expect(Array.isArray(layer.props.getFillColor)).toBe(true)
            expect(Array.isArray(layer.props.getLineColor)).toBe(true)
        })

        // Legend styling (issue #345): a legend's styleMatching entries colour
        // features from a property value, and the deck.gl engine has to honour
        // the same configuration the Leaflet vector path always has.
        const co2Ramp = [
            {
                styleMatching: true,
                propertyName: 'co2',
                propertyValue: '400',
                shape: 'continuous',
                color: '#000000',
            },
            {
                styleMatching: true,
                propertyName: 'co2',
                propertyValue: '440',
                shape: 'continuous',
                color: '#ffffff',
            },
        ]

        const rampedLayer = (id, type, extra = {}) =>
            buildDeckLayer(id, {
                type,
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                geojson: { type: 'FeatureCollection', features: [] },
                style: {
                    fillColor: '#00ff00',
                    fillOpacity: 1,
                    color: '#00ff00',
                    opacity: 1,
                    ...extra,
                },
                legend: co2Ramp,
            })

        test.each([['vectortile'], ['vector']])(
            'ramps %s fill and line colour across a numeric property',
            (type) => {
                const layer = rampedLayer(`legend-ramp-${type}`, type)
                const feature = { properties: { co2: 420 } }
                // Midway between the black and white stops. Interpolation
                // yields an rgb() string, which has to survive the conversion
                // to a deck.gl RGBA tuple.
                expect(layer.props.getFillColor(feature)).toEqual([128, 128, 128, 255])
                expect(layer.props.getLineColor(feature)).toEqual([128, 128, 128, 255])
            }
        )

        test.each([['vectortile'], ['vector']])(
            'clamps %s values outside the ramp to the end colours',
            (type) => {
                const layer = rampedLayer(`legend-clamp-${type}`, type)
                expect(layer.props.getFillColor({ properties: { co2: -50 } })).toEqual([0, 0, 0, 255])
                expect(layer.props.getFillColor({ properties: { co2: 9000 } })).toEqual([255, 255, 255, 255])
            }
        )

        test.each([['vectortile'], ['vector']])(
            'falls %s features off the ramp back to the fixed colour',
            (type) => {
                const layer = rampedLayer(`legend-fallback-${type}`, type)
                // Neither invisible nor black: the layer's own fillColor.
                expect(layer.props.getFillColor({ properties: {} })).toEqual([0, 255, 0, 255])
                expect(layer.props.getFillColor({ properties: { co2: 'high' } })).toEqual([0, 255, 0, 255])
                expect(layer.props.getLineColor({ properties: { co2: null } })).toEqual([0, 255, 0, 255])
            }
        )

        test('lets legend colours outrank the *Prop colours', () => {
            const layer = rampedLayer('legend-precedence', 'vectortile', {
                fillColorProp: 'c',
            })
            expect(
                layer.props.getFillColor({ properties: { co2: 400, c: '#ff0000' } })
            ).toEqual([0, 0, 0, 255])
            // With no ramp value the *Prop colour is still read.
            expect(
                layer.props.getFillColor({ properties: { c: '#ff0000' } })
            ).toEqual([255, 0, 0, 255])
        })

        test.describe('colorBy', () => {
            const colorBy = {
                mode: 'ranges',
                property: 'frp',
                ranges: [
                    { min: 0, color: '#ff0000' },
                    { min: 10, color: '#0000ff' },
                ],
            }

            test.each([['vectortile'], ['vector']])(
                'colours %s fills by value over legend rows and *Prop colours',
                (type) => {
                    const layer = rampedLayer(`colorby-${type}`, type, {
                        colorBy,
                        fillColorProp: 'c',
                    })
                    const feature = { properties: { frp: 12, co2: 400, c: '#ffffff' } }
                    expect(layer.props.getFillColor(feature)).toEqual([0, 0, 255, 255])
                    // The stroke is left alone without applyToStroke, legend rows included.
                    expect(layer.props.getLineColor(feature)).toEqual([0, 255, 0, 255])
                }
            )

            test('reads properties a geodataset tile packs into one string', () => {
                const layer = rampedLayer('colorby-packed', 'vectortile', { colorBy })
                const packed = { properties: { id: 1, properties: '{"frp": 3}' } }
                expect(layer.props.getFillColor(packed)).toEqual([255, 0, 0, 255])
            })

            test('decodes vector tiles as GeoJSON, and fingerprints the setting', () => {
                const layer = rampedLayer('colorby-binary', 'vectortile', { colorBy })
                expect(layer.props.binary).toBe(false)
                expect(layer.props.updateTriggers.getFillColor).toContain('#0000ff')
            })
        })

        test('keeps the layer opacity when a legend supplies the colour', () => {
            const layer = rampedLayer('legend-opacity', 'vectortile', {
                fillOpacity: 0.5,
            })
            expect(layer.props.getFillColor({ properties: { co2: 400 } })[3]).toBe(128)
        })

        test('applies a discrete legend by exact property value', () => {
            const layer = buildDeckLayer('legend-discrete', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { fillColor: '#00ff00', fillOpacity: 1 },
                legend: [
                    {
                        styleMatching: true,
                        propertyName: 'kind',
                        propertyValue: 'station',
                        color: '#ff0000',
                    },
                ],
            })
            expect(
                layer.props.getFillColor({ properties: { kind: 'station' } })
            ).toEqual([255, 0, 0, 255])
            expect(
                layer.props.getFillColor({ properties: { kind: 'buoy' } })
            ).toEqual([0, 255, 0, 255])
        })

        test('combines a legend colour with a per-feature opacityProp', () => {
            const layer = rampedLayer('legend-opacityprop', 'vectortile', {
                opacityProp: 'o',
            })
            const colour = layer.props.getLineColor({
                properties: { co2: 400, o: 0.5 },
            })
            // Legend supplies the hue, the property supplies the alpha.
            expect(colour).toEqual([0, 0, 0, 128])
        })

        test('leaves the fill on the fixed colour for a stroke-only legend', () => {
            const layer = buildDeckLayer('legend-stroke-only', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { fillColor: '#00ff00', fillOpacity: 1, color: '#00ff00', opacity: 1 },
                legend: co2Ramp.map(({ color, ...rest }) => ({
                    ...rest,
                    strokecolor: color,
                })),
            })
            const feature = { properties: { co2: 420 } }
            expect(layer.props.getLineColor(feature)).toEqual([128, 128, 128, 255])
            expect(layer.props.getFillColor(feature)).toEqual([0, 255, 0, 255])
        })

        // deck.gl decodes vector tiles into a binary form by default. Verified
        // against @loaders.gl/gis and deck.gl 9.3.7: a numeric property is
        // hoisted into one tile-wide typed array covering every feature, zero
        // filled where the feature never carried it, and merged wholesale into
        // the object accessors receive. Two polygons, only the first carrying
        // `ele`, come back as:
        //   {properties: {layerName: 'mountain_peak', name: 'Peak', ele: 3000}}
        //   {properties: {layerName: 'landcover', class: 'grass', ele: 0}}
        // The string properties kept alongside omit the key entirely and there
        // is no presence mask, so a missing measurement cannot be told from a
        // real zero. On a live OpenMapTiles layer that painted every polygon
        // with no `ele` in the ramp's lowest colour instead of the layer's
        // fixed colour. The fix is to stop asking for binary when it matters.
        test('decodes vector tiles as GeoJSON when a legend reads a property', () => {
            const layer = rampedLayer('legend-binary-off', 'vectortile')
            expect(layer.props.binary).toBe(false)
        })

        test.each([
            ['fillColorProp', { fillColorProp: 'c' }],
            ['fillOpacityProp', { fillOpacityProp: 'fo' }],
            ['colorProp', { colorProp: 'c' }],
            ['opacityProp', { opacityProp: 'o' }],
            ['weightProp', { weightProp: 'w' }],
            ['radiusProp', { radiusProp: 'r' }],
        ])('decodes as GeoJSON when %s reads a property', (_label, extra) => {
            // The same zero fill feeds every *Prop field, so a feature lacking
            // the property would read 0 - an invisible line width, a zero
            // radius - rather than falling back to the configured value.
            const layer = buildDeckLayer(`prop-binary-off-${_label}`, {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { fillColor: '#ff00ff', ...extra },
            })
            expect(layer.props.binary).toBe(false)
        })

        test('keeps binary decoding when no accessor reads a property', () => {
            const layer = buildDeckLayer('binary-kept', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { fillColor: '#ff00ff', radius: 5, weight: 2 },
                legend: [{ color: '#ff0000', value: 'Stations' }],
            })
            expect(layer.props.binary).toBe(true)
        })

        test('lets a buildDeckLayer caller override the tile decoding format', () => {
            // An adapter-internal channel: no makeLayer call site forwards
            // a layer's own nativeOptions, so a mission cannot reach it.
            const layer = rampedLayer('binary-override', 'vectortile')
            expect(layer.props.binary).toBe(false)
            const overridden = buildDeckLayer('binary-override-2', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { fillColor: '#ff00ff' },
                legend: co2Ramp,
                nativeOptions: { binary: true },
            })
            expect(overridden.props.binary).toBe(true)
        })

        test('falls back to the fixed colour when the property is truly absent', () => {
            // The shape binary:false produces: a real GeoJSON feature whose
            // properties simply have no `co2` key.
            const layer = rampedLayer('legend-absent-prop', 'vectortile')
            const feature = {
                type: 'Feature',
                properties: { class: 'grass', subclass: 'meadow' },
            }
            expect(layer.props.getFillColor(feature)).toEqual([0, 255, 0, 255])
        })

        test('still ramps a feature whose value is genuinely zero', () => {
            // The fix belongs at the decoding layer, not here: a real 0 is a
            // real measurement and must still take its place on the ramp.
            const layer = buildDeckLayer('legend-real-zero', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { fillColor: '#ff00ff', fillOpacity: 1 },
                legend: [
                    { ...co2Ramp[0], propertyValue: '0', color: '#000000' },
                    { ...co2Ramp[1], propertyValue: '100', color: '#ffffff' },
                ],
            })
            expect(
                layer.props.getFillColor({ properties: { co2: 0 } })
            ).toEqual([0, 0, 0, 255])
        })

        // A legend given as a `legend:` CSV path is fetched after its layer
        // has been built, and the rebuild that follows reaches deck.gl as an
        // update to a layer it already holds under that id — not a fresh one.
        // Two things have to survive that, and neither does by default:
        // `binary` is read once in MVTLayer.initializeState, and colour
        // attributes are regenerated only on a data change or an updateTrigger
        // whose value differs. Issue #345.
        test.describe('a legend that lands after the layer is built', () => {
            const lateLayer = (id, extra = {}) =>
                buildDeckLayer(id, {
                    type: 'vectortile',
                    url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                    style: { fillColor: '#00ff00', fillOpacity: 1 },
                    ...extra,
                })

            test('decodes as GeoJSON from the first build when one is configured', () => {
                // The decision has to come from the configuration, because the
                // legend itself is not here yet and the format never changes
                // after this.
                const layer = lateLayer('late-binary', { legendConfigured: true })
                expect(layer.props.binary).toBe(false)
            })

            test('costs a display-only legend the binary fast path', () => {
                // Known and accepted: a configured legend cannot be told from
                // a styling one until it arrives, and by then the format is
                // settled. Recorded here so the trade-off is not a surprise.
                const layer = lateLayer('late-binary-display', {
                    legendConfigured: true,
                    legend: [{ color: '#ff0000', value: 'Stations' }],
                })
                expect(layer.props.binary).toBe(false)
            })

            test('triggers a colour regeneration when the legend changes', () => {
                const without = lateLayer('late-trigger-none')
                const with_ = lateLayer('late-trigger-ramp', { legend: co2Ramp })
                // Different values, so deck.gl sees the trigger change and
                // re-runs the accessors over every tile already loaded.
                expect(with_.props.updateTriggers.getFillColor).not.toBe(
                    without.props.updateTriggers.getFillColor
                )
                expect(with_.props.updateTriggers.getLineColor).not.toBe(
                    without.props.updateTriggers.getLineColor
                )
            })

            test('leaves the trigger alone for an unchanged legend', () => {
                // Every refresh rebuilds the layer; only a legend that really
                // changed should cost a regeneration.
                const a = lateLayer('late-trigger-a', { legend: co2Ramp })
                const b = lateLayer('late-trigger-b', {
                    legend: co2Ramp.map((row) => ({ ...row })),
                })
                expect(a.props.updateTriggers.getFillColor).toBe(
                    b.props.updateTriggers.getFillColor
                )
            })

            test('keeps the triggers off the keys TileLayer reads as new data', () => {
                // `all` and `getTileData` make TileLayer refetch every tile
                // rather than restyle the ones it holds.
                const layer = lateLayer('late-trigger-keys', { legend: co2Ramp })
                expect(Object.keys(layer.props.updateTriggers).sort()).toEqual([
                    'getFillColor',
                    'getLineColor',
                ])
            })
        })

        test('keeps colour accessors static when the legend styles nothing', () => {
            const layer = buildDeckLayer('legend-none', {
                type: 'vectortile',
                url: 'https://example.com/tiles/{z}/{x}/{y}.mvt',
                style: { fillColor: '#00ff00' },
                // A plain display legend: no styleMatching entries.
                legend: [{ color: '#ff0000', value: 'Stations' }],
            })
            // Constants, not functions — deck.gl skips per-feature evaluation.
            expect(Array.isArray(layer.props.getFillColor)).toBe(true)
            expect(Array.isArray(layer.props.getLineColor)).toBe(true)
        })

        test('creates a ScatterplotLayer for scatterplot type', () => {
            const layer = buildDeckLayer('scatter-1', {
                type: 'scatterplot',
                data: [{ position: [0, 0] }],
            })
            expect(layer.id).toBe('scatter-1')
        })

        test('creates a ScatterplotLayer via ScatterplotLayer alias', () => {
            const layer = buildDeckLayer('scatter-2', {
                type: 'ScatterplotLayer',
                data: [{ position: [0, 0] }],
            })
            expect(layer.id).toBe('scatter-2')
        })

        test('creates a Tile3DLayer for tile3d type', () => {
            const layer = buildDeckLayer('t3d-1', {
                type: 'tile3d',
                url: 'https://example.com/tileset.json',
            })
            expect(layer.id).toBe('t3d-1')
        })

        test('creates a Tile3DLayer via Tile3DLayer alias', () => {
            const layer = buildDeckLayer('t3d-2', {
                type: 'Tile3DLayer',
                url: 'https://example.com/tileset.json',
            })
            expect(layer.id).toBe('t3d-2')
        })

        // Layer opacity is carried by the deck.gl `opacity` prop on every type,
        // so setLayerOpacity has a single prop to update after construction.
        test.each([
            ['tile', { url: 'https://example.com/{z}/{x}/{y}.png' }],
            ['vector', { geojson: { type: 'FeatureCollection', features: [] } }],
            ['vectortile', { url: 'https://example.com/{z}/{x}/{y}.mvt' }],
            ['scatterplot', { data: [{ position: [0, 0] }] }],
            ['tile3d', { url: 'https://example.com/tileset.json' }],
            ['pointcloud', { url: '/data/cloud.las' }],
        ])('%s layer carries the opacity prop', (type, options) => {
            const layer = buildDeckLayer(`op-${type}`, { type, opacity: 0.35, ...options })
            expect(layer.props.opacity).toBe(0.35)
        })

        test('opacity defaults to 1 when not supplied', () => {
            const layer = buildDeckLayer('op-default', {
                type: 'vector',
                geojson: { type: 'FeatureCollection', features: [] },
            })
            expect(layer.props.opacity).toBe(1)
        })

        test('vector layer opacity is independent of style.opacity', () => {
            // style.opacity is the configured stroke alpha; layer opacity is a
            // separate multiplier. Baking one into the other double-applies it.
            const layer = buildDeckLayer('op-vec-style', {
                type: 'vector',
                geojson: { type: 'FeatureCollection', features: [] },
                opacity: 0.5,
                style: { color: '#ff0000', opacity: 1 },
            })
            expect(layer.props.opacity).toBe(0.5)
            expect(layer.props.getLineColor).toEqual([255, 0, 0, 255])
        })
    })

    test.describe('depth against a terrain basemap', () => {
        // A basemap with 3D terrain writes the terrain into the depth buffer
        // deck.gl shares; a flat layer that depth-tests against it loses every
        // pixel the terrain stands in front of.
        const flat = { depthCompare: 'always', depthWriteEnabled: false }
        const url = 'https://example.com/{z}/{x}/{y}'

        test.each([
            ['raster tiles', { type: 'tile', url }],
            ['WMS', { type: 'tile', tileformat: 'wms', url: 'https://example.com/wms?LAYERS=a' }],
            ['GeoJSON', { type: 'vector', geojson: { type: 'FeatureCollection', features: [] } }],
            ['vector tiles', { type: 'vectortile', url }],
            ['point markers', { type: 'scatterplot', data: [] }],
        ])('%s ignore depth', (_, options) => {
            expect(buildDeckLayer('flat', options).props.parameters).toEqual(flat)
        })

        test.each([
            ['raised raster tiles', { type: 'tile', url, tileElevation: 1000 }],
            ['extruded GeoJSON', { type: 'vector', extruded: true, geojson: { type: 'FeatureCollection', features: [] } }],
            ['3D tiles', { type: 'tile3d', url: 'https://example.com/tileset.json' }],
            ['point clouds', { type: 'pointcloud', data: [] }],
        ])('%s keep the depth test', (_, options) => {
            expect(buildDeckLayer('solid', options).props.parameters).not.toEqual(flat)
        })

        test("a mission's native options still win", () => {
            const parameters = { depthCompare: 'less-equal' }
            const layer = buildDeckLayer('native', {
                type: 'vectortile',
                url,
                nativeOptions: { parameters },
            })
            expect(layer.props.parameters).toEqual(parameters)
        })
    })

    test.describe('hexToRgba', () => {
        test('parses #RRGGBB hex string', () => {
            expect(hexToRgba('#ff0000')).toEqual([255, 0, 0, 255])
        })

        test('parses #RGB shorthand hex string', () => {
            expect(hexToRgba('#f00')).toEqual([255, 0, 0, 255])
        })

        test('overrides alpha with opacity argument', () => {
            const [r, g, b, a] = hexToRgba('#ffffff', 0.5)
            expect(r).toBe(255)
            expect(g).toBe(255)
            expect(b).toBe(255)
            expect(a).toBeCloseTo(128, 0)
        })

        test('opacity 0 yields alpha 0', () => {
            const [, , , a] = hexToRgba('#ffffff', 0)
            expect(a).toBe(0)
        })

        test('opacity 1 yields alpha 255', () => {
            const [, , , a] = hexToRgba('#000000', 1)
            expect(a).toBe(255)
        })

        test('returns defaultColor for null input', () => {
            const fallback = [100, 150, 200, 255]
            expect(hexToRgba(null, undefined, fallback)).toEqual(fallback)
        })

        test('returns defaultColor for unparseable string', () => {
            const fallback = [1, 2, 3, 4]
            expect(hexToRgba('not-a-color', undefined, fallback)).toEqual(fallback)
        })

        test('uses default fallback [255,255,255,255] when none provided', () => {
            expect(hexToRgba(null)).toEqual([255, 255, 255, 255])
        })

        test('parses CSS named color "red"', () => {
            expect(hexToRgba('red')).toEqual([255, 0, 0, 255])
        })
    })
})
