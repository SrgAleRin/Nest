import { memo, useEffect, useRef } from 'react';
import type {
  PluginCommandArgs,
  PluginPanelState,
  PluginTone,
  PluginUiMeterNode,
  PluginUiNode,
  PluginUiSectionNode,
  PluginUiSparklineNode,
  PluginUiTableNode,
} from '@nest/shared';
import { Button, EmptyState, Spinner } from '@nest/ui';

/** The tones the panel styles know; anything else reads as neutral. */
const PLUGIN_TONES: ReadonlySet<string> = new Set<PluginTone>([
  'neutral',
  'accent',
  'success',
  'warn',
  'danger',
]);

/** `tone-<tone>`, falling back to `tone-neutral` for a tone we do not know. */
function toneClass(tone: string | undefined): string {
  return tone !== undefined && PLUGIN_TONES.has(tone) ? `tone-${tone}` : 'tone-neutral';
}

/**
 * A plugin panel, drawn from the declarative tree the sandbox host sends.
 *
 * Nothing here is HTML: every node is a known shape that maps to one of our own
 * components, so a plugin can lay out text, numbers and buttons but can never
 * inject markup, styles or scripts into the window.
 */
export const PluginPanelView = memo(function PluginPanelView({
  panel,
  onRunCommand,
  onVisibleChange,
}: {
  panel: PluginPanelState;
  onRunCommand: (command: string, args?: PluginCommandArgs) => void;
  /** Called with true while this panel is mounted and false when it leaves. */
  onVisibleChange?: (visible: boolean) => void;
}) {
  const visibleChange = useRef(onVisibleChange);
  visibleChange.current = onVisibleChange;
  const empty = panel.nodes.length === 0 && !panel.loading && !panel.error;

  // Mounted means on screen: the column only renders the selected plugin panel,
  // and it renders nothing at all while collapsed. The ref keeps one report per
  // mount instead of one per render.
  useEffect(() => {
    visibleChange.current?.(true);
    return () => visibleChange.current?.(false);
  }, []);

  return (
    <div className="plugin-panel" aria-busy={panel.loading ? true : undefined}>
      {panel.error ? (
        <p className="plugin-error" role="alert">
          {panel.error}
        </p>
      ) : null}
      {panel.loading ? (
        <div className="plugin-loading">
          <Spinner label="Loading panel" />
        </div>
      ) : null}
      {empty ? (
        <EmptyState title="Nothing to show">This plugin panel has no content yet.</EmptyState>
      ) : (
        <div className="plugin-nodes">
          {panel.nodes.map((node, index) => (
            <PluginNode key={`${node.type}:${index}`} node={node} onRunCommand={onRunCommand} />
          ))}
        </div>
      )}
    </div>
  );
});

/** Props of one node; compared shallowly so an unchanged table does not redraw. */
interface PluginNodeProps {
  node: PluginUiNode;
  onRunCommand: (command: string, args?: PluginCommandArgs) => void;
}

/** One node of the tree; `stack` and `section` recurse into their children. */
const PluginNode = memo(function PluginNode({ node, onRunCommand }: PluginNodeProps) {
  switch (node.type) {
    case 'stack':
      return (
        <div className={`plugin-stack dir-${node.direction ?? 'vertical'} gap-${node.gap ?? 'sm'}`}>
          {node.children.map((child, index) => (
            <PluginNode key={`${child.type}:${index}`} node={child} onRunCommand={onRunCommand} />
          ))}
        </div>
      );
    case 'section':
      return <PluginSection node={node} onRunCommand={onRunCommand} />;
    case 'text':
      return (
        <p
          className={`plugin-text variant-${node.variant ?? 'body'} tone-${node.tone ?? 'default'}`}
        >
          {node.text}
        </p>
      );
    case 'indicator':
      return (
        <div className="plugin-indicator">
          <span className={`plugin-dot tone-${node.tone ?? 'neutral'}`} />
          <span className="plugin-indicator-label">{node.label}</span>
          <span className="plugin-indicator-value">{node.value}</span>
        </div>
      );
    case 'button':
      return (
        <Button
          size="sm"
          variant={node.variant ?? 'secondary'}
          disabled={node.disabled}
          onClick={() => onRunCommand(node.command, node.args)}
        >
          {node.label}
        </Button>
      );
    case 'table':
      return <PluginTable node={node} />;
    case 'meter':
      return <PluginMeter node={node} />;
    case 'sparkline':
      return <PluginSparkline node={node} />;
    case 'divider':
      return <hr className="plugin-divider" />;
    default:
      return null;
  }
}, samePluginNodeProps);

/** `node` by reference and `onRunCommand` by reference: anything else redraws. */
function samePluginNodeProps(previous: PluginNodeProps, next: PluginNodeProps): boolean {
  return previous.node === next.node && previous.onRunCommand === next.onRunCommand;
}

/**
 * One collapsible group of nodes. The host is stateless: a section with a
 * `command` only sends it on a header click and the plugin answers with a new
 * tree carrying the new `open`. A section without a command is a plain headed
 * container whose children always show.
 */
function PluginSection({
  node,
  onRunCommand,
}: {
  node: PluginUiSectionNode;
  onRunCommand: (command: string, args?: PluginCommandArgs) => void;
}) {
  const command = node.command;
  const open = node.open === true;
  const head = (
    <>
      <span className="plugin-section-title">{node.title}</span>
      {node.value !== undefined ? <span className="plugin-section-value">{node.value}</span> : null}
    </>
  );

  return (
    <div className={`plugin-section ${toneClass(node.tone)}`}>
      {command === undefined ? (
        <div className="plugin-section-head">{head}</div>
      ) : (
        <button
          type="button"
          className="plugin-section-head"
          aria-expanded={open}
          data-testid={`plugin-section-${node.id}`}
          onClick={() => onRunCommand(command, node.args)}
        >
          {head}
        </button>
      )}
      {command !== undefined && !open ? null : node.children.length === 0 ? null : (
        <div className="plugin-section-children">
          {node.children.map((child, index) => (
            <PluginNode key={`${child.type}:${index}`} node={child} onRunCommand={onRunCommand} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * A labelled 0–100 bar. A percent outside the range is clamped, because the
 * bar is a reading, not a place to draw a fill that escapes its track.
 */
function PluginMeter({ node }: { node: PluginUiMeterNode }) {
  const percent = Number.isFinite(node.percent) ? Math.min(100, Math.max(0, node.percent)) : 0;
  const rounded = Math.round(percent);

  return (
    <div className="plugin-meter">
      <div className="plugin-meter-head">
        <span className="plugin-meter-label">{node.label}</span>
        <span className="plugin-meter-value">{node.value ?? `${rounded}%`}</span>
      </div>
      <div
        className="plugin-meter-track"
        role="progressbar"
        aria-label={node.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={rounded}
      >
        <span
          className={`plugin-meter-fill tone-${node.tone ?? 'accent'}`}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

/* The sparkline box: 120 × 28 in a viewBox, with a 2 px pad so the 1.5 px
 * stroke never clips against the top or the bottom edge. */
const SPARK_WIDTH = 120;
const SPARK_TOP = 2;
const SPARK_BOTTOM = 26;
const SPARK_FLAT = (SPARK_TOP + SPARK_BOTTOM) / 2;

/** Two decimals is under a quarter of a CSS pixel once the box is stretched. */
function sparkNumber(value: number): number {
  return Number(value.toFixed(2));
}

/**
 * The stroke and area of a sparkline, or null when there is nothing to draw.
 *
 * A single value, or a series whose values never move, is a flat line across
 * the middle: a chart has no one-pixel-wide state, and collapsing the fill to
 * zero height would look like a broken widget rather than a steady reading.
 */
function sparkPoints(
  values: readonly number[],
  min: number | undefined,
  max: number | undefined,
): { line: string; area: string } | null {
  const points = values.filter((value) => Number.isFinite(value));
  if (points.length === 0) return null;

  let low = min ?? Math.min(...points);
  let high = max ?? Math.max(...points);
  if (!Number.isFinite(low) || !Number.isFinite(high)) return null;
  if (low > high) [low, high] = [high, low];

  const span = high - low;
  const yOf = (value: number): number => {
    if (!(span > 0)) return SPARK_FLAT;
    const ratio = Math.min(1, Math.max(0, (value - low) / span));
    return SPARK_BOTTOM - ratio * (SPARK_BOTTOM - SPARK_TOP);
  };
  const floor = ` ${SPARK_WIDTH},${SPARK_BOTTOM} 0,${SPARK_BOTTOM}`;

  if (points.length === 1) {
    const level = sparkNumber(yOf(points[0] ?? low));
    const line = `0,${level} ${SPARK_WIDTH},${level}`;
    return { line, area: `${line}${floor}` };
  }

  const line = points
    .map((value, index) => {
      const x = (index / (points.length - 1)) * SPARK_WIDTH;
      return `${sparkNumber(x)},${sparkNumber(yOf(value))}`;
    })
    .join(' ');
  // The area closes the line down to the floor of the box, so the wash sits
  // under the stroke instead of floating around it.
  return { line, area: `${line}${floor}` };
}

/** A small trend line: a muted header row and one inline SVG, never markup. */
function PluginSparkline({ node }: { node: PluginUiSparklineNode }) {
  const chart = sparkPoints(node.values, node.min, node.max);
  const hasHead = node.label !== undefined || node.value !== undefined;

  return (
    <div className="plugin-sparkline">
      {hasHead ? (
        <div className="plugin-sparkline-head">
          {node.label !== undefined ? (
            <span className="plugin-sparkline-label">{node.label}</span>
          ) : null}
          {node.value !== undefined ? (
            <span className="plugin-sparkline-value">{node.value}</span>
          ) : null}
        </div>
      ) : null}
      {chart === null ? (
        <span className="plugin-sparkline-empty">No data</span>
      ) : (
        <svg
          className={`plugin-sparkline-svg tone-${node.tone ?? 'accent'}`}
          viewBox="0 0 120 28"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <polygon className="plugin-sparkline-area" points={chart.area} fillOpacity={0.14} />
          <polyline className="plugin-sparkline-stroke" points={chart.line} />
        </svg>
      )}
    </div>
  );
}

/** A read-only table; a column may be aligned to the right for numbers. */
function PluginTable({ node }: { node: PluginUiTableNode }) {
  if (node.rows.length === 0) {
    return <p className="plugin-table-empty">{node.emptyText ?? 'No rows'}</p>;
  }

  return (
    <table className="plugin-table">
      <thead>
        <tr>
          {node.columns.map((column) => (
            <th key={column.key} className={`align-${column.align ?? 'left'}`} scope="col">
              {column.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {node.rows.map((row, rowIndex) => (
          <tr key={rowIndex}>
            {node.columns.map((column) => (
              <td key={column.key} className={`align-${column.align ?? 'left'}`}>
                {row[column.key] ?? ''}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
