import Ajv, { ValidateFunction } from 'ajv';
import type { MediaItem } from '../../shared/types';

export type Domain = 'os' | 'hardware' | 'memory' | 'developer' | 'web' | 'productivity' | 'vision' | 'media';
export type Tier = 1 | 2;

export interface JSONSchema { type: 'object'; properties: Record<string, any>; required?: string[]; additionalProperties?: boolean }

export interface ToolContext {
  /** Emit a progress note to the HUD log. */
  note(text: string): void;
  /** Report citation URLs to the HUD. */
  cite(c: { title: string; url: string }[]): void;
  /** Optional LLM helper for summarisation / vision. */
  llm?: (prompt: string, images?: string[]) => Promise<string>;
  /** Optional screen/camera capture hooks (wired by main process). */
  captureScreen?: (target: 'active' | 'monitor', monitor?: number) => Promise<string>;
  captureCamera?: () => Promise<string>;
  /** Show a generated image/video as a Media Studio card in the HUD log (and on the phone). */
  media?: (item: MediaItem) => void;
  /** Language of the current request (for in-character tool replies). */
  lang?: 'en' | 'bn';
  /** The user's own words for this request (tools read hints like "in 4K" from it). */
  userText?: string;
  signal?: AbortSignal;
}

export interface ToolResult { ok: boolean; summary: string; data?: unknown; citations?: { title: string; url: string }[]; /** Short spoken reply for fast-path answers (summary stays detailed for the LLM). */ say?: string }

export interface ToolDef<A = any> {
  name: string;
  domain: Domain;
  description: string;
  parameters: JSONSchema;
  /** Static tier, or a function deciding tier from the concrete arguments. */
  tier: Tier | ((args: A) => Tier);
  /** Human read-back used by the approval gate: exact action + target. */
  describe: (args: A) => string;
  /** Example voice prompts (documentation + router tests). */
  examples: string[];
  run: (args: A, ctx: ToolContext) => Promise<ToolResult>;
}

export class ToolRegistry {
  private tools = new Map<string, ToolDef>();
  private validators = new Map<string, ValidateFunction>();
  private ajv = new Ajv({ allErrors: true, useDefaults: true, coerceTypes: true, strict: false });

  register(def: ToolDef) {
    if (this.tools.has(def.name)) throw new Error(`Duplicate tool: ${def.name}`);
    if (!/^[a-z][a-z0-9_]{2,63}$/.test(def.name)) throw new Error(`Invalid tool name: ${def.name}`);
    this.tools.set(def.name, def);
    this.validators.set(def.name, this.ajv.compile({ ...def.parameters, additionalProperties: def.parameters.additionalProperties ?? false }));
    return this;
  }

  registerAll(defs: ToolDef[]) { defs.forEach((d) => this.register(d)); return this; }

  get(name: string) { return this.tools.get(name); }
  list() { return [...this.tools.values()]; }
  names() { return [...this.tools.keys()]; }

  /** Validate (and coerce/default) args in place. Throws with readable message. */
  validate(name: string, args: Record<string, unknown>) {
    const v = this.validators.get(name);
    if (!v) throw new Error(`Unknown tool: ${name}`);
    if (!v(args)) {
      const msg = (v.errors ?? []).map((e) => `${e.instancePath || 'args'} ${e.message}`).join('; ');
      throw new Error(`Invalid arguments for ${name}: ${msg}`);
    }
    return args;
  }

  tierOf(name: string, args: any): Tier {
    const t = this.tools.get(name);
    if (!t) return 2;
    return typeof t.tier === 'function' ? t.tier(args) : t.tier;
  }

  /** Function-calling schema shared by OpenAI / Ollama; Gemini adapter converts it. */
  toFunctionSchemas(filter?: (t: ToolDef) => boolean) {
    return this.list().filter((t) => !filter || filter(t)).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
  }
}
