// Máy chủ AI giả lập cho bộ so (đợt 3): Anthropic Messages, Gemini generateContent, OpenAI-compatible
// /chat/completions. Câu trả lời tất định, có mã băm của (model, system, messages) đã nhận, nên bản Python
// và bản Rust chỉ nhận cùng câu trả lời khi gửi đúng cùng prompt.
// Khóa API hợp lệ: "key-good". Model "empty" -> trả nội dung rỗng. Câu hỏi chứa MARKDOWN / FENCE -> trả
// markdown / JSON bọc ```.
import http from 'node:http';
import crypto from 'node:crypto';

function reply(model, system, messages) {
  const h = crypto.createHash('sha256').update(JSON.stringify([model, system, messages])).digest('hex').slice(0, 12);
  if (model === 'empty') return '';
  const last = messages.at(-1)?.content || '';
  if (system.startsWith('Trả lời đúng 1 từ')) return `OK ${h}`;
  if (last.includes('MARKDOWN')) {
    return `## Tổng quan ${h}\nKết nối **ổn định** \`95%\`.\n### 1. Chi tiết\n- Lỗi dồn vào GW_A\n- Giờ cao điểm 9h\n`
      + `| Gateway | Lỗi |\n|---|---:|\n| GW_A | 12 |\n| GW_B | 3 |\nKết luận cuối ## 2. Việc cần làm`;
  }
  const body = { title: `Trả lời ${h}`, summary: `Tóm tắt ${last.length} ký tự`, blocks: [
    { type: 'kpis', items: [{ label: 'ASR', value: '42%', tone: 'warn' }] }, 'không phải object', { type: 'text', text: h }] };
  return last.includes('FENCE') ? '```json\n' + JSON.stringify(body) + '\n```' : JSON.stringify(body);
}

export function startMockAi(port = 0) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* thân hỏng */ }
      const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      const url = new URL(req.url, 'http://mock');
      if (url.pathname === '/v1/messages') {
        if (req.headers['x-api-key'] !== 'key-good') return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
        const text = reply(body.model, body.system || '', body.messages.map(m => ({ role: m.role, content: m.content })));
        return json(200, { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn',
          content: text ? [{ type: 'text', text }] : [], usage: { input_tokens: 1, output_tokens: 1 } });
      }
      const gem = /^\/v1beta\/models\/(.+):generateContent$/.exec(url.pathname);
      if (gem) {
        if (req.headers['x-goog-api-key'] !== 'key-good') return json(400, { error: { code: 400, message: 'API key not valid.', status: 'INVALID_ARGUMENT' } });
        const system = body.systemInstruction?.parts?.map(p => p.text).join('') || '';
        const messages = (body.contents || []).map(c => ({ role: c.role === 'model' ? 'assistant' : 'user', content: c.parts.map(p => p.text).join('') }));
        const text = reply(decodeURIComponent(gem[1]), system, messages);
        return json(200, { candidates: [{ content: { role: 'model', parts: text ? [{ text }] : [] }, finishReason: 'STOP', index: 0 }] });
      }
      if (url.pathname.endsWith('/chat/completions')) {
        if (req.headers.authorization !== 'Bearer key-good') { res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('bad key'); }
        const msgs = body.messages || [];
        const system = msgs[0]?.role === 'system' ? msgs[0].content : '';
        const text = reply(body.model, system, msgs.filter(m => m.role !== 'system').map(m => ({ role: m.role, content: m.content })));
        return json(200, { choices: [{ index: 0, message: { role: 'assistant', content: text } }] });
      }
      json(404, { error: 'not found' });
    });
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) })));
}
