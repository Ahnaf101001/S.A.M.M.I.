import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { routeIntent } from '../main/router';
import { createRegistry } from '../main/tools';

const reg = createRegistry();

const CASES: [string, string, Record<string, unknown>?][] = [
  // English
  ['Open Chrome', 'open_app', { name: 'Chrome' }],
  ['hey sammi, launch VS Code please', 'open_app', { name: 'VS Code' }],
  ['Close Spotify', 'close_app', { name: 'Spotify' }],
  ['kill notepad', 'close_app', { name: 'notepad', force: true }],
  ['Set volume to 40', 'set_volume', { action: 'set', level: 40 }],
  ['turn the volume up', 'set_volume', { action: 'up' }],
  ['mute', 'set_volume', { action: 'mute' }],
  ['brightness 70%', 'set_brightness', { action: 'set', level: 70 }],
  ['Turn on dark mode', 'toggle_system_setting', { setting: 'dark_mode', state: 'on' }],
  ['switch off bluetooth', 'toggle_system_setting', { setting: 'bluetooth', state: 'off' }],
  ['What is eating my RAM?', 'memory_report'],
  ['Sammy, why is my memory usage so high?', 'memory_report'],
  ['show me the top memory-consuming processes', 'memory_report'],
  ['top cpu processes', 'top_processes', { sort: 'cpu' }],
  ['Sammy, optimize your memory usage', 'optimize_memory'],
  ['unload unnecessary models', 'optimize_memory'],
  ['Sammy, check my GPU memory', 'system_telemetry'],
  ['Sammy, why are you slowing down?', 'memory_report'],
  ['why is my pc so slow', 'memory_report'],
  ['how is my pc doing', 'system_telemetry'],
  ["What's my CPU temperature?", 'system_telemetry'],
  ['Why did my PC crash?', 'event_log_errors'],
  ['clean my temp files', 'clean_temp_files', { action: 'clean' }],
  ['ping google.com', 'network_diagnostics', { host: 'google.com', mode: 'ping' }],
  ["what's running on port 3000", 'localhost_ports', { port: 3000 }],
  ["What's the weather in Chittagong?", 'weather', { location: 'Chittagong' }],
  ['Bitcoin price', 'market_rates', { symbols: ['bitcoin'] }],
  ['USD to BDT', 'market_rates', { symbols: ['usd:bdt'] }],
  ['Set a timer for 25 minutes', 'create_reminder', { inMinutes: 25 }],
  ['remind me to call mom at 8pm', 'create_reminder', { text: 'call mom', at: '8pm' }],
  ['remind me to stretch in 10 minutes', 'create_reminder', { text: 'stretch', inMinutes: 10 }],
  ['Remember that I prefer dark themes', 'remember_preference'],
  ['search the web for latest ollama release', 'web_search', { query: 'latest ollama release' }],
  ["what's this error on my screen?", 'screen_vision'],
  ['list my open windows', 'window_control', { action: 'list' }],
  ['snap chrome to the left', 'window_control', { action: 'snap_left', target: 'chrome' }],
  ['minimize spotify', 'window_control', { action: 'minimize', target: 'spotify' }],
  ["what's on my clipboard", 'clipboard', { action: 'read' }],
  ['what time is it', 'get_datetime'],
  // Banglish
  ['notepad kholo', 'open_app', { name: 'notepad' }],
  ['chrome bondho koro', 'close_app', { name: 'chrome' }],
  ['volume barao', 'set_volume', { action: 'up' }],
  ['wifi off koro', 'toggle_system_setting', { setting: 'wifi', state: 'off' }],
  ['koyta baje', 'get_datetime'],
  ['dollar rate', 'market_rates', { symbols: ['usd:bdt'] }],
  ['10 minute por amake mone koriye dio pani khete', 'create_reminder', { inMinutes: 10 }],
  // Bangla script
  ['ক্যালকুলেটর খোলো', 'open_app', { name: 'calculator' }],
  ['ভলিউম কমাও', 'set_volume', { action: 'down' }],
  ['আজকের আবহাওয়া কেমন?', 'weather'],
  ['কয়টা বাজে?', 'get_datetime'],
];

describe('fast-path intent router (EN / Banglish / Bangla)', () => {
  for (const [text, tool, args] of CASES) {
    test(`"${text}" → ${tool}`, () => {
      const r = routeIntent(text);
      assert.ok(r, `no route for "${text}"`);
      assert.equal(r!.tool, tool);
      if (args) for (const [k, v] of Object.entries(args)) assert.deepEqual(r!.args[k], v, `arg ${k}`);
      // every routed call must pass the tool's JSON-schema validation
      assert.doesNotThrow(() => reg.validate(r!.tool, { ...r!.args }));
    });
  }

  for (const text of ['How much free space is on my H drive, and how hot is my GPU right now?', 'Explain quantum entanglement simply', 'Write a poem about rain', 'What did I work on last week?', 'open the file report.docx in Downloads and summarize it', 'how do I center a div']) {
    test(`"${text}" → falls through to LLM`, () => assert.equal(routeIntent(text), null));
  }

  test('routing is sub-millisecond', () => {
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 1000; i++) routeIntent(CASES[i % CASES.length][0]);
    const perCallMs = Number(process.hrtime.bigint() - t0) / 1e6 / 1000;
    assert.ok(perCallMs < 1, `avg ${perCallMs.toFixed(3)} ms`);
  });
});
