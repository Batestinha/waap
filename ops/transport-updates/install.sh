#!/usr/bin/env bash
set -euo pipefail
source_dir=$(cd "$(dirname "$0")" && pwd)
runner_dir="$HOME/.local/lib/wabp-transport-updates"
unit_dir="$HOME/.config/systemd/user"
install -d -m 0700 "$runner_dir"
install -d "$unit_dir"
for file in releases.py candidate.py qualification.py promotion.py coordinated.py monitor_health.py activate-host.py runtime.py runtime_images.py runtime_libraries.py runtime_os.py os-plan.cjs; do
    install -m 0600 "$source_dir/$file" "$runner_dir/$file"
done
install -m 0700 "$source_dir/run.py" "$source_dir/repairs.py" "$source_dir/host-check.sh" "$runner_dir/"
install -m 0644 "$source_dir"/wabp-{transport-updates,compatibility-repairs}.{service,timer} "$unit_dir/"
systemctl --user daemon-reload
systemctl --user enable --now wabp-transport-updates.timer wabp-compatibility-repairs.timer
