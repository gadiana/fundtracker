import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Lock, Paperclip, PiggyBank, Plus } from 'lucide-react';
import { INCOME_SOURCE_LABELS, INCOME_SOURCES, type IncomeSource } from '@sft/shared';
import { AccountSelect } from '../../components/AccountSelect';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { FileUploader } from '../../components/FileUploader';
import { MoneyInput } from '../../components/MoneyInput';
import { useToast } from '../../components/Toast';
import { Badge, Button, Card, Checkbox, EmptyState, Field, Input, PageHeader, Select, Spinner, cx } from '../../components/ui';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { formatDate, formatMoney } from '../../lib/format';
import type { AttachedFile, FundRequestOptions, OtherIncomeRow } from '../../lib/types';

/** Today as YYYY-MM-DD in Philippine time. */
const manilaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const SOURCE_HINT: Record<IncomeSource, string> = {
  donation: 'e.g. Alumni Association',
  sponsorship: 'e.g. ABC Printing Services',
  fundraising: 'e.g. Buyers at the booth',
  subsidy: 'e.g. Office of Student Affairs',
  other: 'Who gave the money',
};

/**
 * Money that isn't a student fee: donations, sponsorships, fundraising sales and school
 * subsidies. Each one has a number, a payer and (ideally) a receipt photo, and adds to a fund.
 */
export function IncomePage() {
  const { ay, can } = useAuth();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [source, setSource] = useState<'' | IncomeSource>('');
  const key = ['income', ay?.id, source];
  const list = useQuery({ queryKey: key, queryFn: () => api<{ items: OtherIncomeRow[]; total: number; hidden: number }>(`/income${source ? `?source=${source}` : ''}`) });
  const open = ay?.status === 'open';
  const canRecord = open && (can('manage') || can('collect'));
  const canVoid = open && can('manage');
  /** who records income and may see confidential records can also mark one confidential or not */
  const canMark = canRecord && can('view_confidential');
  const [recording, setRecording] = useState(false);
  const [voiding, setVoiding] = useState<OtherIncomeRow | null>(null);
  const [marking, setMarking] = useState<OtherIncomeRow | null>(null);

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['income', ay?.id] }),
      queryClient.invalidateQueries({ queryKey: ['accounts', ay?.id] }),
      queryClient.invalidateQueries({ queryKey: ['funds', ay?.id] }),
    ]);

  const items = list.data?.items ?? [];

  return (
    <>
      <PageHeader
        title="Other income"
        description="Donations, sponsorships, fundraising sales and school subsidies. Each one adds to a fund, with who gave it and a receipt."
        actions={
          canRecord && (
            <Button onClick={() => setRecording(true)}>
              <Plus className="size-4" aria-hidden /> Record income
            </Button>
          )
        }
      />

      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <label className="block">
          <span className="sr-only">Source</span>
          <Select value={source} onChange={(e) => setSource(e.target.value as '' | IncomeSource)} className="h-9 w-56 text-sm">
            <option value="">All sources</option>
            {INCOME_SOURCES.map((s) => (
              <option key={s} value={s}>
                {INCOME_SOURCE_LABELS[s]}
              </option>
            ))}
          </Select>
        </label>
        {list.data && (
          <p className="text-sm text-slate-600">
            Total received: <span className="font-semibold text-slate-900 tabular-nums">{formatMoney(list.data.total)}</span>
          </p>
        )}
      </div>

      {Boolean(list.data?.hidden) && (
        <p className="mb-3 flex items-center gap-1.5 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
          <Lock className="size-3.5 shrink-0" aria-hidden />
          {list.data!.hidden} confidential record{list.data!.hidden === 1 ? ' is' : 's are'} not shown and not in the total. Only the adviser and positions that see confidential income can see {list.data!.hidden === 1 ? 'it' : 'them'}.
        </p>
      )}

      <Card>
        {list.isLoading ? (
          <div className="p-6 text-center">
            <Spinner />
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={PiggyBank}
            title="No other income yet"
            body="Money from donations, sponsors, fundraising sales or the school is recorded here, so everyone can see where it came from."
          />
        ) : (
          <ul className="divide-y divide-slate-100">
            {items.map((i) => (
              <li key={i.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs text-slate-500">{i.incomeNo}</span>
                    <Badge tone="green">{i.sourceLabel}</Badge>
                    {i.isConfidential && (
                      <Badge tone="amber">
                        <Lock className="size-3" aria-hidden /> Confidential
                      </Badge>
                    )}
                    {i.status === 'voided' && <Badge tone="red">Voided</Badge>}
                    <span className={cx('text-sm font-medium text-slate-900', i.status === 'voided' && 'line-through')}>{i.payerName}</span>
                  </div>
                  <p className="mt-0.5 text-sm text-slate-700">{i.description}</p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {formatDate(i.receivedAt)} · into {i.fund?.name ?? 'a fund'}
                    {i.account ? ` · ${i.account.name}` : ''}
                    {i.reference ? ` · Ref. ${i.reference}` : ''} · recorded by {i.recordedByName}
                  </p>
                  {i.status === 'voided' && (
                    <p className="mt-0.5 text-xs text-red-700">
                      Voided by {i.voidedByName} on {formatDate(i.voidedAt)}: {i.voidReason}
                    </p>
                  )}
                  {i.file && (
                    <a href={i.file.url} target="_blank" rel="noreferrer" className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-brand-700 underline">
                      <Paperclip className="size-3" aria-hidden /> {i.file.name}
                    </a>
                  )}
                </div>
                <div className="flex items-center gap-3 sm:justify-end">
                  <span className={cx('text-sm font-semibold tabular-nums', i.status === 'voided' ? 'text-slate-400 line-through' : 'text-emerald-700')}>
                    +{formatMoney(i.amount)}
                  </span>
                  {canMark && !i.fund?.isConfidential && (
                    <Button size="sm" variant="ghost" onClick={() => setMarking(i)}>
                      {i.isConfidential ? 'Make visible' : 'Make confidential'}
                    </Button>
                  )}
                  {canVoid && i.status === 'posted' && (
                    <Button size="sm" variant="secondary" onClick={() => setVoiding(i)}>
                      Void
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <RecordIncomeDialog
        open={recording}
        onClose={() => setRecording(false)}
        onDone={async (r) => {
          await refresh();
          toast(`${r.incomeNo} recorded: ${formatMoney(r.amount)} into ${r.fund?.name}.`);
        }}
      />

      <ConfirmDialog
        open={Boolean(marking)}
        title={marking ? (marking.isConfidential ? `Make ${marking.incomeNo} visible?` : `Make ${marking.incomeNo} confidential?`) : ''}
        description={
          marking &&
          (marking.isConfidential
            ? 'Everyone who may see other income will see who gave it, what it is for and its receipt.'
            : 'Only the adviser and positions that see confidential income will see its details. Others see “Confidential income” in fund and account histories, and it leaves their total.')
        }
        confirmLabel={marking?.isConfidential ? 'Make visible' : 'Make confidential'}
        onClose={() => setMarking(null)}
        onConfirm={async () => {
          await api(`/income/${marking!.id}`, { method: 'PATCH', body: { isConfidential: !marking!.isConfidential } });
          await refresh();
          toast(`${marking!.incomeNo} is now ${marking!.isConfidential ? 'visible to everyone who sees other income' : 'confidential'}.`);
        }}
      />

      <ConfirmDialog
        open={Boolean(voiding)}
        title={voiding ? `Void ${voiding.incomeNo}?` : ''}
        description={
          voiding &&
          `${formatMoney(voiding.amount)} from ${voiding.payerName} is taken back out of ${voiding.fund?.name} and ${voiding.account?.name}. The record stays, marked as voided.`
        }
        tone="danger"
        confirmLabel="Void income"
        commentLabel="Reason"
        commentPlaceholder="e.g. Recorded twice"
        commentRequired
        onClose={() => setVoiding(null)}
        onConfirm={async (reason) => {
          await api(`/income/${voiding!.id}/void`, { method: 'POST', body: { reason } });
          await refresh();
          toast(`${voiding!.incomeNo} voided.`);
        }}
      />
    </>
  );
}

function RecordIncomeDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: (r: OtherIncomeRow) => Promise<void> }) {
  const { ay, can } = useAuth();
  const options = useQuery({ queryKey: ['fund-request-options', ay?.id], queryFn: () => api<FundRequestOptions>('/fund-requests/options'), enabled: open });
  const [fundId, setFundId] = useState('');
  const [source, setSource] = useState<IncomeSource>('donation');
  const [payerName, setPayerName] = useState('');
  const [description, setDescription] = useState('');
  const [reference, setReference] = useState('');
  const [amount, setAmount] = useState<number | null>(null);
  const [receivedOn, setReceivedOn] = useState(manilaToday());
  const [accountId, setAccountId] = useState('');
  const [files, setFiles] = useState<AttachedFile[]>([]);
  const [confidential, setConfidential] = useState(false);

  const close = () => {
    setFundId('');
    setSource('donation');
    setPayerName('');
    setDescription('');
    setReference('');
    setAmount(null);
    setReceivedOn(manilaToday());
    setAccountId('');
    setFiles([]);
    setConfidential(false);
    onClose();
  };
  const funds = options.data?.funds ?? [];
  const fundIsConfidential = Boolean(funds.find((f) => f.id === fundId)?.isConfidential);
  const ready = Boolean(fundId && payerName.trim() && description.trim() && amount && amount > 0 && receivedOn);

  return (
    <ConfirmDialog
      open={open}
      title="Record other income"
      confirmLabel="Record income"
      confirmDisabled={!ready}
      onClose={close}
      onConfirm={async () => {
        const r = await api<OtherIncomeRow>('/income', {
          method: 'POST',
          body: {
            fundId,
            source,
            payerName: payerName.trim(),
            description: description.trim(),
            reference: reference.trim() || null,
            amount,
            // today: the time now (noon may still be ahead); an earlier day: noon of that day
            receivedAt: receivedOn === manilaToday() ? new Date().toISOString() : `${receivedOn}T12:00:00+08:00`,
            accountId: accountId || null,
            attachmentId: files[0]?.id ?? null,
            isConfidential: confidential,
          },
        });
        await onDone(r);
        close();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Source" htmlFor="income-source">
          <Select id="income-source" value={source} onChange={(e) => setSource(e.target.value as IncomeSource)}>
            {INCOME_SOURCES.map((s) => (
              <option key={s} value={s}>
                {INCOME_SOURCE_LABELS[s]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Goes to fund" htmlFor="income-fund">
          <Select id="income-fund" value={fundId} onChange={(e) => setFundId(e.target.value)}>
            <option value="">Choose a fund</option>
            {funds.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <Field label={source === 'fundraising' ? 'Sold to' : 'Received from'} htmlFor="income-payer">
        <Input id="income-payer" value={payerName} maxLength={150} onChange={(e) => setPayerName(e.target.value)} placeholder={SOURCE_HINT[source]} />
      </Field>
      <Field label="What it is for" htmlFor="income-description">
        <Input
          id="income-description"
          value={description}
          maxLength={300}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={source === 'fundraising' ? 'e.g. T-shirt sales, 20 pieces' : 'e.g. Donation for the Christmas party'}
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Amount" htmlFor="income-amount">
          <MoneyInput id="income-amount" value={amount} onChange={setAmount} />
        </Field>
        <Field label="Date received" htmlFor="income-date">
          <Input id="income-date" type="date" value={receivedOn} max={manilaToday()} onChange={(e) => setReceivedOn(e.target.value)} />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Reference no." htmlFor="income-ref" optional>
          <Input id="income-ref" value={reference} maxLength={60} onChange={(e) => setReference(e.target.value)} placeholder="e.g. acknowledgment receipt no." />
        </Field>
        <AccountSelect id="income-account" label="Received into" value={accountId} onChange={setAccountId} />
      </div>
      <div className="space-y-1.5">
        <p className="text-sm font-medium text-slate-800">Receipt or letter (optional)</p>
        <FileUploader
          files={files}
          onChange={setFiles}
          max={1}
          allowedMime={options.data?.uploadAllowedMime ?? ['image/jpeg', 'image/png', 'application/pdf']}
          maxBytes={options.data?.uploadMaxBytes ?? 10 * 1024 * 1024}
          label="Add a photo or PDF"
        />
      </div>
      {can('view_confidential') &&
        (fundIsConfidential ? (
          <p className="flex items-center gap-1.5 text-xs text-slate-600">
            <Lock className="size-3.5 shrink-0" aria-hidden /> The fund is confidential, so this income is too.
          </p>
        ) : (
          <Checkbox
            checked={confidential}
            onChange={setConfidential}
            label="Confidential"
            description="Only the adviser and positions that see confidential income see who gave it and why. Others see “Confidential income”."
          />
        ))}
    </ConfirmDialog>
  );
}
