import { describe, it, expect, vi, afterEach } from 'vitest';
vi.mock('@/config/db/prisma', () => ({ default: {} }));
import { certificatePdfAttachment } from '@/services/certificate/certificateService';

afterEach(() => vi.unstubAllGlobals());

describe('certificatePdfAttachment', () => {
  it('fetches the PDF from the web app and names it after the course', async () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4'), Buffer.alloc(2000)]);
    const fetchMock = vi.fn(async () => new Response(pdf, { status: 200, headers: { 'content-type': 'application/pdf' } }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await certificatePdfAttachment('abc-123', 'Automation with n8n!');
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(/\/api\/certificates\/generate-pdf\?id=abc-123$/);
    expect(out).toHaveLength(1);
    expect(out[0].filename).toBe('Learnrithm-certificate-Automation-with-n8n.pdf');
    expect(out[0].contentType).toBe('application/pdf');
    expect(out[0].content.length).toBe(pdf.length);
  });
  it('returns nothing when the PDF cannot be fetched', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 429, headers: { 'content-type': 'application/json' } })));
    expect(await certificatePdfAttachment('x', 'c')).toEqual([]);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    expect(await certificatePdfAttachment('x', 'c')).toEqual([]);
  });
});
