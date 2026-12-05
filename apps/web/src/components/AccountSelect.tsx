import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import type { AccountOption } from '../lib/types';
import { Field, Select } from './ui';

/** The active money accounts (cash box, bank, GCash) of this AY, for the treasurer and the adviser. */
export function useAccountOptions(enabled = true) {
  const { ay } = useAuth();
  return useQuery({
    queryKey: ['accounts', ay?.id, 'options'],
    queryFn: () => api<{ accounts: AccountOption[] }>('/accounts/options'),
    enabled,
    staleTime: 60_000,
  });
}

/**
 * "Received into" / "Paid from": which account the money went into or came out of. Shown only when
 * there is more than one account; otherwise the default account (the cash box) is used.
 * An empty value means the default account.
 */
export function AccountSelect({
  id,
  label,
  value,
  onChange,
  always,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (accountId: string) => void;
  /** show even with a single account */
  always?: boolean;
}) {
  const accounts = useAccountOptions().data?.accounts ?? [];
  if (accounts.length < 2 && !always) return null;
  const fallback = accounts.find((a) => a.isDefault)?.id ?? '';
  return (
    <Field label={label} htmlFor={id}>
      <Select id={id} value={value || fallback} onChange={(e) => onChange(e.target.value)}>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </Select>
    </Field>
  );
}
