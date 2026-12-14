'use client';

import { useState } from 'react';
import { api, ApiError } from '@/lib/api';
import type { Account, ProxySnapshot } from '@/lib/types';
import { ADMIN_TIERS, scheduleState, type ScheduleKey } from '@/lib/account-presentation';
import { Modal } from '@/components/modal';
import { ScheduleSegmentedSlider } from './schedule-segmented-slider';

export function EditAccountDialog({
  account,
  proxies,
  onClose,
  onSaved
}: {
  account: Account;
  proxies: ProxySnapshot | null;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const bindingKey = account.providerType === 'robin' ? `robin:${account.id}` : account.id;
  const initialSchedule = scheduleState(account);
  const [scheduleMode, setScheduleMode] = useState<ScheduleKey>(initialSchedule);
  const [weight, setWeight] = useState(String(account.weight || 1));
  const [tier, setTier] = useState(account.adminTier || '');
  const [note, setNote] = useState(account.note || '');
  const [proxyId, setProxyId] = useState(proxies?.bindings?.[bindingKey] || '');
  const [savedSettings, setSavedSettings] = useState({
    enabled: account.enabled,
    keepaliveOnly: Boolean(account.keepaliveOnly),
    weight: account.weight || 1,
    proxyId
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    setSaving(true);
    setError('');
    const nextEnabled = scheduleMode !== 'paused';
    const nextKeepalive = scheduleMode === 'keepalive';
    try {
      const value = Number(weight);
      if (!Number.isInteger(value) || value < 1 || value > 100) throw new Error('权重必须是 1-100 的整数。');
      const changes = {
        enabled: nextEnabled !== savedSettings.enabled ? nextEnabled : undefined,
        weight: value !== savedSettings.weight ? value : undefined,
        adminTier: tier !== (account.adminTier || '') ? tier : undefined,
        keepaliveOnly: nextKeepalive !== savedSettings.keepaliveOnly ? nextKeepalive : undefined,
        note: note !== (account.note || '') ? note : undefined,
        proxyId: proxies && proxyId !== savedSettings.proxyId ? (proxyId || null) : undefined
      };
      if (Object.values(changes).some((field) => field !== undefined)) {
        await api(`/accounts/${encodeURIComponent(account.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ ...changes, provider: account.providerType })
        });
      }
      onSaved('账号设置已保存');
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'account_note_save_failed') {
        setSavedSettings({ enabled: nextEnabled, keepaliveOnly: nextKeepalive, weight: Number(weight), proxyId });
      }
      setError(err instanceof ApiError || err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title="编辑账号"
      description={account.email || account.id}
      onClose={onClose}
      footer={<>
        <button className="btn ghost" type="button" onClick={onClose}>取消</button>
        <button className="btn" type="button" onClick={save} disabled={saving}>{saving ? '保存中…' : '保存'}</button>
      </>}
    >
      <div className="form-grid">
        <div className="field">
          <label>调度模式</label>
          <ScheduleSegmentedSlider value={scheduleMode} size="normal" disabled={saving} onChange={setScheduleMode} />
          <span className="muted tiny">开启：参与轮询；挂机：仅后台保活与 TOS 重检，不计入 New API 统计；暂停：停止调度。</span>
        </div>
        <div className="field">
          <label htmlFor="admin-tier">账号类型</label>
          <select id="admin-tier" value={tier} onChange={(event) => setTier(event.target.value)} disabled={saving}>
            {ADMIN_TIERS.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </select>
          <span className="muted tiny">Neon/Carbon/Claude 优先走 Ultra/付费 Pro，Hydrogen 走试用 Pro / Free。</span>
        </div>
        <div className="form-row">
          <div className="field">
            <label htmlFor="weight">权重（1-100）</label>
            <input id="weight" type="number" min={1} max={100} value={weight} onChange={(event) => setWeight(event.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="proxy">出口代理</label>
            <select id="proxy" value={proxyId} disabled={!proxies} onChange={(event) => setProxyId(event.target.value)}>
              <option value="">默认出口</option>
              {(proxies?.proxies || []).map((proxy) => <option key={proxy.id} value={proxy.id}>{proxy.name} · {proxy.endpoint}</option>)}
            </select>
            {!proxies ? <span className="muted tiny">代理信息暂不可用，保持原绑定</span> : null}
          </div>
        </div>
        <div className="field">
          <label htmlFor="note">备注（仅管理后台保存）</label>
          <textarea id="note" value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} placeholder="例如：日常主账号、夜间备用" />
        </div>
        {error ? <div className="login-error">{error}</div> : null}
      </div>
    </Modal>
  );
}
