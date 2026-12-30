import {
  isShellHarnessId,
  type BuiltinHarnessId,
  type HarnessId,
  type PluginPanelIcon,
} from '@nest/shared';
import { fileIconKind } from '../fileIcon';

type IconProps = { size?: number; className?: string };

function svgProps(size: number) {
  return {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
}

export function PlusIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M8 3v10M3 8h10" />
    </svg>
  );
}

export function PencilIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="m10.7 3.3 2 2M3 13l.7-3.3 7.2-7.2a1.4 1.4 0 0 1 2 2l-7.2 7.8L3 13Z" />
    </svg>
  );
}

export function FolderIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 2h4.5A1.5 1.5 0 0 1 14 6.5v5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z" />
    </svg>
  );
}

export function FolderOpenIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M2 11.5V4.5A1.5 1.5 0 0 1 3.5 3h3L8 5h4.5A1.5 1.5 0 0 1 14 6.5V8" />
      <path d="M2.2 12.8 4 8h10l-1.8 4.8z" />
    </svg>
  );
}

export function TrashIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8" />
      <path d="M6.8 7v4M9.2 7v4" />
    </svg>
  );
}

export function BranchIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <circle cx="4.5" cy="4" r="1.5" />
      <circle cx="4.5" cy="12" r="1.5" />
      <circle cx="11.5" cy="6" r="1.5" />
      <path d="M4.5 5.5v5M6 4h2.5A3 3 0 0 1 11.5 4.5" />
    </svg>
  );
}

/** A repository: the book-of-branches glyph, distinct from a plain folder. */
export function RepoIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M2.5 3.5A1.5 1.5 0 0 1 4 2h7.5v10H4a1.5 1.5 0 0 0-1.5 1.5z" />
      <path d="M2.5 3.5V13A1 1 0 0 0 3.5 14h8" />
      <path d="M5.5 5.5h3.5M5.5 8h3.5" />
    </svg>
  );
}

/** The main checkout: a house, not a branch. */
export function HomeIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M2.5 7 8 2.5 13.5 7" />
      <path d="M4 8v4.5a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V8" />
      <path d="M6.5 13.5v-3h3v3" />
    </svg>
  );
}

/** A fed and merged branch: the badge a worktree carries once it is in base. */
export function GitMergeIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <circle cx="4.5" cy="4" r="1.5" />
      <circle cx="4.5" cy="12" r="1.5" />
      <circle cx="11.5" cy="12" r="1.5" />
      <path d="M4.5 5.5v5" />
      <path d="M11.5 10.5V7a3 3 0 0 0-3-3h-2" />
    </svg>
  );
}

export function TerminalIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="m4.8 6.5 2 1.8-2 1.8M8.5 10.2h2.7" />
    </svg>
  );
}

/** Two stacked chevrons: fold every directory in the panel at once. */
export function CollapseAllIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="m4 7.5 4-4 4 4" />
      <path d="m4 12.5 4-4 4 4" />
    </svg>
  );
}

/** A hierarchy: one stem with rows branching off it. */
export function ListTreeIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M2.5 3.5v2.2c0 .8.7 1.5 1.5 1.5h2.5" />
      <path d="M2.5 8.2v2.2c0 .8.7 1.5 1.5 1.5h2.5" />
      <path d="M9 3.5h4.5M9 8h4.5M9 12h4.5" />
    </svg>
  );
}

/** A flat list: one column of rows, no hierarchy. */
export function ListFlatIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M5 4h8.5M5 8h8.5M5 12h8.5" />
      <path d="M2.5 4h.01M2.5 8h.01M2.5 12h.01" />
    </svg>
  );
}

/** A split diff: two panes divided by one seam. */
export function DiffSplitIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M8 3v10" />
    </svg>
  );
}

/** Two arrows pointing opposite ways: compare one side against the other. */
export function CompareArrowsIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M3 5.5h10M10.5 3l2.5 2.5L10.5 8" />
      <path d="M13 10.5H3M5.5 8 3 10.5 5.5 13" />
    </svg>
  );
}

const HARNESS_GLYPHS = {
  claude: 'M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2m0-9.2-9.2 9.2',
  dsh: 'M2 9c2-4 4-4 6 0s4 4 6 0M2 5c2-4 4-4 6 0s4 4 6 0',
  opencode: 'M6 2H2v4m8-4h4v4M2 10v4h4m8-4v4h-4M6 6h4v4H6z',
  pi: 'M2 6h12M5 6v7m5-7v5c0 2 2 2 3 1',
  copilot: 'M5 5h6l2 2v5H3V7zM1 8v3m14-3v3M8 5V2M6 8v1m4-1v1',
  zcode: 'M3 3h10L3 13h10M5.5 8h5',
  qwen: 'M8 1.5 13.6 4.8v6.4L8 14.5l-5.6-3.3V4.8zM8 8l5.6 3.2',
  fake: 'M6 2h4M7 2v5l-4 5.5a1 1 0 0 0 .8 1.5h8.4a1 1 0 0 0 .8-1.5L9 7V2M5 11h6',
  custom: 'M2 4h3m4 0h5M2 8h7m4 0h1M2 12h1m4 0h7M5 2.5v3m4 1v3m-6 1v3',
} satisfies Record<Exclude<BuiltinHarnessId, 'shell' | 'codex'>, string>;

/**
 * Marks drawn as filled 24×24 brand paths instead of the 16×16 stroke glyphs,
 * so the OpenAI blossom keeps its shape at tab size.
 */
const HARNESS_BRAND_PATHS = {
  codex:
    'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z',
} satisfies Partial<Record<HarnessId, string>>;

export function HarnessIcon({ id, size = 14 }: { id: HarnessId; size?: number }) {
  if (isShellHarnessId(id)) return <TerminalIcon size={size} />;

  const brand = HARNESS_BRAND_PATHS[id as keyof typeof HARNESS_BRAND_PATHS];
  if (brand) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="currentColor"
        stroke="none"
        aria-hidden="true"
      >
        <path d={brand} />
      </svg>
    );
  }

  const glyph = HARNESS_GLYPHS[id as keyof typeof HARNESS_GLYPHS];
  if (!glyph) return <TerminalIcon size={size} />;
  return (
    <svg {...svgProps(size)}>
      <path d={glyph} />
    </svg>
  );
}

export function PlayIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M5 3.5v9l7-4.5z" />
    </svg>
  );
}

export function StopIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <rect x="4" y="4" width="8" height="8" rx="1" />
    </svg>
  );
}

export function SendIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M14 2 7 9M14 2l-4.5 12-2.5-5-5-2.5z" />
    </svg>
  );
}

export function CheckIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="m3 8.5 3 3 7-7" />
    </svg>
  );
}

export function RefreshIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M13.5 8a5.5 5.5 0 1 1-1.8-4.1" />
      <path d="M13.5 2.5V5H11" />
    </svg>
  );
}

export function CloseIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="m4 4 8 8M12 4l-8 8" />
    </svg>
  );
}

export function ChevronIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="m6 4 4 4-4 4" />
    </svg>
  );
}

/** A caret that points down: the menu it opens hangs below its button. */
export function ChevronDownIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="m4 6 4 4 4-4" />
    </svg>
  );
}

/** An arrow that points up: `Move up`. */
export function ArrowUpIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M8 12V4" />
      <path d="m4.5 7.5 3.5-3.5 3.5 3.5" />
    </svg>
  );
}

/** An arrow that points down: `Move down`. */
export function ArrowDownIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M8 4v8" />
      <path d="m4.5 8.5 3.5 3.5 3.5-3.5" />
    </svg>
  );
}

export function SourceControlIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <circle cx="5" cy="3.5" r="1.5" />
      <circle cx="5" cy="12.5" r="1.5" />
      <path d="M5 5v6" />
      <path d="M8.5 12.5h2A1.5 1.5 0 0 0 12 11V4.2" />
      <circle cx="12" cy="2.9" r="1.3" />
    </svg>
  );
}

export function DatabaseIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <ellipse cx="8" cy="3.7" rx="5" ry="2" />
      <path d="M3 3.7v8.6c0 1.1 2.24 2 5 2s5-.9 5-2V3.7" />
      <path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2" />
    </svg>
  );
}

export function PanelLeftCloseIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M6 3v10" />
      <path d="m10.5 6-2 2 2 2" />
    </svg>
  );
}

export function PanelLeftOpenIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M6 3v10" />
      <path d="m8.5 6 2 2-2 2" />
    </svg>
  );
}

export function SlidersIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M2 4.5h12M2 8h12M2 11.5h12" />
      <circle cx="6" cy="4.5" r="1.3" />
      <circle cx="10" cy="8" r="1.3" />
      <circle cx="5" cy="11.5" r="1.3" />
    </svg>
  );
}

export function SearchIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <circle cx="7" cy="7" r="4" />
      <path d="m10.2 10.2 3.3 3.3" />
    </svg>
  );
}

export function PinIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M6 2.5h4l-.7 3.2 2.2 2.2H4.5l2.2-2.2z" />
      <path d="M8 7.9V13" />
    </svg>
  );
}

export function ArchiveIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <rect x="2" y="3" width="12" height="3" rx="1" />
      <path d="M3.2 6v5.8A1.2 1.2 0 0 0 4.4 13h7.2a1.2 1.2 0 0 0 1.2-1.2V6" />
      <path d="M6.5 8.5h3" />
    </svg>
  );
}

export function RestoreIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M2.5 8a5.5 5.5 0 1 0 1.8-4.1" />
      <path d="M2.5 2.5V5H5" />
    </svg>
  );
}

export function MoreHorizontalIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <circle cx="3.5" cy="8" r="1" fill="currentColor" />
      <circle cx="8" cy="8" r="1" fill="currentColor" />
      <circle cx="12.5" cy="8" r="1" fill="currentColor" />
    </svg>
  );
}

export function AlertCircleIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 5v3.5" />
      <path d="M8 11h.01" />
    </svg>
  );
}

export function FileTextIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...svgProps(size)} className={className}>
      <path d="M4 2.5h5l3 3v8H4z" />
      <path d="M9 2.5v3h3" />
      <path d="M6 8.5h4M6 10.8h4" />
    </svg>
  );
}

/** Pilcrow glyph: toggles visible whitespace markers in diffs. */
export function WhitespaceIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...svgProps(size)} className={className}>
      <path d="M8.5 3v10M11.5 3v10M12.5 3H7a2.5 2.5 0 0 0 0 5h1.5" />
    </svg>
  );
}

const treeFileGlyphs = {
  code: 'm5.5 4.5-3.5 3.5 3.5 3.5m5-7 3.5 3.5-3.5 3.5M9 3l-2 10',
  markup: 'm6 4-4 4 4 4m4-8 4 4-4 4',
  style: 'M3 4h10M3 8h7m-7 4h4m4-1v3m-1.5-1.5h3',
  config: 'M3 4h10M3 8h10M3 12h10M6 2.5v3m4 1v3m-4 1v3',
  data: 'M5.5 2.5H5a1 1 0 0 0-1 1v2.5L2 8l2 2v2.5a1 1 0 0 0 1 1h.5m5-11h.5a1 1 0 0 1 1 1v2.5l2 2-2 2v2.5a1 1 0 0 1-1 1h-.5',
  document: 'M3 2.5h10v11H3zM5.5 5.5h5m-5 2.5h5m-5 2.5h3',
  image: 'M2 3h12v10H2zm0 8 3.5-3.5L9 11l2-2 3 3M11 6h.01',
  audio:
    'M6 11V4l7-1.5v7M6 11a2 1.5 0 1 1-4 0 2 1.5 0 0 1 4 0zm7-1.5a2 1.5 0 1 1-4 0 2 1.5 0 0 1 4 0z',
  video: 'M2 3h12v10H2zm4.5 2.5 4 2.5-4 2.5z',
  archive: 'M2.5 5h11v8h-11zm-1-2.5h13V5h-13zM6 8h4',
};

export function TreeFileIcon({ path }: { path: string }) {
  const kind = fileIconKind(path);
  if (kind === 'file') return <FileTextIcon size={13} className="tree-file-icon" />;

  return (
    <svg {...svgProps(13)} className="tree-file-icon" data-kind={kind}>
      <path d={treeFileGlyphs[kind]} />
    </svg>
  );
}

export function CircleIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <circle cx="8" cy="8" r="5" />
    </svg>
  );
}

export function ClockIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.5V8l2.5 1.5" />
    </svg>
  );
}

export function EyeIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M1.8 8s2.3-3.8 6.2-3.8S14.2 8 14.2 8s-2.3 3.8-6.2 3.8S1.8 8 1.8 8z" />
      <circle cx="8" cy="8" r="1.8" />
    </svg>
  );
}

export function CheckCircleIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <circle cx="8" cy="8" r="6" />
      <path d="m5.5 8.2 1.8 1.8 3.4-3.6" />
    </svg>
  );
}

/** A globe: a remote-tracking branch, as opposed to a local one. */
export function GlobeIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <circle cx="8" cy="8" r="5.8" />
      <path d="M2.2 8h11.6" />
      <path d="M8 2.2c1.7 1.6 2.6 3.6 2.6 5.8S9.7 12.2 8 13.8C6.3 12.2 5.4 10.2 5.4 8S6.3 3.8 8 2.2z" />
    </svg>
  );
}

/** A git tag: a pointed label with the pin dot of the tag object. */
export function TagIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M2.2 2.2h5.1l6.5 6.5-5.1 5.1-6.5-6.5z" />
      <circle cx="5.2" cy="5.2" r="1.1" />
    </svg>
  );
}

/** Two sheets: the clipboard copy of a branch name, a hash or a message. */
export function CopyIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...svgProps(size)} className={className}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M3.5 10.5h-.1A1.4 1.4 0 0 1 2 9.1V3.4A1.4 1.4 0 0 1 3.4 2h5.7a1.4 1.4 0 0 1 1.4 1.4v.1" />
    </svg>
  );
}

/** Diagonal corner arrows: grow the small editor into the full one. */
export function MaximizeIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M9.5 2.5h4v4" />
      <path d="m13.5 2.5-5 5" />
      <path d="M6.5 13.5h-4v-4" />
      <path d="m2.5 13.5 5-5" />
    </svg>
  );
}

export function GearIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2.2v1.4M8 12.4v1.4M2.2 8h1.4M12.4 8h1.4M3.9 3.9l1 1M11.1 11.1l1 1M12.1 3.9l-1 1M4.9 11.1l-1 1" />
    </svg>
  );
}

/**
 * The icons a plugin panel may ask for. They come from the plugin contract, so
 * a panel cannot name an icon the host does not ship.
 */
export function PluginIcon({ name, size = 12 }: { name: PluginPanelIcon; size?: number }) {
  switch (name) {
    case 'bar-chart-3':
      return (
        <svg {...svgProps(size)}>
          <path d="M2.5 13.5V6M6.3 13.5V2.5M10.1 13.5V8.5M13.5 13.5V4.5" />
        </svg>
      );
    case 'gauge':
      return (
        <svg {...svgProps(size)}>
          <path d="M2.5 11.5a5.5 5.5 0 0 1 11 0" />
          <path d="m8 11.5 3-3.5" />
        </svg>
      );
    case 'terminal':
      return <TerminalIcon size={size} />;
    case 'sparkles':
      return (
        <svg {...svgProps(size)}>
          <path d="M6 2.5 7.2 6 10.5 7.2 7.2 8.4 6 12 4.8 8.4 1.5 7.2 4.8 6z" />
          <path d="M11.5 9.5 12.2 11.3 14 12l-1.8.7-.7 1.8-.7-1.8L9 12l1.8-.7z" />
        </svg>
      );
    case 'info':
    default:
      return (
        <svg {...svgProps(size)}>
          <circle cx="8" cy="8" r="5.8" />
          <path d="M8 7.2v4M8 4.9v.2" />
        </svg>
      );
  }
}
