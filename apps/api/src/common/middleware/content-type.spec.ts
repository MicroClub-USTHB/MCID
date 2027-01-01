import express from 'express';
import request from 'supertest';

describe('Content-Type parsing', () => {
  it('does not turn a request with a ";" Content-Type header into a 500', async () => {
    const app = express();
    app.use(express.json({ limit: '512kb' }));
    app.use(express.urlencoded({ extended: true }));
    app.post('/echo', (req, res) => {
      res.status(200).json({ body: req.body ?? null });
    });

    const res = await request(app)
      .post('/echo')
      .set('Content-Type', ';')
      .send('x');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ body: null });
  });
});
