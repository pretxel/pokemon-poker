import { createHmac, timingSafeEqual } from 'crypto';
import type { NextRequest, NextResponse } from 'next/server';

/**
 * Player ids are public: they are part of the room state every client receives.
 * Acting as a player therefore needs proof that this browser is the one that
 * created or joined as that player. The proof is an httpOnly cookie holding an
 * HMAC of the player id, and it must never appear in a response body or a
 * Pusher payload.
 */
const COOKIE_PREFIX = 'pp_player_';
const KEY_CONTEXT = 'pokemon-poker/player-session/v1';
const MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

/** Player ids end up in a cookie name, so only accept the characters cuid() uses. */
export function isPlayerId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9]{1,64}$/i.test(value);
}

/**
 * The signing key is derived from PUSHER_SECRET, which the server already needs
 * to broadcast room state, so no extra variable or migration is required. The
 * derivation keeps it separate from the key Pusher requests are signed with.
 * Rotating PUSHER_SECRET invalidates every open player session.
 */
function signingKey(): Buffer {
  const secret = process.env.PUSHER_SECRET;
  if (!secret) throw new Error('PUSHER_SECRET must be configured to sign player sessions');
  return createHmac('sha256', secret).update(KEY_CONTEXT).digest();
}

/** Call before creating a player, so a misconfigured server does not leave orphans behind. */
export function assertPlayerSessionsConfigured(): void {
  signingKey();
}

function sign(playerId: string): string {
  return createHmac('sha256', signingKey()).update(playerId).digest('base64url');
}

// One cookie per player, so two tabs in the same browser can be two players.
export function playerCookieName(playerId: string): string {
  return `${COOKIE_PREFIX}${playerId}`;
}

function cookieOptions(maxAge: number) {
  return {
    httpOnly: true,
    sameSite: 'strict' as const,
    secure: process.env.NODE_ENV === 'production',
    path: '/api',
    maxAge,
  };
}

export function setPlayerCookie(res: NextResponse, playerId: string): void {
  res.cookies.set(playerCookieName(playerId), sign(playerId), cookieOptions(MAX_AGE_SECONDS));
}

export function clearPlayerCookie(res: NextResponse, playerId: string): void {
  res.cookies.set(playerCookieName(playerId), '', cookieOptions(0));
}

export function ownsPlayer(req: NextRequest, playerId: string): boolean {
  const expected = Buffer.from(sign(playerId));
  const received = Buffer.from(req.cookies.get(playerCookieName(playerId))?.value ?? '');
  return received.length === expected.length && timingSafeEqual(received, expected);
}
