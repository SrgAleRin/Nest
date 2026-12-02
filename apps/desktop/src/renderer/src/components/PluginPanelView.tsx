import type {
  PluginCommandArgs,
  PluginPanelState,
  PluginUiNode,
  PluginUiTableNode,
} from '@nest/shared';
import { Button, EmptyState, Spinner } from '@nest/ui';

/**
 * A plugin panel, drawn from the declarative tree the sandbox host sends.
 *
 * Nothing here is HTML: every node is a known shape that maps to one of our own
 * components, so a plugin can lay out text, numbers and buttons but can never
 * inject markup, styles or scripts into the window.
 */
export function PluginPanelView({
  panel,
  onRunCommand,
}: {
  panel: PluginPanelState;
  onRunCommand: (command: string, args?: PluginCommandArgs) => void;
}) {
  const empty = panel.nodes.length === 0 && !panel.loading && !panel.error;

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
}

/** One node of the tree; `stack` recurses into its children. */
function PluginNode({
  node,
  onRunCommand,
}: {
  node: PluginUiNode;
  onRunCommand: (command: string, args?: PluginCommandArgs) => void;
}) {
  switch (node.type) {
    case 'stack':
      return (
        <div className={`plugin-stack dir-${node.direction ?? 'vertical'} gap-${node.gap ?? 'sm'}`}>
          {node.children.map((child, index) => (
            <PluginNode key={`${child.type}:${index}`} node={child} onRunCommand={onRunCommand} />
          ))}
        </div>
      );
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
    case 'divider':
      return <hr className="plugin-divider" />;
    default:
      return null;
  }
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
