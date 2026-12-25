import { jwtVerify, SignJWT } from 'jose';
import type { Role } from '../db/repo.js';

const ISSUER = 'krikbuzz-live';
const AUDIENCE = 'krikbuzz-api';

export interface TokenClaims {
  sub: string;
  role: Role;
  name: string;
}

export class TokenService {
  private readonly key: Uint8Array;

  constructor(
    secret: string,
    private readonly ttlHours: number,
  ) {
    if (secret.length < 32) throw new Error('Token secret must be at least 32 characters');
    this.key = new TextEncoder().encode(secret);
  }

  sign(claims: TokenClaims): Promise<string> {
    return new SignJWT({ role: claims.role, name: claims.name })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(claims.sub)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${this.ttlHours}h`)
      .sign(this.key);
  }

  /** Returns the claims or null for any invalid, expired or tampered token. */
  async verify(token: string): Promise<TokenClaims | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'] });
      if (typeof payload.sub !== 'string') return null;
      const role = payload.role === 'admin' ? 'admin' : 'fan';
      return { sub: payload.sub, role, name: typeof payload.name === 'string' ? payload.name : '' };
    } catch {
      return null;
    }
  }
}
