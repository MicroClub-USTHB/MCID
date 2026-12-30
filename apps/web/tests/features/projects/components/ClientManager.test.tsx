import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ClientManager } from '@/features/projects/components/ClientManager';

vi.mock('@/features/projects/api/queries', () => ({
  useClientsQuery: () => ({
    isPending: false,
    isError: false,
    data: [
      {
        clientId: 'mc_cl_test',
        projectId: 'project-1',
        name: 'Events web',
        kind: 'web',
        authMethod: 'client_secret_basic',
        secretPrefix: 'mc_cs_12345678',
        secretCreatedAt: null,
        secretLastUsedAt: null,
        postLogoutRedirectUris: [],
        backchannelLogoutUri: null,
        isActive: true,
        createdAt: '',
        updatedAt: '',
        redirectUris: ['https://events.example/callback'],
      },
    ],
  }),
}));

vi.mock('@/features/projects/api/mutations', () => {
  const mutation = () => ({ isPending: false, isError: false, mutate: vi.fn() });
  return {
    useAddClientRedirectUriMutation: mutation,
    useCreateClientMutation: mutation,
    useDeactivateClientMutation: mutation,
    useRemoveClientRedirectUriMutation: mutation,
    useRotateClientSecretMutation: mutation,
    useUpdateClientMutation: mutation,
  };
});

vi.mock('@/shared/lib/use-access', () => ({ useCan: () => true }));

describe('ClientManager', () => {
  it('shows client kind, auth method and registered redirect URI', () => {
    render(<ClientManager projectId="project-1" />);
    expect(screen.getByRole('textbox', { name: 'Name for Events web' })).toHaveValue('Events web');
    expect(screen.getByText(/web · client_secret_basic · Active/)).toBeInTheDocument();
    expect(screen.getByText('https://events.example/callback')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rotate secret' })).toBeInTheDocument();
  });
});
