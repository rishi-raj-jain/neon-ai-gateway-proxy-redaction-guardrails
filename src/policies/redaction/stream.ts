import type { Vault } from './candidates';
import { streamSlots, type StreamSlot } from './fields';

interface SseEvent {
  name?: string;
  data: any;
}

// The end of a fragment that could be the start of a placeholder, such as "[EMA".
const PARTIAL = /\[[A-Z_]*\d*$/;

const serialize = (e: SseEvent) =>
  (e.name ? `event: ${e.name}\n` : '') + `data: ${JSON.stringify(e.data)}\n\n`;

// Restores placeholders in a server-sent event stream. A placeholder can arrive split across
// two events, so the end of a fragment that may start one moves to the next fragment, and the
// event it came from waits until that fragment arrives.
export function restoreStream(
  dialect: string,
  vault: Vault
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const held = new Map<string, { text: string; slot: StreamSlot }>();
  let waiting: { event: SseEvent; after: string } | undefined;
  let buffer = '';

  // Puts held text back at the end of the fragment it came from.
  const putBack = (key: string) => {
    const h = held.get(key)!;
    held.delete(key);
    h.slot.set(h.slot.get() + h.text);
  };
  // Sends the waiting event and the events that arrived after it.
  const send = () => {
    if (!waiting) return '';
    const out = serialize(waiting.event) + waiting.after;
    waiting = undefined;
    return out;
  };
  const releaseAll = () => {
    for (const key of [...held.keys()]) putBack(key);
    return send();
  };
  // A comment line or a ping doesn't end a fragment, so it goes out after the waiting event.
  const queue = (raw: string) => {
    if (!waiting) return raw;
    waiting.after += raw;
    return '';
  };

  const handle = (block: string): string => {
    let name: string | undefined;
    const lines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) name = line.slice(6).trim();
      else if (line.startsWith('data:')) lines.push(line.slice(5).trimStart());
    }
    const raw = block + '\n\n';
    if (lines.length === 0) return queue(raw);
    let data: any;
    try {
      data = JSON.parse(lines.join('\n'));
    } catch {
      return releaseAll() + raw;
    }
    const slots = streamSlots(dialect, data);
    // Any other event, such as content_block_stop, ends the fragments before it.
    if (slots.length === 0) return data?.type === 'ping' ? queue(raw) : releaseAll() + raw;

    const keys = new Set(slots.map((s) => s.key));
    for (const key of [...held.keys()]) if (!keys.has(key)) putBack(key);

    for (const s of slots) {
      let text = s.get();
      if (s.key && held.has(s.key)) {
        text = held.get(s.key)!.text + text;
        held.delete(s.key);
      }
      text = vault.restore(text, s.json);
      const partial = s.key && !s.last ? text.match(PARTIAL)?.[0] : undefined;
      if (partial && partial.length <= 32) {
        held.set(s.key!, { text: partial, slot: s });
        text = text.slice(0, -partial.length);
      }
      s.set(text);
    }
    const out = send();
    if (held.size === 0) return out + serialize({ name, data });
    waiting = { event: { name, data }, after: '' };
    return out;
  };

  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop()!;
      const out = blocks
        .filter((b) => b.trim())
        .map(handle)
        .join('');
      if (out) controller.enqueue(encoder.encode(out));
    },
    flush(controller) {
      buffer += decoder.decode();
      const out = (buffer.trim() ? handle(buffer) : '') + releaseAll();
      if (out) controller.enqueue(encoder.encode(out));
    },
  });
}
