'use client';

import { PROJECT_SCOPES, type ProjectScope } from '@/features/projects/types';
import { McCheckbox } from '@/shared/components/ui/mc-checkbox';

interface ScopeSelectorProps {
  selected: ProjectScope[];
  onChange: (selected: ProjectScope[]) => void;
  disabled?: boolean;
}

const SCOPE_LABELS: Record<ProjectScope, string> = {
  read_members: 'Read members',
  check_permissions: 'Check permissions',
  read_inbound_submissions: 'Read inbound submissions',
  manage_inbound_webhooks: 'Manage inbound webhooks',
  manage_roles: 'Manage roles',
  manage_channels: 'Manage channels',
  manage_events: 'Manage events',
  verify_identities: 'Verify identities',
};

const SCOPE_HINTS: Record<ProjectScope, string> = {
  read_members: 'Read membership and profile data',
  check_permissions: 'Ask whether a member can perform an operation',
  read_inbound_submissions: "Pull the project's inbound webhook submissions",
  manage_inbound_webhooks: 'Create and manage inbound webhooks for the project',
  manage_roles: 'Create roles and grant or remove them for members',
  manage_channels: 'Create and configure Discord channels for the project',
  manage_events: 'Create and manage scheduled Discord events',
  verify_identities: 'Save account links the project proved the member owns',
};

function ScopeSelector({ selected, onChange, disabled = false }: ScopeSelectorProps) {
  function toggle(scope: ProjectScope) {
    const isSelected = selected.includes(scope);
    onChange(isSelected ? selected.filter((s) => s !== scope) : [...selected, scope]);
  }

  return (
    <fieldset disabled={disabled} className="flex flex-col gap-2">
      <legend className="sr-only">Scopes</legend>
      {PROJECT_SCOPES.map((scope) => {
        const checked = selected.includes(scope);
        return (
          <McCheckbox
            key={scope}
            checked={checked}
            disabled={disabled}
            onCheckedChange={() => toggle(scope)}
            text={SCOPE_LABELS[scope]}
            supportText={SCOPE_HINTS[scope]}
            className="w-full rounded-lg border border-border bg-card p-3 transition-colors select-none hover:bg-muted"
          />
        );
      })}
    </fieldset>
  );
}

export { ScopeSelector, type ScopeSelectorProps };
