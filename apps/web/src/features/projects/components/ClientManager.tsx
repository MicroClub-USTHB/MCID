'use client';

import { useState, type FormEvent } from 'react';
import {
  useAddClientRedirectUriMutation,
  useCreateClientMutation,
  useDeactivateClientMutation,
  useRemoveClientRedirectUriMutation,
  useRotateClientSecretMutation,
  useUpdateClientMutation,
} from '@/features/projects/api/mutations';
import { useClientsQuery } from '@/features/projects/api/queries';
import type { ClientDto, ClientKind } from '@/features/projects/types';
import { useCan } from '@/shared/lib/use-access';
import { McButton } from '@/shared/components/ui/mc-button';
import { McInput } from '@/shared/components/ui/mc-input';

const KINDS: ClientKind[] = ['web', 'spa', 'native', 'service'];

export function ClientManager({ projectId }: { projectId: string }) {
  const query = useClientsQuery(projectId);
  const canWrite = useCan('projects', 'write');
  const canRotate = useCan('project_keys', 'write');
  const createMutation = useCreateClientMutation(projectId);
  const updateMutation = useUpdateClientMutation(projectId);
  const deactivateMutation = useDeactivateClientMutation(projectId);
  const rotateMutation = useRotateClientSecretMutation(projectId);
  const addUriMutation = useAddClientRedirectUriMutation(projectId);
  const removeUriMutation = useRemoveClientRedirectUriMutation(projectId);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<ClientKind>('web');
  const [uriDrafts, setUriDrafts] = useState<Record<string, string>>({});
  const [names, setNames] = useState<Record<string, string>>({});
  const [secret, setSecret] = useState<string | null>(null);
  const [message, setMessage] = useState('');

  function create(event: FormEvent) {
    event.preventDefault();
    createMutation.mutate(
      { name: name.trim(), kind },
      {
        onSuccess: (result) => {
          setName('');
          setMessage('Client created. Copy the secret now; it cannot be retrieved later.');
          setSecret(result.data.clientSecret ?? null);
        },
      }
    );
  }

  function addUri(event: FormEvent, client: ClientDto) {
    event.preventDefault();
    const uri = (uriDrafts[client.clientId] ?? '').trim();
    if (!uri) return;
    addUriMutation.mutate(
      { clientId: client.clientId, uri },
      {
        onSuccess: () => {
          setUriDrafts((current) => ({ ...current, [client.clientId]: '' }));
          setMessage('Redirect URI added.');
        },
      }
    );
  }

  return (
    <section
      className="flex flex-col gap-4 rounded-lg border border-border bg-card p-5 shadow-sm"
      aria-labelledby="clients-heading"
    >
      <div>
        <h2 id="clients-heading" className="paragraph-md font-semibold text-foreground">
          Clients
        </h2>
        <p className="paragraph-xs text-muted-foreground">
          Each client has its own authentication method and exact redirect URI list.
        </p>
      </div>
      {canWrite ? (
        <form onSubmit={create} className="grid gap-2 sm:grid-cols-[1fr_10rem_auto]">
          <McInput
            aria-label="Client name"
            placeholder="Events web"
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            maxLength={255}
          />
          <select
            aria-label="Client kind"
            className="rounded-md border border-border bg-background px-3 text-sm"
            value={kind}
            onChange={(event) => setKind(event.target.value as ClientKind)}
          >
            {KINDS.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
          <McButton type="submit" disabled={createMutation.isPending || name.trim().length === 0}>
            Create client
          </McButton>
        </form>
      ) : null}
      {message ? (
        <p role="status" className="paragraph-xs text-foreground">
          {message}
        </p>
      ) : null}
      {createMutation.isError ||
      updateMutation.isError ||
      deactivateMutation.isError ||
      rotateMutation.isError ||
      addUriMutation.isError ||
      removeUriMutation.isError ? (
        <p role="alert" className="paragraph-xs text-error">
          The client change failed. Check the client details and try again.
        </p>
      ) : null}
      {secret ? (
        <div className="rounded-md border border-warning p-3">
          <p className="paragraph-xs">Copy this client secret now. It will not be shown again.</p>
          <code className="break-all text-xs">{secret}</code>
          <McButton type="button" variant="tertiary" size="sm" onClick={() => setSecret(null)}>
            Dismiss
          </McButton>
        </div>
      ) : null}
      {query.isPending ? (
        <p className="paragraph-sm text-muted-foreground">Loading clients...</p>
      ) : null}
      {query.isError ? (
        <p role="alert" className="paragraph-sm text-error">
          Failed to load clients.
        </p>
      ) : null}
      {query.data?.length === 0 ? (
        <p className="paragraph-sm text-muted-foreground">No clients registered.</p>
      ) : null}
      <div className="flex flex-col gap-3">
        {query.data?.map((client) => (
          <article
            key={client.clientId}
            className="flex flex-col gap-3 rounded-md border border-border p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                {canWrite ? (
                  <div className="flex gap-2">
                    <McInput
                      aria-label={`Name for ${client.name}`}
                      value={names[client.clientId] ?? client.name}
                      onChange={(event) =>
                        setNames((current) => ({
                          ...current,
                          [client.clientId]: event.target.value,
                        }))
                      }
                      maxLength={255}
                    />
                    <McButton
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={
                        updateMutation.isPending || !(names[client.clientId] ?? client.name).trim()
                      }
                      onClick={() =>
                        updateMutation.mutate(
                          {
                            clientId: client.clientId,
                            payload: { name: (names[client.clientId] ?? client.name).trim() },
                          },
                          { onSuccess: () => setMessage('Client updated.') }
                        )
                      }
                    >
                      Save
                    </McButton>
                  </div>
                ) : (
                  <p className="paragraph-sm font-medium">{client.name}</p>
                )}
                {canWrite ? (
                  <select
                    aria-label={`Kind for ${client.name}`}
                    className="mt-2 rounded-md border border-border bg-background px-2 py-1 text-xs"
                    value={client.kind}
                    onChange={(event) =>
                      updateMutation.mutate(
                        {
                          clientId: client.clientId,
                          payload: { kind: event.target.value as ClientKind },
                        },
                        {
                          onSuccess: (result) => {
                            setMessage('Client updated.');
                            setSecret(result.data.clientSecret ?? null);
                          },
                        }
                      )
                    }
                  >
                    {KINDS.map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                ) : null}
                <p className="paragraph-xs text-muted-foreground">
                  {client.clientId} · {client.kind} · {client.authMethod} ·{' '}
                  {client.isActive ? 'Active' : 'Inactive'}
                </p>
              </div>
              {canWrite ? (
                <div className="flex flex-wrap gap-2">
                  {client.isActive ? (
                    <McButton
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={deactivateMutation.isPending}
                      onClick={() =>
                        deactivateMutation.mutate(client.clientId, {
                          onSuccess: () => setMessage('Client deactivated.'),
                        })
                      }
                    >
                      Deactivate
                    </McButton>
                  ) : null}
                  {client.authMethod === 'client_secret_basic' && canRotate ? (
                    <McButton
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={rotateMutation.isPending}
                      onClick={() =>
                        rotateMutation.mutate(client.clientId, {
                          onSuccess: (result) => {
                            setSecret(result.data.clientSecret ?? null);
                            setMessage(
                              'Secret rotated. Copy it now; it cannot be retrieved later.'
                            );
                          },
                        })
                      }
                    >
                      Rotate secret
                    </McButton>
                  ) : null}
                </div>
              ) : null}
            </div>
            <p className="paragraph-xs text-muted-foreground">
              Authentication: {client.authMethod}. Secret prefix: {client.secretPrefix ?? 'none'}.
            </p>
            {canWrite ? (
              <form onSubmit={(event) => addUri(event, client)} className="flex gap-2">
                <McInput
                  aria-label={`Redirect URI for ${client.name}`}
                  placeholder="https://app.example.com/callback"
                  value={uriDrafts[client.clientId] ?? ''}
                  onChange={(event) =>
                    setUriDrafts((current) => ({
                      ...current,
                      [client.clientId]: event.target.value,
                    }))
                  }
                />
                <McButton
                  type="submit"
                  variant="secondary"
                  size="sm"
                  disabled={addUriMutation.isPending}
                >
                  Add URI
                </McButton>
              </form>
            ) : null}
            {client.redirectUris.length ? (
              <ul className="flex flex-col gap-1">
                {client.redirectUris.map((uri) => (
                  <li key={uri} className="flex items-center justify-between gap-2 text-xs">
                    <code className="break-all">{uri}</code>
                    {canWrite ? (
                      <McButton
                        type="button"
                        variant="tertiary"
                        size="sm"
                        disabled={removeUriMutation.isPending}
                        onClick={() =>
                          removeUriMutation.mutate(
                            { clientId: client.clientId, uri },
                            { onSuccess: () => setMessage('Redirect URI removed.') }
                          )
                        }
                      >
                        Remove
                      </McButton>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="paragraph-xs text-muted-foreground">No redirect URIs.</p>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
