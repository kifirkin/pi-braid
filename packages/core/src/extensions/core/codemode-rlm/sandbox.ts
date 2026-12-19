/**
 * The sandbox an `rlm` script runs in: slot admission, the one-line prelude
 * that binds `ctx`, and the `CodemodeSandbox` construction.
 *
 * The sandbox is pi-codemode's own, built with an empty tool table: a script
 * reaches nothing but the host globals this tool passes (`rlm.*`). The VM is a
 * separate wasm instance on its own thread, so a spinning script cannot block
 * the host, and its heap is bounded (`memoryLimitBytes`) so a runaway
 * allocation fails inside the script instead of in the host process.
 *
 * Admission is a process-wide count, not a per-session one: the bound is on
 * threads this process runs, so one slot is shared by every session unless
 * `PI_RLM_MAX_WORKERS` names a larger positive integer. A call that cannot take
 * a slot within its wait bound fails naming the slot that is held.
 */

import { CodemodeSandbox, loadQuickJSWasm } from "@earendil-works/pi-codemode";
import type { CodemodeTool } from "@earendil-works/pi-codemode";

/**
 * Slots in use and the calls waiting for one, in arrival order. A process-wide
 * holder rather than a session bucket: the limit is on the machine's threads,
 * and two sessions in one process share it. A `const` holder is the smallest
 * place for it, and the accessors below are its only readers.
 */
const slots = { active: 0, waiters: [] as (() => void)[] };

/** `PI_RLM_MAX_WORKERS` when it is a positive integer, else one slot. Read per call. */
export function maxRlmSlots(): number {
  const value = Number(process.env.PI_RLM_MAX_WORKERS);
  return Number.isInteger(value) && value > 0 ? value : 1;
}

export type SlotAdmission = "reserved" | "aborted" | "timeout";

/** Hand a free slot to the next waiting call, in arrival order. */
function admitRlmSlots(): void {
  while (slots.waiters.length > 0 && slots.active < maxRlmSlots()) {
    slots.active += 1;
    const grant = slots.waiters.shift();
    grant?.();
  }
}

/**
 * Reserve a slot, waiting while every slot is held. Resolves with why it could
 * not reserve one: the signal aborted, or `waitMs` passed.
 */
export function reserveRlmSlot(
  signal: AbortSignal | undefined,
  waitMs: number,
): Promise<SlotAdmission> {
  if (signal?.aborted) return Promise.resolve("aborted");
  return new Promise((resolveAdmission) => {
    const settle = (outcome: SlotAdmission) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const index = slots.waiters.indexOf(grant);
      if (index >= 0) slots.waiters.splice(index, 1);
      resolveAdmission(outcome);
    };
    const grant = () => settle("reserved");
    const onAbort = () => settle("aborted");
    const timer = setTimeout(() => settle("timeout"), Math.max(0, waitMs));
    slots.waiters.push(grant);
    admitRlmSlots();
  });
}

/** Release one reserved slot and let the next waiter in. */
export function releaseRlmSlot(): void {
  slots.active = Math.max(0, slots.active - 1);
  admitRlmSlots();
}

/** `a thread` / `2 threads`, for the admission refusal. */
function slotNoun(count: number): string {
  return count === 1 ? "one sandbox slot" : `${count} sandbox slots`;
}

/**
 * Why a call could not take a slot: names the wait, the slot count this
 * process allows and what holds it, so the reader knows a script is running
 * elsewhere and a retry after it finishes is the way forward.
 */
export function slotRefusal(waitMs: number): string {
  const slotsAllowed = maxRlmSlots();
  return (
    `no rlm sandbox slot became free within ${waitMs} ms: this process allows ${slotNoun(slotsAllowed)} for rlm, ` +
    "and every slot is held by another rlm call. Retry after that call finishes."
  );
}

/**
 * The VM-side half of the script API, as one line of JavaScript that the host
 * prepends to the code.
 *
 * It binds `ctx` to the host globals (`rlm.*`) plus the array helpers that live
 * in the VM: `chunk` walks consecutive pages until the file ends or the page
 * budget is spent, and `filter`, `map` and `reduce` take a function or a string
 * expression compiled with `new Function`. A string that does not compile
 * throws with the compiler's message.
 *
 * The prelude is one line on purpose: it is glued to the script's first line,
 * so the script's own line numbers - in a stack trace, in `Script error:` - are
 * the lines the model wrote. An options line is replaced by an empty line
 * before this is prepended, so a script with one keeps its numbering too.
 */
const PRELUDE_FRAGMENTS = [
  "const ctx=(function(){",
  'const bad=(what)=>{throw new TypeError(what+" expects a function or a string expression")};',
  "const compile=(source,params,what)=>{",
  'if(typeof source==="function")return source;',
  'if(typeof source!=="string")return bad(what);',
  'try{return new Function(params,"return ("+source+");")}',
  'catch(error){throw new SyntaxError(what+" expression did not compile: "+error.message)}',
  "};",
  "const chunk=async(path,size)=>{",
  "const pages=[];let offset=0;",
  "for(;;){",
  "const b=await rlm.budget();",
  "if(b.pages_left<=0)break;",
  "const options={offset};",
  "if(size!==undefined)options.limit=size;",
  "const page=await rlm.pages(path,options);",
  "pages.push({path:page.path,offset:page.offset,text:page.text});",
  "if(page.eof||page.bytes===0)break;",
  "offset=page.next_offset",
  "}",
  "return pages",
  "};",
  "return{",
  "sources:rlm.sources,pages:rlm.pages,search:rlm.search,sub:rlm.sub,budget:rlm.budget,chunk:chunk,",
  'filter:(array,source)=>Array.prototype.filter.call(array,compile(source,"item,index","ctx filter")),',
  'map:(array,source)=>Array.prototype.map.call(array,compile(source,"item,index","ctx map")),',
  'reduce:(array,source,seed)=>seed===undefined?Array.prototype.reduce.call(array,compile(source,"acc,item,index","ctx reduce")):Array.prototype.reduce.call(array,compile(source,"acc,item,index","ctx reduce"),seed)',
  "}",
  "})();",
];

export const RLM_PRELUDE_LINE = PRELUDE_FRAGMENTS.join("");

/**
 * The code the VM runs: the prelude, then the parsed script on the same first
 * line when the script has content there, or on its own line 2 when the
 * parsed script opens with the empty line an options line leaves behind. Either
 * way the script's lines keep their numbers.
 */
export function composeScript(parsedCode: string): string {
  return `${RLM_PRELUDE_LINE}${parsedCode}`;
}

export interface RlmSandboxOptions {
  globals: CodemodeTool[];
  timeoutMs: number;
  memoryLimitBytes: number;
  /** Called synchronously just before each VM thread is created; returns the release callback. */
  acquireSlot: () => () => void;
}

/** Build the sandbox for one call. Its tool table is always empty. */
export function createRlmSandbox(options: RlmSandboxOptions): CodemodeSandbox {
  return new CodemodeSandbox({
    tools: [],
    globals: options.globals,
    timeoutMs: options.timeoutMs,
    memoryLimitBytes: options.memoryLimitBytes,
    wasm: loadQuickJSWasm(),
    acquireWorker: options.acquireSlot,
  });
}
