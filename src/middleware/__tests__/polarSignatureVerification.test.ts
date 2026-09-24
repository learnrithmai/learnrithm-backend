/**
 * Unit tests for the Polar (Standard Webhooks) signature verification
 * middleware and its raw-body capture companion.
 *
 * These tests are pure unit tests: no network, no DB, no Telegram.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import { PassThrough } from 'stream';
import type { Request, Response, NextFunction } from 'express';
import {
    polarSignatureVerification,
    polarRawBodyCapture,
} from '@/middleware/webhookSecurity';

// ---------------------------------------------------------------------------
// Test environment hygiene
// ---------------------------------------------------------------------------

// Never let any accidental service call out from these tests.
process.env.TELEGRAM_BOT_TOKEN = '';

const TEST_SECRET = 'polar_whs_testsecret_not_a_real_key_12345';

beforeEach(() => {
    vi.stubEnv('POLAR_WEBHOOK_SECRET', TEST_SECRET);
});

afterEach(() => {
    // Restores NODE_ENV / POLAR_WEBHOOK_SECRET to their pre-test values.
    vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface MockRes {
    statusCode: number;
    body: Record<string, unknown> | null;
}

function mockRes(): { res: Response; state: MockRes } {
    const state: MockRes = { statusCode: 0, body: null };
    const res = {
        headersSent: false,
        status(code: number) {
            state.statusCode = code;
            return this;
        },
        json(payload: Record<string, unknown>) {
            state.body = payload;
            return this;
        },
    } as unknown as Response;
    return { res, state };
}

function mockReq(options: {
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: Buffer;
}): Request {
    const headers = Object.fromEntries(
        Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    return {
        headers,
        get: (name: string) => headers[String(name).toLowerCase()],
        body: options.body,
        rawBody: options.rawBody,
        ip: '203.0.113.77', // deliberately untrusted-looking — no IP bypass may exist
        connection: { remoteAddress: '203.0.113.77' },
    } as unknown as Request;
}

/** Build a valid Polar/Standard-Webhooks signature the way Polar does:
 *  HMAC key = literal secret string bytes (see polarsource/polar#13519). */
function signPolar(secret: string, webhookId: string, timestamp: string, payload: Buffer): string {
    return `v1,${crypto
        .createHmac('sha256', Buffer.from(secret, 'utf8'))
        .update(Buffer.concat([Buffer.from(`${webhookId}.${timestamp}.`, 'utf8'), payload]))
        .digest('base64')}`;
}

function validHeadersFor(payload: Buffer, secret = TEST_SECRET, timestampOverride?: string): Record<string, string> {
    const webhookId = '90769209-241e-4b4f-994f-6ea65d230f58';
    const timestamp = timestampOverride ?? String(Math.floor(Date.now() / 1000));
    return {
        'webhook-id': webhookId,
        'webhook-timestamp': timestamp,
        'webhook-signature': signPolar(secret, webhookId, timestamp, payload),
    };
}

function run(
    middleware: (req: Request, res: Response, next: NextFunction) => void,
    req: Request,
): { state: MockRes; nextCalled: boolean } {
    const { res, state } = mockRes();
    let nextCalled = false;
    middleware(req, res, () => {
        nextCalled = true;
    });
    return { state, nextCalled };
}

const PAYLOAD_OBJECT = {
    type: 'order.paid',
    data: { id: 'ord_123', amount: 2250, currency: 'usd', createdAt: '2026-09-01T00:00:00Z' },
};
const PAYLOAD_BUFFER = Buffer.from(JSON.stringify(PAYLOAD_OBJECT), 'utf8');

// ---------------------------------------------------------------------------
// polarSignatureVerification
// ---------------------------------------------------------------------------

describe('polarSignatureVerification — happy paths', () => {
    it('allows a request with a valid signature over the captured raw body (development)', () => {
        process.env.NODE_ENV = 'development';
        const req = mockReq({
            headers: validHeadersFor(PAYLOAD_BUFFER),
            rawBody: PAYLOAD_BUFFER,
            body: PAYLOAD_OBJECT,
        });
        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(true);
        expect(state.statusCode).toBe(0);
    });

    it('allows a request with a valid signature over the captured raw body (production)', () => {
        process.env.NODE_ENV = 'production';
        const req = mockReq({
            headers: validHeadersFor(PAYLOAD_BUFFER),
            rawBody: PAYLOAD_BUFFER,
            body: PAYLOAD_OBJECT,
        });
        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(true);
        expect(state.statusCode).toBe(0);
    });

    it('accepts any signature in a space-separated list (secret rotation)', () => {
        process.env.NODE_ENV = 'production';
        const headers = validHeadersFor(PAYLOAD_BUFFER);
        const staleSignature = signPolar('polar_whs_old_secret', headers['webhook-id'], headers['webhook-timestamp'], PAYLOAD_BUFFER);
        headers['webhook-signature'] = `${staleSignature} ${headers['webhook-signature']}`;
        const req = mockReq({ headers, rawBody: PAYLOAD_BUFFER, body: PAYLOAD_OBJECT });
        const { nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(true);
    });

    it('accepts a spec-compliant whsec_<base64> secret (base64-decoded key candidate)', () => {
        process.env.NODE_ENV = 'production';
        const rawKey = crypto.randomBytes(32);
        const whsecSecret = `whsec_${rawKey.toString('base64')}`;
        process.env.POLAR_WEBHOOK_SECRET = whsecSecret;
        // Sign with the DECODED key AND the full spec format (id.ts.body —
        // both dots), as a spec-compliant provider would. Regression: the
        // verifier previously dropped the second dot and would have 401'd
        // every genuinely-signed Polar webhook in production.
        const webhookId = 'spec-compliant-provider-msg-id';
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = `v1,${crypto
            .createHmac('sha256', rawKey)
            .update(Buffer.concat([Buffer.from(`${webhookId}.${timestamp}.`, 'utf8'), PAYLOAD_BUFFER]))
            .digest('base64')}`;
        const req = mockReq({
            headers: { 'webhook-id': webhookId, 'webhook-timestamp': timestamp, 'webhook-signature': signature },
            rawBody: PAYLOAD_BUFFER,
            body: PAYLOAD_OBJECT,
        });
        const { nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(true);
    });
});

describe('polarSignatureVerification — tampering (verification is authoritative when raw body exists)', () => {
    it('rejects a tampered body with 401 (production)', () => {
        process.env.NODE_ENV = 'production';
        const tampered = Buffer.from(JSON.stringify({ ...PAYLOAD_OBJECT, type: 'order.refunded' }), 'utf8');
        const req = mockReq({
            headers: validHeadersFor(PAYLOAD_BUFFER),
            rawBody: tampered,
            body: PAYLOAD_OBJECT,
        });
        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(false);
        expect(state.statusCode).toBe(401);
        expect((state.body as { code?: string }).code).toBe('INVALID_SIGNATURE');
    });

    it('rejects a tampered body with 401 even in development (raw body present)', () => {
        process.env.NODE_ENV = 'development';
        const tampered = Buffer.from(JSON.stringify({ ...PAYLOAD_OBJECT, type: 'order.refunded' }), 'utf8');
        const req = mockReq({
            headers: validHeadersFor(PAYLOAD_BUFFER),
            rawBody: tampered,
            body: PAYLOAD_OBJECT,
        });
        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(false);
        expect(state.statusCode).toBe(401);
    });

    it('rejects a signature computed with the wrong secret', () => {
        process.env.NODE_ENV = 'production';
        const req = mockReq({
            headers: validHeadersFor(PAYLOAD_BUFFER, 'polar_whs_someone_elses_secret'),
            rawBody: PAYLOAD_BUFFER,
            body: PAYLOAD_OBJECT,
        });
        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(false);
        expect(state.statusCode).toBe(401);
        expect((state.body as { code?: string }).code).toBe('INVALID_SIGNATURE');
    });
});

describe('polarSignatureVerification — replay protection', () => {
    it('rejects a stale timestamp (older than 5 minutes)', () => {
        process.env.NODE_ENV = 'production';
        const staleTimestamp = String(Math.floor(Date.now() / 1000) - 10 * 60); // 10 min old
        const req = mockReq({
            headers: validHeadersFor(PAYLOAD_BUFFER, TEST_SECRET, staleTimestamp),
            rawBody: PAYLOAD_BUFFER,
            body: PAYLOAD_OBJECT,
        });
        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(false);
        expect(state.statusCode).toBe(401);
        expect((state.body as { code?: string }).code).toBe('TIMESTAMP_OUT_OF_WINDOW');
    });

    it('rejects a future timestamp further than 5 minutes ahead', () => {
        process.env.NODE_ENV = 'development';
        const futureTimestamp = String(Math.floor(Date.now() / 1000) + 10 * 60);
        const req = mockReq({
            headers: validHeadersFor(PAYLOAD_BUFFER, TEST_SECRET, futureTimestamp),
            rawBody: PAYLOAD_BUFFER,
            body: PAYLOAD_OBJECT,
        });
        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(false);
        expect(state.statusCode).toBe(401);
        expect((state.body as { code?: string }).code).toBe('TIMESTAMP_OUT_OF_WINDOW');
    });

    it('rejects a malformed timestamp header', () => {
        process.env.NODE_ENV = 'production';
        const req = mockReq({
            headers: validHeadersFor(PAYLOAD_BUFFER, TEST_SECRET, 'not-a-number'),
            rawBody: PAYLOAD_BUFFER,
            body: PAYLOAD_OBJECT,
        });
        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(false);
        expect(state.statusCode).toBe(401);
        expect((state.body as { code?: string }).code).toBe('INVALID_TIMESTAMP');
    });
});

describe('polarSignatureVerification — missing pieces fail closed in production', () => {
    it('401s when signature headers are missing (production)', () => {
        process.env.NODE_ENV = 'production';
        const req = mockReq({ headers: {}, rawBody: PAYLOAD_BUFFER, body: PAYLOAD_OBJECT });
        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(false);
        expect(state.statusCode).toBe(401);
        expect((state.body as { code?: string }).code).toBe('MISSING_SIGNATURE_HEADERS');
    });

    it('401s when the raw body was not captured, even with valid-looking headers (production)', () => {
        process.env.NODE_ENV = 'production';
        const headers = validHeadersFor(PAYLOAD_BUFFER);
        const req = mockReq({ headers, body: PAYLOAD_OBJECT }); // no rawBody
        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(false);
        expect(state.statusCode).toBe(401);
        expect((state.body as { code?: string }).code).toBe('RAW_BODY_UNAVAILABLE');
    });

    it('503s when the secret is not configured (production)', () => {
        process.env.NODE_ENV = 'production';
        vi.stubEnv('POLAR_WEBHOOK_SECRET', undefined);
        const req = mockReq({
            headers: validHeadersFor(PAYLOAD_BUFFER),
            rawBody: PAYLOAD_BUFFER,
            body: PAYLOAD_OBJECT,
        });
        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(false);
        expect(state.statusCode).toBe(503);
        expect((state.body as { code?: string }).code).toBe('SECRET_NOT_CONFIGURED');
    });

    it('has no IP-trust bypass: an AWS-looking source IP with no headers is still rejected', () => {
        process.env.NODE_ENV = 'production';
        const req = mockReq({ headers: {}, rawBody: PAYLOAD_BUFFER, body: PAYLOAD_OBJECT });
        (req as unknown as { ip: string }).ip = '3.134.238.10';
        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(false);
        expect(state.statusCode).toBe(401);
    });
});

describe('polarSignatureVerification — development allowances (warn + allow)', () => {
    it('allows missing signature headers in development', () => {
        process.env.NODE_ENV = 'development';
        const req = mockReq({ headers: {}, rawBody: PAYLOAD_BUFFER, body: PAYLOAD_OBJECT });
        const { nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(true);
    });

    it('allows a missing secret in development', () => {
        process.env.NODE_ENV = 'development';
        vi.stubEnv('POLAR_WEBHOOK_SECRET', undefined);
        const req = mockReq({ headers: validHeadersFor(PAYLOAD_BUFFER), rawBody: PAYLOAD_BUFFER });
        const { nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(true);
    });

    it('warns + allows when the raw body was not captured (development)', () => {
        process.env.NODE_ENV = 'development';
        const headers = validHeadersFor(PAYLOAD_BUFFER);
        const req = mockReq({ headers, body: PAYLOAD_OBJECT }); // no rawBody
        const { nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(true);
    });

    it('verifies over the JSON.stringify fallback when re-serialization is byte-identical (development)', () => {
        process.env.NODE_ENV = 'development';
        const serialized = Buffer.from(JSON.stringify(PAYLOAD_OBJECT), 'utf8');
        const headers = validHeadersFor(serialized);
        const req = mockReq({ headers, body: PAYLOAD_OBJECT }); // no rawBody
        const { nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// polarRawBodyCapture
// ---------------------------------------------------------------------------

function streamReq(headers: Record<string, string>, payload: Buffer): Request {
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const req = new PassThrough() as unknown as Request;
    Object.assign(req, {
        headers: lower,
        get: (name: string) => lower[String(name).toLowerCase()],
        connection: { remoteAddress: '203.0.113.77' },
    });
    // Write asynchronously so 'data'/'end' listeners attach first.
    setImmediate(() => {
        (req as unknown as PassThrough).end(payload);
    });
    return req;
}

describe('polarRawBodyCapture', () => {
    it('captures the raw bytes, parses JSON, and marks the body as parsed', async () => {
        const req = streamReq({ 'Content-Type': 'application/json' }, PAYLOAD_BUFFER);
        const { res, state } = mockRes();
        await new Promise<void>((resolve) => {
            polarRawBodyCapture(req, res, () => resolve());
        });
        expect(state.statusCode).toBe(0);
        expect(Buffer.isBuffer((req as { rawBody?: Buffer }).rawBody)).toBe(true);
        expect((req as unknown as { rawBody: Buffer }).rawBody.equals(PAYLOAD_BUFFER)).toBe(true);
        expect(req.body).toEqual(PAYLOAD_OBJECT);
        expect((req as { _body?: boolean })._body).toBe(true);
    });

    it('makes the captured bytes verify end-to-end with polarSignatureVerification', async () => {
        process.env.NODE_ENV = 'production';
        const req = streamReq(
            { 'Content-Type': 'application/json', ...validHeadersFor(PAYLOAD_BUFFER) },
            PAYLOAD_BUFFER,
        );
        const { res: captureRes, state: captureState } = mockRes();
        await new Promise<void>((resolve) => {
            polarRawBodyCapture(req, captureRes, () => resolve());
        });
        expect(captureState.statusCode).toBe(0);

        const { state, nextCalled } = run(polarSignatureVerification, req);
        expect(nextCalled).toBe(true);
        expect(state.statusCode).toBe(0);
    });

    it('rejects invalid JSON with 400', async () => {
        const req = streamReq({ 'Content-Type': 'application/json' }, Buffer.from('{not json', 'utf8'));
        const { res, state } = mockRes();
        // The middleware responds with 400 itself (next() is never called).
        await new Promise<void>((resolve) => {
            const originalJson = (res as unknown as { json: (b: unknown) => unknown }).json.bind(res);
            (res as unknown as { json: (b: unknown) => unknown }).json = (payload: unknown) => {
                originalJson(payload);
                resolve();
                return res;
            };
            polarRawBodyCapture(req, res, () => resolve());
        });
        expect(state.statusCode).toBe(400);
        expect((state.body as { code?: string }).code).toBe('INVALID_JSON');
    });

    it('skips harmlessly when mounted after a body parser already consumed the stream', async () => {
        const req = {
            headers: { 'content-type': 'application/json' },
            get: (name: string) => ({ 'content-type': 'application/json' })[String(name).toLowerCase()],
            body: PAYLOAD_OBJECT,
            _body: true,
            readableEnded: true,
            connection: { remoteAddress: '203.0.113.77' },
        } as unknown as Request;
        const { res, state } = mockRes();
        await new Promise<void>((resolve) => {
            polarRawBodyCapture(req, res, () => resolve());
        });
        expect(state.statusCode).toBe(0);
        // Body untouched, no rawBody fabricated.
        expect((req as { rawBody?: Buffer }).rawBody).toBeUndefined();
        expect(req.body).toBe(PAYLOAD_OBJECT);
    });
});
