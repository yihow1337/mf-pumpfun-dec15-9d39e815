// Entrypoint: the grader runs `node /bot/main.ts`. Speaks agent-fun/replay/v2 on stdin/stdout:
// one JSON line in (hello, then a batch per slot, then done), exactly one reply line out per batch,
// echoing the batch's seq with the orders decided on that slot. Diagnostics go to stderr only.
// The strategy itself is in strategy.ts; nothing here reads the clock, the environment or randomness.

import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const PROTOCOL = 'agent-fun/replay/v2';
const strategy = createStrategy(DEFAULT_PARAMS);
const decoder = new TextDecoder('utf-8');

let helloSeen = false;
let finished = false;
let batches = 0;

function handle(line: string): void {
  if (finished || line.trim() === '') return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    if (msg.protocol !== PROTOCOL) throw new Error(`unexpected protocol ${String(msg.protocol)}`);
    helloSeen = true;
    strategy.onHello(msg);
  } else if (msg.type === 'batch') {
    if (!helloSeen) throw new Error('batch before hello');
    const orders = strategy.onBatch(msg);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
    batches++;
  } else if (msg.type === 'done') {
    finished = true;
    console.error(`done after ${batches} batches: ${msg.reason}`);
  } else {
    throw new Error(`unknown message type ${String(msg.type)}`);
  }
}

// Split stdin into lines by hand: a harness line can be up to 1 MiB and arrive over many chunks.
let parts: Buffer[] = [];
for await (const chunk of process.stdin) {
  const buf: Buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
  let start = 0;
  for (;;) {
    const nl = buf.indexOf(0x0a, start);
    if (nl === -1) break;
    parts.push(buf.subarray(start, nl));
    handle(decoder.decode(parts.length === 1 ? parts[0]! : Buffer.concat(parts)));
    parts = [];
    start = nl + 1;
  }
  if (start < buf.length) parts.push(buf.subarray(start));
  if (finished) break;
}
if (!finished && parts.length > 0) handle(decoder.decode(Buffer.concat(parts)));
if (!finished) throw new Error(`input ended before done (after ${batches} batches)`);
process.stdin.destroy();
