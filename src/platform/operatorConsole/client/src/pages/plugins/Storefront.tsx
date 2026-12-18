import { useState } from 'react';
import { PluginIcon } from './PluginArtwork';
import { ArrowLeft, ArrowRight, CheckCircle2 } from '../../components/ActionSymbols';
import { Link } from 'react-router-dom';
import { waapsPath } from '../../../../pluginNavigation';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';

export function pluginTitle(plugin: JsonRecord) {
  return stringValue(plugin.name, stringValue(plugin.pluginId));
}

const sources: Record<string, string> = {
  BUNDLED: 'Bundled', ARCHIVE: 'Archive', DIRECTORY: 'Directory', GIT: 'Git', NPM: 'npm'
};
export function pluginSource(plugin: JsonRecord) {
  const registry = asArray(plugin.registryNames).map(String).join(', ');
  const kind = stringValue(plugin.installedSourceKind);
  return sources[kind] ?? (kind || registry);
}

export function Storefront({ plugins, search, browse }: {
  plugins: JsonRecord[]; search: URLSearchParams; browse: boolean;
}) {
  const href = (plugin: JsonRecord) => {
    const next = new URLSearchParams(search);
    next.set('plugin', stringValue(plugin.pluginId));
    next.delete('tab');
    return waapsPath + '?' + next;
  };
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const plugin of plugins) {
    if (names.has(pluginTitle(plugin))) duplicates.add(pluginTitle(plugin));
    names.add(pluginTitle(plugin));
  }
  const eligible = plugins.filter(p => p.compatible !== false && p.installationStatus !== 'FAILED' && !p.installBlockedReason && !p.supersededBy && !p.removalPending && p.description);
  const [selected, setSelected] = useState('');
  const featured = [...eligible.filter(p => !p.installed), ...eligible.filter(p => p.installed)];
  const index = Math.max(0, featured.findIndex(p => p.pluginId === selected));
  const spotlight = browse && plugins.length > 2 && featured[index];
  const move = (offset: number) => setSelected(stringValue(featured[(index + offset + featured.length) % featured.length]?.pluginId));
  return <div className="waaps-explore">
    {spotlight && <section className="waaps-feature" aria-label="Featured Plugins">
      <Link className="waaps-spotlight" to={href(spotlight)}>
        <PluginIcon plugin={spotlight} />
        <div aria-live="polite" aria-atomic="true"><small>Spotlight</small><h2>{pluginTitle(spotlight)}</h2><p>{stringValue(spotlight.description)}</p>
        <span>View Plugin →</span></div>
      </Link>
      {featured.length > 1 && <div className="waaps-paging">
        <button type="button" aria-label="Previous featured plugin" onClick={() => move(-1)}><ArrowLeft /></button>
        <button type="button" aria-label="Next featured plugin" onClick={() => move(1)}><ArrowRight /></button>
      </div>}
    </section>}
    <h3 className="m-section-title">{browse ? 'All Plugins' : 'Results'} ({plugins.length})</h3>
    <ul className="waaps-grid">
      {plugins.map(plugin => {
        const id = stringValue(plugin.pluginId);
        const name = pluginTitle(plugin);
        const duplicate = duplicates.has(name);
        const author = stringValue(asRecord(plugin.author).name);
        const version = stringValue(plugin.installedVersion ?? plugin.latestCompatibleVersion ?? plugin.latestVersion);
        const status = plugin.removalPending ? 'Removal pending' : plugin.installationStatus === 'FAILED' ? 'Installation failed' : plugin.supersededBy ? 'Replaced'
          : plugin.compatible === false ? 'Incompatible' : plugin.updateAvailable ? 'Update available'
            : plugin.installed ? 'Installed' : plugin.installBlockedReason ? 'Unavailable' : '';
        return <li key={id}><Link className="waaps-tile" to={href(plugin)}
          aria-label={['View', name, duplicate ? id : ''].filter(Boolean).join(' ')} aria-describedby={'summary-' + id}>
          <PluginIcon plugin={plugin} />
          <div><h4>{name}</h4>
            <div id={'summary-' + id}>
              {duplicate && <small>{id}</small>}
              <p>{stringValue(plugin.description) || stringValue(plugin.category)}</p>
              <small>{[author, pluginSource(plugin), version].filter(Boolean).join(' · ')}</small>
              {status && <span className="waaps-availability" data-tone={status === 'Installed' ? 'ok' : ['Incompatible', 'Installation failed'].includes(status) ? 'error' : 'warning'}>{status === 'Installed' && <CheckCircle2 size={14} />}{status}</span>}
            </div>
          </div>
        </Link></li>;
      })}
    </ul>
  </div>;
}
