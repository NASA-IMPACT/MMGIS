import type { BasemapGroup } from '../types'

/**
 * The children picked to show in each parent group, by parent id. The pick
 * outlives the parent being switched off, which is what lets switching it back
 * on restore the same children. A parent with no entry has every child picked.
 */
export type BasemapGroupSelection = Record<string, string[]>

/** One `(id, visible)` request for the map. */
export type BasemapGroupCall = [id: string, visible: boolean]

/** A group counts as on while any of its layers shows. */
export const isGroupOn = (group: BasemapGroup) => group.state !== 'off'

/** The picked children of a group, limited to the children it has. */
export function selectedChildIds(
    group: BasemapGroup,
    selection: BasemapGroupSelection,
): string[] {
    const ids = (group.children ?? []).map((child) => child.id)
    const picked = selection[group.id]
    return picked ? ids.filter((id) => picked.includes(id)) : ids
}

/**
 * Brings the selection in line with the map: a parent that is on has exactly
 * its showing children picked, so a change made anywhere else is followed. A
 * parent that is off keeps its remembered pick. Returns the same object when
 * nothing differs.
 */
export function syncSelection(
    selection: BasemapGroupSelection,
    groups: BasemapGroup[],
): BasemapGroupSelection {
    let next = selection
    for (const group of groups) {
        if (!group.children || !isGroupOn(group)) continue
        const showing = group.children
            .filter((child) => child.state !== 'off')
            .map((child) => child.id)
        const current = selection[group.id]
        const same =
            current?.length === showing.length &&
            showing.every((id) => current.includes(id))
        if (!same) next = { ...next, [group.id]: showing }
    }
    return next
}

/** The selection with one child of a group picked or dropped. */
export function setChildSelected(
    selection: BasemapGroupSelection,
    group: BasemapGroup,
    childId: string,
    selected: boolean,
): BasemapGroupSelection {
    const others = selectedChildIds(group, selection).filter((id) => id !== childId)
    return { ...selection, [group.id]: selected ? [...others, childId] : others }
}

/**
 * What to ask of the map when a parent's switch is flipped. Switching off
 * hides the whole group in one request. Switching on shows only the picked
 * children, one request each. With every child picked, none picked, or no
 * children at all, the whole group shows in one request, which also covers
 * its layers in other basemap styles that switching off hid.
 */
export function groupSwitchCalls(
    group: BasemapGroup,
    selection: BasemapGroupSelection,
): BasemapGroupCall[] {
    if (isGroupOn(group)) return [[group.id, false]]
    const picked = selectedChildIds(group, selection)
    if (picked.length === 0 || picked.length === (group.children?.length ?? 0)) {
        return [[group.id, true]]
    }
    return picked.map((id): BasemapGroupCall => [id, true])
}
