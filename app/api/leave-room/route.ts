import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import pusher from '@/lib/pusher';
import { authorizePlayer, readBody } from '@/lib/authorize-player';
import { clearPlayerCookie, isPlayerId } from '@/lib/player-session';
import { getRoomState } from '@/lib/room-helpers';

function left(playerId: string) {
  const res = NextResponse.json({ ok: true });
  clearPlayerCookie(res, playerId);
  return res;
}

export async function POST(req: NextRequest) {
  const body = await readBody(req);
  const auth = await authorizePlayer(req, body);

  if (!auth.ok) {
    // Idempotent: leaving twice succeeds, even though the first call cleared the cookie.
    const { playerId } = body;
    if (isPlayerId(playerId)) {
      const existing = await prisma.player.findUnique({ where: { id: playerId }, select: { id: true } });
      if (!existing) return left(playerId);
    }
    return auth.response;
  }

  const { player, roomCode } = auth;
  const remainingPlayers = await prisma.player.findMany({
    where: { roomId: player.roomId, id: { not: player.id } },
    orderBy: { createdAt: 'asc' },
  });

  if (remainingPlayers.length === 0) {
    await prisma.room.delete({ where: { id: player.roomId } });
    return left(player.id);
  }

  if (player.isAdmin) {
    await prisma.$transaction([
      prisma.player.delete({ where: { id: player.id } }),
      prisma.player.update({ where: { id: remainingPlayers[0].id }, data: { isAdmin: true } }),
    ]);
  } else {
    await prisma.player.delete({ where: { id: player.id } });
  }

  const roomState = await getRoomState(roomCode);
  await pusher.trigger(`room-${roomCode}`, 'room-updated', roomState);

  return left(player.id);
}
