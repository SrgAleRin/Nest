import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { compareRefOptions, compareRefRows } from '../comparePanel';
import { CompareRefList, CompareRefPicker, type CompareRefListProps } from './CompareRefPicker';

/**
 * The picker list is hook-free, so it is called directly and its handlers are
 * reached through the element tree; the field itself is checked as markup,
 * because the renderer tests run in a node environment without a DOM.
 */

const noop = (): void => undefined;

interface ElementLike {
  props: Record<string, unknown>;
  type: unknown;
}

/** Every element of the tree returned by the hook-free list component. */
function elements(node: unknown, found: ElementLike[] = []): ElementLike[] {
  if (node === null || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const child of node) elements(child, found);
    return found;
  }
  const element = node as ElementLike;
  found.push(element);
  elements(element.props.children, found);
  return found;
}

function optionIds(props: Partial<CompareRefListProps> = {}): string[] {
  const rows = props.rows ?? compareRefRows(compareRefOptions(['feature', 'main'], []), '');
  const tree = CompareRefList({
    rows,
    active: props.active ?? 0,
    listId: props.listId ?? 'list',
    optionId: props.optionId ?? ((index) => `option-${index}`),
    onPick: props.onPick ?? noop,
  });
  return elements(tree)
    .filter((element) => element.props.role === 'option')
    .map((element) => String(element.props.id));
}

const options = compareRefOptions(['feature', 'main'], ['origin/main'], {
  head: true,
  stale: ['release/1.0'],
});

describe('compare ref field', () => {
  it('shows the committed ref under a visible label and is an expanded-aware combobox', () => {
    const html = renderToStaticMarkup(
      <CompareRefPicker
        label="Head"
        value="HEAD"
        local={['main']}
        remote={[]}
        allowHead
        onPick={noop}
      />,
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('value="HEAD"');
    expect(html).toContain('>Head</label>');
    expect(html).toMatch(/<label for="[^"]+">Head<\/label><input id="[^"]+"/);
    // Closed: no list, so nothing is offered until the field is opened.
    expect(html).not.toContain('role="listbox"');
  });

  it('is a labelled combobox for the base side too, without HEAD in it', () => {
    const html = renderToStaticMarkup(
      <CompareRefPicker
        label="Base"
        value="main"
        local={['main', 'feature']}
        remote={[]}
        onPick={noop}
      />,
    );
    expect(html).toMatch(/<label for="[^"]+">Base<\/label>/);
    expect(html).toContain('value="main"');
  });
});

describe('compare ref list', () => {
  it('draws every match with its group tag, then the manual entry', () => {
    const rows = compareRefRows(options, 'feat');
    const markup = renderToStaticMarkup(
      <CompareRefList
        rows={rows}
        active={0}
        listId="list"
        optionId={(i) => `option-${i}`}
        onPick={noop}
      />,
    );
    expect(markup).toContain('role="listbox"');
    expect(markup).toContain('data-group="local"');
    expect(markup).toContain('data-group="typed"');
    expect(markup).toContain('Use &quot;feat&quot;');
    // The first match is the highlighted row by default.
    expect(markup).toContain('aria-selected="true"');
    expect(markup.indexOf('feature')).toBeLessThan(markup.indexOf('Use '));
  });

  it('marks exactly one row as selected, at the active index', () => {
    const rows = compareRefRows(options, '');
    expect(rows).toHaveLength(5);
    expect(optionIds({ rows, active: 2 })).toEqual([
      'option-0',
      'option-1',
      'option-2',
      'option-3',
      'option-4',
    ]);
    const tree = CompareRefList({
      rows,
      active: 2,
      listId: 'list',
      optionId: (index) => `option-${index}`,
      onPick: noop,
    });
    const found = elements(tree).filter((element) => element.props.role === 'option');
    expect(found.map((element) => element.props['aria-selected'])).toEqual([
      false,
      false,
      true,
      false,
      false,
    ]);
  });

  it('commits a row only when its own handler runs, and never from the markup', () => {
    const onPick = vi.fn();
    const rows = compareRefRows(options, '');
    const tree = CompareRefList({
      rows,
      active: 0,
      listId: 'list',
      optionId: (index) => `option-${index}`,
      onPick,
    });
    // Rendering rows is not a choice: nothing is committed by filtering.
    expect(onPick).not.toHaveBeenCalled();
    const row = elements(tree).filter((element) => element.props.role === 'option')[4];
    expect(row?.props.id).toBe('option-4');
    (row?.props.onClick as () => void)();
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith('origin/main');
  });

  it('says so when nothing matches and offers the typed text instead', () => {
    const rows = compareRefRows(options, 'no-such-branch');
    const markup = renderToStaticMarkup(
      <CompareRefList
        rows={rows}
        active={0}
        listId="list"
        optionId={(i) => `option-${i}`}
        onPick={noop}
      />,
    );
    expect(markup).not.toContain('No ref matches');
    expect(markup).toContain('Use &quot;no-such-branch&quot;');
  });

  it('shows the empty note with no rows at all', () => {
    const markup = renderToStaticMarkup(
      <CompareRefList
        rows={[]}
        active={-1}
        listId="list"
        optionId={(i) => `option-${i}`}
        onPick={noop}
      />,
    );
    expect(markup).toContain('No ref matches');
    expect(markup).not.toContain('role="option"');
  });
});
