import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { navIcon } from './NavigationIcon';
import { SymbolicIcon } from './SymbolicIcon';

describe('Console navigation', () => {
  it('distinguishes workspace destinations and every visible section in a workspace', () => {
    vi.stubGlobal('React', React);
    try {
      const workspaces = (['activity','messages','bot','whatsapp','extension','devices','settings'] as const).map(navIcon);
      const pages = (['operator-notifications','work-queues','operator-history','crews','scopes','primary-device',
        'whatsapp-accounts-providers','dovecote','installed-plugins','ai-routing','group-control-traffic',
        'message-formats','language-packs','platform-language','platform-messages'] as const)
        .map(name => <SymbolicIcon key={name} name={name} />);
      const paths = [...workspaces, ...pages].map(icon => renderToStaticMarkup(<>{icon}</>).split('<path').slice(1).join(''));
      expect(paths.every(Boolean)).toBe(true);
      expect(new Set(paths).size).toBe(paths.length);
      expect(renderToStaticMarkup(<>{navIcon('whatsapp-qr')}</>)).toContain('data-symbolic="qr-code"');
    } finally { vi.unstubAllGlobals(); }
  });
});
