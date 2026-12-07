import React, { useEffect, useId, useRef, useState } from 'react'
import type { BasemapGroup, BasemapGroupState, BasemapStyle } from '../../types'
import {
    isGroupOn,
    selectedChildIds,
    type BasemapGroupSelection,
} from '../../utils/basemapGroupSelection'
import { ChevronIcon } from '../icons'

export type BasemapPanelProps = {
    /** All selectable basemap styles. */
    styles: BasemapStyle[]
    /** Currently-active style, used to mark the selected row. */
    active: BasemapStyle | null
    /** Called when a style row is chosen. */
    onSelect: (style: BasemapStyle) => void
    /** Named layer groups, listed under the styles as "Map details": a switch
     *  each, with a group's children as checkboxes folded away behind its
     *  chevron. Empty leaves the section out. */
    groups?: BasemapGroup[]
    /** The children picked under each parent, which is what an off parent's
     *  checkboxes show. */
    groupSelection?: BasemapGroupSelection
    /** A group's switch was flipped; the section is left out without it. */
    onToggleGroup?: (group: BasemapGroup) => void
    /** A child's checkbox was flipped. */
    onToggleGroupChild?: (group: BasemapGroup, child: BasemapGroupState) => void
}

export function BasemapPanel({
    styles,
    active,
    onSelect,
    groups = [],
    groupSelection = {},
    onToggleGroup,
    onToggleGroupChild,
}: BasemapPanelProps) {
    return (
        <div className="blocks-basemap-panel">
            <div className="blocks-basemap-panel__header">
                <span>Basemap style</span>
            </div>
            {styles.map((entry) => {
                const isActive = active?.name === entry.name
                return (
                    <button
                        key={entry.name}
                        type="button"
                        className={`blocks-basemap-panel__row${isActive ? ' blocks-basemap-panel__row--active' : ''}`}
                        onClick={() => onSelect(entry)}
                    >
                        <span className="blocks-basemap-panel__label">{entry.name}</span>
                        {entry.thumbnail && (
                            // Keyed by URL, so a corrected URL gets a fresh,
                            // visible element after a failed one hid itself.
                            <img
                                key={entry.thumbnail}
                                className="blocks-basemap-panel__thumb"
                                src={entry.thumbnail}
                                alt=""
                                onError={(e) => {
                                    e.currentTarget.hidden = true
                                }}
                            />
                        )}
                    </button>
                )
            })}
            {groups.length > 0 && onToggleGroup && (
                <div className="blocks-basemap-panel__groups">
                    <div className="blocks-basemap-panel__header">
                        <span>Map details</span>
                    </div>
                    {groups.map((group) => (
                        <GroupRow
                            key={group.id}
                            group={group}
                            selected={selectedChildIds(group, groupSelection)}
                            onToggle={onToggleGroup}
                            onToggleChild={onToggleGroupChild}
                        />
                    ))}
                </div>
            )}
        </div>
    )
}

/**
 * One group on a line: its name, which folds its children open and shut when
 * it has any, and its switch. The children start folded away.
 */
function GroupRow({
    group,
    selected,
    onToggle,
    onToggleChild,
}: {
    group: BasemapGroup
    selected: string[]
    onToggle: (group: BasemapGroup) => void
    onToggleChild?: (group: BasemapGroup, child: BasemapGroupState) => void
}) {
    const [expanded, setExpanded] = useState(false)
    const childrenId = useId()
    const on = isGroupOn(group)
    return (
        <div className="blocks-basemap-panel__group">
            <div className="blocks-basemap-panel__group-row">
                {group.children ? (
                    <button
                        type="button"
                        className={`blocks-basemap-panel__expand${expanded ? ' blocks-basemap-panel__expand--open' : ''}`}
                        onClick={() => setExpanded((v) => !v)}
                        aria-expanded={expanded}
                        aria-controls={expanded ? childrenId : undefined}
                    >
                        <ChevronIcon />
                        <span className="blocks-basemap-panel__group-name">{group.name}</span>
                    </button>
                ) : (
                    <span className="blocks-basemap-panel__group-name blocks-basemap-panel__group-name--leaf">
                        {group.name}
                    </span>
                )}
                <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={`Show ${group.name}`}
                    className="blocks-basemap-panel__switch"
                    onClick={() => onToggle(group)}
                />
            </div>
            {group.children && expanded && (
                <div
                    id={childrenId}
                    role="group"
                    aria-label={group.name}
                    className={`blocks-basemap-panel__children${on ? '' : ' blocks-basemap-panel__children--off'}`}
                >
                    {group.children.map((child) => (
                        <ChildCheckbox
                            key={child.id}
                            child={child}
                            // An on parent shows what the map shows; an off
                            // one shows the pick it will restore.
                            checked={on ? child.state === 'on' : selected.includes(child.id)}
                            mixed={on && child.state === 'mixed'}
                            onToggle={() => onToggleChild?.(group, child)}
                        />
                    ))}
                </div>
            )}
        </div>
    )
}

/** One child's checkbox; a mixed one shows half-checked. */
function ChildCheckbox({
    child,
    checked,
    mixed,
    onToggle,
}: {
    child: BasemapGroupState
    checked: boolean
    mixed: boolean
    onToggle: () => void
}) {
    const ref = useRef<HTMLInputElement>(null)
    useEffect(() => {
        if (ref.current) ref.current.indeterminate = mixed
    }, [mixed])
    return (
        <label className="blocks-basemap-panel__child">
            <input ref={ref} type="checkbox" checked={checked} onChange={onToggle} />
            {child.name}
        </label>
    )
}
