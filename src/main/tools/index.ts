import { ToolRegistry } from './registry';
import { osTools } from './os';
import { hardwareTools } from './hardware';
import { memoryTools } from './memory';
import { developerTools } from './developer';
import { webTools } from './web';
import { productivityTools } from './productivity';
import { visionTools } from './vision';
import { mediaTools } from './media';
import { withMultilingualExamples } from './multilingual';

export function createRegistry() {
  return new ToolRegistry().registerAll(withMultilingualExamples([...osTools, ...hardwareTools, ...memoryTools, ...developerTools, ...webTools, ...productivityTools, ...visionTools, ...mediaTools]));
}

export { ToolRegistry };
