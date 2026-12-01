import { useEffect, useRef, useState } from 'react';
import { cx } from './cx.js';
import './fields.css';

/**
 * Lays fields out in 1 to 4 columns, collapsing to one on narrow screens.
 *
 * <FormGrid columns={3}>
 *   <Field label="Code"><TextInput ... /></Field>
 *   <Field label="Notes" span="full"><Textarea ... /></Field>
 * </FormGrid>
 */
export function FormGrid({ columns = 2, className, children }) {
  return (
    <div className={cx('wc-formgrid', className)} style={{ '--wc-formgrid-cols': columns }}>
      {children}
    </div>
  );
}

/**
 * A row of labelled fields with a button at the end, lined up on the controls: a quick
 * "add" row above a table, a filter that needs an Apply.
 *
 * <FormRow actions={<Button variant="primary" onClick={add}>Add holder</Button>}>
 *   <Field label="Name"><TextInput … /></Field>
 *   <Field label="Share" help="Percent"><NumberInput … /></Field>
 * </FormRow>
 *
 * The buttons sit on the line of the inputs whether or not the fields have labels, help
 * or errors under them. Fields share the width evenly; give one a `className` with a
 * `flex` or `width` of your own to change that. It wraps on narrow screens.
 */
export function FormRow({ children, actions, className, ...rest }) {
  return (
    <div className={cx('wc-formrow', className)} {...rest}>
      {children}
      {actions ? <div className="wc-formrow__actions">{actions}</div> : null}
    </div>
  );
}

/**
 * One titled group of fields in a card. A form page is a stack of these, then FormActions.
 *
 * <FormSection title="Identity" description="How this broker appears in pickers and on contract notes.">
 *   <Field label="Code" required><TextInput ... /></Field>
 *   <Field label="Name" required><TextInput ... /></Field>
 * </FormSection>
 *
 * `columns` (default 2) lays the children out in a FormGrid; pass `columns={0}` to lay
 * the body out yourself. `actions` sits at the right of the header. `tone="danger"` is
 * for a danger zone (delete, close account).
 */
export function FormSection({ title, description, actions, columns = 2, tone, className, children, ...rest }) {
  return (
    <section className={cx('wc-formsection', tone === 'danger' && 'wc-formsection--danger', className)} {...rest}>
      {title || description || actions ? (
        <header className="wc-formsection__head">
          <div className="wc-formsection__titles">
            {title ? <h2 className="wc-formsection__title">{title}</h2> : null}
            {description ? <p className="wc-formsection__desc">{description}</p> : null}
          </div>
          {actions ? <div className="wc-formsection__actions">{actions}</div> : null}
        </header>
      ) : null}
      {children !== undefined && children !== null && children !== false ? <div className="wc-formsection__body">{columns ? <FormGrid columns={columns}>{children}</FormGrid> : children}</div> : null}
    </section>
  );
}

/**
 * The bar of form buttons, placed straight after the last section of a form page.
 *
 * <FormActions start={<span className="muted">Unsaved changes</span>}>
 *   <LinkButton to="/r/brokers" variant="ghost">Cancel</LinkButton>
 *   <Button type="submit" variant="primary">Save broker</Button>
 * </FormActions>
 *
 * On a form taller than the window it sticks to the bottom of the page as a full-width
 * strip on the surface colour with a top border, so Save is always in reach. On a short
 * form, or once the page is scrolled to its end, it rests directly under the last section
 * as a plain row with a hairline above it. Its size is the same in both states, so nothing
 * moves when it changes over.
 *
 * Buttons are right-aligned with the primary one last. `start` sits at the left.
 * `sticky={false}` leaves it in the flow (inside a dialog or a card).
 * `wide` lets it span a full-width page instead of the 960px form column.
 */
export function FormActions({ children, start, sticky = true, wide = false, className }) {
  const sentinel = useRef(null);
  const [stuck, setStuck] = useState(false);

  // The bar is stuck while the marker placed after it is below the visible page.
  useEffect(() => {
    const el = sentinel.current;
    if (!sticky || !el || typeof IntersectionObserver !== 'function') return undefined;
    const root = el.closest('.wc-shell__main, .wc-dialog__body');
    const observer = new IntersectionObserver(
      ([entry]) => {
        const bounds = entry.rootBounds;
        setStuck(!entry.isIntersecting && (!bounds || entry.boundingClientRect.top >= bounds.bottom - 1));
      },
      { root: root || null, threshold: 0 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [sticky]);

  return (
    <>
      <div className={cx('wc-formactions', sticky && 'wc-formactions--sticky', sticky && stuck && 'is-stuck', wide && 'wc-formactions--wide', className)}>
        <div className="wc-formactions__inner">
          {start ? <div className="wc-formactions__start">{start}</div> : null}
          <div className="wc-formactions__end">{children}</div>
        </div>
      </div>
      {sticky ? <span ref={sentinel} className="wc-formactions__sentinel" aria-hidden="true" /> : null}
    </>
  );
}
