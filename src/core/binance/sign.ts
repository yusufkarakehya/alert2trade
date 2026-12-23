import { createHmac, createPrivateKey, sign } from 'node:crypto';

/** Generate an Ed25519 signature (base64) for a PEM secret, otherwise HMAC-SHA256 (hex). */
export function signPayload(secret: string, payload: string): string {
  if (secret.startsWith('-----BEGIN')) {
    return sign(null, Buffer.from(payload, 'utf8'), createPrivateKey(secret)).toString('base64');
  }
  return createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}
