import { describe, it, expect } from 'vitest';
import { vnDayOffset, arrivalIso } from '../search-utils';

// Departure fixed at 06:00 Asia/Ho_Chi_Minh; arrival derived via arrivalIso so the
// test mirrors how TripCard computes the "+N ngày" badge input.
const DEP = '2026-08-12T06:00:00+07:00';

describe('vnDayOffset', () => {
  it('same VN calendar day → 0 (06:00 → 14:00)', () => {
    expect(vnDayOffset(DEP, arrivalIso(DEP, 8 * 60))).toBe(0);
  });

  it('arrival crossing midnight → 1 (06:00 → 02:00 next day)', () => {
    expect(vnDayOffset(DEP, arrivalIso(DEP, 20 * 60))).toBe(1);
  });

  it('32h trip → 1 (lands 14:00 the next day)', () => {
    expect(vnDayOffset(DEP, arrivalIso(DEP, 32 * 60))).toBe(1);
  });

  it('multi-day trip → 2 (+50h)', () => {
    expect(vnDayOffset(DEP, arrivalIso(DEP, 50 * 60))).toBe(2);
  });

  it('late-night VN departure tips over at the tz boundary (23:30 → 00:30)', () => {
    const late = '2026-08-12T23:30:00+07:00';
    expect(vnDayOffset(late, arrivalIso(late, 60))).toBe(1);
  });
});
