/**
 * Scratchpad handler result - the shape every action handler returns.
 *
 * Shared by the handler parts and the dispatch table in `handlers.ts`.
 */

export interface HandlerResult {
  resultText: string;
  saveError?: string;
}
