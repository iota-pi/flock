import SvgIcon, { type SvgIconProps, type SvgIconTypeMap } from '@mui/material/SvgIcon'
import type { OverridableComponent } from '@mui/material/OverridableComponent'

import AddIcon from '@mui/icons-material/Add'
import ArchiveIcon from '@mui/icons-material/Archive'
import BackIcon from '@mui/icons-material/ChevronLeft'
import BirthdayIcon from '@mui/icons-material/CakeOutlined'
import CloudIcon from '@mui/icons-material/Cloud'
import CloudDoneIcon from '@mui/icons-material/CloudDone'
import CloudOffIcon from '@mui/icons-material/CloudOff'
import CloudUploadIcon from '@mui/icons-material/CloudUpload'
import CollapseIcon from '@mui/icons-material/ExpandLess'
import CopyIcon from '@mui/icons-material/ContentCopy'
import DeleteIcon from '@mui/icons-material/DeleteOutlineOutlined'
import DownloadIcon from '@mui/icons-material/Download'
import EditIcon from '@mui/icons-material/Edit'
import ExpandIcon from '@mui/icons-material/ExpandMore'
import FilterIcon from '@mui/icons-material/FilterAlt'
import FingerprintIcon from '@mui/icons-material/Fingerprint'
import FollowUpIcon from '@mui/icons-material/EventOutlined'
import FrequencyIcon from '@mui/icons-material/Schedule'
import GroupIcon from '@mui/icons-material/Groups'
import HomeIcon from '@mui/icons-material/Home'
import LockIcon from '@mui/icons-material/LockOutlined'
import MenuIcon from '@mui/icons-material/Menu'
import MoreOptionsIcon from '@mui/icons-material/MoreVert'
import NextIcon from '@mui/icons-material/ChevronRight'
import NotesIcon from '@mui/icons-material/Notes'
import NotificationIcon from '@mui/icons-material/Notifications'
import OptionsIcon from '@mui/icons-material/Settings'
import PasswordIcon from '@mui/icons-material/Password'
import PersonIcon from '@mui/icons-material/Person'
import RemoveIcon from '@mui/icons-material/Close'
import ResetIcon from '@mui/icons-material/Replay'
import RestoreIcon from '@mui/icons-material/Restore'
import SaveIcon from '@mui/icons-material/Check'
import SearchIcon from '@mui/icons-material/Search'
import SignOutIcon from '@mui/icons-material/ExitToApp'
import SortIcon from '@mui/icons-material/Sort'
import SuccessIcon from '@mui/icons-material/CheckCircle'
import UnarchiveIcon from '@mui/icons-material/Unarchive'
import UploadIcon from '@mui/icons-material/Upload'
import VisibilityOffIcon from '@mui/icons-material/VisibilityOff'
import VisibilityIcon from '@mui/icons-material/Visibility'
import WarningIcon from '@mui/icons-material/Warning'
import TopicIcon from '@mui/icons-material/Lightbulb'
import SyncIcon from '@mui/icons-material/Sync'
import SyncProblemIcon from '@mui/icons-material/SyncProblem'

import { FaPrayingHands } from 'react-icons/fa'

import type { Item } from '../state/items'

const PrayerIcon = (props: SvgIconProps) => (
  <SvgIcon component={FaPrayingHands} viewBox="0 0 640 512" {...props} />
)

export type MuiIconType = OverridableComponent<SvgIconTypeMap<object, 'svg'>>

export {
  AddIcon,
  ArchiveIcon,
  BackIcon,
  BackIcon as ContractMenuIcon,
  BirthdayIcon,
  CloudDoneIcon,
  CloudIcon,
  CloudOffIcon,
  CloudUploadIcon,
  CollapseIcon,
  CopyIcon,
  DeleteIcon,
  DownloadIcon,
  EditIcon,
  ExpandIcon,
  FilterIcon,
  FingerprintIcon,
  FollowUpIcon,
  FrequencyIcon,
  GroupIcon,
  HomeIcon,
  HomeIcon as OverviewIcon,
  LockIcon,
  MenuIcon,
  MoreOptionsIcon,
  NextIcon,
  NextIcon as ExpandMenuIcon,
  NotesIcon,
  NotificationIcon,
  OptionsIcon,
  PasswordIcon,
  PersonIcon,
  PrayerIcon,
  RemoveIcon,
  ResetIcon,
  RestoreIcon,
  SaveIcon,
  SearchIcon,
  SignOutIcon,
  SortIcon,
  SuccessIcon,
  UnarchiveIcon,
  UploadIcon,
  VisibilityOffIcon,
  VisibilityIcon,
  WarningIcon,
  TopicIcon,
  SyncIcon,
  SyncProblemIcon,
}

export function getIconType(itemType: Item['type']): MuiIconType {
  const iconTypeMap: Record<Item['type'], MuiIconType> = {
    person: PersonIcon,
    group: GroupIcon,
    topic: TopicIcon,
    error: WarningIcon,
  }
  return iconTypeMap[itemType]
}

export function getIcon(itemType: Item['type']) {
  const IconType = getIconType(itemType)
  return <IconType />
}
