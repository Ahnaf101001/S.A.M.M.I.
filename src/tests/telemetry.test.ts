import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { computeCpuLoad, parseNvidiaSmiLine, TelemetryService, cpuSnapshot } from '../main/telemetry';
import { evaluateWatchdog } from '../main/scheduler';
import type { Telemetry } from '../shared/types';

describe('telemetry collection', () => {
  test('CPU load math', () => {
    assert.equal(computeCpuLoad({ idle: 100, total: 200 }, { idle: 150, total: 300 }), 50);
    assert.equal(computeCpuLoad({ idle: 0, total: 0 }, { idle: 0, total: 0 }), 0);
    assert.equal(computeCpuLoad({ idle: 0, total: 0 }, { idle: 0, total: 100 }), 100);
  });

  test('nvidia-smi parser', () => {
    const g = parseNvidiaSmiLine('NVIDIA GeForce RTX 3050 Ti Laptop GPU, 7, 512, 4096, 55');
    assert.deepEqual(g, { name: 'NVIDIA GeForce RTX 3050 Ti Laptop GPU', load: 7, vramUsedMB: 512, vramTotalMB: 4096, temp: 55 });
    assert.equal(parseNvidiaSmiLine('garbage'), null);
    assert.equal(parseNvidiaSmiLine('X, [N/A], 1, 2, [N/A]')!.load, null);
  });

  test('live snapshot returns sane values from this machine', async () => {
    const svc = new TelemetryService();
    const t = await svc.snapshot();
    assert.ok(t.cpu.load >= 0 && t.cpu.load <= 100);
    assert.ok(t.cpu.cores > 0);
    assert.ok(t.ram.totalGB > 0 && t.ram.usedGB > 0 && t.ram.percent > 0 && t.ram.percent <= 100);
    assert.ok(t.disks.length > 0, 'at least one drive');
    for (const d of t.disks) assert.ok(d.freeGB <= d.totalGB);
    svc.stop();
  });

  test('service streams updates every ~1 s (incl. network sampler) and stops cleanly', async () => {
    const svc = new TelemetryService();
    const got: Telemetry[] = [];
    svc.on('telemetry', (t) => got.push(t));
    svc.start(1000);
    await new Promise((r) => setTimeout(r, 4200));
    svc.stop();
    assert.ok(got.length >= 4, `got ${got.length} updates`);
    const gaps = got.slice(1).map((t, i) => t.ts - got[i].ts);
    assert.ok(gaps.every((g) => g > 800 && g < 1500), `gaps ${gaps}`);
    const n = got.length;
    await new Promise((r) => setTimeout(r, 1300));
    assert.equal(got.length, n, 'no updates after stop()');
    assert.ok(cpuSnapshot().total > 0);
  });

  test('watchdog thresholds raise thermal and RAM alerts', () => {
    const base: Telemetry = { ts: 0, cpu: { load: 10, temp: 95, cores: 8, model: 'x' }, ram: { usedGB: 15, totalGB: 16, percent: 94 }, gpu: { name: 'g', load: 1, vramUsedMB: 1, vramTotalMB: 2, temp: 70 }, disks: [], net: { rxKBps: 0, txKBps: 0 } };
    const a = evaluateWatchdog(base, { cpuTempC: 90, gpuTempC: 85, ramPercent: 92 }, { thermal: true, ram: true });
    assert.deepEqual(a.map((x) => x.key).sort(), ['cpu-temp', 'ram']);
    assert.equal(evaluateWatchdog(base, { cpuTempC: 90, gpuTempC: 85, ramPercent: 92 }, { thermal: false, ram: false }).length, 0);
  });
});
