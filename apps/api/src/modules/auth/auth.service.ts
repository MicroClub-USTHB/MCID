import {
  Injectable,
  Logger,
  UnauthorizedException,
  BadRequestException,
  Inject,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SessionRepository } from './repositories/session.repository';
import { MemberRepository } from './repositories/member.repository';
import { OAuthStateRepository } from './repositories/oauth-state.repository';
import { AuthRequestRepository } from './repositories/auth-request.repository';
import { AdminOAuthStateRepository } from './repositories/admin-oauth-state.repository';
import { CallbackCodeRepository } from './repositories/callback-code.repository';
import { AdminCliCodeRepository } from './repositories/admin-cli-code.repository';
import { DiscordService } from '../discord/discord.service';
import { ProjectsRepository } from '../projects/projects.repository';
import { randomBytes, createHash } from 'crypto';
import { DRIZZLE } from '../../database/database.module';
import type { DrizzleDB } from '../../database/database.module';
import { buildDiscordOAuthUrl, buildErrorRedirect } from './utils';
import { DiscordIdentityService } from './services/discord-identity.service';
import { SessionIssuanceService } from './services/session-issuance.service';
import type { ClientInfo } from '../../common/utils/client-info.util';
import { toAuthMemberResponse } from './dto/response.dto';
import { ProjectAccessService } from '../project-access/project-access.service';
import { toRevocationReason } from '../project-access/revocation-reason';
import { AuditService } from '../audit/audit.service';

/** A failed authorize check; `redirectUri` is set only once it has been validated. */
export type AuthorizeFailure = {
  ok: false;
  error: string;
  description: string;
  redirectUri?: string;
  state: string;
};

/** Description sent with each SSO authorize denial, keyed by error code. */
const SSO_DENIAL_DESCRIPTIONS = {
  not_in_server: 'You must be a member of the required Discord server',
  insufficient_roles:
    'You do not have the required roles to access this platform',
  access_denied: 'Project does not have access to this server',
} as const;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly discordClientId: string;
  private readonly discordRedirectUri: string;
  private readonly authRequestTtlSec: number;
  private readonly oauthStateTtlSec: number;
  private readonly callbackCodeTtlSec: number;
  private readonly sessionTtlSec: number;
  constructor(
    private readonly sessionRepository: SessionRepository,
    private readonly memberRepository: MemberRepository,
    private readonly oauthStateRepository: OAuthStateRepository,
    private readonly authRequestRepository: AuthRequestRepository,
    private readonly adminOAuthStateRepository: AdminOAuthStateRepository,
    private readonly callbackCodeRepository: CallbackCodeRepository,
    private readonly adminCliCodeRepository: AdminCliCodeRepository,
    private readonly projectsRepository: ProjectsRepository,
    private readonly configService: ConfigService,
    private readonly discordService: DiscordService,
    private readonly discordIdentityService: DiscordIdentityService,
    private readonly sessionIssuanceService: SessionIssuanceService,
    private readonly projectAccess: ProjectAccessService,
    private readonly auditService: AuditService,
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
  ) {
    this.discordClientId = this.configService.get<string>('discord.clientId')!;
    this.discordRedirectUri = this.configService.get<string>(
      'discord.redirectUri',
    )!;
    this.authRequestTtlSec = this.configService.get<number>(
      'app.authRequestTtlSec',
    )!;
    this.oauthStateTtlSec = this.configService.get<number>(
      'app.oauthStateTtlSec',
    )!;
    this.callbackCodeTtlSec = this.configService.get<number>(
      'app.callbackCodeTtlSec',
    )!;
    this.sessionTtlSec = this.configService.get<number>('app.sessionTtlSec')!;
  }

  // ─── Authorization request ─────────────────────────────

  /**
   * The checks every authorize entry point shares: the project exists and is
   * active, the redirect_uri is registered, and the project can reach the
   * server. Errors only carry a `redirectUri` once it has been validated, so
   * the caller never redirects to an address it cannot trust.
   */
  private async validateClientRequest(
    clientId: string,
    redirectUri: string,
    serverId: string,
    state: string,
  ): Promise<{ ok: true; projectId: string } | AuthorizeFailure> {
    const project = await this.projectsRepository.findOne(clientId);
    if (!project || !project.isActive) {
      return {
        ok: false,
        error: 'invalid_client',
        description: 'Unknown or inactive client_id',
        state,
      };
    }

    const isAllowed = await this.projectsRepository.isRedirectUriAllowed(
      project.id,
      redirectUri,
    );
    if (!isAllowed) {
      return {
        ok: false,
        error: 'invalid_redirect_uri',
        description: 'Redirect URI not allowed for this project',
        state,
      };
    }

    const hasAccess = await this.projectsRepository.hasServerAccess(
      project.id,
      serverId,
    );
    if (!hasAccess) {
      return {
        ok: false,
        error: 'access_denied',
        description: 'Project does not have access to this server',
        redirectUri,
        state,
      };
    }

    return { ok: true, projectId: project.id };
  }

  /**
   * `prompt=none` without an SSO session: validate the request like any other
   * authorize call, then answer `login_required` to the registered
   * redirect_uri. Never creates an auth request and never reaches Discord.
   */
  async silentLoginRequired(
    clientId: string,
    redirectUri: string,
    serverId: string,
    state: string,
  ): Promise<AuthorizeFailure> {
    const checked = await this.validateClientRequest(
      clientId,
      redirectUri,
      serverId,
      state,
    );
    if (!checked.ok) return checked;
    return {
      ok: false,
      error: 'login_required',
      description: 'No active MCID session',
      redirectUri,
      state,
    };
  }

  /**
   * Handle GET /auth/authorize — validates the client's params, creates
   * a short-lived auth request in the DB, and returns the request ID
   * (to be stored in a cookie by the controller).
   */
  async authorize(
    clientId: string,
    redirectUri: string,
    serverId: string,
    state: string,
  ): Promise<{ ok: true; requestId: string } | AuthorizeFailure> {
    const checked = await this.validateClientRequest(
      clientId,
      redirectUri,
      serverId,
      state,
    );
    if (!checked.ok) return checked;

    const expiresAt = new Date();
    expiresAt.setSeconds(expiresAt.getSeconds() + this.authRequestTtlSec);

    const authRequest = await this.authRequestRepository.create({
      clientId: checked.projectId,
      redirectUri,
      serverId,
      state,
      expiresAt,
    });

    return { ok: true, requestId: authRequest.requestId };
  }

  /**
   * Atomically find and consume an auth request.
   * Returns null if expired, already used, or not found.
   */
  async consumeAuthRequest(requestId: string) {
    return this.authRequestRepository.consumeValid(requestId);
  }

  /**
   * Look up any auth request by ID regardless of used/expired status.
   * Used to recover redirect_uri and state for error redirects.
   */
  async findAuthRequestById(requestId: string) {
    return this.authRequestRepository.findById(requestId);
  }

  // ─── Build Discord OAuth URL ──────────────────────────

  /**
   * Build the Discord OAuth URL with project context encoded in state.
   * Called when the user clicks "Login with Discord" on the MCID page.
   * State is stored in DB for one-time use with 10-minute expiration.
   */
  async buildDiscordLoginUrl(
    projectId: string,
    serverId: string,
    redirectUri: string,
    clientState?: string,
  ) {
    // Generate secure random state token
    const state = randomBytes(32).toString('hex');

    const expiresAt = new Date();
    expiresAt.setSeconds(expiresAt.getSeconds() + this.oauthStateTtlSec);

    await this.oauthStateRepository.create({
      state,
      projectId,
      serverId,
      redirectUri,
      clientState,
      expiresAt,
    });

    return {
      url: buildDiscordOAuthUrl(
        this.discordClientId,
        this.discordRedirectUri,
        state,
      ),
    };
  }

  // ─── Discord callback → session → redirect ─────────────

  /**
   * Handle the callback from Discord after user authorization.
   *
   * Validates the OAuth state, exchanges the code for an access token,
   * fetches the user profile, upserts the member, verifies guild membership,
   * checks role access, issues a short-lived callback code (120s), and
   * redirects to the platform with ?code=...&state=... for secure exchange.
   */
  async handleDiscordCallback(discordCode: string, stateToken: string) {
    const stateResult = await this.validateAndConsumeState(stateToken);
    if (!stateResult.ok) return stateResult.redirect;
    const { projectId, serverId, redirectUri, clientState } = stateResult.data;

    const tokenResult = await this.exchangeDiscordCodeForToken(
      discordCode,
      redirectUri,
      clientState,
    );
    if (!tokenResult.ok) return tokenResult.redirect;
    const accessToken = tokenResult.data;

    const identityResult = await this.resolveDiscordIdentity(
      accessToken,
      redirectUri,
      clientState,
    );
    if (!identityResult.ok) return identityResult.redirect;
    const { profile, member } = identityResult.data;

    const guildResult = await this.verifyGuildAndSyncRoles(
      serverId,
      accessToken,
      profile.id,
      member.id,
      redirectUri,
      clientState,
    );
    if (!guildResult.ok) return guildResult.redirect;
    const userDiscordRoleIds = guildResult.data;

    const accessResult = await this.checkProjectRoleAccess(
      projectId,
      userDiscordRoleIds,
      redirectUri,
      clientState,
    );
    if (!accessResult.ok) return accessResult.redirect;

    const redirect = await this.issueCallbackCode(
      projectId,
      redirectUri,
      member.id,
      serverId,
      clientState,
    );
    // The controller uses memberId to issue an SSO cookie alongside the
    // callback-code redirect, so the next project login can skip Discord.
    return { ...redirect, memberId: member.id };
  }

  /**
   * SSO-aware authorize: the caller already has a valid global SSO session
   * (SSO cookie: `mcid_sso` in development, `__Host-mcid_sso` in production),
   * so we skip the Discord OAuth bounce and
   * jump straight to the project-access checks + callback-code issuance.
   *
   * Reuses the same validations as `authorize()` for the project/redirect/
   * server tuple, plus the single project access rule
   * (`ProjectAccessService.check`): server active, member active in it,
   * project-server access, allowed roles.
   */
  async authorizeWithSso(
    memberId: string,
    clientId: string,
    redirectUri: string,
    serverId: string,
    clientState: string,
  ): Promise<{ ok: true; url: string } | AuthorizeFailure> {
    const checked = await this.validateClientRequest(
      clientId,
      redirectUri,
      serverId,
      clientState,
    );
    if (!checked.ok) return checked;

    const access = await this.projectAccess.check(
      memberId,
      checked.projectId,
      serverId,
    );
    if (!access.ok) {
      const error =
        access.reason === 'not_in_server'
          ? 'not_in_server'
          : access.reason === 'insufficient_roles'
            ? 'insufficient_roles'
            : 'access_denied'; // server_inactive, no_server_access
      return {
        ok: false,
        error,
        description: SSO_DENIAL_DESCRIPTIONS[error],
        redirectUri,
        state: clientState,
      };
    }

    const { url } = await this.issueCallbackCode(
      checked.projectId,
      redirectUri,
      memberId,
      serverId,
      clientState,
    );
    return { ok: true, url };
  }

  // ─── Validate & consume state token ─────────────────────

  private async validateAndConsumeState(stateToken: string) {
    const stateData = await this.oauthStateRepository.consumeValid(stateToken);

    if (!stateData) {
      // Try to recover the original row so we can redirect the error
      // back to the client instead of dumping the user on a dead-end page.
      const original = await this.oauthStateRepository.findByState(stateToken);

      if (original) {
        return {
          ok: false as const,
          redirect: buildErrorRedirect(
            original.redirectUri,
            'invalid_state',
            'Authentication request has expired or was already used',
            original.clientState,
          ),
        };
      }

      // Completely unknown state token — nowhere to redirect
      const fallbackUri =
        this.configService.get<string>('app.baseUrl') + '/error';
      return {
        ok: false as const,
        redirect: buildErrorRedirect(
          fallbackUri,
          'invalid_state',
          'Invalid or expired authentication request',
        ),
      };
    }

    return { ok: true as const, data: stateData };
  }

  // ─── Exchange Discord code for access token ─────────────

  private async exchangeDiscordCodeForToken(
    code: string,
    redirectUri: string,
    clientState?: string | null,
  ) {
    const accessToken =
      await this.discordIdentityService.exchangeCodeForAccessToken(
        code,
        this.discordRedirectUri,
      );

    if (!accessToken) {
      return {
        ok: false as const,
        redirect: buildErrorRedirect(
          redirectUri,
          'discord_error',
          'Failed to authenticate with Discord',
          clientState,
        ),
      };
    }

    return { ok: true as const, data: accessToken };
  }

  private async resolveDiscordIdentity(
    accessToken: string,
    redirectUri: string,
    clientState?: string | null,
  ) {
    const identity =
      await this.discordIdentityService.resolveIdentityFromAccessToken(
        accessToken,
      );

    if (!identity) {
      return {
        ok: false as const,
        redirect: buildErrorRedirect(
          redirectUri,
          'profile_error',
          'Failed to fetch Discord profile',
          clientState,
        ),
      };
    }

    return { ok: true as const, data: identity };
  }

  // ─── Verify guild membership & sync roles ────────────────

  private async verifyGuildAndSyncRoles(
    serverId: string,
    accessToken: string,
    discordUserId: string,
    memberId: string,
    redirectUri: string,
    clientState?: string | null,
  ) {
    const guildMember = await this.discordService.fetchOAuthGuildMember(
      serverId,
      accessToken,
    );

    if (!guildMember.ok) {
      this.logger.error(
        `Guild member check failed for user=${discordUserId} server=${serverId} status=${guildMember.status}`,
      );
      const reason =
        guildMember.status === 403
          ? `Missing guild access (scope or bot not in server). Discord status: 403`
          : `You must be a member of the required Discord server (ID: ${serverId})`;
      return {
        ok: false as const,
        redirect: buildErrorRedirect(
          redirectUri,
          'not_in_server',
          reason,
          clientState,
        ),
      };
    }

    const discordRolesForSync =
      await this.discordService.fetchGuildRolesForMember(
        serverId,
        guildMember.roleIds,
      );

    await this.memberRepository.syncMemberServerData(
      memberId,
      serverId,
      discordRolesForSync,
    );

    return { ok: true as const, data: guildMember.roleIds };
  }

  // ─── Check project role access ──────────────────────────

  private async checkProjectRoleAccess(
    projectId: string,
    userDiscordRoleIds: string[],
    redirectUri: string,
    clientState?: string | null,
  ) {
    const allowedRoleIds =
      await this.projectsRepository.findAllowedRoleIds(projectId);

    if (allowedRoleIds.length > 0) {
      const hasRole = userDiscordRoleIds.some((r) =>
        allowedRoleIds.includes(r),
      );
      if (!hasRole) {
        return {
          ok: false as const,
          redirect: buildErrorRedirect(
            redirectUri,
            'insufficient_roles',
            'You do not have the required roles to access this platform',
            clientState,
          ),
        };
      }
    }

    return { ok: true as const };
  }

  // ─── Issue callback code ────────────────────────────────

  /**
   * Generate a one-time callback code, store only its SHA-256 hash,
   * and redirect the browser to the platform with the plaintext code.
   */
  private async issueCallbackCode(
    projectId: string,
    redirectUri: string,
    memberId: string,
    serverId: string,
    clientState?: string | null,
  ): Promise<{ url: string }> {
    // Defense-in-depth: re-validate redirect_uri at the point of redirect
    const isAllowed = await this.projectsRepository.isRedirectUriAllowed(
      projectId,
      redirectUri,
    );
    if (!isAllowed) {
      const fallbackUri =
        this.configService.get<string>('app.baseUrl') + '/error';
      return buildErrorRedirect(
        fallbackUri,
        'invalid_redirect_uri',
        'Redirect URI is no longer allowed for this project',
      );
    }

    const rawCode = randomBytes(32).toString('hex');
    const codeHash = createHash('sha256').update(rawCode).digest('hex');

    const expiresAt = new Date();
    expiresAt.setSeconds(expiresAt.getSeconds() + this.callbackCodeTtlSec);

    await this.callbackCodeRepository.create({
      codeHash,
      clientId: projectId,
      redirectUri,
      memberId,
      serverId,
      expiresAt,
    });

    const url = new URL(redirectUri);
    url.searchParams.set('code', rawCode);
    if (clientState) url.searchParams.set('state', clientState);

    return { url: url.toString() };
  }

  // ─── Exchange callback code for session token ──────────

  /**
   * Exchange a one-time callback code for a long-lived session token.
   * Secure backend-to-backend exchange using X-API-Key (provided by guard).
   *
   * Transactional exchange: consumes the callback code and issues the session
   * token atomically to prevent replay attacks and ensure consistency.
   */
  async exchangeCodeForToken(
    clientId: string,
    code: string,
    redirectUri: string,
    clientInfo?: ClientInfo,
  ) {
    const codeHash = createHash('sha256').update(code).digest('hex');

    return await this.db.transaction(async (tx) => {
      const callbackCode = await this.callbackCodeRepository.consumeValid(
        codeHash,
        clientId,
        redirectUri,
        tx,
      );

      if (!callbackCode) {
        throw new BadRequestException(
          'Invalid, used, or expired callback code for this client/redirect_uri',
        );
      }

      // The member may have left the server or lost the role since the code
      // was issued. Same message as an invalid code: reveal nothing. The throw
      // rolls back consumeValid, but the code stays useless and expires soon.
      if (
        !callbackCode.serverId ||
        !(await this.projectAccess.mayUse(
          callbackCode.memberId,
          callbackCode.clientId,
          callbackCode.serverId,
          tx,
        ))
      ) {
        throw new BadRequestException(
          'Invalid, used, or expired callback code for this client/redirect_uri',
        );
      }

      const { token, refreshToken, expiresAt } =
        await this.sessionIssuanceService.issueSession(
          {
            memberId: callbackCode.memberId,
            ttlSeconds: this.sessionTtlSec,
            projectId: callbackCode.clientId,
            serverId: callbackCode.serverId,
            clientUserAgent: clientInfo?.userAgent ?? null,
            clientIpAddress: clientInfo?.ipAddress ?? null,
          },
          tx,
        );

      const member = await this.memberRepository.findById(
        callbackCode.memberId,
        tx,
      );

      if (!member) {
        throw new BadRequestException('Member not found');
      }

      const roles = callbackCode.serverId
        ? await this.memberRepository.getMemberRolesInServer(
            callbackCode.memberId,
            callbackCode.serverId,
            tx,
          )
        : [];

      return {
        token,
        refreshToken,
        expiresAt,
        member: toAuthMemberResponse(member),
        roles,
      };
    });
  }

  // ─── Validate session ────────────────────────────────────

  /**
   * Validate session token and return member + roles.
   * Scoped to the calling project — tokens from other projects are treated as invalid.
   */
  async validateSession(token: string, projectId: string) {
    const session = await this.sessionRepository.findByTokenWithMember(
      token,
      projectId,
    );

    if (!session) {
      throw new UnauthorizedException('Invalid session');
    }

    if (new Date() > session.expiresAt) {
      await this.sessionRepository.deleteByToken(token, projectId);
      throw new UnauthorizedException('Session expired');
    }

    if (!session.member) {
      throw new UnauthorizedException('Invalid session');
    }
    // A project session without serverId should not exist: refuse it (fail
    // closed) without calling check.
    const access = session.serverId
      ? await this.projectAccess.check(
          session.memberId,
          projectId,
          session.serverId,
        )
      : null;
    if (!access || !access.ok) {
      await this.sessionRepository.deleteByToken(token, projectId);
      this.auditService.logAction({
        actionType: 'auth',
        action: 'sessions_revoked',
        entityType: 'member',
        entityId: session.memberId,
        severity: 'info',
        details: {
          reason: access ? toRevocationReason(access.reason) : 'access_removed',
          trigger: 'validate',
          projectId,
          serverId: session.serverId,
          count: 1,
        },
      });
      throw new UnauthorizedException('Invalid session');
    }
    const roles = session.serverId
      ? await this.memberRepository.getMemberRolesInServer(
          session.memberId,
          session.serverId,
        )
      : [];

    return {
      member: toAuthMemberResponse(session.member),
      roles,
    };
  }

  // ─── Logout ──────────────────────────────────────────────

  /**
   * Invalidate a single session token.
   * Scoped to the calling project — tokens from other projects are ignored.
   */
  async logout(token: string, projectId: string) {
    await this.sessionRepository.deleteByToken(token, projectId);
    return { success: true };
  }

  /**
   * Invalidate all sessions for a member within the calling project.
   */
  async logoutAll(memberId: string, projectId: string) {
    await this.sessionRepository.deleteAllForMember(projectId, memberId);
    return { success: true };
  }

  /**
   * Invalidate an admin session token.
   * Admin sessions are issued without a projectId, so deletion matches on the
   * token alone — unlike `logout`, this is not scoped to a calling project.
   */
  async adminLogout(token: string) {
    await this.sessionRepository.deleteByToken(token);
    return { success: true };
  }

  // ─── Maintenance ─────────────────────────────────────────

  async cleanupExpired() {
    await Promise.all([
      this.sessionRepository.deleteExpired(),
      this.oauthStateRepository.deleteExpired(),
      this.authRequestRepository.deleteExpired(),
      this.adminOAuthStateRepository.deleteExpired(),
      this.callbackCodeRepository.deleteExpired(),
      this.adminCliCodeRepository.deleteExpired(),
    ]);
    return { success: true };
  }
}
