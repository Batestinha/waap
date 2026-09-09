#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

readonly release_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
readonly nft_file=${release_root}/wabp-account-runtime-port-guard.nft
readonly validator=${release_root}/validate-wabp-account-runtime-port-guard.py
readonly installer=${release_root}/wabp-account-runtime-port-guard.sh
readonly manifest=${release_root}/wabp-account-runtime-port-guard.sha256
readonly unit=${release_root}/systemd/topomare-wabp-account-runtime-port-guard.service
readonly dropin=${release_root}/systemd/docker.service.d/40-topomare-wabp-account-runtime-port-guard.conf

bash -n "${installer}"
python3 -c 'import ast, pathlib, sys; ast.parse(pathlib.Path(sys.argv[1]).read_text())' "${validator}"
sudo -n nft -c -f "${nft_file}"

grep -Fxq 'Before=docker.service' "${unit}"
grep -Fxq 'Requires=topomare-wabp-account-runtime-port-guard.service' "${dropin}"
grep -Fxq 'After=topomare-wabp-account-runtime-port-guard.service' "${dropin}"
grep -Fxq 'ExecStartPre=/usr/local/libexec/topomare-wabp/wabp-account-runtime-port-guard.sh apply' "${dropin}"
[[ $(sed -n '1p' "${nft_file}") == 'add table inet topomare_wabp_port_guard' ]]
[[ $(sed -n '2p' "${nft_file}") == 'delete table inet topomare_wabp_port_guard' ]]
! grep -Fq 'destroy table' "${nft_file}"
grep -Fq 'ct status dnat meta l4proto tcp ct original proto-dst 3200 counter drop' "${nft_file}"
grep -Fq 'iifname != "lo" tcp dport 3200 counter drop' "${nft_file}"
! grep -Fq 'ct status dnat tcp dport 3200' "${nft_file}"

while read -r digest installed_path; do
	case ${installed_path} in
		/usr/local/libexec/topomare-wabp/*)
			source_path=${release_root}/${installed_path##*/}
			;;
		/etc/systemd/system/topomare-wabp-account-runtime-port-guard.service)
			source_path=${unit}
			;;
		/etc/systemd/system/docker.service.d/40-topomare-wabp-account-runtime-port-guard.conf)
			source_path=${dropin}
			;;
		*)
			printf 'unexpected installed manifest path: %s\n' "${installed_path}" >&2
			exit 1
			;;
	esac
	[[ $(sha256sum -- "${source_path}" | awk '{print $1}') == "${digest}" ]]
done <"${manifest}"

sudo -n nft -j list table inet topomare_wabp_port_guard | python3 "${validator}"

if sudo -n nft -j list table inet topomare_wabp_port_guard |
	python3 -c 'import json,sys; d=json.load(sys.stdin); d["nftables"].append({"rule":{"family":"inet","table":"topomare_wabp_port_guard","chain":"input_guard","expr":[{"accept":None}]}}); json.dump(d,sys.stdout)' |
	python3 "${validator}" >/dev/null 2>&1; then
	printf 'validator accepted an extra rule\n' >&2
	exit 1
fi

printf 'WABP account-runtime port guard policy test passed\n'
