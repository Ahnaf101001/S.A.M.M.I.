import * as fs from 'fs';
import * as path from 'path';
import type { ToolDef } from './registry';
import { scheduler, parseWhen, RoutineName } from '../scheduler';
import { writeNote, appendNote, slugify, vaultRoot } from '../vault';
import { runPS, psq } from '../ps';
import { ensureDir } from '../paths';

function ymd(d: Date) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function icsDate(d: Date) { return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); }

export function buildIcs(title: string, start: Date, minutes: number, notes = '') {
  const end = new Date(start.getTime() + minutes * 60000);
  const esc = (s: string) => s.replace(/[\\;,]/g, (c) => '\\' + c).replace(/\n/g, '\\n');
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SAMMI//EN', 'BEGIN:VEVENT', `UID:${Date.now()}@sammi`, `DTSTAMP:${icsDate(new Date())}`, `DTSTART:${icsDate(start)}`, `DTEND:${icsDate(end)}`, `SUMMARY:${esc(title)}`, `DESCRIPTION:${esc(notes)}`, 'BEGIN:VALARM', 'TRIGGER:-PT10M', 'ACTION:DISPLAY', `DESCRIPTION:${esc(title)}`, 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
}

export const productivityTools: ToolDef[] = [
  {
    name: 'draft_message', domain: 'productivity', description: 'Draft an email or chat message and save it to vault/drafts. With send=true, opens it in the default mail client addressed and ready to send (requires approval).',
    parameters: { type: 'object', properties: { channel: { type: 'string', enum: ['email', 'message'], default: 'email' }, to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' }, send: { type: 'boolean', default: false } }, required: ['body'] },
    tier: (a: any) => (a.send ? 2 : 1),
    describe: (a: any) => a.send ? `SEND ${a.channel} to ${a.to ?? '(no recipient)'} — subject "${a.subject ?? ''}": "${String(a.body).slice(0, 160)}${String(a.body).length > 160 ? '…' : ''}"` : 'Save a draft',
    examples: ['Draft an email to my professor asking for an extension', 'Write a WhatsApp message to Rafi saying I am late', 'Send that email now'],
    run: async (a: any) => {
      const name = `drafts/${ymd(new Date())}-${slugify(a.subject || a.to || a.channel)}.md`;
      const md = `**Channel:** ${a.channel}\n**To:** ${a.to ?? ''}\n**Subject:** ${a.subject ?? ''}\n\n${a.body}\n`;
      let p: string;
      try { p = writeNote(name, md, { title: a.subject || 'Draft', tags: ['draft', a.channel] }); } catch { p = appendNote(name, a.body); }
      if (!a.send) {
        await runPS(`Set-Clipboard -Value ${psq(a.body)}`);
        return { ok: true, summary: `Draft saved to ${p} and copied to your clipboard.\n\n${a.subject ? 'Subject: ' + a.subject + '\n' : ''}${a.body}` };
      }
      if (a.channel === 'email') {
        const url = `mailto:${encodeURIComponent(a.to ?? '')}?subject=${encodeURIComponent(a.subject ?? '')}&body=${encodeURIComponent(a.body)}`;
        await runPS(`Start-Process ${psq(url)}`);
        return { ok: true, summary: `Opened your mail client with the email to ${a.to} ready — press Send to deliver it. Draft also saved to ${p}.` };
      }
      await runPS(`Set-Clipboard -Value ${psq(a.body)}`);
      return { ok: true, summary: `Message copied to clipboard — paste it into your chat app for ${a.to}. Draft saved to ${p}.` };
    },
  },
  {
    name: 'create_reminder', domain: 'productivity', description: 'Create a reminder or timer. Use inMinutes for timers ("in 10 minutes") or at for a clock time ("17:30", "5pm", ISO datetime). Also list or cancel reminders.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['create', 'list', 'cancel'], default: 'create' }, text: { type: 'string' }, inMinutes: { type: 'number', minimum: 0 }, at: { type: 'string' }, id: { type: 'string' } } },
    tier: 1, describe: (a: any) => `Reminder ${a.action}`,
    examples: ['Remind me to call mom at 8pm', 'Set a timer for 25 minutes', '10 minute por amake mone koriye dio pani khete'],
    run: async (a: any) => {
      if (a.action === 'list') { const l = scheduler.list(); return { ok: true, data: l, summary: l.length ? l.map((r) => `[${r.id}] ${new Date(r.due).toLocaleString()} — ${r.text}`).join('\n') : 'No pending reminders.' }; }
      if (a.action === 'cancel') return scheduler.cancel(a.id) ? { ok: true, summary: `Cancelled reminder ${a.id}.` } : { ok: false, summary: 'No reminder with that id.' };
      const due = parseWhen({ inMinutes: a.inMinutes, at: a.at });
      const r = scheduler.add(a.text || 'Timer finished', due);
      appendNote(`daily-notes/${ymd(new Date(due))}.md`, `⏰ Reminder ${new Date(due).toLocaleTimeString()}: ${r.text}`, undefined);
      return { ok: true, data: r, summary: `Reminder set for ${new Date(due).toLocaleString()}: "${r.text}".` };
    },
  },
  {
    name: 'calendar_note', domain: 'productivity', description: 'Add an event/calendar note to the daily note for a date and create an .ics invite file (importable into Outlook/Google Calendar). open=true opens it in the default calendar app.',
    parameters: { type: 'object', properties: { title: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD (default today)' }, time: { type: 'string', description: 'HH:MM 24h' }, durationMinutes: { type: 'integer', minimum: 5, default: 60 }, notes: { type: 'string' }, open: { type: 'boolean', default: false } }, required: ['title'] },
    tier: 1, describe: (a: any) => `Calendar note "${a.title}"`,
    examples: ['Add a meeting with the team on Friday at 3pm to my calendar', 'Calendar e kal 10 tay exam ache likhe rakho'],
    run: async (a: any) => {
      const date = a.date || ymd(new Date());
      const start = new Date(`${date}T${a.time || '09:00'}:00`);
      if (Number.isNaN(start.getTime())) return { ok: false, summary: 'Invalid date/time.' };
      appendNote(`daily-notes/${date}.md`, `📅 ${a.time ? a.time + ' ' : ''}${a.title}${a.notes ? ' — ' + a.notes : ''}`, undefined);
      const dir = ensureDir(path.join(vaultRoot(), 'daily-notes', 'calendar'));
      const ics = path.join(dir, `${date}-${slugify(a.title)}.ics`);
      fs.writeFileSync(ics, buildIcs(a.title, start, a.durationMinutes, a.notes));
      if (a.open) await runPS(`Start-Process ${psq(ics)}`);
      if (a.time) scheduler.add(`Upcoming: ${a.title}`, start.getTime() - 10 * 60000);
      return { ok: true, summary: `Added "${a.title}" on ${date}${a.time ? ' at ' + a.time : ''} to daily-notes/${date}.md; invite file ${ics}${a.time ? '. I will remind you 10 minutes before.' : '.'}` };
    },
  },
  {
    name: 'background_routine', domain: 'productivity', description: 'Manage background routines: thermal_watchdog (CPU/GPU temp alerts), ram_watchdog (memory alerts), daily_brief (morning summary at a set time). Actions: list, enable, disable, run_now.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'enable', 'disable', 'run_now'], default: 'list' }, routine: { type: 'string', enum: ['thermal_watchdog', 'ram_watchdog', 'daily_brief'] }, time: { type: 'string', description: 'HH:MM for daily_brief' } } },
    tier: 1, describe: (a: any) => `Routine ${a.action} ${a.routine ?? ''}`,
    examples: ['Turn on the thermal watchdog', 'Give me a daily brief every morning at 9', 'What routines are running?'],
    run: async (a: any) => {
      if (a.action === 'list' || !a.routine) {
        const r = scheduler.routines();
        return { ok: true, data: r, summary: `Thermal watchdog: ${r.thermal_watchdog ? 'ON' : 'off'}. RAM watchdog: ${r.ram_watchdog ? 'ON' : 'off'}. Daily brief: ${r.daily_brief ? 'ON at ' + r.dailyBriefTime : 'off'}. Pending reminders: ${scheduler.list().length}.` };
      }
      if (a.action === 'run_now') { scheduler.emit(a.routine === 'daily_brief' ? 'brief' : 'alert', a.routine === 'daily_brief' ? undefined : `${a.routine} check requested — see telemetry panel.`); return { ok: true, summary: `Running ${a.routine} now.` }; }
      scheduler.setRoutine(a.routine as RoutineName, a.action === 'enable', a.time);
      return { ok: true, summary: `${a.routine.replace('_', ' ')} ${a.action}d${a.time ? ' at ' + a.time : ''}.` };
    },
  },
];
