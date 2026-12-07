import type { ProviderId } from '../../shared/types';
import type { Provider } from './types';
import { ollama } from './ollama';
import { openai } from './openai';
import { gemini } from './gemini';

export const providers: Record<ProviderId, Provider> = { ollama, openai, gemini };
export function getProvider(id: ProviderId): Provider { return providers[id]; }
export { ollama, openai, gemini };
export * from './types';
