// Text fields for each dialect. A slot reads and writes one string in a parsed body.
export interface Slot {
  get(): string;
  set(value: string): void;
  json?: boolean; // the string is JSON text, such as tool call arguments
}

const slot = (obj: any, key: string | number, json = false): Slot => ({
  get: () => obj[key],
  set: (v) => {
    obj[key] = v;
  },
  json,
});

// Every string inside a tool's arguments or result object.
function leaves(value: any, out: Slot[] = []): Slot[] {
  if (Array.isArray(value)) {
    value.forEach((v, i) => (typeof v === 'string' ? out.push(slot(value, i)) : leaves(v, out)));
  } else if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) {
      typeof value[k] === 'string' ? out.push(slot(value, k)) : leaves(value[k], out);
    }
  }
  return out;
}

// A string, or the text of each part in an array of parts.
function content(obj: any, key: string, out: Slot[]) {
  const v = obj?.[key];
  if (typeof v === 'string') out.push(slot(obj, key));
  else if (Array.isArray(v)) {
    for (const part of v) if (typeof part?.text === 'string') out.push(slot(part, 'text'));
  }
}

export function requestSlots(dialect: string, body: any): Slot[] {
  const out: Slot[] = [];
  if (!body || typeof body !== 'object') return out;
  switch (dialect) {
    case 'chat':
      for (const m of body.messages ?? []) {
        content(m, 'content', out);
        for (const call of m.tool_calls ?? []) {
          if (typeof call.function?.arguments === 'string')
            out.push(slot(call.function, 'arguments', true));
        }
      }
      break;
    case 'responses':
      content(body, 'instructions', out);
      if (typeof body.input === 'string') out.push(slot(body, 'input'));
      for (const item of Array.isArray(body.input) ? body.input : []) {
        if (item.type === 'function_call') out.push(slot(item, 'arguments', true));
        else if (item.type === 'function_call_output') content(item, 'output', out);
        else if (item.type !== 'reasoning') content(item, 'content', out);
      }
      break;
    case 'anthropic':
      content(body, 'system', out);
      for (const m of body.messages ?? []) {
        if (typeof m.content === 'string') out.push(slot(m, 'content'));
        // Thinking blocks are signed, so they're left as they are.
        for (const block of Array.isArray(m.content) ? m.content : []) {
          if (block.type === 'text') out.push(slot(block, 'text'));
          else if (block.type === 'tool_use') leaves(block.input, out);
          else if (block.type === 'tool_result') content(block, 'content', out);
        }
      }
      break;
    case 'gemini':
      for (const part of body.systemInstruction?.parts ?? []) {
        if (typeof part.text === 'string') out.push(slot(part, 'text'));
      }
      for (const c of body.contents ?? []) {
        for (const part of c.parts ?? []) {
          if (typeof part.text === 'string' && !part.thought) out.push(slot(part, 'text'));
          if (part.functionCall) leaves(part.functionCall.args, out);
          if (part.functionResponse) leaves(part.functionResponse.response, out);
        }
      }
      break;
    case 'embeddings':
      if (typeof body.input === 'string') out.push(slot(body, 'input'));
      else if (Array.isArray(body.input)) {
        body.input.forEach(
          (v: unknown, i: number) => typeof v === 'string' && out.push(slot(body.input, i))
        );
      }
      break;
  }
  return out;
}

// The model's output in a non-streaming response.
export function responseSlots(dialect: string, json: any): Slot[] {
  const out: Slot[] = [];
  if (Array.isArray(json)) {
    for (const item of json) out.push(...responseSlots(dialect, item));
    return out;
  }
  switch (dialect) {
    case 'chat':
      for (const choice of json?.choices ?? []) {
        const m = choice.message ?? {};
        if (typeof m.content === 'string') out.push(slot(m, 'content'));
        for (const call of m.tool_calls ?? []) out.push(slot(call.function, 'arguments', true));
      }
      break;
    case 'responses':
      for (const item of json?.output ?? []) {
        if (item.type === 'function_call') out.push(slot(item, 'arguments', true));
        if (item.type === 'message') content(item, 'content', out);
      }
      break;
    case 'anthropic':
      for (const block of json?.content ?? []) {
        if (block.type === 'text') out.push(slot(block, 'text'));
        if (block.type === 'tool_use') leaves(block.input, out);
      }
      break;
    case 'gemini':
      for (const cand of json?.candidates ?? []) {
        for (const part of cand.content?.parts ?? []) {
          if (typeof part.text === 'string' && !part.thought) out.push(slot(part, 'text'));
          if (part.functionCall) leaves(part.functionCall.args, out);
        }
      }
      break;
  }
  return out;
}

// One text fragment in a streamed event. Fragments with the same key continue each other.
// A fragment without a key is complete, such as the full text in a done event.
export interface StreamSlot extends Slot {
  key?: string;
  last?: boolean;
}

export function streamSlots(dialect: string, ev: any): StreamSlot[] {
  const out: StreamSlot[] = [];
  switch (dialect) {
    case 'chat':
      for (const choice of ev.choices ?? []) {
        const d = choice.delta ?? {};
        const last = choice.finish_reason != null;
        if (typeof d.content === 'string')
          out.push({ ...slot(d, 'content'), key: `c${choice.index}`, last });
        for (const call of d.tool_calls ?? []) {
          if (typeof call.function?.arguments === 'string') {
            out.push({
              ...slot(call.function, 'arguments', true),
              key: `t${choice.index}.${call.index}`,
              last,
            });
          }
        }
      }
      break;
    case 'responses':
      if (ev.type === 'response.output_text.delta') {
        out.push({ ...slot(ev, 'delta'), key: `${ev.item_id}.${ev.content_index}` });
      } else if (ev.type === 'response.function_call_arguments.delta') {
        out.push({ ...slot(ev, 'delta', true), key: ev.item_id });
      } else if (ev.type === 'response.output_text.done') out.push(slot(ev, 'text'));
      else if (ev.type === 'response.function_call_arguments.done')
        out.push(slot(ev, 'arguments', true));
      else if (ev.type === 'response.content_part.done') content(ev.part, 'text', out);
      else if (ev.type === 'response.output_item.done')
        out.push(...responseSlots('responses', { output: [ev.item] }));
      else if (ev.type === 'response.completed')
        out.push(...responseSlots('responses', ev.response));
      break;
    case 'anthropic':
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        out.push({ ...slot(ev.delta, 'text'), key: `b${ev.index}` });
      } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'input_json_delta') {
        out.push({ ...slot(ev.delta, 'partial_json', true), key: `b${ev.index}` });
      }
      break;
    case 'gemini':
      for (const [i, cand] of (ev.candidates ?? []).entries()) {
        const last = cand.finishReason != null;
        for (const part of cand.content?.parts ?? []) {
          if (typeof part.text === 'string' && !part.thought)
            out.push({ ...slot(part, 'text'), key: `g${i}`, last });
          if (part.functionCall) out.push(...leaves(part.functionCall.args));
        }
      }
      break;
  }
  return out;
}

// Adds a line to the system prompt, in the place each dialect keeps it.
export function addSystemNote(dialect: string, body: any, note: string) {
  if (dialect === 'chat') {
    const first = body.messages?.[0];
    if (first?.role === 'system' || first?.role === 'developer') {
      if (typeof first.content === 'string') first.content += `\n\n${note}`;
      else if (Array.isArray(first.content)) first.content.push({ type: 'text', text: note });
    } else body.messages?.unshift({ role: 'system', content: note });
  } else if (dialect === 'responses') {
    body.instructions =
      typeof body.instructions === 'string' ? `${body.instructions}\n\n${note}` : note;
  } else if (dialect === 'anthropic') {
    if (Array.isArray(body.system)) body.system.push({ type: 'text', text: note });
    else body.system = typeof body.system === 'string' ? `${body.system}\n\n${note}` : note;
  } else if (dialect === 'gemini') {
    body.systemInstruction ??= { parts: [] };
    body.systemInstruction.parts ??= [];
    body.systemInstruction.parts.push({ text: note });
  }
}
