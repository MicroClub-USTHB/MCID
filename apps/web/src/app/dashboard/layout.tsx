import type { Metadata } from 'next';

import { ProtectedRoute } from '@/features/auth/components/ProtectedRoute';
import { DashboardShell } from '@/shared/components/layout/dashboard-shell';
import { RequireAccess } from '@/shared/components/layout/require-access';

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <ProtectedRoute>
      <DashboardShell>
        <RequireAccess>{children}</RequireAccess>
      </DashboardShell>
    </ProtectedRoute>
  );
}
