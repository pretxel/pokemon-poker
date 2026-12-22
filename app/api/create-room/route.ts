import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { readBody } from '@/lib/authorize-player';
import { assertPlayerSessionsConfigured, setPlayerCookie } from '@/lib/player-session';
import { generateCode, getRoomState } from '@/lib/room-helpers';

export async function POST(req: NextRequest) {
  const { roomName, playerName } = await readBody(req);

  if (typeof roomName !== 'string' || typeof playerName !== 'string' || !roomName.trim() || !playerName.trim()) {
    return NextResponse.json({ error: 'Room name and player name are required.' }, { status: 400 });
  }

  assertPlayerSessionsConfigured();
  const code = await generateCode();

  const room = await prisma.room.create({
    data: {
      code,
      name: roomName.trim(),
      players: { create: { name: playerName.trim(), isAdmin: true } },
      stories: { create: { name: '', isCurrent: true } },
    },
    select: { players: { select: { id: true } } },
  });

  const playerId = room.players[0].id;
  const roomState = await getRoomState(code);

  const res = NextResponse.json({ roomId: code, playerId, room: roomState });
  setPlayerCookie(res, playerId);
  return res;
}
