import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MapControlBar, resolveActionIcon } from './lib'
import type { ActionIcon, BasemapGroup, BasemapStyle } from './lib'
// The shared share-menu control (_shared/share) — same look
// and behaves identically wherever it's hosted. Importing the lib barrel also
// loads its (host-class-scoped) styles.
import { ShareMenu, resolveIncludeLegend } from '../_shared/share'
import { resolveAction } from '../_shared/actions/resolveAction'
import { resolveIconClass } from '../_shared/content/iconClass'
import { resolveMissionAssetUrl } from '../_shared/content/uploadKey'
import { useMMGISToolVars } from '../_shared/adapters/useMMGISToolVars'
import { useMMGISHandlerReady } from '../_shared/adapters/useMMGISHandlerReady'
import { mmgisGetMissionPath } from '../_shared/adapters/mmgisAPI'
import {
    copyShareLink,
    downloadSharePng,
    downloadSharePdf,
} from '../_shared/adapters/shareActions'
import { getBasemaps } from './adapters/getBasemaps'
import {
    selectBasemap,
    setBasemapGroupVisible,
    onBasemapGroupsChanged,
    zoomIn,
    zoomOut,
    subscribeToMap,
    drawOverlay,
    removeOverlay,
    showMeasureLabel,
    removeMeasureLabel,
    setCursor,
    flyToResult,
} from './adapters/handlers'

type ToolVars = {
    showBasemapSwitcher?: unknown
    showSearch?: unknown
    showMeasure?: unknown
    showZoom?: unknown
    showShare?: unknown
    includeLegend?: unknown
    actionButtonText?: unknown
    actionButtonLink?: unknown
    actionButtonIconSource?: unknown
    actionButtonIconUpload?: unknown
    actionButtonIconUrl?: unknown
    actionButtonIconMdi?: unknown
}

const COPIED_RESET_MS = 1800

// What the action button says when the mission configured neither text nor icon.
const ACTION_FALLBACK_LABEL = 'Analyze area'

const isFalsy = (v: unknown) =>
    v === false || v === 'false' || v === 0 || v === '0'

// A mission JSON field may hold any JSON type. Non-strings read as unset rather
// than being coerced, since the bar mounts with no error boundary.
const asText = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

/**
 * Points an uploaded icon at the file the mission serves: the upload field
 * stores a path relative to the mission directory. An absolute or root-relative
 * value is already complete and passes through.
 */
function withResolvedIcon(
    icon: ActionIcon | null,
    missionPath: string | null
): ActionIcon | null {
    if (icon?.kind !== 'image') return icon
    if (/^(https?:|data:|\/)/i.test(icon.src)) return icon
    return { kind: 'image', src: (missionPath || '') + icon.src }
}

export function MMGISMapControlAdapter() {
    const [basemapStyles, setBasemapStyles] = useState<BasemapStyle[]>([])
    const [activeBasemap, setActiveBasemap] = useState<BasemapStyle | null>(null)
    const [basemapGroups, setBasemapGroups] = useState<BasemapGroup[]>([])
    const [shareBusy, setShareBusy] = useState(false)
    const [shareCopied, setShareCopied] = useState(false)
    const copiedTimer = useRef<number | null>(null)
    const vars = useMMGISToolVars<ToolVars>('mapcontrol')
    // Shared with ShareExport's adapter — see _shared/share/resolveIncludeLegend.
    const includeLegend = resolveIncludeLegend(vars)

    // Uploaded icons are stored mission-relative, so drawing one needs the path.
    const [missionPath, setMissionPath] = useState<string | null>(null)
    const refreshMissionPath = useCallback(async () => {
        setMissionPath(await mmgisGetMissionPath())
    }, [])
    useMMGISHandlerReady('app:getMissionPath', refreshMissionPath)

    // Same handler pattern as MMGISShareExportAdapter, wired to the shared
    // share actions.
    useEffect(
        () => () => {
            if (copiedTimer.current) window.clearTimeout(copiedTimer.current)
        },
        []
    )
    const handleCopyLink = useCallback(async () => {
        try {
            await copyShareLink()
            setShareCopied(true)
            if (copiedTimer.current) window.clearTimeout(copiedTimer.current)
            copiedTimer.current = window.setTimeout(
                () => setShareCopied(false),
                COPIED_RESET_MS
            )
        } catch (err) {
            console.error('MapControl: copy link failed', err)
        }
    }, [])
    const handleDownloadPng = useCallback(async () => {
        setShareBusy(true)
        try {
            await downloadSharePng({ includeLegend })
        } catch (err) {
            console.error('MapControl: PNG download failed', err)
        } finally {
            setShareBusy(false)
        }
    }, [includeLegend])
    const handleDownloadPdf = useCallback(async () => {
        setShareBusy(true)
        try {
            await downloadSharePdf({ includeLegend })
        } catch (err) {
            console.error('MapControl: PDF download failed', err)
        } finally {
            setShareBusy(false)
        }
    }, [includeLegend])

    // Default ON; a saved false/0 disables the feature.
    const showBasemapSwitcher = !isFalsy(vars.showBasemapSwitcher)
    const showSearch = !isFalsy(vars.showSearch)
    const showMeasure = !isFalsy(vars.showMeasure)
    const showZoom = !isFalsy(vars.showZoom)
    const showShare = !isFalsy(vars.showShare)

    const actionLink = asText(vars.actionButtonLink)
    const actionText = asText(vars.actionButtonText)
    // Memoized so an unusable value warns once per config rather than per render.
    const actionIcon = useMemo(
        () =>
            withResolvedIcon(
                resolveActionIcon(
                    {
                        source: asText(vars.actionButtonIconSource),
                        upload: asText(vars.actionButtonIconUpload),
                        url: asText(vars.actionButtonIconUrl),
                        mdi: asText(vars.actionButtonIconMdi),
                    },
                    resolveIconClass
                ),
                missionPath
            ),
        [
            vars.actionButtonIconSource,
            vars.actionButtonIconUpload,
            vars.actionButtonIconUrl,
            vars.actionButtonIconMdi,
            missionPath,
        ]
    )

    const handleActionClick = useCallback(() => {
        resolveAction(actionLink)
    }, [actionLink])

    // Fetch once the map registers its basemap handlers. An empty style list
    // then means the mission genuinely has no basemap — not "not ready yet".
    const fetchBasemaps = useCallback(() => {
        getBasemaps().then(({ styles, active, groups }) => {
            setBasemapStyles(styles)
            setActiveBasemap(active)
            setBasemapGroups(groups)
        })
    }, [])
    useMMGISHandlerReady('map:getBasemapStyles', fetchBasemaps)

    // Thumbnails are stored like other uploads, often mission-relative.
    const resolvedBasemapStyles = useMemo(
        () =>
            basemapStyles.map((s) =>
                s.thumbnail
                    ? { ...s, thumbnail: resolveMissionAssetUrl(s.thumbnail, missionPath) }
                    : s
            ),
        [basemapStyles, missionPath]
    )

    const onSelectBasemap = useCallback((style: BasemapStyle) => {
        setActiveBasemap(style)
        selectBasemap(style)
    }, [])

    // Groups come only from the map's change event, so changes made by any
    // caller show too.
    useEffect(() => onBasemapGroupsChanged(setBasemapGroups), [])
    const onToggleBasemapGroup = useCallback((id: string, visible: boolean) => {
        setBasemapGroupVisible(id, visible)
    }, [])

    return (
        <MapControlBar
            basemapStyles={showBasemapSwitcher ? resolvedBasemapStyles : []}
            activeBasemap={showBasemapSwitcher ? activeBasemap : null}
            onSelectBasemap={showBasemapSwitcher ? onSelectBasemap : undefined}
            basemapGroups={showBasemapSwitcher ? basemapGroups : []}
            onToggleBasemapGroup={showBasemapSwitcher ? onToggleBasemapGroup : undefined}
            onZoomIn={showZoom ? zoomIn : undefined}
            onZoomOut={showZoom ? zoomOut : undefined}
            subscribeToMap={showMeasure ? subscribeToMap : undefined}
            onDrawOverlay={showMeasure ? drawOverlay : undefined}
            onRemoveOverlay={showMeasure ? removeOverlay : undefined}
            onShowMeasureLabel={showMeasure ? showMeasureLabel : undefined}
            onRemoveMeasureLabel={showMeasure ? removeMeasureLabel : undefined}
            onSetCursor={showMeasure ? setCursor : undefined}
            onSearchSelect={showSearch ? flyToResult : undefined}
            // A glyph names the action on its own; only a bare button needs
            // the fallback wording.
            actionLabel={
                actionText || (actionIcon ? undefined : ACTION_FALLBACK_LABEL)
            }
            actionIcon={actionIcon ?? undefined}
            onActionClick={actionLink ? handleActionClick : undefined}
            endSlot={
                showShare ? (
                    // shareExport-tool-host scopes the component's tokens;
                    // blocks-map-control__share gives the trigger the bar's
                    // icon-button surface and size.
                    <div className="shareExport-tool-host blocks-map-control__share">
                        <ShareMenu
                            formats={{ png: true, pdf: true }}
                            busy={shareBusy}
                            copied={shareCopied}
                            onCopyLink={handleCopyLink}
                            onDownloadPng={handleDownloadPng}
                            onDownloadPdf={handleDownloadPdf}
                        />
                    </div>
                ) : undefined
            }
        />
    )
}
