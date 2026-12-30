import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, ilike, sql, SQL } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE } from '../../database/database.module';
import { DrizzleDB } from '../../database/database.constants';
import * as schema from '../../database/entities';
import {
  members,
  projectServerAccessAudit,
  projectServers,
  projects,
  servers,
} from '../../database/entities';
import type { ProjectServerOperations } from '../../database/entities/project-server.entity';
import { verifyApiKey } from '../../common/utils/api-key.util';
import {
  clients,
  clientRedirectUris,
} from '../../database/entities/client.entity';

// ─── Project-Server Access Types ──────────────────────────────────────────

export const PROJECT_SERVER_OPERATION_VALUES = [
  'READ',
  'SEND_MESSAGES',
  'MANAGE_WEBHOOKS',
] as const;

export type ProjectServerOperation =
  (typeof PROJECT_SERVER_OPERATION_VALUES)[number];

export const DEFAULT_PROJECT_SERVER_OPERATIONS: ProjectServerOperations = {
  READ: true,
  SEND_MESSAGES: false,
  MANAGE_WEBHOOKS: false,
};

type AccessAuditAction = 'GRANT' | 'UPDATE' | 'REVOKE';

export interface ProjectRow {
  id: string;
  name: string;
  description: string | null;
  isInternal: boolean;
  webhookUrl: string | null;
  redirectUri: string | null;
  apiKeyPrefix: string | null;
  apiKeyCreatedAt: Date;
  apiKeyLastUsedAt: Date | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateProjectData {
  name: string;
  description?: string;
  isInternal?: boolean;
  webhookUrl?: string;
  apiKeyHash: string;
  apiKeyPrefix: string;
  isActive?: boolean;
}

export interface UpdateProjectData {
  name?: string;
  description?: string;
  isInternal?: boolean;
  isActive?: boolean;
  webhookUrl?: string;
}

export interface ListProjectsFilters {
  isActive?: boolean;
  isInternal?: boolean;
  name?: string;
}

export interface ListServersByProjectFilters {
  scope?: string;
}

export interface ListProjectsByServerFilters {
  scope?: string;
  isActive?: boolean;
}

export interface ListAccessMatrixFilters {
  projectId?: string;
  serverId?: string;
  scope?: string;
  projectName?: string;
}

export interface ListAuditFilters {
  limit?: number;
  projectId?: string;
  serverId?: string;
  action?: string;
}

export interface ProjectServerAccessState {
  serverId: string;
  serverIsActive: boolean;
  operations: ProjectServerOperations | null;
  scopes: string[] | null;
}

export interface NewClientRecord {
  clientId: string;
  projectId: string;
  name: string;
  kind: 'web' | 'spa' | 'native' | 'service';
  authMethod: 'client_secret_basic' | 'none';
  secretHash: string | null;
  secretPrefix: string | null;
  secretCreatedAt: Date | null;
  postLogoutRedirectUris: string[];
  backchannelLogoutUri: string | null;
}

@Injectable()
export class ProjectsRepository {
  constructor(
    @Inject(DRIZZLE)
    private readonly db: NodePgDatabase<typeof schema>,
  ) {}

  async runInTransaction<T>(fn: (tx: DrizzleDB) => Promise<T>): Promise<T> {
    return this.db.transaction(fn);
  }

  async create(data: CreateProjectData, tx?: DrizzleDB): Promise<ProjectRow> {
    const db = tx ?? this.db;
    const [project] = await db
      .insert(schema.projects)
      .values({
        name: data.name,
        description: data.description,
        isInternal: data.isInternal ?? false,
        webhookUrl: data.webhookUrl,
        apiKeyHash: data.apiKeyHash,
        apiKeyPrefix: data.apiKeyPrefix,
        isActive: data.isActive ?? true,
      })
      .returning();

    return this.toProjectRow(project);
  }

  async findAll(filters?: ListProjectsFilters): Promise<ProjectRow[]> {
    const conditions: SQL[] = [];

    if (filters?.isActive !== undefined) {
      conditions.push(eq(schema.projects.isActive, filters.isActive));
    }
    if (filters?.isInternal !== undefined) {
      conditions.push(eq(schema.projects.isInternal, filters.isInternal));
    }
    if (filters?.name) {
      conditions.push(ilike(schema.projects.name, `%${filters.name}%`));
    }

    const query = this.db
      .select({
        id: schema.projects.id,
        name: schema.projects.name,
        description: schema.projects.description,
        isInternal: schema.projects.isInternal,
        webhookUrl: schema.projects.webhookUrl,
        redirectUri: schema.projects.redirectUri,
        apiKeyPrefix: schema.projects.apiKeyPrefix,
        apiKeyCreatedAt: schema.projects.apiKeyCreatedAt,
        apiKeyLastUsedAt: schema.projects.apiKeyLastUsedAt,
        isActive: schema.projects.isActive,
        createdAt: schema.projects.createdAt,
        updatedAt: schema.projects.updatedAt,
      })
      .from(schema.projects);

    const rows =
      conditions.length > 0
        ? await query.where(and(...conditions))
        : await query;

    return rows.map((p) => ({ ...p }));
  }

  async findOne(id: string): Promise<ProjectRow | null> {
    const [project] = await this.db
      .select({
        id: schema.projects.id,
        name: schema.projects.name,
        description: schema.projects.description,
        isInternal: schema.projects.isInternal,
        webhookUrl: schema.projects.webhookUrl,
        redirectUri: schema.projects.redirectUri,
        apiKeyPrefix: schema.projects.apiKeyPrefix,
        apiKeyCreatedAt: schema.projects.apiKeyCreatedAt,
        apiKeyLastUsedAt: schema.projects.apiKeyLastUsedAt,
        isActive: schema.projects.isActive,
        createdAt: schema.projects.createdAt,
        updatedAt: schema.projects.updatedAt,
      })
      .from(schema.projects)
      .where(eq(schema.projects.id, id))
      .limit(1);

    if (!project) return null;

    return { ...project };
  }

  async update(
    id: string,
    data: UpdateProjectData,
  ): Promise<ProjectRow | null> {
    const [project] = await this.db
      .update(schema.projects)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(schema.projects.id, id))
      .returning({
        id: schema.projects.id,
        name: schema.projects.name,
        description: schema.projects.description,
        isInternal: schema.projects.isInternal,
        webhookUrl: schema.projects.webhookUrl,
        redirectUri: schema.projects.redirectUri,
        apiKeyPrefix: schema.projects.apiKeyPrefix,
        apiKeyCreatedAt: schema.projects.apiKeyCreatedAt,
        apiKeyLastUsedAt: schema.projects.apiKeyLastUsedAt,
        isActive: schema.projects.isActive,
        createdAt: schema.projects.createdAt,
        updatedAt: schema.projects.updatedAt,
      });

    if (!project) return null;

    return { ...project };
  }

  async updateKey(
    id: string,
    apiKeyHash: string,
    apiKeyPrefix: string,
  ): Promise<void> {
    await this.db
      .update(schema.projects)
      .set({
        apiKeyHash,
        apiKeyPrefix,
        apiKeyCreatedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.projects.id, id));
  }

  async setActive(id: string, isActive: boolean): Promise<void> {
    await this.db
      .update(schema.projects)
      .set({ isActive, updatedAt: new Date() })
      .where(eq(schema.projects.id, id));
  }

  // ─────────────────────────────── Delete ───────────────────────────────

  async delete(id: string): Promise<boolean> {
    // Clear dependent rows first to avoid FK violations
    await this.db
      .delete(projectServerAccessAudit)
      .where(eq(projectServerAccessAudit.projectId, id));
    await this.db
      .delete(projectServers)
      .where(eq(projectServers.projectId, id));

    const result = await this.db
      .delete(schema.projects)
      .where(eq(schema.projects.id, id))
      .returning({ id: schema.projects.id });

    return result.length > 0;
  }

  // ─────────────────────────────── Helpers ──────────────────────────────

  private toProjectRow(
    project: typeof schema.projects.$inferSelect,
  ): ProjectRow {
    return {
      id: project.id,
      name: project.name,
      description: project.description,
      isInternal: project.isInternal,
      webhookUrl: project.webhookUrl,
      redirectUri: project.redirectUri,
      apiKeyPrefix: project.apiKeyPrefix,
      apiKeyCreatedAt: project.apiKeyCreatedAt,
      apiKeyLastUsedAt: project.apiKeyLastUsedAt,
      isActive: project.isActive,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    };
  }

  // ─────────────────────── Auth-support queries ──────────────────────────

  /** Validate redirect URI against the project's allowed URI list */
  async isRedirectUriAllowed(
    projectId: string,
    redirectUri: string,
  ): Promise<boolean> {
    const rows = await this.db
      .select({ redirectUri: schema.projects.redirectUri })
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId))
      .limit(1);

    if (!rows[0]?.redirectUri) return false;

    // Support comma-separated list of allowed URIs
    const allowedUris = rows[0].redirectUri.split(',').map((u) => u.trim());
    return allowedUris.includes(redirectUri);
  }

  /** Get the role IDs that are allowed to access a project */
  async findAllowedRoleIds(projectId: string): Promise<string[]> {
    const rows = await this.db
      .select({ roleId: schema.projectRoles.roleId })
      .from(schema.projectRoles)
      .where(eq(schema.projectRoles.projectId, projectId));

    return rows.map((r) => r.roleId);
  }

  /** Get the allowed roles with full role details */
  async findAllowedRoles(projectId: string) {
    return this.db
      .select({
        roleId: schema.projectRoles.roleId,
        roleName: schema.roles.name,
        roleColor: schema.roles.color,
        rolePosition: schema.roles.position,
      })
      .from(schema.projectRoles)
      .innerJoin(schema.roles, eq(schema.projectRoles.roleId, schema.roles.id))
      .where(eq(schema.projectRoles.projectId, projectId));
  }

  /** Find a project by its raw API key (prefix.secret format) */
  async findByApiKey(apiKey: string) {
    const dotIndex = apiKey.indexOf('.');
    if (dotIndex === -1) return null;
    const prefix = apiKey.substring(0, dotIndex);
    const secret = apiKey.substring(dotIndex + 1);
    if (!prefix || !secret) return null;

    const results = await this.db
      .select()
      .from(schema.projects)
      .where(
        and(
          eq(schema.projects.apiKeyPrefix, prefix),
          eq(schema.projects.isActive, true),
        ),
      )
      .limit(1);

    const project = results[0] || null;
    if (!project || !project.apiKeyHash) return null;
    return verifyApiKey(secret, project.apiKeyHash) ? project : null;
  }

  /** Update the allowed redirect URI(s) for a project */
  async updateRedirectUri(projectId: string, redirectUri: string) {
    const rows = await this.db
      .update(schema.projects)
      .set({ redirectUri, updatedAt: new Date() })
      .where(eq(schema.projects.id, projectId))
      .returning();
    return rows[0] || null;
  }

  async listClients(projectId: string) {
    const rows = await this.db
      .select()
      .from(clients)
      .where(eq(clients.projectId, projectId))
      .orderBy(asc(clients.createdAt));
    const uris = await this.db
      .select({
        clientId: clientRedirectUris.clientId,
        uri: clientRedirectUris.uri,
      })
      .from(clientRedirectUris)
      .innerJoin(clients, eq(clientRedirectUris.clientId, clients.clientId))
      .where(eq(clients.projectId, projectId))
      .orderBy(asc(clientRedirectUris.uri));
    const byClient = new Map<string, string[]>();
    for (const row of uris) {
      const list = byClient.get(row.clientId) ?? [];
      list.push(row.uri);
      byClient.set(row.clientId, list);
    }
    return rows.map((row) => ({
      ...row,
      redirectUris: byClient.get(row.clientId) ?? [],
      secretHash: undefined,
    }));
  }

  async findClient(projectId: string, clientId: string) {
    const [row] = await this.db
      .select()
      .from(clients)
      .where(
        and(eq(clients.projectId, projectId), eq(clients.clientId, clientId)),
      )
      .limit(1);
    return row ?? null;
  }

  async createClient(data: NewClientRecord) {
    const [row] = await this.db.insert(clients).values(data).returning();
    return row;
  }

  async updateClient(
    projectId: string,
    clientId: string,
    data: Partial<
      Pick<
        NewClientRecord,
        | 'name'
        | 'kind'
        | 'authMethod'
        | 'secretHash'
        | 'secretPrefix'
        | 'secretCreatedAt'
        | 'postLogoutRedirectUris'
        | 'backchannelLogoutUri'
      >
    >,
  ) {
    const [row] = await this.db
      .update(clients)
      .set({ ...data, updatedAt: new Date() })
      .where(
        and(eq(clients.projectId, projectId), eq(clients.clientId, clientId)),
      )
      .returning();
    return row ?? null;
  }

  async deactivateClient(projectId: string, clientId: string) {
    const [row] = await this.db
      .update(clients)
      .set({ isActive: false, updatedAt: new Date() })
      .where(
        and(eq(clients.projectId, projectId), eq(clients.clientId, clientId)),
      )
      .returning();
    return row ?? null;
  }

  async rotateClientSecret(
    projectId: string,
    clientId: string,
    secretHash: string,
    secretPrefix: string,
    secretCreatedAt: Date,
  ) {
    const [row] = await this.db
      .update(clients)
      .set({
        secretHash,
        secretPrefix,
        secretCreatedAt,
        secretLastUsedAt: null,
        updatedAt: secretCreatedAt,
      })
      .where(
        and(eq(clients.projectId, projectId), eq(clients.clientId, clientId)),
      )
      .returning();
    return row ?? null;
  }

  async addClientRedirectUri(clientId: string, uri: string) {
    const [row] = await this.db
      .insert(clientRedirectUris)
      .values({ clientId, uri })
      .onConflictDoNothing()
      .returning();
    return row ?? null;
  }

  async removeClientRedirectUri(clientId: string, uri: string) {
    const [row] = await this.db
      .delete(clientRedirectUris)
      .where(
        and(
          eq(clientRedirectUris.clientId, clientId),
          eq(clientRedirectUris.uri, uri),
        ),
      )
      .returning();
    return row ?? null;
  }

  /** Regenerate a project's API key, returning the updated project or null */
  async regenerateApiKey(
    projectId: string,
    newHash: string,
    newPrefix: string,
  ) {
    const rows = await this.db
      .update(schema.projects)
      .set({
        apiKeyHash: newHash,
        apiKeyPrefix: newPrefix,
        apiKeyCreatedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.projects.id, projectId))
      .returning();

    return rows[0] || null;
  }

  // ─── Project-Server Access ────────────────────────────────────────────

  async findProjectById(projectId: string) {
    const [row] = await this.db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);

    return row ?? null;
  }

  async findServerById(serverId: string) {
    const [row] = await this.db
      .select({
        id: servers.id,
        name: servers.name,
        isActive: servers.isActive,
      })
      .from(servers)
      .where(eq(servers.id, serverId))
      .limit(1);

    return row ?? null;
  }

  async findProjectServerAccessState(
    projectId: string,
    serverId: string,
  ): Promise<ProjectServerAccessState | null> {
    const [row] = await this.db
      .select({
        serverId: servers.id,
        serverIsActive: servers.isActive,
        operations: projectServers.operations,
        scopes: projectServers.scopes,
      })
      .from(servers)
      .leftJoin(
        projectServers,
        and(
          eq(projectServers.serverId, servers.id),
          eq(projectServers.projectId, projectId),
        ),
      )
      .where(eq(servers.id, serverId))
      .limit(1);

    return row ?? null;
  }

  async findMainServers() {
    return this.db
      .select({ id: servers.id, name: servers.name })
      .from(servers)
      .where(and(eq(servers.isMain, true), eq(servers.isActive, true)));
  }

  async findAccessMapping(projectId: string, serverId: string) {
    const [row] = await this.db
      .select()
      .from(projectServers)
      .where(
        and(
          eq(projectServers.projectId, projectId),
          eq(projectServers.serverId, serverId),
        ),
      )
      .limit(1);

    return row ?? null;
  }

  async upsertAccessMapping(
    projectId: string,
    serverId: string,
    operations: ProjectServerOperations,
    now: Date,
    scopes: string[] = [],
    tx?: DrizzleDB,
  ) {
    const db = tx ?? this.db;
    const [row] = await db
      .insert(projectServers)
      .values({
        projectId,
        serverId,
        operations,
        scopes,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [projectServers.projectId, projectServers.serverId],
        set: {
          operations,
          scopes,
          updatedAt: now,
        },
      })
      .returning();

    return row;
  }

  async revokeAccessMapping(projectId: string, serverId: string) {
    const [row] = await this.db
      .delete(projectServers)
      .where(
        and(
          eq(projectServers.projectId, projectId),
          eq(projectServers.serverId, serverId),
        ),
      )
      .returning();

    return row ?? null;
  }

  async insertAuditEntry(
    params: {
      projectId: string;
      serverId: string;
      action: AccessAuditAction;
      operationsBefore: ProjectServerOperations | null;
      operationsAfter: ProjectServerOperations | null;
      changedBy: string;
      changedAt: Date;
    },
    tx?: DrizzleDB,
  ) {
    const db = tx ?? this.db;
    await db.insert(projectServerAccessAudit).values({
      projectId: params.projectId,
      serverId: params.serverId,
      action: params.action,
      operationsBefore: params.operationsBefore,
      operationsAfter: params.operationsAfter,
      changedBy: params.changedBy,
      changedAt: params.changedAt,
    });
  }

  async isOperationAllowed(
    projectId: string,
    serverId: string,
    operation: ProjectServerOperation,
  ): Promise<boolean> {
    const access = await this.findAccessMapping(projectId, serverId);
    if (!access) return false;

    const operations = access.operations;
    return Boolean(operations?.[operation]);
  }

  async listServersByProject(
    projectId: string,
    filters?: ListServersByProjectFilters,
  ) {
    const conditions: SQL[] = [eq(projectServers.projectId, projectId)];

    if (filters?.scope) {
      conditions.push(
        sql`${projectServers.scopes} @> CAST(${JSON.stringify([filters.scope])} AS jsonb)`,
      );
    }

    return this.db
      .select({
        projectId: projectServers.projectId,
        serverId: servers.id,
        serverName: servers.name,
        operations: projectServers.operations,
        scopes: projectServers.scopes,
        updatedAt: projectServers.updatedAt,
      })
      .from(projectServers)
      .innerJoin(servers, eq(servers.id, projectServers.serverId))
      .where(and(...conditions))
      .orderBy(servers.name);
  }

  async listProjectsByServer(
    serverId: string,
    filters?: ListProjectsByServerFilters,
  ) {
    const conditions: SQL[] = [eq(projectServers.serverId, serverId)];

    if (filters?.scope) {
      conditions.push(
        sql`${projectServers.scopes} @> CAST(${JSON.stringify([filters.scope])} AS jsonb)`,
      );
    }
    if (filters?.isActive !== undefined) {
      conditions.push(eq(projects.isActive, filters.isActive));
    }

    return this.db
      .select({
        serverId: projectServers.serverId,
        projectId: projects.id,
        projectName: projects.name,
        operations: projectServers.operations,
        scopes: projectServers.scopes,
        updatedAt: projectServers.updatedAt,
      })
      .from(projectServers)
      .innerJoin(projects, eq(projects.id, projectServers.projectId))
      .where(and(...conditions))
      .orderBy(projects.name);
  }

  async listAccessMatrix(filters?: ListAccessMatrixFilters) {
    const conditions: SQL[] = [];

    if (filters?.projectId) conditions.push(eq(projects.id, filters.projectId));
    if (filters?.serverId) conditions.push(eq(servers.id, filters.serverId));
    if (filters?.scope) {
      conditions.push(
        sql`${projectServers.scopes} @> CAST(${JSON.stringify([filters.scope])} AS jsonb)`,
      );
    }
    if (filters?.projectName) {
      conditions.push(ilike(projects.name, `%${filters.projectName}%`));
    }

    const query = this.db
      .select({
        projectId: projects.id,
        projectName: projects.name,
        serverId: servers.id,
        serverName: servers.name,
        operations: projectServers.operations,
        scopes: projectServers.scopes,
        updatedAt: projectServers.updatedAt,
      })
      .from(projectServers)
      .innerJoin(projects, eq(projects.id, projectServers.projectId))
      .innerJoin(servers, eq(servers.id, projectServers.serverId))
      .orderBy(projects.name, servers.name);

    return conditions.length > 0 ? query.where(and(...conditions)) : query;
  }

  async listAudit(filters: ListAuditFilters = {}) {
    const safeLimit = Math.max(filters.limit ?? 100, 1);
    const conditions: SQL[] = [];

    if (filters.projectId) {
      conditions.push(
        eq(projectServerAccessAudit.projectId, filters.projectId),
      );
    }
    if (filters.serverId) {
      conditions.push(eq(projectServerAccessAudit.serverId, filters.serverId));
    }
    if (filters.action) {
      conditions.push(
        eq(
          projectServerAccessAudit.action,
          filters.action as 'GRANT' | 'UPDATE' | 'REVOKE',
        ),
      );
    }

    // changed_by holds the admin's member ID. Older rows may hold a
    // placeholder ('unknown-admin', 'dev-admin'), which matches no member,
    // so changedByUsername comes back null for them.
    const query = this.db
      .select({
        id: projectServerAccessAudit.id,
        projectId: projectServerAccessAudit.projectId,
        serverId: projectServerAccessAudit.serverId,
        action: projectServerAccessAudit.action,
        operationsBefore: projectServerAccessAudit.operationsBefore,
        operationsAfter: projectServerAccessAudit.operationsAfter,
        changedBy: projectServerAccessAudit.changedBy,
        changedByUsername: members.username,
        changedAt: projectServerAccessAudit.changedAt,
      })
      .from(projectServerAccessAudit)
      .leftJoin(members, eq(members.id, projectServerAccessAudit.changedBy))
      .orderBy(desc(projectServerAccessAudit.changedAt))
      .limit(safeLimit);

    return conditions.length > 0 ? query.where(and(...conditions)) : query;
  }

  /** Return true if a project has been granted access to the given server */
  async hasServerAccess(projectId: string, serverId: string): Promise<boolean> {
    const row = await this.findAccessMapping(projectId, serverId);
    return row !== null;
  }

  /** Check whether a project-server mapping includes a specific scope */
  async isScopeAllowed(
    projectId: string,
    serverId: string,
    scope: string,
  ): Promise<boolean> {
    const access = await this.findAccessMapping(projectId, serverId);
    if (!access) return false;
    return Array.isArray(access.scopes) && access.scopes.includes(scope);
  }
}
