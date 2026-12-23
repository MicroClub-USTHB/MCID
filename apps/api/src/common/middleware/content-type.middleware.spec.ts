import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { rejectMalformedContentType } from './content-type.middleware';

function createMocks(contentType?: string | string[]) {
  const req = {
    headers: contentType === undefined ? {} : { 'content-type': contentType },
  } as unknown as Request;
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const res = { status, json } as unknown as Response;
  const next = jest.fn() as jest.MockedFunction<NextFunction>;
  return { req, res, status, json, next };
}

describe('rejectMalformedContentType', () => {
  it.each([';', ';;', '   ', '\t', ' ; ', '; charset=utf-8', '\r\n'])(
    'returns 400 JSON for malformed Content-Type %j',
    (header) => {
      const { req, res, status, json, next } = createMocks(header);
      rejectMalformedContentType(req, res, next);
      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Malformed Content-Type header.',
      });
      expect(next).not.toHaveBeenCalled();
    },
  );

  it.each([
    undefined,
    '',
    'application/json',
    'application/json; charset=utf-8',
    'application/x-www-form-urlencoded',
    'multipart/form-data; boundary=abc',
    'application/',
    '/json',
    'text/plain; ;',
    'invalid',
  ])('calls next() for Content-Type %j', (header) => {
    const { req, res, status, next } = createMocks(header);
    rejectMalformedContentType(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(status).not.toHaveBeenCalled();
  });

  describe('with Express body parsers', () => {
    const app = express();
    app.use(rejectMalformedContentType);
    app.use(express.json({ limit: '512kb' }));
    app.use(express.urlencoded({ extended: true }));
    app.post('/echo', (req, res) => {
      res.status(200).json({ body: req.body ?? null });
    });

    // Note: HTTP parsers strip pure-OWS header values ("   ", "\t") to ""
    // on the wire; those are covered directly in the unit tests above.
    it.each([';', ';;', '; charset=utf-8', ' ; '])(
      'returns 400 instead of 500 for POST with Content-Type %j',
      async (header) => {
        const res = await request(app)
          .post('/echo')
          .set('Content-Type', header)
          .send('x')
          .expect(400);

        expect(res.body).toEqual({
          statusCode: 400,
          error: 'Bad Request',
          message: 'Malformed Content-Type header.',
        });
      },
    );

    it('parses valid JSON requests normally', async () => {
      const res = await request(app)
        .post('/echo')
        .set('Content-Type', 'application/json')
        .send({ ok: true })
        .expect(200);

      expect(res.body).toEqual({ body: { ok: true } });
    });

    it('parses valid urlencoded requests normally', async () => {
      const res = await request(app)
        .post('/echo')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send('a=b')
        .expect(200);

      expect(res.body).toEqual({ body: { a: 'b' } });
    });

    it('passes through non-throwing invalid media types without 500', async () => {
      await request(app)
        .post('/echo')
        .set('Content-Type', 'application/')
        .send('x')
        .expect(200);
    });
  });
});
