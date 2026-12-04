import { useCallback, useEffect, useState } from 'react'
import type { BasemapGroup, BasemapGroupState } from '../types'
import {
    groupSwitchCalls,
    isGroupOn,
    selectedChildIds,
    setChildSelected,
    syncSelection,
    type BasemapGroupSelection,
} from '../utils/basemapGroupSelection'

/**
 * Master-switch behavior for basemap groups. A parent's switch shows only the
 * children picked under it and hides the whole group; the pick is remembered
 * here while the parent is off. Picking a child reaches the map only while its
 * parent is on.
 */
export function useBasemapGroupSelection(
    groups: BasemapGroup[],
    onToggleGroup?: (id: string, visible: boolean) => void,
): {
    selection: BasemapGroupSelection
    toggleGroup: (group: BasemapGroup) => void
    toggleChild: (group: BasemapGroup, child: BasemapGroupState) => void
} {
    const [selection, setSelection] = useState<BasemapGroupSelection>({})

    useEffect(() => {
        setSelection((prev) => syncSelection(prev, groups))
    }, [groups])

    const toggleGroup = useCallback(
        (group: BasemapGroup) => {
            for (const [id, visible] of groupSwitchCalls(group, selection)) {
                onToggleGroup?.(id, visible)
            }
        },
        [selection, onToggleGroup],
    )

    const toggleChild = useCallback(
        (group: BasemapGroup, child: BasemapGroupState) => {
            const on = isGroupOn(group)
            // While the parent is on the map is the truth, so a half-shown
            // child turns fully on; while off only the pick flips.
            const selected = on
                ? child.state !== 'on'
                : !selectedChildIds(group, selection).includes(child.id)
            setSelection((prev) => setChildSelected(prev, group, child.id, selected))
            if (on) onToggleGroup?.(child.id, selected)
        },
        [selection, onToggleGroup],
    )

    return { selection, toggleGroup, toggleChild }
}
