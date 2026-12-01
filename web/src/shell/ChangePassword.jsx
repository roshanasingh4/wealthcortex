import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../lib/api.js';
import { Button, Dialog, Field, TextInput, useToast } from '../ui';

const BLANK = { current_password: '', new_password: '', confirm: '' };

/** The dialog behind "Change password" in the user menu. */
export function ChangePassword({ open, onClose }) {
  const toast = useToast();
  const [values, setValues] = useState(BLANK);
  const [errors, setErrors] = useState({});

  useEffect(() => {
    if (open) {
      setValues(BLANK);
      setErrors({});
    }
  }, [open]);

  const change = useMutation({
    mutationFn: () => api.post('/auth/change-password', { current_password: values.current_password, new_password: values.new_password }),
    onSuccess: () => {
      toast.success('Password changed');
      onClose();
    },
    onError: (error) => {
      const found = fieldErrors(error);
      setErrors(Object.keys(found).length ? found : { form: errorMessage(error) });
    },
  });

  const set = (key) => (value) => {
    setValues((current) => ({ ...current, [key]: value }));
    setErrors((current) => ({ ...current, [key]: undefined, form: undefined }));
  };

  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!values.current_password) found.current_password = 'Enter your current password.';
    if (values.new_password.length < 8) found.new_password = 'Use at least 8 characters.';
    else if (values.new_password !== values.confirm) found.confirm = 'This does not match the new password.';
    setErrors(found);
    if (!Object.keys(found).length) change.mutate();
  };

  return (
    <Dialog
      open={open}
      onClose={change.isPending ? undefined : onClose}
      dismissable={!change.isPending}
      title="Change password"
      size="sm"
      footer={
        <>
          <Button onClick={onClose} disabled={change.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="wc-change-password" variant="primary" busy={change.isPending}>
            Change password
          </Button>
        </>
      }
    >
      <form id="wc-change-password" onSubmit={submit} noValidate className="stack">
        <Field label="Current password" error={errors.current_password}>
          <TextInput type="password" autoComplete="current-password" value={values.current_password} onChange={set('current_password')} />
        </Field>
        <Field label="New password" help="At least 8 characters." error={errors.new_password}>
          <TextInput type="password" autoComplete="new-password" value={values.new_password} onChange={set('new_password')} />
        </Field>
        <Field label="New password again" error={errors.confirm}>
          <TextInput type="password" autoComplete="new-password" value={values.confirm} onChange={set('confirm')} />
        </Field>
        {errors.form ? (
          <p className="wc-field__error" role="alert">
            {errors.form}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
