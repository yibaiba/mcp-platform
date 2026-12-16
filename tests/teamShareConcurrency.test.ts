import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
  connectionShares,
  connectionTeamShares,
  createDatabase,
  user,
} from '../packages/db/src/index.js';
import { ShareAccess } from '../apps/server/src/modules/shares/shareAccess.js';
import { harness } from './harness.js';
import { fixtureMcp } from './fixtureMcp.js';

const LOCK_WAIT_MS = 5_000;
const POLL_MS = 10;
let h: Awaited<ReturnType<typeof harness>>;
let upstream: Awaited<ReturnType<typeof fixtureMcp>>;
let admin: Awaited<ReturnType<typeof h.signup>>;
beforeAll(async () => {
  h = await harness();
  upstream = await fixtureMcp();
  admin = await h.signup({ role: 'admin' });
});
afterAll(async () => {
  await h?.close();
  await upstream?.close();
});

async function source() {
  const connection = await h.services.connections.create(admin.ownerId, {
    name: 'concurrent team',
    adapter: 'direct',
    transport: 'http',
    mode: 'existing',
    url: upstream.url,
  });
  const tools = await h.services.connections.discover(admin.ownerId, connection.id);
  const team = await h.services.shares.saveTeam(admin.ownerId, connection.id, {
    credentialMode: 'owner',
    toolIds: tools.map((tool) => tool.id),
  });
  return { connection, tools, team };
}

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(POLL_MS);
  }
  throw new Error('Expected database lock interleaving was not reached');
}

test.each(['revoke', 'narrow'] as const)(
  'lazy membership racing %s cannot retain the previous owner grant',
  async (operation) => {
    const { connection, team } = await source();
    const later = await h.signup();
    const url = new URL(process.env.DATABASE_URL!);
    const application = `team-join-${randomUUID()}`;
    url.searchParams.set('application_name', application);
    const joining = createDatabase(url.href);
    const control = await joining.pool.connect();
    const access = new ShareAccess(joining.db);
    let join: Promise<unknown> | undefined;
    let mutation: Promise<unknown> | undefined;
    try {
      await control.query('begin');
      // An uncommitted duplicate pauses lazy insertion after its parent snapshot was read.
      await control.query(
        `insert into connection_shares
        (connection_id, owner_id, recipient_id, team_share_id) values ($1,$2,$3,$4)`,
        [connection.id, admin.ownerId, later.ownerId, team.id],
      );
      join = access.joinTeamShares(later.ownerId);
      await until(
        async () =>
          (
            await joining.pool.query(
              `select 1 from pg_stat_activity where application_name=$1
         and wait_event_type='Lock' and query like '%insert into "connection_shares"%'`,
              [application],
            )
          ).rowCount! > 0,
      );
      let completed = false;
      mutation = (
        operation === 'revoke'
          ? h.services.shares.revokeTeam(admin.ownerId, connection.id)
          : h.services.shares.saveTeam(admin.ownerId, connection.id, {
              credentialMode: 'independent',
              toolIds: [],
              version: team.version,
            })
      ).finally(() => {
        completed = true;
      });
      await until(
        async () =>
          completed ||
          (
            await joining.pool.query(
              `select 1 from pg_stat_activity where wait_event_type='Lock'
             and query like '%"connection_team_shares"%'`,
            )
          ).rowCount! > 0,
      );
      await control.query('rollback');
      await Promise.all([join, mutation]);
      const grants = (await access.grants(later.ownerId)).filter(
        (g) => g.connectionId === connection.id,
      );
      if (operation === 'revoke') expect(grants).toEqual([]);
      else expect(grants).toMatchObject([{ credentialMode: 'independent', toolIds: [] }]);
    } finally {
      await control.query('rollback');
      await Promise.allSettled([join, mutation]);
      control.release();
      await joining.pool.end();
    }
  },
);

test.each([
  { name: 'revoked', parent: { revoked: true } },
  { name: 'independent credentials', parent: { credentialMode: 'independent' as const } },
  { name: 'narrowed tool scope', parent: { toolIds: [] } },
])('legacy copies cannot bypass $name; direct grants still work', async ({ parent }) => {
  const member = await h.signup();
  const direct = await h.signup();
  const { connection, tools, team } = await source();
  const toolId = tools[0]!.id;
  const [recipient] = await h.db.select().from(user).where(eq(user.id, direct.ownerId));
  await h.services.shares.save(admin.ownerId, connection.id, {
    recipientEmail: recipient!.email,
    credentialMode: 'owner',
    toolIds: [toolId],
  });
  const context = await h.services.connections.context(member.ownerId, connection.id);
  const profile = (await h.services.profiles.save(member.ownerId, {
    name: 'legacy team copy',
    toolIds: [toolId],
  }))!;
  // Simulate an old process leaving a stale copy after revocation or a scope change.
  await h.db.update(connectionTeamShares).set(parent).where(eq(connectionTeamShares.id, team.id));
  const before = upstream.count();
  expect(await h.services.shares.permitted(member.ownerId, 'toolIds', [toolId])).toEqual([]);
  expect(await h.services.profiles.catalog(member.ownerId, profile.id)).toEqual([]);
  await expect(h.services.shares.connection(member.ownerId, connection.id)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await expect(h.services.shares.assertContext(context)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await expect(
    h.services.invocations.call({
      ownerId: member.ownerId,
      profileId: profile.id,
      toolId,
      arguments: {},
    }),
  ).rejects.toMatchObject({ code: 'SHARE_ACCESS_ENDED' });
  expect(upstream.count()).toBe(before);
  await expect(
    h.services.invocations.call({
      ownerId: direct.ownerId,
      toolId,
      arguments: {},
    }),
  ).resolves.toMatchObject({ structuredContent: { name: 'echo' } });
  expect(upstream.count()).toBe(before + 1);
});

test('direct fallback racing team revocation uses the committed parent state', async () => {
  const gateMember = await h.signup();
  const direct = await h.signup();
  const { connection, tools } = await source();
  const [recipient] = await h.db.select().from(user).where(eq(user.id, direct.ownerId));
  const grant = await h.services.shares.save(admin.ownerId, connection.id, {
    recipientEmail: recipient!.email,
    credentialMode: 'owner',
    toolIds: [tools[0]!.id],
  });
  const [gateGrant] = await h.db
    .select()
    .from(connectionShares)
    .where(
      and(
        eq(connectionShares.connectionId, connection.id),
        eq(connectionShares.recipientId, gateMember.ownerId),
      ),
    );
  const controlDb = createDatabase(process.env.DATABASE_URL!);
  const control = await controlDb.pool.connect();
  let revoke: Promise<unknown> | undefined;
  let fallback: Promise<unknown> | undefined;
  try {
    await control.query('begin');
    await control.query('select id from connection_shares where id=$1 for update', [gateGrant!.id]);
    revoke = h.services.shares.revokeTeam(admin.ownerId, connection.id);
    await until(
      async () =>
        (
          await controlDb.pool.query(
            `select 1 from pg_stat_activity where wait_event_type='Lock'
       and query like 'update "connection_shares"%'`,
          )
        ).rowCount! > 0,
    );
    let completed = false;
    fallback = h.services.shares.revoke(admin.ownerId, grant.id).finally(() => {
      completed = true;
    });
    await until(
      async () =>
        completed ||
        (
          await controlDb.pool.query(
            `select 1 from pg_stat_activity where wait_event_type='Lock'
       and query like '%from "connection_team_shares"%for share%'`,
          )
        ).rowCount! > 0,
    );
    await control.query('rollback');
    await Promise.all([revoke, fallback]);
    expect(
      (await h.services.shares.grants(direct.ownerId)).filter(
        (g) => g.connectionId === connection.id,
      ),
    ).toEqual([]);
  } finally {
    await control.query('rollback');
    await Promise.allSettled([revoke, fallback]);
    control.release();
    await controlDb.pool.end();
  }
});
