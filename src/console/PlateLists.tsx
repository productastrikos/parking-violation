/**
 * Plate lists — set on the laptop, carried to every device at each USB handover:
 *   exempt  staff, VIP and People of Determination permits: the device warns
 *           "Exempt vehicle — do not issue a fine" when the guard enters the plate
 *   watch   vehicles to look out for: the device warns with the reason
 * Repeat offenders are added to the devices' watch list automatically (from the records).
 * Server: /api/plate-lists (server/index.js), stored in store.json `plateLists`.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Plus, ShieldCheck, Siren, Trash2, Upload } from 'lucide-react';
import { EMIRATES, fmtDateTime, request, type PlateListEntry } from '../lib/api';
import { PlateChip } from '../lib/ui';
import type { Live } from './useLive';
import { Modal, useToast } from './parts';

type ListId = 'exempt' | 'watch';
const LISTS: Record<ListId, { label: string; help: string; reasonHint: string }> = {
  exempt: {
    label: 'Exempt',
    help: 'Vehicles that must not be fined — staff, VIP, People of Determination permits. When a guard enters one of these plates, the device says “Exempt vehicle — do not issue a fine”.',
    reasonHint: 'e.g. Staff permit 2231 · VIP · PoD permit',
  },
  watch: {
    label: 'Watch',
    help: 'Vehicles to look out for. The device warns the guard with your reason. Repeat offenders are added to every device’s watch list automatically.',
    reasonHint: 'e.g. Reported abandoned · Towing order',
  },
};

export function PlateListsModal({ live, onClose }: { live: Live; onClose: () => void }) {
  const toast = useToast();
  const [list, setList] = useState<ListId>('exempt');
  const [data, setData] = useState<Record<ListId, PlateListEntry[]> | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ emirate: 'AD', code: '', number: '', reason: '', until: '' });
  const [q, setQ] = useState('');
  const file = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      setData(await request<Record<ListId, PlateListEntry[]>>('/api/plate-lists', { token: live.token }));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }, [live.token, toast]);
  useEffect(() => void load(), [load]);

  async function add() {
    setBusy(true);
    try {
      await request(`/api/plate-lists/${list}`, { method: 'POST', token: live.token, body: JSON.stringify(form) });
      toast(`Added to the ${LISTS[list].label.toLowerCase()} list — devices get it at their next plug-in`);
      setForm((f) => ({ ...f, code: '', number: '', reason: '', until: '' }));
      await load();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }
  async function remove(e: PlateListEntry) {
    if (!window.confirm(`Take ${[e.plate.emirate, e.plate.code, e.plate.number].filter(Boolean).join(' ')} off the ${LISTS[list].label.toLowerCase()} list?`)) return;
    try {
      await request(`/api/plate-lists/${list}/${encodeURIComponent(e.key)}`, { method: 'DELETE', token: live.token });
      await load();
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }
  async function importCsv(f: File) {
    setBusy(true);
    try {
      const csv = await f.text();
      const r = await request<{ added: number; skipped: number[] }>(`/api/plate-lists/${list}/import`, { method: 'POST', token: live.token, body: JSON.stringify({ csv }), timeoutMs: 60_000 });
      toast(`${r.added} plate${r.added === 1 ? '' : 's'} imported${r.skipped.length ? ` · ${r.skipped.length} line${r.skipped.length === 1 ? '' : 's'} not read (${r.skipped.slice(0, 5).join(', ')})` : ''}`);
      await load();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
      if (file.current) file.current.value = '';
    }
  }

  const rows = (data?.[list] ?? []).filter((r) => !q || `${r.plate.emirate} ${r.plate.code} ${r.plate.number} ${r.reason}`.toLowerCase().includes(q.toLowerCase()));
  const today = new Date().toISOString().slice(0, 10);

  return (
    <Modal title="Plate lists — exempt and watch" onClose={onClose} wide>
      <div className="c-seg" role="tablist" style={{ marginBottom: 10 }}>
        {(Object.keys(LISTS) as ListId[]).map((id) => (
          <button key={id} role="tab" aria-selected={list === id} className={`btn btn-sm ${list === id ? 'btn-primary' : ''}`} onClick={() => setList(id)}>
            {id === 'exempt' ? <ShieldCheck size={14} /> : <Siren size={14} />} {LISTS[id].label} ({data?.[id]?.length ?? '…'})
          </button>
        ))}
      </div>
      <p className="muted" style={{ marginTop: 0 }}>
        {LISTS[list].help} Devices get the lists every time they are plugged into this laptop.
      </p>

      <div className="c-plates-add">
        <select className="input" value={form.emirate} onChange={(e) => setForm({ ...form, emirate: e.target.value })} aria-label="Emirate">
          {EMIRATES.map((e) => (
            <option key={e.id} value={e.id}>
              {e.label}
            </option>
          ))}
        </select>
        <input className="input" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase().slice(0, 3) })} placeholder="Code" aria-label="Plate code" />
        <input className="input" value={form.number} inputMode="numeric" onChange={(e) => setForm({ ...form, number: e.target.value.replace(/\D/g, '').slice(0, 6) })} placeholder="Number" aria-label="Plate number" />
        <input className="input c-plates-reason" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} placeholder={LISTS[list].reasonHint} aria-label="Reason" />
        <input className="input" type="date" min={today} value={form.until} onChange={(e) => setForm({ ...form, until: e.target.value })} aria-label="Valid until (optional)" title="Valid until (optional)" />
        <button className="btn btn-primary" disabled={busy || !form.number} onClick={() => void add()}>
          {busy ? <Loader2 size={15} className="spin" /> : <Plus size={15} />} Add
        </button>
      </div>
      <div className="c-plates-tools">
        <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search plate or reason" aria-label="Search" />
        <span style={{ flex: 1 }} />
        <input ref={file} type="file" accept=".csv,text/csv,text/plain" hidden onChange={(e) => e.target.files?.[0] && void importCsv(e.target.files[0])} />
        <button className="btn btn-sm" disabled={busy} onClick={() => file.current?.click()} title="Columns: emirate, code, number, reason, until (YYYY-MM-DD)">
          <Upload size={14} /> Import CSV
        </button>
      </div>
      <div className="faint" style={{ fontSize: 12, margin: '4px 0 8px' }}>
        CSV columns: <span className="mono">emirate, code, number, reason, until</span> — for example <span className="mono">AD, 13, 48217, Staff permit 2231, 2027-06-30</span>. “until” is optional.
      </div>

      <div className="c-table-wrap" style={{ maxHeight: 340 }}>
        <table className="c-table">
          <thead>
            <tr>
              <th>Plate</th>
              <th>Reason</th>
              <th>Valid until</th>
              <th>Added</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {!data ? (
              <tr>
                <td colSpan={5} className="faint">
                  <Loader2 size={14} className="spin" /> Loading…
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={5} className="faint">
                  {q ? 'No match.' : 'Nothing on this list yet.'}
                </td>
              </tr>
            ) : (
              rows.map((r) => (
                <tr key={r.key} className={r.until && r.until < today ? 'is-muted' : ''}>
                  <td>
                    <PlateChip plate={r.plate} />
                  </td>
                  <td>{r.reason || <span className="faint">—</span>}</td>
                  <td>{r.until ? (r.until < today ? `${r.until} (expired)` : r.until) : <span className="faint">no end</span>}</td>
                  <td className="faint">
                    {fmtDateTime(r.addedAt)} · {r.addedBy}
                  </td>
                  <td className="num">
                    <button className="icon-btn" aria-label="Remove" title="Remove from the list" onClick={() => void remove(r)}>
                      <Trash2 size={15} />
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}
