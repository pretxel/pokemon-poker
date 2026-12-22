import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import pusher from '@/lib/pusher';
import { authorizePlayer, readBody } from '@/lib/authorize-player';
import { getRoomState } from '@/lib/room-helpers';

export async function POST(req: NextRequest) {
  const body = await readBody(req);
  const auth = await authorizePlayer(req, body, { adminError: 'Only admins can save the story.' });
  if (!auth.ok) return auth.response;
  const { player, roomCode } = auth;

  const currentStory = await prisma.story.findFirst({
    where: { roomId: player.roomId, isCurrent: true },
    include: { votes: true },
  });

  if (currentStory && !currentStory.revealed) {
    return NextResponse.json({ error: 'Votes must be revealed before saving.' }, { status: 400 });
  }

  if (currentStory?.name) {
    const numericVotes = currentStory.votes
      .map((v) => parseFloat(v.value))
      .filter((n) => !isNaN(n));
    const average =
      numericVotes.length > 0
        ? numericVotes.reduce((a, b) => a + b, 0) / numericVotes.length
        : null;

    await prisma.$transaction([
      prisma.story.update({
        where: { id: currentStory.id },
        data: { isCurrent: false, savedAt: new Date(), average },
      }),
      prisma.story.create({
        data: { name: '', isCurrent: true, roomId: player.roomId },
      }),
      prisma.player.updateMany({ where: { roomId: player.roomId }, data: { vote: null } }),
    ]);
  }

  const roomState = await getRoomState(roomCode);
  await pusher.trigger(`room-${roomCode}`, 'room-updated', roomState);

  return NextResponse.json({ ok: true });
}
