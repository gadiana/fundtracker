import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArchiveRestore, DatabaseBackup, Download, Trash2, Upload } from 'lucide-react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useToast } from '../../components/Toast';
import { Alert, Badge, Button, Card, EmptyState, Field, Input, Spinner } from '../../components/ui';
import { api, ApiError, errorMessage, sendForm } from '../../lib/api';
import { formatBytes, formatDateTime, timeAgo } from '../../lib/format';

interface Backup {
  id: string;
  kind: 'automatic' | 'manual' | 'before_restore';
  createdAt: string;
  createdByName: string;
  sizeBytes: number;
  tableCount: number;
  rowCount: number;
  note: string | null;
}
interface BackupList {
  items: Backup[];
  keepAutomatic: number;
  maxUploadBytes: number;
}

const KIND: Record<Backup['kind'], { label: string; tone: 'blue' | 'gray' | 'amber' }> = {
  automatic: { label: 'Automatic', tone: 'gray' },
  manual: { label: 'Made by hand', tone: 'blue' },
  before_restore: { label: 'Before a restore', tone: 'amber' },
};

/** Two days without a backup is worth a warning: the daily one should never be that old. */
const STALE_MS = 2 * 24 * 60 * 60_000;

async function download(backup: Backup) {
  // a quick request first, so an expired sign-in is renewed before the file is fetched
  await api('/backups');
  const res = await fetch(`/api/backups/${backup.id}/download`, { credentials: 'same-origin' });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new ApiError(res.status, body?.error?.code ?? 'DOWNLOAD', body?.error?.message ?? 'The backup could not be downloaded.');
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'fundtracker-backup.sftbak';
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Restoring signs everyone out: start again from the sign-in page, with nothing kept in memory. */
const afterRestore = () => window.location.assign('/login?reason=restored');

/** Not tied to the selected school year: a backup holds all of them. */
export function BackupSection(_props: { settings?: unknown }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const list = useQuery({ queryKey: ['backups'], queryFn: () => api<BackupList>('/backups'), retry: false });
  const [making, setMaking] = useState(false);
  const [restoring, setRestoring] = useState<{ backup?: Backup; file?: File } | null>(null);
  const [removing, setRemoving] = useState<Backup | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [typed, setTyped] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);

  if (list.error) {
    const forbidden = list.error instanceof ApiError && list.error.status === 403;
    return (
      <Card className="p-5">
        <h2 className="font-semibold text-slate-900">Backup & recovery</h2>
        <Alert tone={forbidden ? 'info' : 'error'} className="mt-4">
          {forbidden ? 'A backup holds every school year, so only an adviser of the current school year can make or restore one.' : errorMessage(list.error)}
        </Alert>
      </Card>
    );
  }

  const items = list.data?.items ?? [];
  const latest = items[0];
  const stale = !latest || Date.now() - new Date(latest.createdAt).getTime() > STALE_MS;
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['backups'] });

  function openRestore(target: { backup?: Backup; file?: File }) {
    setPassword('');
    setTyped('');
    setRestoring(target);
  }

  async function restore() {
    if (!restoring) return;
    if (restoring.backup) {
      await api(`/backups/${restoring.backup.id}/restore`, { method: 'POST', body: { password, confirm: typed } });
    } else if (restoring.file) {
      const form = new FormData();
      form.append('password', password);
      form.append('confirm', typed);
      form.append('file', restoring.file);
      await sendForm('/backups/restore-file', form);
    }
    afterRestore();
  }

  function pickFile(file: File | undefined) {
    if (fileInput.current) fileInput.current.value = '';
    if (!file) return;
    setProblem(null);
    if (list.data && file.size > list.data.maxUploadBytes) {
      setProblem(`That file is too large to be a backup of this system (the limit is ${formatBytes(list.data.maxUploadBytes)}).`);
      return;
    }
    openRestore({ file });
  }

  return (
    <>
      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-semibold text-slate-900">Backup & recovery</h2>
            <p className="mt-1 text-sm text-slate-500">
              A backup holds every record of every school year: students, payments, funds, requests, members, settings and the logs. Receipts and photos stay
              in file storage, which never deletes them.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => fileInput.current?.click()}>
              <Upload className="size-4" aria-hidden />
              Restore from a file
            </Button>
            <Button onClick={() => setMaking(true)}>
              <DatabaseBackup className="size-4" aria-hidden />
              Back up now
            </Button>
            <input ref={fileInput} type="file" accept=".sftbak" className="hidden" aria-label="Backup file to restore" onChange={(e) => pickFile(e.target.files?.[0])} />
          </div>
        </div>

        <ul className="mt-4 space-y-1.5 text-sm text-slate-600">
          <li>
            <span className="font-medium text-slate-800">Automatic:</span> every day at about 2:00 AM. The last {list.data?.keepAutomatic ?? 14} are kept; backups
            you make yourself stay until you delete them.
          </li>
          <li>
            <span className="font-medium text-slate-800">Private:</span> backup files are encrypted and can only be restored by this system. Keep downloaded
            copies somewhere safe all the same.
          </li>
        </ul>

        {problem && (
          <Alert className="mt-4">{problem}</Alert>
        )}
        {!list.isLoading && stale && (
          <Alert tone="warning" className="mt-4">
            {latest ? `The latest backup is from ${timeAgo(latest.createdAt)}. ` : 'There is no backup yet. '}
            Make one now with Back up now.
          </Alert>
        )}
      </Card>

      <Card className="overflow-hidden">
        <div className="border-b border-slate-100 px-5 py-3">
          <h3 className="font-medium text-slate-900">Backups</h3>
        </div>
        {list.isLoading ? (
          <div className="py-10 text-center">
            <Spinner />
          </div>
        ) : items.length === 0 ? (
          <div className="p-5">
            <EmptyState icon={DatabaseBackup} title="No backups yet" body="The first automatic backup is made tonight, or make one now." />
          </div>
        ) : (
          <ul className="divide-y divide-slate-100">
            {items.map((b) => (
              <li key={b.id} className="flex flex-col gap-3 px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-slate-900">{formatDateTime(b.createdAt)}</span>
                    <Badge tone={KIND[b.kind].tone}>{KIND[b.kind].label}</Badge>
                  </div>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {b.kind === 'automatic' ? 'Made by the system' : `Made by ${b.createdByName}`} · {b.rowCount.toLocaleString('en-PH')} records · {formatBytes(b.sizeBytes)}
                  </p>
                  {b.note && <p className="mt-0.5 break-words text-xs text-slate-600">{b.note}</p>}
                </div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={downloading === b.id}
                    onClick={async () => {
                      setDownloading(b.id);
                      setProblem(null);
                      try {
                        await download(b);
                        refresh();
                      } catch (err) {
                        setProblem(errorMessage(err));
                      } finally {
                        setDownloading(null);
                      }
                    }}
                  >
                    <Download className="size-4" aria-hidden />
                    Download
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => openRestore({ backup: b })}>
                    <ArchiveRestore className="size-4" aria-hidden />
                    Restore
                  </Button>
                  <Button variant="ghost" size="sm" aria-label={`Delete the backup of ${formatDateTime(b.createdAt)}`} onClick={() => setRemoving(b)}>
                    <Trash2 className="size-4" aria-hidden />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <ConfirmDialog
        open={making}
        title="Back up the whole system now?"
        description="Every record of every school year is saved. It takes a few seconds."
        confirmLabel="Back up now"
        commentLabel="Note"
        commentPlaceholder="e.g. Before closing AY 2026-2027"
        onConfirm={async (note) => {
          await api('/backups', { method: 'POST', body: { note: note.trim() || undefined } });
          await refresh();
          toast('Backup made.');
        }}
        onClose={() => setMaking(false)}
      />

      <ConfirmDialog
        open={!!removing}
        title="Delete this backup?"
        description={removing && `The backup of ${formatDateTime(removing.createdAt)} will be gone for good. Downloaded copies of it can still be restored.`}
        confirmLabel="Delete backup"
        tone="danger"
        onConfirm={async () => {
          await api(`/backups/${removing!.id}`, { method: 'DELETE' });
          await refresh();
          toast('Backup deleted.');
        }}
        onClose={() => setRemoving(null)}
      />

      <ConfirmDialog
        open={!!restoring}
        title={restoring?.backup ? `Restore the backup of ${formatDateTime(restoring.backup.createdAt)}?` : 'Restore this backup file?'}
        description={
          <>
            {restoring?.file && <p className="mb-2 break-all font-medium text-slate-700">{restoring.file.name}</p>}
            <ul className="list-disc space-y-1 pl-5">
              <li>Every record of every school year is replaced by the one in the backup. Anything entered after it was made is removed.</li>
              <li>A backup of everything as it is now is made first, so you can undo this.</li>
              <li>Everyone is signed out, and signs in with the password they had when the backup was made.</li>
            </ul>
          </>
        }
        confirmLabel="Restore"
        tone="danger"
        confirmDisabled={!password || typed.trim().toUpperCase() !== 'RESTORE'}
        onConfirm={restore}
        onClose={() => setRestoring(null)}
      >
        <Field label="Your password" htmlFor="restore-password">
          <Input id="restore-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Field label="Type RESTORE to confirm" htmlFor="restore-confirm">
          <Input id="restore-confirm" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="RESTORE" />
        </Field>
      </ConfirmDialog>
    </>
  );
}
