import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Check, ShieldCheck } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.jsx';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatDateTime, formatPct } from '../../lib/format.js';
import { Badge, Banner, Button, Card, DataTable, Dialog, Field, Textarea, useToast } from '../../ui';
import { canSign } from './util.js';

const MIN_COMMENT = 10;

function SignOffDialog({ run, onClose, onSigned }) {
  const toast = useToast();
  const [comment, setComment] = useState('');
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');

  const sign = useMutation({
    mutationFn: () => api.post(`/parallel-runs/${run.id}/sign-off`, { comment: comment.trim() }),
    onSuccess: (next) => {
      toast.success('Comparison signed off');
      onSigned(next);
      onClose();
    },
    onError: (err) => {
      const fields = fieldErrors(err);
      if (fields.comment) setError(errorMessage(err));
      else setProblem(errorMessage(err));
    },
  });

  const submit = (event) => {
    event.preventDefault();
    setProblem('');
    if (comment.trim().length < MIN_COMMENT) {
      setError('Say what you reviewed and why any remaining differences are acceptable (at least 10 characters).');
      return;
    }
    setError('');
    sign.mutate();
  };

  const s = run.summary || {};
  return (
    <Dialog
      open
      onClose={onClose}
      title="Sign off this comparison"
      description={`${formatPct(s.matched_pct)} matched, ${s.breaks ?? 0} of ${s.total ?? 0} figures differ. Your name, the time and these figures are recorded with your comment.`}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="parallel-run-signoff" variant="primary" icon={Check} busy={sign.isPending}>Sign off</Button>
        </>
      )}
    >
      <form id="parallel-run-signoff" onSubmit={submit} className="stack" noValidate>
        {problem ? <Banner tone="error" title="The comparison was not signed off">{problem}</Banner> : null}
        <Field label="Comment" required error={error} help="What you reviewed, and why any remaining differences are acceptable.">
          <Textarea value={comment} onChange={(value) => { setComment(value); if (error) setError(''); }} rows={5} />
        </Field>
      </form>
    </Dialog>
  );
}

/** The Sign-off step: who has signed the comparison off, and the button to do it. */
export function SignOffTab({ run, onSigned }) {
  const { user } = useAuth();
  const firm = useFirmContext();
  const [signing, setSigning] = useState(false);
  const signer = canSign(user);
  const compared = Boolean(run.compared_at);
  const ownRun = compared && user && run.compared_by === user.id;
  const already = (run.signoffs || []).some((s) => !s.superseded && s.signed_by === user?.id);

  let reason;
  if (!compared) reason = 'Run the comparison first.';
  else if (run.stale) reason = 'The files or settings changed after the last comparison. It has to be run again before it can be signed off.';
  else if (already) reason = 'You have already signed off this comparison.';
  else if (ownRun && !firm.allow_self_approval) reason = 'You ran this comparison, so someone else has to sign it off.';

  return (
    <div className="stack">
      <Card
        title="Sign-off"
        description="A checker or an administrator signs off the comparison as it stands, with a comment. The person who ran the comparison cannot sign it off, unless the firm allows people to approve their own work. If files or settings change afterwards, the sign-off is marked as superseded and the new comparison needs a new one."
        actions={signer ? <Button variant="primary" icon={ShieldCheck} disabledReason={reason} onClick={() => setSigning(true)}>Sign off</Button> : null}
        flush
      >
        {!signer ? <p className="parallel-run-cardnote parallel-run-cardnote--in">Only checkers and administrators can sign off.</p> : null}
        <DataTable
          caption="Sign-offs"
          frame={false}
          maxHeight="none"
          rows={run.signoffs || []}
          columns={[
            { key: 'signed_by_name', label: 'Signed off by', width: 180 },
            { key: 'signed_at', label: 'When', width: 170, render: (s) => formatDateTime(s.signed_at) },
            { key: 'matched_pct', label: 'Matched then', align: 'right', width: 130, render: (s) => <span className="num">{formatPct(s.summary?.matched_pct)}</span> },
            { key: 'breaks', label: 'Differences then', align: 'right', width: 150, render: (s) => <span className="num">{s.summary?.breaks ?? '—'}</span> },
            { key: 'comment', label: 'Comment', wrap: true },
            { key: 'state', label: 'Status', width: 130, render: (s) => (s.superseded ? <Badge tooltip="Files or settings changed after this sign-off.">Superseded</Badge> : <Badge tone="positive">Current</Badge>) },
          ]}
          empty={{ icon: ShieldCheck, title: 'Not signed off yet', description: compared ? 'Review the differences under Results, then sign off here.' : 'Run the comparison, review the differences, then sign off here.' }}
        />
      </Card>
      {signing ? <SignOffDialog run={run} onClose={() => setSigning(false)} onSigned={onSigned} /> : null}
    </div>
  );
}
