import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';
import { AuditRepository } from '../audit/audit.repository';
import { DrizzleDB, DrizzleTx } from '../../database/database.constants';
import { RedisService } from '../../common/redis/redis.service';
import {
  encryptSecret,
  decryptSecret,
} from '../../common/utils/encryption.util';
import {
  generateSigningSecret,
  verifySignature,
} from '../../common/utils/inbound-webhook-signature.util';
import {
  DraftNotOpenError,
  FileNotPendingError,
  InboundWebhookRow,
  InboundWebhooksRepository,
  ListSubmissionsFilters,
  SubmissionCursor,
} from './inbound-webhooks.repository';
import { isFlatSchema, validateSchema } from '@mcid/form-schema';
import type { FormSchema, SchemaError } from '@mcid/form-schema';
import { validatePayload, FileMeta } from './schema/payload.validator';
import { CreateInboundWebhookDto } from './dto/create-inbound-webhook.dto';
import {
  buildExamplePayload,
  renderMarkdown,
  renderOpenApi,
  WebhookDocsInput,
} from './docs/webhook-docs.generator';
import { InboundWebhookFilesService } from './files/inbound-webhook-files.service';
import { PreviewInboundWebhookSchemaDto } from './dto/preview-inbound-webhook-schema.dto';
import { UpdateInboundWebhookDto } from './dto/update-inbound-webhook.dto';
import { IdentitiesService } from '../identities/identities.service';
import { readPayloadPath, type IdentityMapping } from './identity-mapping';

export type WebhookCaller =
  | { kind: 'admin'; actorId: string | null }
  | { kind: 'project'; projectId: string };

export type WebhookProjectTarget =
  | { kind: 'existing'; projectId: string }
  | { kind: 'new'; serverIds: string[] };

export interface CreateInboundWebhookResult {
  webhook: InboundWebhookRow;
  /** Returned ONCE — never stored in plaintext, never returned again */
  signingSecret: string;
  allowedRoleIds: string[];
  /** Where to send this webhook's submissions. */
  submitUrl: string;
  /** Link to auto-generated documentation. */
  docsUrl: string;
}

export interface PreparedWebhookData {
  name: string;
  slug: string;
  schema: FormSchema;
  acceptedOrigins: string[];
  signingSecret: string;
  signingSecretEnc: string;
  requireSignature: boolean;
  rejectUnknownFields: boolean;
  allowRoleInheritance: boolean;
  identityMapping: IdentityMapping | null;
  allowedRoleIds: string[];
  actor: string | null;
}

export type DocsFormat = 'markdown' | 'openapi';

export type SchemaPreviewResult =
  | { ok: false; errors: SchemaError[] }
  | {
      ok: true;
      markdown: string;
      examplePayload: Record<string, unknown>;
    };

export interface InboundWebhookSettingsView {
  /** The effective default reader roles; may include roles that no longer exist. */
  defaultReaderRoleIds: string[];
  /** The ones that still exist, with their names, for display. */
  defaultReaderRoles: {
    id: string;
    name: string;
    serverId: string;
    serverName: string;
  }[];
  /** `environment` until the setting is first saved. */
  source: 'settings' | 'environment';
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface IngestContext {
  projectId: string;
  rawBody: Buffer | undefined;
  signatureHeader?: string;
  origin?: string;
  ipAddress?: string;
  userAgent?: string;
}

const REPLAY_PREFIX = 'iwh:sig:';
const RATE_PREFIX = 'iwh:rate:';

@Injectable()
export class InboundWebhooksService {
  private readonly logger = new Logger(InboundWebhooksService.name);

  constructor(
    private readonly repository: InboundWebhooksRepository,
    private readonly auditRepository: AuditRepository,
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
    private readonly identities: IdentitiesService,
    private readonly files: InboundWebhookFilesService,
  ) {}

  // ─── Management ─────────────────────────────────────────────────────────

  async prepare(
    dto: Omit<CreateInboundWebhookDto, 'projectId'>,
    caller: WebhookCaller,
    target: WebhookProjectTarget,
  ): Promise<PreparedWebhookData> {
    const formSchema = this.assertValidSchema(dto.schema, caller);
    return this.prepareValidated(dto, formSchema, caller, target);
  }

  private async prepareValidated(
    dto: Omit<CreateInboundWebhookDto, 'projectId'>,
    formSchema: FormSchema,
    caller: WebhookCaller,
    target: WebhookProjectTarget,
  ): Promise<PreparedWebhookData> {
    if (target.kind === 'existing') {
      const existing = await this.repository.findBySlug(
        target.projectId,
        dto.slug,
      );
      if (existing) {
        throw new ConflictException(
          `Project already has a webhook with slug "${dto.slug}"`,
        );
      }
    }

    const allowedRoleIds = await this.resolveReaderRoles(
      target,
      dto.allowedRoleIds,
    );

    const signingSecret = generateSigningSecret();

    return {
      name: dto.name,
      slug: dto.slug,
      schema: formSchema,
      acceptedOrigins: dto.acceptedOrigins ?? [],
      signingSecret,
      signingSecretEnc: encryptSecret(signingSecret, this.encryptionKey()),
      requireSignature: dto.requireSignature ?? true,
      rejectUnknownFields: dto.rejectUnknownFields ?? true,
      allowRoleInheritance: dto.allowRoleInheritance ?? false,
      identityMapping: dto.identityMapping ?? null,
      allowedRoleIds,
      actor: this.actorId(caller),
    };
  }

  async persist(
    projectId: string,
    prepared: PreparedWebhookData,
    tx?: DrizzleDB,
  ): Promise<CreateInboundWebhookResult> {
    const webhook = await this.repository.create(
      {
        projectId,
        name: prepared.name,
        slug: prepared.slug,
        schema: prepared.schema,
        acceptedOrigins: prepared.acceptedOrigins,
        signingSecretEnc: prepared.signingSecretEnc,
        requireSignature: prepared.requireSignature,
        rejectUnknownFields: prepared.rejectUnknownFields,
        allowRoleInheritance: prepared.allowRoleInheritance,
        identityMapping: prepared.identityMapping,
        createdBy: prepared.actor,
        allowedRoleIds: prepared.allowedRoleIds,
      },
      tx,
    );

    await this.audit({
      action: 'webhook.created',
      entityId: webhook.id,
      actorId: prepared.actor,
      details: {
        projectId,
        slug: prepared.slug,
        allowedRoleIds: prepared.allowedRoleIds,
      },
    });

    const baseUrl = this.baseUrl();
    return {
      webhook,
      signingSecret: prepared.signingSecret,
      allowedRoleIds: prepared.allowedRoleIds,
      submitUrl: `${baseUrl}/inbound-webhooks/${webhook.id}/submit`,
      docsUrl: `${baseUrl}/admin/inbound-webhooks/${webhook.id}/docs`,
    };
  }

  /**
   * Create an inbound webhook for either an admin or a project API key.
   * For project callers, an invalid schema is a 422, a per-project cap is
   * enforced, and only the id, slug and secret come back.
   */
  async create(
    dto: CreateInboundWebhookDto,
    caller: { kind: 'admin'; actorId: string | null },
  ): Promise<CreateInboundWebhookResult>;
  async create(
    dto: Omit<CreateInboundWebhookDto, 'projectId'>,
    caller: { kind: 'project'; projectId: string },
  ): Promise<{ id: string; slug: string; secret: string }>;
  async create(
    dto: CreateInboundWebhookDto | Omit<CreateInboundWebhookDto, 'projectId'>,
    caller: WebhookCaller,
  ): Promise<
    CreateInboundWebhookResult | { id: string; slug: string; secret: string }
  > {
    const projectId =
      caller.kind === 'project'
        ? caller.projectId
        : (dto as CreateInboundWebhookDto).projectId;
    const formSchema = this.assertValidSchema(dto.schema, caller);

    if (caller.kind === 'project') {
      const max = this.configService.get<number>(
        'INBOUND_WEBHOOK_MAX_PER_PROJECT',
        100,
      );
      // ponytail: count-then-insert, two concurrent creates can pass one over the cap; lock the project row if that matters
      if ((await this.repository.countByProject(projectId)) >= max) {
        throw new ConflictException({
          statusCode: 409,
          error: 'WebhookLimitReached',
          message: `This project already has the maximum of ${max} inbound webhooks`,
        });
      }
    }

    const prepared = await this.prepareValidated(dto, formSchema, caller, {
      kind: 'existing',
      projectId,
    });
    const result = await this.persist(projectId, prepared);

    if (caller.kind === 'project') {
      return {
        id: result.webhook.id,
        slug: result.webhook.slug,
        secret: result.signingSecret,
      };
    }
    return result;
  }

  async findById(id: string): Promise<InboundWebhookRow> {
    const webhook = await this.repository.findById(id);
    if (!webhook) throw new NotFoundException('Inbound webhook not found');
    return webhook;
  }

  async listAll(projectId?: string): Promise<InboundWebhookRow[]> {
    return projectId
      ? this.repository.listByProject(projectId)
      : this.repository.listAll();
  }

  listForProject(projectId: string, limit: number, offset: number) {
    return this.repository.listByProjectPage(projectId, limit, offset);
  }

  /**
   * Update a webhook for either an admin or a project API key. Project callers
   * may update only name and schema, get a 404 for another project's webhook,
   * and get a 422 for an invalid schema (admins get a 400).
   */
  async update(
    id: string,
    dto: UpdateInboundWebhookDto,
    caller: { kind: 'admin'; actorId: string | null },
  ): Promise<InboundWebhookRow>;
  async update(
    id: string,
    dto: Pick<UpdateInboundWebhookDto, 'name' | 'schema'>,
    caller: { kind: 'project'; projectId: string },
  ): Promise<InboundWebhookRow>;
  async update(
    id: string,
    dto: UpdateInboundWebhookDto,
    caller: WebhookCaller,
  ): Promise<InboundWebhookRow> {
    await this.findForCaller(id, caller);

    const patch: Parameters<InboundWebhooksRepository['update']>[1] = {};
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.schema !== undefined) {
      patch.schema = this.assertValidSchema(dto.schema, caller);
    }
    if (caller.kind === 'admin') {
      if (dto.acceptedOrigins !== undefined)
        patch.acceptedOrigins = dto.acceptedOrigins;
      if (dto.requireSignature !== undefined)
        patch.requireSignature = dto.requireSignature;
      if (dto.rejectUnknownFields !== undefined) {
        patch.rejectUnknownFields = dto.rejectUnknownFields;
      }
      if (dto.allowRoleInheritance !== undefined) {
        patch.allowRoleInheritance = dto.allowRoleInheritance;
      }
      if (dto.isActive !== undefined) patch.isActive = dto.isActive;
      if (dto.identityMapping !== undefined) {
        patch.identityMapping = dto.identityMapping;
      }
    }

    const updated = await this.repository.update(id, patch);
    if (!updated) throw new NotFoundException('Inbound webhook not found');

    await this.audit({
      action: 'webhook.updated',
      entityId: id,
      actorId: this.actorId(caller),
      details: { fields: Object.keys(patch), ...this.callerDetails(caller) },
    });
    return updated;
  }

  private assertOwned<T extends InboundWebhookRow>(
    webhook: T | null | undefined,
    projectId: string,
  ): T {
    // 404 — never confirm that another project's webhook exists
    if (!webhook || webhook.projectId !== projectId) {
      throw new NotFoundException('Inbound webhook not found');
    }
    return webhook;
  }

  private async findForCaller(
    id: string,
    caller: WebhookCaller,
  ): Promise<InboundWebhookRow> {
    const webhook = await this.repository.findById(id);
    if (caller.kind === 'project') {
      return this.assertOwned(webhook, caller.projectId);
    }
    if (!webhook) throw new NotFoundException('Inbound webhook not found');
    return webhook;
  }

  private actorId(caller: WebhookCaller): string | null {
    return caller.kind === 'admin' ? caller.actorId : null;
  }

  private callerDetails(
    caller: WebhookCaller,
  ): { projectId: string } | undefined {
    return caller.kind === 'project'
      ? { projectId: caller.projectId }
      : undefined;
  }

  async getAllowedRoles(id: string) {
    await this.findById(id);
    return this.repository.findAllowedRoles(id);
  }

  async replaceAllowedRoles(
    id: string,
    roleIds: string[],
    actor: string | null,
  ): Promise<string[]> {
    const webhook = await this.findById(id);

    // Defence in depth: the DTO already enforces @ArrayNotEmpty, but an empty
    // set here would silently orphan every submission behind the webhook.
    if (roleIds.length === 0) {
      throw new BadRequestException(
        'At least one allowed role is required. Delete the webhook instead of removing its last role.',
      );
    }

    await this.assertRolesGrantable(
      { kind: 'existing', projectId: webhook.projectId },
      roleIds,
      new Set(await this.getDefaultReaderRoleIds()),
    );

    const previous = await this.repository.findAllowedRoleIds(id);
    await this.repository.replaceAllowedRoles(id, roleIds, actor);
    await this.invalidateRoleCache(id);

    await this.audit({
      action: 'roles.granted',
      entityId: id,
      actorId: actor,
      details: {
        granted: roleIds.filter((r) => !previous.includes(r)),
        revoked: previous.filter((r) => !roleIds.includes(r)),
      },
    });

    return roleIds;
  }

  async rotateSecret(id: string, caller: WebhookCaller): Promise<string> {
    await this.findForCaller(id, caller);
    const signingSecret = generateSigningSecret();
    await this.repository.updateSecret(
      id,
      encryptSecret(signingSecret, this.encryptionKey()),
    );
    await this.audit({
      action: 'secret.rotated',
      entityId: id,
      actorId: this.actorId(caller),
      details: this.callerDetails(caller),
    });
    return signingSecret;
  }

  async delete(id: string, actor: string | null): Promise<void> {
    const deleted = await this.repository.delete(id);
    if (!deleted) throw new NotFoundException('Inbound webhook not found');
    await this.invalidateRoleCache(id);
    await this.audit({
      action: 'webhook.deleted',
      entityId: id,
      actorId: actor,
    });
  }

  // ─── Developer documentation ────────────────────────────────────────────

  /**
   * Renders documentation for one webhook from its own live schema.
   *
   * Documentation generated from the schema cannot drift from validation,
   * because both read the same artefact: if a field is required, the table
   * says so because the validator would reject the payload without it.
   */
  async generateDocs(
    id: string,
    format: DocsFormat,
  ): Promise<{ filename: string; contentType: string; body: string }> {
    const webhook = await this.findById(id);
    const roles = await this.repository.findAllowedRoles(id);

    const baseUrl = this.baseUrl();

    const input: WebhookDocsInput = {
      id: webhook.id,
      name: webhook.name,
      slug: webhook.slug,
      schema: webhook.schema,
      acceptedOrigins: webhook.acceptedOrigins,
      requireSignature: webhook.requireSignature,
      rejectUnknownFields: webhook.rejectUnknownFields,
      isActive: webhook.isActive,
      createdAt: webhook.createdAt,
      allowedRoles: roles.map((r) => ({
        roleId: r.roleId,
        roleName: r.roleName,
      })),
      baseUrl,
    };

    if (format === 'openapi') {
      return {
        filename: `${webhook.slug}.openapi.json`,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify(renderOpenApi(input), null, 2),
      };
    }

    return {
      filename: `${webhook.slug}.md`,
      contentType: 'text/markdown; charset=utf-8',
      body: renderMarkdown(input),
    };
  }

  // ─── Role validation ────────────────────────────────────────────────────

  /**
   * Three checks, all before the webhook row exists:
   *  1. the roles exist
   *  2. they belong to a server the project can access — otherwise a role
   *     from an unrelated guild becomes a privilege-escalation path
   *  3. they are not bot-managed (warn only)
   */
  /**
   * `exempt` are the configured default reader roles: they may be granted even
   * when their server (the main one, for the executive role) is not one the
   * project can access. Every other role is checked against the project.
   */
  private async assertRolesGrantable(
    target: WebhookProjectTarget,
    roleIds: string[],
    exempt: Set<string> = new Set(),
  ): Promise<void> {
    const unique = Array.from(new Set(roleIds));
    const found = await this.repository.findExistingRoles(unique);

    const foundIds = new Set(found.map((r) => r.id));
    const unknown = unique.filter((id) => !foundIds.has(id));
    if (unknown.length > 0) {
      throw new BadRequestException(`Unknown role IDs: ${unknown.join(', ')}`);
    }

    const serverIds =
      target.kind === 'existing'
        ? await this.repository.findProjectServerIds(target.projectId)
        : target.serverIds;
    const projectServerIds = new Set(serverIds);
    const foreign = found.filter(
      (r) => !projectServerIds.has(r.serverId) && !exempt.has(r.id),
    );
    if (foreign.length > 0) {
      throw new BadRequestException(
        `These roles belong to servers this project cannot access: ${foreign
          .map((r) => `${r.name} (${r.id})`)
          .join(', ')}`,
      );
    }

    const managed = found.filter((r) => r.managed);
    if (managed.length > 0) {
      this.logger.warn(
        `Granting read access via bot-managed role(s): ${managed
          .map((r) => r.name)
          .join(', ')}. This is rarely intended.`,
      );
    }
  }

  // ─── Read access ────────────────────────────────────────────────────────

  /**
   * Returns the role IDs permitted to read this webhook, memoised in Redis.
   * The MEMBER's own roles are deliberately not cached — a cached membership
   * lets someone stripped of a role keep reading until the TTL expires.
   */
  async getAllowedRoleIdsCached(webhookId: string): Promise<string[]> {
    const key = `iwh:roles:${webhookId}`;
    const cached = await this.redisService.getJson<string[]>(key);
    if (cached) return cached;

    const roleIds = await this.repository.findAllowedRoleIds(webhookId);
    await this.redisService.setJson(key, roleIds, 300_000);
    return roleIds;
  }

  private async invalidateRoleCache(webhookId: string): Promise<void> {
    await this.redisService.delete(`iwh:roles:${webhookId}`);
  }

  async listReadableByMember(memberId: string): Promise<InboundWebhookRow[]> {
    return this.repository.listReadableByMember(memberId);
  }

  async listSubmissions(
    webhookId: string,
    filters: ListSubmissionsFilters,
    memberId: string,
    matchedViaRoleId: string | null,
  ) {
    const { rows, total } = await this.repository.listSubmissions(
      webhookId,
      filters,
    );

    await this.audit({
      action: 'submissions.read',
      entityId: webhookId,
      actorId: memberId,
      details: { count: rows.length, total, filters, matchedViaRoleId },
    });

    return {
      submissions: rows.map((r) => ({
        id: r.id,
        payload: r.payload,
        receivedAt: r.receivedAt.toISOString(),
        origin: r.origin,
      })),
      total,
      limit: filters.limit,
      offset: filters.offset,
    };
  }

  /** Project-key read: oldest first, keyset-paged, cursor opaque to the caller. */
  async listSubmissionsForProject(
    webhookId: string,
    projectId: string,
    f: { limit: number; cursor?: string; dateFrom?: Date; dateTo?: Date },
  ) {
    await this.findForCaller(webhookId, { kind: 'project', projectId });
    const cursor = f.cursor ? decodeCursor(f.cursor) : undefined;
    const found = await this.repository.listSubmissionsAfter(webhookId, {
      ...f,
      cursor,
    });
    const rows = found.slice(0, f.limit);
    const last = rows[rows.length - 1];
    const nextCursor =
      found.length > f.limit && last
        ? Buffer.from(
            JSON.stringify({ r: last.cursorAt, i: last.id }),
          ).toString('base64url')
        : null;

    await this.audit({
      action: 'submissions.read',
      entityId: webhookId,
      details: { count: rows.length, projectId, viaApiKey: true },
    });

    return {
      items: rows.map((r) => ({
        id: r.id,
        payload: r.payload,
        receivedAt: r.receivedAt.toISOString(),
        origin: r.origin,
      })),
      nextCursor,
    };
  }

  /** Project-key read of one submission; another project's webhook or submission is a 404. */
  async getSubmissionForProject(
    webhookId: string,
    submissionId: string,
    projectId: string,
  ) {
    await this.findForCaller(webhookId, { kind: 'project', projectId });
    const row = await this.repository.findSubmission(webhookId, submissionId);
    if (!row) throw new NotFoundException('Submission not found');

    await this.audit({
      action: 'submissions.read',
      entityId: webhookId,
      details: { submissionId, projectId, viaApiKey: true },
    });

    return {
      id: row.id,
      payload: row.payload,
      receivedAt: row.receivedAt.toISOString(),
      origin: row.origin,
    };
  }

  async getSubmission(
    webhookId: string,
    submissionId: string,
    memberId: string,
  ) {
    const row = await this.repository.findSubmission(webhookId, submissionId);
    if (!row) throw new NotFoundException('Submission not found');

    await this.audit({
      action: 'submissions.read',
      entityId: webhookId,
      actorId: memberId,
      details: { submissionId },
    });

    return {
      id: row.id,
      payload: row.payload,
      receivedAt: row.receivedAt.toISOString(),
      origin: row.origin,
      ipAddress: row.ipAddress,
      userAgent: row.userAgent,
    };
  }

  async auditReadDenied(webhookId: string, memberId: string): Promise<void> {
    await this.audit({
      action: 'read.denied',
      entityId: webhookId,
      actorId: memberId,
      severity: 'warning',
    });
  }

  // ─── Ingest ─────────────────────────────────────────────────────────────

  /**
   * The full check chain, in order. Each failure maps to a distinct status so
   * a caller can debug their integration without guessing.
   */
  async ingest(
    webhookId: string,
    body: Record<string, unknown>,
    ctx: IngestContext,
  ) {
    return this.withChecks(webhookId, ctx, (webhook) =>
      this.store(webhook, body, ctx),
    );
  }

  /**
   * Phase one of a file submission. The same checks as a submission, with the
   * body left unread until they pass; the signature covers the empty string,
   * as it does for a draft, because a multipart body is not signed.
   */
  async uploadFile(
    webhookId: string,
    req: Parameters<InboundWebhookFilesService['receive']>[1],
    ctx: IngestContext,
  ) {
    return this.withChecks(webhookId, ctx, async (webhook) => {
      await this.assertWithinRateLimit(webhook.id, ctx.projectId);
      return this.files.receive(webhook, req);
    });
  }

  /**
   * The check chain every write route shares: webhook exists for this project,
   * is active, origin, signature. `run` does the work after that. If it
   * throws, nothing was stored, so the signed request may be sent again.
   */
  private async withChecks<T>(
    webhookId: string,
    ctx: IngestContext,
    run: (webhook: InboundWebhookRow) => Promise<T>,
  ): Promise<T> {
    const webhook = this.assertOwned(
      await this.repository.findByIdWithSecret(webhookId),
      ctx.projectId,
    );
    if (!webhook.isActive) {
      throw new GoneException('This webhook is no longer active');
    }

    this.assertOriginAllowed(webhook, ctx.origin);
    const replayKey = await this.assertSignature(webhook, ctx);

    try {
      return await run(webhook);
    } catch (error) {
      if (replayKey) await this.redisService.delete(replayKey);
      throw error;
    }
  }

  /**
   * Layer 2 for one payload. Throws the 422 with every error, or returns the
   * accepted values and the files they reference.
   */
  private async checkPayload(
    webhook: InboundWebhookRow,
    payload: Record<string, unknown>,
    onlyStep?: string,
  ) {
    // The id column is a uuid: anything else cannot match a row, and asking
    // Postgres about it fails the whole request instead of the one field.
    const fileIds = [...new Set(collectFileIds(payload))].filter((id) =>
      isUUID(id),
    );
    const files = await this.loadFileMetas(fileIds);

    const result = validatePayload(webhook.schema, payload, {
      rejectUnknownFields: webhook.rejectUnknownFields,
      files,
      webhookId: webhook.id,
      onlyStep,
    });

    if (!result.ok) {
      const timedOut = result.errors.find((e) => e.code === 'PATTERN_TIMEOUT');
      if (timedOut) {
        // The stored pattern is the fault, not the caller: an admin has to fix it.
        this.logger.warn(
          `Pattern timed out on webhook ${webhook.id} at ${timedOut.path}`,
        );
      }
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: 'ValidationFailed',
        errors: result.errors,
      });
    }
    return result;
  }

  private async store(
    webhook: InboundWebhookRow,
    body: Record<string, unknown>,
    ctx: IngestContext,
  ) {
    await this.assertWithinRateLimit(webhook.id, ctx.projectId);
    const result = await this.checkPayload(webhook, body);
    // Refuse a bad link before anything is stored, so the caller sees why.
    const link = await this.resolveIdentityLink(webhook, result.value);

    const submission = await this.repository
      .insertSubmission({
        webhookId: webhook.id,
        projectId: webhook.projectId,
        payload: result.value,
        ipAddress: ctx.ipAddress,
        origin: ctx.origin,
        userAgent: ctx.userAgent,
        fileIds: result.fileIds,
        ...(link ? { onInsert: (tx) => this.applyIdentityLink(link, tx) } : {}),
      })
      .catch(rethrowFileLost);

    return this.received(webhook, submission, result.fileIds.length);
  }

  private async received(
    webhook: InboundWebhookRow,
    submission: { id: string; receivedAt: Date },
    fileCount: number,
    draftId?: string,
  ) {
    await this.audit({
      action: 'submission.received',
      entityId: webhook.id,
      // The actor is a project, not a member: audit_logs.actor_id is a member FK
      actorId: null,
      details: {
        projectId: webhook.projectId,
        submissionId: submission.id,
        fileCount,
        ...(draftId ? { draftId } : {}),
      },
    });

    return {
      id: submission.id,
      receivedAt: submission.receivedAt.toISOString(),
    };
  }

  // ─── Drafts (multi-step submissions) ────────────────────────────────────

  /** Opens a draft. Only a webhook with steps can have one. */
  async createDraft(webhookId: string, ctx: IngestContext) {
    return this.withChecks(webhookId, ctx, async (webhook) => {
      if (isFlatSchema(webhook.schema)) {
        throw new BadRequestException(
          'This webhook has no steps, so it has no drafts. Send the payload to /submit.',
        );
      }
      await this.assertWithinRateLimit(webhook.id, ctx.projectId);

      const ttlHours = this.configService.get<number>(
        'INBOUND_WEBHOOK_DRAFT_TTL_H',
        24,
      );
      const draft = await this.repository.insertDraft({
        webhookId: webhook.id,
        projectId: webhook.projectId,
        expiresAt: new Date(Date.now() + ttlHours * 3_600_000),
      });
      return {
        draftId: draft.id,
        expiresAt: draft.expiresAt.toISOString(),
      };
    });
  }

  /**
   * Validates one step and stores it. Only that step's active fields are
   * checked, but its conditions can read the steps already stored. Patching a
   * step again replaces it. Whatever else changed is rechecked at submit.
   */
  async patchDraftStep(
    webhookId: string,
    draftId: string,
    stepKey: string,
    body: Record<string, unknown>,
    ctx: IngestContext,
  ) {
    return this.withChecks(webhookId, ctx, async (webhook) => {
      await this.assertWithinRateLimit(webhook.id, ctx.projectId);
      const draft = await this.loadOpenDraft(webhook, draftId);

      const result = await this.checkPayload(
        webhook,
        { ...draft.data, [stepKey]: body },
        stepKey,
      );
      const value = result.value[stepKey] as
        Record<string, unknown> | undefined;

      const saved = await this.repository.saveDraftStep(
        draft.id,
        stepKey,
        value,
      );
      // Submitted or expired between the read and the write
      if (!saved) throw await this.draftClosedError(draft.id);
      await this.repository.attachFilesToDraft(
        result.fileIds,
        saved.id,
        saved.expiresAt,
      );

      return {
        draftId: saved.id,
        stepKey,
        completedSteps: saved.completedSteps,
        expiresAt: saved.expiresAt.toISOString(),
      };
    });
  }

  /** Validates everything accumulated so far and turns the draft into a submission. */
  async submitDraft(webhookId: string, draftId: string, ctx: IngestContext) {
    return this.withChecks(webhookId, ctx, async (webhook) => {
      await this.assertWithinRateLimit(webhook.id, ctx.projectId);
      const draft = await this.loadOpenDraft(webhook, draftId);

      // A step never sent is absent from the data, so its required fields
      // fail here, and a step whose condition is false is skipped.
      const result = await this.checkPayload(webhook, draft.data);
      const link = await this.resolveIdentityLink(webhook, result.value);

      try {
        const submission = await this.repository.insertSubmission({
          webhookId: webhook.id,
          projectId: webhook.projectId,
          draftId: draft.id,
          payload: result.value,
          ipAddress: ctx.ipAddress,
          origin: ctx.origin,
          userAgent: ctx.userAgent,
          fileIds: result.fileIds,
          ...(link
            ? { onInsert: (tx) => this.applyIdentityLink(link, tx) }
            : {}),
        });
        return await this.received(
          webhook,
          submission,
          result.fileIds.length,
          draft.id,
        );
      } catch (error) {
        if (error instanceof DraftNotOpenError) {
          throw await this.draftClosedError(draft.id);
        }
        return rethrowFileLost(error);
      }
    });
  }

  /**
   * A draft of another webhook is a 404, like an unknown id. One that is
   * already submitted is a 409; one that ran out of time is a 410.
   */
  private async loadOpenDraft(webhook: InboundWebhookRow, draftId: string) {
    const draft = isUUID(draftId)
      ? await this.repository.findDraft(draftId)
      : null;
    if (!draft || draft.webhookId !== webhook.id) {
      throw new NotFoundException('Draft not found');
    }
    if (draft.status === 'open' && draft.expiresAt.getTime() <= Date.now()) {
      await this.repository.expireDraft(draft.id);
    }
    if (draft.status === 'submitted') {
      throw new ConflictException('This draft has already been submitted');
    }
    if (draft.status === 'expired' || draft.expiresAt.getTime() <= Date.now()) {
      throw new GoneException('This draft has expired');
    }
    return draft;
  }

  /** Why a draft that was open a moment ago no longer accepts writes. */
  private async draftClosedError(draftId: string): Promise<HttpException> {
    const draft = await this.repository.findDraft(draftId);
    if (draft?.status === 'submitted') {
      return new ConflictException('This draft has already been submitted');
    }
    await this.repository.expireDraft(draftId);
    return new GoneException('This draft has expired');
  }

  /**
   * With an identity mapping, the submission must name a real member and a
   * valid, unclaimed username. Without one this does nothing.
   */
  private async resolveIdentityLink(
    webhook: InboundWebhookRow,
    payload: Record<string, unknown>,
  ): Promise<{ memberId: string; provider: string; handle: string } | null> {
    const mapping = webhook.identityMapping;
    if (!mapping) return null;

    const memberId = readPayloadPath(payload, mapping.memberIdField);
    const rawHandle = readPayloadPath(payload, mapping.handleField);
    if (typeof memberId !== 'string' || typeof rawHandle !== 'string') {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: 'ValidationFailed',
        errors: [
          {
            path: `${mapping.memberIdField}, ${mapping.handleField}`,
            code: 'IDENTITY_FIELDS_MISSING',
            message: 'Both the member id and the username are required.',
          },
        ],
      });
    }

    const handle = await this.identities.assertLinkable(
      memberId,
      mapping.provider,
      rawHandle,
    );
    return { memberId, provider: mapping.provider, handle };
  }

  private async applyIdentityLink(
    link: { memberId: string; provider: string; handle: string } | null,
    tx?: DrizzleTx,
  ): Promise<void> {
    if (link) {
      await this.identities.link(link.memberId, link.provider, link.handle, tx);
    }
  }

  private assertOriginAllowed(
    webhook: InboundWebhookRow,
    origin: string | undefined,
  ): void {
    if (webhook.acceptedOrigins.length === 0) return;
    if (!origin || !webhook.acceptedOrigins.includes(origin)) {
      throw new ForbiddenException(
        `Origin "${origin ?? 'none'}" is not permitted for this webhook`,
      );
    }
  }

  /** Returns the replay key it claimed, so a failed request can release it. */
  private async assertSignature(
    webhook: InboundWebhookRow & { signingSecretEnc: string },
    ctx: IngestContext,
  ): Promise<string | null> {
    if (!webhook.requireSignature) return null;

    if (!ctx.rawBody) {
      throw new BadRequestException(
        'Raw request body unavailable; cannot verify the signature',
      );
    }

    const secret = decryptSecret(
      webhook.signingSecretEnc,
      this.encryptionKey(),
    );
    const tolerance = this.configService.get<number>(
      'INBOUND_WEBHOOK_SIGNATURE_TOLERANCE_S',
      300,
    );

    const result = verifySignature({
      header: ctx.signatureHeader,
      secret,
      rawBody: ctx.rawBody,
      toleranceSeconds: tolerance,
    });

    if (!result.ok) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,
        error: 'InvalidSignature',
        reason: result.reason,
      });
    }

    // Replay protection: the same signature may be presented only once for as
    // long as it verifies. That is until t + tolerance, and t may itself be up
    // to `tolerance` ahead of our clock, hence a key that lives twice as long.
    //
    // Deliberately fails OPEN when Redis is unreachable. Treating "no answer"
    // as "already seen" would turn a cache blip into a total ingest outage,
    // which is a worse failure than briefly allowing a replay of an
    // already-authenticated request.
    const key = `${REPLAY_PREFIX}${webhook.id}:${result.parsed.signature}`;
    const state = await this.redisService.setIfAbsent(
      key,
      '1',
      tolerance * 2 * 1000,
    );
    if (state === 'exists') {
      throw new ConflictException('This request has already been processed');
    }
    if (state === 'unavailable') {
      this.logger.warn(
        `Replay protection skipped for webhook ${webhook.id}: Redis unavailable`,
      );
      return null;
    }
    return key;
  }

  private async assertWithinRateLimit(
    webhookId: string,
    projectId: string,
  ): Promise<void> {
    const limit = this.configService.get<number>(
      'INBOUND_WEBHOOK_RATE_LIMIT',
      120,
    );
    for (const scope of [`w:${webhookId}`, `p:${projectId}`]) {
      const key = `${RATE_PREFIX}${scope}:${Math.floor(Date.now() / 60_000)}`;
      const count = await this.redisService.incr(key);
      // RedisService.incr returns 0 when Redis did not answer; a real INCR
      // always returns >= 1. Skip the limit rather than reject, for the same
      // reason replay protection fails open.
      if (count === 0) return;
      if (count === 1) await this.redisService.expire(key, 120);
      if (count > limit) {
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            error: 'RateLimited',
            message: `Rate limit of ${limit} requests per minute exceeded`,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
  }

  private async loadFileMetas(ids: string[]): Promise<Map<string, FileMeta>> {
    const rows = await this.repository.findFilesByIds(ids);
    return new Map(
      rows.map((r) => [
        r.id,
        {
          id: r.id,
          webhookId: r.webhookId,
          mime: r.mime,
          sizeBytes: r.sizeBytes,
          status: r.status,
          expiresAt: r.expiresAt,
        },
      ]),
    );
  }

  // ─── Helpers ────────────────────────────────────────────────────────────

  /**
   * The externally reachable API root, prefix included.
   *
   * `app.baseUrl` is the host only — main.ts applies `app.apiPrefix` as a
   * global prefix separately, and strips it back off again for Swagger.
   * Documented URLs must carry it, or every example a developer copies 404s.
   */
  private baseUrl(): string {
    const host = (
      this.configService.get<string>('app.baseUrl') ?? 'http://localhost:3000'
    ).replace(/\/+$/, '');
    const prefix = (
      this.configService.get<string>('app.apiPrefix') ?? 'api'
    ).replace(/^\/+|\/+$/g, '');

    if (!prefix || host.endsWith(`/${prefix}`)) return host;
    return `${host}/${prefix}`;
  }

  // ─── Schema preview ─────────────────────────────────────────────────────

  /**
   * Checks a schema and renders its docs without saving anything, for the
   * admin editor. It runs the same `validateSchema` as `create`, so a preview
   * and a create can never disagree. What only exists once the webhook is
   * saved (its ID, its readers) is a placeholder.
   */
  previewSchema(dto: PreviewInboundWebhookSchemaDto): SchemaPreviewResult {
    const checked = validateSchema(dto.schema);
    if (!checked.ok) return { ok: false, errors: checked.errors };

    const schema = dto.schema as unknown as FormSchema;
    const input: WebhookDocsInput = {
      id: '<webhook-id>',
      name: dto.name?.trim() || 'Inbound webhook',
      slug: '<slug>',
      schema,
      acceptedOrigins: dto.acceptedOrigins ?? [],
      requireSignature: dto.requireSignature ?? true,
      rejectUnknownFields: dto.rejectUnknownFields ?? true,
      isActive: true,
      createdAt: new Date(),
      allowedRoles: [],
      baseUrl: this.baseUrl(),
    };

    return {
      ok: true,
      markdown: renderMarkdown(input),
      examplePayload: buildExamplePayload(schema),
    };
  }

  // ─── Settings ───────────────────────────────────────────────────────────

  /**
   * The reader roles a new webhook gets when its creator names none: the saved
   * setting, or the executive role while nothing has been saved.
   */
  async getDefaultReaderRoleIds(): Promise<string[]> {
    const row = await this.repository.getSettings();
    return row?.defaultReaderRoleIds ?? this.environmentDefaultReaders();
  }

  private environmentDefaultReaders(): string[] {
    const executive = this.configService.get<string>('discord.executiveRoleId');
    return executive ? [executive] : [];
  }

  async getSettings(): Promise<InboundWebhookSettingsView> {
    const row = await this.repository.getSettings();
    const stored = row?.defaultReaderRoleIds ?? null;
    const defaultReaderRoleIds = stored ?? this.environmentDefaultReaders();

    const found = new Map(
      (await this.repository.findExistingRoles(defaultReaderRoleIds)).map(
        (role) => [role.id, role],
      ),
    );

    return {
      defaultReaderRoleIds,
      defaultReaderRoles: defaultReaderRoleIds.flatMap((id) => {
        const role = found.get(id);
        return role
          ? [
              {
                id,
                name: role.name,
                serverId: role.serverId,
                serverName: role.serverName,
              },
            ]
          : [];
      }),
      source: stored === null ? 'environment' : 'settings',
      updatedAt: row?.updatedAt.toISOString() ?? null,
      updatedBy: row?.updatedBy ?? null,
    };
  }

  async updateSettings(
    defaultReaderRoleIds: string[],
    actor: string | null,
  ): Promise<InboundWebhookSettingsView> {
    const roleIds = [...new Set(defaultReaderRoleIds)];

    const known = new Set(
      (await this.repository.findExistingRoles(roleIds)).map((r) => r.id),
    );
    const unknown = roleIds.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new BadRequestException(`Unknown role IDs: ${unknown.join(', ')}`);
    }

    const previous = await this.getDefaultReaderRoleIds();
    await this.repository.upsertSettings(roleIds, actor);

    await this.audit({
      action: 'settings.updated',
      entityType: 'inbound_webhook_settings',
      entityId: 'settings',
      actorId: actor,
      details: { from: previous, to: roleIds },
    });

    return this.getSettings();
  }

  /**
   * The readers a new webhook is created with: exactly the roles the creator
   * named, or the defaults when it named none. A default that no longer exists
   * is skipped. Either way at least one role must remain.
   */
  private async resolveReaderRoles(
    target: WebhookProjectTarget,
    requested: string[] | undefined,
  ): Promise<string[]> {
    const defaults = await this.getDefaultReaderRoleIds();

    if (requested !== undefined) {
      const roleIds = [...new Set(requested)];
      if (roleIds.length === 0) throw this.noReaders();
      await this.assertRolesGrantable(target, roleIds, new Set(defaults));
      return roleIds;
    }

    const existing = new Set(
      (await this.repository.findExistingRoles(defaults)).map((r) => r.id),
    );
    const usable = defaults.filter((id) => existing.has(id));
    if (usable.length === 0) throw this.noReaders();
    return usable;
  }

  private noReaders(): BadRequestException {
    return new BadRequestException(
      'At least one reader role is required: name one, or configure default reader roles in the inbound webhook settings.',
    );
  }

  private encryptionKey(): string {
    const key = this.configService.get<string>(
      'app.inboundWebhookEncryptionKey',
    );
    if (!key) {
      throw new InternalServerErrorException({
        code: 'ENCRYPTION_KEY_MISSING',
        message: 'INBOUND_WEBHOOK_ENCRYPTION_KEY is not configured',
      });
    }
    return key;
  }

  private assertValidSchema(raw: unknown, caller: WebhookCaller): FormSchema {
    const result = validateSchema(raw);
    if (!result.ok) {
      if (caller.kind === 'project') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'InvalidSchema',
          errors: result.errors,
        });
      }
      throw new BadRequestException({
        statusCode: 400,
        error: 'InvalidSchema',
        errors: result.errors,
      });
    }
    return raw as FormSchema;
  }

  private async audit(entry: {
    action: string;
    entityType?: string;
    entityId: string;
    actorId?: string | null;
    details?: Record<string, unknown>;
    severity?: 'info' | 'warning' | 'error';
  }): Promise<void> {
    try {
      await this.auditRepository.insert({
        actionType: 'webhook',
        action: entry.action,
        entityType: entry.entityType ?? 'inbound_webhook',
        entityId: entry.entityId,
        actorId: entry.actorId ?? null,
        details: entry.details ?? null,
        severity: entry.severity ?? 'info',
      });
    } catch (error: unknown) {
      // Auditing must never break the request it is recording.
      this.logger.warn(
        `Failed to write audit entry ${entry.action}: ${String(error)}`,
      );
    }
  }
}

/**
 * A file passed validation but was taken by another submission, or swept,
 * before this one committed. The transaction rolled back, so nothing was
 * stored and the draft, if any, is still open.
 */
function rethrowFileLost(error: unknown): never {
  if (error instanceof FileNotPendingError) {
    throw new UnprocessableEntityException({
      statusCode: 422,
      error: 'ValidationFailed',
      errors: [
        {
          path: '',
          code: 'FILE_ALREADY_USED',
          message:
            'A file was attached to another submission or has expired; upload it again',
        },
      ],
    });
  }
  throw error;
}

/** Walks a payload collecting every `{ fileId }` reference, at any depth. */
function collectFileIds(value: unknown, acc: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectFileIds(item, acc);
    return acc;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.fileId === 'string') {
      acc.push(record.fileId);
      return acc;
    }
    for (const v of Object.values(record)) collectFileIds(v, acc);
  }
  return acc;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeCursor(raw: string): SubmissionCursor {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      r?: unknown;
      i?: unknown;
    };
    if (
      typeof c.r === 'string' &&
      typeof c.i === 'string' &&
      UUID.test(c.i) &&
      !Number.isNaN(Date.parse(c.r))
    ) {
      return { r: c.r, i: c.i };
    }
  } catch {
    // fall through
  }
  throw new BadRequestException('Invalid cursor');
}
