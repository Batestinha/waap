/** Deployment-specific archive and registration settings. */
export interface TopomareBindingRoles {
  registrationSender: boolean;
  chatArchiveScopeIds: string[];
}

export function topomareBindingRoles(value: (key: string) => string): TopomareBindingRoles {
  return {
    registrationSender: Boolean(value('TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE') || value('WORKSPACE_CONNECTOR_INSTALLATION_ID')),
    chatArchiveScopeIds: value('TOPOMARE_CHATARCHIVE_MODE') === 'active'
      ? value('TOPOMARE_CHATARCHIVE_SCOPE_IDS').split(',').map((id) => id.trim()).filter(Boolean) : []
  };
}
