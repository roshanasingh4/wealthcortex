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
 * The bar of form buttons. It sticks to the bottom of the page while the form scrolls.
 *
 * <FormActions start={<span className="muted">Unsaved changes</span>}>
 *   <LinkButton to="/r/brokers" variant="ghost">Cancel</LinkButton>
 *   <Button type="submit" variant="primary">Save broker</Button>
 * </FormActions>
 *
 * Buttons are right-aligned with the primary one last. `start` sits at the left.
 * `sticky={false}` leaves it in the flow (inside a dialog or a card).
 * `wide` lets it span a full-width page instead of the 960px form column.
 */
export function FormActions({ children, start, sticky = true, wide = false, className }) {
  return (
    <div className={cx('wc-formactions', sticky && 'wc-formactions--sticky', wide && 'wc-formactions--wide', className)}>
      <div className="wc-formactions__inner">
        {start ? <div className="wc-formactions__start">{start}</div> : null}
        <div className="wc-formactions__end">{children}</div>
      </div>
    </div>
  );
}
