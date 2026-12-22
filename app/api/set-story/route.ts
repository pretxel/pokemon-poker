import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import pusher from '@/lib/pusher';
import { authorizePlayer, readBody } from '@/lib/authorize-player';
import { getRoomState } from '@/lib/room-helpers';

export async function POST(req: NextRequest) {
  const body = await readBody(req);
  const auth = await authorizePlayer(req, body, { adminError: 'Only admins can set the story.' });
  if (!auth.ok) return auth.response;
  const { player, roomCode } = auth;

  const { storyName } = body;
  if (typeof storyName !== 'string') {
    return NextResponse.json({ error: 'Story name is required.' }, { status: 400 });
  }

  const currentStory = await prisma.story.findFirst({
    where: { roomId: player.roomId, isCurrent: true },
  });

  if (!currentStory) {
    return NextResponse.json({ error: 'No current story found.' }, { status: 400 });
  }

  await prisma.$transaction([
    prisma.vote.deleteMany({ where: { storyId: currentStory.id } }),
    prisma.story.update({
      where: { id: currentStory.id },
      data: { name: storyName.trim(), revealed: false },
    }),
    prisma.player.updateMany({ where: { roomId: player.roomId }, data: { vote: null } }),
  ]);

  const roomState = await getRoomState(roomCode);
  await pusher.trigger(`room-${roomCode}`, 'room-updated', roomState);

  return NextResponse.json({ ok: true });
}
