import './fields.css';

/**
 * Lays fields out in 2 or 3 columns, collapsing to one on narrow screens.
 *
 * <FormGrid columns={3}>
 *   <Field label="Code"><TextInput ... /></Field>
 *   <Field label="Notes" span="full"><Textarea ... /></Field>
 * </FormGrid>
 */
export function FormGrid({ columns = 2, className, children }) {
  return (
    <div className={['wc-formgrid', className].filter(Boolean).join(' ')} style={{ '--wc-formgrid-cols': columns }}>
      {children}
    </div>
  );
}
