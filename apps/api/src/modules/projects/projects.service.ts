import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { InboundWebhooksService } from '../inbound-webhooks/inbound-webhooks.service';
import type {
  CreateInboundWebhookResult,
  PreparedWebhookData,
} from '../inbound-webhooks/inbound-webhooks.service';
import type { ProjectServerOperations } from '../../database/entities/project-server.entity';
import { generateApiKey } from '../../common/utils/api-key.util';
import {
  CreateProjectDto,
  DEFAULT_PROJECT_SCOPES,
} from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';
import { UpdateRedirectUriDto } from './dto/update-redirect-uri.dto';
import {
  DEFAULT_PROJECT_SERVER_OPERATIONS,
  ProjectServerOperation,
  ProjectServerAccessState,
  ProjectsRepository,
  ProjectRow,
  ListProjectsFilters,
  ListServersByProjectFilters,
  ListProjectsByServerFilters,
  ListAccessMatrixFilters,
  ListAuditFilters,
} from './projects.repository';
import { ProjectAuthCacheService } from './project-auth-cache.service';
import { ProjectAccessCacheService } from './project-access-cache.service';
import { ClientKindDto } from './dto/client.dto';
import { validateRedirectUri } from '../../common/utils/redirect-uri.util';

export interface CreateProjectResult {
  /** Returned ONCE — never stored in plaintext, never returned again */
  apiKey: string;
  project: ProjectRow;
  inboundWebhook?: CreateInboundWebhookResult;
}

@Injectable()
export class ProjectsService {
  constructor(
    private readonly projectsRepository: ProjectsRepository,
    private readonly projectAuthCache: ProjectAuthCacheService,
    private readonly projectAccessCache: ProjectAccessCacheService,
    private readonly inboundWebhooksService: InboundWebhooksService,
  ) {}

  async create(
    dto: CreateProjectDto,
    actor: string = 'system:project-creation',
  ): Promise<CreateProjectResult> {
    let serverAccessConfig = dto.serverAccess ?? [];

    if (serverAccessConfig.length === 0) {
      const mainServers = await this.projectsRepository.findMainServers();
      if (mainServers.length === 0) {
        throw new ConflictException(
          'No active main server is configured. Provide explicit serverAccess or configure a main server first',
        );
      }

      serverAccessConfig = mainServers.map((s) => ({
        serverId: s.id,
        scopes: [...DEFAULT_PROJECT_SCOPES],
      }));
    }

    const invalidServerIds: string[] = [];
    for (const access of serverAccessConfig) {
      const server = await this.projectsRepository.findServerById(
        access.serverId,
      );
      if (!server) {
        invalidServerIds.push(access.serverId);
      }
    }

    if (invalidServerIds.length > 0) {
      throw new BadRequestException(
        `Unknown server IDs in serverAccess: ${Array.from(new Set(invalidServerIds)).join(', ')}`,
      );
    }

    let preparedWebhook: PreparedWebhookData | undefined;
    if (dto.inboundWebhook) {
      let slug = dto.inboundWebhook.slug;
      if (!slug) {
        slug = dto.inboundWebhook.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 63);
        if (!slug) slug = 'webhook';
      }
      preparedWebhook = await this.inboundWebhooksService.prepare(
        { ...dto.inboundWebhook, slug },
        { kind: 'admin', actorId: actor },
        {
          kind: 'new',
          serverIds: serverAccessConfig.map((access) => access.serverId),
        },
      );
    }

    const { fullKey, prefix, hash } = generateApiKey();

    return this.projectsRepository.runInTransaction(async (tx) => {
      const project = await this.projectsRepository.create(
        {
          name: dto.name,
          description: dto.description,
          isInternal: dto.isInternal ?? false,
          webhookUrl: dto.webhookUrl,
          isActive: dto.isActive ?? true,
          apiKeyHash: hash,
          apiKeyPrefix: prefix,
        },
        tx,
      );

      const now = new Date();
      for (const access of serverAccessConfig) {
        const scopes = access.scopes ?? [...DEFAULT_PROJECT_SCOPES];

        await this.projectsRepository.upsertAccessMapping(
          project.id,
          access.serverId,
          DEFAULT_PROJECT_SERVER_OPERATIONS,
          now,
          scopes,
          tx,
        );
        await this.projectsRepository.insertAuditEntry(
          {
            projectId: project.id,
            serverId: access.serverId,
            action: 'GRANT',
            operationsBefore: null,
            operationsAfter: DEFAULT_PROJECT_SERVER_OPERATIONS,
            changedBy: actor,
            changedAt: now,
          },
          tx,
        );
      }

      let webhookResult: CreateInboundWebhookResult | undefined = undefined;
      if (preparedWebhook) {
        webhookResult = await this.inboundWebhooksService.persist(
          project.id,
          preparedWebhook,
          tx,
        );
      }

      return { apiKey: fullKey, project, inboundWebhook: webhookResult };
    });
  }

  async findAll(filters?: ListProjectsFilters): Promise<ProjectRow[]> {
    return this.projectsRepository.findAll(filters);
  }

  async findOne(id: string): Promise<ProjectRow> {
    const project = await this.projectsRepository.findOne(id);
    if (!project) throw new NotFoundException(`Project ${id} not found`);
    return project;
  }

  async getApiKeyInfo(id: string) {
    const project = await this.findOne(id);
    return {
      projectId: project.id,
      projectName: project.name,
      apiKeyPrefix: project.apiKeyPrefix,
      apiKeyCreatedAt: project.apiKeyCreatedAt,
      apiKeyLastUsedAt: project.apiKeyLastUsedAt,
      isActive: project.isActive,
    };
  }

  async update(id: string, dto: UpdateProjectDto): Promise<ProjectRow> {
    const project = await this.projectsRepository.update(id, {
      name: dto.name,
      description: dto.description,
      isInternal: dto.isInternal,
      isActive: dto.isActive,
      webhookUrl: dto.webhookUrl,
    });
    if (!project) throw new NotFoundException(`Project ${id} not found`);

    await this.invalidateProjectCaches(project.id);
    return project;
  }

  async revokeKey(id: string): Promise<void> {
    await this.findOne(id); // throws 404 if not found
    await this.projectsRepository.setActive(id, false);
    await this.invalidateProjectCaches(id);
  }

  async restoreKey(id: string): Promise<void> {
    await this.findOne(id); // throws 404 if not found
    await this.projectsRepository.setActive(id, true);
    await this.invalidateProjectCaches(id);
  }

  async delete(id: string): Promise<void> {
    const deleted = await this.projectsRepository.delete(id);
    if (!deleted) throw new NotFoundException(`Project ${id} not found`);
    await this.invalidateProjectCaches(id);
  }

  // ── Admin-only operations ─────────────────────────────────────────────

  /**
   * Regenerate API key (admin). Returns the full key once — never retrievable again.
   */
  async regenerateApiKeyAdmin(id: string) {
    const { fullKey, prefix, hash } = generateApiKey();
    const project = await this.projectsRepository.regenerateApiKey(
      id,
      hash,
      prefix,
    );
    if (!project)
      throw new NotFoundException(`Project with ID ${id} not found`);
    await this.invalidateProjectCaches(project.id);
    return {
      projectId: project.id,
      apiKey: fullKey,
      apiKeyPrefix: project.apiKeyPrefix,
      apiKeyCreatedAt: project.apiKeyCreatedAt,
    };
  }

  /**
   * Update the allowed redirect URI(s) for a project (admin).
   */
  async updateRedirectUri(id: string, dto: UpdateRedirectUriDto) {
    const project = await this.projectsRepository.updateRedirectUri(
      id,
      dto.redirectUri,
    );
    if (!project)
      throw new NotFoundException(`Project with ID ${id} not found`);
    return { projectId: project.id, redirectUri: project.redirectUri };
  }

  async listClients(projectId: string) {
    await this.findOne(projectId);
    return this.projectsRepository.listClients(projectId);
  }

  async createClient(
    projectId: string,
    dto: import('./dto/client.dto').CreateClientDto,
  ) {
    await this.findOne(projectId);
    (dto.postLogoutRedirectUris ?? []).forEach((uri) =>
      this.validateUri(uri, dto.kind),
    );
    const clientId = `mc_cl_${randomBytes(18).toString('base64url')}`;
    const confidential =
      dto.kind === ClientKindDto.WEB || dto.kind === ClientKindDto.SERVICE;
    const createdAt = new Date();
    const secretPrefix = confidential
      ? `mc_cs_${randomBytes(4).toString('hex')}`
      : null;
    const secret = confidential ? randomBytes(32).toString('hex') : null;
    const row = await this.projectsRepository.createClient({
      clientId,
      projectId,
      name: dto.name,
      kind: dto.kind,
      authMethod: confidential ? 'client_secret_basic' : 'none',
      secretHash: secret
        ? createHash('sha256').update(secret).digest('hex')
        : null,
      secretPrefix,
      secretCreatedAt: confidential ? createdAt : null,
      postLogoutRedirectUris: dto.postLogoutRedirectUris ?? [],
      backchannelLogoutUri: dto.backchannelLogoutUri ?? null,
    });
    return {
      ...this.publicClient(row, []),
      ...(secret && secretPrefix
        ? { clientSecret: `${secretPrefix}.${secret}` }
        : {}),
    };
  }

  async updateClient(
    projectId: string,
    clientId: string,
    dto: import('./dto/client.dto').UpdateClientDto,
  ) {
    const existing = await this.requireClient(projectId, clientId);
    const kind = dto.kind ?? existing.kind;
    const currentUris =
      (await this.projectsRepository.listClients(projectId)).find(
        (c) => c.clientId === clientId,
      )?.redirectUris ?? [];
    (dto.postLogoutRedirectUris ?? existing.postLogoutRedirectUris).forEach(
      (uri) => this.validateUri(uri, kind),
    );
    if (dto.kind !== undefined && String(dto.kind) !== existing.kind) {
      currentUris.forEach((uri) => this.validateUri(uri, kind));
    }
    const confidential = kind === 'web' || kind === 'service';
    const currentlyConfidential = existing.authMethod === 'client_secret_basic';
    const secretPrefix =
      confidential && !currentlyConfidential
        ? `mc_cs_${randomBytes(4).toString('hex')}`
        : existing.secretPrefix;
    const secret =
      confidential && !currentlyConfidential
        ? randomBytes(32).toString('hex')
        : null;
    const row = await this.projectsRepository.updateClient(
      projectId,
      clientId,
      {
        ...(dto.name === undefined ? {} : { name: dto.name }),
        ...(dto.kind === undefined
          ? {}
          : {
              kind: dto.kind,
              authMethod: confidential ? 'client_secret_basic' : 'none',
            }),
        ...(dto.kind === undefined || confidential === currentlyConfidential
          ? {}
          : {
              secretHash: secret
                ? createHash('sha256').update(secret).digest('hex')
                : null,
              secretPrefix: confidential ? secretPrefix : null,
              secretCreatedAt: confidential ? new Date() : null,
            }),
        ...(dto.postLogoutRedirectUris === undefined
          ? {}
          : { postLogoutRedirectUris: dto.postLogoutRedirectUris }),
        ...(dto.backchannelLogoutUri === undefined
          ? {}
          : { backchannelLogoutUri: dto.backchannelLogoutUri }),
      },
    );
    if (!row)
      throw new NotFoundException(
        `Client ${clientId} not found for project ${projectId}`,
      );
    return {
      ...this.publicClient(
        row,
        (await this.projectsRepository.listClients(projectId)).find(
          (c) => c.clientId === clientId,
        )?.redirectUris ?? [],
      ),
      ...(secret && secretPrefix
        ? { clientSecret: `${secretPrefix}.${secret}` }
        : {}),
    };
  }

  async deactivateClient(projectId: string, clientId: string) {
    await this.requireClient(projectId, clientId);
    const row = await this.projectsRepository.deactivateClient(
      projectId,
      clientId,
    );
    if (!row)
      throw new NotFoundException(
        `Client ${clientId} not found for project ${projectId}`,
      );
    return this.publicClient(
      row,
      (await this.projectsRepository.listClients(projectId)).find(
        (c) => c.clientId === clientId,
      )?.redirectUris ?? [],
    );
  }

  async rotateClientSecret(projectId: string, clientId: string) {
    const existing = await this.requireClient(projectId, clientId);
    if (existing.authMethod !== 'client_secret_basic') {
      throw new BadRequestException(
        'Clients using auth_method none do not have a secret',
      );
    }
    const secretPrefix = `mc_cs_${randomBytes(4).toString('hex')}`;
    const secret = randomBytes(32).toString('hex');
    const secretCreatedAt = new Date();
    const row = await this.projectsRepository.rotateClientSecret(
      projectId,
      clientId,
      createHash('sha256').update(secret).digest('hex'),
      secretPrefix,
      secretCreatedAt,
    );
    if (!row)
      throw new NotFoundException(
        `Client ${clientId} not found for project ${projectId}`,
      );
    const redirectUris =
      (await this.projectsRepository.listClients(projectId)).find(
        (c) => c.clientId === clientId,
      )?.redirectUris ?? [];
    return {
      ...this.publicClient(row, redirectUris),
      clientSecret: `${secretPrefix}.${secret}`,
    };
  }

  async addClientRedirectUri(projectId: string, clientId: string, uri: string) {
    const client = await this.requireClient(projectId, clientId);
    this.validateUri(uri, client.kind);
    await this.projectsRepository.addClientRedirectUri(clientId, uri);
    return this.projectsRepository
      .listClients(projectId)
      .then((rows) => rows.find((row) => row.clientId === clientId));
  }

  async removeClientRedirectUri(
    projectId: string,
    clientId: string,
    uri: string,
  ) {
    await this.requireClient(projectId, clientId);
    await this.projectsRepository.removeClientRedirectUri(clientId, uri);
    return this.projectsRepository
      .listClients(projectId)
      .then((rows) => rows.find((row) => row.clientId === clientId));
  }

  private validateUri(uri: string, kind: string): void {
    try {
      validateRedirectUri(uri, kind as 'web' | 'spa' | 'native' | 'service');
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'Invalid redirect URI',
      );
    }
  }

  private async requireClient(projectId: string, clientId: string) {
    const row = await this.projectsRepository.findClient(projectId, clientId);
    if (!row)
      throw new NotFoundException(
        `Client ${clientId} not found for project ${projectId}`,
      );
    return row;
  }

  private publicClient<T extends { secretHash: string | null }>(
    row: T,
    redirectUris: string[],
  ) {
    const { secretHash: _secretHash, ...safe } = row;
    return { ...safe, redirectUris };
  }

  // ─── Project-Server Access ────────────────────────────────────────────

  private normalizeOperations(
    operations?: Partial<ProjectServerOperations>,
  ): ProjectServerOperations {
    return {
      READ: operations?.READ ?? DEFAULT_PROJECT_SERVER_OPERATIONS.READ,
      SEND_MESSAGES:
        operations?.SEND_MESSAGES ??
        DEFAULT_PROJECT_SERVER_OPERATIONS.SEND_MESSAGES,
      MANAGE_WEBHOOKS:
        operations?.MANAGE_WEBHOOKS ??
        DEFAULT_PROJECT_SERVER_OPERATIONS.MANAGE_WEBHOOKS,
    };
  }

  async grantAccess(params: {
    projectId: string;
    serverId: string;
    operations?: Partial<ProjectServerOperations>;
    scopes?: string[];
    changedBy: string;
  }) {
    const project = await this.projectsRepository.findProjectById(
      params.projectId,
    );
    if (!project) throw new NotFoundException('Project not found');

    const server = await this.projectsRepository.findServerById(
      params.serverId,
    );
    if (!server) throw new NotFoundException('Server not found');

    const before = await this.projectsRepository.findAccessMapping(
      params.projectId,
      params.serverId,
    );
    const now = new Date();
    const normalizedOps = this.normalizeOperations(params.operations);

    // If scopes are provided, use them; otherwise keep existing or use the
    // defaults, which leave out the opt-in scopes
    const scopes =
      params.scopes ??
      (before?.scopes as string[] | undefined) ??
      DEFAULT_PROJECT_SCOPES;

    const saved = await this.projectsRepository.upsertAccessMapping(
      params.projectId,
      params.serverId,
      normalizedOps,
      now,
      scopes,
    );

    await this.projectsRepository.insertAuditEntry({
      projectId: params.projectId,
      serverId: params.serverId,
      action: before ? 'UPDATE' : 'GRANT',
      operationsBefore: before?.operations ?? null,
      operationsAfter: normalizedOps,
      changedBy: params.changedBy,
      changedAt: now,
    });

    await this.invalidateProjectServerAccess(params.projectId, params.serverId);

    return saved;
  }

  async revokeAccess(params: {
    projectId: string;
    serverId: string;
    changedBy: string;
  }) {
    const existing = await this.projectsRepository.findAccessMapping(
      params.projectId,
      params.serverId,
    );
    if (!existing) {
      throw new NotFoundException('Project-server access mapping not found');
    }

    await this.projectsRepository.revokeAccessMapping(
      params.projectId,
      params.serverId,
    );

    await this.projectsRepository.insertAuditEntry({
      projectId: params.projectId,
      serverId: params.serverId,
      action: 'REVOKE',
      operationsBefore: existing.operations,
      operationsAfter: null,
      changedBy: params.changedBy,
      changedAt: new Date(),
    });

    await this.invalidateProjectServerAccess(params.projectId, params.serverId);

    return {
      revoked: true,
      projectId: params.projectId,
      serverId: params.serverId,
    };
  }

  async canProjectAccessOperation(
    projectId: string,
    serverId: string,
    operation: ProjectServerOperation,
  ): Promise<boolean> {
    const accessState = await this.resolveProjectServerAccessState(
      projectId,
      serverId,
    );

    return Boolean(
      accessState?.serverIsActive && accessState.operations?.[operation],
    );
  }

  async assertProjectServerRequestAccess(params: {
    projectId: string;
    serverId: string;
    operation: ProjectServerOperation;
    requiredScope?: string;
    /** Answer 404 instead of 403 when the project cannot reach the server. */
    hideInaccessibleServer?: boolean;
  }): Promise<void> {
    const accessState = await this.resolveProjectServerAccessState(
      params.projectId,
      params.serverId,
    );

    // A known server without a mapping row comes back with null operations.
    if (
      params.hideInaccessibleServer &&
      (!accessState?.serverIsActive || !accessState.operations)
    ) {
      throw new NotFoundException({
        code: 'SERVER_NOT_FOUND',
        message: 'Server not found',
      });
    }

    if (!accessState || !accessState.serverIsActive) {
      throw new ForbiddenException('Server not found or inactive');
    }

    if (!accessState.operations?.[params.operation]) {
      throw new ForbiddenException(
        `Project is not allowed to perform ${params.operation} on server ${params.serverId}`,
      );
    }

    if (
      params.requiredScope &&
      (!Array.isArray(accessState.scopes) ||
        !accessState.scopes.includes(params.requiredScope))
    ) {
      throw new ForbiddenException(
        `Insufficient scope: '${params.requiredScope}' is required`,
      );
    }
  }

  async assertProjectAccessOperation(
    projectId: string,
    serverId: string,
    operation: ProjectServerOperation,
  ): Promise<void> {
    await this.assertProjectServerRequestAccess({
      projectId,
      serverId,
      operation,
    });
  }

  async listServersByProject(
    projectId: string,
    filters?: ListServersByProjectFilters,
  ) {
    return this.projectsRepository.listServersByProject(projectId, filters);
  }

  async listProjectsByServer(
    serverId: string,
    filters?: ListProjectsByServerFilters,
  ) {
    return this.projectsRepository.listProjectsByServer(serverId, filters);
  }

  async listAccessMatrix(filters?: ListAccessMatrixFilters) {
    return this.projectsRepository.listAccessMatrix(filters);
  }

  async listAudit(filters: ListAuditFilters = {}) {
    const safeLimit = Math.min(Math.max(filters.limit ?? 100, 1), 500);
    return this.projectsRepository.listAudit({ ...filters, limit: safeLimit });
  }

  private async resolveProjectServerAccessState(
    projectId: string,
    serverId: string,
  ): Promise<ProjectServerAccessState | null> {
    const cached = await this.projectAccessCache.get(projectId, serverId);
    if (cached) {
      return {
        serverId: cached.serverId,
        serverIsActive: true,
        operations: cached.operations,
        scopes: cached.scopes,
      };
    }

    const dbState = await this.projectsRepository.findProjectServerAccessState(
      projectId,
      serverId,
    );

    if (dbState?.serverIsActive && dbState.operations) {
      await this.projectAccessCache.set({
        projectId,
        serverId,
        operations: dbState.operations,
        scopes: dbState.scopes ?? [],
      });
    }

    return dbState;
  }

  private async invalidateProjectServerAccess(
    projectId: string,
    serverId: string,
  ): Promise<void> {
    await Promise.all([
      this.projectAccessCache.invalidateProject(projectId),
      this.projectAccessCache.invalidateServer(serverId),
    ]);
  }

  private async invalidateProjectCaches(projectId: string): Promise<void> {
    await Promise.all([
      this.projectAuthCache.invalidateProject(projectId),
      this.projectAccessCache.invalidateProject(projectId),
    ]);
  }
}
