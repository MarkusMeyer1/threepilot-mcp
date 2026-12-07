import type { z } from 'zod';

export interface ToolResult {
  /** Plain-text answer: complete on its own for models that cannot read images. */
  text: string;
  /** PNG images (screenshots, diffs), returned after the text. */
  images?: Buffer[];
  /** false makes the CLI exit with code 1 (FAIL verdicts, failed checks). */
  ok?: boolean;
  /** Full structured result for --json. */
  json?: unknown;
}

export interface Tool<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: S;
  /** Argument taken from the first CLI word after the tool name. */
  positional?: keyof S & string;
  readOnly: boolean;
  /** Reaches the internet (only assets search and download). */
  openWorld?: boolean;
  run(args: z.infer<z.ZodObject<S>>): Promise<ToolResult>;
}

export function defineTool<S extends z.ZodRawShape>(tool: Tool<S>): Tool<S> {
  return tool;
}

/** Turns browser timeouts into words: what probably happened and what to do. */
export function explainError(e: unknown): string {
  const msg = (e as Error)?.message ?? String(e);
  if (/(screenshot|evaluate).*Timeout \d+ms exceeded|Timeout \d+ms exceeded[\s\S]*taking page screenshot/i.test(msg)) {
    return 'The browser did not finish drawing within 30 s. The page is too heavy for this browser: without a GPU (the downloaded headless Chromium, CI machines, virtual machines) WebGL is drawn on the CPU, many times slower. '
      + 'Use Chrome or Edge on a machine with a GPU, or make the page lighter while testing (fewer objects, lower pixel ratio, no post-processing or shadows).';
  }
  return msg.split('\nCall log:')[0]!;
}
