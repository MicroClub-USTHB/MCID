import { Test, TestingModule } from '@nestjs/testing';
import { UnauthorizedException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service';
import { SessionRepository } from './repositories/session.repository';
import { MemberRepository } from './repositories/member.repository';
import { OAuthStateRepository } from './repositories/oauth-state.repository';
import { AuthRequestRepository } from './repositories/auth-request.repository';
import { AdminOAuthStateRepository } from './repositories/admin-oauth-state.repository';
import { CallbackCodeRepository } from './repositories/callback-code.repository';
import { AdminCliCodeRepository } from './repositories/admin-cli-code.repository';
import { DiscordService } from '../discord/discord.service';
import { ProjectsRepository } from '../projects/projects.repository';
import { DRIZZLE } from '../../database/database.module';
import { DiscordIdentityService } from './services/discord-identity.service';
import { SessionIssuanceService } from './services/session-issuance.service';
import { ProjectAccessService } from '../project-access/project-access.service';
import { AuditService } from '../audit/audit.service';

// ── Mocks ─────────────────────────────────────────────────────────────────

const mockSessionRepo = {
  create: jest.fn(),
  findByTokenWithMember: jest.fn(),
  deleteByToken: jest.fn(),
  deleteAllForMember: jest.fn(),
  deleteExpired: jest.fn(),
};

const mockDb = {
  transaction: jest.fn((cb) => cb(mockDb)),
};

const mockMemberRepo = {
  upsert: jest.fn(),
  syncMemberServerData: jest.fn(),
  getMemberRolesInServer: jest.fn(),
  findById: jest.fn(),
};

const mockProjectsRepo = {
  findByApiKey: jest.fn(),
  isRedirectUriAllowed: jest.fn(),
  findAllowedRoleIds: jest.fn(),
  findOne: jest.fn(),
  hasServerAccess: jest.fn(),
};

const mockOAuthStateRepo = {
  create: jest.fn(),
  findValidState: jest.fn(),
  consumeValid: jest.fn(),
  findByState: jest.fn(),
  markAsUsed: jest.fn(),
  deleteExpired: jest.fn(),
};

const mockAuthRequestRepo = {
  create: jest.fn(),
  consumeValid: jest.fn(),
  findById: jest.fn(),
  deleteExpired: jest.fn(),
};

const mockAdminOAuthStateRepo = {
  create: jest.fn(),
  findValidState: jest.fn(),
  markAsUsed: jest.fn(),
  deleteExpired: jest.fn(),
};

const mockAdminCliCodeRepo = { deleteExpired: jest.fn() };

const mockCallbackCodeRepo = {
  create: jest.fn(),
  consumeValid: jest.fn(),
  deleteExpired: jest.fn(),
};

const mockDiscordService = {
  fetchOAuthGuildMember: jest.fn(),
  fetchGuildRolesForMember: jest.fn(),
};

const mockDiscordIdentityService = {
  exchangeCodeForAccessToken: jest.fn(),
  resolveIdentityFromAccessToken: jest.fn(),
};

const mockSessionIssuanceService = {
  issueSession: jest.fn(),
};

const mockProjectAccessService = {
  mayUse: jest.fn(),
  check: jest.fn(),
};

const mockAuditService = {
  logAction: jest.fn(),
};
const mockConfig = {
  get: jest.fn((key: string) => {
    const map: Record<string, string | number> = {
      'discord.clientId': 'client-id',
      'discord.clientSecret': 'client-secret',
      'discord.redirectUri': 'http://localhost/auth/discord/callback',
      'discord.adminRedirectUri':
        'http://localhost/auth/admin/discord/callback',
      'app.baseUrl': 'http://localhost',
      'app.authRequestTtlSec': 600,
      'app.oauthStateTtlSec': 600,
      'app.callbackCodeTtlSec': 120,
      'app.sessionTtlSec': 2592000,
    };
    return map[key];
  }),
};

const fakeProject = (overrides = {}) => ({
  id: 'proj-1',
  name: 'Test',
  isInternal: false,
  redirectUri: 'http://localhost/callback',
  isActive: true,
  ...overrides,
});

// ── Suite ──────────────────────────────────────────────────────────────────

describe('AuthService', () => {
  let service: AuthService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: SessionRepository, useValue: mockSessionRepo },
        { provide: MemberRepository, useValue: mockMemberRepo },
        { provide: OAuthStateRepository, useValue: mockOAuthStateRepo },
        { provide: AuthRequestRepository, useValue: mockAuthRequestRepo },
        {
          provide: AdminOAuthStateRepository,
          useValue: mockAdminOAuthStateRepo,
        },
        { provide: CallbackCodeRepository, useValue: mockCallbackCodeRepo },
        { provide: AdminCliCodeRepository, useValue: mockAdminCliCodeRepo },
        { provide: ProjectsRepository, useValue: mockProjectsRepo },
        { provide: ConfigService, useValue: mockConfig },
        { provide: DiscordService, useValue: mockDiscordService },
        {
          provide: DiscordIdentityService,
          useValue: mockDiscordIdentityService,
        },
        {
          provide: SessionIssuanceService,
          useValue: mockSessionIssuanceService,
        },
        { provide: ProjectAccessService, useValue: mockProjectAccessService },
        { provide: AuditService, useValue: mockAuditService },
        { provide: DRIZZLE, useValue: mockDb },
      ],
    }).compile();
    service = module.get(AuthService);
    // Access allowed by default; tests that need a denial override it.
    mockProjectAccessService.mayUse.mockResolvedValue(true);
    mockProjectAccessService.check.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // ── authorize ──────────────────────────────────────────────────────────

  describe('silentLoginRequired', () => {
    it('rejects an unknown client without a redirect', async () => {
      mockProjectsRepo.findOne.mockResolvedValue(null);
      const result = await service.silentLoginRequired(
        'bad-id',
        'http://localhost/cb',
        's1',
        'state',
      );
      expect(result).toMatchObject({ ok: false, error: 'invalid_client' });
      expect((result as any).redirectUri).toBeUndefined();
    });

    it('rejects an unregistered redirect_uri without a redirect', async () => {
      mockProjectsRepo.findOne.mockResolvedValue(fakeProject());
      mockProjectsRepo.isRedirectUriAllowed.mockResolvedValue(false);
      const result = await service.silentLoginRequired(
        'proj-1',
        'http://evil.com',
        's1',
        'state',
      );
      expect(result).toMatchObject({
        ok: false,
        error: 'invalid_redirect_uri',
      });
      expect((result as any).redirectUri).toBeUndefined();
    });

    it('keeps access_denied when the project has no access to the server', async () => {
      mockProjectsRepo.findOne.mockResolvedValue(fakeProject());
      mockProjectsRepo.isRedirectUriAllowed.mockResolvedValue(true);
      mockProjectsRepo.hasServerAccess.mockResolvedValue(false);
      const result = await service.silentLoginRequired(
        'proj-1',
        'http://localhost/cb',
        's1',
        'state',
      );
      expect(result).toMatchObject({
        ok: false,
        error: 'access_denied',
        redirectUri: 'http://localhost/cb',
      });
    });

    it('answers login_required to the validated redirect_uri and creates no auth request', async () => {
      mockProjectsRepo.findOne.mockResolvedValue(fakeProject());
      mockProjectsRepo.isRedirectUriAllowed.mockResolvedValue(true);
      mockProjectsRepo.hasServerAccess.mockResolvedValue(true);
      const result = await service.silentLoginRequired(
        'proj-1',
        'http://localhost/cb',
        's1',
        'csrf-token',
      );
      expect(result).toMatchObject({
        ok: false,
        error: 'login_required',
        redirectUri: 'http://localhost/cb',
        state: 'csrf-token',
      });
      expect(mockAuthRequestRepo.create).not.toHaveBeenCalled();
    });
  });

  describe('authorize', () => {
    it('returns error when client_id is not found', async () => {
      mockProjectsRepo.findOne.mockResolvedValue(null);
      const result = await service.authorize(
        'bad-id',
        'http://localhost/cb',
        's1',
        'state',
      );
      expect(result).toMatchObject({ ok: false, error: 'invalid_client' });
    });

    it('returns error when project is inactive', async () => {
      mockProjectsRepo.findOne.mockResolvedValue(
        fakeProject({ isActive: false }),
      );
      const result = await service.authorize(
        'proj-1',
        'http://localhost/cb',
        's1',
        'state',
      );
      expect(result).toMatchObject({ ok: false, error: 'invalid_client' });
    });

    it('returns error without redirectUri when redirect_uri is not allowed', async () => {
      mockProjectsRepo.findOne.mockResolvedValue(fakeProject());
      mockProjectsRepo.isRedirectUriAllowed.mockResolvedValue(false);
      const result = await service.authorize(
        'proj-1',
        'http://evil.com',
        's1',
        'state',
      );
      expect(result).toMatchObject({
        ok: false,
        error: 'invalid_redirect_uri',
      });
      expect((result as any).redirectUri).toBeUndefined();
    });

    it('returns error with redirectUri when server access is denied', async () => {
      mockProjectsRepo.findOne.mockResolvedValue(fakeProject());
      mockProjectsRepo.isRedirectUriAllowed.mockResolvedValue(true);
      mockProjectsRepo.hasServerAccess.mockResolvedValue(false);
      const result = await service.authorize(
        'proj-1',
        'http://localhost/cb',
        's1',
        'state',
      );
      expect(result).toMatchObject({
        ok: false,
        error: 'access_denied',
        redirectUri: 'http://localhost/cb',
        state: 'state',
      });
    });

    it('creates auth request and returns ok with requestId on success', async () => {
      mockProjectsRepo.findOne.mockResolvedValue(fakeProject());
      mockProjectsRepo.isRedirectUriAllowed.mockResolvedValue(true);
      mockProjectsRepo.hasServerAccess.mockResolvedValue(true);
      mockAuthRequestRepo.create.mockResolvedValue({
        requestId: 'req-uuid-123',
      });

      const result = await service.authorize(
        'proj-1',
        'http://localhost/cb',
        's1',
        'csrf-token',
      );
      expect(result).toEqual({ ok: true, requestId: 'req-uuid-123' });
    });
  });

  // ── buildDiscordLoginUrl ────────────────────────────────────────────────

  describe('buildDiscordLoginUrl', () => {
    it('stores the OAuth state and returns a Discord URL', async () => {
      mockOAuthStateRepo.create.mockResolvedValue(undefined);

      const result = await service.buildDiscordLoginUrl(
        'proj-1',
        'guild-1',
        'http://localhost/callback',
      );

      expect(result.url).toContain('discord.com');
      expect(mockOAuthStateRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 'proj-1', serverId: 'guild-1' }),
      );
    });
  });

  // ── validateSession ─────────────────────────────────────────────────────

  describe('validateSession', () => {
    it('throws UnauthorizedException when session is not found', async () => {
      mockSessionRepo.findByTokenWithMember.mockResolvedValue(null);
      await expect(
        service.validateSession('bad-token', 'proj-1'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('throws UnauthorizedException and deletes session when expired', async () => {
      const past = new Date(Date.now() - 1_000);
      mockSessionRepo.findByTokenWithMember.mockResolvedValue({
        memberId: 'u1',
        expiresAt: past,
        serverId: null,
        member: {},
      });
      mockSessionRepo.deleteByToken.mockResolvedValue(undefined);

      await expect(
        service.validateSession('exp-token', 'proj-1'),
      ).rejects.toThrow(UnauthorizedException);
      expect(mockSessionRepo.deleteByToken).toHaveBeenCalledWith(
        'exp-token',
        'proj-1',
      );
    });

    it('returns only public member fields, not the raw row', async () => {
      mockSessionRepo.findByTokenWithMember.mockResolvedValue({
        memberId: 'u1',
        expiresAt: new Date(Date.now() + 999_999_999),
        serverId: 'guild-1',
        member: {
          id: 'u1',
          username: 'alice',
          globalName: null,
          displayName: null,
          preferredName: null,
          avatar: null,
          email: 'alice@example.com',
          isClubMember: true,
          isSystemAdmin: true,
          passwordHash: 'secret-hash',
          joinedAt: null,
          syncedAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
      mockMemberRepo.getMemberRolesInServer.mockResolvedValue([]);

      const result = await service.validateSession('valid-token', 'proj-1');
      expect(Object.keys(result.member).sort()).toEqual([
        'avatar',
        'displayName',
        'email',
        'globalName',
        'id',
        'isClubMember',
        'joinedAt',
        'preferredName',
        'username',
      ]);
      expect(result.member).not.toHaveProperty('passwordHash');
      expect(result.member).not.toHaveProperty('isSystemAdmin');
    });

    it('returns member and roles for a valid session', async () => {
      const future = new Date(Date.now() + 999_999_999);
      mockSessionRepo.findByTokenWithMember.mockResolvedValue({
        memberId: 'u1',
        expiresAt: future,
        serverId: 'guild-1',
        member: { id: 'u1', username: 'alice' },
      });
      mockMemberRepo.getMemberRolesInServer.mockResolvedValue([
        { name: 'Member' },
      ]);

      const result = await service.validateSession('valid-token', 'proj-1');
      expect(result.member).toMatchObject({ username: 'alice' });
      expect(result.roles).toHaveLength(1);
      expect(mockProjectAccessService.check).toHaveBeenCalledWith(
        'u1',
        'proj-1',
        'guild-1',
      );
      expect(mockSessionRepo.deleteByToken).not.toHaveBeenCalled();
      expect(mockAuditService.logAction).not.toHaveBeenCalled();
    });

    it('rejects and deletes the session when the member lost access', async () => {
      mockSessionRepo.findByTokenWithMember.mockResolvedValue({
        memberId: 'u1',
        expiresAt: new Date(Date.now() + 999_999_999),
        serverId: 'guild-1',
        member: { id: 'u1', username: 'alice' },
      });
      mockProjectAccessService.check.mockResolvedValue({
        ok: false,
        reason: 'not_in_server',
      });

      await expect(
        service.validateSession('valid-token', 'proj-1'),
      ).rejects.toThrow(new UnauthorizedException('Invalid session'));
      expect(mockProjectAccessService.check).toHaveBeenCalledWith(
        'u1',
        'proj-1',
        'guild-1',
      );
      expect(mockSessionRepo.deleteByToken).toHaveBeenCalledWith(
        'valid-token',
        'proj-1',
      );
      expect(mockMemberRepo.getMemberRolesInServer).not.toHaveBeenCalled();
    });

    it.each([
      ['not_in_server', 'left_server'],
      ['insufficient_roles', 'lost_role'],
      ['server_inactive', 'access_removed'],
      ['no_server_access', 'access_removed'],
    ])(
      'audits a %s rejection as sessions_revoked with reason %s',
      async (denial, reason) => {
        mockSessionRepo.findByTokenWithMember.mockResolvedValue({
          memberId: 'u1',
          expiresAt: new Date(Date.now() + 999_999_999),
          serverId: 'guild-1',
          member: { id: 'u1', username: 'alice' },
        });
        mockProjectAccessService.check.mockResolvedValue({
          ok: false,
          reason: denial,
        });

        await expect(
          service.validateSession('valid-token', 'proj-1'),
        ).rejects.toThrow(UnauthorizedException);
        expect(mockAuditService.logAction).toHaveBeenCalledWith({
          actionType: 'auth',
          action: 'sessions_revoked',
          entityType: 'member',
          entityId: 'u1',
          severity: 'info',
          details: {
            reason,
            trigger: 'validate',
            projectId: 'proj-1',
            serverId: 'guild-1',
            count: 1,
          },
        });
      },
    );

    it('never puts the session token in the audit row', async () => {
      mockSessionRepo.findByTokenWithMember.mockResolvedValue({
        memberId: 'u1',
        expiresAt: new Date(Date.now() + 999_999_999),
        serverId: 'guild-1',
        member: { id: 'u1', username: 'alice' },
      });
      mockProjectAccessService.check.mockResolvedValue({
        ok: false,
        reason: 'not_in_server',
      });

      await expect(
        service.validateSession('secret-session-token', 'proj-1'),
      ).rejects.toThrow(UnauthorizedException);
      const [entry] = mockAuditService.logAction.mock.calls[0];
      expect(JSON.stringify(entry)).not.toContain('secret-session-token');
      expect(Object.keys(entry.details)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/token|hash/i)]),
      );
    });

    it('rejects and deletes a project session without serverId, without calling check', async () => {
      mockSessionRepo.findByTokenWithMember.mockResolvedValue({
        memberId: 'u1',
        expiresAt: new Date(Date.now() + 999_999_999),
        serverId: null,
        member: { id: 'u1', username: 'alice' },
      });

      await expect(
        service.validateSession('valid-token', 'proj-1'),
      ).rejects.toThrow(new UnauthorizedException('Invalid session'));
      expect(mockProjectAccessService.check).not.toHaveBeenCalled();
      expect(mockSessionRepo.deleteByToken).toHaveBeenCalledWith(
        'valid-token',
        'proj-1',
      );
      expect(mockMemberRepo.getMemberRolesInServer).not.toHaveBeenCalled();
      expect(mockAuditService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'sessions_revoked',
          details: expect.objectContaining({
            reason: 'access_removed',
            trigger: 'validate',
            serverId: null,
          }),
        }),
      );
    });

    it('does not check access for an expired session', async () => {
      mockSessionRepo.findByTokenWithMember.mockResolvedValue({
        memberId: 'u1',
        expiresAt: new Date(Date.now() - 1_000),
        serverId: 'guild-1',
        member: { id: 'u1', username: 'alice' },
      });

      await expect(
        service.validateSession('exp-token', 'proj-1'),
      ).rejects.toThrow(new UnauthorizedException('Session expired'));
      expect(mockProjectAccessService.check).not.toHaveBeenCalled();
      expect(mockAuditService.logAction).not.toHaveBeenCalled();
    });

    it('checks access before reading roles', async () => {
      mockSessionRepo.findByTokenWithMember.mockResolvedValue({
        memberId: 'u1',
        expiresAt: new Date(Date.now() + 999_999_999),
        serverId: 'guild-1',
        member: { id: 'u1', username: 'alice' },
      });
      mockMemberRepo.getMemberRolesInServer.mockResolvedValue([]);

      await service.validateSession('valid-token', 'proj-1');

      expect(
        mockProjectAccessService.check.mock.invocationCallOrder[0],
      ).toBeLessThan(
        mockMemberRepo.getMemberRolesInServer.mock.invocationCallOrder[0],
      );
    });
  });

  // ── authorizeWithSso ───────────────────────────────────────────────────

  describe('authorizeWithSso', () => {
    const callAuthorizeWithSso = () =>
      service.authorizeWithSso(
        'm1',
        'proj-1',
        'http://localhost/cb',
        's1',
        'csrf-state',
      );

    beforeEach(() => {
      mockProjectsRepo.findOne.mockResolvedValue(fakeProject());
      mockProjectsRepo.isRedirectUriAllowed.mockResolvedValue(true);
      mockProjectsRepo.hasServerAccess.mockResolvedValue(true);
      mockCallbackCodeRepo.create.mockResolvedValue(undefined);
    });

    it('answers not_in_server when the member is no longer active in the server', async () => {
      mockProjectAccessService.check.mockResolvedValue({
        ok: false,
        reason: 'not_in_server',
      });

      const result = await callAuthorizeWithSso();

      expect(result).toEqual({
        ok: false,
        error: 'not_in_server',
        description: 'You must be a member of the required Discord server',
        redirectUri: 'http://localhost/cb',
        state: 'csrf-state',
      });
      expect(mockCallbackCodeRepo.create).not.toHaveBeenCalled();
    });

    it('answers insufficient_roles when the member lacks an allowed role', async () => {
      mockProjectAccessService.check.mockResolvedValue({
        ok: false,
        reason: 'insufficient_roles',
      });

      const result = await callAuthorizeWithSso();

      expect(result).toMatchObject({
        ok: false,
        error: 'insufficient_roles',
        description:
          'You do not have the required roles to access this platform',
      });
      expect(mockCallbackCodeRepo.create).not.toHaveBeenCalled();
    });

    it('answers access_denied when the server is inactive', async () => {
      mockProjectAccessService.check.mockResolvedValue({
        ok: false,
        reason: 'server_inactive',
      });

      const result = await callAuthorizeWithSso();

      expect(result).toMatchObject({
        ok: false,
        error: 'access_denied',
        description: 'Project does not have access to this server',
      });
      expect(mockCallbackCodeRepo.create).not.toHaveBeenCalled();
    });

    it('answers access_denied when check reports no_server_access', async () => {
      mockProjectAccessService.check.mockResolvedValue({
        ok: false,
        reason: 'no_server_access',
      });

      const result = await callAuthorizeWithSso();

      expect(result).toMatchObject({ ok: false, error: 'access_denied' });
      expect(mockCallbackCodeRepo.create).not.toHaveBeenCalled();
    });

    it('issues a callback code when access is allowed', async () => {
      mockProjectAccessService.check.mockResolvedValue({ ok: true });

      const result = await callAuthorizeWithSso();

      expect(mockProjectAccessService.check).toHaveBeenCalledWith(
        'm1',
        'proj-1',
        's1',
      );
      expect(result.ok).toBe(true);
      const url = new URL((result as { ok: true; url: string }).url);
      expect(url.origin + url.pathname).toBe('http://localhost/cb');
      expect(url.searchParams.get('code')).toMatch(/^[0-9a-f]{64}$/);
      expect(url.searchParams.get('state')).toBe('csrf-state');
      expect(mockCallbackCodeRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          clientId: 'proj-1',
          memberId: 'm1',
          serverId: 's1',
        }),
      );
    });

    it('does not check member access when the client request is invalid', async () => {
      mockProjectsRepo.findOne.mockResolvedValue(null);

      const result = await callAuthorizeWithSso();

      expect(result).toMatchObject({ ok: false, error: 'invalid_client' });
      expect(mockProjectAccessService.check).not.toHaveBeenCalled();
    });
  });

  // ── consumeAuthRequest ────────────────────────────────────────────────

  describe('consumeAuthRequest', () => {
    it('atomically consumes and returns a valid auth request', async () => {
      const req = { requestId: 'r1', clientId: 'p1', serverId: 's1' };
      mockAuthRequestRepo.consumeValid.mockResolvedValue(req);
      const result = await service.consumeAuthRequest('r1');
      expect(result).toEqual(req);
      expect(mockAuthRequestRepo.consumeValid).toHaveBeenCalledWith('r1');
    });

    it('returns null when expired or already used', async () => {
      mockAuthRequestRepo.consumeValid.mockResolvedValue(null);
      const result = await service.consumeAuthRequest('bad-id');
      expect(result).toBeNull();
    });
  });

  // ── handleDiscordCallback ───────────────────────────────────────────────

  describe('handleDiscordCallback', () => {
    it('redirects error to client when state is expired but row exists', async () => {
      mockOAuthStateRepo.consumeValid.mockResolvedValue(null);
      mockOAuthStateRepo.findByState.mockResolvedValue({
        redirectUri: 'http://localhost/callback',
        clientState: 'csrf-xyz',
      });

      const result = await service.handleDiscordCallback(
        'code-123',
        'expired-state',
      );
      expect(result).toMatchObject({
        url: expect.stringContaining('invalid_state'),
      });
      // Should redirect to the client's URI, not the fallback
      expect((result as any).url).toContain('localhost/callback');
      expect((result as any).url).toContain('state=csrf-xyz');
    });

    it('redirects to fallback when state token is completely unknown', async () => {
      mockOAuthStateRepo.consumeValid.mockResolvedValue(null);
      mockOAuthStateRepo.findByState.mockResolvedValue(null);

      const result = await service.handleDiscordCallback(
        'code-123',
        'unknown-state',
      );
      expect(result).toMatchObject({
        url: expect.stringContaining('invalid_state'),
      });
      // Falls back to app.baseUrl/error
      expect((result as any).url).toContain('localhost/error');
    });

    it('returns error redirect when Discord token exchange fails', async () => {
      const stateData = {
        projectId: 'proj-1',
        serverId: 'guild-1',
        redirectUri: 'http://localhost/callback',
        clientState: 'csrf-abc',
      };
      mockOAuthStateRepo.consumeValid.mockResolvedValue(stateData);
      mockDiscordIdentityService.exchangeCodeForAccessToken.mockResolvedValue(
        null,
      );

      const result = await service.handleDiscordCallback(
        'bad-code',
        'valid-state',
      );
      expect(result).toMatchObject({
        url: expect.stringContaining('discord_error'),
      });
      expect((result as any).url).toContain('state=csrf-abc');
    });

    it('returns error redirect when Discord profile fetch fails', async () => {
      const stateData = {
        projectId: 'proj-1',
        serverId: 'guild-1',
        redirectUri: 'http://localhost/callback',
        clientState: 'csrf-abc',
      };
      mockOAuthStateRepo.consumeValid.mockResolvedValue(stateData);

      mockDiscordIdentityService.exchangeCodeForAccessToken.mockResolvedValue(
        'acc-tok',
      );
      mockDiscordIdentityService.resolveIdentityFromAccessToken.mockResolvedValue(
        null,
      );

      const result = await service.handleDiscordCallback('code', 'state');
      expect(result).toMatchObject({
        url: expect.stringContaining('profile_error'),
      });
      expect((result as any).url).toContain('state=csrf-abc');
    });

    it('returns error redirect when user is not in the Discord server', async () => {
      const stateData = {
        projectId: 'proj-1',
        serverId: 'guild-1',
        redirectUri: 'http://localhost/callback',
        clientState: 'csrf-abc',
      };
      mockOAuthStateRepo.consumeValid.mockResolvedValue(stateData);
      mockDiscordIdentityService.exchangeCodeForAccessToken.mockResolvedValue(
        'acc-tok',
      );
      mockDiscordIdentityService.resolveIdentityFromAccessToken.mockResolvedValue(
        {
          accessToken: 'acc-tok',
          profile: { id: 'user-1', username: 'alice' },
          member: { id: 'user-1', username: 'alice' },
        },
      );
      mockDiscordService.fetchOAuthGuildMember.mockResolvedValue({
        ok: false,
        status: 404,
        roleIds: [],
      });

      const result = await service.handleDiscordCallback('code', 'state');
      expect(result).toMatchObject({
        url: expect.stringContaining('not_in_server'),
      });
      expect((result as any).url).toContain('state=csrf-abc');
    });

    it('returns error redirect when user lacks required roles', async () => {
      const stateData = {
        projectId: 'proj-1',
        serverId: 'guild-1',
        redirectUri: 'http://localhost/callback',
        clientState: 'csrf-abc',
      };
      mockOAuthStateRepo.consumeValid.mockResolvedValue(stateData);
      mockMemberRepo.syncMemberServerData.mockResolvedValue(undefined);
      mockProjectsRepo.findAllowedRoleIds.mockResolvedValue(['role-required']);

      mockDiscordIdentityService.exchangeCodeForAccessToken.mockResolvedValue(
        'acc-tok',
      );
      mockDiscordIdentityService.resolveIdentityFromAccessToken.mockResolvedValue(
        {
          accessToken: 'acc-tok',
          profile: {
            id: 'user-1',
            username: 'alice',
            email: null,
          },
          member: {
            id: 'user-1',
            username: 'alice',
          },
        },
      );
      mockDiscordService.fetchOAuthGuildMember.mockResolvedValue({
        ok: true,
        status: 200,
        roleIds: ['role-other'],
      });
      mockDiscordService.fetchGuildRolesForMember.mockResolvedValue([]);

      const result = await service.handleDiscordCallback('code', 'state');
      expect(result).toMatchObject({
        url: expect.stringContaining('insufficient_roles'),
      });
      expect((result as any).url).toContain('state=csrf-abc');
    });

    it('issues callback code and returns redirect URL on success (no role restriction)', async () => {
      const stateData = {
        projectId: 'proj-1',
        serverId: 'guild-1',
        redirectUri: 'http://localhost/callback',
        clientState: 'csrf-abc',
      };
      mockOAuthStateRepo.consumeValid.mockResolvedValue(stateData);
      mockMemberRepo.syncMemberServerData.mockResolvedValue(undefined);
      mockProjectsRepo.findAllowedRoleIds.mockResolvedValue([]);
      mockProjectsRepo.isRedirectUriAllowed.mockResolvedValue(true);
      mockCallbackCodeRepo.create.mockResolvedValue(undefined);

      mockDiscordIdentityService.exchangeCodeForAccessToken.mockResolvedValue(
        'acc-tok',
      );
      mockDiscordIdentityService.resolveIdentityFromAccessToken.mockResolvedValue(
        {
          accessToken: 'acc-tok',
          profile: {
            id: 'user-1',
            username: 'alice',
            global_name: null,
            display_name: null,
            avatar: null,
            email: null,
          },
          member: {
            id: 'user-1',
            username: 'alice',
            globalName: null,
            displayName: null,
            avatar: null,
            email: null,
          },
        },
      );
      mockDiscordService.fetchOAuthGuildMember.mockResolvedValue({
        ok: true,
        status: 200,
        roleIds: [],
      });
      mockDiscordService.fetchGuildRolesForMember.mockResolvedValue([]);

      const result = await service.handleDiscordCallback('code', 'state');
      expect(result).toMatchObject({ url: expect.stringContaining('code=') });
      expect((result as any).url).toContain('state=csrf-abc');
      expect(mockCallbackCodeRepo.create).toHaveBeenCalled();
    });

    it('returns fallback error when redirect_uri is no longer allowed', async () => {
      const stateData = {
        projectId: 'proj-1',
        serverId: 'guild-1',
        redirectUri: 'http://localhost/callback',
        clientState: 'csrf-abc',
      };
      mockOAuthStateRepo.consumeValid.mockResolvedValue(stateData);
      mockMemberRepo.syncMemberServerData.mockResolvedValue(undefined);
      mockProjectsRepo.findAllowedRoleIds.mockResolvedValue([]);
      mockProjectsRepo.isRedirectUriAllowed.mockResolvedValue(false);

      mockDiscordIdentityService.exchangeCodeForAccessToken.mockResolvedValue(
        'acc-tok',
      );
      mockDiscordIdentityService.resolveIdentityFromAccessToken.mockResolvedValue(
        {
          accessToken: 'acc-tok',
          profile: { id: 'user-1', username: 'alice' },
          member: { id: 'user-1', username: 'alice' },
        },
      );
      mockDiscordService.fetchOAuthGuildMember.mockResolvedValue({
        ok: true,
        status: 200,
        roleIds: [],
      });
      mockDiscordService.fetchGuildRolesForMember.mockResolvedValue([]);

      const result = await service.handleDiscordCallback('code', 'state');
      expect(result).toMatchObject({
        url: expect.stringContaining('invalid_redirect_uri'),
      });
      expect((result as any).url).toContain('localhost/error');
    });
  });

  // ── validateSession — no serverId ───────────────────────────────────────

  describe('validateSession (no serverId)', () => {
    it('refuses and deletes a project session that has no serverId (fail closed)', async () => {
      const future = new Date(Date.now() + 999_999_999);
      mockSessionRepo.findByTokenWithMember.mockResolvedValue({
        memberId: 'u1',
        expiresAt: future,
        serverId: null,
        member: { id: 'u1', username: 'alice' },
      });

      await expect(
        service.validateSession('valid-token', 'proj-1'),
      ).rejects.toThrow(new UnauthorizedException('Invalid session'));
      expect(mockSessionRepo.deleteByToken).toHaveBeenCalledWith(
        'valid-token',
        'proj-1',
      );
      expect(mockProjectAccessService.check).not.toHaveBeenCalled();
      expect(mockMemberRepo.getMemberRolesInServer).not.toHaveBeenCalled();
    });
  });

  // ── logout ──────────────────────────────────────────────────────────────

  describe('logout', () => {
    it('deletes the session token', async () => {
      mockSessionRepo.deleteByToken.mockResolvedValue(undefined);
      const result = await service.logout('tok', 'proj-1');
      expect(result).toEqual({ success: true });
      expect(mockSessionRepo.deleteByToken).toHaveBeenCalledWith(
        'tok',
        'proj-1',
      );
    });
  });

  // ── logoutAll ───────────────────────────────────────────────────────────

  describe('logoutAll', () => {
    it('deletes all sessions for the member', async () => {
      mockSessionRepo.deleteAllForMember.mockResolvedValue(undefined);
      const result = await service.logoutAll('u1', 'proj-1');
      expect(result).toEqual({ success: true });
      expect(mockSessionRepo.deleteAllForMember).toHaveBeenCalledWith(
        'proj-1',
        'u1',
      );
    });
  });

  // ── adminLogout ─────────────────────────────────────────────────────────

  describe('adminLogout', () => {
    it('deletes the session token without scoping to a project', async () => {
      mockSessionRepo.deleteByToken.mockResolvedValue(undefined);
      const result = await service.adminLogout('admin-tok');
      expect(result).toEqual({ success: true });
      expect(mockSessionRepo.deleteByToken).toHaveBeenCalledWith('admin-tok');
    });
  });

  // ── cleanupExpired ───────────────────────────────────────────────────────

  describe('cleanupExpired', () => {
    it('calls deleteExpired on session, oauth state, auth request, and admin oauth state repos', async () => {
      mockSessionRepo.deleteExpired.mockResolvedValue(undefined);
      mockOAuthStateRepo.deleteExpired.mockResolvedValue(undefined);
      mockAuthRequestRepo.deleteExpired.mockResolvedValue(undefined);
      mockAdminOAuthStateRepo.deleteExpired.mockResolvedValue(undefined);
      mockCallbackCodeRepo.deleteExpired.mockResolvedValue(undefined);

      const result = await service.cleanupExpired();
      expect(result).toEqual({ success: true });
      expect(mockSessionRepo.deleteExpired).toHaveBeenCalled();
      expect(mockOAuthStateRepo.deleteExpired).toHaveBeenCalled();
      expect(mockAuthRequestRepo.deleteExpired).toHaveBeenCalled();
      expect(mockAdminOAuthStateRepo.deleteExpired).toHaveBeenCalled();
      expect(mockCallbackCodeRepo.deleteExpired).toHaveBeenCalled();
      expect(mockAdminCliCodeRepo.deleteExpired).toHaveBeenCalled();
    });
  });

  // ─── exchangeCodeForToken ──────────────────────────────────────────────

  describe('exchangeCodeForToken', () => {
    it('throws BadRequestException when code is invalid or expired', async () => {
      mockCallbackCodeRepo.consumeValid.mockResolvedValue(null);
      await expect(
        service.exchangeCodeForToken('p1', 'bad-code', 'http://redir'),
      ).rejects.toThrow(BadRequestException);
    });

    it('creates a session and returns token + user profile on success', async () => {
      const callbackData = {
        clientId: 'p1',
        memberId: 'u1',
        serverId: 's1',
      };
      const memberData = {
        id: 'u1',
        username: 'alice',
        passwordHash: 'secret-hash',
        isSystemAdmin: true,
      };
      const rolesData = [{ roleId: 'r1', roleName: 'Admin' }];

      mockCallbackCodeRepo.consumeValid.mockResolvedValue(callbackData);
      mockSessionIssuanceService.issueSession.mockResolvedValue({
        token: 'new-issued-token',
        refreshToken: 'new-refresh-token',
        expiresAt: new Date(),
        session: { id: 'sess-1' },
      });
      mockMemberRepo.findById.mockResolvedValue(memberData);
      mockMemberRepo.getMemberRolesInServer.mockResolvedValue(rolesData);

      const result = await service.exchangeCodeForToken(
        'p1',
        'good-code',
        'http://redir',
        { userAgent: 'jest-agent', ipAddress: '1.2.3.4' },
      );

      expect(result.token).toBeDefined();
      expect(result.refreshToken).toBe('new-refresh-token');
      expect(result.member).toMatchObject({ id: 'u1', username: 'alice' });
      expect(result.member).not.toHaveProperty('passwordHash');
      expect(result.roles).toEqual(rolesData);

      expect(mockCallbackCodeRepo.consumeValid).toHaveBeenCalledWith(
        expect.any(String),
        'p1',
        'http://redir',
        expect.anything(),
      );

      expect(mockSessionIssuanceService.issueSession).toHaveBeenCalledWith(
        {
          memberId: 'u1',
          ttlSeconds: 2592000,
          projectId: 'p1',
          serverId: 's1',
          clientUserAgent: 'jest-agent',
          clientIpAddress: '1.2.3.4',
        },
        expect.anything(),
      );
    });

    it('checks access inside the transaction, passing tx to mayUse', async () => {
      mockCallbackCodeRepo.consumeValid.mockResolvedValue({
        clientId: 'p1',
        memberId: 'u1',
        serverId: 's1',
      });
      mockSessionIssuanceService.issueSession.mockResolvedValue({
        token: 'new-issued-token',
        refreshToken: 'new-refresh-token',
        expiresAt: new Date(),
        session: { id: 'sess-1' },
      });
      mockMemberRepo.findById.mockResolvedValue({
        id: 'u1',
        username: 'alice',
      });
      mockMemberRepo.getMemberRolesInServer.mockResolvedValue([]);

      await service.exchangeCodeForToken('p1', 'good-code', 'http://redir');

      // mockDb.transaction runs the callback with mockDb as tx.
      expect(mockProjectAccessService.mayUse).toHaveBeenCalledWith(
        'u1',
        'p1',
        's1',
        mockDb,
      );
      expect(
        mockProjectAccessService.mayUse.mock.invocationCallOrder[0],
      ).toBeLessThan(
        mockSessionIssuanceService.issueSession.mock.invocationCallOrder[0],
      );
    });

    it('throws the invalid-code error and issues no session when the member lost access', async () => {
      mockCallbackCodeRepo.consumeValid.mockResolvedValue({
        clientId: 'p1',
        memberId: 'u1',
        serverId: 's1',
      });
      mockProjectAccessService.mayUse.mockResolvedValue(false);

      await expect(
        service.exchangeCodeForToken('p1', 'good-code', 'http://redir'),
      ).rejects.toThrow(
        new BadRequestException(
          'Invalid, used, or expired callback code for this client/redirect_uri',
        ),
      );
      expect(mockSessionIssuanceService.issueSession).not.toHaveBeenCalled();
      expect(mockMemberRepo.findById).not.toHaveBeenCalled();
    });

    it('throws and issues no session when the callback code has no serverId', async () => {
      mockCallbackCodeRepo.consumeValid.mockResolvedValue({
        clientId: 'p1',
        memberId: 'u1',
        serverId: null,
      });

      await expect(
        service.exchangeCodeForToken('p1', 'good-code', 'http://redir'),
      ).rejects.toThrow(BadRequestException);
      expect(mockProjectAccessService.mayUse).not.toHaveBeenCalled();
      expect(mockSessionIssuanceService.issueSession).not.toHaveBeenCalled();
    });
  });
});
