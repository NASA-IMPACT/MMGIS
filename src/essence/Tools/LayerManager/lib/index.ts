export { LayerManagerPanel, type LayerManagerPanelProps } from './geo/LayerManagerPanel/LayerManagerPanel'
export { LayerTreeList, type LayerTreeListProps } from './geo/LayerTreeList/LayerTreeList'
export {
    LayerLegend,
    type LayerLegendProps,
    type RenderDescription,
} from './geo/LayerLegend/LayerLegend'
export { GradientGraphic, type GradientGraphicProps } from './geo/GradientGraphic/GradientGraphic'
export { CategoricalGraphic, type CategoricalGraphicProps } from './geo/CategoricalGraphic/CategoricalGraphic'
export { ColorRampPicker, type ColorRampPickerProps } from './geo/ColorRampPicker/ColorRampPicker'
export { PopoverMenu, type PopoverMenuProps, type PopoverMenuItem } from './geo/PopoverMenu'
export { FloatingPopover, type FloatingPopoverProps } from './FloatingPopover'
export {
    DataCoverageWarning,
    type DataCoverageWarningProps,
} from './geo/DataCoverageWarning/DataCoverageWarning'
export {
    LayerLoadingIndicator,
    type LayerLoadingIndicatorProps,
} from './geo/LayerLoadingIndicator/LayerLoadingIndicator'

export type {
    Layer,
    LegendType,
    CategoricalStop,
    CogData,
    GroupInfo,
    LayerGroup,
    LayerListNode,
    LayerStructureNode,
} from './types'
export { buildLayerList, type LayerStates } from './utils/layerTree'

// Side-effect import of the component stylesheet.
import './styles/index.scss'
