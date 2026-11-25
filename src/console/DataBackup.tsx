/**
 * The laptop's data: disk space, and "Back up to USB drive"
 * (server/lib/backup.js). Nothing on the laptop is removed by age, so the
 * dashboard warns when the disk fills up or no backup was made this week.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, HardDrive, Loader2, RefreshCw, Usb } from 'lucide-react';
import { fmtDateTime, request } from '../lib/api';
import type { Live } from './useLive';
import { Modal, useToast } from './parts';

interface Drive {
  root: string;
  label: string;
  free: number;
  total: number;
  removable: boolean;
}
interface Job {
  state: 'running' | 'done' | 'error';
  message: string;
  done: number;
  total: number;
  dest: string;
}
export interface StorageStatus {
  dataDir: string;
  disk: { free: number; total: number; used: number };
  data: { bytes: number; files: number };
  lastBackup: { at: number; dest: string; tickets: number; photos: number; by?: string } | null;
  warnings: string[];
  drives: Drive[];
  job: Job | null;
}
const gb = (b: number) => `${(b / 1024 ** 3).toFixed(b < 10 * 1024 ** 3 ? 1 : 0)} GB`;

/** Storage status, re-read every 10 minutes (and after a backup). */
export function useStorage(token: string) {
  const [st, setSt] = useState<StorageStatus | null>(null);
  const reload = useCallback(async () => {
    try {
      setSt(await request<StorageStatus>('/api/system/storage', { token, timeoutMs: 30_000 }));
    } catch {
      /* keep the last */
    }
  }, [token]);
  useEffect(() => {
    void reload();
    const t = setInterval(() => void reload(), 10 * 60_000);
    return () => clearInterval(t);
  }, [reload]);
  return { st, reload };
}

export function DataBackupModal({ live, onClose, onChanged }: { live: Live; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const { st, reload } = useStorage(live.token);
  const [root, setRoot] = useState('');
  const [job, setJob] = useState<Job | null>(null);

  useEffect(() => {
    if (!root && st?.drives.length) setRoot((st.drives.find((d) => d.removable) ?? st.drives[0]).root);
  }, [st, root]);
  useEffect(() => {
    if (job?.state !== 'running') return;
    const t = setInterval(async () => {
      const r = await request<{ job: Job }>('/api/system/backup', { token: live.token }).catch(() => null);
      if (r?.job) setJob(r.job);
      if (r?.job && r.job.state !== 'running') {
        void reload();
        onChanged();
      }
    }, 700);
    return () => clearInterval(t);
  }, [job?.state, live.token, reload, onChanged]);

  async function backup() {
    try {
      const r = await request<{ job: Job }>('/api/system/backup', { method: 'POST', token: live.token, body: JSON.stringify({ root }) });
      setJob(r.job);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }

  const drive = st?.drives.find((d) => d.root === root);
  return (
    <Modal title="Data and backup" onClose={onClose}>
      {!st ? (
        <p className="faint">
          <Loader2 size={14} className="spin" /> Reading the disk…
        </p>
      ) : (
        <>
          <div className="c-data-row">
            <HardDrive size={18} />
            <div style={{ flex: 1 }}>
              <b>This laptop</b> — {gb(st.disk.free)} free of {gb(st.disk.total)} ({Math.round(st.disk.used * 100)}% used)
              <div className="c-data-bar" aria-hidden>
                <span style={{ width: `${Math.round(st.disk.used * 100)}%` }} className={st.disk.used >= 0.85 ? 'is-warn' : ''} />
              </div>
              <div className="faint" style={{ fontSize: 12 }}>
                Park Patrol data: {gb(st.data.bytes)} in {st.data.files.toLocaleString('en-US')} files · <span className="mono">{st.dataDir}</span>
              </div>
            </div>
          </div>
          <p className="muted" style={{ fontSize: 13 }}>
            Nothing here is removed by age: tickets, photos, fines and logs stay until a person deletes them, and a copy of the data is saved every day. A laptop can fail — back up to a USB drive at least once a week.
          </p>
          {st.warnings.map((w) => (
            <div key={w} className="c-data-warn">
              <AlertTriangle size={15} /> {w}
            </div>
          ))}
          {st.lastBackup && (
            <div className="c-data-ok">
              <CheckCircle2 size={15} /> Last backup {fmtDateTime(st.lastBackup.at)}
              {st.lastBackup.by ? ` by ${st.lastBackup.by}` : ''}: {st.lastBackup.tickets} tickets, {st.lastBackup.photos} photos → <span className="mono">{st.lastBackup.dest}</span>
            </div>
          )}

          <h4 style={{ margin: '16px 0 8px' }}>
            <Usb size={15} style={{ verticalAlign: '-2px' }} /> Back up to a USB drive
          </h4>
          {st.drives.length === 0 ? (
            <div className="c-data-warn">
              <AlertTriangle size={15} /> No USB drive found. Plug one in, then press Refresh.
            </div>
          ) : (
            <div className="c-data-drives">
              {st.drives.map((d) => (
                <label key={d.root} className={`c-data-drive${root === d.root ? ' is-on' : ''}`}>
                  <input type="radio" name="drive" checked={root === d.root} onChange={() => setRoot(d.root)} />
                  <span>
                    <b>{d.label}</b>
                    <span className="faint">
                      {' '}
                      · {gb(d.free)} free{d.removable ? ' · removable' : ''}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          )}
          {drive && st.data.bytes > drive.free && (
            <div className="c-data-warn">
              <AlertTriangle size={15} /> This drive has less free space ({gb(drive.free)}) than the data ({gb(st.data.bytes)}). The first backup may not fit.
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 12, alignItems: 'center' }}>
            <button className="btn btn-primary" disabled={!root || job?.state === 'running'} onClick={() => void backup()}>
              {job?.state === 'running' ? <Loader2 size={15} className="spin" /> : <Usb size={15} />} Back up now
            </button>
            <button className="btn" onClick={() => void reload()}>
              <RefreshCw size={15} /> Refresh
            </button>
          </div>
          {job && (
            <div className={job.state === 'error' ? 'c-data-warn' : job.state === 'done' ? 'c-data-ok' : 'faint'} style={{ marginTop: 10 }}>
              {job.state === 'running' ? `Copying… ${Math.min(job.done, job.total)} of ${job.total} files` : job.message}
            </div>
          )}
          <p className="faint" style={{ fontSize: 12, marginTop: 12 }}>
            On the drive: <span className="mono">ParkPatrol-Backups</span> — a copy of the records for every backup, and the photos (only new ones are copied each time). Nothing on the drive is deleted. Keep the drive somewhere safe, away from the laptop.
          </p>
        </>
      )}
    </Modal>
  );
}
