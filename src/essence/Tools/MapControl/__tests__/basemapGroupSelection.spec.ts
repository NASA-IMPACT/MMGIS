import { describe, test, expect } from 'vitest'
import type { BasemapGroup } from '../lib/types'
import {
    groupSwitchCalls,
    selectedChildIds,
    setChildSelected,
    syncSelection,
} from '../lib/utils/basemapGroupSelection'

type State = 'on' | 'off' | 'mixed'
const borders = (state: State, countries: State, states: State): BasemapGroup => ({
    id: 'Borders',
    name: 'Borders',
    state,
    children: [
        { id: 'Borders/Countries', name: 'Countries', state: countries },
        { id: 'Borders/States', name: 'States', state: states },
    ],
})
const labels = (state: State): BasemapGroup => ({ id: 'Labels', name: 'Labels', state })

describe('selectedChildIds', () => {
    test('picks every child of a group with nothing remembered', () => {
        expect(selectedChildIds(borders('off', 'off', 'off'), {})).toEqual([
            'Borders/Countries',
            'Borders/States',
        ])
    })

    test('drops a remembered child the group no longer has', () => {
        const selection = { Borders: ['Borders/States', 'Borders/Rivers'] }
        expect(selectedChildIds(borders('off', 'off', 'off'), selection)).toEqual(['Borders/States'])
    })
})

describe('syncSelection', () => {
    test('takes an on parent’s pick from its showing children', () => {
        expect(syncSelection({}, [borders('mixed', 'mixed', 'off')])).toEqual({
            Borders: ['Borders/Countries'],
        })
    })

    test('keeps what an off parent remembers', () => {
        const selection = { Borders: ['Borders/States'] }
        expect(syncSelection(selection, [borders('off', 'off', 'off')])).toBe(selection)
    })

    test('returns the same object when the map already agrees', () => {
        const selection = { Borders: ['Borders/Countries'] }
        expect(syncSelection(selection, [borders('mixed', 'on', 'off'), labels('on')])).toBe(
            selection,
        )
    })
})

describe('setChildSelected', () => {
    test('adds and drops a child without touching other groups', () => {
        const group = borders('off', 'off', 'off')
        const picked = setChildSelected({ Other: ['x'] }, group, 'Borders/States', false)
        expect(picked).toEqual({ Other: ['x'], Borders: ['Borders/Countries'] })
        expect(setChildSelected(picked, group, 'Borders/States', true).Borders).toEqual([
            'Borders/Countries',
            'Borders/States',
        ])
    })
})

describe('groupSwitchCalls', () => {
    test('hides an on group in one call', () => {
        expect(groupSwitchCalls(borders('mixed', 'on', 'off'), {})).toEqual([['Borders', false]])
        expect(groupSwitchCalls(labels('mixed'), {})).toEqual([['Labels', false]])
    })

    test('shows only the picked children of an off parent', () => {
        const selection = { Borders: ['Borders/States'] }
        expect(groupSwitchCalls(borders('off', 'off', 'off'), selection)).toEqual([
            ['Borders/States', true],
        ])
    })

    test('shows the whole group when every child, none, or no children are picked', () => {
        expect(groupSwitchCalls(borders('off', 'off', 'off'), {})).toEqual([['Borders', true]])
        expect(
            groupSwitchCalls(borders('off', 'off', 'off'), {
                Borders: ['Borders/Countries', 'Borders/States'],
            }),
        ).toEqual([['Borders', true]])
        expect(groupSwitchCalls(borders('off', 'off', 'off'), { Borders: [] })).toEqual([
            ['Borders', true],
        ])
        expect(groupSwitchCalls(labels('off'), {})).toEqual([['Labels', true]])
    })
})
