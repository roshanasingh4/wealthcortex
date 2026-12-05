import { useId, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Columns3 } from 'lucide-react';
import { Button, Checkbox, IconButton, Popover } from '../ui';
import { moveKey } from './columns.js';

/**
 * The "Columns" button of a generic list: tick the columns to show and move them up or down.
 * Every change applies at once and is remembered (see useColumnPrefs).
 *
 * items    [{ key, label }] for every column the list can show
 * layout   { order, visible, custom, overflowing } from resolveColumns
 * onChange ({ order, visible }) => void, or (null) to go back to the default
 *
 * Keyboard: Tab moves through the ticks and the arrows; Space ticks; Alt+Up and Alt+Down on a
 * tick move that column; Escape closes. Each move is read out ("Name, 2 of 9").
 */
export function ColumnsMenu({ items, layout, onChange }) {
  const titleId = useId();
  const listRef = useRef(null);
  const refocus = useRef(null);
  const [said, setSaid] = useState('');
  const byKey = new Map(items.map((item) => [item.key, item]));
  const order = layout.order.filter((key) => byKey.has(key));
  const shown = order.filter((key) => layout.visible.has(key));

  // A moved row keeps the keyboard: its own arrow if that can still be used, else its tick.
  useLayoutEffect(() => {
    const want = refocus.current;
    refocus.current = null;
    if (!want || !listRef.current) return;
    const row = [...listRef.current.children].find((el) => el.dataset.key === want.key);
    if (!row) return;
    const button = row.querySelector(`button[data-move="${want.delta}"]:not(:disabled)`);
    (button || row.querySelector('input')).focus();
  });

  const toggle = (key, on) => {
    const visible = order.filter((k) => (k === key ? on : layout.visible.has(k)));
    if (!visible.length) return;
    onChange({ order, visible });
  };

  const move = (key, delta, from) => {
    const next = moveKey(order, key, delta);
    if (next === order) return;
    refocus.current = { key, delta: from === 'tick' ? 0 : delta };
    setSaid(`${byKey.get(key).label}, ${next.indexOf(key) + 1} of ${next.length}`);
    onChange({ order: next, visible: next.filter((k) => layout.visible.has(k)) });
  };

  return (
    <Popover
      label="Choose columns"
      align="end"
      width={300}
      padded={false}
      className="wc-columns"
      trigger={
        <Button icon={Columns3} aria-label={`Columns: ${shown.length} of ${order.length} shown`}>
          Columns
        </Button>
      }
    >
      <div className="wc-columns__head">
        <span className="wc-columns__title" id={titleId}>
          Columns
        </span>
        <span className="wc-columns__count">
          {shown.length} of {order.length} shown
        </span>
      </div>
      <ul className="wc-columns__list" ref={listRef} aria-labelledby={titleId}>
        {order.map((key, index) => {
          const item = byKey.get(key);
          const on = layout.visible.has(key);
          return (
            <li key={key} data-key={key} className="wc-columns__item">
              <Checkbox
                className="wc-columns__tick"
                label={item.label}
                checked={on}
                // The last column on show cannot be hidden: a table needs one.
                disabled={on && shown.length === 1}
                onChange={(next) => toggle(key, next)}
                onKeyDown={(e) => {
                  if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
                  e.preventDefault();
                  move(key, e.key === 'ArrowUp' ? -1 : 1, 'tick');
                }}
              />
              <IconButton icon={ArrowUp} size="sm" tooltip={false} label={`Move ${item.label} up`} data-move="-1" disabled={index === 0} onClick={() => move(key, -1)} />
              <IconButton icon={ArrowDown} size="sm" tooltip={false} label={`Move ${item.label} down`} data-move="1" disabled={index === order.length - 1} onClick={() => move(key, 1)} />
            </li>
          );
        })}
      </ul>
      <p className="wc-columns__note">
        {layout.overflowing ? 'These columns are wider than the page, so the table scrolls sideways and the first column stays in view. ' : ''}
        Fields that are not shown are on each record’s own page.
      </p>
      <div className="wc-columns__foot">
        <Button size="sm" variant="ghost" disabled={!layout.custom} onClick={() => onChange(null)}>
          Reset to default
        </Button>
      </div>
      <span className="visually-hidden" role="status">
        {said}
      </span>
    </Popover>
  );
}
