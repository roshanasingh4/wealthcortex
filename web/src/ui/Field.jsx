import { createContext, useContext, useId } from 'react';
import './fields.css';

const FieldContext = createContext(null);

/**
 * Label, help and error around one control. Controls placed inside pick up the
 * id, aria-describedby and invalid state automatically.
 *
 * <Field label="Code" required help="Shown on contract notes" error={errors.code}>
 *   <TextInput value={code} onChange={setCode} />
 * </Field>
 *
 * In a FormGrid, `span="full"` (or 2) makes the field wider than one column.
 */
export function Field({ label, help, error, required = false, span, className, children }) {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [errorId, helpId].filter(Boolean).join(' ') || undefined;
  const cls = ['wc-field', span && `wc-field--span-${span}`, error && 'has-error', className].filter(Boolean).join(' ');
  return (
    <FieldContext.Provider value={{ id, describedBy, invalid: Boolean(error), required }}>
      <div className={cls}>
        {label ? (
          <label className="wc-field__label" htmlFor={id}>
            {label}
            {required ? <span className="wc-field__req"> (required)</span> : null}
          </label>
        ) : null}
        {children}
        {error ? (
          <p className="wc-field__error" id={errorId} role="alert">
            {error}
          </p>
        ) : null}
        {help ? (
          <p className="wc-field__help" id={helpId}>
            {help}
          </p>
        ) : null}
      </div>
    </FieldContext.Provider>
  );
}

/** Merges what the surrounding <Field> knows into a control's own props. */
export function useFieldProps({ id, invalid, ...rest } = {}) {
  const field = useContext(FieldContext);
  const isInvalid = invalid ?? (field ? field.invalid : false);
  return {
    ...rest,
    id: id ?? (field ? field.id : undefined),
    'aria-describedby': rest['aria-describedby'] ?? (field ? field.describedBy : undefined),
    'aria-invalid': isInvalid || undefined,
    'aria-required': rest['aria-required'] ?? ((field && field.required) || undefined),
  };
}
