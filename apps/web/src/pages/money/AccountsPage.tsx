import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight, Banknote, Calculator, History, Landmark, Pencil, Plus, Smartphone } from 'lucide-react';
import { ACCOUNT_MOVEMENT_KIND_LABELS, MONEY_ACCOUNT_KIND_LABELS, MONEY_ACCOUNT_KINDS, type MoneyAccountKind } from '@sft/shared';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Modal } from '../../components/Modal';
import { MoneyInput } from '../../components/MoneyInput';
import { useToast } from '../../components/Toast';
import { Alert, Badge, Button, Card, Checkbox, Field, Input, PageHeader, Select, Spinner, cx } from '../../components/ui';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { formatDateTime, formatMoney } from '../../lib/format';
import type { AccountMovementRow, CashCountRow, MoneyAccountView, Reconciliation } from '../../lib/types';

const KIND_ICON: Record<MoneyAccountKind, typeof Banknote> = { cash: Banknote, bank: Landmark, ewallet: Smartphone };

const signed = (n: number) => `${n < 0 ? '−' : n > 0 ? '+' : ''}${formatMoney(Math.abs(n))}`;

/**
 * Where the money physically is: the cash box, the bank account, GCash. The treasurer moves money
 * between them and counts what is really there; the page compares the accounts with the funds.
 */
export function AccountsPage() {
  const { ay, can } = useAuth();
  const queryClient = useQueryClient();
  const toast = useToast();
  const view = useQuery({ queryKey: ['accounts', ay?.id, 'list'], queryFn: () => api<{ accounts: MoneyAccountView[]; reconciliation: Reconciliation }>('/accounts') });
  const open = ay?.status === 'open';
  const isAdviser = can('manage');
  const [transferring, setTransferring] = useState(false);
  const [counting, setCounting] = useState<MoneyAccountView | null>(null);
  const [editing, setEditing] = useState<MoneyAccountView | 'new' | null>(null);
  const [history, setHistory] = useState<MoneyAccountView | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['accounts', ay?.id] });

  if (view.isLoading || !view.data) {
    return (
      <div className="py-10 text-center">
        <Spinner />
      </div>
    );
  }
  const { accounts, reconciliation: r } = view.data;
  const active = accounts.filter((a) => a.isActive);

  return (
    <>
      <PageHeader
        title="Cash & accounts"
        description="Where the organization’s money is: the cash box, the bank, GCash. Count it regularly and check it against the funds."
        actions={
          open && (
            <>
              {active.length > 1 && (
                <Button variant="secondary" onClick={() => setTransferring(true)}>
                  <ArrowLeftRight className="size-4" aria-hidden /> Transfer
                </Button>
              )}
              {isAdviser && (
                <Button onClick={() => setEditing('new')}>
                  <Plus className="size-4" aria-hidden /> Add account
                </Button>
              )}
            </>
          )
        }
      />

      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {accounts.map((a) => {
          const Icon = KIND_ICON[a.kind];
          return (
            <Card key={a.id} className={cx('p-4', !a.isActive && 'opacity-70')}>
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-brand-50 text-brand-700">
                    <Icon className="size-5" aria-hidden />
                  </span>
                  <div className="min-w-0">
                    <p className="truncate font-semibold text-slate-900">{a.name}</p>
                    <p className="truncate text-xs text-slate-500">{a.details || a.kindLabel}</p>
                  </div>
                </div>
                <div className="flex shrink-0 gap-1">
                  {a.isDefault && <Badge tone="brand">Default</Badge>}
                  {!a.isActive && <Badge>Not used</Badge>}
                </div>
              </div>
              <p className="mt-3 text-2xl font-semibold tabular-nums text-slate-900">{formatMoney(a.balance)}</p>
              <p className="mt-1 text-xs text-slate-500">
                {a.lastCount
                  ? `Last counted ${formatDateTime(a.lastCount.countedAt)} by ${a.lastCount.countedByName}: ${formatMoney(a.lastCount.counted)}${a.lastCount.difference ? ` (${signed(a.lastCount.difference)})` : ', matched'}`
                  : 'Not counted yet'}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {open && a.isActive && (
                  <Button size="sm" variant="secondary" onClick={() => setCounting(a)}>
                    <Calculator className="size-4" aria-hidden /> Count
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => setHistory(a)}>
                  <History className="size-4" aria-hidden /> History
                </Button>
                {open && isAdviser && (
                  <Button size="sm" variant="ghost" onClick={() => setEditing(a)}>
                    <Pencil className="size-4" aria-hidden /> Edit
                  </Button>
                )}
              </div>
            </Card>
          );
        })}
      </div>

      <ReconciliationCard r={r} />

      {transferring && (
        <TransferDialog
          accounts={active}
          onClose={() => setTransferring(false)}
          onDone={async (msg) => {
            await refresh();
            toast(msg);
          }}
        />
      )}
      {counting && (
        <CountDialog
          account={counting}
          onClose={() => setCounting(null)}
          onDone={async (msg) => {
            await refresh();
            toast(msg);
          }}
        />
      )}
      {editing && (
        <AccountEditor
          account={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onDone={async (msg) => {
            await refresh();
            toast(msg);
          }}
        />
      )}
      {history && <HistoryModal account={history} onClose={() => setHistory(null)} />}
    </>
  );
}

function Line({ label, value, sub, strong }: { label: string; value: ReactNode; sub?: string; strong?: boolean }) {
  return (
    <div className={cx('flex items-start justify-between gap-4 py-2', strong && 'font-semibold text-slate-900')}>
      <div>
        <p className="text-sm">{label}</p>
        {sub && <p className="text-xs font-normal text-slate-500">{sub}</p>}
      </div>
      <span className="text-sm tabular-nums">{value}</span>
    </div>
  );
}

/** "The books say ₱5,000; show me the ₱5,000." */
function ReconciliationCard({ r }: { r: Reconciliation }) {
  return (
    <Card className="p-4">
      <h2 className="font-semibold text-slate-900">Do the funds match the money?</h2>
      <p className="mt-0.5 text-sm text-slate-500">What the funds say the organization has, against what the accounts hold.</p>
      <div className="mt-3 divide-y divide-slate-100 text-slate-700">
        <Line label="The funds’ balances add up to" value={formatMoney(r.books)} />
        {r.heldByOfficers > 0 && (
          <Line label="Less: cash advances officers still hold" sub="Released, and not yet liquidated or returned" value={`−${formatMoney(r.heldByOfficers)}`} />
        )}
        {r.owedToOfficers > 0 && (
          <Line label="Plus: what the funds still owe officers" sub="Approved spending not yet reimbursed" value={`+${formatMoney(r.owedToOfficers)}`} />
        )}
        <Line label="So the accounts should hold" value={formatMoney(r.expected)} strong />
        <Line label="The accounts hold" value={formatMoney(r.accounts)} strong />
      </div>
      {r.difference === 0 ? (
        <Alert tone="success" className="mt-3" title="They match">
          Every peso in the funds is accounted for.
        </Alert>
      ) : (
        <Alert tone="warning" className="mt-3" title={`Difference of ${signed(r.difference)}`}>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {r.countDifferences !== 0 && <li>{signed(r.countDifferences)} was found short or over in cash counts and recorded.</li>}
            {r.fundAdjustments !== 0 && <li>{signed(r.fundAdjustments)} in fund adjustments changed the funds without moving money.</li>}
            <li>Check that every payment, release and transfer was recorded in the right account.</li>
          </ul>
        </Alert>
      )}
    </Card>
  );
}

function TransferDialog({ accounts, onClose, onDone }: { accounts: MoneyAccountView[]; onClose: () => void; onDone: (msg: string) => Promise<void> }) {
  const [from, setFrom] = useState(accounts.find((a) => a.isDefault)?.id ?? accounts[0]?.id ?? '');
  const [to, setTo] = useState(accounts.find((a) => a.id !== from)?.id ?? '');
  const [amount, setAmount] = useState<number | null>(null);
  const source = accounts.find((a) => a.id === from);
  const target = accounts.find((a) => a.id === to);
  const tooMuch = Boolean(source && amount && amount > source.balance);
  return (
    <ConfirmDialog
      open
      title="Transfer between accounts"
      description="For example, depositing the cash box collection in the bank, or withdrawing cash for a release."
      confirmLabel="Record transfer"
      confirmDisabled={!from || !to || from === to || !amount || amount <= 0 || tooMuch}
      commentLabel="Note"
      commentPlaceholder="e.g. Deposit slip no. 0091"
      onClose={onClose}
      onConfirm={async (note) => {
        await api('/accounts/transfers', { method: 'POST', body: { fromAccountId: from, toAccountId: to, amount, note: note || null } });
        await onDone(`${formatMoney(amount!)} moved from ${source?.name} to ${target?.name}.`);
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="From" htmlFor="transfer-from" hint={source ? `Holds ${formatMoney(source.balance)}` : undefined}>
          <Select id="transfer-from" value={from} onChange={(e) => setFrom(e.target.value)}>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="To" htmlFor="transfer-to" error={from && from === to ? 'Choose another account' : undefined}>
          <Select id="transfer-to" value={to} onChange={(e) => setTo(e.target.value)}>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <Field label="Amount" htmlFor="transfer-amount" error={tooMuch ? `${source?.name} only holds ${formatMoney(source!.balance)}.` : undefined}>
        <MoneyInput id="transfer-amount" value={amount} onChange={setAmount} invalid={tooMuch} />
      </Field>
    </ConfirmDialog>
  );
}

function CountDialog({ account, onClose, onDone }: { account: MoneyAccountView; onClose: () => void; onDone: (msg: string) => Promise<void> }) {
  const [counted, setCounted] = useState<number | null>(null);
  const [adjust, setAdjust] = useState(false);
  const difference = counted === null ? 0 : counted - account.balance;
  return (
    <ConfirmDialog
      open
      title={`Count ${account.name}`}
      description={`Count what is really in ${account.name} (for a bank or GCash, check the app or passbook). As recorded, it should hold ${formatMoney(account.balance)}.`}
      confirmLabel="Save count"
      confirmDisabled={counted === null || counted < 0}
      commentLabel={difference !== 0 ? 'What happened?' : 'Note'}
      commentPlaceholder={difference !== 0 ? 'e.g. Wrong change given on Monday' : 'e.g. Counted with the auditor'}
      commentRequired={adjust && difference !== 0}
      onClose={onClose}
      onConfirm={async (note) => {
        await api(`/accounts/${account.id}/counts`, { method: 'POST', body: { counted, note: note || null, adjust: adjust && difference !== 0 } });
        await onDone(
          difference === 0
            ? `${account.name} counted: it matches.`
            : `${account.name} counted: ${signed(difference)} ${difference < 0 ? 'short' : 'over'}${adjust ? ', recorded' : ''}.`,
        );
      }}
    >
      <Field label="Amount counted" htmlFor="count-amount">
        <MoneyInput id="count-amount" value={counted} onChange={setCounted} />
      </Field>
      {counted !== null && (
        <>
          {difference === 0 ? (
            <Alert tone="success" title="It matches the records." />
          ) : (
            <Alert tone="warning" title={`${formatMoney(Math.abs(difference))} ${difference < 0 ? 'short' : 'over'}`}>
              Count again first. If it is still {difference < 0 ? 'short' : 'over'}, say what happened.
            </Alert>
          )}
          {difference !== 0 && (
            <Checkbox
              checked={adjust}
              onChange={setAdjust}
              label={`Record the ${difference < 0 ? 'shortage' : 'overage'}`}
              description={`${account.name} is then set to ${formatMoney(counted)}, and the ${formatMoney(Math.abs(difference))} shows as an explained difference. Leave it unticked to keep the count only.`}
            />
          )}
        </>
      )}
    </ConfirmDialog>
  );
}

function AccountEditor({ account, onClose, onDone }: { account: MoneyAccountView | null; onClose: () => void; onDone: (msg: string) => Promise<void> }) {
  const [name, setName] = useState(account?.name ?? '');
  const [kind, setKind] = useState<MoneyAccountKind>(account?.kind ?? 'bank');
  const [details, setDetails] = useState(account?.details ?? '');
  const [isActive, setIsActive] = useState(account?.isActive ?? true);
  const [isDefault, setIsDefault] = useState(account?.isDefault ?? false);
  return (
    <ConfirmDialog
      open
      title={account ? `Edit ${account.name}` : 'Add an account'}
      description={account ? undefined : 'A place where the organization keeps money: a bank account, GCash or Maya, or another cash box.'}
      confirmLabel={account ? 'Save' : 'Add account'}
      confirmDisabled={name.trim().length < 2}
      onClose={onClose}
      onConfirm={async () => {
        if (account) {
          await api(`/accounts/${account.id}`, {
            method: 'PATCH',
            body: {
              name: name.trim(),
              kind,
              details: details.trim() || null,
              ...(isActive !== account.isActive ? { isActive } : {}),
              ...(isDefault && !account.isDefault ? { isDefault: true } : {}),
            },
          });
          await onDone(`${name.trim()} saved.`);
        } else {
          await api('/accounts', { method: 'POST', body: { name: name.trim(), kind, details: details.trim() || null } });
          await onDone(`${name.trim()} added.`);
        }
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" htmlFor="account-name">
          <Input id="account-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="e.g. Landbank" />
        </Field>
        <Field label="Type" htmlFor="account-kind">
          <Select id="account-kind" value={kind} onChange={(e) => setKind(e.target.value as MoneyAccountKind)}>
            {MONEY_ACCOUNT_KINDS.map((k) => (
              <option key={k} value={k}>
                {MONEY_ACCOUNT_KIND_LABELS[k]}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <Field label="Details" htmlFor="account-details" optional hint="Never the full account number or a PIN.">
        <Input id="account-details" value={details} maxLength={120} onChange={(e) => setDetails(e.target.value)} placeholder="e.g. Savings ending 4821, held by the treasurer" />
      </Field>
      {account && !account.isDefault && (
        <>
          <Checkbox
            checked={isDefault}
            onChange={setIsDefault}
            disabled={!isActive}
            label="Make this the default account"
            description="Payments and releases go here unless another account is chosen."
          />
          <Checkbox
            checked={!isActive}
            onChange={(v) => setIsActive(!v)}
            disabled={account.isActive && account.balance !== 0}
            label="No longer used"
            description={account.isActive && account.balance !== 0 ? `Move the ${formatMoney(account.balance)} out first.` : 'It is kept in the records but can’t receive money.'}
          />
        </>
      )}
    </ConfirmDialog>
  );
}

function HistoryModal({ account, onClose }: { account: MoneyAccountView; onClose: () => void }) {
  const { ay } = useAuth();
  const data = useQuery({
    queryKey: ['accounts', ay?.id, 'movements', account.id],
    queryFn: () => api<{ items: AccountMovementRow[]; counts: CashCountRow[] }>(`/accounts/${account.id}/movements`),
  });
  const [tab, setTab] = useState<'movements' | 'counts'>('movements');
  return (
    <Modal open title={account.name} subtitle={`Holds ${formatMoney(account.balance)} · every peso in and out, newest first`} onClose={onClose}>
      <div className="mb-3 flex gap-2">
        <Button size="sm" variant={tab === 'movements' ? 'primary' : 'secondary'} onClick={() => setTab('movements')}>
          Money in and out
        </Button>
        <Button size="sm" variant={tab === 'counts' ? 'primary' : 'secondary'} onClick={() => setTab('counts')}>
          Counts ({data.data?.counts.length ?? 0})
        </Button>
      </div>
      {data.isLoading || !data.data ? (
        <div className="p-6 text-center">
          <Spinner />
        </div>
      ) : tab === 'movements' ? (
        data.data.items.length === 0 ? (
          <p className="p-4 text-sm text-slate-500">Nothing has gone in or out yet.</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {data.data.items.map((m) => (
              <li key={m.id} className="flex items-start justify-between gap-4 py-2.5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={m.amount < 0 ? 'amber' : 'green'}>{ACCOUNT_MOVEMENT_KIND_LABELS[m.kind]}</Badge>
                    <span className="text-sm text-slate-800">{m.label}</span>
                  </div>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {formatDateTime(m.createdAt)} · {m.createdByName}
                  </p>
                </div>
                <div className="shrink-0 text-right text-sm tabular-nums">
                  <p className={cx('font-medium', m.amount < 0 ? 'text-red-700' : 'text-emerald-700')}>{signed(m.amount)}</p>
                  <p className="text-xs text-slate-500">{formatMoney(m.balanceAfter)}</p>
                </div>
              </li>
            ))}
          </ul>
        )
      ) : data.data.counts.length === 0 ? (
        <p className="p-4 text-sm text-slate-500">Not counted yet.</p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {data.data.counts.map((c) => (
            <li key={c.id} className="flex items-start justify-between gap-4 py-2.5">
              <div className="min-w-0">
                <p className="text-sm text-slate-800">
                  Counted {formatMoney(c.counted)}, records said {formatMoney(c.expected)}
                </p>
                <p className="mt-0.5 text-xs text-slate-500">
                  {formatDateTime(c.countedAt)} · {c.countedByName}
                  {c.note ? ` · ${c.note}` : ''}
                </p>
              </div>
              <div className="shrink-0 text-right">
                {c.difference === 0 ? (
                  <Badge tone="green">Matched</Badge>
                ) : (
                  <Badge tone={c.adjusted ? 'amber' : 'red'}>
                    {signed(c.difference)} {c.adjusted ? 'recorded' : 'not recorded'}
                  </Badge>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
