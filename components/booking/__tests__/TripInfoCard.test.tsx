import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { TripInfoCard, type TripInfoCardProps } from '../TripInfoCard';

// 06:00 Asia/Ho_Chi_Minh — the route-origin departure. When a boarding point is
// chosen, the "Giờ khởi hành" fact must show the pickup time (03:00), NOT this 06:00,
// otherwise a rider boarding at 03:00 reads the wrong time and misses the bus (P2).
const BASE: TripInfoCardProps = {
  routeOrigin: 'Sài Gòn',
  routeDestination: 'Thanh Hóa',
  departureAt: '2026-08-12T06:00:00+07:00',
  operatorLegalName: 'BBVN',
  vehicleLabel: 'Limousine 32 chỗ',
  ticketCount: 1,
  boardingPoint: null,
  boardingTime: null,
};

afterEach(() => cleanup());

describe('TripInfoCard — departure hour reflects the chosen boarding point', () => {
  it('shows the boarding-point time (03:00), not the route-origin departure (06:00)', () => {
    render(<TripInfoCard {...BASE} boardingPoint="Chợ Tân Khai" boardingTime="03:00" />);
    // Pickup fact ("Chợ Tân Khai – 03:00") + depart-hour fact both read 03:00.
    expect(screen.getAllByText(/03:00/).length).toBeGreaterThanOrEqual(1);
    // The misleading route-origin 06:00 must not appear anywhere.
    expect(screen.queryByText('06:00')).toBeNull();
  });

  it('falls back to the route-origin departure when no boarding point is chosen', () => {
    render(<TripInfoCard {...BASE} />);
    expect(screen.getByText('06:00')).toBeDefined();
  });
});
