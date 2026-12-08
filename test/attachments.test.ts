// Attachments: shown as an image or text from Zendesk's own hosts only, never with the credentials elsewhere; files
// added to a reply or a new ticket; the whole text of a Help Center article.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createZendeskGateway } from '../src/gateway.js';
import { htmlToText } from '../src/zendesk/attachments.js';
import { BASE, texts } from './helpers.js';

const KEY = 'tttt-gggg-wwww-vvvv-1';
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('ZENDESK_')) delete process.env[name];
  process.env.ZENDESK_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

type Seen = { url: string; method: string; auth: string | null; body: unknown; type: string | null };

function setup(attachment: Record<string, unknown>, files: Record<string, Response | (() => Response)> = {}) {
  const seen: Seen[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seen.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization'), body: init?.body, type: headers.get('content-type') });
    const path = url.split('?')[0]!;
    const file = files[path];
    if (file) return typeof file === 'function' ? file() : file.clone();
    if (path === `${BASE}/tickets/5/comments`) return Response.json({ comments: [{ id: 1, attachments: [{ id: 7, ...attachment }] }], next_page: null });
    if (path === `${BASE}/uploads`) return Response.json({ upload: { token: `tok${seen.length}` } }, { status: 201 });
    if (path === `${BASE}/tickets/5` || path === `${BASE}/tickets`) return Response.json({ ticket: { id: 5, status: 'open' } });
    if (path.startsWith(`${BASE}/help_center/`)) {
      return Response.json({ article: { id: 9, title: 'Reset', html_url: 'https://acme.zendesk.com/hc/a/9', locale: 'en-us', body: '<h1>Reset</h1><p>Go to <b>Settings</b> &amp; click.</p><ul><li>One</li><li>Two</li></ul>' } });
    }
    return Response.json({ error: 'no stub' }, { status: 404 });
  };
  const gw = createZendeskGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch, maxAttempts: 1 });
  return { gw, seen };
}

const own = 'https://acme.zendesk.com/attachments/token/abc/?name=a.png';
const signed = 'https://files.zdusercontent.com/signed/abc';

describe('show_attachment', () => {
  it('shows an image, following the redirect to the signed address without the credentials', async () => {
    const { gw, seen } = setup(
      { file_name: 'a.png', content_type: 'image/png', size: PNG.byteLength, content_url: own },
      {
        'https://acme.zendesk.com/attachments/token/abc/': () => new Response(null, { status: 302, headers: { location: signed } }),
        [signed]: () => new Response(PNG, { headers: { 'content-type': 'image/png' } }),
      },
    );
    const result = await gw.callTool('show_attachment', { ticketId: '5', attachmentId: '7' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ fileName: 'a.png', shown: true });
    expect(result.shown).toEqual([
      { type: 'text', text: 'Attachment a.png:' },
      { type: 'image', data: Buffer.from(PNG).toString('base64'), mimeType: 'image/png' },
    ]);
    expect(seen.find(request => request.url.startsWith('https://acme.zendesk.com/attachments'))?.auth).toMatch(/^Basic |^Bearer /);
    expect(seen.find(request => request.url === signed)?.auth).toBeNull();
  });

  it('shows a text file as text', async () => {
    const { gw } = setup(
      { file_name: 'log.txt', content_type: 'text/plain', size: 5, content_url: signed },
      { [signed]: () => new Response('hello', { headers: { 'content-type': 'text/plain' } }) },
    );
    const result = await gw.callTool('show_attachment', { ticketId: '5', attachmentId: '7' });
    expect(result.shown?.[0]).toMatchObject({ type: 'text', text: expect.stringContaining('hello') });
  });

  it('never reads a file from another host', async () => {
    const { gw, seen } = setup({ file_name: 'a.png', content_type: 'image/png', size: 5, content_url: 'https://evil.example/a.png' });
    const result = await gw.callTool('show_attachment', { ticketId: '5', attachmentId: '7' });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toMatch(/not on a Zendesk address/);
    expect(seen.some(request => request.url.includes('evil.example'))).toBe(false);
  });

  it('never follows a redirect away from Zendesk', async () => {
    const { gw, seen } = setup(
      { file_name: 'a.png', content_type: 'image/png', size: 5, content_url: own },
      { 'https://acme.zendesk.com/attachments/token/abc/': () => new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } }) },
    );
    expect((await gw.callTool('show_attachment', { ticketId: '5', attachmentId: '7' })).isError).toBe(true);
    expect(seen.some(request => request.url.includes('evil.example'))).toBe(false);
  });

  it('describes a PDF or a too large image without reading it', async () => {
    for (const attachment of [
      { file_name: 'a.pdf', content_type: 'application/pdf', size: 5, content_url: own },
      { file_name: 'big.png', content_type: 'image/png', size: 10 * 1024 * 1024, content_url: own },
    ]) {
      const { gw, seen } = setup(attachment);
      const result = await gw.callTool('show_attachment', { ticketId: '5', attachmentId: '7' });
      expect(result.structuredContent).toMatchObject({ shown: false, reason: expect.any(String) });
      expect(result.shown).toBeUndefined();
      expect(seen.some(request => request.url.includes('/attachments/'))).toBe(false);
    }
  });

  it('stops reading at the limit when the size was not given', async () => {
    const { gw } = setup(
      { file_name: 'log.txt', content_type: 'text/plain', content_url: signed },
      { [signed]: () => new Response('x'.repeat(300 * 1024), { headers: { 'content-type': 'text/plain' } }) },
    );
    const result = await gw.callTool('show_attachment', { ticketId: '5', attachmentId: '7' });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toMatch(/larger than/);
  });

  it('refuses an attachment that is not on the ticket', async () => {
    const { gw } = setup({ file_name: 'a.png', content_type: 'image/png', content_url: own });
    expect(texts(await gw.callTool('show_attachment', { ticketId: '5', attachmentId: '8' }))[0]).toMatch(/No attachment/);
  });

  it('does not show a file that holds the key', async () => {
    const { gw } = setup(
      { file_name: 'k.txt', content_type: 'text/plain', content_url: signed },
      { [signed]: () => new Response(`key ${KEY}`, { headers: { 'content-type': 'text/plain' } }) },
    );
    const result = await gw.callTool('show_attachment', { ticketId: '5', attachmentId: '7' });
    expect(result.structuredContent).toMatchObject({ shown: false });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});

describe('files on a reply and a new ticket', () => {
  it('uploads each file, chained by token, and puts the token on the comment', async () => {
    const { gw, seen } = setup({});
    const result = await gw.callTool('reply_ticket', {
      ticketId: '5',
      body: 'See attached',
      public: true,
      attachments: [
        { fileName: 'a.pdf', contentType: 'application/pdf', contentBase64: Buffer.from('pdf').toString('base64') },
        { fileName: 'b.txt', contentBase64: Buffer.from('txt').toString('base64') },
      ],
    });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    const uploads = seen.filter(request => request.url.startsWith(`${BASE}/uploads`));
    expect(uploads.map(request => new URL(request.url).searchParams.get('filename'))).toEqual(['a.pdf', 'b.txt']);
    expect(new URL(uploads[1]!.url).searchParams.get('token')).toBe(new URL(uploads[0]!.url).searchParams.get('token') ?? 'tok1');
    expect(uploads.map(request => request.type)).toEqual(['application/pdf', 'application/octet-stream']);
    const put = seen.find(request => request.method === 'PUT');
    expect(JSON.parse(String(put?.body))).toMatchObject({ ticket: { comment: { uploads: [expect.stringMatching(/^tok/)] } } });
  });

  it('checks the files before anything is sent', async () => {
    const { gw, seen } = setup({});
    const result = await gw.callTool('create_ticket', { subject: 'S', body: 'B', attachments: [{ fileName: 'e.txt', contentBase64: '' }] });
    expect(result.isError).toBe(true);
    expect(seen).toHaveLength(0);
  });
});

describe('Help Center article', () => {
  it('gives the whole text as plain text', async () => {
    const { gw, seen } = setup({});
    const result = await gw.callTool('get_help_center_article', { articleId: '9', locale: 'en-us' });
    expect(seen[0]?.url).toBe(`${BASE}/help_center/en-us/articles/9`);
    expect(result.structuredContent).toMatchObject({ title: 'Reset', body: 'Reset\nGo to Settings & click.\n\n- One\n- Two' });
  });

  it('turns HTML into readable text', () => {
    expect(htmlToText('<p>a&nbsp;b</p><script>x</script><br>c &#65;&#x42;')).toBe('a b\n\nc AB');
  });
});
