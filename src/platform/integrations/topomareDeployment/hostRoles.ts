/**
 * Platform roles a bot holds for the Topomare deployment, read from its runtime settings (env file and/or
 * RuntimeBindingConfig row). A bot sends Topomare sign-in codes when its login-code receiver is configured
 * (the bearer file only the sender gets); it serves the members' archive website for the listed scopes.
 */
export interface TopomareBindingRoles {
  sendsLoginCodes: boolean;
  registrationSender: boolean;
  chatArchiveScopeIds: string[];
}

export function topomareBindingRoles(value: (key: string) => string): TopomareBindingRoles {
  return {
    sendsLoginCodes: value('TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE') !== '',
    registrationSender: Boolean(value('TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE') || value('WORKSPACE_CONNECTOR_INSTALLATION_ID')),
    chatArchiveScopeIds: value('TOPOMARE_CHATARCHIVE_MODE') === 'active'
      ? value('TOPOMARE_CHATARCHIVE_SCOPE_IDS').split(',').map((id) => id.trim()).filter(Boolean) : []
  };
}
