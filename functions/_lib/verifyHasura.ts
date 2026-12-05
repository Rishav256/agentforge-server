import type { Request } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (value: string) => createHash('sha256').update(value).digest();

export function isFromHasura(req: Request): boolean {
  const expected = process.env.NHOST_WEBHOOK_SECRET;
  const provided = req.headers['nhost-webhook-secret'];

  // fail closed: missing config or header means reject
  if (!expected || typeof provided !== 'string') return false;

  // hashing gives equal-length buffers, which timingSafeEqual requires
  return timingSafeEqual(digest(provided), digest(expected));
}
