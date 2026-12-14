import type { ScheduleKey } from '@/lib/account-presentation';

const OPTIONS: Array<{ key: ScheduleKey; label: string; title: string }> = [
  { key: 'active', label: '开启', title: '参与调度与额度刷新' },
  { key: 'keepalive', label: '挂机', title: '仅后台保活与重检，不参与请求轮询' },
  { key: 'paused', label: '暂停', title: '暂停调度与保活' }
];

/** 三段式调度滑块（开启 / 挂机 / 暂停），对齐小程序分段滑块视觉与交互。 */
export function ScheduleSegmentedSlider({
  value,
  disabled,
  busy,
  size = 'compact',
  ariaLabel = '调度模式',
  onChange
}: {
  value: ScheduleKey;
  disabled?: boolean;
  busy?: boolean;
  size?: 'compact' | 'normal';
  ariaLabel?: string;
  onChange: (next: ScheduleKey) => void;
}) {
  const activeIndex = Math.max(0, OPTIONS.findIndex((item) => item.key === value));
  return (
    <div
      className={`sched-slider${size === 'normal' ? ' normal' : ''}${busy ? ' busy' : ''}`}
      data-mode={value}
      role="radiogroup"
      aria-label={ariaLabel}
    >
      <span
        className="sched-slider-thumb"
        aria-hidden="true"
        style={{ transform: `translateX(${activeIndex * 100}%)` }}
      />
      {OPTIONS.map((option) => {
        const active = option.key === value;
        return (
          <button
            key={option.key}
            type="button"
            role="radio"
            aria-checked={active}
            title={busy ? '保存中…' : option.title}
            className={`sched-slider-btn${active ? ' is-active' : ''}`}
            disabled={disabled || busy}
            onClick={() => { if (!active) onChange(option.key); }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
