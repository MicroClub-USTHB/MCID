'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { projectKeys } from '@/features/projects/api/keys';
import {
  createProject,
  createClient,
  updateClient,
  deactivateClient,
  rotateClientSecret,
  addClientRedirectUri,
  removeClientRedirectUri,
  deactivateProject,
  deleteProject,
  reactivateProject,
  regenerateApiKey,
  revokeServerAccess,
  setServerAccess,
  updateProject,
  updateRedirectUri,
} from '@/features/projects/api/service';
import type {
  CreateProjectPayload,
  SetServerAccessPayload,
  UpdateProjectPayload,
  CreateClientPayload,
  UpdateClientPayload,
} from '@/features/projects/types';

export function useCreateProjectMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (payload: CreateProjectPayload) => createProject(payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.all });
    },
  });
}

export function useUpdateProjectMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: UpdateProjectPayload }) =>
      updateProject(id, payload),
    onSuccess: (_response, { id }) => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.detail(id) });
      void queryClient.invalidateQueries({ queryKey: projectKeys.lists() });
    },
  });
}

export function useDeleteProjectMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => deleteProject(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.all });
    },
  });
}

/** Deactivates the ENTIRE project — blocks all of its API access, not just its key. */
export function useDeactivateProjectMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => deactivateProject(id),
    onSuccess: (_response, id) => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.detail(id) });
      void queryClient.invalidateQueries({ queryKey: projectKeys.apiKey(id) });
      void queryClient.invalidateQueries({ queryKey: projectKeys.lists() });
    },
  });
}

/** Reactivates a deactivated project. */
export function useReactivateProjectMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => reactivateProject(id),
    onSuccess: (_response, id) => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.detail(id) });
      void queryClient.invalidateQueries({ queryKey: projectKeys.apiKey(id) });
      void queryClient.invalidateQueries({ queryKey: projectKeys.lists() });
    },
  });
}

export function useRegenerateApiKeyMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => regenerateApiKey(id),
    onSuccess: (_response, id) => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.detail(id) });
      void queryClient.invalidateQueries({ queryKey: projectKeys.apiKey(id) });
    },
  });
}

export function useUpdateRedirectUriMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, redirectUri }: { id: string; redirectUri: string }) =>
      updateRedirectUri(id, redirectUri),
    // Returned so the mutation stays pending until the refetch lands: the next add builds on the stored list.
    onSuccess: (_response, { id }) =>
      queryClient.invalidateQueries({ queryKey: projectKeys.detail(id) }),
  });
}

export function useCreateClientMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: CreateClientPayload) => createClient(projectId, payload),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: projectKeys.clients(projectId) }),
  });
}

export function useUpdateClientMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ clientId, payload }: { clientId: string; payload: UpdateClientPayload }) =>
      updateClient(projectId, clientId, payload),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: projectKeys.clients(projectId) }),
  });
}

export function useDeactivateClientMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (clientId: string) => deactivateClient(projectId, clientId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: projectKeys.clients(projectId) }),
  });
}

export function useRotateClientSecretMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (clientId: string) => rotateClientSecret(projectId, clientId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: projectKeys.clients(projectId) }),
  });
}

export function useAddClientRedirectUriMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ clientId, uri }: { clientId: string; uri: string }) =>
      addClientRedirectUri(projectId, clientId, uri),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: projectKeys.clients(projectId) }),
  });
}

export function useRemoveClientRedirectUriMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ clientId, uri }: { clientId: string; uri: string }) =>
      removeClientRedirectUri(projectId, clientId, uri),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: projectKeys.clients(projectId) }),
  });
}

export function useSetServerAccessMutation(projectId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ serverId, payload }: { serverId: string; payload: SetServerAccessPayload }) =>
      setServerAccess(projectId, serverId, payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.accessMatrix({ projectId }) });
      void queryClient.invalidateQueries({ queryKey: projectKeys.accessAudit({ projectId }) });
    },
  });
}

export function useRevokeServerAccessMutation(projectId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (serverId: string) => revokeServerAccess(projectId, serverId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.accessMatrix({ projectId }) });
      void queryClient.invalidateQueries({ queryKey: projectKeys.accessAudit({ projectId }) });
    },
  });
}
