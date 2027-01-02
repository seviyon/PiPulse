import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('systeminformation', () => ({
  default: {
    mem: vi.fn(),
    fsSize: vi.fn(),
    cpuCurrentSpeed: vi.fn(),
    system: vi.fn(),
    osInfo: vi.fn()
  }
}));

const si = (await import('systeminformation')).default;
const { swapUsedPlugin, bootUsedPlugin, cpuFrequencyPlugin, readDeviceInfo } =
  await import('../src/index.js');

afterEach(() => {
  vi.resetAllMocks();
});

describe('swapUsedPlugin', () => {
  it('reports swap in use as a percentage of total swap', async () => {
    vi.mocked(si.mem).mockResolvedValue({
      swaptotal: 100 * 2 ** 20,
      swapused: 81.04 * 2 ** 20
    } as never);
    expect(await swapUsedPlugin.collect()).toBeCloseTo(81.04, 2);
  });

  it('returns null on a system without swap', async () => {
    vi.mocked(si.mem).mockResolvedValue({ swaptotal: 0, swapused: 0 } as never);
    expect(await swapUsedPlugin.collect()).toBeNull();
  });
});

describe('bootUsedPlugin', () => {
  it.each(['/boot', '/boot/firmware'])('reports the use percentage of %s', async (mount) => {
    vi.mocked(si.fsSize).mockResolvedValue([
      { mount: '/', use: 54.7 },
      { mount, use: 19.92 }
    ] as never);
    expect(await bootUsedPlugin.collect()).toBe(19.92);
  });

  it('returns null when there is no separate boot partition', async () => {
    vi.mocked(si.fsSize).mockResolvedValue([{ mount: '/', use: 54.7 }] as never);
    expect(await bootUsedPlugin.collect()).toBeNull();
  });
});

describe('cpuFrequencyPlugin', () => {
  it('reports the current CPU clock in MHz', async () => {
    vi.mocked(si.cpuCurrentSpeed).mockResolvedValue({ avg: 0.6 } as never);
    expect(await cpuFrequencyPlugin.collect()).toBe(600);
  });

  it('returns null when the clock is unknown', async () => {
    vi.mocked(si.cpuCurrentSpeed).mockResolvedValue({ avg: 0 } as never);
    expect(await cpuFrequencyPlugin.collect()).toBeNull();
  });
});

describe('readDeviceInfo', () => {
  it('describes the board, OS, kernel and memory', async () => {
    vi.mocked(si.system).mockResolvedValue({ model: 'Raspberry Pi 3 Model B Rev 1.2' } as never);
    vi.mocked(si.osInfo).mockResolvedValue({
      hostname: 'Io',
      platform: 'linux',
      arch: 'arm',
      distro: 'Raspbian GNU/Linux',
      release: '11',
      codename: 'bullseye',
      kernel: '6.1.21-v7+'
    } as never);
    vi.mocked(si.mem).mockResolvedValue({ total: 971.52 * 2 ** 20 } as never);
    vi.spyOn(os, 'cpus').mockReturnValue(new Array(4).fill({}) as never);

    const device = await readDeviceInfo();

    expect(device).toMatchObject({
      hostname: 'Io',
      platform: 'linux',
      arch: 'arm',
      model: 'Raspberry Pi 3 Model B Rev 1.2',
      os: 'Raspbian GNU/Linux 11 (bullseye)',
      kernel: '6.1.21-v7+',
      memoryTotalMb: 971.52,
      cpus: 4
    });
  });
});
