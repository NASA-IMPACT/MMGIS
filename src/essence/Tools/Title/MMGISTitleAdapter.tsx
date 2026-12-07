import React from 'react'
import { useCallback, useState } from 'react'
import { Title } from './lib'
import {
    mmgisGetMissionPath,
    mmgisRequest,
} from '../_shared/adapters/mmgisAPI'
import { useMMGISHandlerReady } from '../_shared/adapters/useMMGISHandlerReady'
import { resolveAction } from '../_shared/actions/resolveAction'
import { resolveMissionAssetUrl } from '../_shared/content/uploadKey'

const PLUGIN_ID = 'title'
const DEFAULT_TITLE = 'MMGIS'
const DEFAULT_ICON = 'mdi mdi-earth mdi-24px'

/**
 * The logo link becomes an anchor href, so anything other than an absolute
 * http(s) URL (e.g. a `javascript:` URL) is dropped rather than rendered.
 */
const toExternalUrl = (link?: unknown): string | null => {
    const trimmed = typeof link === 'string' ? link.trim() : ''
    return /^https?:\/\//i.test(trimmed) ? trimmed : null
}

/** Raw mission branding from the 'app:getBranding' bus provider. */
type Branding = {
    pagename?: string | null
    mission?: string | null
    name?: string | null
    logoUrl?: string | null
}

/** Title tool variables from 'tool:getVars'. */
type TitleToolVars = {
    icon?: string
    showLogo?: boolean
    showTitleText?: boolean
    logoLink?: string
    tagText?: string
    actionButtonText?: string
    actionButtonLink?: string
}

type TitleState = {
    titleText: string
    logoUrl: string | null
    iconClass: string
    showLogo: boolean
    showTitleText: boolean
    logoLink: string | null
    tagText: string
    actionButtonText: string
    actionButtonLink: string
}

const INITIAL_STATE: TitleState = {
    titleText: DEFAULT_TITLE,
    logoUrl: null,
    iconClass: DEFAULT_ICON,
    showLogo: true,
    showTitleText: true,
    logoLink: null,
    tagText: '',
    actionButtonText: '',
    actionButtonLink: '',
}

/**
 * Bridges MMGIS state to the portable <Title> component. Reads mission branding
 * and tool variables over the mmgisAPI bus, resolves the display props (the
 * title fallback order lives here, not in the core provider), and hands the
 * action button's configured link off to resolveAction.
 *
 * The branding logo is stored either as a URL or as an uploaded image's path
 * (mission-relative on disk, an "assets/..." key in lean mode), so it goes
 * through resolveMissionAssetUrl before reaching <img src>.
 */
export function MMGISTitleAdapter() {
    const [state, setState] = useState<TitleState>(INITIAL_STATE)

    const refresh = useCallback(async () => {
        try {
            const [branding, vars, missionPath] = await Promise.all([
                mmgisRequest<Branding>('app:getBranding'),
                mmgisRequest<TitleToolVars>('tool:getVars', PLUGIN_ID),
                mmgisGetMissionPath().catch(() => null),
            ])
            const b = branding || {}
            const v = vars || {}
            setState({
                titleText:
                    b.pagename || b.mission || b.name || DEFAULT_TITLE,
                logoUrl: resolveMissionAssetUrl(b.logoUrl, missionPath) || null,
                iconClass: v.icon || DEFAULT_ICON,
                showLogo: v.showLogo !== false,
                showTitleText: v.showTitleText !== false,
                logoLink: toExternalUrl(v.logoLink),
                tagText:
                    typeof v.tagText === 'string' ? v.tagText.trim() : '',
                actionButtonText: v.actionButtonText || '',
                actionButtonLink: v.actionButtonLink || '',
            })
        } catch (err) {
            console.error('Title: refresh failed', err)
        }
    }, [])

    // 'tool:getVars' / 'app:getBranding' are registered together by
    // Layers_.fina() during mission load. Wait for readiness before the first
    // fetch, otherwise the adapter mounts to defaults and never recovers.
    useMMGISHandlerReady('tool:getVars', refresh)

    const handleActionClick = useCallback(() => {
        resolveAction(state.actionButtonLink)
    }, [state.actionButtonLink])

    return (
        <Title
            titleText={state.titleText}
            logoUrl={state.logoUrl}
            iconClass={state.iconClass}
            showLogo={state.showLogo}
            showTitleText={state.showTitleText}
            logoLink={state.logoLink}
            tagText={state.tagText}
            showAction={!!state.actionButtonLink}
            actionLabel={state.actionButtonText}
            actionTitle={state.actionButtonLink}
            onActionClick={handleActionClick}
        />
    )
}
