import { describe, expect, it } from 'vitest';
import { HOST_CONTRACTS, hostContractProvider } from '../src/platform/pluginRuntime/hostContracts';

const IM = 'official.integration-manager', WC = 'official.workspace-connector', CA = 'official.chat-archive';
const legacyOwners = [{ pluginId: IM }, { pluginId: WC }];

describe('host contracts', () => {
  it('finds the one plugin that declares a contract, whatever its id', () => {
    const manifests = [{ pluginId: 'vendor.registrar', hostContracts: [{ contract: HOST_CONTRACTS.workspaceRegistration }] }, { pluginId: IM }];
    expect(hostContractProvider(manifests, HOST_CONTRACTS.workspaceRegistration, legacyOwners)).toEqual({ pluginId: 'vendor.registrar', declared: true });
  });

  it('fails closed when two plugins declare the same contract', () => {
    const manifests = [
      { pluginId: 'a.one', hostContracts: [{ contract: HOST_CONTRACTS.chatArchiveAccess, serviceId: 'a.one.access.v1' }] },
      { pluginId: 'b.two', hostContracts: [{ contract: HOST_CONTRACTS.chatArchiveAccess, serviceId: 'b.two.access.v1' }] },
      { pluginId: CA }
    ];
    expect(hostContractProvider(manifests, HOST_CONTRACTS.chatArchiveAccess, [{ pluginId: CA, serviceId: `${CA}.access.v1` }])).toBeUndefined();
  });

  it('lets a higher priority win when several plugins declare a contract', () => {
    const manifests = [
      { pluginId: WC, hostContracts: [{ contract: HOST_CONTRACTS.workspaceRegistration }] },
      { pluginId: IM, hostContracts: [{ contract: HOST_CONTRACTS.workspaceRegistration, priority: 10 }] }
    ];
    expect(hostContractProvider(manifests, HOST_CONTRACTS.workspaceRegistration)).toEqual({ pluginId: IM, declared: true });
    expect(hostContractProvider([manifests[0]!], HOST_CONTRACTS.workspaceRegistration)).toEqual({ pluginId: WC, declared: true });
  });

  it('falls back to the first loaded legacy plugin while nothing declares the contract', () => {
    expect(hostContractProvider([{ pluginId: WC }, { pluginId: IM }], HOST_CONTRACTS.workspaceRegistration, legacyOwners)).toEqual({ pluginId: IM, declared: false });
    expect(hostContractProvider([{ pluginId: WC }], HOST_CONTRACTS.workspaceRegistration, legacyOwners)).toEqual({ pluginId: WC, declared: false });
    expect(hostContractProvider([], HOST_CONTRACTS.workspaceRegistration, legacyOwners)).toBeUndefined();
  });
});

describe('workflow caller contract', () => {
  it('names the contract per source and resolves a declaring plugin', async () => {
    const { hostContractProvider, workflowCallerContract } = await import('../src/platform/pluginRuntime/hostContracts');
    expect(workflowCallerContract('poll_outcome')).toBe('host.workflow-caller.poll-outcome.v1');
    expect(workflowCallerContract('assistant')).toBe('host.workflow-caller.assistant.v1');
    expect(hostContractProvider([{ pluginId: 'vendor.polls', hostContracts: [{ contract: 'host.workflow-caller.poll-outcome.v1' }] }],
      workflowCallerContract('poll_outcome'))?.pluginId).toBe('vendor.polls');
  });
});
