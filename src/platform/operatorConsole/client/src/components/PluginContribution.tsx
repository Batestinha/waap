import type { ReactNode } from 'react';
import { Tag } from '@m3/ui';
import { Puzzle } from 'lucide-react';

/** The console identifies contributions using the name supplied by the host. */
export function PluginAttribution({ name }: { name: string }) {
  return <Tag className="plugin-attribution" title={`Added by ${name}`}>
    <Puzzle size={11} aria-hidden /> <span>{name}</span>
  </Tag>;
}

export function PluginContribution({ name, title, children }: { name: string; title?: string; children: ReactNode }) {
  return <section className="plugin-contribution plugin-frame" aria-label={title ? `${title} by ${name}` : `Added by ${name}`}>
    <header className="plugin-contribution-header">
      {title && <strong>{title}</strong>}
      <PluginAttribution name={name} />
    </header>
    {children}
  </section>;
}
