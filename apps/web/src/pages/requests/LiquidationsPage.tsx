import { Link, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Banknote, Inbox, ReceiptText } from 'lucide-react';
import { PageHeader } from '../../components/ui';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import type { FundRequestRow } from '../../lib/types';
import { RequestList, Tabs, useRequestCounts } from './RequestsPage';

/** Approved requests and their receipts: releasing the cash, liquidating it, reviewing the receipts, and settling the change. */
export function LiquidationsPage() {
  const { ay, can } = useAuth();
  const [params, setParams] = useSearchParams();
  const counts = useRequestCounts().data;
  const tabs = [
    ...(can('file_requests') ? [{ key: 'mine', label: 'My liquidations', count: counts?.toLiquidate ?? 0 }] : []),
    { key: 'inbox', label: 'To review', count: counts?.liquidations ?? 0 },
    ...(can('manage') ? [{ key: 'all', label: 'All liquidations', count: 0 }] : []),
  ];
  const scope = tabs.find((t) => t.key === params.get('tab'))?.key ?? tabs[0]!.key;
  const list = useQuery({
    queryKey: ['fund-requests', ay?.id, 'liquidations', scope],
    queryFn: () => api<{ items: FundRequestRow[] }>(`/fund-requests?scope=${scope}&stage=liquidation`),
  });

  return (
    <>
      <PageHeader title="Liquidations" />
      <Tabs tabs={tabs} current={scope} onChange={(tab) => setParams({ tab })} />
      <RequestList
        list={list}
        to={(r) => `/liquidations/${r.id}`}
        emptyIcon={scope === 'inbox' ? Inbox : ReceiptText}
        emptyTitle={scope === 'inbox' ? 'Nothing waiting for you' : 'No liquidations yet'}
        emptyBody={
          scope === 'inbox'
            ? 'Cash to release, receipts to review and change to record appear here.'
            : scope === 'mine'
              ? 'Once a fund request of yours is approved, liquidate it here with the receipts.'
              : 'Approved fund requests appear here.'
        }
        hint={(r) =>
          scope !== 'mine' || r.awaitingRelease
            ? null
            : r.status === 'approved'
              ? 'Needs liquidation'
              : r.status === 'revision_requested'
                ? 'Revise and resubmit'
                : null
        }
        action={(r) =>
          r.needsMyAction &&
          r.awaitingRelease &&
          ay?.status === 'open' && (
            <Link
              to={`/liquidations/${r.id}?release=1`}
              className="inline-flex h-9 items-center gap-2 whitespace-nowrap rounded-lg bg-brand-600 px-3 text-sm font-medium text-white hover:bg-brand-700"
            >
              <Banknote className="size-4" aria-hidden /> Release cash
            </Link>
          )
        }
      />
    </>
  );
}
