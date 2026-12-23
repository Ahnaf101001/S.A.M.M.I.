// Bangla (বাংলা) and Banglish few-shot examples for every built-in tool. They are merged into each tool's `examples`
// when the registry is built: the local model's tool selection (agent.selectTools) scores tools by keyword overlap with
// these examples, so a Banglish request like "kon app beshi ram khacche" finds memory_report instead of falling through.
// Unit test: every registered tool has at least one Bangla or Banglish example.

import type { ToolDef } from './registry';

export const MULTILINGUAL_EXAMPLES: Record<string, string[]> = {
  window_control: ['chrome er window ta minimize koro', 'shob khola window dekhao', 'উইন্ডো গুলো দেখাও'],
  set_volume: ['volume 30 e set koro', 'sound ektu barao', 'ভলিউম ৫০ করো', 'mute koro'],
  set_brightness: ['brightness 70 koro', 'screen ta ektu dim koro', 'উজ্জ্বলতা কমাও'],
  send_hotkey: ['ctrl s chapo', 'desktop dekhao', 'গান থামাও (playpause)'],
  clipboard: ['clipboard e ki ache?', 'eta clipboard e copy koro', 'ক্লিপবোর্ডে কী আছে?'],
  memory_report: ['kon app beshi ram khacche?', 'ram eto beshi keno?', 'র‍্যাম কে খাচ্ছে?'],
  optimize_memory: ['tomar memory free koro', 'model gula unload koro', 'র‍্যাম খালি করো'],
  top_processes: ['kon process beshi cpu nicche?', 'সবচেয়ে বেশি সিপিইউ কে নিচ্ছে?'],
  event_log_errors: ['pc crash korlo keno?', 'recent error gula dekhao', 'পিসি ক্র্যাশ করল কেন?'],
  disk_analyzer: ['H drive e koto jayga ache?', 'downloads e ki eto jayga nicche?', 'ডিস্কে কত জায়গা খালি?'],
  startup_programs: ['startup e ki ki chalu hoy?', 'discord startup theke bondho koro', 'স্টার্টআপে কী চালু হয়?'],
  network_diagnostics: ['internet kaj korche na keno?', 'google ping koro', 'নেট চলছে না কেন?'],
  windows_service: ['print spooler cholche?', 'audio service restart koro', 'অডিও সার্ভিস রিস্টার্ট করো'],
  vault_read_note: ['amar project note ta poro', 'ajker daily note kholo', 'আমার নোটটা পড়ো'],
  vault_write_note: ['ekta note likho: router er password sticker e', 'eta knowledge note hishebe save koro', 'একটা নোট লিখে রাখো'],
  vault_update_note: ['thesis note e add koro: chapter 2 shesh', 'নোটে যোগ করো'],
  forget_preference: ['oita bhule jao', 'amar coffee er kotha mone rekho na', 'ওটা ভুলে যাও'],
  file_organize: ['purono meeting note archive koro', 'report.docx er nam report-final.docx koro', 'ফাইলটা সরাও'],
  run_shell: ['ipconfig chalao', 'node er version koto?', 'কমান্ড চালাও: ipconfig'],
  git_inspect: ['amar repo te ki change hoyeche?', 'last 5 ta commit dekhao', 'গিট স্ট্যাটাস দেখাও'],
  tail_log: ['sammi er log dekhao', 'server.log e error khujo', 'লগ দেখাও'],
  localhost_ports: ['port 3000 e ki cholche?', 'localhost server gula dekhao', 'কোন পোর্ট খোলা?'],
  run_project_script: ['H:\\code\\api te test chalao', 'project ta build koro', 'টেস্ট চালাও'],
  read_webpage: ['ei link ta summarize koro https://ollama.com/blog', 'article tar main point bolo', 'এই পেজটা পড়ে বলো'],
  draft_message: ['professor ke extension chaye ekta email likho', 'Rafi ke message likho je ami late', 'একটা ইমেইল লিখে দাও'],
  background_routine: ['thermal watchdog chalu koro', 'protidin shokal 9 tay daily brief dio', 'প্রতিদিন সকালে ব্রিফ দিও'],
  generate_image: ['raate Dhaka r cyberpunk rastar ekta chobi banao', 'ekta biral er chobi aako', 'একটা পাহাড়ি লেকের ছবি বানাও'],
  upscale_image: ['chobita 4K koro', 'last picture ta boro koro', 'ছবিটা 4K করো'],
  restyle_image: ['chobita watercolor er moto koro', 'last image ta raater drishyo banao', 'ছবিটা জলরঙের মতো করো'],
  generate_video: ['shomudrer dheu er ekta choto video banao', '10 second er vertical rocket launch video banao', 'একটা ছোট ভিডিও বানাও'],
  media_gallery: ['amar banano chobi gula dekhao', 'media folder kholo', 'বানানো ছবিগুলো দেখাও'],
  // tools that already had some: one more each, in the script they lacked
  open_app: ['ক্রোম খোলো'], close_app: ['notepad bondho koro'], toggle_system_setting: ['ডার্ক মোড চালু করো'],
  system_telemetry: ['gpu temperature koto?'], clean_temp_files: ['temp file gula clean koro'], weather: ['কাল কি বৃষ্টি হবে?'],
  web_search: ['আজকের খবর খোঁজো'], market_rates: ['ডলারের রেট কত?'], create_reminder: ['10 minute pore amake mone koriye dio'],
  get_datetime: ['কয়টা বাজে?'], screen_vision: ['স্ক্রিনে কী এরর দেখাচ্ছে?'], camera_vision: ['ক্যামেরায় কী দেখছ?'],
  vault_search: ['আমার নোটে docker নিয়ে কী আছে?'], remember_preference: ['মনে রাখো আমি চা পছন্দ করি'], list_memories: ['আমার সম্পর্কে কী মনে রেখেছ?'],
  local_file_search: ['আমার resume ফাইলটা খোঁজো'], calendar_note: ['kal 5 tay meeting calendar e add koro'],
};

/** Merge the Bangla/Banglish examples into the tool definitions (idempotent). */
export function withMultilingualExamples(defs: ToolDef[]): ToolDef[] {
  for (const d of defs) {
    const extra = MULTILINGUAL_EXAMPLES[d.name];
    if (extra) d.examples = [...new Set([...d.examples, ...extra])];
  }
  return defs;
}
