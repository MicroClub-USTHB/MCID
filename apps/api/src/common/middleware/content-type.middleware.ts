import type { Request, Response, NextFunction } from 'express';

const MALFORMED_MEDIA_TYPE_RE = /^\s*(?:$|;)/;

/**
 * Rejects malformed Content-Type headers before body-parser runs.
 *
 * body-parser 2.4.0 delegates to type-is 2.1.0, which passes an empty type
 * string to media-typer's `test()` for values like `;`, `   `, or
 * `; charset=utf-8`, throwing `TypeError: argument string is required` (500).
 */
export function rejectMalformedContentType(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const contentType = req.headers['content-type'];
  if (
    typeof contentType === 'string' &&
    contentType.length > 0 &&
    MALFORMED_MEDIA_TYPE_RE.test(contentType)
  ) {
    res.status(400).json({
      statusCode: 400,
      error: 'Bad Request',
      message: 'Malformed Content-Type header.',
    });
    return;
  }
  next();
}
