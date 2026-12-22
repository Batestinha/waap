"""Generate 24-unit picture shapes from the GNOME Project's Adwaita icon theme."""
from pathlib import Path
import json
import re
import sys
import xml.etree.ElementTree as ET

# Preserve saved setting keys for the built-in choices.
aliases = {
    'Campaign': 'audio-volume-high', 'NewReleases': 'star-new', 'Update': 'view-refresh',
    'WavingHand': 'face-smile', 'Chat': 'chat-message-new', 'Coffee': 'emoji-food',
    'Diversity3': 'emoji-people', 'Forum': 'network-workgroup', 'Groups': 'system-users',
    'Public': 'folder-publicshare', 'QuestionAnswer': 'dialog-question',
    'Celebration': 'face-smile-big', 'DoorBack': 'system-log-out', 'CalendarMonth': 'x-office-calendar',
    'Event': 'appointment-new', 'Hiking': 'mark-location', 'Landscape': 'image-x-generic',
}
root = Path(sys.argv[1] if len(sys.argv) > 1 else '/usr/share/icons/Adwaita/symbolic')
icons = {}
for path in sorted(root.glob('*/*-symbolic.svg')):
    name = path.name.removesuffix('-symbolic.svg')
    if name.endswith('-rtl'):
        continue
    svg = ET.parse(path).getroot()
    if svg.get('viewBox', '0 0 16 16') != '0 0 16 16' or svg.get('width') not in ('16', '16px'):
        continue
    # Admit monochrome path data only. Do not copy external references, CSS or scripts.
    if any(e.tag.split('}')[-1] not in ('svg', 'g', 'title', 'path') or
           {'style', 'transform', 'clip-path'} & e.attrib.keys() for e in svg.iter()):
        continue
    paths = []
    for element in svg.findall('.//{*}path'):
        d = element.get('d', '')
        if not re.fullmatch(r'[MmZzLlHhVvCcSsQqTtAaEe0-9., +\n-]+', d):
            break
        opacity = element.get('fill-opacity', '1')
        if not re.fullmatch(r'[01]?(?:\.\d+)?', opacity):
            break
        paths.append(f'<path d="{d}" fill-opacity="{opacity}"/>')
    else:
        shape = '<g transform="scale(1.5)">' + ''.join(paths) + '</g>'
        if paths and len(shape) <= 20000:
            key = next((k for k, v in aliases.items() if v == name), ''.join(x.capitalize() for x in name.split('-')))
            if re.fullmatch('[A-Za-z0-9]{1,80}', key):
                icons[key] = shape

if aliases.keys() - icons.keys():
    raise ValueError(aliases.keys() - icons.keys())
catalog = dict(source='GNOME Project, Adwaita symbolic icons', license='CC-BY-SA-3.0', viewBox='0 0 24 24', icons=icons)
Path(__file__).with_name('adwaita-icons.json').write_text(json.dumps(catalog, sort_keys=True, separators=(',', ':')) + '\n')
