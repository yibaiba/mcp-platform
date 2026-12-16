import { createHash } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { harness } from './harness.js';

let h: Awaited<ReturnType<typeof harness>>;
beforeAll(async () => {
  h = await harness();
});
afterAll(async () => {
  await h?.close();
});

test('DELETE /profiles/:id, /skills/:id, and /artifacts/:id clean up references and block further access', async () => {
  const { cookie, ownerId } = await h.signup();
  const origin = h.config.WEB_ORIGIN;

  // 1. Upload an artifact
  const payload = Buffer.from('hello-delete-test');
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const uploadRes = await h.app.request('/api/v1/artifacts', {
    method: 'POST',
    headers: {
      cookie,
      Origin: origin,
      'x-file-name': encodeURIComponent('demo.txt'),
      'x-content-sha256': sha256,
    },
    body: payload,
  });
  expect(uploadRes.status).toBe(201);
  const artifact = (await uploadRes.json()) as { id: string };

  // 2. Import a skill
  const skillRes = await h.app.request('/api/v1/skills', {
    method: 'POST',
    headers: { cookie, Origin: origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'demo-delete-skill',
      files: {
        'SKILL.md': Buffer.from(
          '---\nname: demo-delete-skill\ndescription: Used for delete test.\n---\n# Demo Skill\n',
        ).toString('base64'),
      },
      dependencies: [],
    }),
  });
  expect(skillRes.status).toBe(201);
  const skill = (await skillRes.json()) as { id: string };

  // 3. Create an Agent profile referencing both the skill and the artifact, plus issue a key
  const profileRes = await h.app.request('/api/v1/profiles', {
    method: 'POST',
    headers: { cookie, Origin: origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Delete Test Agent',
      instructions: 'test',
      toolIds: [],
      contentIds: [],
      skillVersionIds: [skill.id],
      artifactIds: [artifact.id],
    }),
  });
  expect(profileRes.status).toBe(201);
  const profile = (await profileRes.json()) as { id: string };

  const keyRes = await h.app.request(`/api/v1/profiles/${profile.id}/keys`, {
    method: 'POST',
    headers: { cookie, Origin: origin, 'content-type': 'application/json' },
    body: JSON.stringify({ replace: false }),
  });
  expect(keyRes.status).toBe(201);

  // 4. Delete the skill -> unlinked from profile, 404 on subsequent read
  const delSkill = await h.app.request(`/api/v1/skills/${skill.id}`, {
    method: 'DELETE',
    headers: { cookie, Origin: origin },
  });
  expect(delSkill.status).toBe(200);
  expect((await h.app.request(`/api/v1/skills/${skill.id}`, { headers: { cookie } })).status).toBe(
    404,
  );
  const afterSkill = await h.services.profiles.owned(ownerId, profile.id);
  expect(afterSkill.skillVersionIds).toEqual([]);

  // 5. Delete the artifact -> unlinked from profile, 404 on download
  const delArtifact = await h.app.request(`/api/v1/artifacts/${artifact.id}`, {
    method: 'DELETE',
    headers: { cookie, Origin: origin },
  });
  expect(delArtifact.status).toBe(200);
  expect(
    (await h.app.request(`/api/v1/artifacts/${artifact.id}/content`, { headers: { cookie } }))
      .status,
  ).toBe(404);
  const afterArtifact = await h.services.profiles.owned(ownerId, profile.id);
  expect(afterArtifact.artifactIds).toEqual([]);

  // 6. Delete the profile -> keys removed, 404 on GET /profiles/:id
  const delProfile = await h.app.request(`/api/v1/profiles/${profile.id}`, {
    method: 'DELETE',
    headers: { cookie, Origin: origin },
  });
  expect(delProfile.status).toBe(200);
  expect(
    (await h.app.request(`/api/v1/profiles/${profile.id}`, { headers: { cookie } })).status,
  ).toBe(404);
  expect((await h.services.profiles.keys(ownerId)).filter((k) => k.profileId === profile.id)).toEqual(
    [],
  );
});
