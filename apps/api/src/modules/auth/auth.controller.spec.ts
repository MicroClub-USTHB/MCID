import { createHash } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { UnauthorizedException } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { AuthController } from './auth.controller';
import { ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service';
import { AdminAuthService } from './services/admin-auth.service';
import { SsoService } from './services/sso.service';
import { SessionLifecycleService } from './services/session-lifecycle.service';
import { ApiKeyGuard } from '../../common/guards/api-key.guard';
import { AdminAccessGuard } from '../../common/guards/admin-access.guard';
import { SessionGuard } from '../../common/guards/session.guard';

const mockAuthService = {
  authorize: jest.fn(),
  authorizeWithSso: jest.fn(),
  silentLoginRequired: jest.fn(),
  consumeAuthRequest: jest.fn(),
  findAuthRequestById: jest.fn(),
  buildDiscordLoginUrl: jest.fn(),
  handleDiscordCallback: jest.fn(),
  validateSession: jest.fn(),
  logout: jest.fn(),
  logoutAll: jest.fn(),
  adminLogout: jest.fn(),
  cleanupExpired: jest.fn(),
  exchangeCodeForToken: jest.fn(),
};

const mockAdminAuthService = {
  buildAdminDiscordLoginUrl: jest.fn(),
  hasValidAdminState: jest.fn(),
  handleAdminDiscordCallback: jest.fn(),
  findCliRedirect: jest.fn(),
  handleAdminCliCallback: jest.fn(),
  exchangeAdminCliCode: jest.fn(),
  getMe: jest.fn(),
};

const mockSsoService = {
  issueSession: jest.fn(),
  resolveSession: jest.fn(),
  logout: jest.fn(),
  listProjectSessions: jest.fn(),
  getMemberRoleIdsInServer: jest.fn(),
};

const mockSessionLifecycleService = {
  refresh: jest.fn(),
  listActiveSessions: jest.fn(),
  revokeSession: jest.fn(),
};

const hashOf = (state: string) =>
  createHash('sha256').update(state).digest('hex');

// Each login has its own cookie, named after the start of its state's hash.
const loginStateCookieName = (state: string, prefix = '') =>
  `${prefix}mcid_login_state_${hashOf(state).slice(0, 16)}`;

// What the browser that started a login holds for that login's Discord state.
const browserFor = (state: string) => ({
  headers: {},
  cookies: { [loginStateCookieName(state)]: hashOf(state) },
});

const mockRes = () => ({
  redirect: jest.fn(),
  cookie: jest.fn(),
  clearCookie: jest.fn(),
  status: jest.fn().mockReturnThis(),
  json: jest.fn(),
  type: jest.fn().mockReturnThis(),
  send: jest.fn(),
});

describe('AuthController', () => {
  let controller: AuthController;

  beforeEach(async () => {
    mockAdminAuthService.hasValidAdminState.mockResolvedValue(false);

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: mockAuthService },
        { provide: AdminAuthService, useValue: mockAdminAuthService },
        { provide: SsoService, useValue: mockSsoService },
        {
          provide: SessionLifecycleService,
          useValue: mockSessionLifecycleService,
        },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => {
              if (key === 'app.apiPrefix') return 'api';
              if (key === 'app.ssoCookieName') return 'mcid_sso';
              if (key === 'app.ssoCookieDomain') return undefined;
              if (key === 'app.ssoTtlSec') return 60;
              if (key === 'app.oauthStateTtlSec') return 600;
              return 'development';
            },
          },
        },
      ],
    })
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(ApiKeyGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(AdminAccessGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SessionGuard)
      .useValue({ canActivate: () => true })
      .compile();
    controller = module.get(AuthController);
  });

  afterEach(() => jest.clearAllMocks());

  // ── authorize ───────────────────────────────────────────────────────

  describe('authorize', () => {
    it('creates auth request, sets cookie, and redirects to /auth/discord', async () => {
      mockAuthService.authorize.mockResolvedValue({
        ok: true,
        requestId: 'req-uuid-123',
      });
      const res = mockRes();
      const dto = {
        client_id: 'project-uuid',
        redirect_uri: 'http://localhost/callback',
        server_id: '123456789',
        state: 'csrf-token',
      };
      await controller.authorize(dto, res as any);
      expect(res.cookie).toHaveBeenCalledWith(
        'mcid_auth_req',
        'req-uuid-123',
        expect.objectContaining({ httpOnly: true, sameSite: 'lax' }),
      );
      expect(res.redirect).toHaveBeenCalledWith('/api/auth/discord');
    });

    it('redirects error to client when redirect_uri was validated', async () => {
      mockAuthService.authorize.mockResolvedValue({
        ok: false,
        error: 'access_denied',
        description: 'Project does not have access to this server',
        redirectUri: 'http://localhost/callback',
        state: 'csrf-token',
      });
      const res = mockRes();
      const dto = {
        client_id: 'project-uuid',
        redirect_uri: 'http://localhost/callback',
        server_id: '123456789',
        state: 'csrf-token',
      };
      await controller.authorize(dto, res as any);
      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('error=access_denied'),
      );
      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('state=csrf-token'),
      );
    });

    it('returns JSON error when redirect_uri cannot be trusted', async () => {
      mockAuthService.authorize.mockResolvedValue({
        ok: false,
        error: 'invalid_client',
        description: 'Unknown or inactive client_id',
        state: 'csrf-token',
      });
      const res = mockRes();
      const dto = {
        client_id: 'bad-uuid',
        redirect_uri: 'http://evil.com',
        server_id: '123456789',
        state: 'csrf-token',
      };
      await controller.authorize(dto, res as any);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'invalid_client' }),
      );
    });
  });

  // ── ssoAuthorize ─────────────────────────────────────────────────────

  describe('ssoAuthorize', () => {
    const dto = {
      client_id: 'project-uuid',
      redirect_uri: 'http://localhost/callback',
      server_id: '123456789',
      state: 'csrf-token',
    };
    const req = (cookie?: string) =>
      ({ cookies: cookie ? { mcid_sso: cookie } : {} }) as any;

    it('with prompt=none and no SSO cookie redirects login_required and never starts Discord', async () => {
      mockSsoService.resolveSession.mockResolvedValue(null);
      mockAuthService.silentLoginRequired.mockResolvedValue({
        ok: false,
        error: 'login_required',
        description: 'No active MCID session',
        redirectUri: 'http://localhost/callback',
        state: 'csrf-token',
      });
      const res = mockRes();
      await controller.ssoAuthorize(
        { ...dto, prompt: 'none' },
        req(),
        res as any,
      );
      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('error=login_required'),
      );
      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('state=csrf-token'),
      );
      expect(mockAuthService.authorize).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('with prompt=none clears a stale SSO cookie', async () => {
      mockSsoService.resolveSession.mockResolvedValue(null);
      mockAuthService.silentLoginRequired.mockResolvedValue({
        ok: false,
        error: 'login_required',
        description: 'No active MCID session',
        redirectUri: 'http://localhost/callback',
        state: 'csrf-token',
      });
      const res = mockRes();
      await controller.ssoAuthorize(
        { ...dto, prompt: 'none' },
        req('stale'),
        res as any,
      );
      expect(res.clearCookie).toHaveBeenCalledWith(
        'mcid_sso',
        expect.any(Object),
      );
    });

    it('with prompt=none and an untrusted redirect_uri answers JSON 400, not a redirect', async () => {
      mockSsoService.resolveSession.mockResolvedValue(null);
      mockAuthService.silentLoginRequired.mockResolvedValue({
        ok: false,
        error: 'invalid_redirect_uri',
        description: 'Redirect URI not allowed for this project',
        state: 'csrf-token',
      });
      const res = mockRes();
      await controller.ssoAuthorize(
        { ...dto, prompt: 'none' },
        req(),
        res as any,
      );
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.redirect).not.toHaveBeenCalled();
    });

    it('with prompt=none and a valid SSO cookie still redirects with the code', async () => {
      mockSsoService.resolveSession.mockResolvedValue({
        member: { id: 'm1' },
        ssoSession: {},
      });
      mockSsoService.getMemberRoleIdsInServer.mockResolvedValue([]);
      mockAuthService.authorizeWithSso.mockResolvedValue({
        ok: true,
        url: 'http://localhost/callback?code=abc&state=csrf-token',
      });
      const res = mockRes();
      await controller.ssoAuthorize(
        { ...dto, prompt: 'none' },
        req('good'),
        res as any,
      );
      expect(res.redirect).toHaveBeenCalledWith(
        'http://localhost/callback?code=abc&state=csrf-token',
      );
      expect(mockAuthService.silentLoginRequired).not.toHaveBeenCalled();
    });

    it('without prompt, no SSO cookie falls through to the Discord flow as before', async () => {
      mockSsoService.resolveSession.mockResolvedValue(null);
      mockAuthService.authorize.mockResolvedValue({
        ok: true,
        requestId: 'req-1',
      });
      const res = mockRes();
      await controller.ssoAuthorize(dto, req(), res as any);
      expect(res.redirect).toHaveBeenCalledWith('/api/auth/discord');
      expect(mockAuthService.silentLoginRequired).not.toHaveBeenCalled();
    });
  });

  // ── startDiscordAuth ─────────────────────────────────────────────────

  describe('startDiscordAuth', () => {
    it('redirects to Discord OAuth URL with valid auth request from cookie', async () => {
      mockAuthService.consumeAuthRequest.mockResolvedValue({
        clientId: 'p1',
        serverId: 's1',
        redirectUri: 'http://localhost/callback',
        state: 'csrf-abc',
      });
      mockAuthService.buildDiscordLoginUrl.mockResolvedValue({
        url: 'https://discord.com/oauth2/authorize?...',
      });
      const req = { cookies: { mcid_auth_req: 'req-uuid-123' } };
      const res = mockRes();
      await controller.startDiscordAuth(req as any, res as any);
      expect(mockAuthService.consumeAuthRequest).toHaveBeenCalledWith(
        'req-uuid-123',
      );
      expect(res.clearCookie).toHaveBeenCalledWith('mcid_auth_req');
      expect(res.redirect).toHaveBeenCalledWith(
        'https://discord.com/oauth2/authorize?...',
      );
    });

    it('returns HTML error page when cookie is missing', async () => {
      const req = { cookies: {} };
      const res = mockRes();
      await controller.startDiscordAuth(req as any, res as any);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.type).toHaveBeenCalledWith('html');
      expect(res.send).toHaveBeenCalledWith(
        expect.stringContaining('missing_context'),
      );
      expect(res.redirect).not.toHaveBeenCalled();
    });

    it('redirects error to client when auth request is expired or used', async () => {
      mockAuthService.consumeAuthRequest.mockResolvedValue(null);
      mockAuthService.findAuthRequestById.mockResolvedValue({
        redirectUri: 'http://localhost/callback',
        state: 'csrf-abc',
      });
      const req = { cookies: { mcid_auth_req: 'bad-uuid' } };
      const res = mockRes();
      await controller.startDiscordAuth(req as any, res as any);
      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('error=invalid_request'),
      );
      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('state=csrf-abc'),
      );
      expect(res.clearCookie).toHaveBeenCalledWith('mcid_auth_req');
    });

    it('returns HTML error page when auth request is not found at all', async () => {
      mockAuthService.consumeAuthRequest.mockResolvedValue(null);
      mockAuthService.findAuthRequestById.mockResolvedValue(null);
      const req = { cookies: { mcid_auth_req: 'gone-uuid' } };
      const res = mockRes();
      await controller.startDiscordAuth(req as any, res as any);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.type).toHaveBeenCalledWith('html');
      expect(res.send).toHaveBeenCalledWith(
        expect.stringContaining('invalid_request'),
      );
    });

    it('passes client state to buildDiscordLoginUrl', async () => {
      mockAuthService.consumeAuthRequest.mockResolvedValue({
        clientId: 'proj-42',
        serverId: 'srv-99',
        redirectUri: 'https://platform.example.com/callback',
        state: 'platform-csrf-xyz',
      });
      mockAuthService.buildDiscordLoginUrl.mockResolvedValue({
        url: 'https://discord.com/oauth2/authorize?state=xyz',
      });
      const req = { cookies: { mcid_auth_req: 'req-uuid' } };
      const res = mockRes();
      await controller.startDiscordAuth(req as any, res as any);
      expect(mockAuthService.buildDiscordLoginUrl).toHaveBeenCalledWith(
        'proj-42',
        'srv-99',
        'https://platform.example.com/callback',
        'platform-csrf-xyz',
      );
    });
  });

  // ── discordCallback ────────────────────────────────────────────────

  it('discordCallback redirects to platform with callback code on success', async () => {
    mockAuthService.handleDiscordCallback.mockResolvedValue({
      url: 'http://localhost/callback?code=abc123&state=csrf',
    });
    const res = mockRes();
    await controller.discordCallback(
      'code123',
      'state456',
      browserFor('state456') as any,
      res as any,
    );
    expect(res.redirect).toHaveBeenCalledWith(
      'http://localhost/callback?code=abc123&state=csrf',
    );
  });

  it('discordCallback redirects on error', async () => {
    mockAuthService.handleDiscordCallback.mockResolvedValue({
      url: 'http://localhost/callback?error=invalid_state',
    });
    const res = mockRes();
    await controller.discordCallback(
      'code123',
      'bad-state',
      browserFor('bad-state') as any,
      res as any,
    );
    expect(res.redirect).toHaveBeenCalledWith(
      'http://localhost/callback?error=invalid_state',
    );
  });

  it('discordCallback handles admin login states via AdminAuthService', async () => {
    mockAdminAuthService.hasValidAdminState.mockResolvedValue(true);
    mockAdminAuthService.handleAdminDiscordCallback.mockResolvedValue({
      token: 'admin-token',
    });
    const res = mockRes();

    await controller.discordCallback(
      'code123',
      'admin-state',
      browserFor('admin-state') as any,
      res as any,
    );

    expect(
      mockAdminAuthService.handleAdminDiscordCallback,
    ).toHaveBeenCalledWith('code123', 'admin-state', {
      ipAddress: null,
      userAgent: null,
    });
    expect(res.cookie).toHaveBeenCalledWith(
      'admin_session',
      'admin-token',
      expect.objectContaining({ httpOnly: true, sameSite: 'lax' }),
    );
    expect(res.redirect).toHaveBeenCalledWith('development');
  });

  // ── the Discord login is bound to the browser that started it ──────

  describe('login state cookie', () => {
    const expectStateCookie = (
      res: ReturnType<typeof mockRes>,
      state: string,
    ) =>
      expect(res.cookie).toHaveBeenCalledWith(
        loginStateCookieName(state),
        hashOf(state),
        expect.objectContaining({
          httpOnly: true,
          sameSite: 'lax',
          path: '/api/auth',
        }),
      );

    it('startDiscordAuth gives the browser a cookie for the login state', async () => {
      mockAuthService.consumeAuthRequest.mockResolvedValue({
        clientId: 'p1',
        serverId: 's1',
        redirectUri: 'http://localhost/callback',
        state: 'client-state',
      });
      mockAuthService.buildDiscordLoginUrl.mockResolvedValue({
        url: 'https://discord.com/oauth2/authorize?state=discord-state',
      });
      const res = mockRes();

      await controller.startDiscordAuth(
        { cookies: { mcid_auth_req: 'req-1' } } as any,
        res as any,
      );

      expectStateCookie(res, 'discord-state');
    });

    it('adminDiscordLogin gives a redirected browser the cookie', async () => {
      mockAdminAuthService.buildAdminDiscordLoginUrl.mockResolvedValue({
        url: 'https://discord.com/oauth2/authorize?state=admin-state',
      });
      const res = mockRes();

      await controller.adminDiscordLogin(
        {} as any,
        { headers: { accept: 'text/html' } } as any,
        res as any,
      );

      expectStateCookie(res, 'admin-state');
      expect(res.redirect).toHaveBeenCalled();
    });

    it('keeps the cookie as long as the login state lives (app.oauthStateTtlSec)', async () => {
      const config = (controller as unknown as { configService: ConfigService })
        .configService;
      const get = config.get.bind(config);
      jest
        .spyOn(config, 'get')
        .mockImplementation((key: string) =>
          key === 'app.oauthStateTtlSec' ? 900 : get(key),
        );
      mockAdminAuthService.buildAdminDiscordLoginUrl.mockResolvedValue({
        url: 'https://discord.com/oauth2/authorize?state=admin-state',
      });
      const res = mockRes();

      await controller.adminDiscordLogin(
        {} as any,
        { headers: { accept: 'text/html' } } as any,
        res as any,
      );

      expect(res.cookie).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ maxAge: 900 * 1000 }),
      );
    });

    it('discordCallback refuses a project login from another browser', async () => {
      const res = mockRes();

      await controller.discordCallback(
        'code123',
        'state456',
        browserFor('someone-elses-state') as any,
        res as any,
      );

      expect(mockAuthService.handleDiscordCallback).not.toHaveBeenCalled();
      expect(mockSsoService.issueSession).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.redirect).not.toHaveBeenCalled();
    });

    it.each(['adminDiscordCallback', 'discordCallback'] as const)(
      '%s refuses an admin login from a browser without the cookie',
      async (handler) => {
        mockAdminAuthService.hasValidAdminState.mockResolvedValue(true);
        mockAdminAuthService.findCliRedirect.mockResolvedValue(null);
        const config = (
          controller as unknown as { configService: ConfigService }
        ).configService;
        jest
          .spyOn(config, 'get')
          .mockImplementation((key: string) =>
            key === 'discord.adminFrontendUrl'
              ? 'https://admin.example.com/admin'
              : key === 'app.baseUrl'
                ? 'https://api.example.com'
                : 'development',
          );
        const res = mockRes();

        await controller[handler](
          'code123',
          'admin-state',
          { headers: {} } as any,
          res as any,
        );

        expect(
          mockAdminAuthService.handleAdminDiscordCallback,
        ).not.toHaveBeenCalled();
        expect(res.cookie).not.toHaveBeenCalledWith(
          'admin_session',
          expect.anything(),
          expect.anything(),
        );
        expect(res.redirect).toHaveBeenCalledWith(
          expect.stringContaining('error='),
        );
      },
    );

    describe('in production', () => {
      const secureName = (state: string) =>
        loginStateCookieName(state, '__Host-');

      beforeEach(() => {
        const config = (
          controller as unknown as { configService: ConfigService }
        ).configService;
        const get = config.get.bind(config);
        jest
          .spyOn(config, 'get')
          .mockImplementation((key: string) =>
            key === 'app.nodeEnv' ? 'production' : get(key),
          );
      });

      it('sets a __Host- cookie: Secure, Path=/ and no Domain', async () => {
        mockAdminAuthService.buildAdminDiscordLoginUrl.mockResolvedValue({
          url: 'https://discord.com/oauth2/authorize?state=admin-state',
        });
        const res = mockRes();

        await controller.adminDiscordLogin(
          {} as any,
          { headers: { accept: 'text/html' } } as any,
          res as any,
        );

        const call = res.cookie.mock.calls.find(([name]) =>
          String(name).includes('mcid_login_state'),
        );
        expect(call).toEqual([
          secureName('admin-state'),
          hashOf('admin-state'),
          expect.objectContaining({
            httpOnly: true,
            sameSite: 'lax',
            secure: true,
            path: '/',
          }),
        ]);
        expect(call?.[2]).not.toHaveProperty('domain');
      });

      it('ignores a plain mcid_login_state cookie planted by a sibling subdomain', async () => {
        const res = mockRes();

        await controller.discordCallback(
          'code123',
          'state456',
          browserFor('state456') as any,
          res as any,
        );

        expect(mockAuthService.handleDiscordCallback).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(400);
      });

      it('completes the login from the __Host- cookie and clears it', async () => {
        mockAuthService.handleDiscordCallback.mockResolvedValue({
          url: 'http://localhost/callback?code=abc',
        });
        const res = mockRes();

        await controller.discordCallback(
          'code123',
          'state456',
          {
            headers: {},
            cookies: { [secureName('state456')]: hashOf('state456') },
          } as any,
          res as any,
        );

        expect(mockAuthService.handleDiscordCallback).toHaveBeenCalled();
        expect(res.clearCookie).toHaveBeenCalledWith(secureName('state456'), {
          path: '/',
          secure: true,
        });
      });
    });

    it('a matching browser clears the cookie after the login', async () => {
      mockAuthService.handleDiscordCallback.mockResolvedValue({
        url: 'http://localhost/callback?code=abc',
      });
      const res = mockRes();

      await controller.discordCallback(
        'code123',
        'state456',
        browserFor('state456') as any,
        res as any,
      );

      expect(mockAuthService.handleDiscordCallback).toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledWith(
        loginStateCookieName('state456'),
        expect.objectContaining({ path: '/api/auth' }),
      );
    });

    it('adminDiscordCallback completes a browser admin login and clears its cookie', async () => {
      mockAdminAuthService.findCliRedirect.mockResolvedValue(null);
      mockAdminAuthService.handleAdminDiscordCallback.mockResolvedValue({
        token: 'admin-token',
      });
      const res = mockRes();

      await controller.adminDiscordCallback(
        'code123',
        'admin-state',
        browserFor('admin-state') as any,
        res as any,
      );

      expect(
        mockAdminAuthService.handleAdminDiscordCallback,
      ).toHaveBeenCalledWith('code123', 'admin-state', expect.anything());
      expect(res.cookie).toHaveBeenCalledWith(
        'admin_session',
        'admin-token',
        expect.objectContaining({ httpOnly: true }),
      );
      expect(res.clearCookie).toHaveBeenCalledWith(
        loginStateCookieName('admin-state'),
        expect.objectContaining({ path: '/api/auth' }),
      );
    });

    it('refuses a cookie with the right name but the wrong hash', async () => {
      const res = mockRes();

      await controller.discordCallback(
        'code123',
        'state456',
        {
          headers: {},
          cookies: { [loginStateCookieName('state456')]: hashOf('other') },
        } as any,
        res as any,
      );

      expect(mockAuthService.handleDiscordCallback).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('completes two logins started at the same time in one browser', async () => {
      // A project login in one tab and an admin login in another.
      mockAuthService.consumeAuthRequest.mockResolvedValue({
        clientId: 'p1',
        serverId: 's1',
        redirectUri: 'http://localhost/callback',
        state: 'client-state',
      });
      mockAuthService.buildDiscordLoginUrl.mockResolvedValue({
        url: 'https://discord.com/oauth2/authorize?state=project-state',
      });
      mockAdminAuthService.buildAdminDiscordLoginUrl.mockResolvedValue({
        url: 'https://discord.com/oauth2/authorize?state=admin-state',
      });
      const startProject = mockRes();
      const startAdmin = mockRes();
      await controller.startDiscordAuth(
        { cookies: { mcid_auth_req: 'req-1' } } as any,
        startProject as any,
      );
      await controller.adminDiscordLogin(
        {} as any,
        { headers: { accept: 'text/html' } } as any,
        startAdmin as any,
      );

      // The browser's cookie jar after both starts: a later cookie with the
      // same name would replace the earlier one.
      const jar: Record<string, string> = {};
      for (const [name, value] of [
        ...startProject.cookie.mock.calls,
        ...startAdmin.cookie.mock.calls,
      ] as [string, string][]) {
        jar[name] = value;
      }
      const browser = { headers: {}, cookies: jar };

      mockAdminAuthService.hasValidAdminState.mockImplementation(
        (state: string) => Promise.resolve(state === 'admin-state'),
      );
      mockAdminAuthService.findCliRedirect.mockResolvedValue(null);
      mockAdminAuthService.handleAdminDiscordCallback.mockResolvedValue({
        token: 'admin-token',
      });
      mockAuthService.handleDiscordCallback.mockResolvedValue({
        url: 'http://localhost/callback?code=abc',
      });
      const adminRes = mockRes();
      const projectRes = mockRes();

      await controller.adminDiscordCallback(
        'code-a',
        'admin-state',
        browser as any,
        adminRes as any,
      );
      await controller.discordCallback(
        'code-p',
        'project-state',
        browser as any,
        projectRes as any,
      );

      expect(adminRes.cookie).toHaveBeenCalledWith(
        'admin_session',
        'admin-token',
        expect.anything(),
      );
      expect(projectRes.redirect).toHaveBeenCalledWith(
        'http://localhost/callback?code=abc',
      );
      expect(projectRes.status).not.toHaveBeenCalled();
    });
  });

  // ── admin CLI login (mcid-cli) ──────────────────────────────────────

  describe('admin CLI login', () => {
    const CLI_TARGET =
      'http://127.0.0.1:53123/callback?code=one-time&state=cli-state';

    it('adminDiscordLogin passes the CLI query through to the service', async () => {
      mockAdminAuthService.buildAdminDiscordLoginUrl.mockResolvedValue({
        url: 'https://discord.com/oauth2/authorize?state=x',
      });
      const res = mockRes();

      await controller.adminDiscordLogin(
        {
          redirect_uri: 'http://127.0.0.1:53123/callback',
          code_challenge: 'c'.repeat(43),
          code_challenge_method: 'S256',
        },
        { headers: { accept: 'application/json' } } as any,
        res as any,
      );

      expect(
        mockAdminAuthService.buildAdminDiscordLoginUrl,
      ).toHaveBeenCalledWith({
        redirectUri: 'http://127.0.0.1:53123/callback',
        codeChallenge: 'c'.repeat(43),
        codeChallengeMethod: 'S256',
      });
      expect(res.json).toHaveBeenCalledWith({
        url: 'https://discord.com/oauth2/authorize?state=x',
      });
    });

    it.each(['adminDiscordCallback', 'discordCallback'] as const)(
      '%s sends a CLI login back to the loopback URL, without a cookie',
      async (handler) => {
        mockAdminAuthService.hasValidAdminState.mockResolvedValue(true);
        mockAdminAuthService.findCliRedirect.mockResolvedValue(
          'http://127.0.0.1:53123/callback',
        );
        mockAdminAuthService.handleAdminCliCallback.mockResolvedValue(
          CLI_TARGET,
        );
        const res = mockRes();

        await controller[handler](
          'code123',
          'cli-state',
          { headers: {} } as any,
          res as any,
        );

        expect(
          mockAdminAuthService.handleAdminCliCallback,
        ).toHaveBeenCalledWith('code123', 'cli-state', {
          ipAddress: null,
          userAgent: null,
        });
        expect(res.redirect).toHaveBeenCalledWith(CLI_TARGET);
        expect(res.cookie).not.toHaveBeenCalled();
        expect(
          mockAdminAuthService.handleAdminDiscordCallback,
        ).not.toHaveBeenCalled();
      },
    );

    it('adminCliToken exchanges the code with the verifier', async () => {
      const session = { token: 'cli-token', expiresAt: new Date() };
      mockAdminAuthService.exchangeAdminCliCode.mockResolvedValue(session);

      const result = await controller.adminCliToken(
        { code: 'one-time', codeVerifier: 'v'.repeat(43) },
        { headers: {} } as any,
      );

      expect(mockAdminAuthService.exchangeAdminCliCode).toHaveBeenCalledWith(
        'one-time',
        'v'.repeat(43),
        { ipAddress: null, userAgent: null },
      );
      expect(result).toBe(session);
    });
  });

  // ── validateSession ────────────────────────────────────────────────

  it('validateSession delegates to authService', async () => {
    mockAuthService.validateSession.mockResolvedValue({
      member: {},
      roles: [],
    });
    const req = { project: { id: 'proj-1' } };
    const result = await controller.validateSession(
      { token: 'tok' },
      req as any,
    );
    expect(mockAuthService.validateSession).toHaveBeenCalledWith(
      'tok',
      'proj-1',
    );
    expect(result).toMatchObject({ roles: [] });
  });

  // ── exchangeCode ────────────────────────────────────────────────────

  describe('exchangeCode', () => {
    it('throws UnauthorizedException when clientId mismatch', async () => {
      const req = { project: { id: 'p1' } };
      await expect(
        controller.exchangeCode(
          { clientId: 'p2', code: 'c1', redirectUri: 'r1' },
          req as any,
        ),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('exchangeCode delegates to authService on success', async () => {
      const expiresAt = new Date();
      const mockResult = {
        token: 'new-tok',
        refreshToken: 'new-refresh',
        expiresAt,
        member: { id: 'u1' },
        roles: [],
      };
      mockAuthService.exchangeCodeForToken.mockResolvedValue(mockResult);
      const req = { project: { id: 'p1' }, headers: {} };
      const result = await controller.exchangeCode(
        { clientId: 'p1', code: 'c1', redirectUri: 'r1' },
        req as any,
      );
      expect(mockAuthService.exchangeCodeForToken).toHaveBeenCalledWith(
        'p1',
        'c1',
        'r1',
        { ipAddress: null, userAgent: null },
      );
      expect(result).toEqual(mockResult);
    });
  });

  // ── logout ──────────────────────────────────────────────────────────

  it('logout delegates to authService', async () => {
    mockAuthService.logout.mockResolvedValue({ success: true });
    const req = { project: { id: 'proj-1' } };
    const result = await controller.logout({ token: 'tok' }, req as any);
    expect(mockAuthService.logout).toHaveBeenCalledWith('tok', 'proj-1');
    expect(result).toEqual({ success: true });
    expect(mockAuthService.logout).toHaveBeenCalledWith('tok', 'proj-1');
  });

  it('logoutAll delegates to authService', async () => {
    mockAuthService.logoutAll.mockResolvedValue({ success: true });
    const req = { project: { id: 'proj-1' } };
    await controller.logoutAll({ memberId: 'u1' }, req as any);
    expect(mockAuthService.logoutAll).toHaveBeenCalledWith('u1', 'proj-1');
  });

  // ── session lifecycle ───────────────────────────────────────────────

  it('refreshToken delegates to sessionLifecycleService with the bearer token', async () => {
    const rotated = {
      accessToken: 'new-access',
      expiresAt: new Date(),
      refreshToken: 'new-refresh',
    };
    mockSessionLifecycleService.refresh.mockResolvedValue(rotated);
    const req = { sessionToken: 'current-access', memberId: 'u1' };

    const result = await controller.refreshToken(
      { refreshToken: 'current-refresh' },
      req as any,
    );

    expect(mockSessionLifecycleService.refresh).toHaveBeenCalledWith(
      'current-access',
      'current-refresh',
    );
    expect(result).toEqual(rotated);
  });

  it('listSessions delegates to sessionLifecycleService for the current member', async () => {
    const payload = { sessions: [] };
    mockSessionLifecycleService.listActiveSessions.mockResolvedValue(payload);
    const req = { memberId: 'u1', sessionToken: 't' };

    const result = await controller.listSessions(req as any);

    expect(mockSessionLifecycleService.listActiveSessions).toHaveBeenCalledWith(
      'u1',
    );
    expect(result).toEqual(payload);
  });

  it('revokeSession delegates to sessionLifecycleService scoped to the member', async () => {
    mockSessionLifecycleService.revokeSession.mockResolvedValue(undefined);
    const req = { memberId: 'u1', sessionToken: 't' };

    await controller.revokeSession('sess-9', req as any);

    expect(mockSessionLifecycleService.revokeSession).toHaveBeenCalledWith(
      'u1',
      'sess-9',
    );
  });

  it('cleanupExpired delegates to authService', async () => {
    mockAuthService.cleanupExpired.mockResolvedValue({ success: true });
    const result = await controller.cleanupExpired();
    expect(result).toEqual({ success: true });
  });

  // ── adminMe ─────────────────────────────────────────────────────────

  describe('adminMe', () => {
    it('extracts token and delegates to adminAuthService.getMe', async () => {
      const profile = { id: 'u1', username: 'admin', isSystemAdmin: true };
      mockAdminAuthService.getMe.mockResolvedValue(profile);
      const req = { headers: { authorization: 'Bearer test-token' } };
      const result = await controller.adminMe(req as any);
      expect(mockAdminAuthService.getMe).toHaveBeenCalledWith('test-token');
      expect(result).toMatchObject({ id: 'u1', isSystemAdmin: true });
    });
  });

  // ── adminLogout ─────────────────────────────────────────────────────

  describe('adminLogout', () => {
    it('invalidates the session and clears the admin_session cookie', async () => {
      mockAuthService.adminLogout.mockResolvedValue({ success: true });
      const req = { headers: { authorization: 'Bearer admin-tok' } };
      const res = mockRes();

      await controller.adminLogout(req as any, res as any);

      expect(mockAuthService.adminLogout).toHaveBeenCalledWith('admin-tok');
      expect(res.clearCookie).toHaveBeenCalledWith(
        'admin_session',
        expect.objectContaining({ path: '/', httpOnly: true }),
      );
      expect(res.json).toHaveBeenCalledWith({ success: true });
    });
  });
});
