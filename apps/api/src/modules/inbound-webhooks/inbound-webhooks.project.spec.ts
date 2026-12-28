import { validateSchema } from '@mcid/form-schema';
import { InboundWebhooksService } from './inbound-webhooks.service';

jest.mock('@mcid/form-schema', () => {
  const actual =
    jest.requireActual<typeof import('@mcid/form-schema')>('@mcid/form-schema');
  return {
    ...actual,
    validateSchema: jest.fn(actual.validateSchema),
  };
});

const validateSchemaMock = validateSchema as jest.MockedFunction<
  typeof validateSchema
>;

const row = { id: 'wh-1', projectId: 'p1' };
const VALID = {
  version: 1,
  fields: [{ key: 'name', type: 'string', required: true }],
};
const projectCaller = (projectId = 'p1') => ({
  kind: 'project' as const,
  projectId,
});
const adminCaller = (actorId: string | null = 'admin-1') => ({
  kind: 'admin' as const,
  actorId,
});

describe('InboundWebhooksService project update and rotation', () => {
  let repository: Record<string, jest.Mock>;
  let audit: { insert: jest.Mock };
  let service: InboundWebhooksService;

  beforeEach(() => {
    repository = {
      findById: jest.fn().mockResolvedValue(row),
      update: jest.fn().mockResolvedValue(row),
      updateSecret: jest.fn().mockResolvedValue(undefined),
    };
    audit = { insert: jest.fn().mockResolvedValue(undefined) };
    service = new InboundWebhooksService(
      repository as never,
      audit as never,
      {} as never,
      {
        get: (name: string, fallback: unknown) =>
          name === 'app.inboundWebhookEncryptionKey'
            ? 'ab'.repeat(32)
            : fallback,
      } as never,
      {} as never,
      { assertLinkable: jest.fn(), link: jest.fn() } as never,
    );
  });

  afterEach(() => validateSchemaMock.mockClear());

  it('stores a valid schema once and audits it with the project id', async () => {
    await service.update('wh-1', { schema: VALID }, projectCaller());

    expect(validateSchemaMock).toHaveBeenCalledTimes(1);
    expect(repository.update).toHaveBeenCalledWith('wh-1', { schema: VALID });
    expect(audit.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'webhook.updated',
        actorId: null,
        details: { fields: ['schema'], projectId: 'p1' },
      }),
    );
  });

  it('answers 422 for an invalid schema on project update and 400 on admin update', async () => {
    await expect(
      service.update('wh-1', { schema: { version: 1 } }, projectCaller()),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.update('wh-1', { schema: { version: 1 } }, adminCaller()),
    ).rejects.toMatchObject({ status: 400 });
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('ignores admin-only fields when called by a project', async () => {
    await service.update(
      'wh-1',
      { name: 'Renamed', isActive: false, requireSignature: false } as never,
      projectCaller(),
    );

    expect(repository.update).toHaveBeenCalledWith('wh-1', { name: 'Renamed' });
  });

  it('audits admin update with the admin actor and no projectId in details', async () => {
    await service.update('wh-1', { isActive: false }, adminCaller('admin-1'));

    expect(repository.update).toHaveBeenCalledWith('wh-1', { isActive: false });
    expect(audit.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'webhook.updated',
        actorId: 'admin-1',
        details: { fields: ['isActive'] },
      }),
    );
  });

  it("answers 404 for another project's webhook", async () => {
    await expect(
      service.update('wh-1', { schema: VALID }, projectCaller('other')),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      service.rotateSecret('wh-1', projectCaller('other')),
    ).rejects.toMatchObject({ status: 404 });
    expect(repository.update).not.toHaveBeenCalled();
    expect(repository.updateSecret).not.toHaveBeenCalled();
  });

  it('rotates, returns the new secret once and audits it', async () => {
    const secret = await service.rotateSecret('wh-1', projectCaller());

    expect(secret).toMatch(/^whsec_/);
    expect(repository.updateSecret).toHaveBeenCalledTimes(1);
    expect(audit.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'secret.rotated',
        actorId: null,
        details: { projectId: 'p1' },
      }),
    );
  });

  it('rotates as admin and audits with the admin actor', async () => {
    const secret = await service.rotateSecret('wh-1', adminCaller('admin-1'));

    expect(secret).toMatch(/^whsec_/);
    expect(audit.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'secret.rotated',
        actorId: 'admin-1',
        details: null,
      }),
    );
  });
});
