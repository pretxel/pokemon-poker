import { NextRequest } from 'next/server';

jest.mock('../lib/prisma', () => ({
  prisma: {
    room: { findUnique: jest.fn(), create: jest.fn(), delete: jest.fn() },
    player: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
    },
    story: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
    vote: { deleteMany: jest.fn(), upsert: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock('../lib/pusher', () => ({ __esModule: true, default: { trigger: jest.fn() } }));

import { prisma as realPrisma } from '../lib/prisma';
import pusher from '../lib/pusher';
import { playerCookieName } from '../lib/player-session';
import { generateCode } from '../lib/room-helpers';
import { POST as createRoom } from '../app/api/create-room/route';
import { POST as joinRoom } from '../app/api/join-room/route';
import { POST as leaveRoom } from '../app/api/leave-room/route';
import { POST as resetRound } from '../app/api/reset-round/route';
import { POST as revealVotes } from '../app/api/reveal-votes/route';
import { POST as saveStory } from '../app/api/save-story/route';
import { POST as setStory } from '../app/api/set-story/route';
import { POST as vote } from '../app/api/vote/route';

type Mocked = Record<string, Record<string, jest.Mock>>;
const prisma = realPrisma as unknown as Mocked & { $transaction: jest.Mock };
const trigger = pusher.trigger as unknown as jest.Mock;

const CODE = 'ABC123';
const HOST = 'host1';
const GUEST = 'guest1';

const room = { id: 'room1', code: CODE, name: 'Sprint', createdAt: new Date(0) };
let players: { id: string; name: string; isAdmin: boolean; vote: string | null; roomId: string }[];

type Handler = (req: NextRequest) => Promise<Response>;

function call(handler: Handler, body: unknown, cookie?: string) {
  return handler(
    new NextRequest('http://localhost/api/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    }),
  );
}

/** Reads the cookie a response sets, as the `name=value` pair a browser would send back. */
function issuedCookie(res: Response): string {
  const header = res.headers.get('set-cookie');
  if (!header) throw new Error('response did not set a cookie');
  return header.split(';')[0];
}

async function hostCookie() {
  return issuedCookie(await call(createRoom, { roomName: 'Sprint', playerName: 'Ana' }));
}

async function guestCookie() {
  return issuedCookie(await call(joinRoom, { roomId: CODE, playerName: 'Ben' }));
}

function writes() {
  return [
    prisma.player.create, prisma.player.update, prisma.player.updateMany, prisma.player.delete,
    prisma.room.create, prisma.room.delete, prisma.story.create, prisma.story.update,
    prisma.vote.deleteMany, prisma.vote.upsert, prisma.$transaction, trigger,
  ].reduce((n, fn) => n + fn.mock.calls.length, 0);
}

beforeEach(() => {
  jest.resetAllMocks();
  process.env.PUSHER_SECRET = 'test-secret';
  players = [
    { id: HOST, name: 'Ana', isAdmin: true, vote: null, roomId: room.id },
    { id: GUEST, name: 'Ben', isAdmin: false, vote: null, roomId: room.id },
  ];
  const story = { id: 's1', name: 'PROJ-1', revealed: false, isCurrent: true, average: null, savedAt: null, votes: [] };

  prisma.player.findUnique.mockImplementation(async ({ where }) => {
    const player = players.find((p) => p.id === where.id);
    return player ? { ...player, room } : null;
  });
  prisma.player.findMany.mockImplementation(async ({ where }) => players.filter((p) => p.id !== where.id.not));
  prisma.player.create.mockResolvedValue({ id: GUEST });
  prisma.story.findFirst.mockResolvedValue(story);
  // generateCode looks a code up without `include`; every other lookup is for the test room.
  prisma.room.findUnique.mockImplementation(async ({ where, include }) =>
    where.code === CODE || include ? { ...room, players, stories: [story] } : null,
  );
  prisma.room.create.mockResolvedValue({ players: [{ id: HOST }] });
});

const adminRoutes: [string, Handler, object][] = [
  ['reveal-votes', revealVotes, {}],
  ['reset-round', resetRound, {}],
  ['set-story', setStory, { storyName: 'PROJ-2' }],
  ['save-story', saveStory, {}],
];
const allRoutes: [string, Handler, object][] = [
  ['vote', vote, { value: '5' }],
  ['leave-room', leaveRoom, {}],
  ...adminRoutes,
];

describe('session cookie', () => {
  test.each([
    ['create-room', createRoom, { roomName: 'Sprint', playerName: 'Ana' }, HOST],
    ['join-room', joinRoom, { roomId: CODE, playerName: 'Ben' }, GUEST],
  ] as [string, Handler, object, string][])('%s sets a locked-down cookie for the player', async (_n, handler, body, id) => {
    const res = await call(handler, body);
    const header = res.headers.get('set-cookie')!;
    expect(res.status).toBe(200);
    expect(header.startsWith(`${playerCookieName(id)}=`)).toBe(true);
    expect(header).toMatch(/HttpOnly/i);
    expect(header).toMatch(/SameSite=strict/i);
    expect(header).toMatch(/Path=\/api/i);
    expect(header).not.toMatch(/Secure/i);
  });

  test('is Secure in production', async () => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: 'production' });
    const res = await call(joinRoom, { roomId: CODE, playerName: 'Ben' });
    env.restore();
    expect(res.headers.get('set-cookie')).toMatch(/Secure/i);
  });

  test('its token never reaches a response body or a broadcast', async () => {
    const created = await call(createRoom, { roomName: 'Sprint', playerName: 'Ana' });
    const joined = await call(joinRoom, { roomId: CODE, playerName: 'Ben' });
    const tokens = [created, joined].map((r) => issuedCookie(r).split('=')[1]);
    expect(tokens[0]).not.toBe(tokens[1]);
    await call(vote, { roomCode: CODE, playerId: GUEST, value: '5' }, issuedCookie(joined));

    expect(trigger).toHaveBeenCalledTimes(2);
    const exposed = (await created.text()) + (await joined.text()) + JSON.stringify(trigger.mock.calls);
    expect(exposed).toContain(HOST);
    for (const token of tokens) expect(exposed).not.toContain(token);
  });

  test.each([
    ['create-room', createRoom, { roomName: 'Sprint', playerName: 'Ana' }],
    ['join-room', joinRoom, { roomId: CODE, playerName: 'Ben' }],
    ['vote', vote, { roomCode: CODE, playerId: GUEST, value: '5' }],
  ] as [string, Handler, object][])('%s fails closed without a signing secret', async (_n, handler, body) => {
    delete process.env.PUSHER_SECRET;
    await expect(call(handler, body)).rejects.toThrow('PUSHER_SECRET');
    expect(writes()).toBe(0);
  });
});

describe.each(allRoutes)('%s ownership', (_name, handler, extra) => {
  const body = { roomCode: CODE, playerId: HOST, ...extra };

  test.each([
    ['no cookie', async () => undefined],
    ['a tampered token', async () => {
      const cookie = await hostCookie();
      return cookie.slice(0, -2) + (cookie.at(-2) === 'A' ? 'B' : 'A') + cookie.at(-1);
    }],
    ['an empty token', async () => `${playerCookieName(HOST)}=`],
    ["another player's cookie", guestCookie],
    ["another player's token under this player's name", async () =>
      `${playerCookieName(HOST)}=${(await guestCookie()).split('=')[1]}`],
  ] as [string, () => Promise<string | undefined>][])('rejects %s', async (_case, makeCookie) => {
    const cookie = await makeCookie();
    const before = writes();
    const res = await call(handler, body, cookie);
    expect(res.status).toBe(403);
    expect(writes()).toBe(before);
  });

  test('rejects non-string identifiers before any lookup', async () => {
    const cookie = await hostCookie();
    prisma.player.findUnique.mockClear();
    for (const bad of [{ playerId: { not: '' } }, { roomCode: { not: '' } }, { playerId: 'a;b=c' }]) {
      const res = await call(handler, { ...body, ...bad }, cookie);
      expect(res.status).toBe(400);
    }
    const lookups = prisma.player.findUnique.mock.calls.map(([args]) => typeof args.where.id);
    expect(lookups.every((t) => t === 'string')).toBe(true);
  });

  test('rejects a valid player acting on another room', async () => {
    const res = await call(handler, { ...body, roomCode: 'ZZZ999' }, await hostCookie());
    expect(res.status).toBe(403);
  });
});

describe('accepted actions', () => {
  test.each(adminRoutes)('%s accepts the host and rejects a verified guest', async (name, handler, extra) => {
    if (name === 'save-story') {
      prisma.story.findFirst.mockResolvedValue({ id: 's1', name: 'PROJ-1', revealed: true, votes: [] });
    }
    const guest = await guestCookie();
    const host = await hostCookie();

    const before = writes();
    const denied = await call(handler, { roomCode: CODE, playerId: GUEST, ...extra }, guest);
    expect(denied.status).toBe(403);
    expect((await denied.json()).error).toMatch(/^Only admins/);
    expect(writes()).toBe(before);

    const allowed = await call(handler, { roomCode: CODE, playerId: HOST, ...extra }, host);
    expect(allowed.status).toBe(200);
    expect(writes()).toBeGreaterThan(before);
  });

  test('vote is recorded for the verified player', async () => {
    const res = await call(vote, { roomCode: CODE, playerId: GUEST, value: '8' }, await guestCookie());
    expect(res.status).toBe(200);
    expect(prisma.vote.upsert.mock.calls[0][0].create).toEqual({ value: '8', playerId: GUEST, storyId: 's1' });
  });

  test('two players in one browser can each act', async () => {
    const jar = `${await hostCookie()}; ${await guestCookie()}`;
    for (const playerId of [HOST, GUEST]) {
      const res = await call(vote, { roomCode: CODE, playerId, value: '3' }, jar);
      expect(res.status).toBe(200);
    }
  });

  test('set-story and vote reject non-string values', async () => {
    const cookie = await hostCookie();
    const base = { roomCode: CODE, playerId: HOST };
    expect((await call(setStory, { ...base, storyName: { set: 'x' } }, cookie)).status).toBe(400);
    expect((await call(vote, { ...base, value: ['5'] }, cookie)).status).toBe(400);
  });
});

describe('leave-room', () => {
  test('removes the player, hands over host and clears the cookie', async () => {
    const res = await call(leaveRoom, { roomCode: CODE, playerId: HOST }, await hostCookie());
    expect(res.status).toBe(200);
    expect(prisma.player.delete).toHaveBeenCalledWith({ where: { id: HOST } });
    expect(prisma.player.update).toHaveBeenCalledWith({ where: { id: GUEST }, data: { isAdmin: true } });
    const header = res.headers.get('set-cookie')!;
    expect(header.startsWith(`${playerCookieName(HOST)}=;`)).toBe(true);
    expect(header).toMatch(/Max-Age=0/i);
    expect(header).toMatch(/Path=\/api/i);
  });

  test('deletes the room when the last player leaves', async () => {
    const cookie = await hostCookie();
    players = players.filter((p) => p.id === HOST);
    const res = await call(leaveRoom, { roomCode: CODE, playerId: HOST }, cookie);
    expect(res.status).toBe(200);
    expect(prisma.room.delete).toHaveBeenCalledWith({ where: { id: room.id } });
  });

  test('succeeds again once the player is gone, with or without the cookie', async () => {
    const cookie = await guestCookie();
    players = players.filter((p) => p.id !== GUEST);
    const before = writes();
    for (const c of [cookie, undefined]) {
      const res = await call(leaveRoom, { roomCode: CODE, playerId: GUEST }, c);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
    expect(writes()).toBe(before);
  });
});

test('generateCode returns six uppercase alphanumerics', async () => {
  expect(await generateCode()).toMatch(/^[A-Z0-9]{6}$/);
});
