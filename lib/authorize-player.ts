import { NextRequest, NextResponse } from 'next/server';
import { prisma } from './prisma';
import { isPlayerId, ownsPlayer } from './player-session';

type JsonBody = Record<string, unknown>;

/** Parses a JSON object body. Anything else reads as an empty object and fails field validation. */
export async function readBody(req: NextRequest): Promise<JsonBody> {
  const body: unknown = await req.json().catch(() => null);
  return body !== null && typeof body === 'object' ? (body as JsonBody) : {};
}

export function errorResponse(error: string, status: number) {
  return NextResponse.json({ error }, { status });
}

function findPlayer(id: string) {
  return prisma.player.findUnique({ where: { id }, include: { room: true } });
}

type AuthorizedPlayer = NonNullable<Awaited<ReturnType<typeof findPlayer>>>;

export type Authorization =
  | { ok: true; player: AuthorizedPlayer; roomCode: string }
  | { ok: false; response: NextResponse };

/**
 * Resolves the player a request acts as: the body names the player and room, and
 * the player cookie proves this browser owns that player. Pass `adminError` for
 * actions reserved to the room admin.
 */
export async function authorizePlayer(
  req: NextRequest,
  { roomCode, playerId }: JsonBody,
  { adminError }: { adminError?: string } = {},
): Promise<Authorization> {
  if (typeof roomCode !== 'string' || !isPlayerId(playerId)) {
    return { ok: false, response: errorResponse('Room code and player id are required.', 400) };
  }
  if (!ownsPlayer(req, playerId)) {
    return {
      ok: false,
      response: errorResponse('Could not verify your player session. Join the room again.', 403),
    };
  }

  const player = await findPlayer(playerId);
  if (!player || player.room.code !== roomCode) {
    return { ok: false, response: errorResponse('Player not found in room.', 403) };
  }
  if (adminError && !player.isAdmin) {
    return { ok: false, response: errorResponse(adminError, 403) };
  }

  return { ok: true, player, roomCode };
}
