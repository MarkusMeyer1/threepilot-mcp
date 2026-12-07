import type { Tool } from '../tool.js';
import { openTool, exportTool } from './core.js';
import { createTool } from '../create.js';
import { docsTool } from '../docs.js';
import { lintTool } from '../lint.js';
import { lookTool } from '../look.js';
import { evalTool } from '../eval.js';
import { interactTool } from '../interact.js';
import { perfTool } from '../perf.js';
import { assetsTool } from '../assets.js';

export const tools: Tool<any>[] = [createTool, docsTool, lintTool, openTool, lookTool, evalTool, interactTool, perfTool, assetsTool, exportTool];
