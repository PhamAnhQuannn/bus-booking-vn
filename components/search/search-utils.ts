export function formatVnDate(dateStr: string): string {
  const [year, month, day] = dateStr.split('-').map(Number);
  const d = new Date(year, month - 1, day);
  return d.toLocaleDateString('vi-VN', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

export function shiftDate(dateStr: string, days: number): string {
  const [year, month, day] = dateStr.split('-').map(Number);
  const d = new Date(year, month - 1, day);
  d.setDate(d.getDate() + days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Ho_Chi_Minh',
  });
}

export function arrivalIso(departIso: string, durationMinutes: number): string {
  return new Date(new Date(departIso).getTime() + durationMinutes * 60000).toISOString();
}

/**
 * Whole-day difference (arrival − departure) in the VN calendar (Asia/Ho_Chi_Minh).
 * 0 = same day, N>0 = arrives N calendar days later. Used to render a "+N ngày"
 * badge when a long trip's arrival clock time crosses midnight (otherwise formatTime
 * drops the date and a next-day 14:00 looks like it lands the same morning).
 */
export function vnDayOffset(departIso: string, arriveIso: string): number {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }); // YYYY-MM-DD
  const depMs = Date.parse(`${fmt.format(new Date(departIso))}T00:00:00Z`);
  const arrMs = Date.parse(`${fmt.format(new Date(arriveIso))}T00:00:00Z`);
  return Math.round((arrMs - depMs) / 86_400_000);
}

export function durationLabel(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h${m}` : `${h}h`;
}
