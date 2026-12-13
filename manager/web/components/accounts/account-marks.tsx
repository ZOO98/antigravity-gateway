import type { SVGProps } from 'react';
import { accountHealth, scheduleState, tierMark, tierPlanMismatch, tosReviewDue } from '@/lib/account-presentation';
import type { Account } from '@/lib/types';

// 账号页专用极简小图标（11–12px 细线性，与原站视觉一致）。
type GlyphProps = SVGProps<SVGSVGElement> & { size?: number };
function Glyph({ size = 11, children, ...props }: GlyphProps & { children: React.ReactNode }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>{children}</svg>;
}
export const LayersGlyph = (p: GlyphProps) => <Glyph {...p}><path d="m12 2 10 5-10 5L2 7Z" /><path d="m2 17 10 5 10-5" /><path d="m2 12 10 5 10-5" /></Glyph>;
export const ShieldGlyph = (p: GlyphProps) => <Glyph {...p}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" /><path d="m9.5 9.5 5 5M14.5 9.5l-5 5" /></Glyph>;
export const ShuffleGlyph = (p: GlyphProps) => <Glyph {...p}><path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5" /></Glyph>;
export const XGlyph = (p: GlyphProps) => <Glyph {...p}><path d="M18 6 6 18M6 6l12 12" /></Glyph>;
const ClockGlyph = (p: GlyphProps) => <Glyph {...p}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></Glyph>;
const HourglassGlyph = (p: GlyphProps) => <Glyph {...p}><path d="M6 2h12M6 22h12M7 2c0 5 10 7 10 10S7 17 7 22M17 2c0 5-10 7-10 10s10 5 10 10" /></Glyph>;
const AlertGlyph = (p: GlyphProps) => <Glyph {...p}><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5M12 16.5h.01" /></Glyph>;
const QuestionGlyph = (p: GlyphProps) => <Glyph {...p}><circle cx="12" cy="12" r="9" strokeDasharray="3 3" /></Glyph>;
const PauseGlyph = (p: GlyphProps) => <Glyph {...p}><path d="M9 5v14M15 5v14" /></Glyph>;
const MoonGlyph = (p: GlyphProps) => <Glyph {...p}><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" /></Glyph>;

/** 极简小号直角套餐标签（17px 高，3px 微圆角，拒绝胶囊和大图标）。 */
export function TierTag({ account }: { account: Pick<Account, 'adminTier'> & Partial<Account> }) {
  const mark = tierMark(account);
  const mismatch = account.quota !== undefined ? tierPlanMismatch(account as Account) : '';
  return <span className={`tier-tag tier-${mark.id}${mismatch ? ' mismatch' : ''}`} title={mismatch || `账号套餐：${mark.label}`}>
    {mark.label}{mismatch ? <i className="tier-warn" aria-label="与上游套餐不一致" /> : null}
  </span>;
}

/** 筛选栏用极小 6px 方形色点。 */
export function TierSwatch({ tierId }: { tierId: string }) {
  return <i className={`tier-swatch tier-sw-${tierId || 'none'}`} aria-hidden="true" />;
}

/** 健康状态：小图标 + 文字，无底框。 */
export function HealthMark({ account, now }: { account: Account; now: number }) {
  const health = accountHealth(account);
  const failure = account.healthMessage || account.lastError;
  const due = tosReviewDue(account, now);
  const icon = health.key === 'healthy' ? <i className="mark-sq" aria-hidden="true" />
    : health.key === 'tos' ? <ShieldGlyph />
    : health.key === 'cooldown' ? <HourglassGlyph />
    : health.key === 'unknown' ? <QuestionGlyph />
    : <AlertGlyph />;
  return <span className={`acc-mark health-${health.key} ${health.tone}`} title={failure || `健康状态：${health.label}`}>
    {icon}<span>{health.label}</span>
    {due ? <ClockGlyph className="mark-due" aria-label="已到自动重检周期" /> : null}
  </span>;
}

/** 调度状态：仅挂机 / 已暂停 / 调度中（无胶囊底框）。 */
export function ScheduleMark({ account, toggling }: { account: Account; toggling?: boolean }) {
  const key = scheduleState(account);
  if (toggling) return <span className="acc-mark sched-saving">保存中…</span>;
  if (key === 'keepalive') {
    return <span className="acc-mark sched-keepalive" title="仅后台保活与定时 TOS 重检，不参与轮询，不计入 New API 统计"><MoonGlyph /><span>仅挂机</span></span>;
  }
  if (key === 'paused') {
    return <span className="acc-mark sched-paused" title="已暂停调度"><PauseGlyph /><span>已暂停</span></span>;
  }
  return null;
}

/** Argon：极小直角方块记号。 */
export function ArgonMark() {
  return <abbr className="argon-mark" title="Argon 账号，已置顶">Ar</abbr>;
}
