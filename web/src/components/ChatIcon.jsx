// Components name their glyphs with FontAwesome constants (`<Icon icon={faCheck} />`).
// This drop-in resolves each one to the outline lucide glyph, so the app shows ONE icon set;
// an unmapped glyph falls back to the FontAwesome one. `spin` → animate-spin.
import {
  AppWindowIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon, BanIcon, BellIcon, BotIcon, BoxIcon, BrainIcon, CameraIcon,
  ChartNoAxesColumnIncreasingIcon, CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, ChevronUpIcon, ClockIcon,
  EllipsisIcon, ExternalLinkIcon, FolderIcon, GitBranchIcon, GlobeIcon, GripVerticalIcon, HandIcon, HeartPulseIcon, IdCardIcon,
  ImageIcon, InfoIcon, KeyRoundIcon, LinkIcon, ListChecksIcon, LoaderCircleIcon, LockIcon, MailIcon, MenuIcon, MessageSquareIcon,
  MessagesSquareIcon, MicIcon, MicOffIcon, MinusIcon, MonitorIcon, PencilIcon, PhoneOffIcon, PlusIcon, PuzzleIcon, RotateCcwIcon,
  RotateCwIcon, SearchIcon, ServerIcon, Share2Icon, ShieldIcon, SlidersHorizontalIcon, SmartphoneIcon, SparklesIcon, SquareIcon,
  Trash2Icon, TriangleAlertIcon, UserCogIcon, Volume2Icon, WorkflowIcon, XIcon,
} from 'lucide-react';
import { Icon as FaIcon } from '../lib/icons.js';

const MAP = {
  check: CheckIcon,
  xmark: XIcon,
  cube: BoxIcon,
  'arrow-up-right-from-square': ExternalLinkIcon,
  'window-restore': AppWindowIcon,
  link: LinkIcon,
  'share-nodes': Share2Icon,
  ban: BanIcon,
  'triangle-exclamation': TriangleAlertIcon,
  'chevron-left': ChevronLeftIcon,
  'chevron-right': ChevronRightIcon,
  'chevron-down': ChevronDownIcon,
  camera: CameraIcon,
  'user-astronaut': BotIcon,
  'caret-down': ChevronDownIcon,
  'caret-right': ChevronRightIcon,
  'caret-up': ChevronUpIcon,
  'circle-notch': LoaderCircleIcon,
  'rotate-right': RotateCwIcon,
  'rotate-left': RotateCcwIcon,
  'shield-halved': ShieldIcon,
  'wand-magic-sparkles': SparklesIcon,
  image: ImageIcon,
  display: MonitorIcon,
  'magnifying-glass': SearchIcon,
  hand: HandIcon,
  'arrow-right': ArrowRightIcon,
  'arrow-left': ArrowLeftIcon,
  'arrow-up': ArrowUpIcon,
  brain: BrainIcon,
  plus: PlusIcon,
  minus: MinusIcon,
  microphone: MicIcon,
  'microphone-slash': MicOffIcon,
  stop: SquareIcon,
  'puzzle-piece': PuzzleIcon,
  'phone-slash': PhoneOffIcon,
  'id-badge': IdCardIcon,
  comments: MessagesSquareIcon,
  comment: MessageSquareIcon,
  'volume-high': Volume2Icon,
  'user-gear': UserCogIcon,
  'trash-can': Trash2Icon,
  trash: Trash2Icon,
  stairs: ChartNoAxesColumnIncreasingIcon,
  sliders: SlidersHorizontalIcon,
  server: ServerIcon,
  pen: PencilIcon,
  'mobile-screen': SmartphoneIcon,
  lock: LockIcon,
  'list-check': ListChecksIcon,
  key: KeyRoundIcon,
  'heart-pulse': HeartPulseIcon,
  'grip-vertical': GripVerticalIcon,
  globe: GlobeIcon,
  folder: FolderIcon,
  envelope: MailIcon,
  ellipsis: EllipsisIcon,
  'diagram-project': WorkflowIcon,
  'code-branch': GitBranchIcon,
  clock: ClockIcon,
  'circle-info': InfoIcon,
  bell: BellIcon,
  bars: MenuIcon,
};
// glyphs that point somewhere mirror in RTL
const DIRECTIONAL = new Set(['chevron-left', 'chevron-right', 'caret-right']);

// w/h rather than size-: inside a Button the button's own icon size still wins
export function Icon({ icon, spin, className = '', ...rest }) {
  const Glyph = MAP[icon?.iconName];
  if (!Glyph) return <FaIcon icon={icon} spin={spin} className={className} {...rest} />;
  const cls = `inline-block h-[1.15em] w-[1.15em] shrink-0 align-[-0.2em] ${spin ? 'animate-spin' : ''} ${DIRECTIONAL.has(icon.iconName) ? 'rtl:-scale-x-100' : ''} ${className}`;
  return <Glyph aria-hidden="true" className={cls} {...rest} />;
}
