import { createContext, useContext, useId } from 'react';
import { cx } from './cx.js';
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
 * In a FormGrid or FormSection, `span="full"` (or 2) makes the field wider than one column.
 * `optional` adds a quiet "Optional" beside the label; `action` puts a node at the right
 * end of the label line (a link such as "Forgot?").
 */
export function Field({ label, help, error, required = false, optional = false, action, span, className, children }) {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [errorId, helpId].filter(Boolean).join(' ') || undefined;
  return (
    <FieldContext.Provider value={{ id, labelId: label ? `${id}-label` : undefined, describedBy, invalid: Boolean(error), required }}>
      <div className={cx('wc-field', span && `wc-field--span-${span}`, error && 'has-error', className)}>
        {label ? (
          <div className="wc-field__labelrow">
            <label className="wc-field__label" id={`${id}-label`} htmlFor={id}>
              {label}
              {/* Read as "(required)"; drawn as a red asterisk (see fields.css). */}
              {required ? <span className="wc-field__req"> (required)</span> : null}
            </label>
            {optional && !required ? <span className="wc-field__optional">Optional</span> : null}
            {action ? <span className="wc-field__action">{action}</span> : null}
          </div>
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
    // A caller's own aria-invalid (a grid cell that validates itself) is left alone.
    'aria-invalid': rest['aria-invalid'] ?? (isInvalid || undefined),
    'aria-required': rest['aria-required'] ?? ((field && field.required) || undefined),
  };
}

/**
 * The id of the surrounding Field's label, for a control that is a group and not one
 * input (a segmented control, a date range): `aria-labelledby={useFieldLabelId()}`.
 * Undefined outside a Field or when the Field has no label.
 */
export function useFieldLabelId() {
  const field = useContext(FieldContext);
  return field ? field.labelId : undefined;
}
