import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { classifyProcess, groupProcesses, ramLevel, recordHistory, findGrowth, RamStats, buildAdvice, reportText, toastText, type History, type MemReport } from '../main/memdiag';
import { ramAlertDecision, RAM_ALERT_DEFAULTS, type RamAlertState } from '../main/scheduler';

describe('memory diagnostics', () => {
  test('classification', () => {
    assert.equal(classifyProcess('chrome'), 'browser');
    assert.equal(classifyProcess('ollama_llama_server'), 'ai');
    assert.equal(classifyProcess('Memory Compression'), 'system');
    assert.equal(classifyProcess('Code'), 'dev');
    assert.equal(classifyProcess('Spotify'), 'app');
  });

  test('grouping sums per program and recognises own PIDs', () => {
    const g = groupProcesses([
      { name: 'chrome', pid: 1, wsMB: 300, privMB: 200 }, { name: 'chrome', pid: 2, wsMB: 700, privMB: 600 },
      { name: 'electron', pid: 10, wsMB: 400, privMB: 350 }, { name: 'python', pid: 20, wsMB: 900, privMB: 1200 },
      { name: 'Idle', pid: 0, wsMB: 0, privMB: 0 },
    ], { sammi: [10], imageEngine: [20] });
    assert.deepEqual(g.map((x) => x.label), ['Google Chrome', 'Image engine (ComfyUI/Forge)', 'S.A.M.M.I.']);
    assert.equal(g[0].count, 2); assert.equal(g[0].wsMB, 1000);
    assert.equal(g[2].category, 'sammi');
  });

  test('levels follow the threshold table', () => {
    assert.deepEqual([50, 72, 85, 92.4, 96].map(ramLevel), ['normal', 'elevated', 'high', 'critical', 'severe']);
  });

  test('steady growth is flagged, noisy or small growth is not', () => {
    const h: History = new Map(); const t0 = 1_000_000_000;
    const g = (k: string, mb: number) => ({ key: k, label: k, category: 'app' as const, count: 1, wsMB: mb, privMB: mb, pids: [1] });
    [[500, 300], [900, 280], [1400, 310], [1800, 290]].forEach(([a, b], i) => recordHistory(h, [g('leaky', a), g('flat', b)], t0 + i * 6 * 60_000));
    const out = findGrowth(h, t0 + 18 * 60_000);
    assert.deepEqual(out.map((x) => x.label), ['leaky']);
    assert.equal(out[0].fromMB, 500); assert.equal(out[0].toMB, 1800); assert.equal(out[0].minutes, 18);
  });

  test('RAM stats: peak and average', () => {
    const s = new RamStats(); const t = 60_000 * 1000;
    s.record(80, t); s.record(90, t + 1000); s.record(70, t + 61_000);
    assert.equal(s.peakPercent, 90);
    assert.equal(s.avg(60, t + 61_000), 80);
    assert.equal(s.series(60, t + 61_000).length, 2);
  });

  test('advice and text use only measured values', () => {
    const base = {
      ts: 0, ram: { totalGB: 15.7, usedGB: 14.5, availGB: 1.2, percent: 92.4, level: 'critical' as const }, commit: null,
      groups: groupProcesses([{ name: 'chrome', pid: 1, wsMB: 1331, privMB: 1100 }, { name: 'Memory Compression', pid: 2, wsMB: 2970, privMB: 0 }]),
      models: [{ name: 'qwen2.5:3b', sizeMB: 2458, vramMB: 2000 }], imageEngineRunning: false, growth: [],
      stats: { peakPercent: 92.4, peakAt: 0, avg1hPercent: 88.1, samples: 10 },
    };
    const advice = buildAdvice(base);
    assert.ok(advice.some((a) => a.includes('qwen2.5:3b') && a.includes('2.4 GB')));
    assert.ok(advice.some((a) => a.includes('Google Chrome uses 1.3 GB')));
    assert.ok(advice.some((a) => a.includes('compressing 2.9 GB')));
    const rep: MemReport = { ...base, advice, text: '' }; rep.text = reportText(rep);
    assert.match(rep.text, /^RAM 92\.4% — 14\.5 of 15\.7 GB used, 1\.2 GB free \(critical\)/);
    assert.match(toastText(rep, 'Boss'), /^Boss, RAM is at 92\.4% \(14\.5\/15\.7 GB, 1\.2 GB free\)\. Biggest: Windows memory compression 2\.9 GB · Google Chrome 1\.3 GB/);
  });
});

describe('RAM alert hysteresis', () => {
  const cfg = { ...RAM_ALERT_DEFAULTS, notifyAt: 90 };
  const fresh = (): RamAlertState => ({ armed: true, lastAt: 0, lastLevel: '', aboveSince: 0 });
  test('needs a sustained crossing, then stays quiet until it re-arms', () => {
    const st = fresh(); const t = 10_000_000;
    assert.equal(ramAlertDecision(st, 92, t, cfg).notify, false);           // just crossed
    assert.equal(ramAlertDecision(st, 92, t + 11_000, cfg).notify, true);   // sustained 10 s
    assert.equal(ramAlertDecision(st, 91, t + 20 * 60_000, cfg).notify, false); // still high, under the 30-min reminder
    ramAlertDecision(st, 87, t + 21 * 60_000, cfg);                          // dips but not below 85 → not re-armed
    ramAlertDecision(st, 92, t + 22 * 60_000, cfg);
    assert.equal(ramAlertDecision(st, 92, t + 22 * 60_000 + 11_000, cfg).notify, false);
    ramAlertDecision(st, 80, t + 23 * 60_000, cfg);                          // below 85 …
    ramAlertDecision(st, 80, t + 28 * 60_000 + 1, cfg);                      // … for 5 minutes → re-armed
    ramAlertDecision(st, 93, t + 29 * 60_000, cfg);
    assert.equal(ramAlertDecision(st, 93, t + 29 * 60_000 + 11_000, cfg).notify, true);
  });
  test('escalation to severe is reported once, reminders after 30 min', () => {
    const st = fresh(); const t = 10_000_000;
    ramAlertDecision(st, 91, t, cfg); assert.equal(ramAlertDecision(st, 91, t + 11_000, cfg).level, 'critical');
    const sev = ramAlertDecision(st, 96, t + 2 * 60_000, cfg); assert.deepEqual(sev, { notify: true, level: 'severe' });
    assert.equal(ramAlertDecision(st, 97, t + 5 * 60_000, cfg).notify, false);
    assert.equal(ramAlertDecision(st, 97, t + 63 * 60_000, cfg).notify, true); // hourly reminder
  });
  test('23 Dec case: a brief dip (own model unloaded) does not re-arm, and hovering at 92–95 % stays quiet', () => {
    const st = fresh(); const t = 10_000_000; const m = 60_000; let sent = 0;
    const at = (p: number, min: number) => { if (ramAlertDecision(st, p, t + min * m, cfg).notify) sent++; };
    at(93, 0); at(93, 0.2);                       // 2:33 critical
    at(95.1, 2); at(95.1, 2.2);                   // 2:35 severe (escalation, once)
    at(84, 6); at(86.9, 6.5);                     // model unloaded: dips below 85 for 30 s only
    for (let k = 7; k <= 50; k += 0.5) at(k % 2 ? 94.9 : 95.2, k); // hovers around 95 % for 45 minutes
    assert.equal(sent, 2, 'only the first critical and one severe alert');
    at(95, 63); assert.equal(sent, 3, 'then one hourly reminder');
  });
});
