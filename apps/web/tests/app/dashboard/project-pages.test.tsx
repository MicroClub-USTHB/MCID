import type { ReactNode } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { server } from '../../setup';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

import { ProjectAccessView } from '@/app/dashboard/projects/[id]/access/access-view';
import { ProjectDetailView } from '@/app/dashboard/projects/[id]/project-detail-view';

const API_URL = 'http://localhost:3000/api';

const project = {
  id: 'proj_1',
  name: 'Website',
  description: null,
  isInternal: false,
  webhookUrl: null,
  redirectUri: null,
  apiKeyPrefix: 'pk_abc',
  apiKeyCreatedAt: '2026-08-01T10:00:00.000Z',
  apiKeyLastUsedAt: null,
  isActive: true,
  createdAt: '2026-08-01T10:00:00.000Z',
  updatedAt: '2026-08-01T10:00:00.000Z',
};

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  server.use(
    http.get(`${API_URL}/admin/projects/proj_1`, () => HttpResponse.json(project)),
    http.get(`${API_URL}/admin/projects/proj_1/clients`, () => HttpResponse.json([])),
    http.get(`${API_URL}/admin/projects/proj_1/api-key`, () =>
      HttpResponse.json({
        projectId: 'proj_1',
        projectName: 'Website',
        apiKeyPrefix: 'pk_abc',
        apiKeyCreatedAt: '2026-08-01T10:00:00.000Z',
        apiKeyLastUsedAt: null,
        isActive: true,
      })
    ),
    http.get(`${API_URL}/servers`, () => HttpResponse.json([])),
    http.get(`${API_URL}/admin/projects/access/matrix`, () => HttpResponse.json([])),
    http.get(`${API_URL}/admin/projects/access/audit`, () => HttpResponse.json([]))
  );
});

describe('project pages', () => {
  it('keeps the key and settings on the project page, without server access', async () => {
    render(<ProjectDetailView id="proj_1" />, { wrapper });

    expect(await screen.findByRole('heading', { name: 'Website' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'API key' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Redirect URIs' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Server access' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Access audit log' })).toBeNull();
  });

  it('lists client redirect URIs and adds another URI to that client', async () => {
    let saved: unknown = null;
    const client = {
      clientId: 'mc_cl_web',
      projectId: 'proj_1',
      name: 'Website web',
      kind: 'web',
      authMethod: 'client_secret_basic',
      secretPrefix: 'mc_cs_abc12345',
      secretCreatedAt: '2026-08-01T10:00:00.000Z',
      secretLastUsedAt: null,
      postLogoutRedirectUris: [],
      backchannelLogoutUri: null,
      isActive: true,
      createdAt: '2026-08-01T10:00:00.000Z',
      updatedAt: '2026-08-01T10:00:00.000Z',
      redirectUris: ['https://a.test/cb', 'https://b.test/cb'],
    };
    server.use(
      http.get(`${API_URL}/admin/projects/proj_1/clients`, () =>
        HttpResponse.json([client])
      ),
      http.post(
        `${API_URL}/admin/projects/proj_1/clients/:clientId/redirect-uris`,
        async ({ request }) => {
          saved = await request.json();
          return HttpResponse.json(client);
        }
      )
    );
    render(<ProjectDetailView id="proj_1" />, { wrapper });

    expect(await screen.findByText('https://a.test/cb')).toBeInTheDocument();
    expect(screen.getByText('https://b.test/cb')).toBeInTheDocument();

    await userEvent.type(
      screen.getByLabelText('Redirect URI for Website web'),
      'https://c.test/cb'
    );
    await userEvent.click(screen.getByRole('button', { name: 'Add URI' }));

    await waitFor(() => expect(saved).toEqual({ uri: 'https://c.test/cb' }));
  });

  it('has no back button; the sidebar and breadcrumbs lead back to the list', async () => {
    render(<ProjectDetailView id="proj_1" />, { wrapper });

    await screen.findByRole('heading', { name: 'Website' });
    expect(screen.queryByRole('button', { name: 'Projects' })).toBeNull();
  });

  it('gives server access and its audit log their own page', async () => {
    render(<ProjectAccessView projectId="proj_1" />, { wrapper });

    expect(await screen.findByRole('heading', { name: 'Server access' })).toBeInTheDocument();
    expect(await screen.findByText('Website')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Access audit log' })).toBeInTheDocument();
  });
});
