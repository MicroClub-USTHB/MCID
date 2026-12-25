import { describe, expect, it } from 'vitest';

import { metadata as callbackMetadata } from '@/app/(auth)/callback/page';
import { metadata as loginMetadata } from '@/app/(auth)/login/page';
import { metadata as dashboardMetadata } from '@/app/dashboard/layout';
import robots from '@/app/robots';

describe('robots route', () => {
  it('allows public crawling and points to the configured sitemap', () => {
    expect(robots()).toEqual({
      rules: { userAgent: '*', allow: '/' },
      sitemap: 'http://localhost:3002/sitemap.xml',
    });
  });
});

describe('private page metadata', () => {
  const noIndex = { index: false, follow: false };

  it('prevents indexing the login page', () => {
    expect(loginMetadata.robots).toEqual(noIndex);
  });

  it('prevents indexing the callback page', () => {
    expect(callbackMetadata.robots).toEqual(noIndex);
  });

  it('prevents indexing the dashboard', () => {
    expect(dashboardMetadata.robots).toEqual(noIndex);
  });
});
